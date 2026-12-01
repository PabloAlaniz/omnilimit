import type { HitParams, Policy, RawHit, RawRefund } from './types.js';

const MIN_WINDOW_MS = 1000;
const SCOPE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** `ceil(a / b)` for non-negative safe integers, without a float rounding step on the result. */
export function ceilDiv(a: number, b: number): number {
  return Math.floor((a + b - 1) / b);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

export interface ResolvedPolicy extends HitParams {
  burst: number;
}

/** Validate a policy and compute the integers shared with every store. Throws on invalid input. */
export function resolvePolicy(policy: Policy): ResolvedPolicy {
  const { limit, windowMs } = policy;
  const burst = policy.burst ?? limit;
  if (!isPositiveInt(limit)) throw new RangeError('omnilimit: limit must be a positive integer');
  if (!isPositiveInt(burst)) throw new RangeError('omnilimit: burst must be a positive integer');
  if (!isPositiveInt(windowMs) || windowMs < MIN_WINDOW_MS) {
    throw new RangeError(`omnilimit: windowMs must be an integer of at least ${MIN_WINDOW_MS}`);
  }
  // 2*B*W + L must fit in 2^53-1. Written without the multiplication overflowing silently.
  if (burst > (Number.MAX_SAFE_INTEGER - limit) / (2 * windowMs)) {
    throw new RangeError('omnilimit: policy too large for exact integer arithmetic (2*burst*windowMs + limit)');
  }
  const capacity = burst * windowMs;
  return { limit, windowMs, burst, capacity, drainMs: ceilDiv(capacity, limit) };
}

const SHORTHAND_PATTERN = /^([1-9][0-9]{0,14})\/([1-9][0-9]{0,14})?(second|minute|hour|day)$/;
const SHORTHAND_UNITS: Record<string, number> = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000 };

/**
 * Read a policy written as `<limit>/<count><unit>`: `10/minute`, `5/15minute`, `1000/day`.
 * The grammar is strict on purpose, so a value from configuration means the same in every
 * port: see "Policy shorthand" in the spec. Throws a `RangeError` on anything else.
 */
export function parsePolicy(text: string): { limit: number; windowMs: number } {
  const match = typeof text === 'string' ? SHORTHAND_PATTERN.exec(text) : null;
  if (!match) {
    throw new RangeError(
      'omnilimit: a policy shorthand looks like "10/minute" or "5/15minute" (second, minute, hour, day)',
    );
  }
  const limit = Number(match[1]);
  const windowMs = Number(match[2] ?? '1') * (SHORTHAND_UNITS[match[3] as string] as number);
  resolvePolicy({ limit, windowMs });
  return { limit, windowMs };
}

export function assertScope(scope: string): void {
  if (!SCOPE_PATTERN.test(scope)) {
    throw new RangeError('omnilimit: scope must match /^[A-Za-z0-9._-]{1,64}$/');
  }
}

export interface MeterState {
  level: number;
  ts: number;
}

export interface MeterResult {
  hit: RawHit & { level: number; ts: number };
  /** State to persist, or `null` when the request was denied: denials never write. */
  write: MeterState | null;
}

/** The algorithm in one place, for stores that run JavaScript (memory, Durable Objects). */
export function applyHit(state: MeterState | null, params: HitParams, nowMs: number): MeterResult {
  const ts = state?.ts ?? nowMs;
  const level = state?.level ?? 0;
  const t = Math.max(nowMs, ts);
  const elapsed = Math.min(t - ts, params.drainMs);
  const drained = Math.max(0, level - elapsed * params.limit);

  if (drained + params.windowMs > params.capacity) {
    return { hit: { allowed: false, level: drained, ts }, write: null };
  }
  const next = drained + params.windowMs;
  return { hit: { allowed: true, level: next, ts: t }, write: { level: next, ts: t } };
}

/** The decision `applyHit` would give, reporting the drained level. Never writes. */
export function applyPeek(
  state: MeterState | null,
  params: HitParams,
  nowMs: number,
): RawHit & { level: number; ts: number } {
  const ts = state?.ts ?? nowMs;
  const level = state?.level ?? 0;
  const t = Math.max(nowMs, ts);
  const drained = Math.max(0, level - Math.min(t - ts, params.drainMs) * params.limit);
  return { allowed: drained + params.windowMs <= params.capacity, level: drained, ts };
}

export interface RefundResult {
  refund: RawRefund;
  /** State to persist, or `null` when the refund changes nothing: then nothing is written. */
  write: MeterState | null;
}

/**
 * Give back a reservation of `params.windowMs` units counted at `sinceMs`, as far as it has not
 * drained. See "Refund" in the spec.
 */
export function applyRefund(state: MeterState | null, params: HitParams, sinceMs: number, nowMs: number): RefundResult {
  if (!state) return { refund: { level: 0, ts: nowMs }, write: null };
  const t = Math.max(nowMs, state.ts);
  const drained = Math.max(0, state.level - Math.min(t - state.ts, params.drainMs) * params.limit);
  // A bucket older than the reservation was reset or expired since, and took it along.
  const give = t < sinceMs ? 0 : Math.max(0, params.windowMs - Math.min(t - sinceMs, params.drainMs) * params.limit);
  if (drained === 0 || give === 0) return { refund: { level: drained, ts: state.ts }, write: null };
  const level = Math.max(0, drained - give);
  return { refund: { level, ts: t }, write: { level, ts: t } };
}

export interface MeterView {
  remaining: number;
  resetMs: number;
  retryAfterMs: number | null;
  /** Time reported as the effective window in headers. */
  effectiveMs: number;
}

/**
 * Derive the public numbers from a level. All port divisions live here. `amount` is what the
 * request added or tried to add: `windowMs` times its cost.
 */
export function viewOf(
  allowed: boolean,
  level: number,
  params: HitParams,
  amount: number = params.windowMs,
): MeterView {
  const { capacity, windowMs, limit } = params;
  const remaining = Math.floor((capacity - level) / windowMs);
  const resetMs = ceilDiv(level, limit);
  if (!allowed) {
    const retryAfterMs = ceilDiv(level + amount - capacity, limit);
    return { remaining, resetMs, retryAfterMs, effectiveMs: retryAfterMs };
  }
  const effectiveMs = remaining === 0 ? ceilDiv(level + windowMs - capacity, limit) : resetMs;
  return { remaining, resetMs, retryAfterMs: null, effectiveMs };
}

/** Validate a cost against a policy. Throws on anything but an integer from 1 to the burst. */
export function assertCost(cost: unknown, policy: ResolvedPolicy): asserts cost is number {
  if (!isPositiveInt(cost) || cost > policy.burst) {
    throw new RangeError(`omnilimit: cost must be an integer from 1 to the burst (${policy.burst})`);
  }
}
