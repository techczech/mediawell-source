# MultiWell

MultiWell is a local desktop workspace for video, audio, images and documents. Open a folder to browse and play its contents, then choose whether to add transcripts, image descriptions or searchable text. The desktop app uses Electron and the Python retrieval worker in `rag_worker/`.

## Developer checks

Use Apple Silicon macOS with Node.js, Python 3.13, uv, FFmpeg and FFprobe. From the repository root:

```sh
uv sync --locked --python 3.13
npm ci --ignore-scripts
mkdir -p desktop/resources/runtime/bin
for tool in ffmpeg ffprobe; do
  if [ ! -e "desktop/resources/runtime/bin/$tool" ]; then
    ln -s "$(command -v "$tool")" "desktop/resources/runtime/bin/$tool"
  fi
done
.venv/bin/python scripts/run_engine_tests.py --staged
npm run test:unit
```

The desktop unit tests run without a packaged app. The bundled teaching example in `desktop/teaching-example/` contains synthetic media and is available under CC0.
