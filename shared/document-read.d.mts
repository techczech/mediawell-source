import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextItem, TextStyle } from 'pdfjs-dist/types/src/display/api';
export const DOCUMENT_LIMITS: Readonly<{ bytes: number; pages: number; readBytes: number; rangeBytes: number; textBytes: number; textItems: number; cleanupEvery: number; imagePixels: number; openMs: number; pageMs: number; scanSample: number; scanTextChars: number }>;
export type RefusalReason = 'password' | 'wrong-password' | 'damaged' | 'too-large' | 'too-many-pages' | 'timeout' | 'no-page' | 'cancelled';
export class DocumentRefused extends Error { reason: RefusalReason; constructor(reason: RefusalReason); }
export const samplePages: (pages: number, count?: number) => number[];
export type PageFacts = { page: number; pages: number; width: number; height: number; rotation: number; hasText: boolean };
export type PageText = { page: number; pages: number; text: string; truncated: boolean };
export type OpenDocument = {
  pages: number;
  /** Runs `work` with a page; what it decoded is released when the last work on that page ends. */
  withPage<T>(number: number, work: (page: PDFPageProxy) => Promise<T>): Promise<T>;
  /** A page's text content within the text budget. */
  content(page: PDFPageProxy): Promise<{ items: TextItem[]; styles: Record<string, TextStyle>; lang: string | null; truncated: boolean }>;
  /** Resolves with the error if the document dies after opening. Never resolves on a deliberate close. */
  fatal: Promise<Error>;
  bounded<T>(work: Promise<T>, ms?: number): Promise<T>;
  close(): Promise<void>;
  page(number: number): Promise<PageFacts>;
  text(number: number): Promise<PageText>;
  scanned(): Promise<boolean>;
};
export function openPdf(request: { pdfjs: unknown; size: number; read: (offset: number, length: number) => Promise<Uint8Array>; password?: string; signal?: AbortSignal; options?: Record<string, unknown> }): Promise<OpenDocument>;
