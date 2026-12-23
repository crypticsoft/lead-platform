import { normalizeFacts, type ReplayLead } from "@lead-platform/kernel";
import { parseCsv } from "./csv.js";

export interface FileLead extends ReplayLead {
  receivedAt?: string;
}

const ALIASES: Record<string, string> = {
  service_interest: "serviceInterest", service_zip: "serviceZip", service_city: "serviceCity",
  customer_type: "customerType", property_age: "propertyAge", property_age_years: "propertyAge",
  received_at: "receivedAt", lead_id: "id",
};
const key = (h: string) => ALIASES[h.trim()] ?? h.trim();

/** CSV values arrive as text; numbers are the only typed fields the rule language reads. */
const coerce = (k: string, v: string): unknown => {
  if (v === "") return undefined;
  if (k === "budget" || k === "propertyAge") {
    const n = Number(v.replace(/[$,\s]/g, ""));
    return Number.isNaN(n) ? undefined : n;
  }
  return v;
};

/** `.csv` (header row) or `.jsonl` (one object per line), with snake_case or camelCase column names. */
export function parseLeads(text: string, filename: string): FileLead[] {
  let records: Record<string, unknown>[];
  if (filename.endsWith(".jsonl") || filename.endsWith(".ndjson")) {
    records = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);
    records = records.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [key(k), v])));
  } else {
    const [header, ...rows] = parseCsv(text);
    if (!header) return [];
    const keys = header.map(key);
    records = rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, coerce(k, r[i] ?? "")])));
  }
  return records.map((r, i) => ({
    id: String(r.id ?? i + 1),
    ...(typeof r.receivedAt === "string" ? { receivedAt: r.receivedAt } : {}),
    facts: normalizeFacts(r),
  }));
}
