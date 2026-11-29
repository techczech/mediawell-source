type Pdfjs = typeof import('pdfjs-dist');

/** The native worker can always be terminated, even if PDF.js is waiting for a shutdown reply. */
export function startPdfPreviewWorker(pdfjs: Pdfjs) {
  const port = new Worker(pdfjs.PDFWorker.workerSrc, { type: 'module' });
  const worker = pdfjs.PDFWorker.create({ port, verbosity: pdfjs.VerbosityLevel.ERRORS });
  return {
    worker,
    close: () => {
      try { worker.destroy(); }
      finally { port.terminate(); }
    },
  };
}

/** Own the preview worker so cancellation need not wait for a stalled PDF.js shutdown handshake. */
export async function withPdfPreviewWorker<T>(
  pdfjs: Pdfjs, signal: AbortSignal, timeout: number,
  work: (signal: AbortSignal, worker: InstanceType<Pdfjs['PDFWorker']>) => Promise<T>,
): Promise<T> {
  const preview = new AbortController();
  const stop = AbortSignal.any([signal, preview.signal, AbortSignal.timeout(timeout)]);
  stop.throwIfAborted();

  const { worker, close } = startPdfPreviewWorker(pdfjs);
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(stop.reason);
    stop.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([work(stop, worker), cancelled]); }
  finally {
    stop.removeEventListener('abort', cancel);
    preview.abort();
    close();
  }
}
