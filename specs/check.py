#!/usr/bin/env python3
"""Run `allium check` on specs/ and fail only on diagnostics not listed in
known-diagnostics.json.

allium has no inline suppression, so known checker false positives live in
that baseline file, each with a reason and (if any) the upstream issue.
Entries match on file + code + a message substring, not on line numbers, so
editing a spec does not invalidate them.

Exit codes: 0 clean (only known diagnostics), 1 new warnings/errors,
2 allium failed to run. Baseline entries that no longer match anything are
printed as stale but do not fail the run: the checker was probably fixed,
so drop the entry and any workaround comment that points at it.
"""

import json
import subprocess
import sys
from pathlib import Path

SPECS = Path(__file__).resolve().parent
BASELINE = SPECS / "known-diagnostics.json"


def run_check() -> list[dict]:
    files = sorted(str(p) for p in SPECS.glob("*.allium"))
    try:
        proc = subprocess.run(["allium", "check", *files], capture_output=True, text=True)
    except FileNotFoundError:
        sys.exit("allium CLI not found; install it (see https://juxt.github.io/allium/installation)")
    if proc.returncode == 2:
        sys.exit(proc.stderr or proc.stdout or "allium check: no input")
    # One JSON document per spec file, concatenated.
    decoder, raw, pos, seen, diagnostics = json.JSONDecoder(), proc.stdout, 0, set(), []
    while True:
        while pos < len(raw) and raw[pos].isspace():
            pos += 1
        if pos >= len(raw):
            break
        doc, pos = decoder.raw_decode(raw, pos)
        for d in doc.get("diagnostics", []):
            loc = d.get("location", {})
            key = (loc.get("file"), loc.get("line"), d.get("code"), d.get("message"))
            if key not in seen:
                seen.add(key)
                diagnostics.append(d)
    return diagnostics


def matches(entry: dict, diag: dict) -> bool:
    return (
        Path(diag.get("location", {}).get("file", "")).name == entry["file"]
        and diag.get("code") == entry["code"]
        and entry["message"] in diag.get("message", "")
    )


def main() -> int:
    baseline = json.loads(BASELINE.read_text())
    diagnostics = [d for d in run_check() if d.get("severity") in ("error", "warning")]
    used, new = set(), []
    for d in diagnostics:
        hits = [i for i, e in enumerate(baseline) if matches(e, d)]
        used.update(hits)
        if not hits:
            new.append(d)

    for d in new:
        loc = d.get("location", {})
        print(f"{d['severity']}: {Path(loc.get('file', '?')).name}:{loc.get('line')} "
              f"[{d.get('code')}] {d.get('message')}")
    stale = [e for i, e in enumerate(baseline) if i not in used]
    for e in stale:
        print(f"stale baseline entry (no longer reported; checker fixed?): "
              f"{e['file']} [{e['code']}] {e['message']}")

    known = len(diagnostics) - len(new)
    print(f"allium check: {len(new)} new, {known} known (see specs/known-diagnostics.json), "
          f"{len(stale)} stale")
    return 1 if new else 0


if __name__ == "__main__":
    sys.exit(main())
