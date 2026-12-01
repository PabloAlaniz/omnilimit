import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { problemDetails } from '../../src/adapters/shared.js';
import { assertScope, parsePolicy, resolvePolicy } from '../../src/core/gcra.js';
import { deriveKey } from '../../src/core/key.js';
import { createLimiter } from '../../src/core/limiter.js';
import type { Store } from '../../src/core/types.js';
import { canonicalIp, explainClientIp, type IpStrategy, maskIp, resolveClientIp } from '../../src/ip/index.js';
import { cloudflareBindingStore } from '../../src/stores/cloudflare.js';
import { memoryStore } from '../../src/stores/memory.js';
import {
  allVectors,
  runConcurrency,
  runRecipe,
  runSequence,
  SPEC_DIR,
  shadowedField,
  toPolicy,
  type Vector,
  vectorsOf,
} from '../support/vectors.js';

describe('vector files', () => {
  it('cover every kind', () => {
    const kinds = new Set(allVectors.map((vector) => vector.kind));
    expect([...kinds].sort()).toEqual(['concurrency', 'contract', 'failure', 'ip', 'key', 'recipe', 'sequence']);
    expect(vectorsOf('sequence').length).toBeGreaterThanOrEqual(50);
    expect(vectorsOf('recipe').length).toBeGreaterThanOrEqual(30);
  });

  it('match the schema', () => {
    const schema = JSON.parse(readFileSync(join(SPEC_DIR, 'schemas', 'vector.schema.json'), 'utf8'));
    const validate = new Ajv({ allErrors: true }).compile(schema);
    for (const vector of allVectors) {
      expect(validate(vector), `${vector.id}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }
  });
});

describe('sequence vectors on the memory store', () => {
  it.each(vectorsOf('sequence').map((v): [string, Vector] => [v.id, v]))('%s', async (_id, vector) => {
    await runSequence(vector, memoryStore());
  });
});

describe('recipe vectors on the memory store', () => {
  it.each(vectorsOf('recipe').map((v): [string, Vector] => [v.id, v]))('%s', async (_id, vector) => {
    await runRecipe(vector, memoryStore());
  });
});

describe('concurrency on the memory store', () => {
  it.each(vectorsOf('concurrency').map((v): [string, Vector] => [v.id, v]))('%s', async (_id, vector) => {
    await runConcurrency(vector, memoryStore());
  });
});

describe('key vectors', () => {
  it('derive the exact keys', async () => {
    for (const vector of vectorsOf('key')) {
      for (const c of vector.cases) {
        const key = await deriveKey(c.scope, resolvePolicy(toPolicy(c.policy)), c.salt, c.id);
        expect(key, JSON.stringify(c)).toBe(c.expect);
      }
    }
  });
});

describe('ip vectors', () => {
  const [vector] = vectorsOf('ip');
  it.each<[string, Vector]>(vector.cases.map((c: Vector) => [c.name, c]))('%s', (_name, c) => {
    const strategy = c.strategy as IpStrategy;
    expect(resolveClientIp({ headers: c.headers, peer: c.peer }, strategy)).toBe(c.expect);
    // A fetch `Headers` object must behave the same as a plain Node headers record.
    expect(resolveClientIp({ headers: new Headers(c.headers), peer: c.peer }, strategy)).toBe(c.expect);
  });
  it.each<[string, Vector]>(vector.explain.map((c: Vector) => [c.name, c]))('explain %s', (_name, c) => {
    for (const headers of [c.headers, new Headers(c.headers)]) {
      const report = explainClientIp({ headers, peer: c.peer }, c.strategy as IpStrategy);
      expect({ ip: report.ip, warnings: report.warnings.map((warning) => warning.code) }).toEqual(c.expect);
      expect(report.ip).toBe(resolveClientIp({ headers, peer: c.peer }, c.strategy as IpStrategy));
      for (const warning of report.warnings) expect(warning.message.length).toBeGreaterThan(20);
    }
  });
  it('explains a preset as the strategy it stands for', () => {
    expect(explainClientIp({ headers: {}, peer: null }, { preset: 'cloudflare' }).warnings.map((w) => w.code)).toEqual([
      'source_missing',
    ]);
    expect(
      explainClientIp(
        { headers: { 'x-forwarded-for': '10.0.0.1' }, peer: '10.0.0.2' },
        { preset: 'direct' },
      ).warnings.map((w) => w.code),
    ).toEqual(['not_public', 'forwarding_headers_ignored']);
  });
  it.each<[string, Vector]>(vector.masks.map((m: Vector) => [`${m.ip}/${m.prefix}`, m]))('mask %s', (_name, m) => {
    expect(maskIp(m.ip, m.prefix)).toBe(m.expect);
  });
});

describe('failure vectors', () => {
  const checks = vectorsOf('failure').filter((v) => v.op === undefined);
  const refunds = vectorsOf('failure').filter((v) => v.op === 'refund');

  it.each(refunds.map((v): [string, Vector] => [v.id, v]))('%s', async (_id, vector) => {
    // The hit succeeds, so there is a reservation; only its refund fails.
    const memory = memoryStore();
    const faults: Record<string, NonNullable<Store['refund']>> = {
      error: async () => {
        throw new Error('store down');
      },
      timeout: () => new Promise(() => {}),
    };
    const events: string[] = [];
    const limiter = createLimiter({
      ...toPolicy(vector.policy),
      store: { tier: 'exact', hit: memory.hit, refund: faults[vector.fault]! },
      scope: 't',
      onStoreError: vector.on_store_error,
      storeTimeoutMs: 20,
      onEvent: (event) => events.push(`${event.type}:${event.op}`),
    });
    const { reservation } = await limiter.reserve('a');
    expect({ refunded: await limiter.refund(reservation) }).toEqual(vector.expect);
    expect(events).toEqual(['allowed:check', 'store_error:refund']);
  });

  it.each(checks.map((v): [string, Vector] => [v.id, v]))('%s', async (_id, vector) => {
    const stores: Record<string, Store> = {
      error: {
        tier: 'exact',
        hit: async () => {
          throw new Error('store down');
        },
      },
      timeout: { tier: 'exact', hit: () => new Promise(() => {}) },
      missing_binding: cloudflareBindingStore({ binding: undefined, periodSec: 60 }),
    };
    const limiter = createLimiter({
      ...toPolicy(vector.policy),
      store: stores[vector.fault]!,
      scope: 't',
      onStoreError: vector.on_store_error,
      storeTimeoutMs: 20,
      shadow: vector.shadow ?? false,
    });
    const d = await limiter.check('a');
    expect({
      allowed: d.allowed,
      reason: d.reason,
      status: d.status,
      remaining: d.remaining,
      reset_ms: d.resetMs,
      retry_after_ms: d.retryAfterMs,
      ...shadowedField(d),
      headers: d.headers,
    }).toEqual(vector.expect);
  });
});

describe('contract vectors', () => {
  const bySubject = (subject: string) => vectorsOf('contract').find((v) => v.subject === subject);

  it('validates policies', () => {
    for (const c of bySubject('policy').cases) {
      const run = () => resolvePolicy(toPolicy(c.policy));
      if (c.valid) expect(run, JSON.stringify(c)).not.toThrow();
      else expect(run, JSON.stringify(c)).toThrow(RangeError);
    }
  });

  it('validates costs', async () => {
    const vector = bySubject('cost');
    const limiter = createLimiter({
      ...toPolicy(vector.policy),
      store: memoryStore(),
      scope: 'c',
      onStoreError: 'closed',
    });
    expect(vector.cases.filter((c: Vector) => c.valid).length).toBeGreaterThan(2);
    for (const c of vector.cases) {
      const context = JSON.stringify(c);
      if (c.valid) {
        await expect(limiter.peek('x', { cost: c.cost }), context).resolves.toHaveProperty('allowed', true);
        await expect(limiter.check(`x${c.cost}`, { cost: c.cost }), context).resolves.toHaveProperty('allowed', true);
      } else {
        await expect(limiter.check('x', { cost: c.cost }), context).rejects.toThrow(RangeError);
        await expect(limiter.peek('x', { cost: c.cost }), context).rejects.toThrow(RangeError);
      }
    }
  });

  it('refuses a cost on a store that only counts requests', async () => {
    const limiter = createLimiter({
      limit: 5,
      windowMs: 60_000,
      store: cloudflareBindingStore({ binding: { limit: async () => ({ success: true }) }, periodSec: 60 }),
      scope: 'a',
      onStoreError: 'closed',
    });
    await expect(limiter.check('x', { cost: 2 })).rejects.toThrow(TypeError);
    expect((await limiter.check('x', { cost: 1 })).allowed).toBe(true);
  });

  it('builds the problem details body, to the byte', () => {
    const { cases } = bySubject('problem');
    expect(cases.length).toBeGreaterThanOrEqual(5);
    for (const c of cases) {
      const body = problemDetails({ status: c.status, error: c.error, headers: c.headers });
      expect(body, c.error).toEqual(c.expect);
      expect(JSON.stringify(body), c.error).toBe(c.json);
    }
  });

  it('reads the policy shorthand', () => {
    const { cases } = bySubject('shorthand');
    expect(cases.length).toBeGreaterThan(30);
    for (const c of cases) {
      if (c.policy) expect(parsePolicy(c.text), c.text).toEqual(toPolicy(c.policy));
      else expect(() => parsePolicy(c.text), JSON.stringify(c.text)).toThrow(RangeError);
    }
    expect(() => parsePolicy(10 as never)).toThrow(RangeError);
  });

  it('validates scopes', () => {
    for (const c of bySubject('scope').cases) {
      const run = () => assertScope(c.scope);
      if (c.valid) expect(run, c.scope).not.toThrow();
      else expect(run, c.scope).toThrow(RangeError);
    }
  });

  it('gives approximate stores the reduced decision', async () => {
    const vector = bySubject('approximate');
    for (const c of vector.cases) {
      const store = cloudflareBindingStore({
        binding: { limit: async () => ({ success: c.store_allows }) },
        periodSec: vector.period_sec,
      });
      const limiter = createLimiter({ ...toPolicy(vector.policy), store, scope: 't', onStoreError: 'closed' });
      const d = await limiter.check('a');
      expect({
        allowed: d.allowed,
        reason: d.reason,
        status: d.status,
        remaining: d.remaining,
        reset_ms: d.resetMs,
        retry_after_ms: d.retryAfterMs,
        headers: d.headers,
        tier: d.tier,
      }).toEqual(c.expect);
    }
  });
});

describe('canonicalIp', () => {
  it('rejects malformed IPv6', () => {
    for (const bad of [
      '1::2::3',
      ':::',
      '12345::',
      '1:2:3:4:5:6:7',
      '1:2:3:4:5:6:7:8:9',
      '::1.2.3',
      '1:2:3:4:5:6:7::8',
      'g::1',
    ]) {
      expect(canonicalIp(bad), bad).toBeNull();
    }
    expect(canonicalIp(null)).toBeNull();
    expect(canonicalIp('')).toBeNull();
  });
});
