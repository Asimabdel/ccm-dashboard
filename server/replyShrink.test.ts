import { describe, expect, it } from "vitest";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import superjson from "superjson";
import { acceptedEncodings, finishReply, isBinaryReply, LAMBDA_REPLY_LIMIT, replyBytes, shrinkReply, tooLargeReply, TOO_LARGE_MESSAGE, type LambdaReply } from "./_core/replyShrink";

// Made-up rows only (no real people): the shape of a long list reply.
const bigList = (rows: number) => JSON.stringify(Array.from({ length: rows }, (_, i) => ({ id: i, name: `Test Person ${i}`, clinicName: "Sample Clinic", status: "active", note: "Follow up next month about the care plan and the home readings.", updatedAt: "2026-12-01T15:00:00.000Z" })));
const json = (body: string, extra: Record<string, string> = {}): LambdaReply => ({ statusCode: 200, headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), ...extra }, body, isBase64Encoded: false, cookies: ["a=b"] });

describe("acceptedEncodings", () => {
  it("reads what the browser takes, and leaves out what it refuses", () => {
    expect([...acceptedEncodings("gzip, deflate, br, zstd")]).toEqual(["gzip", "deflate", "br", "zstd"]);
    expect(acceptedEncodings("br;q=0, gzip;q=0.8").has("br")).toBe(false);
    expect(acceptedEncodings("br;q=0, gzip;q=0.8").has("gzip")).toBe(true);
    expect(acceptedEncodings(undefined).size).toBe(0);
  });
});

describe("isBinaryReply", () => {
  it("pictures, PDFs and other files are bytes; pages, data and calendars are text", () => {
    for (const type of ["image/png", "image/jpeg", "application/pdf", "application/octet-stream", "font/woff2", "application/zip"]) expect(isBinaryReply({ "content-type": type }), type).toBe(true);
    for (const type of ["text/html; charset=UTF-8", "application/json", "application/javascript; charset=UTF-8", "text/css", "text/calendar; charset=utf-8", "image/svg+xml", "text/plain", "application/manifest+json", "application/fhir+json"]) expect(isBinaryReply({ "content-type": type }), type).toBe(false);
    // A redirect or an empty reply has no type: nothing to protect.
    expect(isBinaryReply({})).toBe(false);
    expect(isBinaryReply(undefined)).toBe(false);
  });
});

describe("shrinkReply", () => {
  it("compresses a long JSON reply with brotli and the text comes back the same", () => {
    const body = bigList(5_000);
    const out = shrinkReply("gzip, deflate, br", json(body));
    expect(out.isBase64Encoded).toBe(true);
    expect(out.headers!["content-encoding"]).toBe("br");
    expect(out.headers!["vary"]).toBe("Accept-Encoding");
    expect(out.headers!["content-length"]).toBeUndefined();
    expect(out.cookies).toEqual(["a=b"]);
    expect(out.body!.length).toBeLessThan(body.length / 5);
    expect(brotliDecompressSync(Buffer.from(out.body!, "base64")).toString("utf8")).toBe(body);
  });

  it("uses gzip for a browser that doesn't take brotli", () => {
    const body = bigList(500);
    const out = shrinkReply("gzip, deflate", json(body));
    expect(out.headers!["content-encoding"]).toBe("gzip");
    expect(gunzipSync(Buffer.from(out.body!, "base64")).toString("utf8")).toBe(body);
  });

  it("keeps accents and other non-English text intact", () => {
    const body = JSON.stringify({ text: "Señora, ¿cómo está? مرحبا 👋 ".repeat(200) });
    const out = shrinkReply("br", json(body));
    expect(brotliDecompressSync(Buffer.from(out.body!, "base64")).toString("utf8")).toBe(body);
  });

  it("adds to a Vary header that is already there", () => {
    const out = shrinkReply("br", json(bigList(100), { Vary: "trpc-accept" }));
    expect(out.headers!["vary"]).toBe("trpc-accept, Accept-Encoding");
    expect(out.headers!["Vary"]).toBeUndefined();
  });

  it("leaves alone: no Accept-Encoding, small replies, pictures and PDFs, replies already encoded, 304s", () => {
    const body = bigList(100);
    expect(shrinkReply(undefined, json(body))).toEqual(json(body));
    expect(shrinkReply("identity", json(body))).toEqual(json(body));
    expect(shrinkReply("br", json('{"ok":true}'))).toEqual(json('{"ok":true}'));
    const pdf: LambdaReply = { statusCode: 200, headers: { "content-type": "application/pdf" }, body: "x".repeat(5000), isBase64Encoded: true };
    expect(shrinkReply("br", pdf)).toBe(pdf);
    const png: LambdaReply = { statusCode: 200, headers: { "content-type": "image/png" }, body: "x".repeat(5000), isBase64Encoded: false };
    expect(shrinkReply("br", png)).toBe(png);
    const encoded = json(body, { "content-encoding": "gzip" });
    expect(shrinkReply("br", encoded)).toBe(encoded);
    const notModified: LambdaReply = { statusCode: 304, headers: { "content-type": "application/javascript" }, body: "", isBase64Encoded: false };
    expect(shrinkReply("br", notModified)).toBe(notModified);
  });

  it("compresses the page and its program and style files", () => {
    for (const type of ["text/html; charset=UTF-8", "application/javascript; charset=UTF-8", "text/css; charset=UTF-8", "image/svg+xml"]) {
      const out = shrinkReply("br", { statusCode: 200, headers: { "Content-Type": type }, body: "const a = 1; ".repeat(500), isBase64Encoded: false });
      expect(out.headers!["content-encoding"], type).toBe("br");
    }
  });
});

describe("finishReply", () => {
  const event = (path: string, accept: string | undefined = "gzip, br") => ({ rawPath: path, headers: accept ? { "accept-encoding": accept } : {}, requestContext: { http: { method: "GET" } } });

  it("a list far over AWS's limit goes out well under it once compressed (the CCM roster failure)", () => {
    const body = bigList(60_000);
    const raw = json(body);
    expect(replyBytes(raw)).toBeGreaterThan(LAMBDA_REPLY_LIMIT);
    const lines: string[] = [];
    const out = finishReply(event("/api/trpc/auth.me,workforce.me.today,patients.list"), raw, Date.now(), (l) => lines.push(l));
    expect(out.statusCode).toBe(200);
    expect(replyBytes(out)).toBeLessThan(LAMBDA_REPLY_LIMIT / 4);
    expect(brotliDecompressSync(Buffer.from(out.body!, "base64")).toString("utf8")).toBe(body);
    // Noted in the log so the heavy list can be found, with the path only.
    expect(lines.join("\n")).toContain("[reply] big GET /api/trpc/auth.me,workforce.me.today,patients.list");
  });

  it("a reply still too large becomes a clear error the page can read, and is logged", () => {
    const raw = json(bigList(60_000));
    const lines: string[] = [];
    const out = finishReply(event("/api/trpc/patients.list", ""), raw, Date.now(), (l) => lines.push(l));
    expect(out.statusCode).toBe(413);
    expect(replyBytes(out)).toBeLessThan(2_000);
    const err = superjson.deserialize(JSON.parse(out.body!).error) as { message: string; code: number; data: { code: string } };
    expect(err.message).toBe(TOO_LARGE_MESSAGE);
    expect(typeof err.code).toBe("number");
    expect(err.data.code).toBe("PAYLOAD_TOO_LARGE");
    expect(lines[0]).toMatch(/^\[reply\] too large GET \/api\/trpc\/patients\.list \d+ bytes$/);
  });

  it("never logs the query string (it can hold what someone searched for)", () => {
    const lines: string[] = [];
    finishReply({ rawPath: "/api/trpc/directory.search", rawQueryString: "input=secret", headers: {}, requestContext: { http: { method: "GET" } } } as never, { statusCode: 500, headers: { "content-type": "application/json" }, body: "{}" }, Date.now(), (l) => lines.push(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[reply\] 500 GET \/api\/trpc\/directory\.search \d+ms$/);
    expect(lines[0]).not.toContain("secret");
  });

  it("an ordinary small reply passes through untouched and says nothing", () => {
    const lines: string[] = [];
    const raw = json('{"ok":true}');
    expect(finishReply(event("/api/trpc/auth.me"), raw, Date.now(), (l) => lines.push(l))).toEqual(raw);
    expect(lines).toEqual([]);
  });

  it("outside the data API a too-large reply is a plain 413", () => {
    expect(tooLargeReply("/assets/index-abc.js").headers!["content-type"]).toContain("text/plain");
  });
});
