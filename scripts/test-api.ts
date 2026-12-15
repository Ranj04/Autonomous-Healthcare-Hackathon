// Offline route-handler checks. globalThis.fetch is replaced before any route
// is called, and the mock never forwards a request to the network.

import { NextRequest } from "next/server";
import { POST as chatPost } from "../src/app/api/chat/route";
import { POST as realtimeTokenPost } from "../src/app/api/realtime-token/route";
import { POST as uploadPost } from "../src/app/api/upload/route";
import { POST as appealPost } from "../src/app/api/appeal/route";
import { POST as summaryPost } from "../src/app/api/summary/route";
import {
  __resetRateLimits,
  API_RATE_LIMITS,
} from "../src/lib/api-guard";
import { MAX_UPLOAD_BYTES } from "../src/lib/images";

type MockMode = "success" | "upstream-error";

let pass = true;
let mockMode: MockMode = "success";
const fetchCalls: { url: string; init?: RequestInit }[] = [];

function check(label: string, condition: boolean): void {
  console.log(`${condition ? "✅" : "❌"} ${label}`);
  if (!condition) pass = false;
}

function headers(extra: HeadersInit = {}): Headers {
  return new Headers({
    origin: "http://localhost",
    host: "localhost",
    "x-forwarded-for": "203.0.113.10",
    ...Object.fromEntries(new Headers(extra)),
  });
}

function jsonRequest(path: string, body: unknown, extra: HeadersInit = {}): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: headers({
      "content-type": "application/json",
      ...Object.fromEntries(new Headers(extra)),
    }),
    body: JSON.stringify(body),
  });
}

const analysis = {
  lines: [],
  total_billed: 0,
  total_overcharge: 0,
};

const validChat = {
  docType: "bill",
  parse: { line_items: [] },
  analysis,
  input: [
    { role: "user", content: "Please explain this bill." },
    { type: "reasoning", id: "reasoning-1", summary: [] },
    {
      type: "function_call",
      call_id: "call-1",
      name: "mark_disputed",
      arguments: "{\"line_id\":0}",
    },
    {
      type: "function_call_output",
      call_id: "call-1",
      output: "{\"ok\":true,\"line_id\":0}",
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "I marked that line." }],
    },
  ],
};

async function responseJson(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function main(): Promise<void> {
  const mutableEnv = process.env as Record<string, string | undefined>;
  const originalNodeEnv = mutableEnv.NODE_ENV;
  const originalApiKey = mutableEnv.XAI_API_KEY;
  const originalFetch = globalThis.fetch;

  mutableEnv.XAI_API_KEY = "test-key";
  mutableEnv.NODE_ENV = "test";

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (!url.startsWith("https://api.x.ai/")) {
      throw new Error(`Blocked unexpected network request: ${url}`);
    }
    fetchCalls.push({ url, init });

    if (mockMode === "upstream-error") {
      return Response.json(
        { error: { code: "invalid_request", message: "UPSTREAM_PRIVATE_DETAIL" } },
        { status: 400 },
      );
    }
    if (url.endsWith("/v1/realtime/client_secrets")) {
      return Response.json({ value: "mock-ephemeral-token", expires_at: 123456 });
    }

    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const hasImage = JSON.stringify(body).includes("input_image");
    if (hasImage) {
      return Response.json({
        output_text: JSON.stringify({
          patient_name: "Test Patient",
          service_date: "2026-01-02",
          line_items: [{ description: "Office visit", cpt: "99213", billed: 120 }],
        }),
      });
    }
    return Response.json({
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Mock response" }],
        },
      ],
      output_text: "Mock response",
    });
  };

  try {
    __resetRateLimits();
    fetchCalls.length = 0;
    let res = await chatPost(jsonRequest("/api/chat", validChat));
    const validChatData = await responseJson(res);
    const forwarded = JSON.parse(fetchCalls[0]?.init?.body as string) as {
      input?: unknown;
    };
    check(
      "chat valid -> 200 and forwards input",
      res.status === 200 &&
        validChatData.output_text === "Mock response" &&
        JSON.stringify(forwarded.input) === JSON.stringify(validChat.input),
    );

    __resetRateLimits();
    res = await chatPost(
      jsonRequest("/api/chat", { ...validChat, docType: "evil" }),
    );
    check("chat bad docType -> 400", res.status === 400);

    __resetRateLimits();
    res = await chatPost(
      jsonRequest("/api/chat", { ...validChat, parse: {}, analysis: undefined }),
    );
    check("chat bill without parse/analysis shape -> 400", res.status === 400);

    __resetRateLimits();
    res = await chatPost(
      jsonRequest("/api/chat", { ...validChat, docType: "discharge", parse: {}, analysis: undefined }),
    );
    check("chat discharge with empty parse -> 400", res.status === 400);

    __resetRateLimits();
    res = await chatPost(
      jsonRequest("/api/chat", {
        ...validChat,
        docType: "discharge",
        analysis: undefined,
        parse: {
          diagnosis: "Sprain",
          medications: [
            { name: "Ibuprofen", frequency_per_day: 3, duration: "5 days" },
            { name: "Unknown", frequency_per_day: null, duration: "" },
          ],
          follow_ups: ["Clinic in 1 week"],
          warning_signs: [],
          activity_restrictions: [],
        },
      }),
    );
    check("chat valid discharge -> 200", res.status === 200);

    __resetRateLimits();
    res = await chatPost(
      jsonRequest("/api/chat", {
        ...validChat,
        input: [{ role: "user", content: "x".repeat(4_001) }],
      }),
    );
    check("chat oversized text field -> 400", res.status === 400);

    __resetRateLimits();
    res = await chatPost(
      jsonRequest("/api/chat", {
        ...validChat,
        input: [{ role: "user", content: "x".repeat(205 * 1024) }],
      }),
    );
    check("chat oversized JSON body -> 413", res.status === 413);

    __resetRateLimits();
    res = await chatPost(
      jsonRequest("/api/chat", {
        ...validChat,
        input: Array.from({ length: 151 }, () => ({ role: "user", content: "hi" })),
      }),
    );
    check("chat too many items -> 400", res.status === 400);

    __resetRateLimits();
    res = await chatPost(
      jsonRequest("/api/chat", validChat, { origin: "https://attacker.example" }),
    );
    check("chat foreign Origin -> 403", res.status === 403);

    __resetRateLimits();
    mockMode = "upstream-error";
    const logged: string[] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? a.message : JSON.stringify(a))).join(" "));
    };
    try {
      res = await chatPost(jsonRequest("/api/chat", validChat));
    } finally {
      console.error = originalConsoleError;
    }
    const upstreamError = await res.text();
    check(
      "upstream xAI error is generic",
      res.status === 502 &&
        upstreamError.includes("Chat failed") &&
        !upstreamError.includes("UPSTREAM_PRIVATE_DETAIL"),
    );
    check(
      "upstream xAI error body is not logged, only status and code",
      logged.some((l) => l.includes("invalid_request") && l.includes("400")) &&
        !logged.some((l) => l.includes("UPSTREAM_PRIVATE_DETAIL")),
    );
    mockMode = "success";

    __resetRateLimits();
    for (let i = 0; i < API_RATE_LIMITS.chat.limit; i += 1) {
      res = await chatPost(jsonRequest("/api/chat", validChat));
    }
    res = await chatPost(jsonRequest("/api/chat", validChat));
    check(
      "chat rate limit -> 429 with Retry-After",
      res.status === 429 && Number(res.headers.get("retry-after")) >= 1,
    );

    __resetRateLimits();
    mutableEnv.NODE_ENV = "production";
    res = await realtimeTokenPost(
      new NextRequest("http://localhost/api/realtime-token", { method: "POST" }),
    );
    check("realtime-token missing Origin in production -> 403", res.status === 403);

    __resetRateLimits();
    res = await realtimeTokenPost(
      new NextRequest("http://localhost/api/realtime-token", {
        method: "POST",
        headers: headers(),
      }),
    );
    const tokenData = await responseJson(res);
    check(
      "realtime-token matching Origin -> 200 with mock token",
      res.status === 200 && tokenData.token === "mock-ephemeral-token",
    );
    mutableEnv.NODE_ENV = "test";

    __resetRateLimits();
    delete mutableEnv.XAI_API_KEY;
    res = await chatPost(jsonRequest("/api/chat", validChat));
    const missingKeyData = await responseJson(res);
    check(
      "missing server key -> generic 500",
      res.status === 500 && missingKeyData.error === "Server is not configured",
    );
    mutableEnv.XAI_API_KEY = "test-key";

    __resetRateLimits();
    const evilForm = new FormData();
    evilForm.set("docType", "evil");
    evilForm.set("file", new File(["png"], "bill.png", { type: "image/png" }));
    res = await uploadPost(
      new NextRequest("http://localhost/api/upload", {
        method: "POST",
        headers: headers(),
        body: evilForm,
      }),
    );
    check("upload docType evil -> 400", res.status === 400);

    __resetRateLimits();
    const htmlForm = new FormData();
    htmlForm.set("docType", "bill");
    htmlForm.set("file", new File(["<p>no</p>"], "x.html", { type: "text/html" }));
    res = await uploadPost(
      new NextRequest("http://localhost/api/upload", {
        method: "POST",
        headers: headers(),
        body: htmlForm,
      }),
    );
    check("upload text/html -> 400", res.status === 400);

    __resetRateLimits();
    res = await uploadPost(
      new NextRequest("http://localhost/api/upload", {
        method: "POST",
        headers: headers({
          "content-length": String(MAX_UPLOAD_BYTES + 1024 * 1024 + 1),
        }),
      }),
    );
    check("upload oversized Content-Length -> 413", res.status === 413);

    // Chunked bodies with no Content-Length must be cut off while streaming.
    const chunkedBody = (totalBytes: number, onPull: () => void) => {
      let sent = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          onPull();
          if (sent >= totalBytes) return controller.close();
          const n = Math.min(256 * 1024, totalBytes - sent);
          sent += n;
          controller.enqueue(new Uint8Array(n).fill(0x61));
        },
      });
    };
    let pulls = 0;
    __resetRateLimits();
    res = await uploadPost(
      new NextRequest("http://localhost/api/upload", {
        method: "POST",
        headers: headers({ "content-type": "multipart/form-data; boundary=x" }),
        body: chunkedBody(MAX_UPLOAD_BYTES * 4, () => pulls++),
        duplex: "half",
      } as ConstructorParameters<typeof NextRequest>[1]),
    );
    check(
      "upload chunked body over the cap -> 413 without reading it all",
      res.status === 413 && pulls < ((MAX_UPLOAD_BYTES * 4) / (256 * 1024)) / 2,
    );

    __resetRateLimits();
    res = await chatPost(
      new NextRequest("http://localhost/api/chat", {
        method: "POST",
        headers: headers({ "content-type": "application/json" }),
        body: chunkedBody(5 * 1024 * 1024, () => {}),
        duplex: "half",
      } as ConstructorParameters<typeof NextRequest>[1]),
    );
    check("chat chunked body over the cap -> 413", res.status === 413);

    __resetRateLimits();
    const pngForm = new FormData();
    pngForm.set("docType", "bill");
    pngForm.set(
      "file",
      new File([Buffer.from("89504e470d0a1a0a", "hex")], "bill.png", {
        type: "image/png",
      }),
    );
    res = await uploadPost(
      new NextRequest("http://localhost/api/upload", {
        method: "POST",
        headers: headers(),
        body: pngForm,
      }),
    );
    const uploadData = await responseJson(res);
    check(
      "upload valid PNG with mocked vision -> 200 bill result",
      res.status === 200 &&
        isRecord(uploadData.parsed) &&
        Array.isArray(uploadData.parsed.line_items),
    );

    __resetRateLimits();
    res = await appealPost(jsonRequest("/api/appeal", { analysis: {}, disputedIds: [] }));
    check("appeal invalid body -> 400", res.status === 400);

    __resetRateLimits();
    res = await summaryPost(jsonRequest("/api/summary", { parse: { diagnosis: 12 } }));
    check("summary invalid body -> 400", res.status === 400);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalNodeEnv === undefined) delete mutableEnv.NODE_ENV;
    else mutableEnv.NODE_ENV = originalNodeEnv;
    if (originalApiKey === undefined) delete mutableEnv.XAI_API_KEY;
    else mutableEnv.XAI_API_KEY = originalApiKey;
    __resetRateLimits();
  }

  console.log(pass ? "\n✅ API ROUTES PASS" : "\n❌ API ROUTES FAILED");
  process.exit(pass ? 0 : 1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
