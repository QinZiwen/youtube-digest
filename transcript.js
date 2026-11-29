/**
 * SHARED TRANSCRIPT SEGMENTATION
 *
 * Loaded by the side panel (script tag) and by the content script (manifest).
 * Both surfaces must group captions identically so they produce the same
 * segment IDs and can share one translation cache instead of translating the
 * same sentence twice.
 */
var YTD_TRANSCRIPT = (() => {
  // One completed sentence per transcript row. minChars is effectively
  // disabled so short sentences are never merged into the next one. Captions
  // without any sentence punctuation fall back to the smaller unpunctuated
  // caps below so a row still reads like a line of speech instead of a
  // paragraph.
  const TRANSCRIPT_SEGMENT_LIMITS = Object.freeze({
    minChars: 1,
    idealChars: 180,
    maxChars: 320,
    maxSeconds: 20,
    unpunctuatedMaxChars: 120,
    unpunctuatedMaxSeconds: 8,
  });

  function normalizeCaptionText(text) {
    return String(text || "")
      .replace(/\s+/g, " ")
      .replace(/([\u3400-\u9fff])\s+([\u3400-\u9fff])/g, "$1$2")
      .replace(/([，。；：！？])\s+(?=[\u3400-\u9fff])/g, "$1")
      .replace(/\s+([,.;:!?，。；：！？])/g, "$1")
      .trim();
  }

  /**
   * Splits a single oversized thought at the strongest nearby punctuation.
   * Word boundaries are the final safety valve for captions with no
   * punctuation.
   */
  function splitOversizedThought(text, maxChars) {
    const parts = [];
    let rest = normalizeCaptionText(text);

    while (rest.length > maxChars) {
      const windowText = rest.slice(0, maxChars + 1);
      const lowerBound = Math.floor(maxChars * 0.55);
      let cut = -1;

      for (const pattern of [/[;:；：]\s*/g, /[,，]\s*/g, /\s/g]) {
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(windowText))) {
          if (match.index >= lowerBound) cut = match.index + match[0].length;
        }
        if (cut > 0) break;
      }

      if (cut <= 0) cut = maxChars;
      parts.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }

    if (rest) parts.push(rest);
    return parts;
  }

  /**
   * Reconstructs complete sentences across raw caption boundaries. Each
   * segment keeps the timestamp of the first caption that contributed text. A
   * finished sentence always ends a row; character and time limits only split
   * a sentence that is itself oversized. Punctuation-free captions use the
   * smaller unpunctuated caps so they still read as line-sized rows instead
   * of paragraphs.
   */
  function groupTranscriptEntries(entries, limits = TRANSCRIPT_SEGMENT_LIMITS) {
    if (!Array.isArray(entries) || entries.length === 0) return [];

    const pieces = [];
    entries.forEach((entry, entryIndex) => {
      const text = normalizeCaptionText(entry?.text);
      if (!text) return;
      const start = Number.isFinite(Number(entry.start))
        ? Number(entry.start)
        : 0;
      const duration = Math.max(0, Number(entry.duration) || 0);
      const sentenceParts =
        text.match(
          /[^.!?;:,。！？；：，]+(?:[.!?;:,。！？；：，]+["')\]”’）】」』]*|$)/g,
        ) || [text];
      // Punctuation-free captions cannot form sentences, so split them at the
      // smaller unpunctuated cap instead of the full segment cap.
      const oversizedLimit = /[.!?。！？…]/.test(text)
        ? limits.maxChars
        : limits.unpunctuatedMaxChars || limits.maxChars;
      const firstPieceIndex = pieces.length;
      let consumedChars = 0;

      sentenceParts.forEach((sentencePart) => {
        const cleanPart = normalizeCaptionText(sentencePart);
        if (!cleanPart) return;
        const oversizedParts = splitOversizedThought(cleanPart, oversizedLimit);
        oversizedParts.forEach((part, partIndex) => {
          const startRatio = text.length
            ? Math.min(1, consumedChars / text.length)
            : 0;
          consumedChars += part.length + 1;
          const endRatio = text.length
            ? Math.min(1, consumedChars / text.length)
            : 0;
          pieces.push({
            text: part,
            start: start + duration * startRatio,
            // Piece end feeds karaoke word timing. Missing durations are
            // resolved from the next piece or the segment end in the renderer.
            end: duration > 0 ? start + duration * endRatio : null,
            semanticEnd:
              /[.!?。！？]["')\]”’）】」』]*$/.test(part) ||
              oversizedParts.length > 1,
            clauseEnd: /[;:,；：，]["')\]”’）】」』]*$/.test(part),
            sourceOrder: `${entryIndex}:${partIndex}`,
          });
        });
      });

      // Anchor the cue end to the caption's own duration instead of the final
      // character ratio, so word timing cannot drift short.
      if (duration > 0 && pieces.length > firstPieceIndex) {
        pieces[pieces.length - 1].end = start + duration;
      }
    });

    const grouped = [];
    let current = null;

    const flush = () => {
      if (!current || !current.text.trim()) return;
      const index = grouped.length;
      const text = normalizeCaptionText(current.text);
      const lastPiece = current.pieces[current.pieces.length - 1];
      grouped.push({
        id: `segment-${index}-${Math.round(current.start * 1000)}`,
        start: current.start,
        end: Number.isFinite(lastPiece?.end) ? lastPiece.end : null,
        text,
        texts: [text],
        // Caption-level piece boundaries let karaoke timing stay aligned
        // inside multi-caption segments without changing the visible text.
        pieces: current.pieces,
      });
      current = null;
    };

    pieces.forEach((piece) => {
      if (!current) current = { start: piece.start, text: "", pieces: [] };
      current.pieces.push({
        text: piece.text,
        start: piece.start,
        end: piece.end,
      });
      current.text = normalizeCaptionText(`${current.text} ${piece.text}`);
      const elapsed = Math.max(0, piece.start - current.start);
      const hasSentencePunctuation = /[.!?。！？…]/.test(current.text);
      const unpunctuatedChars =
        limits.unpunctuatedMaxChars || limits.maxChars;
      const unpunctuatedSeconds =
        limits.unpunctuatedMaxSeconds || limits.maxSeconds;
      const comfortablySized = current.text.length >= limits.minChars;
      const reachedIdeal = current.text.length >= limits.idealChars;
      const atNaturalBoundary =
        piece.semanticEnd ||
        (piece.clauseEnd &&
          (reachedIdeal ||
            current.text.length >= limits.maxChars ||
            elapsed >= limits.maxSeconds));
      const reachedGuardrail =
        atNaturalBoundary &&
        (current.text.length >= limits.maxChars || elapsed >= limits.maxSeconds);
      const reachedUnpunctuatedCap =
        !hasSentencePunctuation &&
        (current.text.length >= unpunctuatedChars ||
          elapsed >= unpunctuatedSeconds);
      const reachedHardGuardrail =
        current.text.length >= Math.round(limits.maxChars * 1.2) ||
        elapsed >= limits.maxSeconds + 5;

      if (
        (atNaturalBoundary && (comfortablySized || elapsed >= 8)) ||
        (atNaturalBoundary && reachedIdeal) ||
        reachedGuardrail ||
        reachedUnpunctuatedCap ||
        reachedHardGuardrail
      ) {
        flush();
      }
    });
    flush();

    return grouped;
  }

  return {
    TRANSCRIPT_SEGMENT_LIMITS,
    normalizeCaptionText,
    splitOversizedThought,
    groupTranscriptEntries,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = YTD_TRANSCRIPT;
}
