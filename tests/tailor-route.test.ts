import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { maxDuration } from "../app/api/tailor/route";
import { handleTailorPost } from "../app/api/lib/tailor-post";
import { readTailorJobDescription } from "../app/api/lib/read-json-body";
import {
  BODY_MAX_BYTES,
  BODY_READ_TIMEOUT,
  BODY_READ_TIMEOUT_MS,
  BODY_TOO_LARGE,
  CLIENT_FETCH_TIMEOUT_MS,
  GENERIC_ERROR,
  INVALID_JSON,
  MAX_CCC_FETCH_TIMEOUT_MS,
  TAILOR_MAX_DURATION_SEC,
  TRUSTED_CCC_CLIENT_IP,
} from "../app/lib/tailor-constants";

function snapshotEnv(keys: string[]): () => void {
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  return () => {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}

const signedIn = {
  getSessionUserId: async () => "user-a" as string | null,
  consume: () => ({ ok: true as const }),
};

function byteStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function streamingJsonRequest(stream: ReadableStream<Uint8Array>): Request {
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: stream,
    duplex: "half",
  };
  return new Request("http://127.0.0.1/api/tailor", init);
}

describe("readTailorJobDescription", () => {
  it("rejects Content-Length over the cap with 413", async () => {
    const request = new Request("http://127.0.0.1/api/tailor", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "64",
      },
      body: JSON.stringify({ jobDescription: "hi" }),
    });
    const result = await readTailorJobDescription(request, 16);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 413);
      assert.equal(result.error, BODY_TOO_LARGE);
    }
  });

  it("reads a complete body inside the deadline", async () => {
    const request = new Request("http://127.0.0.1/api/tailor", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jobDescription: "hello" }),
    });
    const result = await readTailorJobDescription(request, 1024, 5_000);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.jobDescription, "hello");
    }
  });

  it("caps a multibyte body on UTF-8 bytes", async () => {
    const jobDescription = "€😀";
    const exact = Buffer.from(JSON.stringify({ jobDescription }));
    const characters = JSON.stringify({ jobDescription }).length;
    assert.ok(exact.byteLength > characters);
    assert.ok(exact.byteLength - 1 >= characters);

    const exactResult = await readTailorJobDescription(
      streamingJsonRequest(byteStream(exact)),
      exact.byteLength
    );
    assert.equal(exactResult.ok, true);
    if (exactResult.ok) {
      assert.equal(exactResult.jobDescription, jobDescription);
    }

    const oneByteOver = Buffer.concat([exact, Buffer.from([0x20])]);
    assert.equal(oneByteOver.byteLength, exact.byteLength + 1);
    const overResult = await readTailorJobDescription(
      streamingJsonRequest(byteStream(oneByteOver)),
      exact.byteLength
    );
    assert.equal(overResult.ok, false);
    if (!overResult.ok) {
      assert.equal(overResult.status, 413);
      assert.equal(overResult.error, BODY_TOO_LARGE);
    }
  });

  it("returns 408 when cancel stays pending after a stalled body", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('{"jobDescription":"ab'));
      },
      cancel() {
        return new Promise<void>(() => undefined);
      },
    });
    const request = streamingJsonRequest(stream);
    const result = await Promise.race([
      readTailorJobDescription(request, 1024, 30),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("body read stayed open")), 400);
      }),
    ]);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 408);
      assert.equal(result.error, BODY_READ_TIMEOUT);
    }
  });

  it("returns 413 when cancel stays pending after an oversized chunk", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("x".repeat(64)));
      },
      cancel() {
        return new Promise<void>(() => undefined);
      },
    });
    const request = streamingJsonRequest(stream);
    const result = await Promise.race([
      readTailorJobDescription(request, 16, 5_000),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("body read stayed open")), 400);
      }),
    ]);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 413);
      assert.equal(result.error, BODY_TOO_LARGE);
    }
  });

  it("returns 408 when the body stalls after a partial chunk", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('{"jobDescription":"ab'));
      },
    });
    const request = streamingJsonRequest(stream);
    const result = await Promise.race([
      readTailorJobDescription(request, 1024, 30),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("body read stayed open")), 400);
      }),
    ]);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 408);
      assert.equal(result.error, BODY_READ_TIMEOUT);
    }
  });

  it("returns 400 for invalid UTF-8 that would stay valid JSON after replacement", async () => {
    const encoder = new TextEncoder();
    const prefix = encoder.encode('{"jobDescription":"hello');
    const suffix = encoder.encode('"}');
    const invalidUtf8 = new Uint8Array(prefix.length + 1 + suffix.length);
    invalidUtf8.set(prefix, 0);
    invalidUtf8[prefix.length] = 0xff;
    invalidUtf8.set(suffix, prefix.length + 1);
    const result = await readTailorJobDescription(
      streamingJsonRequest(byteStream(invalidUtf8)),
      1024,
      5_000
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 400);
      assert.equal(result.error, INVALID_JSON);
    }
  });

  it("accepts well-formed UTF-8 in the job description", async () => {
    const cafe = new TextEncoder().encode('{"jobDescription":"café"}');
    const result = await readTailorJobDescription(
      streamingJsonRequest(byteStream(cafe)),
      1024,
      5_000
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.jobDescription, "café");
    }
  });

  it("returns an empty job description when the request has no body", async () => {
    const request = new Request("http://127.0.0.1/api/tailor", { method: "POST" });
    const result = await readTailorJobDescription(request, 1024, 30);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.jobDescription, "");
    }
  });

  it("rejects a body over the cap with 413", async () => {
    const request = new Request("http://127.0.0.1/api/tailor", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jobDescription: "abcdefghijklmnop" }),
    });
    const result = await readTailorJobDescription(request, 16);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 413);
    }
  });
});

describe("POST /api/tailor", () => {
  it("keeps body read plus CCC fetch inside maxDuration with headroom", () => {
    assert.equal(maxDuration, TAILOR_MAX_DURATION_SEC);
    const routeMs = maxDuration * 1000;
    const headroomMs = 5_000;
    assert.ok(BODY_READ_TIMEOUT_MS + MAX_CCC_FETCH_TIMEOUT_MS <= routeMs - headroomMs);
  });

  it("keeps the browser tailor deadline above the route budget", () => {
    const routeMs = maxDuration * 1000;
    assert.ok(CLIENT_FETCH_TIMEOUT_MS > routeMs);
    assert.ok(CLIENT_FETCH_TIMEOUT_MS > BODY_READ_TIMEOUT_MS + MAX_CCC_FETCH_TIMEOUT_MS);
  });

  it("rejects a body over BODY_MAX_BYTES with 413 and does not call CCC", async () => {
    const restore = snapshotEnv(["CCC_API_URL", "TAILOR_API_KEY"]);
    process.env.CCC_API_URL = "http://ccc.test";
    process.env.TAILOR_API_KEY = "secret-key-value";
    let called = false;
    try {
      const response = await handleTailorPost(
        new Request("http://127.0.0.1/api/tailor", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jobDescription: "x".repeat(BODY_MAX_BYTES) }),
        }),
        {
          ...signedIn,
          tailor: async () => {
            called = true;
            return { ok: true, cv: "UEsDbA==", replyText: null };
          },
        }
      );
      assert.equal(called, false);
      assert.equal(response.status, 413);
      const body = (await response.json()) as { error?: string };
      assert.equal(body.error, BODY_TOO_LARGE);
    } finally {
      restore();
    }
  });

  it("returns 400 when the body stream errors without consuming rate limit or calling CCC", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        return Promise.reject(new Error("stream read failed"));
      },
    });
    let consumed = 0;
    let called = false;
    const response = await handleTailorPost(streamingJsonRequest(stream), {
      ...signedIn,
      consume: () => {
        consumed += 1;
        return { ok: true as const };
      },
      tailor: async () => {
        called = true;
        return { ok: true, cv: "UEsDbA==", replyText: null };
      },
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error?: string };
    assert.equal(body.error, INVALID_JSON);
    assert.equal(consumed, 0);
    assert.equal(called, false);
  });

  it("returns 400 for malformed JSON", async () => {
    const response = await handleTailorPost(
      new Request("http://127.0.0.1/api/tailor", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
      signedIn
    );
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error?: string };
    assert.equal(body.error, INVALID_JSON);
  });

  it("returns 400 for non-object JSON without consuming the rate limit or calling CCC", async () => {
    for (const raw of ["null", "[]", "123", '"Senior engineer"']) {
      let consumed = 0;
      let called = false;
      const response = await handleTailorPost(
        new Request("http://127.0.0.1/api/tailor", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: raw,
        }),
        {
          ...signedIn,
          consume: () => {
            consumed += 1;
            return { ok: true as const };
          },
          tailor: async () => {
            called = true;
            return { ok: true, cv: "UEsDbA==", replyText: null };
          },
        }
      );
      assert.equal(response.status, 400, raw);
      const body = (await response.json()) as { error?: string };
      assert.equal(body.error, "Job description is required.");
      assert.notEqual(body.error, INVALID_JSON);
      assert.equal(consumed, 0, raw);
      assert.equal(called, false, raw);
    }
  });

  it("ignores non-string jobDescription values", async () => {
    let called = false;
    const response = await handleTailorPost(
      new Request("http://127.0.0.1/api/tailor", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jobDescription: 12345 }),
      }),
      {
        ...signedIn,
        tailor: async () => {
          called = true;
          return { ok: false, status: 400, error: "Job description is required." };
        },
      }
    );
    assert.equal(called, false);
    assert.equal(response.status, 400);
  });

  it("returns 400 for a missing job description without calling CCC", async () => {
    const restore = snapshotEnv(["CCC_API_URL", "TAILOR_API_KEY"]);
    process.env.CCC_API_URL = "http://ccc.test";
    process.env.TAILOR_API_KEY = "secret-key-value";
    const originalFetch = globalThis.fetch;
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return Response.json({ cv: "UEsDbA==" });
    }) as typeof fetch;
    try {
      const response = await handleTailorPost(
        new Request("http://127.0.0.1/api/tailor", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jobDescription: "   " }),
        }),
        signedIn
      );
      assert.equal(called, false);
      assert.equal(response.status, 400);
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });

  it("maps a successful CCC response to cv and replyText", async () => {
    const restore = snapshotEnv(["CCC_API_URL", "TAILOR_API_KEY"]);
    process.env.CCC_API_URL = "http://ccc.test";
    process.env.TAILOR_API_KEY = "secret-key-value";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({
        cv: "UEsDbA==",
        replyText: "Thanks for reaching out.",
        curatedJson: { hidden: true },
      })) as typeof fetch;
    try {
      const response = await handleTailorPost(
        new Request("http://127.0.0.1/api/tailor", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jobDescription: "Senior engineer JD" }),
        }),
        signedIn
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(body.cv, "UEsDbA==");
      assert.equal(body.replyText, "Thanks for reaching out.");
      assert.equal("curatedJson" in body, false);
      assert.equal(JSON.stringify(body).includes("secret-key-value"), false);
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });

  it("returns 401 before a stalled body can block the handler", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => undefined);
      },
    });
    let called = false;
    const response = await Promise.race([
      handleTailorPost(streamingJsonRequest(stream), {
        getSessionUserId: async () => null,
        tailor: async () => {
          called = true;
          return { ok: true, cv: "UEsDbA==", replyText: null };
        },
      }),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("401 waited on the body")), 200);
      }),
    ]);
    assert.equal(response.status, 401);
    assert.equal(called, false);
    const body = (await response.json()) as { error?: string };
    assert.equal(body.error, "Sign in required.");
  });

  it("returns 401 without a session and does not call CCC", async () => {
    let called = false;
    const response = await handleTailorPost(
      new Request("http://127.0.0.1/api/tailor", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jobDescription: "Senior engineer JD" }),
      }),
      {
        getSessionUserId: async () => null,
        tailor: async () => {
          called = true;
          return { ok: true, cv: "UEsDbA==", replyText: null };
        },
      }
    );
    assert.equal(called, false);
    assert.equal(response.status, 401);
    const body = (await response.json()) as { error?: string };
    assert.equal(typeof body.error, "string");
    assert.equal(/secret|key|bearer/i.test(body.error ?? ""), false);
  });

  it("forwards TRUSTED_CCC_CLIENT_IP and ignores inbound and platform IP headers", async () => {
    const restore = snapshotEnv(["CCC_API_URL", "TAILOR_API_KEY", "VERCEL", "CCC_TRUSTED_PROXY"]);
    process.env.VERCEL = "1";
    process.env.CCC_TRUSTED_PROXY = "vercel";
    process.env.CCC_API_URL = "http://ccc.test";
    process.env.TAILOR_API_KEY = "secret-key-value";
    const originalFetch = globalThis.fetch;
    let forwarded: string | null = null;
    globalThis.fetch = (async (_input, init) => {
      forwarded = new Headers(init?.headers).get("x-forwarded-for");
      return Response.json({ cv: "UEsDbA==", replyText: null });
    }) as typeof fetch;
    try {
      const response = await handleTailorPost(
        new Request("http://127.0.0.1/api/tailor", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "203.0.113.10, 10.0.0.1",
            "x-real-ip": "198.51.100.20",
            "x-vercel-forwarded-for": "192.0.2.40",
          },
          body: JSON.stringify({ jobDescription: "Senior engineer JD" }),
        }),
        signedIn
      );
      assert.equal(response.status, 200);
      assert.equal(forwarded, TRUSTED_CCC_CLIENT_IP);
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });

  it("does not pass a request IP to an injected tailor", async () => {
    let received: unknown = "unset";
    const response = await handleTailorPost(
      new Request("http://127.0.0.1/api/tailor", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.10",
          "x-real-ip": "198.51.100.20",
          "x-vercel-forwarded-for": "192.0.2.40",
        },
        body: JSON.stringify({ jobDescription: "Senior engineer JD" }),
      }),
      {
        ...signedIn,
        tailor: async (_jobDescription, deps) => {
          received = deps;
          return { ok: true, cv: "UEsDbA==", replyText: null };
        },
      }
    );
    assert.equal(response.status, 200);
    assert.deepEqual(received, { sessionId: "user-a" });
  });

  it("sends loopback when the proxy topology is not trusted", async () => {
    const restore = snapshotEnv(["CCC_API_URL", "TAILOR_API_KEY", "VERCEL", "CCC_TRUSTED_PROXY"]);
    delete process.env.VERCEL;
    delete process.env.CCC_TRUSTED_PROXY;
    process.env.CCC_API_URL = "http://ccc.test";
    process.env.TAILOR_API_KEY = "secret-key-value";
    const originalFetch = globalThis.fetch;
    let forwarded: string | null = null;
    globalThis.fetch = (async (_input, init) => {
      forwarded = new Headers(init?.headers).get("x-forwarded-for");
      return Response.json({ cv: "UEsDbA==", replyText: null });
    }) as typeof fetch;
    try {
      const response = await handleTailorPost(
        new Request("http://127.0.0.1/api/tailor", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "203.0.113.10",
            "x-vercel-forwarded-for": "192.0.2.40",
          },
          body: JSON.stringify({ jobDescription: "Senior engineer JD" }),
        }),
        signedIn
      );
      assert.equal(response.status, 200);
      assert.equal(forwarded, TRUSTED_CCC_CLIENT_IP);
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });

  it("propagates CCC 422 and 500 with a sanitized body", async () => {
    const restore = snapshotEnv(["CCC_API_URL", "TAILOR_API_KEY"]);
    process.env.CCC_API_URL = "http://ccc.test";
    process.env.TAILOR_API_KEY = "secret-key-value";
    const originalFetch = globalThis.fetch;
    const cases = [
      { status: 422, error: "Curator output was not valid JSON", expected: "Curator output was not valid JSON" },
      { status: 422, error: "Validation failed: see http://10.0.0.8/internal", expected: GENERIC_ERROR },
      { status: 500, error: "Invalid Bearer TAILOR_API_KEY", expected: GENERIC_ERROR },
    ];
    try {
      for (const upstream of cases) {
        globalThis.fetch = (async () =>
          Response.json({ error: upstream.error }, { status: upstream.status })) as typeof fetch;
        const response = await handleTailorPost(
          new Request("http://127.0.0.1/api/tailor", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jobDescription: "Senior engineer JD" }),
          }),
          signedIn
        );
        assert.equal(response.status, upstream.status);
        const body = (await response.json()) as { error?: string };
        assert.equal(body.error, upstream.expected);
        assert.equal(/bearer|api[_-]?key|tailor_api/i.test(body.error ?? ""), false);
      }
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });

  it("maps fetch failure, timeout, and a cv-less success through the route", async () => {
    const restore = snapshotEnv(["CCC_API_URL", "TAILOR_API_KEY"]);
    process.env.CCC_API_URL = "http://ccc.test";
    process.env.TAILOR_API_KEY = "secret-key-value";
    const originalFetch = globalThis.fetch;
    const cases: Array<{ status: number; fetchImpl: typeof fetch }> = [
      {
        status: 503,
        fetchImpl: (async () => {
          throw new Error("connect ECONNREFUSED");
        }) as typeof fetch,
      },
      {
        status: 504,
        fetchImpl: (async () => {
          const error = new Error("The operation was aborted due to timeout");
          error.name = "TimeoutError";
          throw error;
        }) as typeof fetch,
      },
      {
        status: 502,
        fetchImpl: (async () => Response.json({ replyText: "Thanks." })) as typeof fetch,
      },
    ];
    try {
      for (const upstream of cases) {
        globalThis.fetch = upstream.fetchImpl;
        const response = await handleTailorPost(
          new Request("http://127.0.0.1/api/tailor", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jobDescription: "Senior engineer JD" }),
          }),
          signedIn
        );
        assert.equal(response.status, upstream.status);
        const body = (await response.json()) as { error?: string; cv?: string };
        assert.equal(body.error, GENERIC_ERROR);
        assert.equal(body.cv, undefined);
      }
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });

  it("maps CCC 401 and 403 to 502", async () => {
    const restore = snapshotEnv(["CCC_API_URL", "TAILOR_API_KEY"]);
    process.env.CCC_API_URL = "http://ccc.test";
    process.env.TAILOR_API_KEY = "secret-key-value";
    const originalFetch = globalThis.fetch;
    try {
      for (const upstream of [401, 403]) {
        globalThis.fetch = (async () =>
          Response.json({ error: "Unauthorized" }, { status: upstream })) as typeof fetch;
        const response = await handleTailorPost(
          new Request("http://127.0.0.1/api/tailor", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jobDescription: "Senior engineer JD" }),
          }),
          signedIn
        );
        assert.equal(response.status, 502);
        const body = (await response.json()) as { error?: string };
        assert.equal(body.error, "Unauthorized");
      }
    } finally {
      globalThis.fetch = originalFetch;
      restore();
    }
  });
});
