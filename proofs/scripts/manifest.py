#!/usr/bin/env python3
"""Writes proofs/manifest.json. Used by check.sh, after every check has passed.

  manifest.py <proofs dir> <axioms.json> <checks.json>

Everything under "proof" is a function of the files alone: the same sources give the same bytes and the
same "proofDigest". "build" (date, git revision, CI run) and "contractComparison" (present when check.sh
ran with --with-forge) are outside the digest.
"""
import datetime
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def run(cmd, cwd=None):
    try:
        return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, check=True).stdout.strip()
    except Exception:
        return None


def main():
    root = Path(sys.argv[1]).resolve()
    axioms = json.loads(Path(sys.argv[2]).read_text())
    checks = json.loads(Path(sys.argv[3]).read_text())
    repo = root.parent
    claims = json.loads((root / "claims.json").read_text())

    source_files = sorted(
        [p for p in root.glob("*.lean")]
        + [p for p in (root / "Caliper").glob("*.lean")]
        + [p for p in (root / "Negative").glob("*.lean")]
        + [root / "lakefile.toml", root / "lean-toolchain", root / "lake-manifest.json"]
        + [p for p in (root / "scripts").iterdir() if p.is_file()]
    )
    sources = {str(p.relative_to(root)): sha(p) for p in source_files}

    vectors = {}
    for p in sorted((root / "vectors").glob("*.json")):
        data = json.loads(p.read_text())
        if "cases" in data:
            n = len(data["cases"])
        elif "id" in data:
            n = len(data["id"])
        else:
            n = sum(len(v) for v in data.values() if isinstance(v, list))
        vectors[str(p.relative_to(root))] = {"sha256": sha(p), "cases": n}

    solidity = {}
    for c in claims["claims"]:
        for s in c["solidity"]:
            f = repo / s["file"]
            solidity[s["file"]] = sha(f) if f.exists() else None

    proof = {
        "toolchain": {
            "leanToolchain": (root / "lean-toolchain").read_text().strip(),
            "lean": run(["lean", "--version"], cwd=root),
            "dependencies": [],
        },
        "sources": sources,
        "claims": {
            "file": "claims.json",
            "sha256": sha(root / "claims.json"),
            "ids": [c["id"] for c in claims["claims"]],
        },
        "theorems": axioms,
        "allowedAxioms": claims["allowedAxioms"],
        "vectors": vectors,
        "solidity": solidity,
        "notProved": claims["notProved"],
    }
    digest = hashlib.sha256(json.dumps(proof, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    rev = run(["git", "rev-parse", "HEAD"], cwd=repo)
    paths = ["proofs", "contracts/test/caliper", "contracts/foundry.toml"] + sorted(solidity)
    status = run(["git", "status", "--porcelain", "--"] + paths, cwd=repo)
    manifest = {
        "schema": "caliper-proof-manifest/1",
        "proofDigest": digest,
        "proof": proof,
        "checks": checks["checks"],
        "contractComparison": checks.get("contractComparison"),
        "build": {
            "date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "gitRevision": rev,
            "gitDirty": None if status is None else bool(status),
            "gitDirtyNote": "true when the proofs, the differential tests or a cited contract differ from gitRevision",
            "ciRun": os.environ.get("GITHUB_RUN_ID"),
            "ciRepository": os.environ.get("GITHUB_REPOSITORY"),
        },
    }
    (root / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    print(f"manifest.json written, proofDigest {digest}")


if __name__ == "__main__":
    main()
