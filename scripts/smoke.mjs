// End-to-end check of a fresh install: start the quickstart engine on a free port with an in-memory database,
// send a lead, mark it won, read it back, stop. Exits 0 when every step passed. Needs `pnpm build` first.
import { spawn } from "node:child_process";

const server = spawn(process.execPath, ["engine/dist/main.js", "serve", "--config", "examples/quickstart/engine.yaml"], {
  env: {
    PATH: process.env.PATH,
    PORT: "0",
    LP_DATABASE_URL: "pglite://memory",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stderr.on("data", (d) => (log += d));

const port = new Promise((resolve, reject) => {
  server.stdout.on("data", (d) => {
    log += d;
    const m = /"msg":"server\.started","port":(\d+)/.exec(log);
    if (m) resolve(Number(m[1]));
  });
  server.on("exit", (code) => reject(new Error(`server exited with code ${code}`)));
  setTimeout(() => reject(new Error("server did not start within 60s")), 60_000).unref();
});

async function main() {
  const base = `http://127.0.0.1:${await port}`;
  const call = async (path, key, body) => {
    const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify(body) });
    const json = await r.json();
    if (!r.ok) throw new Error(`${path} -> ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const lead = await call("/v1/ingest/website", "local-dev-web-key", {
    first_name: "Sam", phone: "+15125550142", zip: "78704", service: "ac_repair",
    urgency: "emergency", homeowner: true, consent_sms_calls: "tcpa-2026-03",
  });
  console.log(`ok  lead accepted: tier=${lead.tier} score=${lead.score} route=${lead.route}`);
  const outcome = await call("/v1/actions/outcome.record", "local-dev-admin-key", { lead: lead.leadId, kind: "won", valueCents: 450000 });
  console.log(`ok  outcome ${outcome.status}: won, 450000 cents`);
  const ledger = await call("/v1/actions/quality.ledger", "local-dev-admin-key", { by: "source" });
  if (!ledger.rows.length) throw new Error("quality.ledger returned no rows");
  console.log(`ok  quality.ledger: ${JSON.stringify(ledger.rows[0])}`);
}

try {
  await main();
  console.log("smoke test passed");
} catch (e) {
  console.error(`smoke test failed: ${e.message}\n${log}`);
  process.exitCode = 1;
} finally {
  server.kill("SIGTERM");
}
