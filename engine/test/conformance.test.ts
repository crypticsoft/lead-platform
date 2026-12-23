import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll } from "vitest";
import { FacetSchema } from "@lead-platform/contracts";
import { defineMessaging } from "@lead-platform/adapters";
import { conformanceCases } from "../../contracts/conformance/cases.js";
import type { Driver } from "../../contracts/conformance/driver.js";
import { leadPlatform } from "../../contracts/conformance/drivers/lead-platform.js";
import { AdapterRegistry, createHttpServer, Engine, parseConfig } from "../src/index.js";
import { closeDbs, freshDb, KEY, writeProject } from "./helpers.js";

const T1 = "11111111-1111-4111-8111-111111111111";
const NUMBER = "+16235550100";
const day = ["00:00-24:00"];
const hours = { mon: day, tue: day, wed: day, thu: day, fri: day, sat: day, sun: day };
let driver: Driver;
let stop: () => Promise<void> = async () => {};

beforeAll(async () => {
  const registry = AdapterRegistry.withBuiltins();
  registry.add(defineMessaging({ id: "capture-sms", channels: ["sms"], facet: FacetSchema.parse({ adapterId: "capture-sms", kind: "messaging", title: "capture" }), async send() { return { status: "sent" }; } }));
  const db = await freshDb();
  const project = writeProject({
    database: { url: "pglite://memory" },
    sources: { site: { preset: "canonical", campaign: "hvac_quote_request", tenant: T1, auth: { apiKey: KEY } } },
    destinations: { audit: { kind: "log" } },
    routes: Object.fromEntries(["dispatch", "book_visit", "callback", "drip", "review"].map((d) => [d, ["audit"]])),
    messaging: { adapter: "capture-sms", from: NUMBER, numbers: { [NUMBER]: T1 } },
    engagement: { tenants: { [T1]: { defaultAssignee: "queue:front-desk" } } },
    booking: { calendars: { main: { tenant: T1, timezone: "America/Phoenix", hours, slotStepMinutes: 60, durationMinutes: 60, minNoticeMinutes: 60, horizonDays: 14, services: { ac_repair: {} } } } },
  }, { requireConsent: false });
  const engine = await Engine.create(parseConfig(readFileSync(project.path, "utf8"), project.dir, {}), { db, nudge: false, registry, logger: () => {} });
  await db.tx((q) => q.query("INSERT INTO tenants (id, name) VALUES ($1,'conf') ON CONFLICT DO NOTHING", [T1]));
  await db.tx((q) => q.query("INSERT INTO members (tenant_id, role, chat_identities) VALUES ($1,'owner','{\"telegram\":\"9122102421\"}')", [T1]));
  const server = createHttpServer(engine);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  driver = leadPlatform({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key: "admin-key-0123456789abc", sourceKey: KEY, source: "site" });
  stop = async () => { server.closeAllConnections(); server.close(); };
});
afterAll(async () => { await stop(); await closeDbs(); });

conformanceCases("lead-platform", () => driver);
