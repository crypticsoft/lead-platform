import { readFileSync } from "node:fs";
import { conformanceCases } from "./cases.js";
import { lgas } from "./drivers/lgas.js";

// The reference engine runs outside this repo. Point CONFORMANCE_LGAS at a JSON file
// {"url","key","relayKey","campaignId"} for a seeded, running core; without it these are skipped. See README.md.
const file = process.env.CONFORMANCE_LGAS;
const target = file ? JSON.parse(readFileSync(file, "utf8")) : undefined;
conformanceCases("lgas (reference)", () => lgas(target), !target);
