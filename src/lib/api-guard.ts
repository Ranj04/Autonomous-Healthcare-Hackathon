import { NextResponse } from "next/server";

export type RateLimit = {
  limit: number;
  windowMs: number;
};

export const API_RATE_LIMITS = {
  upload: { limit: 10, windowMs: 10 * 60_000 },
  chat: { limit: 30, windowMs: 60_000 },
  appeal: { limit: 10, windowMs: 10 * 60_000 },
  summary: { limit: 10, windowMs: 10 * 60_000 },
  realtimeToken: { limit: 10, windowMs: 10 * 60_000 },
} as const satisfies Record<string, RateLimit>;

type RateBucket = {
  count: number;
  resetAt: number;
};

// This map is local to one serverless instance. It is a best-effort spend
// guard, not a globally coordinated quota.
const buckets = new Map<string, RateBucket>();
const MAX_BUCKETS = 10_000;
let checksSincePrune = 0;

function prune(now: number): void {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }

  // Expired entries normally keep this small. Under a flood of unique IPs,
  // evict the oldest insertion(s) as a final memory bound.
  while (buckets.size >= MAX_BUCKETS) {
    const oldest = buckets.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
}

export function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for")?.split(",", 1)[0]?.trim();
  if (forwarded) return forwarded;
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

export function tooManyRequests(retryAfterSeconds: number): NextResponse {
  return NextResponse.json(
    { error: "Too many requests" },
    {
      status: 429,
      headers: { "Retry-After": String(Math.max(1, Math.ceil(retryAfterSeconds))) },
    },
  );
}

export function rateLimit(
  req: Request,
  route: string,
  config: RateLimit,
): NextResponse | null {
  const now = Date.now();
  checksSincePrune += 1;
  if (checksSincePrune >= 100 || buckets.size >= MAX_BUCKETS) {
    prune(now);
    checksSincePrune = 0;
  }

  const key = `${route}:${clientIp(req)}`;
  const existing = buckets.get(key);
  if (!existing || existing.resetAt <= now) {
    if (!existing && buckets.size >= MAX_BUCKETS) prune(now);
    buckets.set(key, { count: 1, resetAt: now + config.windowMs });
    return null;
  }

  if (existing.count >= config.limit) {
    return tooManyRequests((existing.resetAt - now) / 1_000);
  }

  existing.count += 1;
  return null;
}

export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return process.env.NODE_ENV !== "production";

  const expectedHost =
    req.headers.get("x-forwarded-host")?.split(",", 1)[0]?.trim() ||
    req.headers.get("host")?.trim();
  if (!expectedHost) return false;

  try {
    return new URL(origin).host.toLowerCase() === expectedHost.toLowerCase();
  } catch {
    return false;
  }
}

export function __resetRateLimits(): void {
  buckets.clear();
  checksSincePrune = 0;
}
