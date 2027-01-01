import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type PackageJson = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

type Lockfile = {
  packages?: Record<string, { version?: unknown }>;
};

type Floor = {
  name: string;
  meets: (version: string) => boolean;
  message: string;
};

function readPackageJson(): PackageJson {
  return JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as PackageJson;
}

function readLockfile(): Lockfile {
  return JSON.parse(readFileSync(join(process.cwd(), "package-lock.json"), "utf8")) as Lockfile;
}

function requireVersion(value: unknown, label: string): string {
  assert.equal(typeof value, "string", `${label} version must be a string`);
  return value as string;
}

function lockVersion(lock: Lockfile, name: string): string {
  return requireVersion(lock.packages?.[`node_modules/${name}`]?.version, `${name} lockfile`);
}

function installedVersion(name: string): string {
  const installed = JSON.parse(
    readFileSync(join(process.cwd(), "node_modules", name, "package.json"), "utf8")
  ) as { version?: unknown };
  return requireVersion(installed.version, `${name} installed`);
}

const resolvedFloors: Floor[] = [
  {
    name: "next",
    meets: (version) => sameMinorAtLeast(version, 15, 5, 29),
    message: "15.5.29 or a later 15.5.x",
  },
  {
    name: "eslint-config-next",
    meets: (version) => sameMinorAtLeast(version, 15, 5, 29),
    message: "15.5.29 or a later 15.5.x",
  },
  {
    name: "better-auth",
    meets: (version) => sameMinorAtLeast(version, 1, 7, 22),
    message: "1.7.22 or a later 1.7.x",
  },
  {
    name: "@better-auth/memory-adapter",
    meets: (version) => sameMinorAtLeast(version, 1, 7, 22),
    message: "1.7.22 or a later 1.7.x",
  },
  {
    name: "zod",
    meets: (version) => gte(version, [4, 6, 6]),
    message: ">= 4.6.6",
  },
];

function ignoreBlock(config: string, dependencyName: string): string {
  const needle = `dependency-name: "${dependencyName}"`;
  const start = config.indexOf(needle);
  assert.notEqual(start, -1, `Dependabot ignore missing for ${dependencyName}`);
  const rest = config.slice(start + needle.length);
  const next = rest.search(/\n\s*- dependency-name:/);
  return next === -1 ? rest : rest.slice(0, next);
}

function parseVersion(raw: string): [number, number, number] {
  const match = raw.trim().replace(/^[~^]/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  assert.ok(match, `unparseable version: ${raw}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function gte(raw: string, floor: [number, number, number]): boolean {
  const version = parseVersion(raw);
  for (let i = 0; i < 3; i += 1) {
    if (version[i] > floor[i]) {
      return true;
    }
    if (version[i] < floor[i]) {
      return false;
    }
  }
  return true;
}

function sameMinorAtLeast(
  raw: string,
  major: number,
  minor: number,
  patchFloor: number
): boolean {
  const [parsedMajor, parsedMinor] = parseVersion(raw);
  return parsedMajor === major && parsedMinor === minor && gte(raw, [major, minor, patchFloor]);
}

describe("patched advisory floors", () => {
  const pkg = readPackageJson();

  it("pins next and eslint-config-next to a patched 15.5 release", () => {
    const next = pkg.dependencies?.next ?? "";
    const eslintConfigNext = pkg.devDependencies?.["eslint-config-next"] ?? "";
    assert.match(next, /^\d+\.\d+\.\d+$/, `next ${next} must be an exact 15.5.x pin`);
    assert.match(
      eslintConfigNext,
      /^\d+\.\d+\.\d+$/,
      `eslint-config-next ${eslintConfigNext} must be an exact 15.5.x pin`
    );
    assert.equal(
      sameMinorAtLeast(next, 15, 5, 29),
      true,
      `next ${next} must be 15.5.29 or a later 15.5.x`
    );
    assert.equal(
      sameMinorAtLeast(eslintConfigNext, 15, 5, 29),
      true,
      `eslint-config-next ${eslintConfigNext} must be 15.5.29 or a later 15.5.x`
    );
  });

  it("pins better-auth and the memory adapter to the same exact release", () => {
    const betterAuth = requireVersion(pkg.dependencies?.["better-auth"], "better-auth package.json");
    const memoryAdapter = requireVersion(
      pkg.devDependencies?.["@better-auth/memory-adapter"],
      "@better-auth/memory-adapter package.json"
    );
    assert.equal(
      betterAuth,
      memoryAdapter,
      `better-auth (${betterAuth}) and @better-auth/memory-adapter (${memoryAdapter}) must match`
    );
    const lock = readLockfile();
    assert.equal(lockVersion(lock, "better-auth"), lockVersion(lock, "@better-auth/memory-adapter"));
    assert.equal(installedVersion("better-auth"), installedVersion("@better-auth/memory-adapter"));
  });

  it("pins better-auth packages to a patched 1.7 release", () => {
    const betterAuth = pkg.dependencies?.["better-auth"] ?? "";
    const memoryAdapter = pkg.devDependencies?.["@better-auth/memory-adapter"] ?? "";
    assert.match(
      betterAuth,
      /^\d+\.\d+\.\d+$/,
      `better-auth ${betterAuth} must be an exact 1.7.x pin`
    );
    assert.match(
      memoryAdapter,
      /^\d+\.\d+\.\d+$/,
      `@better-auth/memory-adapter ${memoryAdapter} must be an exact 1.7.x pin`
    );
    assert.equal(
      sameMinorAtLeast(betterAuth, 1, 7, 22),
      true,
      `better-auth ${betterAuth} must be 1.7.22 or a later 1.7.x`
    );
    assert.equal(
      sameMinorAtLeast(memoryAdapter, 1, 7, 22),
      true,
      `@better-auth/memory-adapter ${memoryAdapter} must be 1.7.22 or a later 1.7.x`
    );
  });

  it("pins zod at or above the collection-DoS patch", () => {
    const zod = pkg.dependencies?.zod ?? "";
    assert.equal(gte(zod, [4, 6, 6]), true, `zod ${zod} must be >= 4.6.6`);
  });

  it("pins react and react-dom to the same exact version", () => {
    const react = requireVersion(pkg.dependencies?.react, "react package.json");
    const reactDom = requireVersion(pkg.dependencies?.["react-dom"], "react-dom package.json");
    assert.equal(react, reactDom, `react (${react}) and react-dom (${reactDom}) must match`);
    const lock = readLockfile();
    assert.equal(
      lockVersion(lock, "react"),
      lockVersion(lock, "react-dom"),
      "react and react-dom lockfile versions must match"
    );
    assert.equal(installedVersion("react"), installedVersion("react-dom"));
  });

  it("resolves the lockfile and the installed copies to those floors", () => {
    const lock = readLockfile();
    for (const floor of resolvedFloors) {
      const locked = lockVersion(lock, floor.name);
      const installed = installedVersion(floor.name);
      assert.equal(
        floor.meets(locked),
        true,
        `${floor.name} lockfile ${locked} must be ${floor.message}`
      );
      assert.equal(
        floor.meets(installed),
        true,
        `${floor.name} installed ${installed} must be ${floor.message}`
      );
      assert.equal(installed, locked, `${floor.name} installed ${installed} must match lockfile ${locked}`);
    }
  });
});

describe("Dependabot", () => {
  it("watches npm weekly at the repo root", () => {
    const config = readFileSync(join(process.cwd(), ".github/dependabot.yml"), "utf8");
    assert.match(config, /^version:\s*2\s*$/m);
    assert.match(config, /package-ecosystem:\s*npm/);
    assert.match(config, /directory:\s*"\/"/);
    assert.match(config, /interval:\s*weekly/);
    assert.match(config, /dependency-name:\s*"\*"/);
    assert.match(config, /update-types:\s*\["version-update:semver-major"\]/);
    const betterAuth = ignoreBlock(config, "better-auth");
    const memoryAdapter = ignoreBlock(config, "@better-auth/memory-adapter");
    assert.match(betterAuth, /versions:\s*\["\>=1\.8\.0-0"\]/);
    assert.match(memoryAdapter, /versions:\s*\["\>=1\.8\.0-0"\]/);
    assert.doesNotMatch(betterAuth, /@better-auth\/memory-adapter/);
  });
});

