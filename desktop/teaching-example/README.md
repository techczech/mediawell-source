---
title: MediaWell synthetic teaching example
register: FOR AGENTS
licence: CC0-1.0
---

# Synthetic teaching example

Bundled seed for the explicitly opened Get started example. Invented material only: no real people, recordings, places or corpus content.

- `synthetic-harbour-briefing.m4a`: AAC audio, espeak-ng speech of the `audio` script.
- `synthetic-lighthouse-walkthrough.mp4`: H.264/AAC video, drawn shapes (navy harbour, cream shore, green lighthouse, yellow beam, red boat) with espeak-ng speech of the `video` script.
- `synthetic-harbour-map.png`: still image of the same drawn scene. No playback time.
- `manifest-teaching-example.json`: names, sizes, SHA-256, scripts, licence, generator versions. MediaWell copies only files whose hash matches this manifest.

Provenance: generated offline by `desktop/tools/generate-teaching-example.mjs` from its self-authored scripts and drawing instructions, using locally installed ffmpeg and espeak-ng. No download, model or third-party media. Output contains synthesised waveforms and encoded drawings, not tool code or voice data files. Regeneration is deterministic with the recorded tool versions; other versions may produce equivalent media with different hashes, so review the manifest diff.

Licence: the scripts and generated media are dedicated to the public domain (CC0-1.0) by their authors.

Packaging: shipped as the `teaching-example` extra resource (explicit file list in `desktop/archive-builder.cjs`). Never put private media, `.data`, caches or model weights here.
