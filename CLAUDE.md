# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

YouTube Digest is a bring-your-own-key Chrome extension (Manifest V3, minimum Chrome 116) that turns YouTube videos into learning resources: transcripts, bilingual (English/Simplified Chinese) translation, AI overviews/explanations, and timestamped notes. It uses plain HTML/CSS/JS with **no build step**. It talks directly to two providers using user-supplied keys: Supadata (`api.supadata.ai`, native transcripts) and DeepSeek (`api.deepseek.com`, all AI features, fixed to `deepseek-v4-flash`). There is no developer server, analytics, or telemetry.

## Commands

```bash
npm test          # node --test tests/*.test.js
npm run check     # bash scripts/check-release.sh (manifest validation + allowlist + node --check + tests + credential scan)
npm run package   # bash scripts/package-extension.sh -> dist/youtube-digest-v<version>.zip
```

- Run a single test file: `node --test tests/translation.test.js`
- Run tests by name: `node --test --test-name-pattern="translation" tests/*.test.js`
- After any change, run all three (`npm test`, `npm run check`, `npm run package`); `check` also runs the tests.
- To exercise live behavior: load the repo folder via `chrome://extensions` -> Developer mode -> **Load unpacked**. After edits click **Reload** on the extension card and refresh open YouTube tabs. Automated tests do not prove live provider/YouTube behavior.

## Repository layout

All runtime files sit in the repo root (Chrome loads the folder as-is):

- `manifest.json` - MV3 manifest. Version must match `package.json`.
- `background.js` - service worker. Owns **all network calls** and cross-surface message routing.
- `content.js` - content script injected into `youtube.com/*` pages. Manipulates YouTube's DOM.
- `transcript.js` - caption segmentation (`groupTranscriptEntries` and limits) shared by `sidepanel.js`; loaded before it in `sidepanel.html`.
- `sidepanel.html/.css/.js` - the side panel UI (Transcript / Overview / Notes tabs).
- `options.html/.css/.js` - the Settings page (keys, language, destructive actions, customization prompt).
- `settings.js` - shared non-secret config helpers loaded via `importScripts("settings.js")` in the background worker.
- `prompts/*.md` - AI prompt text, loaded at runtime.
- `scripts/check-release.sh`, `scripts/package-extension.sh` - release validation and packaging.
- `tests/*.test.js` - Node test suite (see Testing).

## Architecture

### Four runtime surfaces and their message flow

The side panel and content script never call providers directly; they send `chrome.runtime.sendMessage({ action, ... })` to the background service worker, which dispatches on `message.action` in `background.js` (~line 350). Known actions: `fetchTranscript`, `analyzeTranscript`, `explainSelection`, `saveNote`, `getNotes`, `deleteNote`, `getVideoInfo`, `translateContent`, `checkConfig`, `openOptions`, `openSidePanel`, and `relayToContent` (background -> content script). The side panel also sends `showVideoSubtitle` to the content script directly (falling back to `relayToContent`) to mirror its highlighted transcript row onto the player; this is presentation-only and makes no provider calls. Responses use the `{ success, ... }` convention with an `error` code and user-facing `message` on failure.

- **background.js**: `handleFetchTranscript` calls Supadata with `mode=native`, `text=false`, `lang=en` (never falls back to generated transcription; HTTP 206 = no native track, 202 = async job polled by `pollTranscriptJob`). It parses caption chunks (offsets in ms) into `{ text, start, duration, language }` plus a plain-text and a `[MM:SS]`-timestamped variant. `requestAiCompletion` posts to `YTD_SETTINGS.chatCompletionsUrl()` in non-thinking mode with idle (50s) and hard (120s) timeouts and a 2 MiB response cap. The service worker calls `setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })`, so content scripts cannot use `chrome.storage.local` directly; the subtitle mirror works because the side panel (trusted) reads the preference and sends rendered rows.
- **content.js**: injects the "Digest" button into YouTube's action bar and a note button into the player. YouTube is an SPA, so it listens for `yt-navigate-finish` and re-reconciles buttons via `MutationObserver` + resize listener. Also extracts video info and highlights key moments on the progress bar. It renders the optional on-video subtitle overlay from `showVideoSubtitle` messages: the side panel owns segmentation, timing, display language, translation, and karaoke state, and this script only draws the row it sends (original line plus Chinese line when the panel shows one). The message's `wordIndex` mirrors the panel's `.karaoke-current` word; content tokenizes the original line the same way and colors spoken, current, and upcoming words. Messages are rate-limited to changes plus a 2-second heartbeat; the overlay hides itself after 5 seconds without a message, so closing the panel or leaving Transcript removes it. It also draws a small `Subtitles` toggle below the Note button: hiding is local to the content script (messages keep flowing but are not rendered), the choice resets on `yt-navigate-finish`, and an `enabled: false` message from the panel (setting turned off) removes the toggle immediately. The content script does no storage or provider access.
- **sidepanel.js**: UI state machine (`welcome` / `loading` / `results` / `error`), tab switching, transcript rendering, search highlighting, progressive translation, notes, and local cache. Tracks the active video and restores per-video transcript position and display-language mode.
- **options.js**: settings page with English/Simplified Chinese UI. Uses a storage adapter over `chrome.storage.local` with a `localStorage` fallback (prefixed `youtubeDigestPreview:`) so the page works outside the extension.

### Settings and configuration

`settings.js` exports `YTD_SETTINGS` (also `module.exports` for tests). Storage key `ytd_settings`. `normalize()` **forces** provider `deepseek`, base URL `https://api.deepseek.com`, and model `deepseek-v4-flash`, and clears the AI key for legacy `custom` configs. `canonicalYouTubeUrl(videoId)` validates the ID and strips all extra query params before sending to Supadata. There is intentionally no `config.js` and no `CONFIG` global in public code (enforced by checks); keys live only in extension storage entered via the Options page.

### Prompts

Prompt text lives in `prompts/*.md` as `## Heading` sections each wrapping a fenced code block. `background.js` `loadPromptSection(fileName, heading, variables)` fetches the file, extracts the requested section's first fenced block, and substitutes `{var}` placeholders. Cached in memory. The `Transcript batch translation` section returns only `source` (punctuated original, word-for-word) and `text` (Chinese translation). A `source` whose letters/digits differ from the input is discarded by `sanitizePunctuatedSource` so the model cannot rewrite the transcript. `prompts/explain.md` returns one JSON object with `explanation` (English), `translation` (Chinese), `vocabulary` (`term` / `english` / `chinese`), and `grammar`, so selecting **Explain** shows bilingual explanations and learning notes from a single request. **Any new prompt file must be added to `public_allowlist` (and usually `required_public_files`) in `scripts/check-release.sh`,** because the release check validates every `loadPromptSection(...)` reference.

### Local storage

All client-side state is in `chrome.storage.local`:
- `ytd_settings` - keys, provider config, and the on-video subtitle preference.
- `digest_<videoId>` - cached transcript + analysis + translation caches per video. Capped at **20 videos**, entries older than **30 days** evicted.
- notes - capped at **100** entries.
- `ytd_display_language_modes_by_video` - per-video `original` / `zh` / `bilingual` choice (new videos default to `bilingual`). The on-video subtitle mirror reflects it because it copies the rendered panel row.
- `ytd_transcript_view_state` - transcript scroll position per video.
- `ytd_options_language` - Settings page UI language.

Translation is lazy and batched (`TRANSLATION_BATCH_SIZE = 3` segments per message) and cached, so partial translation costs less. The transcript cache entry for a segment is `{ source, translation }`: `source` is DeepSeek's punctuated version of the caption (empty when it equals the raw text). Older cache entries that stored a plain string are upgraded by `normalizeTranscriptCacheEntry`; older vocabulary and grammar fields are ignored. Vocabulary and grammar notes are not stored per segment; the **Explain** action returns them on demand with the selected text's bilingual explanation. The bilingual view (default) triggers these requests; Original never makes a request and only shows punctuation already present in the cache.

## Testing

`tests/*.test.js` use the built-in `node:test` + `node:assert/strict`. Most tests **load source files into `vm` sandboxes** with mocked `chrome`, `document`, and storage to exercise functions (`vm.runInNewContext(read("sidepanel.js"), sandbox)`), rather than requiring a DOM. `settings.js` and the options module export directly via `module.exports`.

Several tests are **source-inspecting invariants** (in `release.test.js` and others), so documentation and markup edits can fail tests. Important invariants to preserve:

- `manifest.json` version equals `package.json` version, matches `^\d+\.\d+\.\d+(?:\.\d+)?$`, and is currently `1.2.0`.
- Product name is exactly `YouTube Digest`; docs must not contain `YT Digest`.
- **No em dashes (`—`)** in `README.md`, `README.zh-CN.md`, `manifest.json` description, or `package.json` description.
- No emoji / emoji-like pictographs in product UI.
- `README.md` and `README.zh-CN.md` encode specific install, pricing, and troubleshooting copy that tests match verbatim; update both together and keep the bilingual sections aligned.
- Public JS must not reference `config.js` or `CONFIG.`.

## Release safety rules

`scripts/check-release.sh` is the source of truth for what ships in the ZIP:

- Only files in `public_allowlist` are packaged. Every file referenced by the manifest, `importScripts(...)`, `loadPromptSection(...)`, or HTML `src`/`href` must exist **and** be on the allowlist. New runtime files, scripts, prompts, or icons must be added there.
- `config.js`, `.DS_Store`, and `.git` are forbidden in the release.
- All packaged JS passes `node --check`; the script runs the test suite.
- A credential scan rejects private keys, OpenAI/Supadata/GitHub/Google/Slack/AWS tokens, and literal `api_key = "..."`-style assignments across publishable files. Never commit keys; enter them only in the Settings page.
- `npm run package` produces `dist/youtube-digest-v<version>.zip` with a SHA-256 (reproducible via `zip -X`).

CI (`.github/workflows/ci.yml`) runs `npm run package` on Node 22 and lists the ZIP contents.
