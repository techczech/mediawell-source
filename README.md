# MultiWell

MultiWell is a local desktop workspace for video, audio, images and documents. Open a folder to browse and play its contents, then choose whether to add transcripts, image descriptions or searchable text. The desktop app uses Electron and the Python retrieval worker in `rag_worker/`.

## Developer checks

Use Apple Silicon macOS with Node.js, Python 3.13, uv, FFmpeg and FFprobe. From the repository root:

```sh
uv sync --locked --python 3.13
PYTHONPATH=.:tests .venv/bin/python -m unittest discover -s tests
npm ci --ignore-scripts
npm run test:unit
```

The desktop unit tests run without a packaged app. The bundled teaching example in `desktop/teaching-example/` contains synthetic media and is available under CC0.
