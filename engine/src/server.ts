import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { invoke } from "./actions.js";
import type { Engine, Reply } from "./engine.js";
import { handleRpc, tools } from "./mcp.js";

const MAX_DEFAULT = 262_144;

function parseBody(raw: string, contentType: string): { ok: true; body: unknown } | { ok: false; reply: Reply } {
  const ct = contentType.toLowerCase();
  if (ct.includes("application/x-www-form-urlencoded")) return { ok: true, body: Object.fromEntries(new URLSearchParams(raw)) };
  if (ct === "" || ct.includes("json") || ct.includes("text/plain")) {
    if (!raw.trim()) return { ok: true, body: {} };
    try { return { ok: true, body: JSON.parse(raw) }; } catch { return { ok: false, reply: { status: 400, body: { code: "invalid_json", message: "the request body is not valid JSON" } } }; }
  }
  return { ok: false, reply: { status: 415, body: { code: "unsupported_media_type", message: "send application/json or application/x-www-form-urlencoded" } } };
}

async function readBody(req: IncomingMessage, max: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The HTTP surface of relay mode (the action registry's HTTP bindings):
 *   POST /v1/ingest/:source     intake.submit
 *   POST /v1/validate/:source   intake.validate (dry run: route and delivery preview, nothing stored or sent)
 *   GET  /v1/doctor             doctor.run (admin key; ?write=1 also runs write probes)
 *   GET  /v1/jobs               admin: queue and parked jobs; POST /v1/jobs/:id/retry is job.retry
 *   POST /v1/leads/:id/messages/:step  admin: message.send through the send gate; GET /v1/leads/:id/messages lists the steps
 *   POST /v1/chat                     web chat for the person who just sent a form (the token intake gave their page)
 *   POST /v1/outcomes/:source         a CRM webhook or CSV of results (the source's own key or signature)
 *   POST /v1/webhooks/sms/inbound      the carrier's inbound texts (the messaging adapter verifies the signature)
 *   GET|POST /v1/unsubscribe/:token    one-click email unsubscribe (signed link)
 *   GET  /healthz, /readyz
 */
export function createHttpServer(engine: Engine): Server {
  const cfg = engine.loaded.config.server;
  const origins = cfg.corsOrigins;

  const send = (res: ServerResponse, r: Reply, cors?: string) => {
    res.writeHead(r.status, { "content-type": "application/json", ...(cors ? { "access-control-allow-origin": cors, vary: "origin" } : {}), ...r.headers });
    res.end(JSON.stringify(r.body));
  };

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const origin = req.headers.origin;
      const cors = origin && (origins.includes("*") || origins.includes(origin)) ? (origins.includes("*") ? "*" : origin) : undefined;
      const path = url.pathname;

      if (req.method === "OPTIONS" && path.startsWith("/v1/")) {
        res.writeHead(204, { ...(cors ? { "access-control-allow-origin": cors, "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,authorization,x-api-key,idempotency-key,cf-turnstile-response", "access-control-max-age": "600", vary: "origin" } : {}) });
        return void res.end();
      }
      if (req.method === "GET" && path === "/healthz") return send(res, { status: 200, body: { ok: true } });
      if (req.method === "GET" && path === "/readyz") {
        const ready = !engine.draining;
        return send(res, { status: ready ? 200 : 503, body: { ready, draining: engine.draining, pending: engine.runner.pending } });
      }

      const headers = new Headers(Object.entries(req.headers).flatMap(([k, v]) => (v === undefined ? [] : [[k, Array.isArray(v) ? v.join(",") : v] as [string, string]])));
      const ipHeader = cfg.trustProxyHeader ? headers.get(cfg.trustProxyHeader) : null;
      const ip = ipHeader?.split(",")[0]?.trim() || req.socket.remoteAddress || null;

      if (path === "/v1/doctor" || path.startsWith("/v1/jobs")) {
        if (!engine.adminAuthorized(headers)) return send(res, { status: 401, body: { code: "unauthorized", message: "admin key required" } }, cors);
        if (path === "/v1/doctor" && req.method === "GET") return send(res, { status: 200, body: { ...(await engine.doctor({ write: url.searchParams.get("write") === "1" })) } }, cors);
        if (path === "/v1/jobs" && req.method === "GET") return send(res, { status: 200, body: { jobs: await engine.jobs(url.searchParams.get("state") ?? undefined) } }, cors);
        const m = /^\/v1\/jobs\/([^/]+)\/retry$/.exec(path);
        if (m && req.method === "POST") {
          const j = await engine.retryJob(m[1]!);
          return send(res, j ? { status: 202, body: { id: j.id, status: j.status } } : { status: 404, body: { code: "not_found", message: "no parked job with that id" } }, cors);
        }
      }

      if (path === "/v1/webhooks/sms/inbound" && req.method === "POST") {
        const raw = await readBody(req, cfg.maxBodyBytes ?? MAX_DEFAULT);
        if (raw === null) return send(res, { status: 413, body: { code: "payload_too_large", message: "body too large" } });
        const base = engine.loaded.config.messaging?.publicBaseUrl;
        // The URL the carrier signed: the configured public origin (behind a proxy), else what this request says.
        const full = base ? `${base.replace(/\/$/, "")}${req.url ?? path}` : `${headers.get("x-forwarded-proto") ?? "http"}://${headers.get("host") ?? "localhost"}${req.url ?? path}`;
        const r = await engine.inboundSms({ url: full, headers: Object.fromEntries([...headers.entries()]), rawBody: raw });
        res.writeHead(r.status, { "content-type": r.contentType });
        return void res.end(r.body);
      }
      const oc = /^\/v1\/outcomes\/([a-z][a-z0-9_-]{0,62})$/.exec(path);
      if (oc && req.method === "POST") {
        const raw = await readBody(req, cfg.maxBodyBytes ?? MAX_DEFAULT);
        if (raw === null) return send(res, { status: 413, body: { code: "payload_too_large", message: "body too large" } }, cors);
        return send(res, await engine.ingestOutcomes(oc[1]!, { rawBody: raw, contentType: headers.get("content-type") ?? "", headers }), cors);
      }
      const un = /^\/v1\/unsubscribe\/([A-Za-z0-9._-]+)$/.exec(path);
      if (un && (req.method === "GET" || req.method === "POST")) {
        const ok = await engine.unsubscribe(un[1]!);
        res.writeHead(ok ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
        return void res.end(ok ? "<!doctype html><title>Unsubscribed</title><p>You have been unsubscribed and will not receive more email from us.</p>" : "<!doctype html><title>Not found</title><p>This unsubscribe link is not valid.</p>");
      }
      const lm = /^\/v1\/leads\/([0-9a-f-]{36})\/messages(?:\/([a-z0-9:_-]{1,80}))?$/i.exec(path);
      if (lm) {
        if (!engine.adminAuthorized(headers)) return send(res, { status: 401, body: { code: "unauthorized", message: "admin key required" } }, cors);
        if (!engine.messaging) return send(res, { status: 404, body: { code: "not_found", message: "messaging is not configured" } }, cors);
        if (req.method === "GET" && !lm[2]) {
          const list = await engine.messages(lm[1]!);
          return send(res, list ? { status: 200, body: { messages: list } } : { status: 404, body: { code: "not_found", message: "no such lead" } }, cors);
        }
        if (req.method === "POST" && lm[2]) {
          const raw = await readBody(req, cfg.maxBodyBytes ?? MAX_DEFAULT);
          if (raw === null) return send(res, { status: 413, body: { code: "payload_too_large", message: "body too large" } }, cors);
          const parsed = parseBody(raw, "application/json");
          if (!parsed.ok) return send(res, parsed.reply, cors);
          const b = parsed.body as { channel?: string; template?: string; text?: string; data?: Record<string, unknown> };
          if (b.channel !== "sms" && b.channel !== "email" && b.channel !== "call") return send(res, { status: 422, body: { code: "validation_failed", message: "channel must be sms, email or call" } }, cors);
          if (!b.template && !b.text) return send(res, { status: 422, body: { code: "validation_failed", message: "send a template or a text" } }, cors);
          const r = await engine.sendMessage(lm[1]!, { step: lm[2], channel: b.channel, template: b.template ?? "custom", ...(b.text ? { text: b.text } : {}), ...(b.data ? { data: b.data } : {}) });
          if (r.status === "not_found") return send(res, { status: 404, body: { code: "not_found", message: "no such lead" } }, cors);
          if (r.status === "conflict") return send(res, { status: 409, body: { code: "conflict", message: r.message } }, cors);
          return send(res, { status: r.gate.status === "blocked" ? 200 : 202, body: { id: r.id, status: r.gate.status === "pending" ? "queued" : r.gate.status, ...(r.gate.reason ? { reason: r.gate.reason } : {}), ...(r.gate.deferUntil ? { deferUntil: new Date(r.gate.deferUntil).toISOString() } : {}) } }, cors);
        }
      }

      // ---- actions and MCP, generated from one registry (admin key: an operator; agent key: an agent) ----
      if (path === "/mcp" || path === "/v1/actions" || path.startsWith("/v1/actions/")) {
        const caller = engine.callerOf(headers);
        if (!caller) return send(res, { status: 401, body: { code: "unauthorized", message: "admin or agent key required" } }, cors);
        if (path === "/v1/actions" && req.method === "GET") return send(res, { status: 200, body: { actions: tools(caller).map((t) => ({ name: t.name.replace("_", "."), summary: t.description, input: t.inputSchema, readOnly: t.annotations.readOnlyHint })) } }, cors);
        if (req.method !== "POST") return send(res, { status: 405, body: { code: "method_not_allowed", message: "method not allowed" } }, cors);
        const raw = await readBody(req, cfg.maxBodyBytes ?? MAX_DEFAULT);
        if (raw === null) return send(res, { status: 413, body: { code: "payload_too_large", message: "body too large" } }, cors);
        let body: unknown = {};
        if (raw.length) {
          const parsed = parseBody(raw, "application/json");
          if (!parsed.ok) return send(res, parsed.reply, cors);
          body = parsed.body;
        }
        if (path === "/mcp") {
          const batch = Array.isArray(body);
          const msgs: unknown[] = Array.isArray(body) ? body : [body];
          const outs = (await Promise.all(msgs.map((m) => handleRpc(engine, caller, m as never)))).filter((o) => o !== undefined);
          if (!outs.length) { res.writeHead(202, cors ? { "access-control-allow-origin": cors } : {}); res.end(); return; }
          return send(res, { status: 200, body: (batch ? outs : outs[0]) as never }, cors);
        }
        const name = path.slice("/v1/actions/".length);
        return send(res, await invoke(engine, name, body, caller), cors);
      }

      // ---- proposals: campaign changes with replay (admin key, engine mode) ----
      const pr = /^\/v1\/proposals(?:\/([0-9a-f-]{36})(?:\/(impact|decision|apply))?)?$/i.exec(path);
      if (pr) {
        if (!engine.adminAuthorized(headers)) return send(res, { status: 401, body: { code: "unauthorized", message: "admin key required" } }, cors);
        if (!engine.proposals) return send(res, { status: 404, body: { code: "not_found", message: "proposals need engine mode" } }, cors);
        let body: Record<string, unknown> = {};
        if (req.method === "POST") {
          const raw = await readBody(req, cfg.maxBodyBytes ?? MAX_DEFAULT);
          if (raw === null) return send(res, { status: 413, body: { code: "payload_too_large", message: "body too large" } }, cors);
          if (raw.length) {
            const parsed = parseBody(raw, "application/json");
            if (!parsed.ok) return send(res, parsed.reply, cors);
            body = parsed.body as Record<string, unknown>;
          }
        }
        const [, pid, sub] = pr;
        const m = req.method;
        if (!pid && m === "POST") return send(res, await engine.proposeChange(body as never), cors);
        if (!pid && m === "GET") return send(res, await engine.proposalList(url.searchParams.get("tenant") ?? undefined, url.searchParams.get("status") ?? undefined), cors);
        if (pid && !sub && m === "GET") return send(res, await engine.proposalGet(pid), cors);
        if (pid && sub === "impact" && m === "POST") return send(res, await engine.proposalReplay(pid, typeof body.windowDays === "number" ? body.windowDays : undefined), cors);
        if (pid && sub === "decision" && m === "POST") return send(res, await engine.proposalDecide(pid, body as never), cors);
        if (pid && sub === "apply" && m === "POST") return send(res, await engine.proposalApply(pid), cors);
        return send(res, { status: 405, body: { code: "method_not_allowed", message: "method not allowed" } }, cors);
      }

      // ---- booking: slots, bookings, outside calendar sync (admin key, engine mode with `booking`) ----
      const bk = /^\/v1\/(leads\/[0-9a-f-]{36}\/(?:slots|bookings)|bookings\/[0-9a-f-]{36}\/(?:cancel|reschedule)|calendars\/[a-z0-9][a-z0-9_-]{0,63}\/sync)$/i.exec(path);
      if (bk) {
        if (!engine.adminAuthorized(headers)) return send(res, { status: 401, body: { code: "unauthorized", message: "admin key required" } }, cors);
        if (!engine.booking) return send(res, { status: 404, body: { code: "not_found", message: "booking is not configured" } }, cors);
        let body: Record<string, unknown> = {};
        if (req.method === "POST") {
          const raw = await readBody(req, cfg.maxBodyBytes ?? MAX_DEFAULT);
          if (raw === null) return send(res, { status: 413, body: { code: "payload_too_large", message: "body too large" } }, cors);
          if (raw.length) {
            const parsed = parseBody(raw, "application/json");
            if (!parsed.ok) return send(res, parsed.reply, cors);
            body = parsed.body as Record<string, unknown>;
          }
        }
        const parts = path.split("/").slice(2);
        const sq = url.searchParams;
        const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
        if (parts[0] === "leads" && parts[2] === "slots" && req.method === "GET") return send(res, await engine.slots(parts[1]!, { calendarId: sq.get("calendarId") ?? undefined, service: sq.get("service") ?? undefined, from: sq.get("from") ?? undefined, limit: sq.has("limit") ? Number(sq.get("limit")) : undefined }), cors);
        if (parts[0] === "leads" && parts[2] === "bookings" && req.method === "POST") return send(res, await engine.bookLead(parts[1]!, { ...(str(body.start) ? { start: str(body.start)! } : {}), ...(str(body.end) ? { end: str(body.end)! } : {}), ...(str(body.calendarId) ? { calendarId: str(body.calendarId)! } : {}), ...(str(body.service) ? { service: str(body.service)! } : {}), ...(str(body.notes) ? { notes: str(body.notes)! } : {}) }), cors);
        if (parts[0] === "leads" && parts[2] === "bookings" && req.method === "GET") return send(res, await engine.bookings(parts[1]!), cors);
        if (parts[0] === "bookings" && parts[2] === "cancel" && req.method === "POST") return send(res, await engine.cancelBooking(parts[1]!, str(body.reason) ?? "cancelled"), cors);
        if (parts[0] === "bookings" && parts[2] === "reschedule" && req.method === "POST") return send(res, await engine.rescheduleBooking(parts[1]!, str(body.start) ? { start: str(body.start)! } : {}), cors);
        if (parts[0] === "calendars" && req.method === "POST") return send(res, await engine.syncBooking(parts[1]!), cors);
        return send(res, { status: 405, body: { code: "method_not_allowed", message: "method not allowed" } }, cors);
      }

      // ---- work: hand-offs, tasks, escalations, sequences (admin key, engine mode with `engagement`) ----
      const wk = /^\/v1\/(leads\/[0-9a-f-]{36}\/(handoffs?|enrollments(?:\/[0-9a-f-]{36}\/stop)?|tasks\/complete)|handoffs(?:\/[0-9a-f-]{36}\/(?:take|oncall|release))?|tasks(?:\/[0-9a-f-]{36}\/complete)?|escalations)$/i.exec(path);
      if (wk) {
        if (!engine.adminAuthorized(headers)) return send(res, { status: 401, body: { code: "unauthorized", message: "admin key required" } }, cors);
        if (!engine.work) return send(res, { status: 404, body: { code: "not_found", message: "engagement is not configured" } }, cors);
        let body: Record<string, unknown> = {};
        if (req.method === "POST") {
          const raw = await readBody(req, cfg.maxBodyBytes ?? MAX_DEFAULT);
          if (raw === null) return send(res, { status: 413, body: { code: "payload_too_large", message: "body too large" } }, cors);
          if (raw.length) {
            const parsed = parseBody(raw, "application/json");
            if (!parsed.ok) return send(res, parsed.reply, cors);
            body = parsed.body as Record<string, unknown>;
          }
        }
        const q = url.searchParams;
        const parts = path.split("/").slice(2); // after /v1
        const m = req.method;
        if (parts[0] === "leads") {
          const leadId = parts[1]!;
          if (parts[2] === "handoffs" && m === "POST") return send(res, await engine.openHandoff(leadId, body as never), cors);
          if (parts[2] === "handoff" && m === "GET") return send(res, await engine.leadHandoff(leadId), cors);
          if (parts[2] === "tasks" && m === "POST") return send(res, await engine.completeLeadTasks(leadId, String(body.reason ?? "")), cors);
          if (parts[2] === "enrollments" && m === "POST" && !parts[3]) return send(res, await engine.enroll(leadId, body as never), cors);
          if (parts[2] === "enrollments" && m === "GET" && !parts[3]) return send(res, await engine.enrollments(leadId), cors);
          if (parts[2] === "enrollments" && m === "POST" && parts[4] === "stop") return send(res, await engine.stopEnrollment(leadId, parts[3]!, String(body.reason ?? "lead_closed")), cors);
        } else if (parts[0] === "handoffs") {
          if (!parts[1] && m === "GET") return send(res, await engine.handoffs(q.get("tenant") ?? undefined, q.get("status")?.split(","), Number(q.get("limit") ?? 50)), cors);
          if (parts[1] && m === "POST") return send(res, await engine.changeHandoff(parts[1], parts[2] as "take" | "oncall" | "release", body.actor), cors);
        } else if (parts[0] === "tasks") {
          if (!parts[1] && m === "GET") return send(res, await engine.tasks(q.get("tenant") ?? undefined, { ...(q.get("status") ? { status: q.get("status")! } : {}), ...(q.get("lead") ? { leadId: q.get("lead")! } : {}), ...(q.get("assignee") ? { assignee: q.get("assignee")! } : {}), limit: Number(q.get("limit") ?? 50) }), cors);
          if (parts[1] && m === "POST") return send(res, await engine.completeTask(parts[1]), cors);
        } else if (parts[0] === "escalations" && m === "GET") {
          return send(res, await engine.escalations(q.get("tenant") ?? undefined, q.get("open") === "1"), cors);
        }
        return send(res, { status: 405, body: { code: "method_not_allowed", message: "method not allowed" } }, cors);
      }

      if (path === "/v1/chat" && req.method === "POST") {
        const raw = await readBody(req, 8_192);
        if (raw === null) return send(res, { status: 413, body: { code: "payload_too_large", message: "body too large" } }, cors);
        const parsed = parseBody(raw, "application/json");
        if (!parsed.ok) return send(res, parsed.reply, cors);
        return send(res, await engine.chatMessage((parsed.body ?? {}) as Record<string, unknown>), cors);
      }

      const m = /^\/v1\/(ingest|validate)\/([a-z][a-z0-9_-]*)$/.exec(path);
      if (m && req.method === "POST") {
        const raw = await readBody(req, cfg.maxBodyBytes ?? MAX_DEFAULT);
        if (raw === null) return send(res, { status: 413, body: { code: "payload_too_large", message: `body exceeds ${cfg.maxBodyBytes} bytes` } }, cors);
        const parsed = parseBody(raw, req.headers["content-type"] ?? "");
        if (!parsed.ok) return send(res, parsed.reply, cors);
        const reply = await engine.ingest(m[2]!, { rawBody: raw, body: parsed.body, headers, ip, dryRun: m[1] === "validate" }, headers.get("idempotency-key") ?? undefined);
        return send(res, reply, cors);
      }
      return send(res, { status: 404, body: { code: "not_found", message: "no such route" } }, cors);
    } catch (e) {
      process.stderr.write(`${JSON.stringify({ level: "error", msg: "http.unhandled", error: (e as Error).message })}\n`);
      send(res, { status: 500, body: { code: "internal_error", message: "internal error" } });
    }
  });
}
