// Thin client for the xAI Responses API (vision + chat).
// Endpoint and model confirmed from docs.x.ai (image-understanding guide).

export const XAI_VISION_MODEL = "grok-4.3";
// Text chat model for the typed-conversation path. Same family as vision; the
// docs (docs.x.ai) recommend grok-4.3 for general chat + tool calling.
export const XAI_CHAT_MODEL = "grok-4.3";

export class XaiRequestError extends Error {
  readonly status = 502;

  constructor() {
    super("xAI request failed (status 502)");
    this.name = "XaiRequestError";
  }
}

export function isXaiRequestError(error: unknown): error is XaiRequestError {
  return error instanceof XaiRequestError;
}

type ContentPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string; detail?: "high" | "low" | "auto" };

async function xaiFetch(init: RequestInit): Promise<Response> {
  try {
    const res = await fetch("https://api.x.ai/v1/responses", init);
    if (!res.ok) {
      const detail = await res.text();
      console.error("xAI request failed", { status: res.status, detail });
      throw new XaiRequestError();
    }
    return res;
  } catch (error) {
    if (isXaiRequestError(error)) throw error;
    console.error("xAI request failed", error);
    throw new XaiRequestError();
  }
}

// Call the Responses API with text + images and return the model's text output.
export async function xaiVision(
  systemText: string,
  userText: string,
  imageDataUrls: string[],
): Promise<string> {
  const apiKey = process.env.XAI_API_KEY;
  if (!apiKey) throw new Error("Server is not configured");

  const content: ContentPart[] = [
    { type: "input_text", text: userText },
    ...imageDataUrls.map(
      (url): ContentPart => ({ type: "input_image", image_url: url, detail: "high" }),
    ),
  ];

  const res = await xaiFetch({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: XAI_VISION_MODEL,
      instructions: systemText,
      input: [{ role: "user", content }],
    }),
  });

  const data = await res.json();
  return extractText(data);
}

// Pull the concatenated text out of a Responses API payload.
function extractText(data: unknown): string {
  const d = data as {
    output_text?: string;
    output?: { content?: { type?: string; text?: string }[] }[];
  };
  if (typeof d.output_text === "string" && d.output_text.length) {
    return d.output_text;
  }
  const parts: string[] = [];
  for (const item of d.output ?? []) {
    for (const c of item.content ?? []) {
      if (c.type === "output_text" && c.text) parts.push(c.text);
    }
  }
  return parts.join("");
}

// Text-only chat call (used for drafting the appeal letter).
export async function xaiChat(systemText: string, userText: string): Promise<string> {
  const apiKey = process.env.XAI_API_KEY;
  if (!apiKey) throw new Error("Server is not configured");

  const res = await xaiFetch({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: XAI_CHAT_MODEL,
      instructions: systemText,
      input: [{ role: "user", content: [{ type: "input_text", text: userText }] }],
    }),
  });

  return extractText(await res.json());
}

// Models sometimes wrap JSON in ```json fences, or add a stray sentence before
// or after it. Strip fences first; if that still won't parse, fall back to the
// outermost {...} / [...] span so incidental prose doesn't 500 the request.
export function parseJsonFromModel<T>(text: string): T {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/, "")
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.search(/[[{]/);
    const open = cleaned[start];
    const end = cleaned.lastIndexOf(open === "{" ? "}" : "]");
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as T;
    }
    throw new Error("Could not parse JSON from model response");
  }
}
