/**
 * Standard Schema is the canonical contract at every boundary: campaign definitions,
 * form payloads, enrichment outputs and WebMCP tool I/O. Everything downstream of this
 * file depends on `StandardSchemaV1`, never on Zod directly, so a campaign can ship a
 * Valibot/ArkType/hand-rolled schema and the pipeline, tools and server keep working.
 */
import type { StandardSchemaV1 } from '@standard-schema/spec';

export type { StandardSchemaV1 };
export type InferOut<S extends StandardSchemaV1> = StandardSchemaV1.InferOutput<S>;
export type InferIn<S extends StandardSchemaV1> = StandardSchemaV1.InferInput<S>;

export interface NormalizedIssue {
  /** Dot path, e.g. `fields.email` or `consent.contact.granted`. */
  path: string;
  message: string;
  /** Vendor issue code when the validator exposes one (Zod does). */
  code?: string;
}

export type ValidationOutcome<T> = { ok: true; value: T } | { ok: false; issues: NormalizedIssue[] };

/** Vendor-neutral validate: works with any Standard Schema v1 implementation. */
export async function validateStandard<S extends StandardSchemaV1>(
  schema: S,
  input: unknown,
): Promise<ValidationOutcome<InferOut<S>>> {
  let result = schema['~standard'].validate(input);
  if (result instanceof Promise) result = await result;
  if (result.issues) return { ok: false, issues: result.issues.map(normalizeIssue) };
  return { ok: true, value: result.value as InferOut<S> };
}

export function normalizeIssue(issue: StandardSchemaV1.Issue): NormalizedIssue {
  const path = (issue.path ?? [])
    .map((seg) => (typeof seg === 'object' && seg !== null ? seg.key : seg))
    .map(String)
    .join('.');
  const code = (issue as { code?: unknown }).code;
  return { path, message: issue.message, ...(typeof code === 'string' ? { code } : {}) };
}

/** Build a Standard Schema from a plain function: proves adapters are validator-agnostic. */
export function defineStandardSchema<T>(
  vendor: string,
  validate: (value: unknown) => { value: T } | { issues: { message: string; path?: PropertyKey[] }[] },
): StandardSchemaV1<unknown, T> {
  return {
    '~standard': {
      version: 1,
      vendor,
      validate: (value) => {
        const r = validate(value);
        return 'issues' in r ? { issues: r.issues } : { value: r.value };
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Error mapping: one issue list, two audiences.
// ---------------------------------------------------------------------------

export interface FieldMessageLookup {
  label(fieldKey: string): string | undefined;
}

/** UI audience: `{ email: ["Enter a valid email address."] }`, keyed by form control name. */
export function toFieldErrors(
  issues: readonly NormalizedIssue[],
  lookup?: FieldMessageLookup,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const issue of issues) {
    const key = controlNameFor(issue.path);
    const label = lookup?.label(key.replace(/^consent\./, ''));
    (out[key] ??= []).push(humanize(issue, label));
  }
  return out;
}

/** `fields.email` -> `email`; `consent.contact.granted` -> `consent.contact`; `meta.x` stays. */
export function controlNameFor(path: string): string {
  if (path.startsWith('fields.')) return path.split('.')[1] ?? path;
  if (path.startsWith('consent.')) return path.split('.').slice(0, 2).join('.');
  return path || '_form';
}

function humanize(issue: NormalizedIssue, label?: string): string {
  const name = label ?? 'This field';
  switch (issue.code) {
    case 'invalid_type':
      return /undefined|received undefined/i.test(issue.message) || /required/i.test(issue.message)
        ? `${name} is required.`
        : `${name} has the wrong format.`;
    case 'invalid_value':
      return issue.path.startsWith('consent.') ? 'You must agree to continue.' : `Choose a valid option for ${name}.`;
    case 'too_small':
      return `${name} is too short or too low.`;
    case 'too_big':
      return `${name} is too long or too high.`;
    case 'invalid_format':
      return `${name} is not valid.`;
    default:
      return issue.message;
  }
}

/** Agent audience: structured, machine-actionable, no PII echo. */
export interface AgentDiagnostics {
  ok: false;
  errorCount: number;
  errors: { path: string; code: string; message: string }[];
  hint: string;
}

export function toAgentDiagnostics(issues: readonly NormalizedIssue[]): AgentDiagnostics {
  return {
    ok: false,
    errorCount: issues.length,
    // Messages come from the validator, never from user input, so they are safe to return.
    errors: issues.map((i) => ({ path: i.path, code: i.code ?? 'invalid', message: i.message })),
    hint: 'Fix the listed paths and call lead_validate again. Call lead_describe_campaign for the input JSON Schema.',
  };
}
