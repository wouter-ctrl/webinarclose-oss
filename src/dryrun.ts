import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context } from 'hono';
import type { Sql } from './db.js';
import { err } from './http.js';
import type { SendMail } from './mail.js';

/**
 * Dry runs (PLAN.md section 0.4): the real handler runs against a transaction that is always rolled back
 * (AsyncLocalStorage-routed sql) and outbound side effects are no-ops inside that scope.
 *
 * Every route uses the sql from createApp, which is dryRunSql(baseSql): outside a dry-run scope each call goes to
 * the pool, inside it goes to the scope's transaction (also `sql.begin`, which becomes a savepoint there). So a dry
 * run holds exactly one connection and never asks the pool for a second one: no deadlock on single-connection PGlite.
 */

interface DryRunStore { tx: Sql }
const scope = new AsyncLocalStorage<DryRunStore>();

/** True inside a dry-run scope. */
export const isDryRun = (): boolean => scope.getStore() !== undefined;

/**
 * Runs fn inside a dry-run scope: every query through dryRunSql goes to one transaction that is rolled back after
 * fn, whatever fn did. Queries fn left running after it returned are refused (the transaction has ended), they never
 * fall back to the pool. `sql` must be the base pool or a dryRunSql of it, called outside any dry-run scope.
 */
export async function inDryRun<T>(sql: Sql, fn: () => Promise<T>): Promise<T> {
  if (isDryRun()) return fn();
  let out!: T;
  await sql.begin(async (tx) => {
    try {
      out = await scope.run({ tx: tx as unknown as Sql }, fn);
    } finally {
      await tx.rollback();
    }
  });
  return out;
}

/** The sql every route uses: outside a dry-run scope it is `sql` itself, inside it the scope's transaction. */
export function dryRunSql(sql: Sql): Sql {
  const pick = () => scope.getStore()?.tx ?? sql;
  // The methods of porsager postgres are closures (no `this`), so they are returned unbound: sql.json, sql.unsafe,
  // sql.begin (a savepoint on the transaction) all act on the picked target.
  return new Proxy(sql, {
    apply: (_t, thisArg, args) => Reflect.apply(pick() as unknown as (...a: unknown[]) => unknown, thisArg, args),
    get: (_t, prop) => Reflect.get(pick() as object, prop),
  });
}

/** RoomServiceClient calls that change something; reads (listRooms, listParticipants) still run in a dry run. */
const ROOM_WRITES = new Set<PropertyKey>([
  'createRoom', 'deleteRoom', 'updateRoomMetadata', 'sendData', 'removeParticipant', 'mutePublishedTrack',
  'updateParticipant', 'updateSubscriptions', 'forwardParticipant', 'moveParticipant',
]);

/** `target` whose methods in `writes` resolve to `noop()` without calling through in a dry-run scope. */
function dryRunWrites<R extends object>(target: R, writes: ReadonlySet<PropertyKey>, noop: (prop: PropertyKey) => unknown = () => undefined): R {
  return new Proxy(target, {
    get: (t, prop, receiver) => {
      const v = Reflect.get(t, prop, receiver);
      if (typeof v === 'function' && writes.has(prop)) {
        return (...args: unknown[]) => (isDryRun() ? Promise.resolve(noop(prop)) : Reflect.apply(v, t, args));
      }
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

/** LiveKit room service whose mutating calls (deleteRoom, sendData, ...) are no-ops in a dry-run scope. */
export const dryRunRooms = <R extends object>(rooms: R): R => dryRunWrites(rooms, ROOM_WRITES);

/** Recording storage whose uploads and deletes are no-ops in a dry-run scope; reads and presigning still run. */
export const dryRunStorage = <R extends object>(storage: R): R =>
  dryRunWrites(storage, new Set(['put', 'putFile', 'delete', 'deletePrefix', 'ensureBucket']), (p) => (p === 'deletePrefix' ? 0 : undefined));

/** LiveKit egress: a dry-run start answers a placeholder egress id, a stop does nothing. */
export const dryRunEgress = <R extends object>(egress: R): R =>
  dryRunWrites(egress, new Set(['startRoomCompositeEgress', 'stopEgress']), (p) => (p === 'startRoomCompositeEgress' ? { egressId: 'dry_run' } : undefined));

/** Mail sender that sends nothing in a dry-run scope. */
export const dryRunSend = (send: SendMail): SendMail => (m) => (isDryRun() ? Promise.resolve({ id: 'dry_run' }) : send(m));

/** Outbound fetch that is a no-op in a dry-run scope: it answers 204 without a network call. */
export function dryRunFetch(f: typeof fetch): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    isDryRun() ? Promise.resolve(new Response(null, { status: 204 })) : f(input, init)) as typeof fetch;
}

/**
 * Writes under /v1/billing can never be dry run: Stripe calls are not rolled back. src/safety.ts answers them
 * 400 dry_run_unsupported before the handler runs. Any other route opts out by returning dryRunUnsupported(c)
 * itself when c.var.dryRun is true (4xx answers of a dry run pass unchanged).
 */
export const dryRunSupported = (path: string) => !(path === '/v1/billing' || path.startsWith('/v1/billing/'));

/** 400 dry_run_unsupported, for a route that cannot be dry run. */
export const dryRunUnsupported = (c: Context) =>
  err(c, 400, 'dry_run_unsupported', `${c.req.method} ${c.req.path} cannot be dry run (it calls an outside service that cannot be rolled back); call it without dry_run`);
