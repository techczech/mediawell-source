---
title: MediaWell desktop preview licences and signing
version: 0.3.0-alpha.2
status: private-preview
---

MediaWell is a private preview, ad-hoc signed without Developer ID and without notarisation. It is not a notarised public release. macOS may require an explicit security approval on another Mac.

Electron is distributed under the MIT licence. Its licence and Chromium third-party notices accompany this notice. The dependency report records the exact build-tool releases and npm integrity values. Build-only npm packages are not copied into the app.

Bundled Python, uv and media-tool licences and the corresponding media-tool source archive are supplied in the runtime directory. The runtime builder owns that manifest. The Python dependency lock is supplied in engine/requirements-desktop.txt; wheel licence notices accompany the bundled basic engine and each optional package in its private runtime environment. Model downloads have their own purpose and licence disclosures in the application.

MediaWell does not bundle recordings, transcripts, user databases, model weights or developer environments. Its only bundled media are the five files of the synthetic CC0 teaching example. Exports are written only after an explicit destination choice.

The application icon is the locked MediaWell logo B, rendered from the project's own vector drawing.
