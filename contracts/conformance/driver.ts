/**
 * What both engines must do, said once. A driver maps these onto one engine's HTTP API; the cases never see a route, a
 * field name or a table. The expected values are the Python core's: it is the reference (plan §9).
 */
export interface Intake { phone?: string; consent?: boolean; key?: string; auth?: boolean; invalid?: boolean; zip?: string }
export interface Accepted { status: number; kind: "created" | "duplicate" | "invalid" | "unauthorized" | "key_reused" | "other"; id?: string }

export interface Driver {
  intake(o?: Intake): Promise<Accepted>;
  /** Ask for the automated first text of a lead. `allowed` covers queued, sent and held for quiet hours. */
  text(leadId: string): Promise<{ result: "allowed" | "blocked" | "other"; reason?: string; messageId?: string }>;
  slots(leadId: string): Promise<string[]>;
  book(leadId: string, start: string): Promise<"booked" | "slot_taken" | string>;
  openHandoff(leadId: string): Promise<{ status: string; id: string }>;
  actOnHandoff(id: string, verb: "take" | "release"): Promise<{ http: number; status: string }>;
  /** The names this engine gives a new lead's events. They differ on purpose (README.md). */
  newLeadEvents: string[];
  eventTypes(leadId: string): Promise<string[]>;
  /** HTTP status of reading a lead that does not exist. */
  readUnknown(): Promise<number>;
}

export async function http(base: string, method: string, path: string, o: { key?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const r = await fetch(`${base}${path}`, { method, headers: { ...(o.key ? { authorization: `Bearer ${o.key}` } : {}), ...(o.body === undefined ? {} : { "content-type": "application/json" }), ...o.headers }, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }) });
  const text = await r.text();
  let body: any = {};
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  return { status: r.status, body };
}

/** A fresh US number per call, so runs do not dedupe against each other. */
export const freshPhone = () => `+1623${String(200 + Math.floor(Math.random() * 700))}${String(Math.floor(Math.random() * 10_000)).padStart(4, "0")}`;
