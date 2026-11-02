---
title: MediaWell desktop preview licences and signing
version: 0.4.0-alpha.7
status: private-preview
---

MediaWell is a private preview. The release notes state the signing and notarisation status of each downloadable build. macOS may require an explicit security approval on another Mac.

Electron is distributed under the MIT licence. Its licence and Chromium third-party notices accompany this notice. The dependency report records the exact build-tool releases and npm integrity values. Build-only npm packages are not copied into the app.

Bundled Python, uv and media-tool licences and the corresponding media-tool source archive are supplied in the runtime directory. The runtime builder owns that manifest. The Python dependency lock is supplied in engine/requirements-desktop.txt; wheel licence notices accompany the bundled basic engine and each optional package in its private runtime environment. Model downloads have their own purpose and licence disclosures in the application.

MediaWell does not bundle recordings, transcripts, user databases, model weights or developer environments. Its only bundled media are the five files of the synthetic CC0 teaching example. Exports are written only after an explicit destination choice.

The PDF reader is PDF.js (pdfjs-dist), Copyright Mozilla and contributors, under the Apache License 2.0. The window's copy, with its licence and the licences of its image decoders, is in the engine's web/dist/pdfjs folder; the command line's copy is in node_modules/pdfjs-dist with its licence.

HTML shown as a document is cleaned by sanitize-html 2.18.1 (MIT, Apostrophe Technologies) and its dependencies htmlparser2, domhandler, domutils, dom-serializer, domelementtype, entities, escape-string-regexp, is-plain-object, launder, dayjs, parse-srcset, postcss, nanoid, picocolors and source-map-js, all MIT, BSD-2-Clause, BSD-3-Clause or ISC. The window's copy is bundled into its script; the command line's is in node_modules with each licence.

The application icon is the locked MediaWell logo B, rendered from the project's own vector drawing.
