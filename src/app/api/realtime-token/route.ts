import { NextRequest, NextResponse } from "next/server";
import { API_RATE_LIMITS, rateLimit, sameOrigin } from "@/lib/api-guard";

export const runtime = "nodejs";

// Mint a short-lived ephemeral client secret so the browser can open the
// realtime WebSocket without ever seeing the real XAI_API_KEY.
export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const limited = rateLimit(req, "realtime-token", API_RATE_LIMITS.realtimeToken);
  if (limited) return limited;

  const apiKey = process.env.XAI_API_KEY;
  if (!apiKey) {
    return NextResponse.json({ error: "Server is not configured" }, { status: 500 });
  }

  try {
    const res = await fetch("https://api.x.ai/v1/realtime/client_secrets", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ expires_after: { seconds: 300 } }),
    });

    if (!res.ok) {
      const detail = await res.text();
      console.error("xAI realtime token request failed", { status: res.status, detail });
      return NextResponse.json({ error: "Voice connection failed" }, { status: 502 });
    }

    const data = (await res.json()) as { value: string; expires_at: number };
    return NextResponse.json({ token: data.value, expires_at: data.expires_at });
  } catch (e) {
    console.error("Realtime token request failed", e);
    return NextResponse.json({ error: "Voice connection failed" }, { status: 502 });
  }
}
