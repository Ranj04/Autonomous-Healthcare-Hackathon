// Grok vision accepts JPEG/PNG only. Turn an uploaded file (PDF or image)
// into one or more base64 PNG/JPEG data URLs the Responses API can read.

type PdfFn = (typeof import("pdf-to-img"))["pdf"];

// Upload limits. Every page becomes a high-detail vision input, so both the
// file size and the page count bound the rasterizing work and the xAI spend.
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_PDF_PAGES = 5;
// PDFs render at 2x. A page's MediaBox can be huge while the file stays tiny,
// so cap each rendered page's pixel area (16 MP ≈ 64 MB RGBA canvas; a Letter
// page at 2x is ~1.9 MP) and each embedded image's decoded size.
const PDF_SCALE = 2;
export const MAX_PAGE_PIXELS = 16_000_000;
const MAX_EMBEDDED_IMAGE_PIXELS = 50_000_000;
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
type Pdfjs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfLoader: Promise<{ pdf: PdfFn; pdfjs: Pdfjs }> | null = null;
function loadPdf(): Promise<{ pdf: PdfFn; pdfjs: Pdfjs }> {
  pdfLoader ??= (async () => {
    const canvas = await import("@napi-rs/canvas");
    const g = globalThis as Record<string, unknown>;
    g.DOMMatrix ??= canvas.DOMMatrix;
    g.Path2D ??= canvas.Path2D;
    g.ImageData ??= canvas.ImageData;
    const { pdf } = await import("pdf-to-img");
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    return { pdf, pdfjs };
  })();
  return pdfLoader;
}

// Open the PDF once without rendering to check the page count and every
// page's rendered size, so an oversized page is rejected before pdf-to-img
// allocates its canvas.
async function assertPdfRenderable(pdfjs: Pdfjs, buf: Buffer): Promise<void> {
  const task = pdfjs.getDocument({ data: new Uint8Array(buf) });
  try {
    const doc = await task.promise;
    if (doc.numPages > MAX_PDF_PAGES) {
      throw new UploadRejectedError(
        `PDF has ${doc.numPages} pages; the limit is ${MAX_PDF_PAGES}.`,
      );
    }
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const { width, height } = page.getViewport({ scale: PDF_SCALE });
      if (!(width * height <= MAX_PAGE_PIXELS)) {
        throw new UploadRejectedError(`PDF page ${n} is too large to process.`);
      }
    }
  } catch (e) {
    if (e instanceof UploadRejectedError) throw e;
    throw new UploadRejectedError("The PDF could not be read.");
  } finally {
    await task.destroy();
  }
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
    const { pdf, pdfjs } = await loadPdf();
    await assertPdfRenderable(pdfjs, buf);
    // pdfjs-dist 6 (via pdf-to-img 7) no longer compiles font code with eval,
    // which is the fix for the malicious-PDF code execution advisory.
    const doc = await pdf(buf, {
      scale: PDF_SCALE,
      docInitParams: { maxImageSize: MAX_EMBEDDED_IMAGE_PIXELS },
    });
    try {
      // Re-check in case pdf-to-img's parse disagrees with the preflight.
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
