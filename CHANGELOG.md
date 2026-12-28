# Changelog

## [1.1.0](https://github.com/ViateAI/viate-plugin-openai-compatible/compare/v1.0.0...v1.1.0) (2026-12-28)


### Features

* add audioSpeech (/v1/audio/speech) relay support ([79e1b94](https://github.com/ViateAI/viate-plugin-openai-compatible/commit/79e1b94635d9a95371022236fa70b295616281d5))
* fall back to TEI /info when /v1/models returns 404 or 405 ([f3c8e07](https://github.com/ViateAI/viate-plugin-openai-compatible/commit/f3c8e07bf0112a514f91a8af69a68ad507365864))
* resolve per-connection upstream identity with optional override setting ([85ad62b](https://github.com/ViateAI/viate-plugin-openai-compatible/commit/85ad62b44d9423be1f46d8c12d805e032a31900d))


### Bug Fixes

* relay session and Codex sticky routing headers ([68ceb34](https://github.com/ViateAI/viate-plugin-openai-compatible/commit/68ceb3496d722079213afde797a49f29a9ef91fc))
* synthesize fallback session-id header on responses requests ([ab79506](https://github.com/ViateAI/viate-plugin-openai-compatible/commit/ab79506d711acb7046cc7a286569c5c4693cf8c7))

## 1.0.0 (2026-11-06)


### Features

* add the OpenAI-compatible Viate provider ([20932d7](https://github.com/ViateAI/viate-plugin-openai-compatible/commit/20932d76b56495ff9f5cb1b8617f6f8550be0786))
