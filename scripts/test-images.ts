// Offline check of the upload rasterizer: the sample PDFs still render to PNG
// pages, and the type / size / page-count caps reject bad uploads. No LLM.
// Usage: npx tsx scripts/test-images.ts

import { readFileSync } from "node:fs";
import { jsPDF } from "jspdf";
import {
  MAX_PDF_PAGES,
  MAX_UPLOAD_BYTES,
  UploadRejectedError,
  fileToImageDataUrls,
} from "../src/lib/images";

let pass = true;
const check = (label: string, cond: boolean) => {
  console.log(`${cond ? "✅" : "❌"} ${label}`);
  if (!cond) pass = false;
};

async function rejects(file: File, status: number): Promise<boolean> {
  try {
    await fileToImageDataUrls(file);
    return false;
  } catch (e) {
    return e instanceof UploadRejectedError && e.status === status;
  }
}

function pdfWithPages(n: number): File {
  const doc = new jsPDF();
  for (let i = 1; i <= n; i++) {
    if (i > 1) doc.addPage();
    doc.text(`Page ${i}`, 20, 20);
  }
  const bytes = new Uint8Array(doc.output("arraybuffer"));
  return new File([bytes], `pages-${n}.pdf`, { type: "application/pdf" });
}

async function main() {
  const PNG_MAGIC = "iVBORw0KGgo"; // base64 of the PNG signature

  for (const name of ["bill1_er", "bill2_mri", "bill3_office", "discharge1"]) {
    const bytes = readFileSync(`public/test-bills/${name}.pdf`);
    const file = new File([bytes], `${name}.pdf`, { type: "application/pdf" });
    const urls = await fileToImageDataUrls(file);
    const ok =
      urls.length >= 1 &&
      urls.length <= MAX_PDF_PAGES &&
      urls.every((u) => u.startsWith(`data:image/png;base64,${PNG_MAGIC}`) && u.length > 10_000);
    check(`${name}.pdf renders to ${urls.length} PNG page(s)`, ok);
  }

  const atLimit = await fileToImageDataUrls(pdfWithPages(MAX_PDF_PAGES));
  check(`${MAX_PDF_PAGES}-page PDF is accepted`, atLimit.length === MAX_PDF_PAGES);
  check(
    `${MAX_PDF_PAGES + 1}-page PDF is rejected`,
    await rejects(pdfWithPages(MAX_PDF_PAGES + 1), 400),
  );

  const huge = new jsPDF({ unit: "pt", format: [14400, 14400] });
  huge.text("Huge page", 20, 20);
  const hugeFile = new File([new Uint8Array(huge.output("arraybuffer"))], "huge.pdf", {
    type: "application/pdf",
  });
  check("PDF with an oversized page is rejected before rendering", await rejects(hugeFile, 400));
  check(
    "corrupt PDF is rejected as a bad upload",
    await rejects(new File(["%PDF-1.7 not really"], "bad.pdf", { type: "application/pdf" }), 400),
  );

  const png = new File([Buffer.from("89504e470d0a1a0a", "hex")], "x.png", { type: "image/png" });
  const pngUrls = await fileToImageDataUrls(png);
  check("PNG passes through as a PNG data URL", pngUrls[0]?.startsWith("data:image/png;base64,"));

  check(
    "unsupported type (text/html) is rejected",
    await rejects(new File(["<b>hi</b>"], "x.html", { type: "text/html" }), 400),
  );
  check("empty file is rejected", await rejects(new File([], "x.pdf", { type: "application/pdf" }), 400));
  check(
    "file over the size cap is rejected with 413",
    await rejects(
      new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], "big.png", { type: "image/png" }),
      413,
    ),
  );

}

main()
  .then(() => {
    console.log(pass ? "\nPASS" : "\nFAIL");
    process.exit(pass ? 0 : 1);
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
