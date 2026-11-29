/**
 * CONTENT SCRIPT
 *
 * This script runs ON the YouTube page itself. It can see and modify
 * the YouTube page DOM (the HTML elements).
 *
 * It handles:
 * 1. Extracting video info (title, channel name) from the page
 * 2. Injecting "key moment" markers onto YouTube's progress bar
 * 3. Adding a "Digest" button to YouTube's action bar (next to Share/Save)
 *
 * Think of it like a robot sitting inside the YouTube tab,
 * reading the page and making small visual changes.
 */

const DEBUG = false;
const debugLog = (...args) => {
  if (DEBUG) console.log(...args);
};

// ============================================================
// GLOBAL STATE
// ============================================================

let ytdNoteButton = null;
let ytdNoteButtonTimer = null;
let ytdNoteKeyboardListenerAdded = false;
let ytdNoteButtonRetryTimer = null;
let ytdDigestButton = null;
let digestButtonObserver = null;
let digestButtonReconcileTimer = null;
let digestButtonResizeListenerAdded = false;

// --- On-video subtitle overlay ---
let ytdSubtitleOverlayTimer = null;
let ytdSubtitleResizeListenerAdded = false;
let ytdSubtitleToggle = null;
let ytdSubtitleToggleIdleTimer = null;
let ytdSubtitleToggleActiveTimer = null;
let ytdSubtitleHiddenByUser = false;
let ytdLastSubtitlePayload = null;

// ============================================================
// INITIALIZATION
// ============================================================

/**
 * When the page loads, inject our Digest button and Note button.
 * We wait a bit for YouTube's UI to fully render.
 */
function init() {
  // Register the global "n" keyboard shortcut once
  if (!ytdNoteKeyboardListenerAdded) {
    document.addEventListener("keydown", handleNoteKeyboardShortcut);
    ytdNoteKeyboardListenerAdded = true;
  }

  // Try to inject the buttons immediately
  injectDigestButton();
  tryInjectNoteButton();

  // Also set up an observer to handle YouTube's dynamic content loading
  // (YouTube is an SPA, so elements appear/disappear as you navigate)
  setupButtonObserver();
  setupDigestButtonResizeListener();
  initSubtitles();
}

/**
 * Attempts to inject the note button. If the player container isn't ready yet,
 * retry a few times with a short delay. YouTube renders the player asynchronously
 * after navigation, so a single immediate attempt can miss it.
 */
function tryInjectNoteButton() {
  if (!window.location.pathname.includes("/watch")) return;

  // Clear any existing retry so we don't stack timers
  if (ytdNoteButtonRetryTimer) {
    clearInterval(ytdNoteButtonRetryTimer);
    ytdNoteButtonRetryTimer = null;
  }

  let attempts = 0;
  const maxAttempts = 30; // ~3 seconds of retrying

  function attempt() {
    attempts++;
    const playerContainer = document.querySelector(
      "#movie_player.html5-video-player, #movie_player, .html5-video-player",
    );

    if (playerContainer) {
      injectNoteButton();
      if (ytdNoteButtonRetryTimer) {
        clearInterval(ytdNoteButtonRetryTimer);
        ytdNoteButtonRetryTimer = null;
      }
      return;
    }

    if (attempts >= maxAttempts) {
      debugLog(
        "[YouTube Digest Content] Player container not found after retries, giving up",
      );
      if (ytdNoteButtonRetryTimer) {
        clearInterval(ytdNoteButtonRetryTimer);
        ytdNoteButtonRetryTimer = null;
      }
    }
  }

  attempt();
  if (!ytdNoteButton || !ytdNoteButton.isConnected) {
    ytdNoteButtonRetryTimer = setInterval(attempt, 100);
  }
}

// Run init when DOM is ready
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}

// ============================================================
// MESSAGE HANDLING
// ============================================================

/**
 * Listen for messages from the side panel or background script.
 * When they ask for video info, we read it from the page.
 * When they send key moments, we highlight them on the progress bar.
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  debugLog("[YouTube Digest Content] Received message:", message.action, message);

  if (message.action === "getVideoInfo") {
    // Read video title and channel name from the page
    const info = extractVideoInfo();
    debugLog("[YouTube Digest Content] Returning video info:", info);
    sendResponse(info);
    return false; // Synchronous response
  }

  if (message.action === "highlightMoments") {
    // Key moment markers disabled — chapters are shown in the side panel only.
    sendResponse({ success: true });
    return false;
  }

  if (message.action === "getCurrentTime") {
    // Return the current video playback time (used by auto-scroll)
    const video = document.querySelector("video.html5-main-video");
    const player = findPlayerContainer();
    sendResponse({
      // Sub-second precision drives karaoke word highlighting.
      currentTime: video ? Math.round(video.currentTime * 1000) / 1000 : 0,
      paused: video ? video.paused : true,
      adShowing: !!(
        player &&
        player.classList &&
        player.classList.contains("ad-showing")
      ),
    });
    return false;
  }

  if (message.action === "seekTo") {
    // Jump the video to a specific timestamp
    debugLog("[YouTube Digest Content] Seeking to:", message.seconds);
    seekToTimestamp(message.seconds);
    sendResponse({ success: true });
    return false;
  }

  if (message.action === "showNoteSavedFeedback") {
    // Show brief feedback that note was saved
    showNoteSavedToast(message.note);
    sendResponse({ success: true });
    return false;
  }

  if (message.action === "showVideoSubtitle") {
    // The side panel mirrors its currently highlighted transcript row here.
    showVideoSubtitle(message);
    sendResponse({ success: true });
    return false;
  }

  // Unknown action - still send a response to prevent hanging
  debugLog("[YouTube Digest Content] Unknown action:", message.action);
  sendResponse({ success: false, error: "Unknown action" });
  return false;
});

// ============================================================
// DIGEST BUTTON INJECTION
// ============================================================

/**
 * Injects a "Digest" button into YouTube's action bar.
 * The button appears next to Share, Save, etc. below the video.
 *
 * When clicked, it opens the YouTube Digest side panel.
 */
function isVisibleDigestHost(element) {
  if (!element || !element.isConnected) return false;

  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;

  const style = window.getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden";
}

/**
 * YouTube keeps hidden copies of its responsive action toolbar in the DOM.
 * querySelector() can return one of those 0x0 copies before the toolbar the
 * viewer can actually see, so inspect every candidate and resolve the native
 * button group inside the visible action row for the current video.
 */
function findDigestButtonHost() {
  const primaryActionRows = Array.from(
    document.querySelectorAll("ytd-watch-metadata #actions-inner"),
  );

  for (const actionRow of primaryActionRows) {
    if (!isVisibleDigestHost(actionRow)) continue;

    const visibleButtonGroup = Array.from(
      actionRow.querySelectorAll("#top-level-buttons-computed"),
    ).find(isVisibleDigestHost);
    if (visibleButtonGroup) return visibleButtonGroup;
  }

  const fallbackCandidates = Array.from(
    document.querySelectorAll(
      "ytd-watch-metadata #actions #top-level-buttons-computed, " +
        "ytd-watch-metadata #top-level-buttons-computed, " +
        "#primary #actions #top-level-buttons-computed",
    ),
  );

  return (
    fallbackCandidates.find(
      (candidate) =>
        isVisibleDigestHost(candidate) &&
        (candidate.closest("ytd-watch-metadata") ||
          candidate.closest("#primary")),
    ) || null
  );
}

function createDigestButton() {
  const digestButton = document.createElement("button");
  digestButton.id = "ytd-digest-button";
  digestButton.type = "button";
  digestButton.setAttribute("aria-label", "Open YouTube Digest");
  digestButton.innerHTML = `<span class="ytd-digest-label">Digest</span>`;

  // Style the button — rounded pill in our green accent, sized to sit
  // comfortably among YouTube's native action buttons.
  digestButton.style.cssText = `
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 0 18px;
    height: 36px;
    border: none;
    border-radius: 18px;
    background: #389500;
    color: white;
    font-family: "Roboto", "Arial", sans-serif;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    margin-right: 8px;
    transition: background 0.2s, transform 0.1s;
    flex: 0 0 auto;
    align-self: center;
    width: max-content;
    min-width: max-content;
    max-width: max-content;
    white-space: nowrap;
  `;

  // Hover effects
  digestButton.addEventListener("mouseenter", () => {
    digestButton.style.background = "#2f7d00";
    digestButton.style.transform = "scale(1.02)";
  });

  digestButton.addEventListener("mouseleave", () => {
    digestButton.style.background = "#389500";
    digestButton.style.transform = "scale(1)";
  });

  // Click handler — open the side panel
  digestButton.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();

    debugLog("[YouTube Digest] Digest button clicked");

    // Send message to background script to open side panel
    try {
      const result = await chrome.runtime.sendMessage({
        action: "openSidePanel",
      });
      debugLog("[YouTube Digest] openSidePanel response:", result);
    } catch (err) {
      console.error("[YouTube Digest] Failed to open side panel:", err);
    }
  });

  ytdDigestButton = digestButton;
  return digestButton;
}

/**
 * Reconciles the Digest button with YouTube's currently visible action row.
 * This is intentionally idempotent because YouTube rebuilds its watch page
 * during navigation and at responsive breakpoints.
 */
function injectDigestButton() {
  const existingButtons = Array.from(
    document.querySelectorAll("#ytd-digest-button"),
  );

  if (!window.location.pathname.includes("/watch")) {
    existingButtons.forEach((button) => button.remove());
    ytdDigestButton = null;
    return false;
  }

  const actionsContainer = findDigestButtonHost();
  if (!actionsContainer) {
    debugLog("[YouTube Digest Content] Visible actions container not found yet");
    return false;
  }

  let digestButton = existingButtons.find(
    (button) => button === ytdDigestButton,
  );

  if (!digestButton) {
    existingButtons.forEach((button) => button.remove());
    existingButtons.length = 0;
    digestButton = createDigestButton();
  }

  existingButtons.forEach((button) => {
    if (button !== digestButton) button.remove();
  });

  if (digestButton.parentElement !== actionsContainer) {
    // YouTube turns #actions-inner into a vertical flex column at narrow
    // breakpoints. A direct child there stretches into a full-width second
    // row, so keep Digest inside the native horizontal button group and
    // prepend it to preserve visibility when space is limited.
    actionsContainer.insertBefore(digestButton, actionsContainer.firstChild);
  }

  debugLog("[YouTube Digest Content] Digest button reconciled");
  return true;
}

function scheduleDigestButtonReconciliation(delay = 80) {
  if (digestButtonReconcileTimer) {
    clearTimeout(digestButtonReconcileTimer);
  }

  digestButtonReconcileTimer = setTimeout(() => {
    digestButtonReconcileTimer = null;
    injectDigestButton();
  }, delay);
}

function setupDigestButtonResizeListener() {
  if (digestButtonResizeListenerAdded) return;

  window.addEventListener("resize", () => {
    scheduleDigestButtonReconciliation(120);
  });
  digestButtonResizeListenerAdded = true;
}

/**
 * Sets up a MutationObserver to watch for YouTube's dynamic content changes.
 * When the action buttons container appears (after navigation), we inject our button.
 */
function setupButtonObserver() {
  if (digestButtonObserver) return;

  digestButtonObserver = new MutationObserver(() => {
    // Check if we need to inject the buttons
    if (window.location.pathname.includes("/watch")) {
      scheduleDigestButtonReconciliation();
      if (!ytdNoteButton || !ytdNoteButton.isConnected) {
        tryInjectNoteButton();
      }
    }
  });

  // Watch the entire body for changes (YouTube rebuilds large chunks of the DOM)
  digestButtonObserver.observe(document.body, {
    childList: true,
    subtree: true,
  });
}

// ============================================================
// NOTE BUTTON (Overlay on Video Player)
// ============================================================

/**
 * Injects a "Note" button overlay on top of the YouTube video player.
 * The button appears when the mouse enters or moves over the player and hides
 * after the cursor stays still for more than 2 seconds or leaves the player.
 */
function injectNoteButton() {
  // Don't inject if we're not on a video page
  if (!window.location.pathname.includes("/watch")) return;

  // Don't inject if button already exists and is properly tracked.
  // If a stale button exists (e.g., from a previous content-script instance),
  // remove it and re-inject so event listeners are attached to the live one.
  const existingButton = document.getElementById("ytd-note-button");
  if (existingButton) {
    if (ytdNoteButton === existingButton && existingButton.isConnected) {
      return; // already injected and connected
    }
    existingButton.remove();
  }

  // Find the video player container. YouTube rebuilds this dynamically, so
  // we try the most common selectors.
  const playerContainer = document.querySelector(
    "#movie_player.html5-video-player, " +
      "#movie_player, " +
      ".html5-video-player",
  );

  if (!playerContainer) {
    debugLog(
      "[YouTube Digest Content] Player container not found yet, will retry",
    );
    return;
  }

  // Ensure the player container has relative positioning for absolute children
  if (
    window.getComputedStyle(playerContainer).position === "static" ||
    !playerContainer.style.position
  ) {
    playerContainer.style.position = "relative";
  }

  debugLog("[YouTube Digest Content] Injecting note button");

  // Create the note button — a soft rounded pill that floats over the player
  const noteButton = document.createElement("button");
  noteButton.id = "ytd-note-button";
  noteButton.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" style="margin-right: 7px;">
      <path d="M12 20h9"></path>
      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
    </svg>
    <span>Note</span>
  `;

  // Soft rounded pill in the green accent, with a gentle shadow.
  // Start hidden; visibility is controlled by mouse activity.
  noteButton.style.cssText = `
    position: absolute;
    top: 16px;
    right: 16px;
    z-index: 9999;
    display: flex;
    align-items: center;
    padding: 9px 16px;
    background: #389500;
    color: white;
    border: none;
    border-radius: 999px;
    font-family: system-ui, -apple-system, "Roboto", sans-serif;
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.2px;
    cursor: pointer;
    transition: opacity 0.18s ease, transform 0.18s ease, background 0.18s ease, box-shadow 0.18s ease;
    opacity: 0;
    pointer-events: none;
    box-shadow: 0 4px 14px rgba(0,0,0,0.3);
  `;

  ytdNoteButton = noteButton;

  // Show button when mouse enters or moves over the player.
  // Hide after 2 seconds of idle or when the mouse leaves.
  playerContainer.addEventListener("mouseenter", () => {
    showNoteButton();
    resetNoteButtonTimer();
  });

  playerContainer.addEventListener("mousemove", () => {
    showNoteButton();
    resetNoteButtonTimer();
  });

  playerContainer.addEventListener("mouseleave", () => {
    clearTimeout(ytdNoteButtonTimer);
    ytdNoteButtonTimer = null;
    hideNoteButton();
  });

  // Hover effect — lift slightly
  noteButton.addEventListener("mouseenter", () => {
    noteButton.style.background = "#2f7d00";
    noteButton.style.boxShadow = "0 6px 18px rgba(0,0,0,0.35)";
    noteButton.style.transform = "translateY(-1px)";
  });

  noteButton.addEventListener("mouseleave", () => {
    noteButton.style.background = "#389500";
    noteButton.style.boxShadow = "0 4px 14px rgba(0,0,0,0.3)";
    noteButton.style.transform = "translateY(0)";
  });

  // Click handler — save the current moment as a note
  noteButton.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    await saveCurrentNote();
  });

  playerContainer.appendChild(noteButton);

  debugLog("[YouTube Digest Content] Note button injected");
}

function showNoteButton() {
  if (!ytdNoteButton) return;
  ytdNoteButton.style.opacity = "1";
  ytdNoteButton.style.pointerEvents = "auto";
}

function hideNoteButton() {
  if (!ytdNoteButton) return;
  ytdNoteButton.style.opacity = "0";
  ytdNoteButton.style.pointerEvents = "none";
}

function resetNoteButtonTimer() {
  clearTimeout(ytdNoteButtonTimer);
  ytdNoteButtonTimer = setTimeout(() => {
    hideNoteButton();
  }, 2000);
}

/**
 * Handles the "n" keyboard shortcut for saving a note.
 * Only triggers on YouTube watch pages and when the user is not typing
 * in an input field.
 */
function handleNoteKeyboardShortcut(e) {
  if (!window.location.pathname.includes("/watch")) return;
  if (e.key !== "n" && e.key !== "N") return;

  // Ignore if the user is typing in an input/textarea/contenteditable
  const active = document.activeElement;
  if (
    active &&
    (active.tagName === "INPUT" ||
      active.tagName === "TEXTAREA" ||
      active.isContentEditable)
  ) {
    return;
  }

  // Prevent YouTube's own "n" shortcut (e.g. next video in playlist)
  e.preventDefault();
  e.stopPropagation();

  // Show brief visual feedback on the button, then save
  showNoteButton();
  resetNoteButtonTimer();
  saveCurrentNote();
}

/**
 * Captures the current timestamp and saves it as a note.
 */
async function saveCurrentNote() {
  debugLog("[YouTube Digest] Saving note");

  const video = document.querySelector("video.html5-main-video");
  if (!video) {
    console.error("[YouTube Digest] No video element found");
    return;
  }

  // Go back 3 seconds to capture what was just said (user reacts after hearing it)
  const currentTime = Math.max(0, Math.floor(video.currentTime) - 3);
  const videoInfo = extractVideoInfo();
  const videoId = new URLSearchParams(window.location.search).get("v");

  const noteButton = ytdNoteButton;
  const originalContent = noteButton ? noteButton.innerHTML : "";

  if (noteButton) {
    noteButton.innerHTML =
      '<span style="letter-spacing: 0.2px;">SAVING...</span>';
    noteButton.style.pointerEvents = "none";
  }

  try {
    const result = await chrome.runtime.sendMessage({
      action: "saveNote",
      videoId: videoId,
      timestamp: currentTime,
      videoTitle: videoInfo.title,
      channelName: videoInfo.channelName,
    });

    if (result.success) {
      if (noteButton) {
        noteButton.innerHTML =
          '<span style="letter-spacing: 0.2px;">SAVED</span>';
        noteButton.style.background = "#7c8b6f";
      }
      showNoteSavedToast(result.note);
    } else {
      if (noteButton) {
        noteButton.innerHTML =
          '<span style="letter-spacing: 0.2px;">ERROR</span>';
      }
      console.error("[YouTube Digest] Save note error:", result.error);
    }
  } catch (err) {
    if (noteButton) {
      noteButton.innerHTML =
        '<span style="letter-spacing: 0.2px;">ERROR</span>';
    }
    console.error("[YouTube Digest] Save note exception:", err);
  }

  setTimeout(() => {
    if (noteButton) {
      noteButton.innerHTML = originalContent;
      noteButton.style.background = "#389500";
      noteButton.style.pointerEvents = "auto";
    }
  }, 2000);
}

/**
 * Shows a toast notification when a note is saved.
 */
function showNoteSavedToast(note) {
  // Remove existing toast
  const existing = document.getElementById("ytd-note-toast");
  if (existing) existing.remove();

  const toast = document.createElement("div");
  toast.id = "ytd-note-toast";
  toast.innerHTML = `
    <div style="font-weight: 700; margin-bottom: 6px; color: #389500;">Note saved</div>
    <div style="font-size: 12px; color: #6b6258; margin-bottom: 8px;">${escapeHtmlForContent(note.timestamp)} — ${escapeHtmlForContent(note.videoTitle)}</div>
    <div style="font-size: 13px; line-height: 1.55; color: #2e2a24;">"${escapeHtmlForContent(note.text)}"</div>
    <div style="margin-top: 10px; font-size: 11px;">
      <a href="${escapeHtmlForContent(note.timestampedUrl)}" style="color: #389500; font-weight: 600; text-decoration: none;">Copy link</a>
    </div>
  `;

  toast.style.cssText = `
    position: fixed;
    bottom: 20px;
    right: 20px;
    z-index: 999999;
    background: #ffffff;
    border: 1px solid #ece5d9;
    border-radius: 14px;
    padding: 16px 20px;
    max-width: 350px;
    box-shadow: 0 12px 32px rgba(50, 42, 32, 0.2);
    font-family: system-ui, -apple-system, "Roboto", sans-serif;
    animation: ytdSlideIn 0.3s ease;
  `;

  // Add animation keyframes
  const style = document.createElement("style");
  style.textContent = `
    @keyframes ytdSlideIn {
      from { transform: translateX(100%); opacity: 0; }
      to { transform: translateX(0); opacity: 1; }
    }
  `;
  document.head.appendChild(style);

  // Copy link handler
  toast.querySelector("a").addEventListener("click", async (e) => {
    e.preventDefault();
    try {
      await navigator.clipboard.writeText(note.timestampedUrl);
      e.target.textContent = "Copied";
    } catch (err) {
      console.error("Copy failed:", err);
    }
  });

  document.body.appendChild(toast);

  // Auto-dismiss after 5 seconds
  setTimeout(() => {
    toast.style.animation = "ytdSlideIn 0.3s ease reverse";
    setTimeout(() => toast.remove(), 300);
  }, 5000);
}

// ============================================================
// ON-VIDEO SUBTITLE MIRROR
// ============================================================

// The side panel owns transcript timing, segmentation, and translation. It
// sends the row it currently highlights, and this section only renders that
// row over the player. One pipeline means the overlay always matches the panel
// and never triggers extra DeepSeek requests.

const SUBTITLE_OVERLAY_ID = "ytd-subtitle-overlay";
const SUBTITLE_HIDE_AFTER_MS = 5000;
const SUBTITLE_TOGGLE_ID = "ytd-subtitle-toggle";
const SUBTITLE_TOGGLE_IDLE_MS = 2000;
const SUBTITLE_TOGGLE_ACTIVE_MS = SUBTITLE_HIDE_AFTER_MS;
// Marks the player element as handled by THIS content-script instance. A plain
// boolean would survive an extension reload and stop the new instance from
// binding its handlers.
const SUBTITLE_TOGGLE_HOVER_TOKEN = {};

const SUBTITLE_TOGGLE_ICON = `
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
       stroke="currentColor" stroke-width="2" aria-hidden="true">
    <rect x="3" y="5" width="18" height="14" rx="2"></rect>
    <path d="M7 12h3M14 12h3"></path>
  </svg>
`;

function findPlayerContainer() {
  return document.querySelector(
    "#movie_player.html5-video-player, #movie_player, .html5-video-player",
  );
}

function normalizeSubtitleLine(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim();
}

function updateSubtitleOverlayScale(overlay, player) {
  const width = player.clientWidth || 0;
  const size = Math.max(15, Math.min(30, Math.round(width * 0.021) || 15));
  overlay.style.fontSize = `${size}px`;
}

function ensureSubtitleOverlay(player) {
  if (!player) return null;

  let overlay = document.getElementById(SUBTITLE_OVERLAY_ID);
  if (overlay && overlay.isConnected && overlay.parentElement === player) {
    if (overlay._ytdOriginal && overlay._ytdTranslation) return overlay;
    // An overlay injected by an older content-script instance has no line
    // references. Replace it instead of writing into a stale shape.
    overlay.remove();
    overlay = null;
  }

  // YouTube may have replaced the player element, leaving a stale overlay.
  document
    .querySelectorAll(`#${SUBTITLE_OVERLAY_ID}`)
    .forEach((node) => node.remove());

  overlay = document.createElement("div");
  overlay.id = SUBTITLE_OVERLAY_ID;
  overlay.setAttribute("aria-hidden", "true");
  overlay.style.cssText = `
    position: absolute;
    left: 50%;
    bottom: clamp(60px, 5%, 70px);
    transform: translateX(-50%);
    box-sizing: border-box;
    width: max-content;
    max-width: 95%;
    padding: 5px 14px;
    border-radius: 10px;
    background: rgba(8, 8, 8, 0.74);
    color: #ffffff;
    font-family: "Roboto", "Arial", sans-serif;
    font-size: 20px;
    font-weight: 600;
    line-height: 1.4;
    text-align: center;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.75);
    white-space: pre-wrap;
    pointer-events: none;
    user-select: none;
    z-index: 9998;
    display: none;
  `;

  const originalLine = document.createElement("span");
  originalLine.style.cssText = "display: block;";
  const translationLine = document.createElement("span");
  translationLine.style.cssText =
    "display: block; margin-top: 3px; color: #eaf6e1; font-size: 0.9em; font-weight: 500;";
  overlay._ytdOriginal = originalLine;
  overlay._ytdTranslation = translationLine;
  overlay.appendChild(originalLine);
  overlay.appendChild(translationLine);

  player.appendChild(overlay);
  updateSubtitleOverlayScale(overlay, player);
  return overlay;
}

function hideVideoSubtitle() {
  if (ytdSubtitleOverlayTimer) {
    clearTimeout(ytdSubtitleOverlayTimer);
    ytdSubtitleOverlayTimer = null;
  }

  const overlay = document.getElementById(SUBTITLE_OVERLAY_ID);
  if (!overlay) return;
  if (!overlay._ytdOriginal) {
    overlay.remove();
    return;
  }
  overlay.style.display = "none";
  overlay._ytdOriginal.textContent = "";
  overlay._ytdTranslation.textContent = "";
}

function hasSubtitleWordChars(token) {
  return /[A-Za-z0-9À-ɏ]/.test(token);
}

/**
 * Draws the original line with the panel's karaoke state. Words before the
 * current one stay white, the spoken word turns green, and upcoming words are
 * dimmed. Without a word index the line is rendered as plain text.
 */
function renderSubtitleOriginalLine(lineEl, text, wordIndex) {
  lineEl.textContent = "";
  if (!text) return;

  const highlight = Number.isInteger(wordIndex) ? wordIndex : -1;
  if (highlight < 0) {
    lineEl.textContent = text;
    return;
  }

  let word = 0;
  let last = 0;
  const matcher = /[^\s<]+/g;
  let match;
  while ((match = matcher.exec(text))) {
    if (match.index > last) {
      lineEl.appendChild(
        document.createTextNode(text.slice(last, match.index)),
      );
    }

    const token = match[0];
    if (hasSubtitleWordChars(token)) {
      const span = document.createElement("span");
      span.textContent = token;
      span.style.transition = "color 120ms linear";
      if (word === highlight) {
        span.style.color = "#8ee000";
      } else if (word > highlight) {
        span.style.color = "rgba(255, 255, 255, 0.72)";
      }
      lineEl.appendChild(span);
      word += 1;
    } else {
      lineEl.appendChild(document.createTextNode(token));
    }
    last = match.index + token.length;
  }

  if (last < text.length) {
    lineEl.appendChild(document.createTextNode(text.slice(last)));
  }
}

function updateSubtitleToggleState() {
  const toggle = ytdSubtitleToggle;
  if (!toggle) return;

  const on = !ytdSubtitleHiddenByUser;
  const label = on
    ? "Hide on-video subtitles"
    : "Show on-video subtitles";
  toggle.setAttribute("aria-pressed", on ? "true" : "false");
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
  toggle.style.background = on ? "#389500" : "rgba(15, 15, 15, 0.82)";
  if (toggle._ytdLabel) {
    toggle._ytdLabel.textContent = on ? "Subtitles" : "Subtitles off";
  }
}

function showSubtitleToggle() {
  if (!ytdSubtitleToggle) return;
  ytdSubtitleToggle.style.opacity = "1";
  ytdSubtitleToggle.style.pointerEvents = "auto";
}

function hideSubtitleToggle() {
  if (!ytdSubtitleToggle) return;
  ytdSubtitleToggle.style.opacity = "0";
  ytdSubtitleToggle.style.pointerEvents = "none";
}

function resetSubtitleToggleIdleTimer() {
  if (ytdSubtitleToggleIdleTimer) {
    clearTimeout(ytdSubtitleToggleIdleTimer);
  }
  ytdSubtitleToggleIdleTimer = setTimeout(() => {
    ytdSubtitleToggleIdleTimer = null;
    hideSubtitleToggle();
  }, SUBTITLE_TOGGLE_IDLE_MS);
}

/*
 * The panel sends a heartbeat while it mirrors a row. Keep the toggle alive
 * only while those messages keep arriving, so closing the panel or turning the
 * setting off does not leave an orphaned button on the player.
 */
function refreshSubtitleToggleActiveTimer() {
  if (ytdSubtitleToggleActiveTimer) {
    clearTimeout(ytdSubtitleToggleActiveTimer);
  }
  ytdSubtitleToggleActiveTimer = setTimeout(() => {
    ytdSubtitleToggleActiveTimer = null;
    removeSubtitleToggle();
  }, SUBTITLE_TOGGLE_ACTIVE_MS);
}

/** Single cleanup path for every reason the toggle can go away. */
function removeSubtitleToggle() {
  if (ytdSubtitleToggleIdleTimer) {
    clearTimeout(ytdSubtitleToggleIdleTimer);
    ytdSubtitleToggleIdleTimer = null;
  }
  if (ytdSubtitleToggleActiveTimer) {
    clearTimeout(ytdSubtitleToggleActiveTimer);
    ytdSubtitleToggleActiveTimer = null;
  }
  if (ytdSubtitleToggle) {
    ytdSubtitleToggle.remove();
    ytdSubtitleToggle = null;
  }
  document
    .querySelectorAll(`#${SUBTITLE_TOGGLE_ID}`)
    .forEach((node) => node.remove());
}

function handleSubtitleToggleMouseActivity() {
  if (!ytdSubtitleToggle) return;
  showSubtitleToggle();
  resetSubtitleToggleIdleTimer();
}

function attachSubtitleToggleHover(player) {
  if (
    !player ||
    player._ytdSubtitleToggleHover === SUBTITLE_TOGGLE_HOVER_TOKEN
  ) {
    return;
  }
  player._ytdSubtitleToggleHover = SUBTITLE_TOGGLE_HOVER_TOKEN;

  player.addEventListener("mouseenter", handleSubtitleToggleMouseActivity);
  player.addEventListener("mousemove", handleSubtitleToggleMouseActivity);
  player.addEventListener("mouseleave", () => {
    if (ytdSubtitleToggleIdleTimer) {
      clearTimeout(ytdSubtitleToggleIdleTimer);
      ytdSubtitleToggleIdleTimer = null;
    }
    hideSubtitleToggle();
  });
}

/**
 * Creates (or reuses) the player button that hides and restores the mirrored
 * subtitle row. Hidden state belongs to this content script, so the panel's
 * heartbeat can keep running without fighting the user's choice.
 */
function ensureSubtitleToggle(player) {
  if (!player) return null;

  const existing = document.getElementById(SUBTITLE_TOGGLE_ID);
  if (
    existing &&
    existing.isConnected &&
    existing.parentElement === player &&
    existing._ytdLabel
  ) {
    ytdSubtitleToggle = existing;
    return existing;
  }

  // YouTube may replace the player, and an older content-script instance may
  // have left a button behind. Drop both before creating a fresh one.
  if (existing) existing.remove();
  document
    .querySelectorAll(`#${SUBTITLE_TOGGLE_ID}`)
    .forEach((node) => node.remove());

  if (
    window.getComputedStyle(player).position === "static" ||
    !player.style.position
  ) {
    player.style.position = "relative";
  }

  const toggle = document.createElement("button");
  toggle.id = SUBTITLE_TOGGLE_ID;
  toggle.type = "button";
  toggle.innerHTML = SUBTITLE_TOGGLE_ICON;

  const label = document.createElement("span");
  label.style.cssText = "margin-left: 6px;";
  toggle.appendChild(label);
  toggle._ytdLabel = label;

  toggle.style.cssText = `
    position: absolute;
    top: 60px;
    right: 16px;
    z-index: 9999;
    display: flex;
    align-items: center;
    padding: 8px 14px;
    background: #389500;
    color: #ffffff;
    border: none;
    border-radius: 999px;
    font-family: system-ui, -apple-system, "Roboto", sans-serif;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.2px;
    line-height: 1;
    cursor: pointer;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.18s ease, background 0.18s ease, box-shadow 0.18s ease;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.3);
  `;

  toggle.addEventListener("mouseenter", () => {
    showSubtitleToggle();
    resetSubtitleToggleIdleTimer();
    toggle.style.background = ytdSubtitleHiddenByUser
      ? "rgba(0, 0, 0, 0.92)"
      : "#2f7d00";
  });

  toggle.addEventListener("mouseleave", () => {
    updateSubtitleToggleState();
    resetSubtitleToggleIdleTimer();
  });

  toggle.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();

    ytdSubtitleHiddenByUser = !ytdSubtitleHiddenByUser;
    updateSubtitleToggleState();

    if (ytdSubtitleHiddenByUser) {
      hideVideoSubtitle();
    } else {
      renderSubtitlePayload(ytdLastSubtitlePayload);
    }

    showSubtitleToggle();
    resetSubtitleToggleIdleTimer();
  });

  player.appendChild(toggle);
  ytdSubtitleToggle = toggle;
  attachSubtitleToggleHover(player);
  updateSubtitleToggleState();
  return toggle;
}

/**
 * Draws one row and arms its own hide timer. Heartbeats and the player toggle
 * share this path, so a restored row still expires when messages stop.
 */
function renderSubtitlePayload(payload) {
  const original = normalizeSubtitleLine(payload?.original);
  const translation = normalizeSubtitleLine(payload?.translation);
  if (!original && !translation) {
    hideVideoSubtitle();
    return;
  }

  const overlay = ensureSubtitleOverlay(findPlayerContainer());
  if (!overlay) return;

  if (ytdSubtitleOverlayTimer) clearTimeout(ytdSubtitleOverlayTimer);
  ytdSubtitleOverlayTimer = setTimeout(hideVideoSubtitle, SUBTITLE_HIDE_AFTER_MS);

  renderSubtitleOriginalLine(overlay._ytdOriginal, original, payload?.wordIndex);
  overlay._ytdOriginal.style.display = original ? "block" : "none";
  overlay._ytdTranslation.textContent = translation;
  overlay._ytdTranslation.style.display = translation ? "block" : "none";
  overlay.style.display = "block";
}

/**
 * Renders the side panel's currently highlighted row. Every message refreshes
 * the hide timer; when the panel closes, stops tracking, or changes tabs, the
 * messages stop and the overlay disappears after a few seconds.
 */
function showVideoSubtitle(message) {
  if (message?.enabled === false) {
    // The setting was turned off. Drop the toggle and start fresh next time.
    ytdSubtitleHiddenByUser = false;
    ytdLastSubtitlePayload = null;
    removeSubtitleToggle();
    hideVideoSubtitle();
    return;
  }

  if (message?.visible === false) {
    // Ads, a tab switch, or no active row. Leave the toggle alone; its active
    // timer removes it once the panel stops sending.
    hideVideoSubtitle();
    return;
  }

  const original = normalizeSubtitleLine(message?.original);
  const translation = normalizeSubtitleLine(message?.translation);
  if (!original && !translation) {
    hideVideoSubtitle();
    return;
  }

  // Keep the button alive across user-hidden rows: the heartbeat must keep
  // refreshing the active timer or the user could not turn subtitles back on.
  ensureSubtitleToggle(findPlayerContainer());
  if (ytdSubtitleToggle) refreshSubtitleToggleActiveTimer();

  ytdLastSubtitlePayload = {
    original,
    translation,
    wordIndex: message?.wordIndex,
  };

  if (ytdSubtitleHiddenByUser) {
    updateSubtitleToggleState();
    return;
  }

  renderSubtitlePayload(ytdLastSubtitlePayload);
}

function refreshSubtitleOverlayScale() {
  const overlay = document.getElementById(SUBTITLE_OVERLAY_ID);
  const player = findPlayerContainer();
  if (overlay && player) updateSubtitleOverlayScale(overlay, player);
}

function setupSubtitleResizeListener() {
  if (ytdSubtitleResizeListenerAdded) return;

  window.addEventListener("resize", refreshSubtitleOverlayScale);
  document.addEventListener("fullscreenchange", refreshSubtitleOverlayScale);
  ytdSubtitleResizeListenerAdded = true;
}

function initSubtitles() {
  setupSubtitleResizeListener();
}

// ============================================================
// VIDEO INFO EXTRACTION
// ============================================================

/**
 * Reads the video title, channel name, and description directly from YouTube's page.
 * These are just sitting in the HTML — we grab them from the DOM elements.
 */
function extractVideoInfo() {
  // The video title is in an h1 element inside the #title container
  const titleElement = document.querySelector(
    "h1.ytd-watch-metadata yt-formatted-string, #title h1 yt-formatted-string",
  );

  // The channel name is in the channel info section
  const channelElement = document.querySelector(
    "#channel-name yt-formatted-string a, ytd-channel-name yt-formatted-string a",
  );

  // Video duration from the video element
  const videoElement = document.querySelector("video.html5-main-video");

  // Video description — YouTube has this in a few possible places
  const descriptionElement = document.querySelector(
    "#description-inner, " +
      "ytd-watch-metadata #description yt-attributed-string, " +
      "#description yt-formatted-string, " +
      "ytd-expander#description yt-attributed-string",
  );

  return {
    title: titleElement?.textContent?.trim() || "",
    channelName: channelElement?.textContent?.trim() || "",
    duration: videoElement?.duration || 0,
    description: descriptionElement?.textContent?.trim() || "",
  };
}

// ============================================================
// PROGRESS BAR KEY MOMENTS
// ============================================================

/**
 * Adds colored marker dots to YouTube's video progress bar
 * at the positions of key moments identified by the AI provider.
 *
 * How it works:
 * - YouTube's progress bar is a <div> element with a known class
 * - We calculate each moment's position as a percentage of total duration
 * - We inject small colored <div> elements at those positions
 * - The markers are absolutely positioned on top of the progress bar
 *
 * This is a "bonus feature" — it gives you a visual preview
 * of where the good stuff is in the video.
 */
function highlightKeyMoments(moments, videoDuration) {
  // Disabled: no timeline markers. Chapters live only in the side panel.
  return;
}

// ============================================================
// SEEK TO TIMESTAMP
// ============================================================

/**
 * Jumps the YouTube video to a specific timestamp (in seconds).
 * This is called when the user clicks a timestamp in the side panel.
 *
 * We simply set the video element's .currentTime property,
 * which is the standard HTML5 way to seek in a video.
 */
function seekToTimestamp(seconds) {
  const video = document.querySelector("video.html5-main-video");
  if (!video) {
    console.error("[YouTube Digest Content] No video element found for seek");
    return;
  }

  debugLog("[YouTube Digest Content] Seeking to:", seconds);
  video.currentTime = seconds;
  // Also play the video if it's paused
  if (video.paused) {
    video.play().catch(() => {}); // Ignore autoplay errors
  }
}

function escapeHtmlForContent(text) {
  const div = document.createElement("div");
  div.textContent = text || "";
  return div.innerHTML;
}

// ============================================================
// PAGE NAVIGATION DETECTION
// ============================================================

/**
 * YouTube is a "Single Page Application" (SPA). This means when you
 * click on a new video, the page doesn't fully reload — YouTube
 * dynamically swaps out the content. So our content script stays alive
 * but needs to detect when the video changes.
 *
 * We watch for URL changes using the `yt-navigate-finish` event,
 * which YouTube fires after navigation completes. When that happens,
 * we clean up old markers and re-inject the button.
 */
document.addEventListener("yt-navigate-finish", () => {
  // Clean up old key moment markers when navigating to a new video
  const existingMarkers = document.querySelectorAll(".ytd-key-moment-markers");
  existingMarkers.forEach((m) => m.remove());

  // Remove old buttons (they will be re-injected for the new video)
  document
    .querySelectorAll("#ytd-digest-button")
    .forEach((button) => button.remove());
  ytdDigestButton = null;
  if (digestButtonReconcileTimer) {
    clearTimeout(digestButtonReconcileTimer);
    digestButtonReconcileTimer = null;
  }

  const existingNoteButton = document.getElementById("ytd-note-button");
  if (existingNoteButton) existingNoteButton.remove();

  // Reset note button state
  ytdNoteButton = null;
  clearTimeout(ytdNoteButtonTimer);
  ytdNoteButtonTimer = null;
  if (ytdNoteButtonRetryTimer) {
    clearInterval(ytdNoteButtonRetryTimer);
    ytdNoteButtonRetryTimer = null;
  }

  // Remove any toasts
  const existingToast = document.getElementById("ytd-note-toast");
  if (existingToast) existingToast.remove();

  // The new page has no active row yet; hide the mirrored subtitle and start
  // the next video with subtitles shown again.
  removeSubtitleToggle();
  ytdSubtitleHiddenByUser = false;
  ytdLastSubtitlePayload = null;
  hideVideoSubtitle();
  document
    .querySelectorAll(`#${SUBTITLE_OVERLAY_ID}`)
    .forEach((node) => node.remove());

  // Re-inject buttons for the new video (with a small delay for YouTube to render)
  setTimeout(() => {
    scheduleDigestButtonReconciliation(0);
    tryInjectNoteButton();
  }, 500);
});
