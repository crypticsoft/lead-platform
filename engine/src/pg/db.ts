/**
 * The only database surface the engine uses: run SQL in a transaction, as the owner (workers, migrations) or as one
 * tenant (every request path). `tenantTx` drops to the `lp_app` role and sets `app.tenant_id`, so row-level security
 * does the isolation: a query that forgets a WHERE clause still cannot see another tenant's rows.
 */
export type Row = Record<string, unknown>;
export interface Sql {
  query<T = Row>(text: string, params?: unknown[]): Promise<T[]>;
  /** Several statements, no parameters (migrations). */
  exec(text: string): Promise<void>;
}
export interface Db {
  tx<T>(fn: (q: Sql) => Promise<T>): Promise<T>;
  tenantTx<T>(tenantId: string, fn: (q: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function withTenant(tx: <T>(fn: (q: Sql) => Promise<T>) => Promise<T>) {
  return <T>(tenantId: string, fn: (q: Sql) => Promise<T>): Promise<T> => {
    if (!UUID.test(tenantId)) throw new Error("tenant id must be a uuid");
    return tx(async (q) => {
      await q.exec("SET LOCAL ROLE lp_app");
      await q.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      return fn(q);
    });
  };
}

/** Production driver: postgres.js over a connection string. The connecting role must be a member of `lp_app`. */
export async function connectPostgres(url: string): Promise<Db> {
  const { default: postgres } = await import("postgres");
  const sql = postgres(url, { max: 10, onnotice: () => {} });
  const tx: Db["tx"] = (fn) =>
    sql.begin((t) => fn({ query: async (text, params) => (await t.unsafe(text, (params ?? []) as never[])) as never, exec: async (text) => void (await t.unsafe(text)) })) as never;
  return { tx, tenantTx: withTenant(tx), close: () => sql.end() };
}

/** In-process Postgres (PGlite) for tests and for trying the engine with nothing installed. */
export async function connectPglite(dataDir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  if (dataDir) (await import("node:fs")).mkdirSync((await import("node:path")).dirname(dataDir), { recursive: true });
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;
  const tx: Db["tx"] = (fn) =>
    pg.transaction((t) => fn({ query: async (text, params) => (await t.query(text, params as never[])).rows as never, exec: async (text) => void (await t.exec(text)) }));
  return { tx, tenantTx: withTenant(tx), close: () => pg.close() };
}
