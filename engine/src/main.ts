#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { Engine } from "./engine.js";
import { createHttpServer } from "./server.js";

const usage = `lead-platform-engine <command> --config <file>
  serve    start relay mode (HTTP intake + delivery runner)
  check    validate the config, plugins and campaigns, then exit
  doctor   run every adapter probe [--write to include probes that touch outside systems]`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const ci = rest.indexOf("--config");
  const path = ci >= 0 ? rest[ci + 1] : process.env.LEAD_PLATFORM_CONFIG;
  if (!cmd || !path) { process.stderr.write(`${usage}\n`); return 2; }
  const engine = await Engine.create(loadConfig(path));

  if (cmd === "check") { process.stdout.write(`config ok: ${engine.campaigns.size} campaign(s), ${Object.keys(engine.loaded.config.sources).length} source(s), ${Object.keys(engine.loaded.config.destinations).length} destination(s)\n`); return 0; }
  if (cmd === "doctor") {
    const r = await engine.doctor({ write: rest.includes("--write") });
    for (const c of r.checks) process.stdout.write(`${c.skipped ? "skip" : c.green ? " ok " : "FAIL"}  ${c.scope}  ${c.probe}${c.detail ? `  ${c.detail}` : ""}\n`);
    return r.green ? 0 : 1;
  }
  if (cmd !== "serve") { process.stderr.write(`${usage}\n`); return 2; }

  const { server: s } = engine.loaded.config;
  const http = createHttpServer(engine);
  await new Promise<void>((r) => http.listen(s.port, s.host, r));
  engine.start();
  const port = (http.address() as { port: number }).port;
  process.stdout.write(`${JSON.stringify({ level: "info", time: new Date().toISOString(), msg: "server.started", port })}\n`);

  return new Promise<number>((resolve) => {
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      http.close();
      const r = await engine.shutdown();
      process.stdout.write(`${JSON.stringify({ level: "info", time: new Date().toISOString(), msg: "server.stopped", undelivered: r.undelivered, spooled: r.spooled })}\n`);
      resolve(0);
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  });
}

main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { process.stderr.write(`${(e as Error).message}\n`); process.exit(1); });
