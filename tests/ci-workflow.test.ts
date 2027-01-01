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

    const workflow = z
      .object({
        on: z.object({
          pull_request: z.null(),
          push: z.object({ branches: z.array(z.string()) }),
        }),
        permissions: z.record(z.string(), z.string()),
        jobs: z.record(z.string(), z.looseObject({})),
      })
      .parse(load(yaml));
    assert.ok(workflow.on.push.branches.includes("main"));
    assert.deepEqual(workflow.permissions, { contents: "read" });
    for (const [name, job] of Object.entries(workflow.jobs)) {
      assert.ok(!("permissions" in job), `jobs.${name} must not set its own permissions`);
    }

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
    const migrate = "npx prisma migrate deploy";
    const drift =
      'npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code';
    const required = [
      "npm ci",
      "npx prisma validate",
      migrate,
      drift,
      "npm run lint",
      "npm run typecheck",
      "npm test",
      "npm run test:db",
      "npm run build",
    ];
    for (const command of required) {
      assert.ok(commands.includes(command), `Missing jobs.check command: ${command}`);
    }
    const assertRunsBefore = (first: string, second: string): void => {
      assert.ok(
        commands.indexOf(first) < commands.indexOf(second),
        `jobs.check must run "${first}" before "${second}"`
      );
    };
    for (const command of required.filter((command) => command !== "npm ci")) {
      assertRunsBefore("npm ci", command);
    }
    assertRunsBefore(migrate, drift);
    assertRunsBefore(migrate, "npm run test:db");
  });
});

describe("package scripts", () => {
  it("exposes typecheck as tsc --noEmit", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
    assert.equal(pkg.scripts?.typecheck, "tsc --noEmit");
  });
});

describe("Security workflow", () => {
  it("runs all five pinned scanners and the self-test on PRs, main and a schedule", () => {
    const yaml = read(".github/workflows/security.yml");
    assert.match(yaml, /\bpull_request:/);
    assert.match(yaml, /push:\s+branches:\s+- main/);
    assert.match(yaml, /schedule:\s+(?:#[^\n]+\s+)?- cron:/);
    assert.match(yaml, /permissions:\s+contents: read/);
    assert.match(yaml, /persist-credentials: false/);
    assert.match(yaml, /fail-fast: false/);
    assert.match(yaml, /scanner: \[shellcheck, gitleaks, trivy, semgrep, zizmor, selftest\]/);
    assert.match(yaml, /fetch-depth: .*'gitleaks'.*'selftest'.*'0'/);
    for (const action of ["checkout", "setup-node", "setup-python"]) {
      assert.match(yaml, new RegExp(`uses: actions/${action}@[0-9a-f]{40}\\b`));
    }
    assert.match(yaml, /run: bash scripts\/security\/install-tools\.sh/);
    assert.match(yaml, /run: npm run --silent security -- "\$SCANNER"/);
    assert.match(yaml, /run: npm run --silent security:selftest/);
    assert.doesNotMatch(yaml, /\$\{\{\s*secrets\.|continue-on-error: true/);
  });

  it("gates the scan job only by the scanner and self-test matrix", () => {
    const steps = z.array(
      z.looseObject({ run: z.string().optional(), if: z.union([z.string(), z.boolean()]).optional() })
    );
    const scan = z.looseObject({ steps });
    const { jobs } = z
      .object({ jobs: z.object({ scan }) })
      .parse(load(read(".github/workflows/security.yml")));
    assert.ok(!("if" in jobs.scan), "jobs.scan must always run");
    const condition = (command: string) => {
      const step = jobs.scan.steps.find((candidate) => candidate.run?.startsWith(command));
      assert.ok(step, `Missing jobs.scan command: ${command}`);
      return step.if;
    };
    assert.equal(condition("bash scripts/security/install-tools.sh"), undefined);
    assert.equal(condition("npm run --silent security -- "), "matrix.scanner != 'selftest'");
    assert.equal(condition("npm run --silent security:selftest"), "matrix.scanner == 'selftest'");
  });
});
