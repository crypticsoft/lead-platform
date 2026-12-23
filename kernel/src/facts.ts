export interface Facts {
  source?: string; // lowercased
  serviceInterest?: string;
  budget?: number;
  message?: string;
  zip?: string;
  city?: string;
  customerType?: string; // lowercased
  propertyAge?: number;
}

const str = (v: unknown): string | undefined => {
  if (v === null || v === undefined || typeof v === "boolean") return undefined;
  const s = String(v).trim();
  return s === "" ? undefined : s;
};
const num = (v: unknown): number | undefined => (typeof v === "number" && !Number.isNaN(v) ? v : undefined);

/** Flat raw lead fields -> the facts the rule language reads. Coalesces zip/serviceZip and city/serviceCity. */
export function normalizeFacts(raw: Record<string, unknown>): Facts {
  const f: Facts = {};
  const set = <K extends keyof Facts>(k: K, v: Facts[K] | undefined) => {
    if (v !== undefined) f[k] = v;
  };
  set("source", str(raw.source)?.toLowerCase());
  set("serviceInterest", str(raw.serviceInterest));
  set("budget", num(raw.budget));
  set("message", str(raw.message));
  set("zip", str(raw.zip) ?? str(raw.serviceZip));
  set("city", str(raw.city) ?? str(raw.serviceCity));
  set("customerType", str(raw.customerType)?.toLowerCase());
  set("propertyAge", num(raw.propertyAge));
  return f;
}
