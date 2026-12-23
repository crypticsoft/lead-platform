/**
 * The recipient's possible time zones for quiet hours. Pure: lookups in the tenant's own ZIP map and the generated
 * registry tables (zone-data.ts). ZIP first, then area code: the lead's ZIP decides when the tenant's
 * `serviceAreaZones` or the table knows it; otherwise the phone's area code decides, and a code that spans zones
 * (850: Central and Eastern) gives all of them, and the gate keeps quiet hours in each. Nothing known: the caller
 * falls back to the tenant's zone. Ported from lgas `engagement/zones.py`.
 */
import { AREA_CODE_ZONES, ZIP_ZONES } from "./zone-data.js";

/** The NANP area code of +1NXXNXXXXXX or a bare 10-digit number; undefined for anything else (international, short). */
export function areaCode(phone: string | null | undefined): string | undefined {
  if (!phone) return undefined;
  const raw = phone.trim();
  const digits = raw.replace(/\D/g, "");
  if (raw.startsWith("+")) return digits.startsWith("1") && digits.length === 11 ? digits.slice(1, 4) : undefined;
  const d = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return d.length === 10 ? d.slice(0, 3) : undefined;
}

export function zipTimezone(zip: string | null | undefined): string | undefined {
  const z = (zip ?? "").trim().slice(0, 5);
  if (!/^\d{5}$/.test(z)) return undefined;
  return ZIP_ZONES.zips[z] ?? ZIP_ZONES.prefixes[z.slice(0, 3)];
}

/** The ZIP's zone when known (the tenant's map, then the table); else every zone of the area code; empty when neither is known. */
export function recipientZones(zip: string | null | undefined, phone: string | null | undefined, tenantZones?: Readonly<Record<string, string>>): string[] {
  const z5 = (zip ?? "").trim().slice(0, 5);
  const mine = z5 ? tenantZones?.[z5] : undefined;
  if (mine) return [mine];
  const t = zipTimezone(zip);
  if (t) return [t];
  const npa = areaCode(phone);
  return npa ? [...(AREA_CODE_ZONES[npa] ?? [])] : [];
}
