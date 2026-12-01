import { DurableObject } from 'cloudflare:workers';
import { applyHit, applyPeek, applyRefund, type MeterState } from '../core/gcra.js';
import type { HitParams, RawHit, RawRefund, Store } from '../core/types.js';

const STATE_KEY = 'meter';

interface StoredMeter extends MeterState {
  expiresAt: number;
}

/**
 * One object per bucket. Export it from your Worker and bind it in your Wrangler
 * configuration. Workers input gates serialize the read and write of a hit, and an
 * alarm deletes the bucket's storage once it has fully drained.
 */
export class OmnilimitDurableObject extends DurableObject {
  async hit(params: HitParams, nowMs?: number): Promise<RawHit> {
    const now = nowMs ?? Date.now();
    const current = (await this.ctx.storage.get<StoredMeter>(STATE_KEY)) ?? null;
    const { hit, write } = applyHit(current, params, now);
    if (write) {
      const expiresAt = write.ts + params.drainMs;
      await this.ctx.storage.put<StoredMeter>(STATE_KEY, { ...write, expiresAt });
      if (nowMs === undefined) await this.ctx.storage.setAlarm(expiresAt);
    }
    return hit;
  }

  async peek(params: HitParams, nowMs?: number): Promise<RawHit> {
    const current = (await this.ctx.storage.get<StoredMeter>(STATE_KEY)) ?? null;
    return applyPeek(current, params, nowMs ?? Date.now());
  }

  async reset(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async refund(params: HitParams, sinceMs: number, nowMs?: number): Promise<RawRefund> {
    const current = (await this.ctx.storage.get<StoredMeter>(STATE_KEY)) ?? null;
    const { refund, write } = applyRefund(current, params, sinceMs, nowMs ?? Date.now());
    if (write) {
      const expiresAt = write.ts + params.drainMs;
      await this.ctx.storage.put<StoredMeter>(STATE_KEY, { ...write, expiresAt });
      if (nowMs === undefined) await this.ctx.storage.setAlarm(expiresAt);
    }
    return refund;
  }

  override async alarm(): Promise<void> {
    const current = await this.ctx.storage.get<StoredMeter>(STATE_KEY);
    if (!current) return;
    if (Date.now() >= current.expiresAt) {
      await this.ctx.storage.deleteAll();
    } else {
      await this.ctx.storage.setAlarm(current.expiresAt);
    }
  }
}

interface DurableObjectStubLike {
  hit(params: HitParams, nowMs?: number): Promise<RawHit>;
  peek(params: HitParams, nowMs?: number): Promise<RawHit>;
  reset(): Promise<void>;
  refund(params: HitParams, sinceMs: number, nowMs?: number): Promise<RawRefund>;
}

/** Structural subset of `DurableObjectNamespace<OmnilimitDurableObject>`. */
export interface OmnilimitNamespace {
  idFromName(name: string): unknown;
  get(id: never): unknown;
}

/**
 * The first call to an object that is not in memory, as after a deploy, can take over a second.
 * With the general 1000 ms default a `closed` limiter would answer 503 for that request.
 */
export const DURABLE_OBJECT_TIMEOUT_MS = 3000;

/** Atomic and global, using the Durable Object's clock. */
export function durableObjectStore(namespace: OmnilimitNamespace | undefined): Store {
  const stubFor = (key: string): DurableObjectStubLike => {
    if (!namespace) throw new Error('omnilimit: Durable Object namespace binding is missing');
    return namespace.get(namespace.idFromName(key) as never) as DurableObjectStubLike;
  };
  // Workers RPC rejects `undefined` differently across versions, so pass plain values only.
  const plain = (params: HitParams): HitParams => ({
    limit: params.limit,
    windowMs: params.windowMs,
    capacity: params.capacity,
    drainMs: params.drainMs,
  });
  const call = async (op: 'hit' | 'peek', key: string, params: HitParams, nowMs?: number): Promise<RawHit> => {
    const stub = stubFor(key);
    const reply = await (nowMs === undefined ? stub[op](plain(params)) : stub[op](plain(params), nowMs));
    return { allowed: reply.allowed, level: reply.level, ts: reply.ts };
  };
  return {
    tier: 'exact',
    defaultTimeoutMs: DURABLE_OBJECT_TIMEOUT_MS,
    hit: (key, params, nowMs) => call('hit', key, params, nowMs),
    peek: (key, params, nowMs) => call('peek', key, params, nowMs),
    async reset(key: string): Promise<void> {
      await stubFor(key).reset();
    },
    async refund(key: string, params: HitParams, sinceMs: number, nowMs?: number): Promise<RawRefund> {
      const stub = stubFor(key);
      const reply = await (nowMs === undefined
        ? stub.refund(plain(params), sinceMs)
        : stub.refund(plain(params), sinceMs, nowMs));
      return { level: reply.level, ts: reply.ts };
    },
  };
}
