import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { config, middleware } from "../middleware";

function boardRequest(cookie?: string): NextRequest {
  const headers = new Headers();
  if (cookie) {
    headers.set("cookie", cookie);
  }
  return new NextRequest("http://localhost:3000/board", { headers });
}

describe("middleware", () => {
  it("redirects unauthenticated board requests to login", () => {
    const response = middleware(boardRequest());
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), "http://localhost:3000/login");
  });

  it("redirects unauthenticated root requests to login", () => {
    const response = middleware(new NextRequest("http://localhost:3000/"));
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), "http://localhost:3000/login");
  });

  it("middleware-routing smoke: continues a board request that includes a session cookie", () => {
    const response = middleware(
      boardRequest("better-auth.session_token=signed-session-value")
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("x-middleware-next"), "1");
  });

  it("matches /board and nested board paths", () => {
    assert.deepEqual(config.matcher, ["/", "/board", "/board/:path*"]);
  });

  it("gates board pages and leaves API routes, including /api/health, alone", () => {
    const gated = (path: string) => unstable_doesMiddlewareMatch({ config, url: `http://localhost${path}` });
    for (const path of ["/", "/board", "/board/a1"]) {
      assert.equal(gated(path), true, path);
    }
    for (const path of ["/api/health", "/api/tailor", "/api/auth/session", "/login"]) {
      assert.equal(gated(path), false, path);
    }
  });
});

