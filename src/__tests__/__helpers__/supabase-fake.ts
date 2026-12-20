/**
 * In-memory stand-in for a Supabase client in route tests.
 *
 * Every from(table) returns a chainable query builder. The terminal step
 * (await / single() / maybeSingle()) resolves to the next result queued for that
 * table with `queue(table, ...)`, or `{ data: null, error: null }` when none is
 * queued. Every builder call is recorded so tests can assert filters and payloads.
 *
 * Usage (inside the jest.mock factory, so it exists before the route module loads):
 *   jest.mock('@supabase/supabase-js', () => {
 *     const { createSupabaseFake } = require('../__helpers__/supabase-fake');
 *     const fake = createSupabaseFake();
 *     return { createClient: jest.fn(() => fake.client), __fake: fake };
 *   });
 *   const db: SupabaseFake = require('@supabase/supabase-js').__fake;
 */

export type QueryResult = { data: any; error: any; count?: number | null };

const CHAIN_METHODS = [
  'select', 'insert', 'update', 'upsert', 'delete',
  'eq', 'neq', 'in', 'or', 'is', 'not', 'match', 'filter',
  'gt', 'gte', 'lt', 'lte', 'like', 'ilike',
  'order', 'range', 'limit',
] as const;

export interface RecordedQuery {
  table: string;
  calls: Array<[string, unknown[]]>;
}

export function createSupabaseFake() {
  const results: Record<string, QueryResult[]> = {};
  const queries: RecordedQuery[] = [];

  const auth = {
    getUser: jest.fn(),
    getSession: jest.fn(),
    admin: {
      listUsers: jest.fn(),
      createUser: jest.fn(),
      deleteUser: jest.fn(),
    },
  };

  function from(table: string) {
    const recorded: RecordedQuery = { table, calls: [] };
    queries.push(recorded);
    const next = (): Promise<QueryResult> =>
      Promise.resolve(results[table]?.shift() ?? { data: null, error: null });

    const builder: any = {};
    for (const method of CHAIN_METHODS) {
      builder[method] = (...args: unknown[]) => {
        recorded.calls.push([method, args]);
        return builder;
      };
    }
    builder.single = () => {
      recorded.calls.push(['single', []]);
      return next();
    };
    builder.maybeSingle = () => {
      recorded.calls.push(['maybeSingle', []]);
      return next();
    };
    builder.then = (resolve: any, reject: any) => next().then(resolve, reject);
    return builder;
  }

  const client = { auth, from: jest.fn(from) };

  return {
    client,
    auth,
    queries,
    /** Queue results returned, in order, by the next terminal calls on `table`. */
    queue(table: string, ...items: QueryResult[]) {
      (results[table] ||= []).push(...items);
    },
    /** Arguments of every `method` call made on queries against `table`. */
    callsTo(table: string, method: string): unknown[][] {
      return queries
        .filter(q => q.table === table)
        .flatMap(q => q.calls.filter(([m]) => m === method).map(([, args]) => args));
    },
    reset() {
      for (const key of Object.keys(results)) delete results[key];
      queries.length = 0;
      client.from.mockClear();
      for (const fn of [auth.getUser, auth.getSession, auth.admin.listUsers, auth.admin.createUser, auth.admin.deleteUser]) {
        fn.mockReset();
      }
    },
  };
}

export type SupabaseFake = ReturnType<typeof createSupabaseFake>;
