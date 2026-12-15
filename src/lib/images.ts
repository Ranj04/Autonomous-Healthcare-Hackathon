// Grok vision accepts JPEG/PNG only. Turn an uploaded file (PDF or image)
// into one or more base64 PNG/JPEG data URLs the Responses API can read.

type PdfFn = (typeof import("pdf-to-img"))["pdf"];

// Upload limits. Every page becomes a high-detail vision input, so both the
// file size and the page count bound the rasterizing work and the xAI spend.
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_PDF_PAGES = 5;
export const ALLOWED_UPLOAD_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
] as const;

// Thrown for input the client should fix (wrong type, too big, too many
// pages). Routes map it to a 400/413 with this message; anything else is a 500.
export class UploadRejectedError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413 = 400,
  ) {
    super(message);
    this.name = "UploadRejectedError";
  }
}

// pdfjs-dist (loaded by pdf-to-img) references browser globals — DOMMatrix,
// Path2D, ImageData — at module-eval time. Node has no DOM, so on a serverless
// runtime (Vercel) the import throws "DOMMatrix is not defined" and every PDF
// upload 500s. Polyfill those globals from @napi-rs/canvas (already a pdf-to-img
// dependency) BEFORE dynamically importing pdf-to-img, so the order is
// guaranteed. Cached so the work happens once per warm instance.
let pdfLoader: Promise<PdfFn> | null = null;
function loadPdf(): Promise<PdfFn> {
  pdfLoader ??= (async () => {
    const canvas = await import("@napi-rs/canvas");
    const g = globalThis as Record<string, unknown>;
    g.DOMMatrix ??= canvas.DOMMatrix;
    g.Path2D ??= canvas.Path2D;
    g.ImageData ??= canvas.ImageData;
    const { pdf } = await import("pdf-to-img");
    return pdf;
  })();
  return pdfLoader;
}

// Check type and size before reading or rasterizing anything.
export function assertUploadAllowed(file: File): void {
  if (!(ALLOWED_UPLOAD_TYPES as readonly string[]).includes(file.type)) {
    throw new UploadRejectedError("Upload a PDF, PNG or JPEG file.");
  }
  if (file.size === 0) {
    throw new UploadRejectedError("The uploaded file is empty.");
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new UploadRejectedError(
      `File is too large (max ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB).`,
      413,
    );
  }
}

export async function fileToImageDataUrls(file: File): Promise<string[]> {
  assertUploadAllowed(file);
  const buf = Buffer.from(await file.arrayBuffer());

  if (file.type === "application/pdf") {
    const pdf = await loadPdf();
    const doc = await pdf(buf, {
      scale: 2,
      // Never let a PDF's embedded fonts compile to JS (defense in depth
      // against malicious-PDF code execution in pdfjs).
      docInitParams: { isEvalSupported: false },
    });
    try {
      if (doc.length > MAX_PDF_PAGES) {
        throw new UploadRejectedError(
          `PDF has ${doc.length} pages; the limit is ${MAX_PDF_PAGES}.`,
        );
      }
      const urls: string[] = [];
      for await (const page of doc) {
        urls.push(`data:image/png;base64,${page.toString("base64")}`);
      }
      return urls;
    } finally {
      if (!doc.isDestroyed) await doc.destroy();
    }
  }

  // Already a PNG or JPEG (checked above) — pass it straight through.
  return [`data:${file.type};base64,${buf.toString("base64")}`];
}
