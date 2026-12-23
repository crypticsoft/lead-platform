// Pure decision functions only: no I/O, no clock reads, no randomness.
// Built: validate, checkConsent, heuristics, enrichClamp, allowedUses, planDeliveries, nextAttempt, send gate, zones, sequence steps, SLA ladder, slots, replay, planReply.
// Planned: fold.
export * from "./facts.js";
export * from "./condition.js";
export * from "./spec.js";
export * from "./qualify.js";
export * from "./campaign/facts.js";
export * from "./campaign/compile.js";
export * from "./campaign/validate.js";
export * from "./campaign/score.js";
export * from "./campaign/route.js";
export * from "./campaign/enrich.js";
export * from "./campaign/pipeline.js";
export * from "./campaign/replay.js";
export * from "./retry.js";
export * from "./allowed-uses.js";
export * from "./replay.js";
export * from "./redact.js";
export * from "./reply.js";
export * from "./send-gate.js";
export * from "./sequence.js";
export * from "./slots.js";
export * from "./sla.js";
export * from "./zones.js";
export * from "./messaging.js";
export * from "./leadflow.js";
