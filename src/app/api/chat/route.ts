import { NextRequest, NextResponse } from "next/server";
import { buildVoiceSession } from "@/lib/voice-context";
import {
  isXaiRequestError,
  XAI_CHAT_MODEL,
  XaiRequestError,
} from "@/lib/xai";
import { API_RATE_LIMITS, rateLimit, sameOrigin } from "@/lib/api-guard";
import {
  InputValidationError,
  readJsonBody,
  validateChatBody,
} from "@/lib/validate";

export const runtime = "nodejs";
export const maxDuration = 60;

// Text-chat turn. Stateless: the client sends the full conversation as the
// Responses `input` array and we relay one model call. Same docType-keyed
// instructions and the same tools as the voice path (via buildVoiceSession),
// so the typed advocate behaves identically — only the modality differs.
export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const limited = rateLimit(req, "chat", API_RATE_LIMITS.chat);
  if (limited) return limited;

  try {
    const { docType, parse, analysis, input } = validateChatBody(
      await readJsonBody(req),
    );
    const apiKey = process.env.XAI_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: "Server is not configured" }, { status: 500 });
    }

    const { instructions, tools } = buildVoiceSession(docType, parse, { analysis });

    let res: Response;
    try {
      res = await fetch("https://api.x.ai/v1/responses", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: XAI_CHAT_MODEL,
          instructions,
          input,
          tools,
        }),
      });
    } catch (error) {
      console.error("xAI chat request failed", error);
      throw new XaiRequestError();
    }

    if (!res.ok) {
      const detail = await res.text();
      console.error("xAI chat request failed", { status: res.status, detail });
      throw new XaiRequestError();
    }

    const data = (await res.json()) as {
      output?: unknown[];
      output_text?: string;
    };

    // Return the raw output items so the client can append them to its history
    // verbatim and drive the tool loop, plus the assistant text for display.
    return NextResponse.json({
      output: data.output ?? [],
      output_text: data.output_text ?? "",
    });
  } catch (e) {
    if (e instanceof InputValidationError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    console.error("Chat failed", e);
    return NextResponse.json(
      { error: "Chat failed" },
      { status: isXaiRequestError(e) ? 502 : 500 },
    );
  }
}
