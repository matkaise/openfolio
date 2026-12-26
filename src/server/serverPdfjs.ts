import type { PdfjsApi } from '@/lib/pdf/extractPdfText';

/** pdf.js under Node, for PDF imports by agents. Kept out of the bundle (next.config.ts). */
export const loadServerPdfjs = async (): Promise<PdfjsApi> => await import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as PdfjsApi;
