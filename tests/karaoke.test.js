const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

function loadSidepanelHelpers() {
  const listeners = { addListener() {} };
  const sandbox = {
    console,
    URL,
    TextDecoder,
    TextEncoder,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    IntersectionObserver: class {},
    CSS: { escape: (value) => value },
    window: { getSelection: () => null, close() {} },
    document: {
      addEventListener() {},
      querySelectorAll: () => [],
      querySelector: () => null,
      getElementById: () => null,
      createElement: () => {
        let value = "";
        return {
          set textContent(text) {
            value = String(text);
          },
          get innerHTML() {
            return value
              .replaceAll("&", "&amp;")
              .replaceAll("<", "&lt;")
              .replaceAll(">", "&gt;")
              .replaceAll('"', "&quot;");
          },
        };
      },
    },
    chrome: {
      runtime: { onMessage: listeners, sendMessage: () => Promise.resolve({}) },
      storage: {
        local: {
          get: async () => ({}),
          set: async () => {},
        },
        session: {
          get: async () => ({}),
          set: async () => {},
        },
      },
      windows: { getCurrent: () => Promise.resolve({ id: 1 }) },
      tabs: { onUpdated: listeners, onActivated: listeners },
    },
    YTD_SETTINGS: {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(read("transcript.js"), sandbox);
  vm.runInNewContext(read("sidepanel.js"), sandbox);
  return sandbox.__YTD_TRANSCRIPT_TESTING__;
}

test("grouped segments expose cue-level end and piece timing", () => {
  const { groupTranscriptEntries } = loadSidepanelHelpers();
  const segments = groupTranscriptEntries([
    { start: 10, duration: 4, text: "Hello world. Next line." },
  ]);

  assert.equal(segments.length, 2);
  assert.equal(segments[0].text, "Hello world.");
  assert.equal(segments[0].start, 10);
  assert.equal(segments[0].pieces.length, 1);
  assert.equal(segments[1].text, "Next line.");
  assert.equal(segments[1].start, segments[0].end);
  assert.equal(segments[1].end, 14);
  assert.equal(segments[1].pieces.length, 1);
  assert.equal(segments[1].pieces[0].end, 14);
});

test("word timings follow caption pieces and stay monotonic", () => {
  const { buildWordTimings } = loadSidepanelHelpers();
  const segment = {
    start: 0,
    end: 4,
    text: "Hello world. Next line.",
    pieces: [
      { text: "Hello world.", start: 0, end: 2 },
      { text: "Next line.", start: 2, end: 4 },
    ],
  };

  const timings = buildWordTimings("Hello world. Next line.", segment);
  assert.equal(timings.length, 4);
  assert.equal(timings[0].start, 0);
  assert.equal(timings.at(-1).end, 4);
  assert.ok(timings[1].end <= 2);
  assert.ok(timings[2].start >= 2);
  timings.forEach((timing, index) => {
    assert.ok(timing.end >= timing.start);
    if (index > 0) assert.ok(timing.start >= timings[index - 1].end - 1e-9);
  });
});

test("word timing falls back to an even spread when tokens do not align", () => {
  const { buildWordTimings } = loadSidepanelHelpers();
  const timings = buildWordTimings("One two", {
    start: 10,
    end: 12,
    text: "One two three",
    pieces: [{ text: "One two three", start: 10, end: 12 }],
  });

  assert.equal(timings.length, 2);
  assert.equal(timings[0].start, 10);
  assert.equal(timings[1].end, 12);
  assert.ok(timings[1].start > timings[0].start);
});

test("karaoke markup wraps words and keeps allowlisted inline tags", () => {
  const { renderKaraokeInlineMarkup } = loadSidepanelHelpers();
  const html = renderKaraokeInlineMarkup("Think <i>deeply</i>, now.", [
    { start: 0, end: 0.5 },
    { start: 0.5, end: 1 },
    { start: 1, end: 1.5 },
  ]);

  assert.match(html, /<span class="karaoke-word"[^>]*>Think<\/span>/);
  assert.match(
    html,
    /<i><span class="karaoke-word" data-karaoke-start="0\.500" data-karaoke-end="1\.000">deeply<\/span><\/i>, /,
  );
  assert.match(html, /data-karaoke-start="1\.000" data-karaoke-end="1\.500">now\.<\/span>/);
});

test("karaoke markup never restores arbitrary HTML", () => {
  const { renderKaraokeInlineMarkup } = loadSidepanelHelpers();
  const html = renderKaraokeInlineMarkup(
    '<img src=x onerror="alert(1)"> Hello',
    [{ start: 0, end: 1 }],
  );

  assert.doesNotMatch(html, /<img\b/);
  assert.match(html, /&lt;img/);
});

test("word timing uses an estimate when a segment has no end", () => {
  const { buildWordTimings } = loadSidepanelHelpers();
  const timings = buildWordTimings("Final words here", {
    start: 30,
    text: "Final words here",
  });

  assert.equal(timings.length, 3);
  assert.equal(timings[0].start, 30);
  assert.ok(timings.at(-1).end > 30);
});
