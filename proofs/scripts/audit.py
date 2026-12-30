#!/usr/bin/env python3
"""Axiom audit for the Caliper proofs. Used by check.sh.

  audit.py gen <claims.json> <out.lean>      write a Lean file that prints the axioms of every theorem
  audit.py parse <claims.json> <lean output> <result.json>
                                             fail unless every theorem exists and uses allowed axioms only
  audit.py names <claims.json> <lean dir>    fail unless the theorems declared in the sources and the
                                             theorems listed in claims.json are the same set
"""
import json
import re
import sys
from pathlib import Path


def listed(claims):
    out = []
    for c in claims["claims"]:
        for t in c["theorems"]:
            out.append((t, c["id"]))
    for t in claims["helpers"]["theorems"]:
        out.append((t, "helper"))
    return out


def gen(claims_path, out_path):
    claims = json.loads(Path(claims_path).read_text())
    lines = ["import Caliper", ""]
    for name, _ in listed(claims):
        lines.append(f"#print axioms {name}")
    Path(out_path).write_text("\n".join(lines) + "\n")


def parse(claims_path, output_path, result_path):
    claims = json.loads(Path(claims_path).read_text())
    allowed = set(claims["allowedAxioms"])
    text = Path(output_path).read_text()
    found = {}
    for m in re.finditer(r"'([^']+)' depends on axioms: \[([^\]]*)\]", text, re.S):
        found[m.group(1)] = sorted(a.strip() for a in m.group(2).replace("\n", " ").split(",") if a.strip())
    for m in re.finditer(r"'([^']+)' does not depend on any axioms", text):
        found[m.group(1)] = []
    bad = []
    rows = []
    seen = set()
    for name, claim in listed(claims):
        if name in seen:
            bad.append(f"{name}: listed twice in claims.json")
            continue
        seen.add(name)
        if name not in found:
            bad.append(f"{name}: no such theorem (or Lean could not print its axioms)")
            continue
        extra = [a for a in found[name] if a not in allowed]
        if extra:
            bad.append(f"{name}: uses axioms outside the allowed list: {', '.join(extra)}")
        rows.append({"name": name, "claim": claim, "axioms": found[name]})
    if "error" in text.lower():
        bad.append("Lean reported an error while printing axioms:\n" + text)
    Path(result_path).write_text(json.dumps(rows, indent=2) + "\n")
    if bad:
        print("AXIOM AUDIT FAILED")
        for b in bad:
            print("  " + b)
        sys.exit(1)
    used = sorted({a for r in rows for a in r["axioms"]})
    print(f"axiom audit: {len(rows)} theorems, axioms used: {', '.join(used) if used else 'none'}")


def names(claims_path, lean_dir):
    claims = json.loads(Path(claims_path).read_text())
    want = {n for n, _ in listed(claims)}
    have = set()
    for f in sorted(Path(lean_dir).glob("*.lean")):
        for m in re.finditer(r"^theorem\s+([A-Za-z0-9_.']+)", f.read_text(), re.M):
            have.add("BNBench." + m.group(1))
    bad = False
    for n in sorted(have - want):
        print(f"  theorem {n} is in the sources but not in claims.json")
        bad = True
    for n in sorted(want - have):
        print(f"  theorem {n} is in claims.json but not in the sources")
        bad = True
    if bad:
        print("THEOREM LIST MISMATCH")
        sys.exit(1)
    print(f"theorem list: {len(have)} theorems in the sources, all listed in claims.json")


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "gen":
        gen(sys.argv[2], sys.argv[3])
    elif cmd == "parse":
        parse(sys.argv[2], sys.argv[3], sys.argv[4])
    elif cmd == "names":
        names(sys.argv[2], sys.argv[3])
    else:
        sys.exit("unknown command")
