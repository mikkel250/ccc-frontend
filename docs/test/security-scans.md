# Security scans

Five scanners run on every pull request, on every push to `main`, every Monday, and locally with one command. `scripts/security/scan.sh` is the only entry point: CI calls it with the same flags you run locally. No Docker is needed.

## What runs

| Scanner | Covers | Fails when |
| --- | --- | --- |
| shellcheck | Tracked `*.sh` files and extensionless files with a `sh` or `bash` shebang (`-S warning -x --norc`) | Any warning or error; fewer than 4 shell files |
| gitleaks | Secrets in the full git history of every ref, including what each merge changed (`--log-opts="--all --text --diff-merges=first-parent"`, `--redact`, `--ignore-gitleaks-allow`) | Any finding; a shallow clone; no commits scanned; a `.gitleaksignore` in the repo root |
| Trivy | `trivy fs` with `--scanners vuln,misconfig,secret --severity HIGH,CRITICAL --include-dev-deps`: known vulnerabilities in `package-lock.json`, development dependencies included, misconfigured Dockerfiles and similar files, secrets in files | Any finding; no targets; `package-lock.json` not among the targets |
| Semgrep | Registry rules chosen for the languages present (`--config auto`), over every file including `tests/`, with no file size limit (`--max-target-bytes 0`) and `nosemgrep` comments ignored (`--disable-nosem`) | Any finding; any scan error such as a file it could not parse; fewer than 125 files; nothing scanned under `tests/`; an exported file that was not scanned |
| zizmor | GitHub Actions workflows under `.github`. `--strict-collection`, so an input it cannot parse is not skipped. With `GH_TOKEN` set it also runs its online audits; without it, `--offline` | Any finding; a file it cannot parse; fewer than 2 workflow files |

The numbers are coverage floors. A scanner that scanned nothing would otherwise pass, so each scan must cover at least what the repo is known to contain. The floors are `FLOORS` in `scripts/security/scan-report.mjs`. Raise one when the repo grows; lowering one needs the same care as an exception (below). A scanner report with an expected field missing or of the wrong type fails the scan too.

`.semgrepignore` replaces Semgrep's default ignore list, which skips test directories. It is empty on purpose. Every exported file must be in Semgrep's scanned list; the one file allowed to be missing is `app/favicon.ico`, a binary image (verified 2027-01-01, `SEMGREP_UNSCANNED` in `scan-report.mjs`). A new binary file fails the scan by name until it is added there and here.

No scanner loads a config file it finds by itself: shellcheck runs with `--norc`, Trivy with `--config '' --secret-config ''` (no `trivy.yaml` or `trivy-secret.yaml`) and zizmor with `--no-config` (no `.github/zizmor.yml`).

## Run locally

```bash
brew install gitleaks trivy semgrep zizmor shellcheck

npm run security              # all five
npm run security -- semgrep   # one: shellcheck | gitleaks | trivy | semgrep | zizmor
npm run security:selftest     # prove the scans fail when they should (about a minute)
```

- A scanner that is not installed fails its scan and prints the `brew install` command. It never passes or skips.
- Each scan prints its tool version first. If it differs from the pinned version, you get a warning locally; in CI (`CI=true`) the scan fails.
- Semgrep and Trivy need the network: Semgrep fetches its rules and Trivy its vulnerability database.
- To include zizmor's online audits: `GH_TOKEN=$(gh auth token) npm run security -- zizmor`.
- The self-test works on a clone of `HEAD`, so commit first.

## What reaches a log

CI logs for this repo are public, so the scans print as little as possible.

- A finding is printed as rule id, severity, file and line. Matched text, code lines, scanner messages and raw scanner JSON are never printed. `scripts/security/scan-report.mjs` does the printing, and `tests/scan-report.test.ts` checks it.
- gitleaks always runs with `--redact`.
- shellcheck, Trivy, Semgrep and zizmor never read the working tree. They read a temporary copy of the tracked files plus untracked files that are not ignored (`git ls-files --cached --others --exclude-standard`). `.env`, `secrets/`, `tmp/` and `node_modules/` are ignored, so they are not copied. If a `.env` file or a `secrets/` path is in the list anyway, the scan refuses to run. It also refuses if any part of a listed path is a symlink, so nothing outside the tree can be copied in under a repo path.
- When a scanner itself breaks (network error, crash, bad config), its error output is not printed, because it can quote a matched value. The log has the tool name, its exit code and the command to run locally to see the error. For a workflow zizmor cannot load, it also names the file.
- Semgrep's `--config auto` requires metrics to be on. Semgrep's metrics documentation lists source code under "Data NOT collected ever", and file names, commit data and finding details as never sent with metrics. What is sent: tool version, timings, file and rule counts, hashes of the project name and of rules, and the name of the registry ruleset. See <https://semgrep.dev/docs/metrics>.

To see the detail behind a finding, run that scanner yourself on the file. Don't paste a match into a commit, PR, issue or doc.

## How CI runs it

`.github/workflows/security.yml` has one job per scanner plus the self-test. Keep these six status check names stable:

- `scan (shellcheck)`
- `scan (gitleaks)`
- `scan (trivy)`
- `scan (semgrep)`
- `scan (zizmor)`
- `scan (selftest)`

Each scanner job installs only its own scanner with `scripts/security/install-tools.sh` (the self-test job installs all five), then runs `npm run security -- <scanner>` (or `npm run security:selftest`). The workflow token is read-only, checkout does not keep credentials, and only the gitleaks and self-test jobs fetch full history. The zizmor job passes the workflow token as `GH_TOKEN` for the online audits.

The Monday run exists because Trivy's database and Semgrep's registry rules change without a commit here. A new advisory or rule can turn `main` red on a Monday; that is the scan working.

## Pinned tools

Everything CI runs is pinned to an exact version.

| What | Where | Pinned by | Updated by |
| --- | --- | --- | --- |
| gitleaks, Trivy, shellcheck | `scripts/security/tools.lock` | Version and sha256 of the linux-x64 release asset. The install fails before unpacking if the download's checksum differs. | `scripts/security/update-tools.sh` (Dependabot cannot read this file) |
| Semgrep, zizmor | `scripts/security/requirements/*.txt`, compiled from the `*.in` files | Version and hash of every package, installed with `pip --require-hashes --only-binary :all:` on the Python in `requirements/.python-version` | Dependabot (`pip`), or `update-tools.sh` |
| Workflow actions | `.github/workflows/*.yml` | Full commit SHA with a `# vX.Y.Z` comment | Dependabot (`github-actions`) |
| npm packages | `package-lock.json` | Lockfile | Dependabot (`npm`) |

Dependabot (`.github/dependabot.yml`) opens grouped version updates weekly for npm and monthly for Actions and pip, with a 7-day cooldown. The existing npm major-version and Better Auth exclusions remain in place. `.npmrc` sets `min-release-age=7` for the same reason: with npm 11.10 or later, `npm install` won't resolve a version published in the last week.

### Updating a pin

```bash
scripts/security/update-tools.sh trivy            # newest release at least 7 days old
scripts/security/update-tools.sh gitleaks 8.30.1  # a specific version
scripts/security/update-tools.sh all
```

It needs `gh`, `curl` and `node`, plus `uv` for Semgrep and zizmor. For a release binary it downloads the linux-x64 asset, requires its sha256 to match the project's published checksum file and, when GitHub recorded one, the asset digest, and rewrites the line in `tools.lock` with the checksum's source URL. shellcheck publishes no checksum file, so its checksum is the GitHub asset digest. For Semgrep and zizmor it rewrites the `.in` file and recompiles the `.txt` file with hashes; if the compile fails, both files stay as they were.

After any pin change: read the diff, `brew upgrade` the tool so your local version matches, then run `npm run security` and `npm run security:selftest`. Trivy's releases and actions were tampered with earlier in 2026, so never copy a Trivy checksum from anywhere but its release's own checksum file.

## The self-test

`scripts/security/selftest.sh` proves the scans fail closed. In a throwaway clone it:

1. Runs every scanner on the clean clone. If one already fails there, each plant must still add a finding the clean run did not have.
2. Forces every floor and failure: a tree with too few shell scripts, Trivy targets, files and workflows; an archive writer that is still writing after the reader has finished, which the export must survive; a clean lockfile that is not the repo's own; source files with no `tests/`; a file Semgrep cannot parse; a workflow zizmor cannot parse; a repository with no commits; a shallow clone; a tracked `.env` and `secrets/` file; a symlinked directory and a symlinked file; each tool missing from `PATH`; a tool at an unpinned version with `CI=true`; a scanner report with missing or mistyped fields; a directory added to `.semgrepignore`; a root `.gitleaksignore`; a broken gitleaks config; an invalid workflow whose contents must not reach the log; each scanner exiting nonzero after a clean report; and `update-tools.sh` with a compiler that fails, which must change neither pin file.
3. Plants one problem per scanner (four for Trivy: a vulnerable lockfile entry, a vulnerable development dependency, a Dockerfile that runs as root, a secret) and requires each scanner to fail and name its plant. One Semgrep plant is under `tests/`, another in a file over Semgrep's default size limit. One gitleaks plant exists only in a merge resolution, and two are in `.env.example` (a token in a comment and a key assignment). Others sit behind a `gitleaks:allow` comment, in a file marked `-diff`, and on a branch that is never merged. Each scanner's auto-loaded config file and a `nosemgrep` comment are planted too and must hide nothing. New random keys in both fixture paths at the historical line and the following line must all be reported with the new commit. A merge that brings a verified fixture line in again passes, while a new key beside it and a plain commit adding the same line are reported. It also checks that no planted secret and no ignored private file appears in the output.

Planted secrets are random and assembled at run time, so the script itself contains nothing a scanner or GitHub push protection would match.

If you change `scan.sh` or `scan-report.mjs`, break the thing you changed on purpose and confirm the self-test goes red.

## Exceptions

Fix what a scanner finds. An ignore or allowlist entry is only for a false positive you have verified, as narrow as the tool allows, with the reason and date written beside it and a record here. Never remove a scanner, lower a floor or raise a severity threshold to pass.

A real secret in git history is not printed, allowlisted or rewritten away. Report the rule id, file, commit and kind of credential to the owner, who rotates it.

`scan.sh` generates a temporary Gitleaks ignore file. Each entry requires a full commit ID, exact path, rule and line number **and** the SHA-256 of the entire historical line, including its newline. The full IDs and digests are in `gitleaks_fixtures`. Missing commits (e.g. a branch absent from the clone) or mismatched content produce no entry. New commits at the same locations still count.

One rule covers merges. Merging a branch that lacks a fixture line, or that has it and `main` lacks it, adds the line again under the merge commit's ID, sometimes at another line number. So for every merge commit, a line of the same file whose SHA-256 is the verified digest is exempt under the same rule. Only that exact text is exempt, and only in merge commits. A squash or rebase adds the line in a plain commit, which is reported: merge with a merge commit, or verify the line and add that commit to `gitleaks_fixtures`.

| Verified | Rule and location | Commits (abbreviated) | Why this is synthetic |
| --- | --- | --- | --- |
| 2027-01-01 | `generic-api-key` at `tests/health.test.ts:40` | `cd951af`, and merges | Test-only mock environment; a named test sentinel shares a suffix with another mock. The handler response is checked for non-disclosure and the environment restored. |
| 2027-01-01 | `generic-api-key` at `tests/error-boundary.test.ts:96` | `2b71ca5`, and merges | A synthetic exception message is passed to the boundary and asserted absent from rendered text. |

`.gitleaks.toml` extends the default rules without a rule or path allowlist, `.trivyignore.yaml` has no entries, `.semgrepignore` excludes nothing, and no workflow carries a zizmor ignore.

## npm overrides

`overrides` in `package.json` forces transitive versions that fix advisories their parent's exact pin would keep. Added 2027-01-01. Check this table on every `next` or `prisma` bump, and remove an override once the parent depends on a fixed version itself, then run `npm install` and `npm run security -- trivy`.

| Parent | Package | Forced | Replaces | Reason | Remove when |
| --- | --- | --- | --- | --- | --- |
| `@prisma/config` | `deepmerge-ts` | 8.0.3 | 7.1.5, pinned by `@prisma/config` 6.19.3 | CVE-2026-40345 (HIGH) | `@prisma/config` depends on 8.0.0 or later |
| `@prisma/config` | `effect` | 3.22.6 | 3.21.0, pinned by `@prisma/config` 6.19.3 | CVE-2026-121707 (HIGH) | `@prisma/config` depends on 3.22.1 or later |
| `next` | `postcss` | 8.5.28 | 8.4.31, pinned by `next` 15.5.29 | CVE-2026-45623 and CVE-2026-73646 (HIGH), CVE-2026-41305 and CVE-2026-69153 (MEDIUM) | `next` depends on 8.5.23 or later |
