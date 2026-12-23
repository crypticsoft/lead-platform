#!/usr/bin/env python3
"""Regenerate kernel/src/zone-data.ts from the lgas contracts registry.
usage: python3 scripts/gen-zone-data.py ../lgas/contracts/registry"""
import json, sys, pathlib
reg = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "../lgas/contracts/registry")
a = json.load(open(reg / "area-code-timezones.json")); z = json.load(open(reg / "zip-timezones.json"))
out = '''// Generated from lgas contracts/registry (area-code-timezones.json, zip-timezones.json) by scripts/gen-zone-data.py.
// Do not edit by hand. Area codes come from libphonenumber; a list means the code spans zones.
/** NANP area code -> IANA zones (sorted). A presumption from the number, not a location. */
export const AREA_CODE_ZONES: Readonly<Record<string, readonly string[]>> = %s;

/** 3-digit ZIP prefixes whose every ZIP is in one zone, and exact 5-digit ZIPs (which win over a prefix). */
export const ZIP_ZONES: { readonly prefixes: Readonly<Record<string, string>>; readonly zips: Readonly<Record<string, string>> } = %s;
''' % (json.dumps(a["areaCodes"], separators=(",", ":")), json.dumps({"prefixes": z["prefixes"], "zips": z["zips"]}, separators=(",", ":")))
open(pathlib.Path(__file__).parent.parent / "kernel/src/zone-data.ts", "w").write(out)
