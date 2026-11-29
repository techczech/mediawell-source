type Pdfjs = typeof import('pdfjs-dist');

/** Own the preview worker so cancellation need not wait for a stalled PDF.js shutdown handshake. */
export async function withPdfPreviewWorker<T>(
  pdfjs: Pdfjs, signal: AbortSignal, timeout: number,
  work: (signal: AbortSignal, worker: InstanceType<Pdfjs['PDFWorker']>) => Promise<T>,
): Promise<T> {
  const preview = new AbortController();
  const stop = AbortSignal.any([signal, preview.signal, AbortSignal.timeout(timeout)]);
  stop.throwIfAborted();

  const port = new Worker(pdfjs.PDFWorker.workerSrc, { type: 'module' });
  const worker = pdfjs.PDFWorker.create({ port, verbosity: pdfjs.VerbosityLevel.ERRORS });
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(stop.reason);
    stop.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([work(stop, worker), cancelled]); }
  finally {
    stop.removeEventListener('abort', cancel);
    preview.abort();
    worker.destroy();
    port.terminate();
  }
}
