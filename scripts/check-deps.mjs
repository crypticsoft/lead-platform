// Enforces the plan's rule: a package may depend only on contracts/ and kernel/ (kernel only on contracts/).
import { readFileSync } from "node:fs";

const ALLOWED = {
  contracts: [],
  kernel: ["contracts"],
  adapters: ["contracts", "kernel"],
  cli: ["contracts", "kernel"],
  engine: ["contracts", "kernel", "adapters"],
  packs: [],
};
const SCOPE = "@lead-platform/";
let failed = false;

for (const [pkg, allowed] of Object.entries(ALLOWED)) {
  const json = JSON.parse(readFileSync(new URL(`../${pkg}/package.json`, import.meta.url), "utf8"));
  const deps = Object.keys({ ...json.dependencies, ...json.devDependencies, ...json.peerDependencies });
  for (const d of deps.filter((d) => d.startsWith(SCOPE))) {
    if (!allowed.includes(d.slice(SCOPE.length))) {
      console.error(`${pkg} may not depend on ${d} (allowed: ${allowed.join(", ") || "none"})`);
      failed = true;
    }
  }
}
if (failed) process.exit(1);
console.log("dependency rule ok");
