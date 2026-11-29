const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const contentScript = fs.readFileSync(
  path.resolve(__dirname, "..", "content.js"),
  "utf8",
);

const OVERLAY_ID = "ytd-subtitle-overlay";
const TOGGLE_ID = "ytd-subtitle-toggle";

function createStyle() {
  const style = {};
  let cssText = "";
  Object.defineProperty(style, "cssText", {
    get() {
      return cssText;
    },
    set(value) {
      cssText = String(value);
      for (const part of cssText.split(";")) {
        const colon = part.indexOf(":");
        if (colon < 0) continue;
        const name = part.slice(0, colon).trim();
        if (!name) continue;
        const camel = name.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
        style[camel] = part.slice(colon + 1).trim();
      }
    },
  });
  return style;
}

class FakeElement {
  constructor(tagName = "div") {
    this.tagName = tagName;
    this.id = "";
    this.children = [];
    this.parentElement = null;
    this.isConnected = true;
    this.style = createStyle();
    this.listeners = {};
    this.attributes = {};
    this.classList = { contains: () => false };
    this.clientWidth = 800;
    this._text = "";
  }

  get textContent() {
    if (this.children.length) {
      return this.children.map((child) => child.textContent ?? "").join("");
    }
    return this._text;
  }

  set textContent(value) {
    this._text = String(value);
    this.children = [];
  }

  appendChild(child) {
    if (child.parentElement) child.parentElement.removeChild(child);
    this.children.push(child);
    child.parentElement = this;
    child.isConnected = true;
    return child;
  }

  removeChild(child) {
    this.children = this.children.filter((candidate) => candidate !== child);
    child.parentElement = null;
    child.isConnected = false;
  }

  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
    this.isConnected = false;
  }

  addEventListener(type, listener) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(listener);
  }

  dispatch(type, event = {}) {
    for (const listener of this.listeners[type] || []) listener(event);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }
}

function createHarness() {
  let now = 0;
  let nextTimerId = 1;
  let messageListener = null;
  const timers = new Map();
  const created = [];
  const documentListeners = {};

  const document = {
    readyState: "loading",
    body: new FakeElement("body"),
    addEventListener(type, listener) {
      documentListeners[type] = listener;
    },
    createElement(tagName) {
      const element = new FakeElement(tagName);
      created.push(element);
      return element;
    },
    createTextNode(text) {
      return {
        nodeType: 3,
        textContent: String(text),
        parentElement: null,
        isConnected: true,
        remove() {},
      };
    },
    getElementById(id) {
      return created.find(
        (element) => element.id === id && element.isConnected,
      );
    },
    querySelector(selector) {
      if (selector.includes("movie_player") || selector.includes("html5-video-player")) {
        return player;
      }
      return null;
    },
    querySelectorAll(selector) {
      if (!selector.startsWith("#")) return [];
      const id = selector.slice(1);
      return created.filter((element) => element.id === id);
    },
  };

  const context = vm.createContext({
    console,
    document,
    window: {
      location: { pathname: "/watch" },
      addEventListener() {},
      getComputedStyle(element) {
        return { position: element.style.position || "static" };
      },
    },
    chrome: {
      runtime: {
        onMessage: {
          addListener(listener) {
            messageListener = listener;
          },
        },
        async sendMessage() {
          return { success: true };
        },
      },
    },
    URLSearchParams,
    MutationObserver: class {
      observe() {}
    },
    setTimeout(callback, delay = 0) {
      const id = nextTimerId++;
      timers.set(id, { callback, at: now + Number(delay || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setInterval() {
      return nextTimerId++;
    },
    clearInterval() {},
  });

  let player = null;
  function resetPlayer() {
    player = document.createElement("div");
    player.id = "movie_player";
  }
  resetPlayer();

  vm.runInContext(contentScript, context);

  return {
    document,
    documentListeners,
    get player() {
      return player;
    },
    send(message) {
      messageListener(message, {}, () => {});
    },
    click(element) {
      element.dispatch("click", {
        preventDefault() {},
        stopPropagation() {},
      });
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let selectedId = null;
        let selected = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (
            !selected ||
            timer.at < selected.at ||
            (timer.at === selected.at && id < selectedId)
          ) {
            selectedId = id;
            selected = timer;
          }
        }
        if (!selected) break;
        timers.delete(selectedId);
        now = selected.at;
        selected.callback();
      }
      now = target;
    },
  };
}

function subtitleMessage(original, extra = {}) {
  return {
    action: "showVideoSubtitle",
    enabled: true,
    original,
    translation: "译文",
    ...extra,
  };
}

test("a subtitle message creates the overlay and the player toggle", () => {
  const harness = createHarness();
  harness.send(subtitleMessage("Hello."));

  const overlay = harness.document.getElementById(OVERLAY_ID);
  const toggle = harness.document.getElementById(TOGGLE_ID);

  assert.ok(overlay);
  assert.equal(overlay.style.display, "block");
  assert.ok(toggle);
  assert.equal(toggle.parentElement, harness.player);
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(toggle._ytdLabel.textContent, "Subtitles");
});

test("the player toggle hides and restores the latest row", () => {
  const harness = createHarness();
  harness.send(subtitleMessage("Hello."));

  const overlay = harness.document.getElementById(OVERLAY_ID);
  const toggle = harness.document.getElementById(TOGGLE_ID);

  harness.click(toggle);
  assert.equal(overlay.style.display, "none");
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.equal(toggle._ytdLabel.textContent, "Subtitles off");

  // Heartbeats keep caching rows without overriding the user's choice.
  harness.send(subtitleMessage("Second line."));
  assert.equal(overlay.style.display, "none");
  assert.equal(overlay._ytdOriginal.textContent, "");

  harness.click(toggle);
  assert.equal(overlay.style.display, "block");
  assert.equal(overlay._ytdOriginal.textContent, "Second line.");
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
});

test("turning the setting off removes the toggle and resets the choice", () => {
  const harness = createHarness();
  harness.send(subtitleMessage("Hello."));
  harness.click(harness.document.getElementById(TOGGLE_ID));

  harness.send({ action: "showVideoSubtitle", enabled: false, visible: false });
  assert.equal(harness.document.getElementById(TOGGLE_ID), undefined);
  assert.equal(
    harness.document.getElementById(OVERLAY_ID).style.display,
    "none",
  );

  harness.send(subtitleMessage("Fresh start."));
  const toggle = harness.document.getElementById(TOGGLE_ID);
  assert.ok(toggle);
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
});

test("the toggle disappears when the panel stops sending", () => {
  const harness = createHarness();
  harness.send(subtitleMessage("Hello."));

  harness.advance(4000);
  assert.ok(harness.document.getElementById(TOGGLE_ID));

  // A heartbeat restarts the activity window.
  harness.send(subtitleMessage("Hello again."));
  harness.advance(4000);
  assert.ok(harness.document.getElementById(TOGGLE_ID));

  harness.advance(2000);
  assert.equal(harness.document.getElementById(TOGGLE_ID), undefined);
});

test("mouse activity fades the toggle in and out", () => {
  const harness = createHarness();
  harness.send(subtitleMessage("Hello."));
  const toggle = harness.document.getElementById(TOGGLE_ID);

  assert.equal(toggle.style.opacity, "0");
  harness.player.dispatch("mousemove");
  assert.equal(toggle.style.opacity, "1");
  assert.equal(toggle.style.pointerEvents, "auto");

  harness.player.dispatch("mouseleave");
  assert.equal(toggle.style.opacity, "0");
  assert.equal(toggle.style.pointerEvents, "none");
});

test("recreating the toggle does not duplicate player listeners", () => {
  const harness = createHarness();
  harness.send(subtitleMessage("Hello."));
  const boundOnce = harness.player.listeners.mousemove.length;

  harness.send({ action: "showVideoSubtitle", enabled: false, visible: false });
  harness.send(subtitleMessage("Hello again."));

  assert.equal(boundOnce, 1);
  assert.equal(harness.player.listeners.mousemove.length, 1);
});

test("navigating to another video starts with subtitles shown", () => {
  const harness = createHarness();
  harness.send(subtitleMessage("Hello."));
  harness.click(harness.document.getElementById(TOGGLE_ID));
  assert.equal(
    harness.document.getElementById(OVERLAY_ID).style.display,
    "none",
  );

  harness.documentListeners["yt-navigate-finish"]();
  assert.equal(harness.document.getElementById(TOGGLE_ID), undefined);

  harness.send(subtitleMessage("Next video."));
  assert.equal(
    harness.document.getElementById(OVERLAY_ID).style.display,
    "block",
  );
  assert.equal(
    harness.document.getElementById(TOGGLE_ID).getAttribute("aria-pressed"),
    "true",
  );
});
