import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";
import { z } from "zod";

const root = process.cwd();

function read(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

describe("CI workflow", () => {
  it("targets pull requests and main with read-only permissions and pinned actions", () => {
    const yaml = read(".github/workflows/ci.yml");

    assert.match(yaml, /\bpull_request:/);
    assert.match(yaml, /\bpush:/);
    assert.match(yaml, /^\s*-\s+main\s*$/m);
    assert.match(yaml, /permissions:\s*\n\s+contents:\s*read/);
    assert.match(yaml, /runs-on:\s*ubuntu-latest/);
    assert.match(yaml, /persist-credentials:\s*false/);

    assert.match(yaml, /uses:\s*actions\/checkout@[0-9a-f]{40}/);
    assert.match(yaml, /uses:\s*actions\/setup-node@[0-9a-f]{40}/);
    assert.match(yaml, /node-version-file:\s*\.nvmrc/);
    assert.match(yaml, /cache:\s*npm/);

    assert.match(yaml, /BETTER_AUTH_URL:\s*http:\/\/127\.0\.0\.1:3000/);
    assert.match(yaml, /BETTER_AUTH_SECRET:\s*ci-build-only-not-a-real-secret-0001/);

    assert.doesNotMatch(yaml, /\$\{\{\s*secrets\./);
    assert.doesNotMatch(yaml, /TAILOR_API_KEY/);
  });

  it("sets a loopback DATABASE_URL so prisma generate does not need secrets", () => {
    const yaml = read(".github/workflows/ci.yml");
    assert.match(yaml, /DATABASE_URL:\s*postgresql:\/\/\S+@127\.0\.0\.1:5432\//);
  });
});

describe("CI database checks", () => {
  it("runs a Postgres service, applies migrations, checks drift, and runs test:db", () => {
    const postgres = z.object({ image: z.string().regex(/^postgres:\S+$/) });
    const compose = z
      .object({ services: z.object({ postgres }) })
      .parse(load(read("docker-compose.yml")));
    const gate = z.object({
      if: z.literal(true).optional(),
      "continue-on-error": z.literal(false).optional(),
    });
    const check = gate.extend({
      services: z.object({ postgres: postgres.extend({ options: z.string() }) }),
      steps: z.array(z.looseObject({ run: z.string().optional() })),
    });
    const workflow = z
      .object({ jobs: z.object({ check }) })
      .parse(load(read(".github/workflows/ci.yml")));
    const job = workflow.jobs.check;
    assert.equal(job.services.postgres.image, compose.services.postgres.image);
    assert.match(
      job.services.postgres.options,
      /(?:^|\s)--health-cmd\s+"pg_isready -U ccc -d ccc_frontend"(?:\s|$)/
    );

    const commands = job.steps
      .filter((step) => gate.safeParse(step).success)
      .map((step) => step.run?.trim());
    let previous = -1;
    for (const command of [
      "npm ci",
      "npx prisma validate",
      "npx prisma migrate deploy",
      'npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code',
      "npm run lint",
      "npm run typecheck",
      "npm test",
      "npm run test:db",
      "npm run build",
    ]) {
      const index = commands.indexOf(command);
      assert.ok(index > previous, `Missing or out-of-order jobs.check command: ${command}`);
      previous = index;
    }
  });
});

describe("package scripts", () => {
  it("exposes typecheck as tsc --noEmit", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
    assert.equal(pkg.scripts?.typecheck, "tsc --noEmit");
  });
});
