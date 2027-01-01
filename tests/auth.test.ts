import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { memoryAdapter, type MemoryDB } from "@better-auth/memory-adapter";
import { APIError, betterAuth } from "better-auth";
import { auth } from "../lib/auth";

function authWithExistingOperator(t: TestContext, allowRegistration: string) {
  const previous = process.env.ALLOW_REGISTRATION;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.ALLOW_REGISTRATION;
    } else {
      process.env.ALLOW_REGISTRATION = previous;
    }
  });
  process.env.ALLOW_REGISTRATION = allowRegistration;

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
  const signUpSecondOperator = () =>
    inMemoryAuth.api.signUpEmail({
      body: { name: "Second", email: "second@example.com", password: "test-password" },
    });
  return { database, signUpSecondOperator };
}

describe("lib/auth", () => {
  it("wires the first-operator registration gate into the real auth config", () => {
    const ids = auth.options.plugins?.map((plugin) => plugin.id);
    assert.ok(ids?.includes("first-operator-registration"));
  });

  it("rejects a second operator through the configured gate when registration is closed", async (t) => {
    const { database, signUpSecondOperator } = authWithExistingOperator(t, "false");
    await assert.rejects(signUpSecondOperator(), (error: unknown) => {
      assert.ok(error instanceof APIError);
      assert.equal(error.statusCode, 403);
      assert.equal(error.message, "Registration is closed.");
      return true;
    });
    assert.equal(database.user.length, 1);
    assert.equal(database.account.length, 0);
  });

  it("creates a second operator through the configured gate when ALLOW_REGISTRATION is true", async (t) => {
    const { database, signUpSecondOperator } = authWithExistingOperator(t, "true");
    const result = await signUpSecondOperator();
    assert.equal(result.user.email, "second@example.com");
    assert.equal(database.user.length, 2);
    assert.equal(database.account.length, 1);
  });
});
