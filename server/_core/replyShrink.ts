import { brotliCompressSync, constants, gzipSync } from "node:zlib";

/**
 * Lambda hands a reply back as one JSON envelope, and AWS refuses any envelope over 6,291,556 bytes: the
 * browser then gets a bare 500 for the whole request (every call batched into it, the time clock included).
 * Nothing was compressed before 2026-12-14, so a long patient list crossed that line and the main program
 * file sat at 76% of it. This compresses every text reply on its way out (JSON shrinks about 8x, the program
 * files about 4x) and turns a reply that is still too big into a clear, logged error instead of a bare 500.
 */
export interface LambdaReply {
  statusCode: number;
  headers?: Record<string, string>;
  body?: string;
  isBase64Encoded?: boolean;
  cookies?: string[];
  multiValueHeaders?: Record<string, string[]>;
}

/** AWS's hard limit for a reply envelope from a Lambda called by API Gateway. */
export const LAMBDA_REPLY_LIMIT = 6_291_556;
/** Smaller than this isn't worth the work. */
const MIN_BYTES = 1024;
const SHRINKABLE = /^(text\/|application\/(json|javascript|x-javascript|xml|manifest\+json)|image\/svg\+xml)/i;
/** Replies that are text (everything else, pictures above all, is bytes and must not be read as text). */
const TEXT_TYPE = /^(text\/|application\/(json|javascript|x-javascript|xml|x-www-form-urlencoded|[\w.+-]+\+(json|xml))|image\/svg\+xml)/i;

/**
 * Whether a reply is bytes rather than text. Without this the server read every reply as text, which damaged
 * pictures on the way out: the phone home-screen icon and the icon on pop-up reminders arrived unreadable
 * (found 2026-12-14; the three .png icons were the only files affected).
 */
export function isBinaryReply(headers: Record<string, unknown> | undefined): boolean {
  const type = String(headers?.["content-type"] ?? headers?.["Content-Type"] ?? "").trim();
  return !!type && !TEXT_TYPE.test(type);
}

const header = (headers: Record<string, string> | undefined, name: string): string | undefined => {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? headers[key] : undefined;
};

/** The encodings the browser said it takes ("gzip, deflate, br;q=0.9" → gzip, deflate, br; q=0 means no). */
export function acceptedEncodings(acceptEncoding: string | undefined | null): Set<string> {
  const out = new Set<string>();
  for (const part of String(acceptEncoding ?? "").split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    if (q && Number(q.slice(2)) === 0) continue;
    out.add(name.trim());
  }
  return out;
}

/** Compress a text reply (brotli when the browser takes it, else gzip). Anything else comes back untouched. */
export function shrinkReply(acceptEncoding: string | undefined | null, reply: LambdaReply): LambdaReply {
  if (!reply || typeof reply.body !== "string" || !reply.body || reply.isBase64Encoded) return reply;
  if (reply.statusCode === 204 || reply.statusCode === 206 || reply.statusCode === 304) return reply;
  if (header(reply.headers, "content-encoding") || header(reply.headers, "content-range")) return reply;
  if (/no-transform/i.test(header(reply.headers, "cache-control") ?? "")) return reply;
  if (!SHRINKABLE.test(header(reply.headers, "content-type") ?? "")) return reply;
  const raw = Buffer.from(reply.body, "utf8");
  if (raw.length < MIN_BYTES) return reply;
  const accepts = acceptedEncodings(acceptEncoding);
  let packed: Buffer, encoding: string;
  if (accepts.has("br")) {
    packed = brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
    encoding = "br";
  } else if (accepts.has("gzip")) {
    packed = gzipSync(raw, { level: 6 });
    encoding = "gzip";
  } else return reply;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(reply.headers ?? {})) {
    const key = k.toLowerCase();
    if (key === "content-length" || key === "vary") continue;
    headers[k] = v;
  }
  const vary = header(reply.headers, "vary");
  headers["content-encoding"] = encoding;
  headers["vary"] = vary && !/accept-encoding/i.test(vary) ? `${vary}, Accept-Encoding` : vary || "Accept-Encoding";
  // A copy of multiValueHeaders (older gateway format) would still carry the old length.
  const multi = reply.multiValueHeaders
    ? Object.fromEntries(Object.entries(reply.multiValueHeaders).filter(([k]) => k.toLowerCase() !== "content-length"))
    : undefined;
  return { ...reply, headers, ...(multi ? { multiValueHeaders: { ...multi, "content-encoding": [encoding], vary: [headers["vary"]!] } } : {}), body: packed.toString("base64"), isBase64Encoded: true };
}

/** How big the envelope is that Lambda will send (what AWS measures against its limit). */
export function replyBytes(reply: LambdaReply): number {
  // Only worth measuring exactly when the body is anywhere near the limit.
  const body = reply?.body ?? "";
  if (body.length < LAMBDA_REPLY_LIMIT / 4) return body.length;
  return Buffer.byteLength(JSON.stringify(reply));
}

export const TOO_LARGE_MESSAGE = "This list is too large to load in one go. Narrow it with a filter or a shorter date range, and tell the office so it can be fixed.";

/**
 * The reply sent in place of one AWS would refuse: a real error the page can show, not a bare 500. For the data
 * API it is shaped the way the page's data client reads errors (superjson: the error sits under "json"); one
 * object answers every call bundled into the request.
 */
export function tooLargeReply(path = ""): LambdaReply {
  if (!path.startsWith("/api/trpc")) {
    return { statusCode: 413, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }, body: "Too large to send.", isBase64Encoded: false };
  }
  return {
    statusCode: 413,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: JSON.stringify({ error: { json: { message: TOO_LARGE_MESSAGE, code: -32013, data: { code: "PAYLOAD_TOO_LARGE", httpStatus: 413 } } } }),
    isBase64Encoded: false,
  };
}

/** The path of a request with nothing personal in it: tRPC paths are procedure names; the query string is never included. */
export function safePath(event: { rawPath?: string; path?: string } | null | undefined): string {
  return String(event?.rawPath ?? event?.path ?? "").slice(0, 300);
}

/**
 * The last step for every web reply: compress it, refuse it cleanly if it is still too big, and log (path only,
 * never the query string) anything that failed or dragged, so the next "the site is acting up" has a trail.
 */
export function finishReply(event: { rawPath?: string; path?: string; headers?: Record<string, string | undefined>; requestContext?: { http?: { method?: string } }; httpMethod?: string }, reply: LambdaReply, startedAt: number, log: (line: string) => void = console.warn): LambdaReply {
  const method = event?.requestContext?.http?.method ?? event?.httpMethod ?? "";
  const accept = event?.headers ? (event.headers["accept-encoding"] ?? event.headers["Accept-Encoding"]) : undefined;
  let out = reply;
  try { out = shrinkReply(accept, reply); } catch (e) { log(`[reply] compress failed ${method} ${safePath(event)}: ${(e as Error).message}`); }
  const bytes = replyBytes(out);
  const ms = Date.now() - startedAt;
  if (bytes > LAMBDA_REPLY_LIMIT - 20_000) {
    log(`[reply] too large ${method} ${safePath(event)} ${bytes} bytes`);
    return tooLargeReply(safePath(event));
  }
  if (out?.statusCode >= 500) log(`[reply] ${out.statusCode} ${method} ${safePath(event)} ${ms}ms`);
  else if (ms > 8_000) log(`[reply] slow ${method} ${safePath(event)} ${ms}ms`);
  else if ((reply?.body?.length ?? 0) > 3_000_000 && safePath(event).startsWith("/api/")) log(`[reply] big ${method} ${safePath(event)} ${reply.body!.length} chars before compression`);
  return out;
}
