import { NextRequest, NextResponse } from "next/server";
import {
  assertUploadAllowed,
  fileToImageDataUrls,
  MAX_UPLOAD_BYTES,
  UploadRejectedError,
} from "@/lib/images";
import { parseDocument } from "@/lib/parse";
import { analyzeBill } from "@/lib/overcharge";
import { buildSchedule } from "@/lib/schedule";
import { API_RATE_LIMITS, rateLimit, sameOrigin } from "@/lib/api-guard";
import { isXaiRequestError } from "@/lib/xai";
import { InputValidationError, readBodyBytes } from "@/lib/validate";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const limited = rateLimit(req, "upload", API_RATE_LIMITS.upload);
  if (limited) return limited;

  // Count the raw multipart body as it streams (file + ~1 MB of form overhead)
  // before parsing it, so an oversized or chunked upload is never fully buffered.
  let raw: Uint8Array;
  try {
    raw = await readBodyBytes(req, MAX_UPLOAD_BYTES + 1024 * 1024);
  } catch (e) {
    if (e instanceof InputValidationError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    return NextResponse.json({ error: "Invalid form data" }, { status: 400 });
  }

  let form: FormData;
  try {
    form = await new Request(req.url, {
      method: "POST",
      headers: { "content-type": req.headers.get("content-type") ?? "" },
      body: raw as BodyInit,
    }).formData();
  } catch {
    return NextResponse.json({ error: "Invalid form data" }, { status: 400 });
  }

  const file = form.get("file");
  const docType = form.get("docType");

  if (docType !== "bill" && docType !== "discharge") {
    return NextResponse.json({ error: "Invalid document type" }, { status: 400 });
  }

  if (!(file instanceof File)) {
    return NextResponse.json({ error: "No file uploaded" }, { status: 400 });
  }

  try {
    assertUploadAllowed(file);
    if (!process.env.XAI_API_KEY) {
      return NextResponse.json({ error: "Server is not configured" }, { status: 500 });
    }

    const images = await fileToImageDataUrls(file);
    const meta = { received: file.name, bytes: file.size, docType };

    if (docType === "discharge") {
      const parsed = await parseDocument("discharge", images);
      const schedule = buildSchedule(parsed);
      return NextResponse.json({ ...meta, parsed, schedule });
    }

    const parsed = await parseDocument("bill", images);
    const analysis = analyzeBill(parsed);
    return NextResponse.json({ ...meta, parsed, analysis });
  } catch (e) {
    if (e instanceof UploadRejectedError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    console.error("Upload processing failed", e);
    return NextResponse.json(
      { error: "Upload could not be processed" },
      { status: isXaiRequestError(e) ? 502 : 500 },
    );
  }
}
