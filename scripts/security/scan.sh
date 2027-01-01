#!/usr/bin/env bash
# Security scans for this repo, run the same way locally and in CI
# (.github/workflows/security.yml). Every scanner runs from PATH: Homebrew
# locally, scripts/security/install-tools.sh in CI.
#
#   scripts/security/scan.sh [shellcheck|gitleaks|trivy|semgrep|zizmor|all]
#
# Exits nonzero if any selected scanner finds something, is not installed, or
# scanned less than its floor in scan-report.mjs. With GH_TOKEN set, zizmor
# also runs its online audits. scripts/security/selftest.sh proves each scanner
# fails on a planted problem. See docs/test/security-scans.md.
set -euo pipefail

SCANNERS=(shellcheck gitleaks trivy semgrep zizmor)

root=$(git rev-parse --show-toplevel)
cd "$root"
here=$root/scripts/security

limit=()
command -v timeout >/dev/null && limit=(timeout -k 10 900)
run() { ${limit[@]+"${limit[@]}"} "$@"; }

report() { node "$here/scan-report.mjs" "$@"; }

tool_version() {
  case $1 in
    shellcheck) shellcheck --version | sed -n 's/^version: //p' ;;
    gitleaks) gitleaks version ;;
    trivy) trivy --version | sed -n 's/^Version: //p' ;;
    semgrep) semgrep --version ;;
    zizmor) zizmor --version | sed 's/^zizmor //' ;;
  esac 2>/dev/null | head -n1 | sed 's/^v//'
}

# The version CI installs: tools.lock for release binaries, the hash-locked
# requirements files for the tools installed with pip.
pinned_version() {
  case $1 in
    semgrep | zizmor) sed -n "s/^$1==\([0-9][0-9A-Za-z.]*\).*/\1/p" "$here/requirements/$1.txt" | head -n1 ;;
    *) awk -v tool="$1" '$1 == tool { print $2; exit }' "$here/tools.lock" ;;
  esac
}

# need <tool>: a missing tool fails its scan. A version other than the pinned
# one is a warning locally and a failure in CI.
need() {
  local tool=$1 have want
  command -v "$tool" >/dev/null || {
    echo "$tool: not installed. Install it with: brew install $tool" >&2
    return 1
  }
  have=$(tool_version "$tool") || true
  want=$(pinned_version "$tool") || true
  [[ -n $want ]] || { echo "$tool: no pinned version found under scripts/security" >&2; return 1; }
  echo "$tool: version ${have:-unknown} (pinned $want)"
  [[ $have == "$want" ]] && return 0
  if [[ ${CI:-} == true ]]; then
    echo "$tool: version ${have:-unknown} is not the pinned $want" >&2
    return 1
  fi
  echo "$tool: warning: version ${have:-unknown} is not the pinned $want, which CI runs" >&2
}

# tool_failed <tool> <status>: the tool itself failed, as opposed to reporting
# findings. Its error output can quote a matched value and CI logs are public,
# so only fixed text is printed.
tool_failed() {
  local rerun
  case $1 in
    shellcheck) rerun='shellcheck --norc -S warning -x <file>' ;;
    gitleaks) rerun='gitleaks git . --config .gitleaks.toml --redact' ;;
    trivy) rerun="trivy fs --config '' --secret-config '' --include-dev-deps ." ;;
    semgrep) rerun='semgrep scan --config auto --metrics on .' ;;
    zizmor) rerun='zizmor --no-config --strict-collection .github' ;;
  esac
  echo "$1: exited with status $2" >&2
  echo "$1: error output is not shown because CI logs are public. To see it, run locally: $rerun" >&2
  return 1
}

# The file-tree scanners read a copy of the tracked files plus untracked files
# that are not ignored, never the working tree. .env, secrets/, tmp/ and
# node_modules/ are ignored, so they are not copied; scan-report.mjs refuses
# the list if a private path is in it anyway. A symlink anywhere in a path
# refuses the export: it could bring in a file from outside the tree or from an
# ignored directory under an innocent name.
work=
tree=
# symlinked <path>: some component of the repo-relative path is a symlink.
symlinked() {
  local p=${1%/}
  while :; do
    [[ ! -L $p ]] || return 0
    [[ $p == */* ]] || return 1
    p=${p%/*}
  done
}
make_tree() {
  [[ -z $tree ]] || return 0
  local f linked=0
  while IFS= read -r -d '' f; do
    if symlinked "$f"; then
      printf 'export: refusing to scan symlinked path: %q\n' "$f" >&2
      linked=1
    elif [[ -f $f ]]; then
      printf '%s\0' "$f"
    fi
  done < <(git ls-files -z --cached --others --exclude-standard) > "$work/paths"
  ((linked == 0)) || return 1
  report export "$work/paths" || return 1
  mkdir "$work/tree" || return 1
  # Not a pipe: the reader can exit at the end-of-archive marker while the
  # writer is still padding its last record, which fails the export at random.
  COPYFILE_DISABLE=1 tar -cf "$work/tree.tar" --null -T "$work/paths" || return 1
  tar -xf "$work/tree.tar" -C "$work/tree" || return 1
  tree=$work/tree
}

# Shell scripts: *.sh plus extensionless files with a sh/bash shebang.
shebang_re='^#!.*[/ ](ba)?sh([[:space:]]|$)'
is_shell_script() {
  local first=
  [[ $1 != *.sh ]] || return 0
  [[ ${1##*/} != *.* ]] || return 1
  IFS= LC_ALL=C read -r first < "$tree/$1" || true
  [[ $first =~ $shebang_re ]]
}

scan_shellcheck() {
  need shellcheck || return 1
  make_tree || return 1
  local files=() f rc=0
  while IFS= read -r -d '' f; do
    if is_shell_script "$f"; then files+=("$f"); fi
  done < "$work/paths"
  echo '{"comments":[]}' > "$work/shellcheck.json"
  if ((${#files[@]} > 0)); then
    (cd "$tree" && run shellcheck --norc -S warning -x -f json1 "${files[@]}") \
      > "$work/shellcheck.json" 2> /dev/null || rc=$?
  fi
  report shellcheck "$work/shellcheck.json" "${#files[@]}" ||
    { [[ -s $work/shellcheck.json ]] || tool_failed shellcheck "$rc"; return 1; }
  ((rc == 0)) || tool_failed shellcheck "$rc"
}

# Only emit a full Gitleaks fingerprint if the entire historical line (including
# its LF) still matches. Some commits exist only on other refs. A missing blob
# or failed hash yields no exception. Never print the fixture itself.
fixture_fingerprint() {
  local commit=$1 path=$2 line=$3 expected=$4 actual
  local hash=(sha256sum)
  command -v sha256sum >/dev/null || hash=(shasum -a 256)
  actual=$(git cat-file blob "$commit:$path" 2>/dev/null | sed -n "${line}p" | "${hash[@]}") || return 0
  if [[ ${actual%% *} == "$expected" ]]; then
    printf '%s:%s:generic-api-key:%s\n' "$commit" "$path" "$line"
  fi
}

# merge_fingerprints <path> <digest>: a merge's first-parent diff adds a line
# again under a new commit id, maybe at another line number. For each merge
# commit, exempt only the lines of that file whose whole text has the verified
# digest. A plain commit that adds the same line is still reported.
merge_fingerprints() {
  local path=$1 digest=$2 blob commit line last='' numbers=''
  while read -r blob commit; do
    if [[ $blob != "$last" ]]; then
      last=$blob
      numbers=$(git cat-file blob "$blob" | report matching-lines "$digest") || return 1
    fi
    for line in $numbers; do
      printf '%s:%s:generic-api-key:%s\n' "$commit" "$path" "$line"
    done
  done < <(git rev-list --all --merges | sed "s|.*|&:$path &|" |
    git cat-file --batch-check='%(objectname) %(rest)' | sed '/ missing$/d' | sort)
}

gitleaks_fixtures() {
  local digest
  # 2027-01-01: mock environment for the health response's non-disclosure test.
  digest=30359f768de60c60ad1a5c2a859a1f132f2a404c4caf4273646143b4c5624e6f
  fixture_fingerprint cd951af336f6f0f44c8d9c78f1d371ec0d8d11f9 tests/health.test.ts 40 "$digest"
  merge_fingerprints tests/health.test.ts "$digest" || return 1
  # 2027-01-01: invented thrown message asserted absent from the UI.
  digest=bf40f8b9bea5668f6d7bea89d754ff5af8a6e05108a746ad08f272b77a6b00a2
  fixture_fingerprint 2b71ca556c6fb47e2d5921a7e395fd157fb41097 tests/error-boundary.test.ts 96 "$digest"
  merge_fingerprints tests/error-boundary.test.ts "$digest" || return 1
}

scan_gitleaks() {
  # --diff-merges=first-parent also scans what each merge changed, so a secret
  # added while resolving a conflict is caught. --redact keeps matches out of
  # the report, and the report is only ever summarized. The exceptions are the
  # fingerprints above: inline allow comments are ignored, --text keeps a
  # `-diff` attribute from hiding a file, and a root .gitleaksignore, which
  # gitleaks loads whatever --gitleaks-ignore-path says, is refused.
  need gitleaks || return 1
  if [[ -e $root/.gitleaksignore || -L $root/.gitleaksignore ]]; then
    echo "gitleaks: refusing to scan with a .gitleaksignore in the repo root" >&2
    return 1
  fi
  local rc=0
  [[ $(git rev-parse --is-shallow-repository) == false ]] || {
    echo "gitleaks: shallow clone; fetch full history first" >&2
    return 1
  }
  gitleaks_fixtures > "$work/.gitleaksignore" || return 1
  echo '[]' > "$work/gitleaks.json"
  run gitleaks git "$root" --log-opts="--all --text --diff-merges=first-parent" --redact --no-banner --no-color \
    --ignore-gitleaks-allow --gitleaks-ignore-path "$work/.gitleaksignore" --config "$root/.gitleaks.toml" \
    --report-format json --report-path "$work/gitleaks.json" \
    > "$work/gitleaks.log" 2>&1 || rc=$?
  # gitleaks exits 1 for leaks and for a broken config alike; only a scan that
  # ran logs a commit count.
  report gitleaks "$work/gitleaks.json" "$work/gitleaks.log" ||
    { grep -q 'commits scanned' "$work/gitleaks.log" || tool_failed gitleaks "$rc"; return 1; }
  ((rc == 0)) || tool_failed gitleaks "$rc"
}

scan_trivy() {
  need trivy || return 1
  make_tree || return 1
  local rc=0
  # --config and --secret-config '' keep a trivy.yaml or trivy-secret.yaml in
  # the tree from being loaded.
  (cd "$tree" && run trivy fs --quiet --skip-version-check --disable-telemetry --config '' --secret-config '' \
    --scanners vuln,misconfig,secret --severity HIGH,CRITICAL --include-dev-deps \
    --ignorefile .trivyignore.yaml --exit-code 1 --format json --output "$work/trivy.json" .) \
    2> /dev/null || rc=$?
  report trivy "$work/trivy.json" || { [[ -s $work/trivy.json ]] || tool_failed trivy "$rc"; return 1; }
  ((rc == 0)) || tool_failed trivy "$rc"
}

scan_semgrep() {
  # --config auto picks registry rules for the languages present and requires
  # metrics, which never include source code. .semgrepignore replaces
  # Semgrep's default ignores, which skip test directories. A rule that times
  # out on a file is an error and fails the scan, so each rule gets 30 seconds
  # a file instead of the default 5, which a busy machine does not always meet.
  # --max-target-bytes 0: the default silently skips files over 1,000,000 bytes.
  # --disable-nosem: a `nosemgrep` comment does not hide a finding.
  need semgrep || return 1
  make_tree || return 1
  local rc=0
  (cd "$tree" && SEMGREP_SEND_METRICS=on run semgrep scan --config auto --metrics on \
    --timeout 30 --max-target-bytes 0 --disable-nosem --disable-version-check --json --quiet .) \
    > "$work/semgrep.json" 2> /dev/null || rc=$?
  report semgrep "$work/semgrep.json" "$work/paths" ||
    { [[ -s $work/semgrep.json ]] || tool_failed semgrep "$rc"; return 1; }
  ((rc == 0)) || tool_failed semgrep "$rc"
}

# zizmor_unloaded: name each input zizmor could not load. Only the fixed words
# and a path from the export list are printed; its message quotes the file.
zizmor_unloaded() {
  local f
  while IFS= read -r -d '' f; do
    if [[ $f == .github/* ]] && grep -Fq -- "failed to load file://$f as " "$work/zizmor.err"; then
      printf 'zizmor: failed to load %q\n' "$f" >&2
    fi
  done < "$work/paths"
}

scan_zizmor() {
  need zizmor || return 1
  make_tree || return 1
  # Without --strict-collection zizmor skips an input it cannot parse and passes.
  local args=(--format json --strict-collection --no-config) rc=0 n=0 f
  while IFS= read -r -d '' f; do
    if [[ $f =~ ^\.github/workflows/[^/]+\.ya?ml$ ]]; then n=$((n + 1)); fi
  done < "$work/paths"
  if [[ -z ${GH_TOKEN:-} ]]; then
    echo "zizmor: GH_TOKEN unset, online audits skipped"
    args+=(--offline)
  fi
  echo '[]' > "$work/zizmor.json"
  if ((n > 0)); then
    (cd "$tree" && run zizmor "${args[@]}" .github) > "$work/zizmor.json" 2> "$work/zizmor.err" || rc=$?
  fi
  report zizmor "$work/zizmor.json" "$n" ||
    { [[ -s $work/zizmor.json ]] || { zizmor_unloaded; tool_failed zizmor "$rc"; }; return 1; }
  # zizmor exits 10 or more when it has findings, which the report failed on.
  ((rc == 0)) || tool_failed zizmor "$rc"
}

target=${1:-all}
known=0
for s in "${SCANNERS[@]}" all; do
  if [[ $s == "$target" ]]; then known=1; fi
done
if (($# > 1 || known == 0)); then
  echo "usage: $0 [shellcheck|gitleaks|trivy|semgrep|zizmor|all]" >&2
  exit 2
fi
command -v node >/dev/null || { echo "node: not installed. Install it with: brew install node" >&2; exit 1; }

work=$(mktemp -d "${TMPDIR:-/tmp}/security-scan.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT

case $target in
  all)
    failed=()
    for s in "${SCANNERS[@]}"; do
      echo "== $s"
      "scan_$s" || failed+=("$s")
    done
    ((${#failed[@]} == 0)) || { echo "failed: ${failed[*]}" >&2; exit 1; }
    echo "all security scans passed" ;;
  *) "scan_$target" ;;
esac
