/**
 * Spend policy: the limits an owner sets ONCE for an agent's wallets, enforced by the policy signer
 * (signer.ts) on every signature, with no human in the loop.
 *
 * A policy is a list of rules, one per (network, asset): a per-transaction cap, one or more caps over
 * rolling windows (a day and a month, say), and an optional payee allowlist. Anything no rule covers is refused (fail closed). Amounts are
 * decimals in whole units of the asset; assets are the chain's unspoofable identity (`CODE:ISSUER` on
 * Stellar, the lowercase token contract on EVM), exactly as in a record's `settlement.asset`.
 *
 * Zero dependencies: this file knows the network table and nothing else.
 */
import { networkFor, parseUnits, type Caip2 } from './networks.js';

export const DEFAULT_WINDOW_SECONDS = 86_400;

/** A cap over a rolling window: at most `max` (whole units) signed within the last `seconds`. */
export interface SpendWindow {
  seconds: number;
  max: string;
}

/**
 * One rule per (network, asset). Every window is checked on its own; a rule needs at least one, given as
 * `perWindow` (+ `windowSeconds`), as `windows`, or both.
 */
export interface SpendRule {
  network: Caip2;
  /** `CODE:ISSUER` on Stellar, the token contract on EVM. Must be pinned in NETWORKS. */
  asset: string;
  /** Most one signature may move, whole units ("0.05"). */
  perTx: string;
  /** Most all signatures together may move within `windowSeconds`, whole units ("5"). */
  perWindow?: string;
  /** Rolling window length for `perWindow`. Default 86 400 (one day). */
  windowSeconds?: number;
  /** Further rolling windows, each capped on its own: `[{ seconds: 86400, max: '5' }, { seconds: 2592000, max: '50' }]`. */
  windows?: SpendWindow[];
  /** When set, the only addresses this rule may pay. */
  payTo?: string[];
}

export interface SpendPolicy {
  rules: SpendRule[];
  /** RFC 3339; after it every spend is refused until the owner sets a new policy. */
  expiresAt?: string;
}

/** What a signature would move, as read from the payload itself (never from the agent's word). */
export interface SpendIntent {
  network: Caip2;
  asset: string;
  /** Base units. */
  amount: bigint;
  from: string;
  payTo: string;
}

export interface SpendEntry extends SpendIntent {
  at: Date;
  /** The mandate the signer enforced for this signature, when it enforced one (mandate.ts). */
  mandateId?: string;
}

/**
 * Where signed spends are counted. The default is in memory, so a restart forgets the window: give the
 * signer a persistent ledger in production. A spend is counted when it is SIGNED, whether or not it ever
 * settles, so the window can only over-count.
 *
 * Counters belong to the wallet, never to a policy or a mandate: replacing either never resets a window.
 */
export interface SpendLedger {
  /**
   * Base units signed for (network, asset) at or after `since`; only by `wallet` when it is given. A ledger
   * that ignores `wallet` sums every wallet, which over-counts and so stays safe.
   */
  total(network: Caip2, asset: string, since: Date, wallet?: string): Promise<bigint>;
  add(entry: SpendEntry): Promise<void>;
}

export type SpendRefusalReason =
  | 'policy_expired' | 'no_rule' | 'pay_to_not_allowed' | 'bad_amount' | 'over_per_tx' | 'over_window'
  | 'unknown_wallet' | 'unknown_asset' | 'wrong_network' | 'unsupported_payload' | 'bad_payload' | 'bad_validity'
  /** Reserved for an owner-approval step above a threshold; no code path produces it yet. */
  | 'needs_approval'
  /** Mandates (signer.ts with `mandate.mode` set): none loaded or none for this wallet; one that fails validation or its signature; outside notBefore/expiresAt. */
  | 'no_mandate' | 'bad_mandate' | 'mandate_expired';

export interface SpendRefusal extends Error {
  code: 'spend_refused';
  reason: SpendRefusalReason;
}

export const spendRefusal = (reason: SpendRefusalReason): SpendRefusal =>
  Object.assign(new Error(`agentenact: spend refused: ${reason}`), { code: 'spend_refused' as const, reason });

export const isSpendRefusal = (e: unknown): e is SpendRefusal =>
  !!e && typeof e === 'object' && (e as { code?: unknown }).code === 'spend_refused';

interface CompiledRule {
  network: Caip2;
  asset: string;
  decimals: number;
  perTx: bigint;
  /** Ascending by length. */
  windows: { ms: number; max: bigint }[];
  payTo: Set<string> | null;
}

export interface CompiledPolicy {
  rules: CompiledRule[];
  expiresAt: number | null;
}

const isEvm = (network: Caip2) => network.startsWith('eip155:');
/** EVM addresses compare case-insensitively; Stellar strkeys are exact. */
export const normalizeAddress = (network: Caip2, a: string): string => (isEvm(network) ? a.toLowerCase() : a);

function cap(value: string, decimals: number, what: string): bigint {
  let v: bigint;
  try {
    v = parseUnits(value, decimals);
  } catch {
    throw new Error(`agentenact: bad ${what} ${value}`);
  }
  if (v <= 0n) throw new Error(`agentenact: ${what} must be positive`);
  return v;
}

/** Validate a policy against the network table. Throws on an unknown network or asset, a bad cap, or a duplicate rule. */
export function compilePolicy(p: SpendPolicy): CompiledPolicy {
  const seen = new Set<string>();
  const rules = p.rules.map((r): CompiledRule => {
    const net = networkFor(r.network);
    const asset = normalizeAddress(r.network, r.asset);
    const pinned = Object.values(net.assets).find((a) => a.asset === asset);
    if (!pinned) throw new Error(`agentenact: unknown asset ${r.asset} on ${r.network}`);
    const key = `${r.network} ${asset}`;
    if (seen.has(key)) throw new Error(`agentenact: duplicate rule for ${key}`);
    seen.add(key);
    const perTx = cap(r.perTx, pinned.decimals, 'perTx');
    const given: SpendWindow[] = [
      ...(r.perWindow !== undefined ? [{ seconds: r.windowSeconds ?? DEFAULT_WINDOW_SECONDS, max: r.perWindow }] : []),
      ...(r.windows ?? []),
    ];
    if (r.perWindow === undefined && r.windowSeconds !== undefined) throw new Error(`agentenact: windowSeconds without perWindow for ${key}`);
    if (given.length === 0) throw new Error(`agentenact: no window for ${key}`);
    const windows = given.map((w) => {
      if (!Number.isInteger(w.seconds) || w.seconds < 1) throw new Error(`agentenact: bad window seconds for ${key}`);
      const max = cap(w.max, pinned.decimals, 'window max');
      if (perTx > max) throw new Error(`agentenact: perTx exceeds a window max for ${key}`);
      return { ms: w.seconds * 1000, max };
    }).sort((a, b) => a.ms - b.ms);
    for (let i = 1; i < windows.length; i++) {
      if (windows[i]!.ms === windows[i - 1]!.ms) throw new Error(`agentenact: two windows of the same length for ${key}`);
    }
    return {
      network: r.network, asset, decimals: pinned.decimals, perTx, windows,
      payTo: r.payTo ? new Set(r.payTo.map((a) => normalizeAddress(r.network, a))) : null,
    };
  });
  let expiresAt: number | null = null;
  if (p.expiresAt !== undefined) {
    expiresAt = Date.parse(p.expiresAt);
    if (Number.isNaN(expiresAt)) throw new Error(`agentenact: bad expiresAt ${p.expiresAt}`);
  }
  return { rules, expiresAt };
}

/**
 * Evaluate one intent without throwing: the reason the policy refuses it, or null when it fits. `spent` returns what
 * the ledger already counts since a time; it is asked once per window. Use it for a shadow policy, which reports
 * what it would refuse while another policy decides.
 */
export async function evaluateSpend(
  policy: CompiledPolicy,
  intent: SpendIntent,
  spent: (since: Date) => Promise<bigint>,
  now: Date,
): Promise<SpendRefusalReason | null> {
  if (policy.expiresAt !== null && now.getTime() >= policy.expiresAt) return 'policy_expired';
  const asset = normalizeAddress(intent.network, intent.asset);
  const rule = policy.rules.find((r) => r.network === intent.network && r.asset === asset);
  if (!rule) return 'no_rule';
  if (intent.amount <= 0n) return 'bad_amount';
  if (rule.payTo && !rule.payTo.has(normalizeAddress(intent.network, intent.payTo))) return 'pay_to_not_allowed';
  if (intent.amount > rule.perTx) return 'over_per_tx';
  for (const w of rule.windows) {
    const already = await spent(new Date(now.getTime() - w.ms));
    if (already + intent.amount > w.max) return 'over_window';
  }
  return null;
}

/** Check one intent, as evaluateSpend. Throws a `spend_refused` error; returns nothing on success. */
export async function checkSpend(
  policy: CompiledPolicy,
  intent: SpendIntent,
  spent: (since: Date) => Promise<bigint>,
  now: Date,
): Promise<void> {
  const reason = await evaluateSpend(policy, intent, spent, now);
  if (reason !== null) throw spendRefusal(reason);
}

/** In-memory ledger. Forgets everything on restart; fine for tests and a single short-lived process. */
export function createMemoryLedger(): SpendLedger & { entries(): readonly SpendEntry[] } {
  const entries: SpendEntry[] = [];
  return {
    async total(network, asset, since, wallet) {
      const a = normalizeAddress(network, asset);
      const w = wallet === undefined ? undefined : normalizeAddress(network, wallet);
      let sum = 0n;
      for (const e of entries) {
        if (e.network !== network || normalizeAddress(network, e.asset) !== a || e.at.getTime() < since.getTime()) continue;
        if (w !== undefined && normalizeAddress(network, e.from) !== w) continue;
        sum += e.amount;
      }
      return sum;
    },
    async add(entry) {
      entries.push(entry);
    },
    entries: () => entries,
  };
}
