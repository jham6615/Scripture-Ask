// An in-memory stand-in for the slice of supabase-js the Edge Functions use on public.entitlements,
// shared by the tests in this folder.

export type Row = Record<string, unknown> & { user_id: string; source: string };
export type Op = 'select' | 'upsert' | 'update';

/** Minimal stand-in for supabase-js: thenable builders resolving to { data, error }, never throwing. */
export class FakeDb {
  rows: Row[] = [];
  users: Set<string>;
  failures: Partial<Record<Op, { code?: string; message: string }[]>> = {};
  writes = 0;

  /** `users` are the ids that exist in auth.users; writing any other id fails with a foreign-key error. */
  constructor(users: string[] = []) {
    this.users = new Set(users);
  }

  fail(op: Op, error: { code?: string; message: string }) {
    (this.failures[op] ??= []).push(error);
  }

  row(userId: string, source = 'apple') {
    return this.rows.find((r) => r.user_id === userId && r.source === source);
  }

  private nextFailure(op: Op) {
    return this.failures[op]?.shift() ?? null;
  }

  from(_table: 'entitlements') {
    // deno-lint-ignore no-this-alias
    const db = this;
    const filters: ((r: Row) => boolean)[] = [];
    type Run = () => { error: { code?: string; message: string } | null; rows: Row[] };
    /**
     * A builder that runs when awaited. Like supabase-js, data is null unless .select(cols) asked for
     * rows: then it is the rows read or written (for an insert that ignored duplicates, only the rows
     * actually inserted), [] when there are none.
     */
    const chain = (run: Run, returning: string[] | null = null) => {
      const builder = {
        eq(col: string, val: unknown) {
          filters.push((r) => r[col] === val);
          return builder;
        },
        in(col: string, vals: unknown[]) {
          filters.push((r) => vals.includes(r[col]));
          return builder;
        },
        /** Timestamp "less than", like Postgres: a null never matches. */
        lt(col: string, val: string) {
          filters.push((r) => typeof r[col] === 'string' && Date.parse(r[col] as string) < Date.parse(val));
          return builder;
        },
        select(cols: string) {
          returning = cols.split(',').map((c) => c.trim());
          return builder;
        },
        then(resolve: (v: unknown) => void) {
          const { error, rows } = run();
          if (error) return resolve({ data: null, error });
          const keys = returning;
          resolve({ data: keys ? rows.map((r) => Object.fromEntries(keys.map((k) => [k, r[k] ?? null]))) : null, error: null });
        },
      };
      return builder;
    };
    const matches = () => db.rows.filter((r) => filters.every((f) => f(r)));
    return {
      select(cols: string) {
        return chain(() => ({ error: db.nextFailure('select'), rows: matches() })).select(cols);
      },
      upsert(value: Row | Row[], opts: { onConflict?: string; ignoreDuplicates?: boolean } = {}) {
        return chain(() => {
          const error = db.nextFailure('upsert');
          if (error) return { error, rows: [] };
          // Like Postgres: ON CONFLICT must name the table's key, (user_id, source).
          const target = (opts.onConflict ?? '').split(',').map((c) => c.trim()).sort().join(',');
          if (target !== 'source,user_id') {
            return {
              error: { code: '42P10', message: 'no unique or exclusion constraint matching the ON CONFLICT specification' },
              rows: [],
            };
          }
          const list = Array.isArray(value) ? value : [value];
          if (list.some((r) => !db.users.has(r.user_id))) {
            return { error: { code: '23503', message: 'violates foreign key constraint' }, rows: [] };
          }
          const written: Row[] = [];
          for (const r of list) {
            const existing = db.row(r.user_id, r.source);
            if (existing && opts.ignoreDuplicates) continue; // ON CONFLICT DO NOTHING
            if (existing) Object.assign(existing, r);
            else db.rows.push({ ...r });
            written.push(db.row(r.user_id, r.source)!);
            db.writes++;
          }
          return { error: null, rows: written };
        });
      },
      update(patch: Record<string, unknown>) {
        return chain(() => {
          const error = db.nextFailure('update');
          if (error) return { error, rows: [] };
          const rows = matches();
          for (const r of rows) {
            Object.assign(r, patch);
            db.writes++;
          }
          return { error: null, rows };
        });
      },
    };
  }
}

/** Capture console.error / console.warn so expected failures don't clutter the output. */
export function quietConsole() {
  const logged: string[] = [];
  const { error, warn } = console;
  console.error = (...args: unknown[]) => void logged.push(`error: ${args.join(' ')}`);
  console.warn = (...args: unknown[]) => void logged.push(`warn: ${args.join(' ')}`);
  return { logged, restore: () => Object.assign(console, { error, warn }) };
}

/**
 * An in-memory stand-in for the ai_consume RPC (migration 0004): one counter per (subject, bucket),
 * refusing once the count reaches the limit, and always refusing a limit of 0 or less.
 */
export class UsageCounter {
  counts = new Map<string, number>();
  calls: { subject: string; bucket: string; limit: number }[] = [];
  refunds: { subject: string; bucket: string }[] = [];
  /** Buckets whose consume rejects; `refund:<bucket>` makes that bucket's refund reject. */
  broken = new Set<string>();

  consume = (subject: string, bucket: string, limit: number): Promise<boolean> => {
    this.calls.push({ subject, bucket, limit });
    if (this.broken.has(bucket)) return Promise.reject(new Error('usage check failed'));
    const key = `${subject}|${bucket}`;
    const count = this.counts.get(key) ?? 0;
    if (limit <= 0 || count >= limit) return Promise.resolve(false);
    this.counts.set(key, count + 1);
    return Promise.resolve(true);
  };

  /** Like ai_refund: one unit back, never below zero. */
  refund = (subject: string, bucket: string): Promise<void> => {
    this.refunds.push({ subject, bucket });
    if (this.broken.has(`refund:${bucket}`)) return Promise.reject(new Error('refund failed'));
    const key = `${subject}|${bucket}`;
    this.counts.set(key, Math.max((this.counts.get(key) ?? 0) - 1, 0));
    return Promise.resolve();
  };

  count(subject: string, bucket: string) {
    return this.counts.get(`${subject}|${bucket}`) ?? 0;
  }
}
