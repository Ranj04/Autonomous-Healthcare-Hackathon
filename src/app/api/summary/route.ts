import { NextRequest, NextResponse } from "next/server";
import { draftVisitSummary } from "@/lib/summary";
import { API_RATE_LIMITS, rateLimit, sameOrigin } from "@/lib/api-guard";
import { isXaiRequestError } from "@/lib/xai";
import {
  InputValidationError,
  readJsonBody,
  validateSummaryBody,
} from "@/lib/validate";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const limited = rateLimit(req, "summary", API_RATE_LIMITS.summary);
  if (limited) return limited;

  try {
    const { parse } = validateSummaryBody(await readJsonBody(req));
    if (!process.env.XAI_API_KEY) {
      return NextResponse.json({ error: "Server is not configured" }, { status: 500 });
    }
    const summary = await draftVisitSummary(parse);
    return NextResponse.json({ summary });
  } catch (e) {
    if (e instanceof InputValidationError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    console.error("Summary generation failed", e);
    return NextResponse.json(
      { error: "Summary generation failed" },
      { status: isXaiRequestError(e) ? 502 : 500 },
    );
  }
}
