---
title: Archive Search desktop preview licences and signing
version: 0.2.0
status: local-preview
---

Archive Search is a local preview, ad-hoc signed without Developer ID and without notarisation. It is not a notarised public release. macOS may require an explicit security approval on another Mac.

Electron is distributed under the MIT licence. Its licence and Chromium third-party notices accompany this notice. The dependency report records the exact build-tool releases and npm integrity values. Build-only npm packages are not copied into the app.

Bundled Python, uv and media-tool licences and the corresponding media-tool source archive are supplied in the runtime directory. The runtime builder owns that manifest. The Python dependency lock is supplied in engine/requirements-desktop.txt; wheel licence notices are installed with each package in the private runtime environment. Model downloads have their own purpose and licence disclosures in the application.

Archive Search does not bundle recordings, transcripts, user databases, model weights or developer environments. Archive exports are written only after an explicit destination choice.
