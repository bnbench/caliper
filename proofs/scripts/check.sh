#!/usr/bin/env bash
# Caliper: build and audit the proofs.
#
#   scripts/check.sh               build, audit, negative tests, vectors, manifest
#   scripts/check.sh --with-forge  the same, then run the differential tests on the real contracts
#                                  (needs foundry) and compare what they recorded with the model
#
# Fails (non-zero exit) when: the build fails or warns; a source uses sorry, admit, an axiom or an unsafe
# escape; a theorem listed in claims.json is missing or depends on an axiom outside the allowed three; a
# theorem in the sources is not listed; a deliberately false claim compiles, or fails for another reason
# than being false; the vectors in the repository are not what the model generates; or, with
# --with-forge, a forge test fails or the model disagrees with what the contracts did.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
WITH_FORGE=0
for arg in "$@"; do
  case "$arg" in
    --with-forge) WITH_FORGE=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT
step() { printf '\n== %s\n' "$1"; }

step "1/7 build (lake build)"
lake build > "$TMP/build.txt" 2>&1 || { cat "$TMP/build.txt"; echo "BUILD FAILED" >&2; exit 1; }
grep -v '^✔' "$TMP/build.txt" || true
if ! grep -q 'Build completed successfully' "$TMP/build.txt"; then
  echo "BUILD FAILED" >&2
  exit 1
fi
if grep -qi 'warning' "$TMP/build.txt"; then
  echo "BUILD HAS WARNINGS: fix them (a 'declaration uses sorry' is a warning)" >&2
  exit 1
fi

step "2/7 no unfinished or unchecked declarations"
# comments are stripped first, so the words may appear in prose
FORBIDDEN='\b(sorry|sorryAx|admit|axiom|unsafe|implemented_by|native_decide|csimp|extern|opaque|partial)\b'
BAD=0
for f in Caliper.lean Caliper/*.lean Vectors.lean Check.lean; do
  python3 - "$f" > "$TMP/stripped.lean" <<'PY'
import re, sys
s = open(sys.argv[1]).read()
s = re.sub(r"/-.*?-/", lambda m: "\n" * m.group(0).count("\n"), s, flags=re.S)
s = re.sub(r"--.*", "", s)
sys.stdout.write(s)
PY
  if grep -nE "$FORBIDDEN" "$TMP/stripped.lean" | sed "s|^|$f:|"; then BAD=1; fi
done
if [ "$BAD" -ne 0 ]; then
  echo "FORBIDDEN CONSTRUCT in the sources above" >&2
  exit 1
fi
echo "none of: sorry, admit, axiom, unsafe, implemented_by, native_decide, csimp, extern, opaque, partial"

step "3/7 theorem list and axioms"
python3 scripts/audit.py names claims.json Caliper
python3 scripts/audit.py gen claims.json "$TMP/Audit.lean"
lake env lean "$TMP/Audit.lean" > "$TMP/audit.txt" 2>&1 || { cat "$TMP/audit.txt"; echo "AXIOM AUDIT FAILED" >&2; exit 1; }
python3 scripts/audit.py parse claims.json "$TMP/audit.txt" "$TMP/axioms.json"

step "4/7 negative tests: false claims must be rejected, for being false"
python3 - > "$TMP/negatives.txt" <<'PY'
import json
for n in json.load(open("claims.json"))["negativeTests"]:
    print(n["file"] + "\t" + n["mustFailWith"])
PY
for f in Negative/*.lean; do
  grep -q "^$f	" "$TMP/negatives.txt" || { echo "$f is not listed in claims.json negativeTests" >&2; exit 1; }
done
: > "$TMP/negatives-done.txt"
while IFS=$'\t' read -r file expect; do
  if lake env lean "$file" > "$TMP/neg.txt" 2>&1; then
    echo "NEGATIVE TEST FAILED: $file compiled; a false claim was accepted" >&2
    exit 1
  fi
  errors="$(grep -c 'error:' "$TMP/neg.txt" || true)"
  if [ "$errors" != "1" ] || ! grep -q "$expect" "$TMP/neg.txt" || ! grep -q '^is false' "$TMP/neg.txt"; then
    echo "NEGATIVE TEST FAILED: $file was rejected, but not for being false:" >&2
    cat "$TMP/neg.txt" >&2
    exit 1
  fi
  echo "rejected as false: $file"
  echo "$file" >> "$TMP/negatives-done.txt"
done < "$TMP/negatives.txt"

step "5/7 vectors: regenerate and compare with the repository's"
lake exe vectors "$TMP/vectors" > "$TMP/vectors.txt"
cat "$TMP/vectors.txt"
if ! diff -r "$TMP/vectors" vectors > "$TMP/vectors.diff"; then
  head -20 "$TMP/vectors.diff"
  echo "VECTORS OUT OF DATE: run 'lake exe vectors' and commit the result" >&2
  exit 1
fi
echo "identical to proofs/vectors"
lake exe check vectors/fees.json vectors/sitter.json vectors/units.json

echo "null" > "$TMP/comparison.json"
if [ "$WITH_FORGE" -eq 1 ]; then
  step "6/7 the real contracts (forge) against the model"
  CONTRACTS="$ROOT/../contracts"
  OUT="$CONTRACTS/test/caliper/out"
  # what an earlier run recorded must not be mistaken for this run's
  rm -f "${OUT:?}"/*.json
  (cd "$CONTRACTS" && FOUNDRY_PROFILE=v4 forge build > "$TMP/forge-v4.txt" 2>&1) || { tail -20 "$TMP/forge-v4.txt"; echo "FORGE BUILD (v4) FAILED" >&2; exit 1; }
  (cd "$CONTRACTS" && forge test --match-path 'test/caliper/*' > "$TMP/forge.txt" 2>&1) || true
  grep -E '^\[(PASS|FAIL)|^Suite result|^Ran [0-9]+ test suites' "$TMP/forge.txt" || true
  if ! grep -qE 'tests passed, 0 failed' "$TMP/forge.txt"; then
    tail -40 "$TMP/forge.txt" >&2
    echo "FORGE TESTS FAILED" >&2
    exit 1
  fi
  lake exe check "$OUT"/*.json
  python3 - "$OUT" "$TMP/forge.txt" > "$TMP/comparison.json" <<'PY'
import hashlib, json, re, sys
from pathlib import Path
files = {}
for p in sorted(Path(sys.argv[1]).glob("*.json")):
    files[p.name] = {"sha256": hashlib.sha256(p.read_bytes()).hexdigest(), "cases": len(json.loads(p.read_text())["cases"])}
text = Path(sys.argv[2]).read_text()
tests = [{"test": m.group(2), "result": m.group(1)} for m in re.finditer(r"^\[(PASS|FAIL)[^\]]*\] (\w+)\(", text, re.M)]
print(json.dumps({"forgeTests": tests, "recorded": files, "casesDifferingFromModel": 0}))
PY
else
  step "6/7 the real contracts (forge) against the model: skipped (run with --with-forge)"
fi

step "7/7 manifest"
python3 - "$TMP/checks.json" "$TMP/negatives-done.txt" "$TMP/comparison.json" <<'PY'
import json, sys
done = [l.strip() for l in open(sys.argv[2]) if l.strip()]
json.dump({
    "checks": {
        "build": "ok, no warnings",
        "forbiddenConstructs": "none",
        "axiomAudit": "every listed theorem exists and uses allowed axioms only",
        "negativeTests": [{"file": f, "result": "rejected: decide proved the proposition false"} for f in done],
        "vectorsReproducible": True,
        "modelAgreesWithVectors": True,
    },
    "contractComparison": json.load(open(sys.argv[3])),
}, open(sys.argv[1], "w"))
PY
python3 scripts/manifest.py "$ROOT" "$TMP/axioms.json" "$TMP/checks.json"
echo
echo "ALL CHECKS PASSED"
