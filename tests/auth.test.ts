import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { memoryAdapter, type MemoryDB } from "@better-auth/memory-adapter";
import { APIError, betterAuth } from "better-auth";
import { auth } from "../lib/auth";

describe("lib/auth", () => {
  it("wires the first-operator registration gate into the real auth config", () => {
    const ids = auth.options.plugins?.map((plugin) => plugin.id);
    assert.ok(ids?.includes("first-operator-registration"));
  });

  it("rejects a second operator through the configured gate when registration is closed", async (t) => {
    const previous = process.env.ALLOW_REGISTRATION;
    t.after(() => {
      if (previous === undefined) {
        delete process.env.ALLOW_REGISTRATION;
      } else {
        process.env.ALLOW_REGISTRATION = previous;
      }
    });
    process.env.ALLOW_REGISTRATION = "false";

    const database: MemoryDB = {
      user: [{ id: "first", email: "first@example.com" }],
      session: [],
      account: [],
      verification: [],
      registrationClaim: [],
    };
    const inMemoryAuth = betterAuth({
      ...auth.options,
      secret: "test-secret-at-least-32-characters-long",
      database: memoryAdapter(database),
    });
    await assert.rejects(
      inMemoryAuth.api.signUpEmail({
        body: { name: "Second", email: "second@example.com", password: "test-password" },
      }),
      (error: unknown) => {
        assert.ok(error instanceof APIError);
        assert.equal(error.statusCode, 403);
        assert.equal(error.message, "Registration is closed.");
        return true;
      }
    );
    assert.equal(database.user.length, 1);
    assert.equal(database.account.length, 0);
  });
});
