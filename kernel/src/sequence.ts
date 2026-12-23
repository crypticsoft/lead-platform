import type { SequenceDef, SequenceStep } from "@lead-platform/contracts";

const DURATION = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/;

/** ISO 8601 duration (days, hours, minutes) in milliseconds. */
export function parseDuration(iso: string): number {
  const m = DURATION.exec(iso);
  if (!m || iso === "P" || iso.endsWith("T")) throw new Error(`invalid duration "${iso}"`);
  return (Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * 60_000;
}

export type Anchors = Partial<Record<"appointment.start", string>>;

/** When one step is due: a delay from `fromMs`, or an offset before an anchor. Anchored steps need their anchor. */
export function stepDueAt(step: SequenceStep, fromMs: number, anchors: Anchors = {}): { at: number; anchored: boolean } {
  if ("after" in step.wait) return { at: fromMs + parseDuration(step.wait.after), anchored: false };
  const raw = anchors[step.wait.anchor];
  const t = raw ? Date.parse(raw) : NaN;
  if (Number.isNaN(t)) throw new Error(`sequence step ${step.id} needs anchor ${step.wait.anchor}`);
  return { at: t - parseDuration(step.wait.before), anchored: true };
}

export interface NextStep {
  /** Steps passed over because their anchored time had already gone by: a day-before reminder is wrong an hour before. */
  skipped: number[];
  /** The step to run and when; none means the sequence is complete. */
  next: { index: number; at: number } | null;
}

/**
 * The first step at or after `from` that should still run, and when. `after` delays count from `cursorMs` (the previous
 * step, or the enrollment), and are never skipped, only run late. An anchored step whose time is already past is skipped,
 * and the delay for the step after it counts from `cursorMs` too.
 */
export function nextSequenceStep(def: SequenceDef, from: number, cursorMs: number, nowMs: number, anchors: Anchors = {}): NextStep {
  const skipped: number[] = [];
  for (let i = from; i < def.steps.length; i++) {
    const { at, anchored } = stepDueAt(def.steps[i]!, cursorMs, anchors);
    if (anchored && at <= nowMs) { skipped.push(i); continue; }
    return { skipped, next: { index: i, at } };
  }
  return { skipped, next: null };
}

/** Does this stop reason end this sequence? */
export const stopsSequence = (def: SequenceDef, reason: string): boolean => (def.stopOn as string[]).includes(reason);

/** `key@version` */
export const sequenceRef = (def: Pick<SequenceDef, "key" | "version">) => `${def.key}@${def.version}`;
