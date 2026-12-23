import { createHmac } from "node:crypto";
import { mkdirSync, readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import type { FetchLike } from "@lead-platform/contracts";
import { connectPglite, connectPostgres, Engine, parseConfig, type EngineOptions, type Logger } from "../src/index.js";

export const NOW = 1_766_000_000_000;
export const SECRET = "whsec_" + Buffer.from("engine-test-secret-0123456789").toString("base64");
export const KEY = "web-key-0123456789abcdef";
export const HMAC_SECRET = "partner-hmac-secret-0123456789";
export const BODY_KEY = "google-body-key-0123456789";
const FIXTURE = new URL("../../contracts/fixtures/campaigns/home-services-quote.json", import.meta.url).pathname;

export interface Call { url: string; headers: Record<string, string>; body: string }
/** A scriptable receiver: each call takes the next scripted status (the last one repeats). */
export function fakeFetch(statuses: (number | { status: number; retryAfter?: string })[] = [200]) {
  const calls: Call[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    const s = statuses[Math.min(calls.length - 1, statuses.length - 1)]!;
    const { status, retryAfter } = typeof s === "number" ? { status: s, retryAfter: undefined } : s;
    return { status, headers: { get: (n: string) => (n.toLowerCase() === "retry-after" ? retryAfter ?? null : null) }, text: async () => "" };
  };
  return { fn, calls };
}

export function writeProject(extra: Record<string, unknown> = {}, opts: { spool?: boolean; plugins?: string; requireConsent?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lp-engine-"));
  const campaign = JSON.parse(readFileSync(FIXTURE, "utf8"));
  // The fixture requires SMS consent; most tests are about routing and delivery, so it is optional unless asked for.
  campaign.consent[0].required = opts.requireConsent ?? false;
  writeFileSync(join(dir, "campaign.json"), JSON.stringify(campaign));
  const routes = Object.fromEntries(["dispatch", "book_visit", "callback", "drip", "review"].map((d) => [d, ["crm", "audit"]]));
  const config = {
    server: { port: 0, host: "127.0.0.1", hashSalt: "salt-0123456789abcdef" , adminKey: "admin-key-0123456789abc" },
    delivery: { timeout: "2s", drainTimeout: "500ms", syncAttempts: 1 },
    ...(opts.spool ? { spool: { path: "./data/spool.jsonl" } } : {}),
    ...(opts.plugins ? { plugins: "./plugins" } : {}),
    campaigns: ["./campaign.json"],
    sources: {
      web: { preset: "generic", campaign: "hvac_quote_request", auth: { apiKey: KEY } },
      site: { preset: "canonical", campaign: "hvac_quote_request", auth: { apiKey: KEY } },
      partner: { preset: "generic", campaign: "hvac_quote_request", consentEligible: false, auth: { hmac: { secret: HMAC_SECRET } } },
      google: { preset: "google-ads-lead-form", campaign: "hvac_quote_request", auth: { bodyKey: { value: BODY_KEY } }, mapping: { first_name: "first_name", phone: "phone", zip: "zip", service: "service", urgency: "urgency", homeowner: "homeowner" } },
      typeform: { preset: "typeform", campaign: "hvac_quote_request", auth: { hmac: { secret: HMAC_SECRET } }, mapping: { first_name: "first_name", phone: "phone", zip: "zip", service: "service", urgency: "urgency", homeowner: "homeowner" } },
    },
    destinations: {
      crm: { kind: "webhook", url: "https://crm.test/hook", secret: SECRET, mode: "async" },
      audit: { kind: "log", redact: true, mode: "async" },
    },
    routes,
    ...extra,
  };
  writeFileSync(join(dir, "lead-platform.yaml"), stringify(config));
  if (opts.spool) mkdirSync(join(dir, "data"), { recursive: true });
  return { dir, config, path: join(dir, "lead-platform.yaml") };
}

export const lead = (over: Record<string, unknown> = {}) => ({
  first_name: "Sam", phone: "(512) 555-0142", zip: "78701", service: "install", urgency: "this_week", homeowner: true, ...over,
});
export const consent = { consents: [{ channel: "sms_calls", disclosureVersion: "tcpa-2026-03" }] };

export function silent(): { logger: Logger; lines: { level: string; msg: string; extra?: Record<string, unknown> }[] } {
  const lines: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
  return { lines, logger: (level, msg, extra) => lines.push({ level, msg, ...(extra ? { extra } : {}) }) };
}

export async function boot(project = writeProject(), o: EngineOptions & { statuses?: Parameters<typeof fakeFetch>[0] } = {}) {
  const f = fakeFetch(o.statuses);
  const log = silent();
  const clock = { t: NOW };
  const engine = await Engine.create(parseConfig(readYaml(project.path), project.dir, {}), { fetch: f.fn, now: () => clock.t, jitter: () => 0.5, logger: log.logger, ...o });
  return { engine, ...f, ...log, clock, project };
}
const readYaml = (p: string) => readFileSync(p, "utf8");

export const post = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${KEY}` }, form = false) => {
  const raw = form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body);
  return { rawBody: raw, body: form ? Object.fromEntries(new URLSearchParams(raw)) : body, headers: new Headers({ "content-type": form ? "application/x-www-form-urlencoded" : "application/json", ...headers }), ip: "203.0.113.9" };
};
export const hmacHex = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("hex");
export const hmacB64 = (secret: string, body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("base64")}`;

/** Routes every campaign destination to the one named config destination. */
export const routeAllTo = (name: string) => Object.fromEntries(["dispatch", "book_visit", "callback", "drip", "review"].map((d) => [d, [name]]));

/**
 * PGlite by default. With LEAD_PLATFORM_TEST_DATABASE_URL set (`pnpm test:pg`), the same suites run against a real
 * Postgres through the production driver; the public schema is wiped first.
 */
export const REAL_DB = process.env.LEAD_PLATFORM_TEST_DATABASE_URL;
const opened: Awaited<ReturnType<typeof connectPglite>>[] = [];
export async function freshDb() {
  const db = REAL_DB ? await connectPostgres(REAL_DB) : await connectPglite();
  opened.push(db);
  if (REAL_DB) await db.tx((q) => q.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;"));
  return db;
}
/** Every database a test opened is closed after it: a real Postgres has a limited number of connections. */
export async function closeDbs(): Promise<void> {
  for (const db of opened.splice(0)) await db.close().catch(() => undefined);
}
