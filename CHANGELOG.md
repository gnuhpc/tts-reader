# Changelog

## 1.6.1

- Remove the plugin name from the settings page heading (community review:
  Obsidian already shows the plugin name above the settings tab).

## 1.6.0

- Community review fixes: settings page headings now use `Setting.setHeading()`,
  floating player positioning moved from inline styles to CSS classes, voice
  panel loading states no longer use innerHTML, lint directive comments are
  documented, popout-safe `window.setTimeout`, `vault.configDir` instead of a
  hardcoded `.obsidian`, Edge voice catalog fetched via `requestUrl`/httpClient,
  and misc typing/regex cleanups.
- README: disclosure of the macOS system-proxy detection.

## 1.5.0

- Per-document reading position memory: pause/stop/restart resumes from the
  exact within-sentence offset; remapped intelligently after note edits;
  cleared automatically when a document finishes; keeps the 100 most recent.
- Resume feedback notice ("已从上次位置继续：第 X / Y 句").

## 1.4.0

- 200 MB audio disk cache (LRU eviction): synthesized segments are persisted
  and reused across restarts.
- Audio export reuses already-generated segments instead of re-synthesizing.
- Settings: cache toggle, size cap, one-click clear with usage stats.

## 1.3.1

- User-facing labels renamed to TTS Reader across commands, context menu,
  ribbon and the floating player.

## 1.3.0

- Initial open-source release: multi-engine TTS (Edge Neural, Readify AI
  gateway, OpenAI-compatible, DashScope, Web Speech), sentence/word
  highlighting in editor/reading/PDF views, floating player, MP3/WAV export.
