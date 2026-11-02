import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextItem, TextStyle } from 'pdfjs-dist/types/src/display/api';
export const DOCUMENT_LIMITS: Readonly<{ bytes: number; pages: number; readBytes: number; rangeBytes: number; textBytes: number; textItems: number; cleanupEvery: number; imagePixels: number; openMs: number; pageMs: number; scanSample: number; scanTextChars: number; plainBytes: number; htmlBytes: number }>;
export type RefusalReason = 'password' | 'wrong-password' | 'damaged' | 'too-large' | 'too-many-pages' | 'timeout' | 'no-page' | 'cancelled' | 'unreadable' | 'unsupported';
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

export type DocumentFormat = 'pdf' | 'text' | 'markdown' | 'html' | 'rtf' | 'doc' | 'docx' | 'odt' | 'slides' | 'sheet' | 'wordproc' | 'epub';
export const documentFormat: (name: string) => DocumentFormat | null;
export const BYTE_FORMATS: readonly DocumentFormat[];
export const CONVERTED_FORMATS: readonly DocumentFormat[];
export const DERIVED_FORMATS: readonly DocumentFormat[];
export function untilPrepared<T extends { state: string }>(request: { prepare: () => Promise<T>; onWait?: () => void; signal?: AbortSignal; everyMs?: number; withinMs?: number; sleep?: (ms: number) => Promise<unknown> }): Promise<T>;
/** How sure the encoding is: 'utf-8' and 'bom' are settled, 'declared' is the file's own word, 'guessed' is a guess. */
export type TextEncodingFacts = { name: string; label: string; basis: 'utf-8' | 'bom' | 'declared' | 'guessed' };
export function decodeText(bytes: Uint8Array, options?: { html?: boolean; cut?: boolean }): { text: string; encoding: TextEncodingFacts };
export type TextContent = Readonly<{ html: string | null; text: string; truncated: boolean; encoding: TextEncodingFacts | null }>;
export type TextFacts = { page: 1; pages: 1; format: DocumentFormat; hasText: boolean; truncated: boolean; encoding: TextEncodingFacts | null };
export type TextWords = { page: 1; pages: 1; format: DocumentFormat; text: string; truncated: boolean; encoding: TextEncodingFacts | null };
export type OpenTextDocument = { format: DocumentFormat; pages: 1; content: TextContent; page(number: number): Promise<TextFacts>; text(number: number): Promise<TextWords>; close(): Promise<void> };
export function openTextDocument(request: { format: DocumentFormat; size: number; read: (offset: number, length: number) => Promise<Uint8Array>; convert?: () => Promise<{ html: string; truncated: boolean }>; signal?: AbortSignal }): Promise<OpenTextDocument>;
