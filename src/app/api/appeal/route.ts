import { NextRequest, NextResponse } from "next/server";
import { draftAppealLetter } from "@/lib/appeal";
import { API_RATE_LIMITS, rateLimit, sameOrigin } from "@/lib/api-guard";
import { isXaiRequestError } from "@/lib/xai";
import {
  InputValidationError,
  readJsonBody,
  validateAppealBody,
} from "@/lib/validate";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const limited = rateLimit(req, "appeal", API_RATE_LIMITS.appeal);
  if (limited) return limited;

  try {
    const body = validateAppealBody(await readJsonBody(req));
    if (!process.env.XAI_API_KEY) {
      return NextResponse.json({ error: "Server is not configured" }, { status: 500 });
    }
    const letter = await draftAppealLetter(
      body.analysis,
      body.service_date,
      body.disputedIds ?? [],
      body.patient_name,
    );
    return NextResponse.json({ letter });
  } catch (e) {
    if (e instanceof InputValidationError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    console.error("Appeal draft failed", e);
    return NextResponse.json(
      { error: "Appeal draft failed" },
      { status: isXaiRequestError(e) ? 502 : 500 },
    );
  }
}
