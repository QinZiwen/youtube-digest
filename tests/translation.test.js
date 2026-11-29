const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

function loadSidepanelHelpers({
  sendMessage = () => Promise.resolve({}),
  setTimeoutImpl = () => 0,
  clearTimeoutImpl = () => {},
  storageSeed = {},
  querySelector = () => null,
} = {}) {
  const listeners = { addListener() {} };
  const sessionStorage = {};
  const localStorage = { ...storageSeed };
  const sandbox = {
    console,
    URL,
    TextDecoder,
    TextEncoder,
    setTimeout: setTimeoutImpl,
    clearTimeout: clearTimeoutImpl,
    setInterval() {},
    clearInterval() {},
    IntersectionObserver: class {},
    CSS: { escape: (value) => value },
    window: { getSelection: () => null, close() {} },
    document: {
      addEventListener() {},
      querySelectorAll: () => [],
      querySelector,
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
      runtime: { onMessage: listeners, sendMessage },
      storage: {
        local: {
          get: async (key) => ({ [key]: localStorage[key] }),
          set: async (values) => Object.assign(localStorage, values),
        },
        session: {
          get: async (key) => ({ [key]: sessionStorage[key] }),
          set: async (values) => Object.assign(sessionStorage, values),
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

function loadBackgroundHelpers({
  settings = {
    provider: "deepseek",
    aiApiKey: "test-key",
    aiBaseUrl: "https://api.deepseek.com",
    aiModel: "deepseek-v4-flash",
  },
  fetchImpl = fetch,
  setTimeoutImpl = () => 0,
  clearTimeoutImpl = () => {},
  sidePanel = {
    setPanelBehavior() {},
    setOptions: () => Promise.resolve(),
  },
  storageSeed = {},
} = {}) {
  const listeners = { addListener() {} };
  const localStorage = { ytd_settings: settings, ...storageSeed };
  const sandbox = {
    console,
    URL,
    TextDecoder,
    TextEncoder,
    fetch: fetchImpl,
    AbortController,
    setTimeout: setTimeoutImpl,
    clearTimeout: clearTimeoutImpl,
    importScripts() {},
    chrome: {
      storage: {
        local: {
          setAccessLevel: () => Promise.resolve(),
          get: async (key) => {
            if (key === null) return { ...localStorage };
            if (Array.isArray(key)) {
              return Object.fromEntries(key.map((item) => [item, localStorage[item]]));
            }
            return { [key]: localStorage[key] };
          },
          set: async (values) => Object.assign(localStorage, values),
          remove: async (keys) => {
            for (const key of Array.isArray(keys) ? keys : [keys]) {
              delete localStorage[key];
            }
          },
        },
        onChanged: listeners,
      },
      action: { onClicked: listeners },
      sidePanel,
      runtime: {
        onInstalled: listeners,
        onMessage: listeners,
        openOptionsPage() {},
        getURL: (resourcePath) => `chrome-extension://test/${resourcePath}`,
        sendMessage: () => Promise.resolve({ success: true }),
      },
      tabs: {
        onUpdated: listeners,
        onActivated: listeners,
        query: async () => [],
        sendMessage: async () => ({ success: true }),
      },
    },
    YTD_SETTINGS: {
      STORAGE_KEY: "ytd_settings",
      normalize: (value) => value,
      chatCompletionsUrl: (baseUrl) => `${baseUrl}/chat/completions`,
      canonicalYouTubeUrl: (videoId) =>
        `https://www.youtube.com/watch?v=${videoId}`,
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(read("background.js"), sandbox);
  return sandbox.__YTD_TRANSLATION_TESTING__;
}

test("non-YouTube tabs explicitly close before their panel is disabled", async () => {
  const calls = [];
  const background = loadBackgroundHelpers({
    sidePanel: {
      setPanelBehavior() {},
      close: async (options) => calls.push(["close", options]),
      setOptions: async (options) => calls.push(["setOptions", options]),
    },
  });

  await background.updatePanelForTab(17, "https://example.com/page", 4);

  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["close", { tabId: 17 }],
    ["setOptions", { tabId: 17, enabled: false }],
  ]);
});

test("a global panel closes by window when the tab close is rejected", async () => {
  const calls = [];
  const background = loadBackgroundHelpers({
    sidePanel: {
      setPanelBehavior() {},
      close: async (options) => {
        calls.push(["close", options]);
        if (options.tabId) throw new Error("Global panel");
      },
      setOptions: async (options) => calls.push(["setOptions", options]),
    },
  });

  await background.updatePanelForTab(17, "https://example.com/page", 4);

  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["close", { tabId: 17 }],
    ["close", { windowId: 4 }],
    ["setOptions", { tabId: 17, enabled: false }],
  ]);
});

function createFakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(callback, delay) {
      const id = nextId++;
      timers.set(id, { callback, delay, active: true });
      return id;
    },
    clearTimeout(id) {
      const timer = timers.get(id);
      if (timer) timer.active = false;
    },
    fireActive(delay) {
      const match = [...timers.entries()].find(
        ([, timer]) => timer.active && timer.delay === delay,
      );
      assert.ok(match, `Expected an active ${delay}ms timer`);
      match[1].active = false;
      match[1].callback();
    },
    activeCount(delay) {
      return [...timers.values()].filter(
        (timer) => timer.active && timer.delay === delay,
      ).length;
    },
    createdCount(delay) {
      return [...timers.values()].filter((timer) => timer.delay === delay).length;
    },
  };
}

function streamingResponse(chunks, { ok = true, status = 200 } = {}) {
  let index = 0;
  return {
    ok,
    status,
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true };
            return { done: false, value: chunks[index++] };
          },
          async cancel() {},
        };
      },
    },
  };
}

const encode = (value) => new TextEncoder().encode(value);
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("the header exposes one universal language control for all result tabs", () => {
  const html = read("sidepanel.html");
  const js = read("sidepanel.js");
  assert.match(html, /id="transcriptModeControl"[\s\S]*aria-label="Content language"/);
  assert.match(html, /id="transcriptModeControl"[\s\S]*id="tabsNav"/);
  assert.match(html, /data-transcript-mode="original"[\s\S]*?>Original</);
  assert.match(html, /data-transcript-mode="zh"[\s\S]*?>\u4e2d\u6587</);
  assert.match(html, /data-transcript-mode="bilingual"[\s\S]*?>\u53cc\u8bed</);
  assert.match(js, /handleDisplayLanguageModeChange\(button\.dataset\.transcriptMode\)/);
  assert.match(js, /contentType: "transcriptBatch"/);
  assert.match(js, /contentType: "interfaceBatch"/);
  assert.match(js, /translateOverviewContent/);
  assert.match(js, /translateNotesContent/);
  assert.doesNotMatch(js, /English \+ Chinese/);
  assert.doesNotMatch(`${html}\n${js}`, /From video subtitles/);
  assert.match(
    html,
    /class="transcript-mode-btn active"[\s\S]*?data-transcript-mode="bilingual"[\s\S]*?aria-pressed="true"/,
  );
  assert.doesNotMatch(
    html,
    /class="transcript-mode-btn active"[\s\S]*?data-transcript-mode="original"/,
  );
  assert.doesNotMatch(js, /let currentTranscriptMode = "original"/);
});

test("new videos default to Bilingual while returning videos restore their choice", async () => {
  const { loadDisplayLanguageMode, saveDisplayLanguageMode } =
    loadSidepanelHelpers();

  await saveDisplayLanguageMode("video-a", "original");
  assert.equal(await loadDisplayLanguageMode("video-a"), "original");
  assert.equal(await loadDisplayLanguageMode("unseen-video"), "bilingual");
  assert.equal(await loadDisplayLanguageMode(null), "bilingual");
});

test("Overview shares the Transcript batch generation and retries when opened", () => {
  const js = read("sidepanel.js");
  const transcriptFunction = js.match(
    /async function translateTranscript\(\)[\s\S]*?\n}\n\nfunction setTranslatingSpinner/,
  )?.[0];

  assert.ok(transcriptFunction);
  assert.doesNotMatch(transcriptFunction, /translationGeneration \+= 1/);
  assert.match(js, /const TRANSLATION_BATCH_SIZE = 3/);
  assert.match(
    js,
    /const batch = missing\.slice\(start, start \+ TRANSLATION_BATCH_SIZE\)[\s\S]*?rerender\(\);[\s\S]*?await updateCache\(\)/,
  );
  assert.match(
    js,
    /tabName === "overview"[\s\S]*?currentAnalysis[\s\S]*?currentTranscriptMode !== "original"[\s\S]*?translateOverviewContent\(\)/,
  );
  assert.match(
    js,
    /Translate only the visible tab[\s\S]*?tabName === "notes"[\s\S]*?translateNotesContent\(\)/,
  );
  assert.match(
    js,
    /activeTabName === "overview"[\s\S]*?translateOverviewContent\(\)[\s\S]*?activeTabName === "notes"[\s\S]*?translateNotesContent\(\)[\s\S]*?activeTabName === "transcript"[\s\S]*?translateTranscript\(\)/,
  );
});

test("transcript reading position survives a side panel close", async () => {
  const { saveTranscriptViewState, loadTranscriptViewState } =
    loadSidepanelHelpers();

  await saveTranscriptViewState("video-a", 427.5);
  const restored = await loadTranscriptViewState("video-a");

  assert.deepEqual(JSON.parse(JSON.stringify(restored)), {
    videoId: "video-a",
    scrollTop: 427.5,
  });
});

test("selected transcript notes keep exact text and row timestamp", async () => {
  const providerMustNotRun = async () => {
    throw new Error("Selected note must not call a provider");
  };
  const { handleSaveNote } = loadBackgroundHelpers({
    fetchImpl: providerMustNotRun,
  });

  const result = await handleSaveNote(
    "video123",
    92.9,
    "Test video",
    "Test channel",
    "  The selected words stay exact.  ",
  );

  assert.equal(result.success, true);
  assert.equal(result.note.text, "The selected words stay exact.");
  assert.equal(result.note.rawText, "The selected words stay exact.");
  assert.equal(result.note.timestamp, "1:32");
  assert.equal(result.note.timestampSeconds, 92);
  assert.equal(
    result.note.timestampedUrl,
    "https://www.youtube.com/watch?v=video123&t=92s",
  );
});

test("semantic segmentation rebuilds sentences across caption boundaries", () => {
  const { groupTranscriptEntries } = loadSidepanelHelpers();
  const segments = groupTranscriptEntries(
    [
      { start: 0, text: "Caption boundaries should" },
      { start: 2, text: "not break a complete sentence." },
      { start: 5, text: "The next thought also" },
      { start: 7, text: "stays together!" },
    ],
    { minChars: 1, idealChars: 100, maxChars: 320, maxSeconds: 20 },
  );
  assert.equal(segments.length, 2);
  assert.equal(
    segments[0].text,
    "Caption boundaries should not break a complete sentence.",
  );
  assert.equal(segments[0].start, 0);
  assert.equal(segments[1].text, "The next thought also stays together!");
  assert.equal(segments[1].start, 5);
});

test("a huge raw Supadata entry is split into seekable bounded segments", () => {
  const { groupTranscriptEntries } = loadSidepanelHelpers();
  const text = Array.from({ length: 900 }, (_, index) => `word${index}`).join(" ");
  const segments = groupTranscriptEntries([
    { start: 12, duration: 90, text },
  ]);
  assert.ok(segments.length > 8);
  assert.ok(segments.every((segment) => segment.text.length <= 384));
  assert.equal(segments[0].start, 12);
  assert.ok(segments.at(-1).start > segments[0].start);
  assert.ok(segments.every((segment) => /^segment-\d+-\d+$/.test(segment.id)));
});

test("Chinese sentence and clause punctuation creates semantic guardrails", () => {
  const { groupTranscriptEntries } = loadSidepanelHelpers();
  const segments = groupTranscriptEntries(
    [
      { start: 0, text: "这是一个被字幕切开的" },
      { start: 2, text: "完整句子。这是第二个想法，" },
      { start: 5, text: "也应该保持语义完整！" },
    ],
    { minChars: 1, idealChars: 100, maxChars: 320, maxSeconds: 20 },
  );
  assert.equal(segments.length, 2);
  assert.equal(segments[0].text, "这是一个被字幕切开的完整句子。");
  assert.equal(segments[1].text, "这是第二个想法，也应该保持语义完整！");
});

test("default segmentation puts one sentence on each row", () => {
  const { groupTranscriptEntries } = loadSidepanelHelpers();
  const segments = groupTranscriptEntries([
    { start: 0, duration: 2, text: "Short one." },
    { start: 2, duration: 2, text: "Short two." },
    { start: 4, duration: 2, text: "A third sentence." },
  ]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(segments.map((segment) => segment.text))),
    ["Short one.", "Short two.", "A third sentence."],
  );
});

test("punctuation-free captions stay line-sized instead of merging", () => {
  const { groupTranscriptEntries } = loadSidepanelHelpers();
  const entries = Array.from({ length: 12 }, (_, index) => ({
    start: index,
    duration: 1,
    text: `word${index} alpha bravo charlie delta echo foxtrot`,
  }));
  const segments = groupTranscriptEntries(entries);
  assert.ok(segments.length >= 3);
  assert.ok(segments.every((segment) => segment.text.length <= 192));
});

test("structured translation batches align by stable ID and expose missing fallback", () => {
  const sidepanel = loadSidepanelHelpers();
  const background = loadBackgroundHelpers();
  const source = [
    { id: "segment-0-0", text: "A complete first sentence." },
    { id: "segment-1-5000", text: "A complete second sentence." },
  ];
  assert.deepEqual(
    JSON.parse(JSON.stringify(background.validateTranscriptBatchRequest({ segments: source }))),
    source,
  );

  const normalized = background.normalizeTranslatedSegmentBatch(
    {
      segments: [
        { id: "unknown", text: "\u5ffd\u7565" },
        { id: "segment-1-5000", text: "\u7b2c\u4e8c\u4e2a\u5b8c\u6574\u53e5\u5b50\u3002" },
      ],
    },
    source,
  );
  const aligned = sidepanel.alignTranslatedSegmentBatch(
    source,
    normalized.segments,
  );
  assert.equal(aligned[0].id, source[0].id);
  assert.equal(aligned[0].text, "");
  assert.match(aligned[0].error, /unavailable/i);
  assert.equal(aligned[1].text, "\u7b2c\u4e8c\u4e2a\u5b8c\u6574\u53e5\u5b50\u3002");
});

test("transcript batches carry punctuated source without learning notes", () => {
  const background = loadBackgroundHelpers();
  const source = [
    { id: "segment-0-0", text: "so today we are going to talk about caching" },
  ];
  const normalized = background.normalizeTranslatedSegmentBatch(
    {
      segments: [
        {
          id: "segment-0-0",
          source: "So today we are going to talk about caching.",
          text: "\u4eca\u5929\u6211\u4eec\u6765\u8bb2\u8bb2\u7f13\u5b58\u3002",
          vocabulary: [{ term: "caching", meaning: "\u7f13\u5b58" }],
          grammar: [
            { point: "be going to", explanation: "\u8868\u793a\u5c06\u6765\u7684\u8ba1\u5212\u3002" },
          ],
        },
      ],
    },
    source,
    { includeSource: true },
  );
  const item = normalized.segments[0];
  assert.equal(item.source, "So today we are going to talk about caching.");
  assert.equal(item.text, "\u4eca\u5929\u6211\u4eec\u6765\u8bb2\u8bb2\u7f13\u5b58\u3002");
  assert.equal(Object.hasOwn(item, "vocabulary"), false);
  assert.equal(Object.hasOwn(item, "grammar"), false);
});

test("a punctuated source that rewrites words is rejected", () => {
  const background = loadBackgroundHelpers();
  const normalized = background.normalizeTranslatedSegmentBatch(
    {
      segments: [
        {
          id: "s1",
          source: "I am going to build a small demo today.",
          text: "\u6211\u4eca\u5929\u8981\u505a\u4e00\u4e2a\u6f14\u793a\u3002",
        },
      ],
    },
    [{ id: "s1", text: "im gonna build a small demo today" }],
    { includeSource: true },
  );
  assert.equal(normalized.segments[0].source, "");
  assert.equal(normalized.segments[0].text, "\u6211\u4eca\u5929\u8981\u505a\u4e00\u4e2a\u6f14\u793a\u3002");
});

test("interface normalization keeps the minimal id and text shape", () => {
  const background = loadBackgroundHelpers();
  const normalized = background.normalizeTranslatedSegmentBatch(
    {
      segments: [
        {
          id: "note-1",
          text: "\u4fdd\u5b58\u7684\u7b14\u8bb0\u3002",
          source: "Saved note.",
          vocabulary: [{ term: "note", meaning: "\u7b14\u8bb0" }],
        },
      ],
    },
    [{ id: "note-1", text: "Saved note." }],
  );
  assert.deepEqual(JSON.parse(JSON.stringify(normalized.segments[0])), {
    id: "note-1",
    text: "\u4fdd\u5b58\u7684\u7b14\u8bb0\u3002",
    error: "",
  });
});

test("alignment passes through source and tolerates the old shape", () => {
  const { alignTranslatedSegmentBatch } = loadSidepanelHelpers();
  const aligned = alignTranslatedSegmentBatch(
    [{ id: "s1" }, { id: "s2" }],
    [
      {
        id: "s1",
        text: "\u8bd1\u6587\u3002",
        source: "Source.",
        vocabulary: [{ term: "a", meaning: "\u7532" }],
        grammar: [],
      },
    ],
  );
  assert.equal(aligned[0].source, "Source.");
  assert.equal(Object.hasOwn(aligned[0], "vocabulary"), false);
  assert.equal(Object.hasOwn(aligned[0], "grammar"), false);
  assert.equal(aligned[1].source, "");
  assert.match(aligned[1].error, /unavailable/i);
});

test("bilingual rows render only the translation, not inline notes", () => {
  const { renderTranscriptSegmentContent } = loadSidepanelHelpers();
  const html = renderTranscriptSegmentContent(
    { id: "s1", text: "raw source" },
    "bilingual",
    {
      source: "Raw source.",
      translation: "\u539f\u59cb\u6587\u672c\u3002",
      vocabulary: [{ term: "raw", meaning: "\u539f\u59cb\u7684" }],
      grammar: [{ point: "noun phrase", explanation: "\u540d\u8bcd\u77ed\u8bed\u4f5c\u4e3b\u8bed\u3002" }],
    },
    "",
  );
  assert.doesNotMatch(html, /transcript-language-notes/);
  assert.doesNotMatch(html, /raw<\/span>/);
  assert.doesNotMatch(html, /noun phrase/);
  assert.match(html, /Raw source\./);
  assert.match(html, /\u539f\u59cb\u6587\u672c/);
});

test("Explain renders English, Chinese, vocabulary, and grammar together", () => {
  const { renderExplanationContent } = loadSidepanelHelpers();
  const html = renderExplanationContent({
    explanation: "Caching stores data for reuse.",
    translation: "\u7f13\u5b58\u4f1a\u4fdd\u5b58\u6570\u636e\u4ee5\u4fbf\u590d\u7528\u3002",
    vocabulary: [
      {
        term: "caching",
        english: "storing data for reuse",
        chinese: "\u7f13\u5b58",
      },
    ],
    grammar: [
      {
        point: "be going to",
        explanation: "\u8868\u793a\u5c06\u6765\u7684\u8ba1\u5212\u3002",
      },
    ],
  });
  assert.match(html, /class="explain-text">Caching stores data for reuse\./);
  assert.match(
    html,
    /class="explain-translation">\u7f13\u5b58\u4f1a\u4fdd\u5b58\u6570\u636e\u4ee5\u4fbf\u590d\u7528\u3002/,
  );
  assert.match(html, /explain-notes-label">Vocabulary</);
  assert.match(html, /explain-notes-term">caching</);
  assert.match(html, /explain-notes-english">storing data for reuse</);
  assert.match(html, /explain-notes-chinese">\u7f13\u5b58</);
  assert.match(html, /explain-notes-label">Grammar</);
  assert.match(html, /explain-notes-term">be going to</);
  assert.doesNotMatch(
    renderExplanationContent({
      explanation: "Short.",
      translation: "",
      vocabulary: [],
      grammar: [],
    }),
    /explain-notes-group/,
  );
});

test("legacy string caches upgrade and punctuated source takes precedence", () => {
  const { normalizeTranscriptCacheEntry, transcriptSourceForDisplay } =
    loadSidepanelHelpers();
  assert.deepEqual(
    JSON.parse(JSON.stringify(normalizeTranscriptCacheEntry("\u65e7\u8bd1\u6587\u3002"))),
    { source: "", translation: "\u65e7\u8bd1\u6587\u3002" },
  );
  assert.equal(
    transcriptSourceForDisplay({ text: "so we begin" }),
    "so we begin",
  );
});

test("translated-only omits English while bilingual renders aligned English and Chinese", () => {
  const { renderTranscriptSegmentContent } = loadSidepanelHelpers();
  const segment = { id: "segment-0-0", text: "Original English sentence." };
  const translatedOnly = renderTranscriptSegmentContent(
    segment,
    "zh",
    "\u4e2d\u6587\u8bd1\u6587\u3002",
    "",
  );
  const bilingual = renderTranscriptSegmentContent(
    segment,
    "bilingual",
    "\u4e2d\u6587\u8bd1\u6587\u3002",
    "",
  );
  assert.doesNotMatch(translatedOnly, /Original English sentence/);
  assert.match(translatedOnly, /\u4e2d\u6587\u8bd1\u6587/);
  assert.match(bilingual, /transcript-original/);
  assert.match(bilingual, /Original English sentence/);
  assert.match(bilingual, /\u4e2d\u6587\u8bd1\u6587/);
});

test("subtitle formatting tags render in original and translated segment text", () => {
  const { renderTranscriptSegmentContent } = loadSidepanelHelpers();
  const html = renderTranscriptSegmentContent(
    {
      id: "segment-0-0",
      text: "Think <i>deeply</i>, <b>carefully</b>, and <u>clearly</u>.<br>Next line.",
    },
    "bilingual",
    "\u5b57\u5730<i>\u601d\u8003</i>\u7684\u3002<strong>\u91cd\u70b9</strong>",
    "",
  );

  assert.match(html, /Think <i>deeply<\/i>/);
  assert.match(html, /<b>carefully<\/b>/);
  assert.match(html, /<u>clearly<\/u>\.<br>Next line/);
  assert.match(html, /\u5b57\u5730<i>\u601d\u8003<\/i>\u7684\u3002<strong>\u91cd\u70b9<\/strong>/);
});

test("subtitle markup renderer keeps attributed and arbitrary HTML escaped", () => {
  const { renderSubtitleInlineMarkup } = loadSidepanelHelpers();
  const html = renderSubtitleInlineMarkup(
    '<img src=x onerror="alert(1)"><i onclick="alert(2)">unsafe</i><script>alert(3)</script>',
  );

  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(html, /&lt;i onclick=&quot;alert\(2\)&quot;&gt;unsafe<\/i>/);
  assert.match(html, /&lt;script&gt;alert\(3\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img\b|<i\s+onclick|<script\b/);
});

test("background rejects unsupported language fallthrough and malformed batches", () => {
  const source = read("background.js");
  const { validateTranscriptBatchRequest } = loadBackgroundHelpers();
  assert.match(source, /targetLanguage !== "zh"/);
  assert.match(source, /\["transcriptBatch", "interfaceBatch"\]/);
  assert.throws(
    () => validateTranscriptBatchRequest({ segments: [] }),
    /1 to 4 segments/,
  );
  assert.throws(
    () =>
      validateTranscriptBatchRequest({
        segments: [
          { id: "duplicate", text: "first" },
          { id: "duplicate", text: "second" },
        ],
      }),
    /unique and stable/,
  );
});

test("all AI product requests use DeepSeek non-thinking and JSON behavior", async () => {
  const deepSeekRequests = [];
  const successfulFetch = (requests) => async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "translated" } }],
      }),
    };
  };

  const deepSeek = loadBackgroundHelpers({
    fetchImpl: successfulFetch(deepSeekRequests),
  });
  const deepSeekResult = await deepSeek.requestAiCompletion({
    maxTokens: 128,
    responseFormat: { type: "json_object" },
    messages: [{ role: "user", content: "Hello." }],
  });
  assert.equal(deepSeekResult.text, "translated");
  assert.deepEqual(deepSeekRequests[0].thinking, { type: "disabled" });
  assert.deepEqual(deepSeekRequests[0].response_format, {
    type: "json_object",
  });

  const backgroundSource = read("background.js");
  assert.equal(
    (backgroundSource.match(/await requestAiCompletion\(\{/g) || []).length,
    4,
  );
  assert.doesNotMatch(backgroundSource, /disableThinking/);
  for (const callPath of [
    "handleAnalyzeTranscript",
    "cleanupNoteText",
    "handleExplainSelection",
    "callAiTranslation",
  ]) {
    assert.match(
      backgroundSource,
      new RegExp(`async function ${callPath}\\([\\s\\S]*?requestAiCompletion\\(\\{`),
    );
  }
});

test("blank-line chunks reset provider idle timeout and valid JSON succeeds", async () => {
  const timers = createFakeTimers();
  const helpers = loadBackgroundHelpers({
    setTimeoutImpl: timers.setTimeout,
    clearTimeoutImpl: timers.clearTimeout,
    fetchImpl: async () =>
      streamingResponse([
        encode("\n"),
        encode("\n"),
        encode('{"choices":[{"message":{"content":"translated"}}]}'),
      ]),
  });

  const result = await helpers.callAiTranslation("Translate.", "Hello.");
  assert.equal(result.success, true);
  assert.equal(result.text, "translated");
  assert.equal(timers.createdCount(50_000), 5);
  assert.equal(timers.activeCount(50_000), 0);
  assert.equal(timers.activeCount(120_000), 0);
});

test("provider idle silence aborts with a distinct Retry-able error", async () => {
  const timers = createFakeTimers();
  const helpers = loadBackgroundHelpers({
    setTimeoutImpl: timers.setTimeout,
    clearTimeoutImpl: timers.clearTimeout,
    fetchImpl: async (_url, { signal }) => ({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: () =>
            new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => {
                const error = new Error("aborted");
                error.name = "AbortError";
                reject(error);
              });
            }),
        }),
      },
    }),
  });

  const request = helpers.callAiTranslation("Translate.", "Hello.");
  await nextTurn();
  timers.fireActive(50_000);
  const result = await request;
  assert.equal(result.success, false);
  assert.equal(result.code, "AI_IDLE_TIMEOUT");
  assert.match(result.error, /inactive for 50 seconds.*Retry/i);
  assert.equal(timers.activeCount(120_000), 0);
});

test("blank-line keepalives cannot evade the provider hard cap", async () => {
  const timers = createFakeTimers();
  let releaseRead;
  let signal;
  const helpers = loadBackgroundHelpers({
    setTimeoutImpl: timers.setTimeout,
    clearTimeoutImpl: timers.clearTimeout,
    fetchImpl: async (_url, options) => {
      signal = options.signal;
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: () =>
              new Promise((resolve, reject) => {
                releaseRead = () => resolve({ done: false, value: encode("\n") });
                signal.addEventListener("abort", () => {
                  const error = new Error("aborted");
                  error.name = "AbortError";
                  reject(error);
                }, { once: true });
              }),
          }),
        },
      };
    },
  });

  const request = helpers.callAiTranslation("Translate.", "Hello.");
  await nextTurn();
  releaseRead();
  await nextTurn();
  releaseRead();
  await nextTurn();
  assert.equal(timers.activeCount(50_000), 1);
  timers.fireActive(120_000);
  const result = await request;
  assert.equal(result.success, false);
  assert.equal(result.code, "AI_HARD_TIMEOUT");
  assert.match(result.error, /120-second limit.*Retry/i);
  assert.equal(timers.activeCount(50_000), 0);
});

test("provider response reader accepts leading whitespace before JSON", async () => {
  const helpers = loadBackgroundHelpers({
    fetchImpl: async () =>
      streamingResponse([
        encode('  \n\t{"choices":[{"message":{"content":"ok"}}]}'),
      ]),
  });
  const result = await helpers.callAiTranslation("Translate.", "Hello.");
  assert.equal(result.success, true);
  assert.equal(result.text, "ok");
});

test("provider response reader rejects bodies over 2 MiB", async () => {
  const helpers = loadBackgroundHelpers({
    fetchImpl: async () =>
      streamingResponse([new Uint8Array(2 * 1024 * 1024 + 1)]),
  });
  const result = await helpers.callAiTranslation("Translate.", "Hello.");
  assert.equal(result.success, false);
  assert.equal(result.code, "AI_RESPONSE_TOO_LARGE");
  assert.match(result.error, /2 MiB limit/);
});

test("DeepSeek retries one empty transcript JSON response without response_format", async () => {
  const requests = [];
  const helpers = loadBackgroundHelpers({
    fetchImpl: async (url, options) => {
      if (url.startsWith("chrome-extension://")) {
        return { ok: true, text: async () => read("prompts/translation.md") };
      }
      requests.push(JSON.parse(options.body));
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: requests.length === 1
                ? ""
                : '{"segments":[{"id":"segment-0-0","text":"\u4e2d\u6587\u8bd1\u6587\u3002"}]}',
            },
          }],
        }),
      };
    },
  });
  const result = await helpers.handleTranslateContent(
    { segments: [{ id: "segment-0-0", text: "English source sentence." }] },
    "transcriptBatch",
    "zh",
    "Video",
  );
  assert.equal(result.success, true);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].response_format, { type: "json_object" });
  assert.equal(Object.hasOwn(requests[1], "response_format"), false);
  assert.equal(requests[0].max_tokens, 3072);
  assert.equal(requests[1].max_tokens, 3072);
  assert.equal(result.translatedContent.segments[0].source, "");
  assert.equal(
    Object.hasOwn(result.translatedContent.segments[0], "vocabulary"),
    false,
  );
  assert.equal(
    Object.hasOwn(result.translatedContent.segments[0], "grammar"),
    false,
  );
});

test("interface batches use the dedicated Overview and Notes translation prompt", async () => {
  const requests = [];
  const helpers = loadBackgroundHelpers({
    fetchImpl: async (url, options) => {
      if (url.startsWith("chrome-extension://")) {
        return { ok: true, text: async () => read("prompts/translation.md") };
      }
      requests.push(JSON.parse(options.body));
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: '{"segments":[{"id":"note-1","text":"\u4e2d\u6587\u7b14\u8bb0\u3002"}]}',
            },
          }],
        }),
      };
    },
  });

  const result = await helpers.handleTranslateContent(
    { segments: [{ id: "note-1", text: "Saved note." }] },
    "interfaceBatch",
    "zh",
    "Video",
  );

  assert.equal(result.success, true);
  assert.equal(result.translatedContent.segments[0].text, "\u4e2d\u6587\u7b14\u8bb0\u3002");
  assert.equal(requests[0].max_tokens, 1536);
  assert.equal(
    Object.hasOwn(result.translatedContent.segments[0], "source"),
    false,
  );
  assert.equal(
    Object.hasOwn(result.translatedContent.segments[0], "vocabulary"),
    false,
  );
  assert.match(
    requests[0].messages[0].content,
    /chapter titles, summaries, quotes, and saved notes/,
  );
});

test("translation message watchdog rejects, clears its timer, and ignores late replies", async () => {
  let timeoutCallback;
  let timeoutDelay;
  let resolveMessage;
  let clearCount = 0;
  const helpers = loadSidepanelHelpers({
    sendMessage: () =>
      new Promise((resolve) => {
        resolveMessage = resolve;
      }),
    setTimeoutImpl(callback, delay) {
      timeoutCallback = callback;
      timeoutDelay = delay;
      return 73;
    },
    clearTimeoutImpl(id) {
      assert.equal(id, 73);
      clearCount += 1;
    },
  });

  const request = helpers.sendTranslationMessage({
    action: "translateContent",
  });
  assert.equal(timeoutDelay, 130_000);
  timeoutCallback();
  await assert.rejects(request, /timed out after 130 seconds.*Retry/i);
  assert.equal(clearCount, 1);

  resolveMessage({ success: true });
  await Promise.resolve();
  assert.equal(clearCount, 1);

  let successTimeoutCallback;
  let successClearCount = 0;
  const successfulHelpers = loadSidepanelHelpers({
    sendMessage: () => Promise.resolve({ success: true }),
    setTimeoutImpl(callback) {
      successTimeoutCallback = callback;
      return 91;
    },
    clearTimeoutImpl(id) {
      assert.equal(id, 91);
      successClearCount += 1;
    },
  });
  assert.deepEqual(
    await successfulHelpers.sendTranslationMessage({
      action: "translateContent",
    }),
    { success: true },
  );
  assert.equal(successClearCount, 1);
  successTimeoutCallback();
  assert.equal(successClearCount, 1);
});

test("Chinese prompt preserves natural bilingual-learning style rules", () => {
  const prompt = read("prompts/translation.md");
  assert.match(prompt, /Translate the complete thought/);
  assert.match(prompt, /Use 你, never 您/);
  assert.match(prompt, /spaces between Chinese and adjacent English words or digits/);
  assert.match(prompt, /source-language `text`/);
  assert.match(prompt, /restored with correct punctuation/);
  assert.match(prompt, /"source"/);
  assert.doesNotMatch(prompt, /"vocabulary"/);
  assert.doesNotMatch(prompt, /"grammar"/);
  assert.match(prompt, /The text comes from raw/);
});

test("Explain returns English, Chinese, vocabulary, and grammar in one request", async () => {
  const prompt = read("prompts/explain.md");
  assert.match(prompt, /"explanation"/);
  assert.match(prompt, /"translation"/);
  assert.match(prompt, /"vocabulary"/);
  assert.match(prompt, /"grammar"/);
  assert.match(prompt, /"english"/);
  assert.match(prompt, /"chinese"/);
  assert.match(prompt, /appear verbatim in the selected text/);

  const requests = [];
  const helpers = loadBackgroundHelpers({
    fetchImpl: async (url, options) => {
      if (url.startsWith("chrome-extension://")) {
        return { ok: true, text: async () => read("prompts/explain.md") };
      }
      requests.push(JSON.parse(options.body));
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content:
                '{"explanation":"Caching stores data for reuse.","translation":"缓存会保存数据以便复用。","vocabulary":[{"term":"caching","english":"storing data for reuse","chinese":"缓存"}],"grammar":[{"point":"be going to","explanation":"表示将来的计划。"}]}',
            },
          }],
        }),
      };
    },
  });

  const result = await helpers.handleExplainSelection(
    "We are going to talk about caching.",
    "So today we are going to talk about caching.",
    "Video",
  );

  assert.equal(result.success, true);
  assert.equal(result.explanation, "Caching stores data for reuse.");
  assert.equal(result.translation, "缓存会保存数据以便复用。");
  assert.deepEqual(JSON.parse(JSON.stringify(result.vocabulary)), [
    {
      term: "caching",
      english: "storing data for reuse",
      chinese: "缓存",
    },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(result.grammar)), [
    { point: "be going to", explanation: "表示将来的计划。" },
  ]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].response_format.type, "json_object");
  assert.match(
    requests[0].messages[1].content,
    /We are going to talk about caching/,
  );
});


test("subtitle mirror reads the rendered row and skips pending translations", () => {
  const { subtitleOverlayTextFromRow } = loadSidepanelHelpers();
  const makeEl = (text, classes = []) => ({
    textContent: text,
    classList: { contains: (name) => classes.includes(name) },
  });

  const translatedRow = {
    querySelector(selector) {
      if (selector === ".transcript-original") return makeEl("Hello.");
      if (selector === ".transcript-text") return null;
      if (selector === ".transcript-translation") return makeEl("你好。");
      return null;
    },
  };
  const translated = subtitleOverlayTextFromRow(translatedRow);
  assert.equal(translated.original, "Hello.");
  assert.equal(translated.translation, "你好。");

  const pendingRow = {
    querySelector(selector) {
      if (selector === ".transcript-original") return null;
      if (selector === ".transcript-text") return makeEl("Legacy row.");
      if (selector === ".transcript-translation") {
        return makeEl("Waiting for translation...", ["translation-pending"]);
      }
      return null;
    },
  };
  const pending = subtitleOverlayTextFromRow(pendingRow);
  assert.equal(pending.original, "Legacy row.");
  assert.equal(pending.translation, "");
});

test("the side panel mirrors its highlighted row to the video", async () => {
  const sent = [];
  const row = {
    dataset: { seconds: "10" },
    querySelector(selector) {
      if (selector === ".transcript-original") {
        return {
          textContent: "Hello.",
          classList: { contains: () => false },
        };
      }
      if (selector === ".transcript-text") return null;
      if (selector === ".transcript-translation") {
        return {
          textContent: "你好。",
          classList: { contains: () => false },
        };
      }
      return null;
    },
  };

  const helpers = loadSidepanelHelpers({
    storageSeed: {
      ytd_settings: { subtitleOverlayEnabled: true },
    },
    sendMessage: async (message) => {
      sent.push(message);
      return { success: true };
    },
    querySelector: (selector) =>
      selector === "#transcriptList .transcript-entry.active-playback"
        ? row
        : null,
  });

  await helpers.loadSubtitleOverlayPreference();
  helpers.syncSubtitleOverlayFromActiveRow();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, "relayToContent");
  assert.equal(sent[0].payload.action, "showVideoSubtitle");
  assert.equal(sent[0].payload.original, "Hello.");
  assert.equal(sent[0].payload.translation, "你好。");
  assert.equal(sent[0].payload.enabled, true);

  // An unchanged row only heartbeats, so it is not resent immediately.
  helpers.syncSubtitleOverlayFromActiveRow();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1);

  helpers.hideSubtitleOverlayOnPage();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 2);
  assert.equal(sent[1].payload.visible, false);
});

test("turning the setting off clears the on-video subtitle mirror", async () => {
  const sent = [];
  const helpers = loadSidepanelHelpers({
    storageSeed: { ytd_settings: { subtitleOverlayEnabled: false } },
    sendMessage: async (message) => {
      sent.push(message);
      return { success: true };
    },
  });

  await helpers.loadSubtitleOverlayPreference();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, "relayToContent");
  assert.equal(sent[0].payload.action, "showVideoSubtitle");
  assert.equal(sent[0].payload.visible, false);
  assert.equal(sent[0].payload.enabled, false);
});

test("subtitle mirror lines follow the panel language mode", () => {
  const { subtitleOverlayLinesForSegment } = loadSidepanelHelpers();
  const segment = { id: "segment-0-0", text: "Hello." };
  const entry = { source: "Hello.", translation: "你好。" };

  const bilingual = subtitleOverlayLinesForSegment(segment, entry, "bilingual");
  assert.equal(bilingual.original, "Hello.");
  assert.equal(bilingual.translation, "你好。");

  const chinese = subtitleOverlayLinesForSegment(segment, entry, "zh");
  assert.equal(chinese.original, "");
  assert.equal(chinese.translation, "你好。");

  const original = subtitleOverlayLinesForSegment(segment, entry, "original");
  assert.equal(original.original, "Hello.");
  assert.equal(original.translation, "");

  const pending = subtitleOverlayLinesForSegment(
    segment,
    { source: "Hello.", translation: "" },
    "zh",
  );
  assert.equal(pending.original, "Hello.");
  assert.equal(pending.translation, "");

  const markup = subtitleOverlayLinesForSegment(
    { id: "segment-1-0", text: "<i>Hello</i><br>world" },
    { source: "", translation: "<b>你好</b><br>世界" },
    "bilingual",
  );
  assert.equal(markup.original, "Hello world");
  assert.equal(markup.translation, "你好 世界");
});

test("the subtitle mirror carries the panel's karaoke word index", async () => {
  const sent = [];
  const words = [
    { classList: { contains: (name) => name === "karaoke-sung" } },
    { classList: { contains: (name) => name === "karaoke-current" } },
    { classList: { contains: () => false } },
  ];
  const row = {
    dataset: { seconds: "10" },
    querySelector(selector) {
      if (selector === ".transcript-original") {
        return {
          textContent: "one two three",
          classList: { contains: () => false },
        };
      }
      if (selector === ".transcript-text") return null;
      if (selector === ".transcript-translation") {
        return {
          textContent: "一 二 三",
          classList: { contains: () => false },
        };
      }
      return null;
    },
    querySelectorAll(selector) {
      return selector === ".karaoke-word" ? words : [];
    },
  };

  const helpers = loadSidepanelHelpers({
    storageSeed: { ytd_settings: { subtitleOverlayEnabled: true } },
    sendMessage: async (message) => {
      sent.push(message);
      return { success: true };
    },
    querySelector: (selector) =>
      selector === "#transcriptList .transcript-entry.active-playback"
        ? row
        : null,
  });

  await helpers.loadSubtitleOverlayPreference();
  helpers.syncSubtitleOverlayFromActiveRow();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.wordIndex, 1);
});
