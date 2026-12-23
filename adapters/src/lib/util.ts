export const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Read a dot path ("a.b.0.c"). A leading "$." is allowed. */
export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const p of path.replace(/^\$\.?/, "").split(".").filter(Boolean)) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

export const maskEmail = (v: unknown) => (typeof v === "string" ? v.replace(/^(.).*(@.*)$/, "$1***$2") : v);
export const maskPhone = (v: unknown) => (typeof v === "string" ? v.replace(/\d(?=\d{2})/g, "*") : v);
