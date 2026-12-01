import { randomUUID } from 'node:crypto';
import { Redis as IORedis, Cluster as IORedisCluster } from 'ioredis';
import pg from 'pg';
import { createClient, createCluster } from 'redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLimiter } from '../../src/core/limiter.js';
import type { Store } from '../../src/core/types.js';
import {
  REDIS_HIT_LUA,
  REDIS_HIT_SHA1,
  REDIS_PEEK_LUA,
  REDIS_PEEK_SHA1,
  REDIS_REFUND_LUA,
  REDIS_REFUND_SHA1,
} from '../../src/generated/assets.js';
import { fromRowQuery, MIGRATION_SQL, postgresStore } from '../../src/stores/postgres.js';
import { fromIoredis, fromNodeRedis, redisStore } from '../../src/stores/redis.js';
import { fuzzOf } from '../support/fuzz.js';
import { runConcurrency, runRecipe, runSequence, type Vector, vectorsOf } from '../support/vectors.js';

// With OMNILIMIT_FUZZ_VECTORS, the vectors drawn for this run go to the real stores too.
const sequences = [...vectorsOf('sequence'), ...fuzzOf('sequence')].filter((v) => v.tiers.includes('exact'));
const concurrency = vectorsOf('concurrency');
const recipes = [...vectorsOf('recipe'), ...fuzzOf('recipe')].filter((v) => v.tiers.includes('exact'));
const redisUrls = (process.env['OMNILIMIT_TEST_REDIS_URLS'] ?? '').split(',').filter(Boolean);
const postgresUrls = (process.env['OMNILIMIT_TEST_POSTGRES_URLS'] ?? '').split(',').filter(Boolean);
const clusterUrls = (process.env['OMNILIMIT_TEST_REDIS_CLUSTER_URLS'] ?? '').split(',').filter(Boolean);

if (process.env['OMNILIMIT_REQUIRE_STORES'] && (!redisUrls.length || !postgresUrls.length || !clusterUrls.length)) {
  throw new Error(
    'OMNILIMIT_REQUIRE_STORES is set, but store URLs are missing: CI would pass without testing anything',
  );
}

function suite(name: string, getStore: () => Store): void {
  describe(name, () => {
    it.each(sequences.map((v): [string, Vector] => [v.id, v]))('%s', async (_id, vector) => {
      await runSequence(vector, getStore(), `:${randomUUID()}`);
    });

    it.each(concurrency.map((v): [string, Vector] => [v.id, v]))('%s', async (_id, vector) => {
      await runConcurrency(vector, getStore(), `:${randomUUID()}`);
    });

    it.each(recipes.map((v): [string, Vector] => [v.id, v]))('%s', async (_id, vector) => {
      await runRecipe(vector, getStore(), `:${randomUUID()}`);
    });

    // Vectors inject the time, so they never reach the clock branch of each script.
    it('smoke: uses the real store clock', async () => {
      const limiter = createLimiter({
        limit: 2,
        windowMs: 1000,
        burst: 2,
        store: getStore(),
        scope: 'smoke',
        salt: randomUUID(),
        onStoreError: 'closed',
      });
      expect((await limiter.check('a')).allowed).toBe(true);
      expect((await limiter.check('a')).allowed).toBe(true);
      const denied = await limiter.check('a');
      expect(denied.reason).toBe('limited');
      expect(denied.retryAfterMs).toBeGreaterThan(0);
      expect(denied.retryAfterMs).toBeLessThanOrEqual(500);
      await new Promise((resolve) => setTimeout(resolve, denied.retryAfterMs! + 20));
      expect((await limiter.check('a')).allowed).toBe(true);
    });
  });
}

for (const url of redisUrls) {
  describe(`redis ${url}`, () => {
    const io = new IORedis(url, { lazyConnect: true, maxRetriesPerRequest: 2 });
    const node = createClient({ url });
    let ioStore: Store;
    let nodeStore: Store;

    beforeAll(async () => {
      await io.connect();
      await node.connect();
      ioStore = redisStore(fromIoredis(io));
      nodeStore = redisStore(fromNodeRedis(node));
    });

    afterAll(async () => {
      io.disconnect();
      await node.close();
    });

    it('loads the script on NOSCRIPT and its hash matches the sent bytes', async () => {
      await io.script('FLUSH');
      const params = { limit: 1, windowMs: 1000, capacity: 1000, drainMs: 1000 };
      await ioStore.hit(`ol:test:${randomUUID()}`, params);
      expect(await io.script('EXISTS', REDIS_HIT_SHA1)).toEqual([1]);
      expect(await io.script('LOAD', REDIS_HIT_LUA)).toBe(REDIS_HIT_SHA1);
    });

    it('expires the bucket after draining', async () => {
      const key = `ol:test:${randomUUID()}`;
      await ioStore.hit(key, { limit: 1, windowMs: 5000, capacity: 5000, drainMs: 5000 });
      const ttl = await io.pttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(5000);
    });

    it('does not write on denial', async () => {
      const key = `ol:test:${randomUUID()}`;
      const params = { limit: 1, windowMs: 5000, capacity: 5000, drainMs: 5000 };
      await ioStore.hit(key, params, 1_000_000);
      const before = await io.hgetall(key);
      const denied = await ioStore.hit(key, params, 1_001_000);
      expect(denied.allowed).toBe(false);
      expect(await io.hgetall(key)).toEqual(before);
    });

    it('peek loads its own script, never writes, and reset deletes the key', async () => {
      await io.script('FLUSH');
      const key = `ol:test:${randomUUID()}`;
      const params = { limit: 1, windowMs: 5000, capacity: 5000, drainMs: 5000 };
      expect((await ioStore.peek!(key, params)).allowed).toBe(true);
      expect(await io.exists(key)).toBe(0);
      expect(await io.script('EXISTS', REDIS_PEEK_SHA1)).toEqual([1]);
      expect(await io.script('LOAD', REDIS_PEEK_LUA)).toBe(REDIS_PEEK_SHA1);
      await ioStore.hit(key, params, 1_000_000);
      const before = await io.hgetall(key);
      expect((await ioStore.peek!(key, params, 1_001_000)).allowed).toBe(false);
      expect(await io.hgetall(key)).toEqual(before);
      await nodeStore.reset!(key);
      expect(await io.exists(key)).toBe(0);
    });

    it('refund loads its own script, writes only what it gives back, and keeps the TTL', async () => {
      await io.script('FLUSH');
      const key = `ol:test:${randomUUID()}`;
      const params = { limit: 1, windowMs: 5000, capacity: 10_000, drainMs: 10_000 };
      expect(await ioStore.refund!(key, params, 1_000_000, 1_000_000)).toEqual({ level: 0, ts: 1_000_000 });
      expect(await io.exists(key)).toBe(0);
      expect(await io.script('EXISTS', REDIS_REFUND_SHA1)).toEqual([1]);
      expect(await io.script('LOAD', REDIS_REFUND_LUA)).toBe(REDIS_REFUND_SHA1);
      await ioStore.hit(key, params);
      const { ts } = await ioStore.hit(key, params);
      expect(await nodeStore.refund!(key, params, ts!)).toMatchObject({ level: expect.any(Number) });
      expect(Number(await io.hget(key, 'l'))).toBeLessThanOrEqual(5000);
      const ttl = await io.pttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(10_000);
      // A reservation older than the bucket gives nothing, and nothing is written.
      const before = await io.hgetall(key);
      expect(await ioStore.refund!(key, params, ts! + 60_000)).toMatchObject({ ts: Number(before['t']) });
      expect(await io.hgetall(key)).toEqual(before);
    });

    suite('ioredis', () => ioStore);
    suite('node-redis', () => nodeStore);
  });
}

for (const url of postgresUrls) {
  describe(`postgres ${url}`, () => {
    const pool = new pg.Pool({ connectionString: url, max: 20 });
    const store = postgresStore(pool);

    beforeAll(async () => {
      await pool.query(MIGRATION_SQL);
      await pool.query(MIGRATION_SQL); // must stay idempotent
    });

    afterAll(async () => {
      await pool.end();
    });

    it('cleanup removes only expired buckets', async () => {
      await pool.query('TRUNCATE omnilimit_state');
      const params = { limit: 1, windowMs: 1000, capacity: 1000, drainMs: 1000 };
      await store.hit('old', params, 1_000_000);
      await store.hit('live', params);
      expect(await store.cleanup()).toBe(1);
      const { rows } = await pool.query('SELECT key FROM omnilimit_state');
      expect(rows.map((row) => row.key)).toEqual(['live']);
    });

    it('does not write on denial', async () => {
      const key = `ol:test:${randomUUID()}`;
      const params = { limit: 1, windowMs: 5000, capacity: 5000, drainMs: 5000 };
      await store.hit(key, params, 1_000_000);
      const read = async () =>
        (await pool.query('SELECT level, ts_ms, expires_at_ms FROM omnilimit_state WHERE key = $1', [key])).rows;
      const before = await read();
      expect((await store.hit(key, params, 1_001_000)).allowed).toBe(false);
      expect(await read()).toEqual(before);
    });

    it('peek never writes, not even a placeholder row, and reset deletes the row', async () => {
      const key = `ol:test:${randomUUID()}`;
      const params = { limit: 1, windowMs: 5000, capacity: 5000, drainMs: 5000 };
      const read = async () =>
        (await pool.query('SELECT level, ts_ms, expires_at_ms FROM omnilimit_state WHERE key = $1', [key])).rows;
      expect((await store.peek!(key, params)).allowed).toBe(true);
      expect(await read()).toEqual([]);
      await store.hit(key, params, 1_000_000);
      const before = await read();
      expect((await store.peek!(key, params, 1_001_000)).allowed).toBe(false);
      expect(await read()).toEqual(before);
      await store.reset!(key);
      expect(await read()).toEqual([]);
    });

    it('refund writes nothing for a missing row or when it gives nothing', async () => {
      const key = `ol:test:${randomUUID()}`;
      const params = { limit: 1, windowMs: 5000, capacity: 10_000, drainMs: 10_000 };
      const read = async () =>
        (await pool.query('SELECT level, ts_ms, expires_at_ms FROM omnilimit_state WHERE key = $1', [key])).rows;
      expect(await store.refund!(key, params, 1_000_000, 1_000_000)).toEqual({ level: 0, ts: 1_000_000 });
      expect(await read()).toEqual([]);
      await store.hit(key, params, 1_000_000);
      await store.hit(key, params, 1_000_000);
      const before = await read();
      expect(await store.refund!(key, params, 1_000_000, 1_006_000)).toEqual({ level: 4000, ts: 1_000_000 });
      expect(await read()).toEqual(before);
      expect(await store.refund!(key, params, 1_000_000, 1_001_000)).toEqual({ level: 5000, ts: 1_001_000 });
      expect(await read()).toEqual([{ level: '5000', ts_ms: '1001000', expires_at_ms: '1011000' }]);
    });

    suite('pg', () => store);

    // A client that resolves to the rows themselves, with bigint columns as BigInt.
    const rowsOnly = postgresStore(
      fromRowQuery(async (sql, params) => {
        const { rows } = await pool.query(sql, params);
        return rows.map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([name, value]) => [
              name,
              typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : value,
            ]),
          ),
        );
      }),
    );

    it('fromRowQuery adapts a rows-only client, cleanup included', async () => {
      const params = { limit: 1, windowMs: 1000, capacity: 1000, drainMs: 1000 };
      await rowsOnly.hit(`ol:test:${randomUUID()}`, params, 1);
      expect(await rowsOnly.cleanup()).toBeGreaterThanOrEqual(1);
    });

    suite('pg through fromRowQuery', () => rowsOnly);
  });
}

// Redis Cluster: every script takes one key, so a call never spans slots. One node holding all
// slots is enough to prove it: a cluster refuses a script that touches a key it did not declare.
for (const url of clusterUrls) {
  describe(`redis cluster ${url}`, () => {
    const { hostname: host, port } = new URL(url);
    const io = new IORedisCluster([{ host, port: Number(port) }], { lazyConnect: true });
    const node = createCluster({ rootNodes: [{ url }] });
    let ioStore: Store;
    let nodeStore: Store;

    beforeAll(async () => {
      await io.connect();
      await node.connect();
      ioStore = redisStore(fromIoredis(io));
      nodeStore = redisStore(fromNodeRedis(node));
    });

    afterAll(async () => {
      io.disconnect();
      await node.close();
    });

    suite('ioredis', () => ioStore);
    suite('node-redis', () => nodeStore);
  });
}

describe('cross-client state', () => {
  it.runIf(redisUrls.length > 0)('ioredis and node-redis share one counter', async () => {
    const io = new IORedis(redisUrls[0]!);
    const node = createClient({ url: redisUrls[0]! });
    await node.connect();
    const salt = randomUUID();
    const make = (store: Store) =>
      createLimiter({ limit: 1, windowMs: 60_000, burst: 2, store, scope: 'cross', salt, onStoreError: 'closed' });
    const results = [
      await make(redisStore(fromIoredis(io))).check('a'),
      await make(redisStore(fromNodeRedis(node))).check('a'),
      await make(redisStore(fromIoredis(io))).check('a'),
    ];
    io.disconnect();
    await node.close();
    expect(results.map((r) => r.allowed)).toEqual([true, true, false]);
  });
});
