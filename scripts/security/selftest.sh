#!/usr/bin/env bash
# Proves scripts/security/scan.sh fails closed. It works in a throwaway clone
# of HEAD, so uncommitted changes are not tested and nothing planted leaves
# the temp directory.
#
#   1. Clean run: every scanner must run. If one fails there, on findings the
#      repo already has, the plants are compared against that run.
#   2. Floors: a scan that covers too little, a file a scanner could not
#      read, a missing tool, a version other than the pinned one in CI, and a
#      private path in the export must each fail with their own message.
#   3. Plants: every scanner must fail and name its planted problem, which the
#      clean run did not report. A failure for another reason does not count.
#      Planted secrets and ignored private files must not appear in the output.
#
# See docs/test/security-scans.md.
set -euo pipefail

root=$(git rev-parse --show-toplevel)
[[ $(git -C "$root" rev-parse --is-shallow-repository) == false ]] || {
  echo "selftest: shallow clone; fetch full history first" >&2
  exit 1
}
if [[ -n $(git -C "$root" status --porcelain) ]]; then
  echo "selftest: note: uncommitted changes are not tested, only $(git -C "$root" rev-parse --short HEAD)"
fi
# zizmor's online audits are left out so the result does not depend on them.
unset GH_TOKEN

tmp=$(mktemp -d "${TMPDIR:-/tmp}/security-selftest.XXXXXXXX")
trap 'rm -rf -- "$tmp" || true' EXIT
repo=$tmp/repo
git clone -q --no-local "$root" "$repo"
cd "$repo"
[[ $(git rev-parse HEAD) == "$(git -C "$root" rev-parse HEAD)" ]] || { echo "selftest: the clone is not at HEAD" >&2; exit 1; }
git config user.name selftest
git config user.email selftest@invalid
git config commit.gpgsign false
git config gc.auto 0
git config maintenance.auto false
# CI checks out a detached HEAD; work on a branch so the merge below has one.
git switch -q -c zz-selftest

scanners=$(sed -n 's/^SCANNERS=(\(.*\))$/\1/p' scripts/security/scan.sh)
[[ -n $scanners ]] || { echo "selftest: cannot read SCANNERS from scan.sh" >&2; exit 1; }

log=$tmp/log
fail() {
  echo "selftest: $*" >&2
  [[ ! -s $log ]] || sed 's/^/  | /' "$log" >&2
  exit 1
}
scan() { bash scripts/security/scan.sh "$@"; }
restore() {
  git -C "$repo" reset -q --hard
  git -C "$repo" clean -qfdx
}
# section <scanner> <log>: that scanner's part of an `all` run.
section() { awk -v s="== $1" '$0 == s { f = 1; next } /^== / { f = 0 } f' "$2"; }

# --- 1. Clean run -----------------------------------------------------------

clean=$tmp/clean.log
planted=$tmp/planted.log
rc=0
scan all > "$clean" 2>&1 || rc=$?
log=$clean
summary_re() {
  case $1 in
    shellcheck) echo '^shellcheck: [0-9]+ files, [0-9]+ findings$' ;;
    gitleaks) echo '^gitleaks: [0-9]+ commits scanned, [0-9]+ findings$' ;;
    trivy) echo '^trivy: [0-9]+ targets, [0-9]+ HIGH/CRITICAL findings$' ;;
    semgrep) echo '^semgrep: [0-9]+ files \([0-9]+ under tests/\), [0-9]+ findings, [0-9]+ errors$' ;;
    zizmor) echo '^zizmor: [0-9]+ workflow files, [0-9]+ findings' ;;
    *) fail "no summary line known for scanner $1" ;;
  esac
}
for s in $scanners; do
  re=$(summary_re "$s")
  grep -Eq -- "$re" < <(section "$s" "$clean") || fail "$s did not run on the clean clone"
done
if ((rc == 0)); then
  echo "selftest: the clean clone passes"
else
  echo "selftest: the clean clone fails ($(grep -E '^failed: ' "$clean" || echo "status $rc")); each plant must add a finding that run did not have"
fi

# Unrelated findings may already exist, but the verified sentinel on this
# branch must be excluded before we plant new keys at the same locations.
! grep -Fq 'generic-api-key tests/error-boundary.test.ts:96 commit 2b71ca556c6fb47e2d5921a7e395fd157fb41097' "$clean" ||
  fail 'gitleaks reported the verified historical error-boundary fixture'

# --- 2. Floors --------------------------------------------------------------

# must_fail <what> <regex> <command...>: the command must exit nonzero and print the regex.
must_fail() {
  local what=$1 re=$2 rc=0
  shift 2
  log=$tmp/log
  "$@" > "$log" 2>&1 || rc=$?
  ((rc != 0)) || fail "$what: the scan passed"
  grep -Eq -- "$re" "$log" || fail "$what: the scan did not report: $re"
}

# A tree with almost nothing in it: the scan script, its helper and its config.
while IFS= read -r -d '' f; do
  case $f in
    scripts/security/scan.sh | scripts/security/scan-report.mjs | scripts/security/tools.lock) ;;
    scripts/security/requirements/* | .gitignore | .gitleaks.toml | .semgrepignore | .trivyignore.yaml) ;;
    *) rm -f -- "$f" ;;
  esac
done < <(git ls-files -z)
must_fail 'shellcheck file floor' '^shellcheck: expected at least [0-9]+ files$' scan shellcheck
must_fail 'trivy target floor' '^trivy: expected at least [0-9]+ targets$' scan trivy
must_fail 'semgrep file floor' '^semgrep: expected at least [0-9]+ files$' scan semgrep
must_fail 'zizmor workflow floor' '^zizmor: expected at least [0-9]+ workflow files$' scan zizmor
# The export must not depend on timing: this tar still has output to write after
# the end of an archive it sends to a pipe, as on a busy machine, where the
# reader may have exited by then.
slow=$tmp/slow
mkdir "$slow"
printf '#!/bin/sh\n"%s" "$@" || exit\n[ "$1 $2" != "-cf -" ] || { sleep 1; exec dd if=/dev/zero bs=512 count=1 2>/dev/null; }\n' \
  "$(command -v tar)" > "$slow/tar"
chmod +x "$slow/tar"
must_fail 'export with a slow archive writer' '^shellcheck: expected at least [0-9]+ files$' \
  env PATH="$slow:$PATH" bash scripts/security/scan.sh shellcheck

# The same tree with enough in it to clear the count floors, so that only the
# floor named below can fail the scan: a lockfile with nothing to report that
# is not the repo's own, and source files but no tests/.
mkdir zz-selftest
printf '%s\n' '{' '  "name": "zz-selftest",' '  "version": "1.0.0",' '  "lockfileVersion": 3,' '  "requires": true,' \
  '  "packages": {' '    "": { "name": "zz-selftest", "version": "1.0.0", "dependencies": { "minimist": "1.2.8" } },' \
  '    "node_modules/minimist": { "version": "1.2.8" }' '  }' '}' > zz-selftest/package-lock.json
must_fail 'trivy lockfile floor' '^trivy: package-lock\.json was not scanned$' scan trivy
grep -Eq '^trivy: [1-9][0-9]* targets, 0 HIGH/CRITICAL findings$' "$log" ||
  fail 'trivy lockfile floor: the scan failed for another reason as well'
for i in {1..140}; do echo 'export const zzSelftest = 1;' > "zz-selftest/file-$i.ts"; done
must_fail 'semgrep tests floor' '^semgrep: tests/ was not scanned$' scan semgrep
grep -Eq '^semgrep: [0-9]+ files \(0 under tests/\), 0 findings, 0 errors$' "$log" ||
  fail 'semgrep tests floor: the scan failed for another reason as well'
! grep -q 'expected at least' "$log" || fail 'semgrep tests floor: too few files were scanned as well'
# A file Semgrep cannot parse is an error, and an error alone fails the scan.
mkdir -p tests
printf '%s\n' 'export function zzSelftest( {' '  const = ;' '  return <<<<< ]]' > tests/zz-selftest-broken.ts
must_fail 'semgrep error' '^  error: [A-Za-z]+ tests/zz-selftest-broken\.ts(:[0-9]+)?$' scan semgrep
grep -Eq '^semgrep: [0-9]+ files \([1-9][0-9]* under tests/\), 0 findings, 1 errors$' "$log" ||
  fail 'semgrep error: the scan failed for another reason as well'
! grep -Eq 'expected at least|was not scanned' "$log" || fail 'semgrep error: a floor failed as well'
restore
# A workflow zizmor cannot parse fails the scan instead of being skipped, though
# the workflows beside it are fine.
printf '%s\n' 'on: [push' 'jobs: {' > .github/workflows/zz-selftest-unparseable.yml
must_fail 'zizmor unparseable workflow' '^zizmor: failed to load \.github/workflows/zz-selftest-unparseable\.yml$' scan zizmor
restore
# zizmor quotes an invalid field in its error output. CI logs are public, so
# none of that text may reach the log.
printf '%s\n' 'on: push' 'jobs:' '  x:' '    runs-on: ubuntu-latest' '    steps: zz-selftest-sentinel' \
  > .github/workflows/zz-selftest-invalid.yml
must_fail 'zizmor invalid workflow' '^zizmor: failed to load \.github/workflows/zz-selftest-invalid\.yml$' scan zizmor
! grep -Fq 'zz-selftest-sentinel' "$log" || fail 'zizmor invalid workflow: the log quotes the workflow'
grep -Eq '^zizmor: .*run locally: zizmor ' "$log" || fail 'zizmor invalid workflow: no local rerun hint'
restore
# A broken scanner config must say which tool broke, without quoting it.
printf '%s\n' '[extend' 'zz-selftest-sentinel' > .gitleaks.toml
must_fail 'gitleaks broken config' '^gitleaks: exited with status [0-9]+$' scan gitleaks
! grep -Fq 'zz-selftest-sentinel' "$log" || fail 'gitleaks broken config: the log quotes the config'
grep -Eq '^gitleaks: .*run locally: gitleaks ' "$log" || fail 'gitleaks broken config: no local rerun hint'
restore
# A root .gitleaksignore is loaded by gitleaks whatever --gitleaks-ignore-path
# says, so it is refused.
echo 'zz-selftest' > .gitleaksignore
must_fail 'root .gitleaksignore' '^gitleaks: refusing to scan with a \.gitleaksignore' scan gitleaks
restore
# A directory Semgrep skips must fail the scan although the file floor is met.
echo 'app/api/' >> .semgrepignore
must_fail 'semgrep skipped directory' '^semgrep: exported file was not scanned: app/api/' scan semgrep
! grep -q 'expected at least' "$log" || fail 'semgrep skipped directory: the file floor failed as well'
restore
: > "$tmp/no-paths"
must_fail 'empty export' '^export: no files to scan$' node scripts/security/scan-report.mjs export "$tmp/no-paths"

# Gitleaks on a repository with no commits, and on a shallow clone.
git init -q "$tmp/empty"
mkdir "$tmp/empty/scripts"
cp -R scripts/security "$tmp/empty/scripts/security"
cp .gitleaks.toml "$tmp/empty/"
scan_in() { (cd "$1" && bash scripts/security/scan.sh "$2"); }
must_fail 'gitleaks commit floor' '^gitleaks: scanned no commits$' scan_in "$tmp/empty" gitleaks
git clone -q --depth 1 "file://$repo" "$tmp/shallow"
must_fail 'gitleaks shallow clone' '^gitleaks: shallow clone' scan_in "$tmp/shallow" gitleaks

# A private path that got past .gitignore must stop every scanner that reads the tree.
mkdir -p secrets
echo x > secrets/zz-selftest.txt
echo x > .env
git add -f secrets/zz-selftest.txt .env
for s in shellcheck trivy semgrep zizmor; do
  must_fail "$s with secrets/ tracked" '^export: refusing to scan private path: secrets/zz-selftest\.txt$' scan "$s"
  grep -Eq '^export: refusing to scan private path: \.env$' "$log" || fail "$s scanned a tracked .env"
  ! grep -Eq "^$s: [0-9]+ " "$log" || fail "$s ran on a tree with private paths"
done
restore

# A symlink in any part of an exported path must stop them too. A tracked
# directory replaced by a link to one outside the clone leaves the paths under
# it in git's index.
mv docs "$tmp/outside"
ln -s "$tmp/outside" docs
for s in shellcheck trivy semgrep zizmor; do
  must_fail "$s with a symlinked directory" '^export: refusing to scan symlinked path: docs/test/security-scans\.md$' scan "$s"
  ! grep -Eq "^$s: [0-9]+ " "$log" || fail "$s ran on a tree with a symlinked directory"
done
restore
ln -s "$tmp/outside/README.md" zz-selftest-link
must_fail 'symlinked file' '^export: refusing to scan symlinked path: zz-selftest-link$' scan shellcheck
! grep -Eq '^shellcheck: [0-9]+ ' "$log" || fail "shellcheck ran on a tree with a symlinked file"
restore

# A report missing a field it must have, or with one of the wrong type, fails
# instead of counting as nothing found. First through scan.sh, with a semgrep
# stub whose report covers enough files and says nothing else.
bad=$tmp/bad
mkdir "$bad"
semgrep_version=$(sed -n 's/^semgrep==\([0-9.]*\).*/\1/p' scripts/security/requirements/semgrep.txt)
{
  printf '{"paths":{"scanned":["tests/a.ts"'
  for i in {1..140}; do printf ',"app/file-%s.ts"' "$i"; done
  printf ']}}\n'
} > "$bad/semgrep.json"
# shellcheck disable=SC2016 # the stub's own variable, not expanded here
printf '#!/bin/sh\nif [ "$1" = --version ]; then echo %s; else cat "%s"; fi\n' \
  "$semgrep_version" "$bad/semgrep.json" > "$bad/semgrep"
chmod +x "$bad/semgrep"
must_fail 'semgrep report without results or errors' '^semgrep: malformed report: results$' \
  env PATH="$bad:$PATH" bash scripts/security/scan.sh semgrep
grep -Fxq 'semgrep: malformed report: errors' "$log" || fail 'semgrep report: the missing errors field was not reported'
# Then the report helper on its own, for the other scanners.
helper() { node scripts/security/scan-report.mjs "$@"; }
echo '{}' > "$bad/empty.json"
echo '1 commits scanned' > "$bad/gitleaks.log"
echo '{"Results":[{"Target":"package-lock.json","Vulnerabilities":{}}]}' > "$bad/trivy.json"
must_fail 'malformed shellcheck report' '^shellcheck: malformed report: comments$' helper shellcheck "$bad/empty.json" 4
must_fail 'malformed gitleaks report' '^gitleaks: malformed report: findings$' helper gitleaks "$bad/empty.json" "$bad/gitleaks.log"
must_fail 'malformed trivy report' '^trivy: malformed report: Vulnerabilities$' helper trivy "$bad/trivy.json"
must_fail 'malformed zizmor report' '^zizmor: malformed report: findings$' helper zizmor "$bad/empty.json" 2

# A scanner that exits nonzero after writing a clean report fails the scan, and
# its error output is not printed. Each stub's report passes every check, so
# only the exit status can fail the scan.
crash=$tmp/crash
mkdir "$crash"
pinned() { awk -v tool="$1" '$1 == tool { print $2; exit }' scripts/security/tools.lock; }
zizmor_version=$(sed -n 's/^zizmor==\([0-9.]*\).*/\1/p' scripts/security/requirements/zizmor.txt)
# stub <tool> <version-output> <scan-commands>
stub() {
  printf '#!/bin/sh\ncase "$1" in version | --version) echo "%s"; exit 0 ;; esac\n%s\necho zz-selftest-sentinel >&2\nexit 2\n' \
    "$2" "$3" > "$crash/$1"
  chmod +x "$crash/$1"
}
git ls-files -z | node -e '
  const files = require("node:fs").readFileSync(0, "utf8").split("\0").filter(Boolean);
  console.log(JSON.stringify({ paths: { scanned: files }, results: [], errors: [] }));
' > "$crash/semgrep.json"
stub shellcheck "version: $(pinned shellcheck)" "echo '{\"comments\":[]}'"
stub gitleaks "$(pinned gitleaks)" 'echo "1 commits scanned"'
stub trivy "Version: $(pinned trivy)" \
  'while [ $# -gt 0 ]; do [ "$1" != --output ] || echo "{\"Results\":[{\"Target\":\"package-lock.json\"}]}" > "$2"; shift; done'
stub semgrep "$semgrep_version" "cat \"$crash/semgrep.json\""
stub zizmor "zizmor $zizmor_version" "echo '[]'"
for s in $scanners; do
  must_fail "$s nonzero exit" "^$s: exited with status 2\$" env PATH="$crash:$PATH" bash scripts/security/scan.sh "$s"
  ! grep -Fq 'zz-selftest-sentinel' "$log" || fail "$s nonzero exit: the scan printed the error output"
  ! grep -Eq 'expected at least|was not scanned|malformed|scanned no commits' "$log" ||
    fail "$s nonzero exit: the report failed as well"
  grep -Eq "^$s: .*run locally: $s " "$log" || fail "$s nonzero exit: no local rerun hint"
done

# A missing tool stops its scan with that one message, and in CI so does a
# version other than the pinned one. Neither may go on to scan.
bin=$tmp/bin
mkdir "$bin"
for c in git node mktemp rm sed awk head; do ln -s "$(command -v "$c")" "$bin/$c"; done
bash_path=$(command -v bash)
for s in $scanners; do
  must_fail "$s not installed" "^$s: not installed\\. Install it with: brew install $s\$" \
    env PATH="$bin" "$bash_path" scripts/security/scan.sh "$s"
  [[ $(wc -l < "$log") -eq 1 ]] || fail "$s not installed: the scan went on"
done
printf '#!/bin/sh\necho 0.0.0\n' > "$bin/gitleaks"
chmod +x "$bin/gitleaks"
must_fail 'unpinned version in CI' '^gitleaks: version 0\.0\.0 is not the pinned [0-9.]+$' \
  env PATH="$bin" CI=true "$bash_path" scripts/security/scan.sh gitleaks
! grep -Eq -- "$(summary_re gitleaks)" "$log" || fail 'unpinned version in CI: the scan went on'
echo "selftest: every floor failed when forced"

# update-tools.sh changes both pin files of a pip tool or neither. uvx, which
# runs pip-compile, is a stub: first one that fails, then one that succeeds.
stubs=$tmp/stubs
mkdir "$stubs"
printf '#!/bin/sh\necho "stub compiler failed" >&2\nexit 23\n' > "$stubs/uvx"
chmod +x "$stubs/uvx"
update() { env PATH="$stubs:$PATH" bash scripts/security/update-tools.sh semgrep 9.9.9; }
must_fail 'failed pip-compile' '^stub compiler failed$' update
[[ -z $(git status --porcelain) ]] || fail 'failed pip-compile: a pin file changed'
# shellcheck disable=SC2016 # the stub's own variables, not expanded here
printf '%s\n' '#!/bin/sh' 'for a; do case $a in --output-file=*) echo semgrep==9.9.9 > "${a#*=}" ;; esac; done' > "$stubs/uvx"
update > "$log" 2>&1 || fail 'update-tools.sh failed with a compiler that succeeds'
for f in scripts/security/requirements/semgrep.{in,txt}; do
  grep -Fxq 'semgrep==9.9.9' "$f" || fail "update-tools.sh did not update $f"
done
restore

# --- 3. Plants --------------------------------------------------------------

[[ -z $(git status --porcelain) ]] || fail "the clone is not clean before planting"

# rand <length> [characters]
rand() { LC_ALL=C tr -dc "${2:-A-Za-z0-9}" < /dev/urandom | head -c "$1" || true; }
# A GitHub token shape, put together here so that this file holds no match for
# any scanner or for push protection.
token() {
  local t=gh
  t+=p_
  printf '%s%s' "$t" "$(rand 36)"
}
t_commit=$(token) t_merge=$(token) t_example=$(token) t_trivy=$(token) t_ignored=$(token)
t_allow=$(token) t_nodiff=$(token) t_unmerged=$(token)
# The 22 distinct characters keep entropy above 3.5 bits/character even if
# all 10 random characters repeat. Avoid stopwords and runs of X or zero.
generic_key() { printf 'QXZJKVqxzjkv9753186420%s' "$(rand 10 'QZJKVqzjkv')"; }
t_key=$(generic_key)

mkdir zz-selftest
# Gitleaks: a token added only while resolving a merge conflict.
git switch -q -c zz-side
echo side > zz-selftest/merge.txt
git add zz-selftest/merge.txt
git commit -qm side
git switch -q zz-selftest
mkdir zz-selftest
echo main > zz-selftest/merge.txt
git add zz-selftest/merge.txt
git commit -qm main
git merge -q zz-side > /dev/null 2>&1 || true
printf 'GITHUB_TOKEN=%s\n' "$t_merge" > zz-selftest/merge.txt
git add zz-selftest/merge.txt
git commit -q --no-edit
# Gitleaks: a token in an ordinary commit and two credentials in .env.example.
# Append invented lines so no particular header comment is required there.
printf 'GITHUB_TOKEN=%s\n' "$t_commit" > zz-selftest/gitleaks.env
printf '\n# GITHUB_TOKEN=%s\n' "$t_example" >> .env.example
example_line=$(wc -l < .env.example | tr -d ' ')
printf 'TAILOR_API_KEY=%s\n' "$t_key" >> .env.example
key_line=$(wc -l < .env.example | tr -d ' ')

# New keys at and immediately after both historical fixture coordinates.
# Prepend in the throwaway clone; the health test only exists on some refs.
t_fixture=$(generic_key)
t_adjacent=$(generic_key)
plant_fixture_keys() {
  local path=$1 line=$2
  {
    awk -v line="$line" 'BEGIN { for (i = 1; i < line; ++i) print "" }'
    printf 'const api_key = "%s";\nconst adjacent_api_key = "%s";\n' "$t_fixture" "$t_adjacent"
    if [[ -f $path ]]; then cat "$path"; fi
  } > "$tmp/fixture"
  mv "$tmp/fixture" "$path"
}
plant_fixture_keys tests/health.test.ts 40
plant_fixture_keys tests/error-boundary.test.ts 96

# Gitleaks: tokens behind an inline allow comment and in a file that
# .gitattributes hides from git's diffs, and one on a branch that is never merged.
printf 'GITHUB_TOKEN=%s # gitleaks:allow\n' "$t_allow" > zz-selftest/allow.env
printf 'GITHUB_TOKEN=%s\n' "$t_nodiff" > zz-selftest/nodiff.env
echo 'zz-selftest/nodiff.env -diff' > .gitattributes

# ShellCheck: unquoted variable in rm -rf (SC2115), in a *.sh file and in an
# extensionless file with a bash shebang.
# shellcheck disable=SC2016 # planted code, not expanded here
printf '#!/usr/bin/env bash\nx=$1\nrm -rf $x/*\n' | tee scripts/zz-selftest.sh > scripts/zz-selftest-tool

# Trivy: a vulnerable lockfile entry (CVE-2021-44906, CRITICAL), a Dockerfile
# that runs as root (DS-0002, HIGH), a secret, and a vulnerable development
# dependency.
mkdir zz-selftest/vuln
printf '%s\n' '{' '  "name": "zz-selftest",' '  "version": "1.0.0",' '  "lockfileVersion": 3,' '  "requires": true,' \
  '  "packages": {' '    "": { "name": "zz-selftest", "version": "1.0.0", "dependencies": { "minimist": "1.2.5" } },' \
  '    "node_modules/minimist": { "version": "1.2.5" }' '  }' '}' > zz-selftest/vuln/package-lock.json
# The same for a development dependency (CVE-2024-21538, HIGH), which Trivy
# leaves out unless it is told to include them.
mkdir zz-selftest/vuln-dev
printf '%s\n' '{' '  "name": "zz-selftest-dev",' '  "version": "1.0.0",' '  "lockfileVersion": 3,' '  "requires": true,' \
  '  "packages": {' '    "": { "name": "zz-selftest-dev", "version": "1.0.0", "devDependencies": { "cross-spawn": "7.0.3" } },' \
  '    "node_modules/cross-spawn": { "version": "7.0.3", "dev": true }' '  }' '}' > zz-selftest/vuln-dev/package-lock.json
printf 'FROM alpine:3.20\nUSER root\n' > zz-selftest/Dockerfile
printf 'GITHUB_TOKEN=%s\n' "$t_trivy" > zz-selftest/trivy-secret.txt

# Semgrep: a shell spawn under tests/, which its default ignores would skip.
printf '%s\n' 'import { spawnSync } from "node:child_process";' \
  'spawnSync("ls", [process.argv[2] ?? "."], { shell: true });' > tests/zz-selftest.test.ts
# The same in a file over Semgrep's default size limit of 1,000,000 bytes.
{
  cat tests/zz-selftest.test.ts
  awk 'BEGIN { for (i = 0; i < 20000; i++) print "// zz-selftest padding, only here to make this file large." }'
} > zz-selftest/large.ts
(($(wc -c < zz-selftest/large.ts) > 1000000)) || fail "the large Semgrep plant is not over the size limit"

# zizmor: pull_request_target with template injection.
# shellcheck disable=SC2016 # planted workflow expression, not expanded here
printf '%s\n' 'on: pull_request_target' 'permissions: {}' 'jobs:' '  x:' '    runs-on: ubuntu-latest' \
  '    steps:' '      - run: echo "${{ github.event.pull_request.title }}"' > .github/workflows/zz-selftest.yml

# Config files the scanners would load by themselves, each turning its scanner
# off for these plants, and an inline Semgrep suppression.
echo 'disable=all' > .shellcheckrc
printf '%s\n' 'scan:' '  skip-dirs:' '    - zz-selftest' > trivy.yaml
printf '%s\n' 'disable-rules:' '  - github-pat' > trivy-secret.yaml
printf '%s\n' 'rules:' '  template-injection:' '    disable: true' '  dangerous-triggers:' '    disable: true' \
  > .github/zizmor.yml
sed 's|{ shell: true });$|{ shell: true }); // nosemgrep|' tests/zz-selftest.test.ts > tests/zz-selftest-nosem.test.ts
grep -q 'nosemgrep' tests/zz-selftest-nosem.test.ts || fail 'the nosemgrep plant has no comment'

git add -A
git commit -qm 'planted problems'
plant_commit=$(git rev-parse HEAD)

# A merge that brings the verified error-boundary fixture line in again, at
# another line number, with a new random key on the line after it. A plain
# commit doing the same follows. The lines come from history, so this file
# holds no match.
fixture_line=$(git cat-file blob 2b71ca556c6fb47e2d5921a7e395fd157fb41097:tests/error-boundary.test.ts | sed -n 96p)
[[ -n $fixture_line ]] || fail 'the historical fixture line is missing'
t_beside=$(generic_key)
# fixture_commit <parent...>: a commit whose first-parent change adds the file.
fixture_commit() {
  local parents=() p
  for p; do parents+=(-p "$p"); done
  {
    printf '\n\n\n%s\n' "$fixture_line"
    printf 'const beside_api_key = "%s";\n' "$t_beside"
  } > tests/zz-selftest-fixture
  mkdir -p "$tmp/index"
  GIT_INDEX_FILE=$tmp/index/fixture git read-tree "$1"
  GIT_INDEX_FILE=$tmp/index/fixture git update-index --add --cacheinfo \
    "100644,$(git hash-object -w tests/zz-selftest-fixture),tests/error-boundary.test.ts"
  git commit-tree "$(GIT_INDEX_FILE=$tmp/index/fixture git write-tree)" "${parents[@]}" -m 'fixture again'
  rm -f tests/zz-selftest-fixture "$tmp/index/fixture"
}
without_fixture=$(
  GIT_INDEX_FILE=$tmp/index-base git read-tree HEAD
  GIT_INDEX_FILE=$tmp/index-base git update-index --force-remove tests/error-boundary.test.ts
  git commit-tree "$(GIT_INDEX_FILE=$tmp/index-base git write-tree)" -p HEAD -m 'without the fixture'
)
merge_commit=$(fixture_commit "$without_fixture" HEAD)
git branch zz-fixture-merge "$merge_commit"
squash_commit=$(fixture_commit "$without_fixture")
git branch zz-fixture-squash "$squash_commit"

git switch -q -c zz-unmerged
printf 'GITHUB_TOKEN=%s\n' "$t_unmerged" > zz-selftest/unmerged.env
git add zz-selftest/unmerged.env
git commit -qm unmerged
git switch -q zz-selftest

# Left untracked: the tree scanners read untracked files that are not ignored.
cp scripts/zz-selftest.sh scripts/zz-selftest-untracked.sh
# Ignored, as the real ones are: these must not be scanned.
mkdir -p secrets
printf 'GITHUB_TOKEN=%s\n' "$t_ignored" | tee secrets/zz-selftest.txt > .env

rc=0
scan all > "$planted" 2>&1 || rc=$?
log=$planted

for t in "$t_commit" "$t_merge" "$t_example" "$t_key" "$t_fixture" "$t_adjacent" "$t_trivy" "$t_ignored" \
  "$t_allow" "$t_nodiff" "$t_unmerged" "$t_beside"; do
  if grep -Fq -- "$t" "$planted"; then
    log=/dev/null
    fail "the scan printed a planted secret"
  fi
done
! grep -Eq '(^|[ /])secrets/|(^|[ /])\.env([: ]|$)' "$planted" || fail "the scan read an ignored private path"

((rc != 0)) || fail "the scan passed on planted problems"
! grep -Eq ': malformed report: ' "$clean" "$planted" || fail "a real scanner report was read as malformed"
grep -Fxq "failed: $scanners" "$planted" || fail "not every scanner failed ($scanners)"

# expect <scanner> <regex>: the regex must appear in that scanner's part of the
# planted run and not in its part of the clean run.
expect() {
  grep -Eq -- "$2" < <(section "$1" "$planted") || fail "$1 did not report: $2"
  ! grep -Eq -- "$2" < <(section "$1" "$clean") || fail "$1 reported this before anything was planted: $2"
}
expect shellcheck '^  warning scripts/zz-selftest\.sh:3 SC2115$'
expect shellcheck '^  warning scripts/zz-selftest-tool:3 SC2115$'
expect shellcheck '^  warning scripts/zz-selftest-untracked\.sh:3 SC2115$'
expect gitleaks '^  github-pat zz-selftest/gitleaks\.env:1 commit [0-9a-f]{40}$'
expect gitleaks '^  github-pat zz-selftest/merge\.txt:1 commit [0-9a-f]{40}$'
expect gitleaks "^  github-pat \.env\.example:$example_line commit [0-9a-f]{40}\$"
expect gitleaks "^  generic-api-key \.env\.example:$key_line commit [0-9a-f]{40}\$"
for line in 40 41; do
  expect gitleaks "^  generic-api-key tests/health\.test\.ts:$line commit $plant_commit\$"
done
for line in 96 97; do
  expect gitleaks "^  generic-api-key tests/error-boundary\.test\.ts:$line commit $plant_commit\$"
done
expect gitleaks '^  github-pat zz-selftest/allow\.env:1 commit [0-9a-f]{40}$'
expect gitleaks '^  github-pat zz-selftest/nodiff\.env:1 commit [0-9a-f]{40}$'
expect gitleaks '^  github-pat zz-selftest/unmerged\.env:1 commit [0-9a-f]{40}$'
expect gitleaks "^  generic-api-key tests/error-boundary\.test\.ts:5 commit $merge_commit\$"
! grep -Fq "generic-api-key tests/error-boundary.test.ts:4 commit $merge_commit" "$planted" ||
  fail 'gitleaks reported the verified fixture line that a merge brought in again'
# Only merges are exempt: the same line added by a plain commit is reported.
expect gitleaks "^  generic-api-key tests/error-boundary\.test\.ts:4 commit $squash_commit\$"
expect trivy '^  CRITICAL zz-selftest/vuln/package-lock\.json CVE-2021-44906 minimist 1\.2\.5 '
expect trivy '^  HIGH zz-selftest/vuln-dev/package-lock\.json CVE-2024-21538 cross-spawn 7\.0\.3 '
expect trivy '^  HIGH zz-selftest/Dockerfile:2 DS-0002$'
expect trivy '^  CRITICAL zz-selftest/trivy-secret\.txt:1 github-pat$'
expect semgrep '^  [A-Z]+ tests/zz-selftest\.test\.ts:2 [a-z.-]+\.spawn-shell-true$'
expect semgrep '^  [A-Z]+ zz-selftest/large\.ts:2 [a-z.-]+\.spawn-shell-true$'
expect semgrep '^  [A-Z]+ tests/zz-selftest-nosem\.test\.ts:2 [a-z.-]+\.spawn-shell-true$'
expect zizmor '^  [A-Za-z]+ \.github/workflows/zz-selftest\.yml:[0-9]+ template-injection$'
expect zizmor '^  [A-Za-z]+ \.github/workflows/zz-selftest\.yml:[0-9]+ dangerous-triggers$'
echo "selftest: every scanner failed on its planted problem"
