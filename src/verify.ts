import type { ChainAdapter, Settlement } from './adapter.js';
import {
  createEnactmentError,
  parseRecord,
  recordDigest,
  type EnactmentErrorCode,
  type EnactmentRecord,
  type UnsignedEnactmentRecord,
} from './record.js';
import { isEvmChain, mandateId, parseMandate, verifyMandateSignature, type Mandate, type MandateVerifiers } from './mandate.js';
import { networkFor, parseUnits } from './networks.js';

export type VerifyCheck = 'signature' | 'settlement' | 'timing' | 'identity';

export type VerifyFailure =
  | { check: 'signature'; reason: 'invalid_signature' | 'alg_mismatch' | 'chain_mismatch' }
  | { check: 'settlement'; reason: 'not_found' | 'history_unavailable' | 'no_matching_payment' }
  | { check: 'timing'; reason: 'issued_before_settlement' | 'issued_after_window' }
  | { check: 'identity'; reason: 'unregistered' | 'address_not_bound' }
  | { check: 'record'; reason: EnactmentErrorCode; message: string };

export type MandateCheckReason =
  | 'bad_mandate' | 'id_mismatch' | 'bad_signature' | 'unsupported_signer' | 'payer_mismatch' | 'no_rule'
  | 'bad_amount' | 'over_per_tx' | 'pay_to_not_allowed' | 'outside_validity';

/**
 * The fifth check, for a v0.3 record only: does the buyer's mandate the record names allow this payment? It runs only
 * after the four record checks pass, and judges the VERIFIED settlement: its payer, payee, amount, asset and chain time
 * (notBefore ≤ settlement time < expiresAt), never the seller-written issuedAt.
 * `not_supplied` when the caller gave no mandate (or its resolver found none). Revocation and window totals need
 * chain reads and the buyer's ledger; this version reports them `not_checked`. It never changes `ok`, which stays the
 * verdict of the four record checks.
 */
export interface MandateVerdict {
  /** `skipped` when one of the four record checks failed: a mandate is never judged against unverified data. */
  status: 'ok' | 'failed' | 'not_supplied' | 'skipped';
  reason?: MandateCheckReason;
  /** The id the record carries. */
  mandateId: string;
  revocation: 'not_checked';
  windows: 'not_checked';
}

export interface VerifyResult {
  ok: boolean;
  checks: Record<VerifyCheck, 'pass' | 'fail' | 'skipped'>;
  failure?: VerifyFailure;
  settlement?: Settlement;
  /** Present for v0.3 records only. */
  mandate?: MandateVerdict;
}

export interface VerifyOptions {
  /** Max seconds between settlement close and issuedAt. Default 86400 (24h). */
  windowSeconds?: number;
  /**
   * The buyer's mandate for a v0.3 record, or a resolver from the record's mandate id to it (null when unknown).
   * Mandates are private by default: the buyer hands one over when a check or a dispute needs it.
   */
  mandate?: Mandate | ((id: string) => Promise<unknown | null>);
  /** Chain code for the mandate's owner signature: `mandateVerifiers` from `agentenact/signer`. Without it the check fails as `unsupported_signer`. */
  mandateVerifiers?: MandateVerifiers;
}

const DEFAULT_WINDOW_SECONDS = 86_400;
// A settlement's time is its block's timestamp, which can lie after the moment the tx is confirmed: Base's 200 ms
// blocks share one whole-second `timestamp`, and a receipt can arrive before it (a record signed at once predated its
// block by 53 ms on Base Sepolia, 2026-12-15). issuedAt is the signer's own claim, so this bound is a sanity check, not
// a security boundary: the record still binds the settlement tx, payer, payee and amount.
const SETTLEMENT_CLOCK_SKEW_MS = 5_000;

/** Sign an unsigned record with the adapter's scheme. The secret never leaves this call. */
export async function signRecord(
  unsigned: UnsignedEnactmentRecord,
  adapter: ChainAdapter,
  secret: Uint8Array,
): Promise<EnactmentRecord> {
  if (unsigned.agent.chain !== adapter.chain) {
    throw createEnactmentError(
      'bad_chain',
      `record agent.chain ${unsigned.agent.chain} does not match adapter chain ${adapter.chain}`,
    );
  }
  const digest = await recordDigest(unsigned);
  const value = await adapter.sign(digest, secret);
  return { ...unsigned, sig: { alg: adapter.sigAlg, value } };
}

/** Decimal-string equality ignoring leading/trailing zeros: "0.01" == "0.0100000". */
function amountsEqual(a: string, b: string): boolean {
  const norm = (s: string) => {
    const [int = '0', frac = ''] = s.split('.');
    return `${int.replace(/^0+(?=\d)/, '')}.${frac.replace(/0+$/, '')}`;
  };
  return norm(a) === norm(b);
}

/**
 * Four checks in dependency order; the first failure short-circuits and the
 * remaining checks are reported as `skipped`. Never throws for a bad record —
 * malformed input is reported as `{ check: 'record' }`.
 */
export async function verifyRecord(
  input: unknown,
  adapter: ChainAdapter,
  opts: VerifyOptions = {},
): Promise<VerifyResult> {
  const checks: VerifyResult['checks'] = {
    signature: 'skipped',
    settlement: 'skipped',
    timing: 'skipped',
    identity: 'skipped',
  };
  let mandate: MandateVerdict | undefined;
  const skippedMandate = (r: EnactmentRecord): MandateVerdict | undefined =>
    r.v === '0.3' && r.mandate
      ? { status: 'skipped', mandateId: r.mandate.sha256, revocation: 'not_checked', windows: 'not_checked' }
      : undefined;
  const fail = (failure: VerifyFailure, settlement?: Settlement): VerifyResult => {
    if (failure.check !== 'record') checks[failure.check] = 'fail';
    return {
      ok: false, checks, failure,
      ...(settlement ? { settlement } : {}),
      ...(mandate ? { mandate } : {}),
    };
  };

  let record: EnactmentRecord;
  try {
    record = parseRecord(input);
  } catch (err) {
    const e = err as { code?: EnactmentErrorCode; message?: string };
    return fail({ check: 'record', reason: e.code ?? 'malformed', message: e.message ?? 'invalid record' });
  }
  // Until the four checks pass, the mandate verdict is `skipped`.
  mandate = skippedMandate(record);

  // 1. signature
  if (record.agent.chain !== adapter.chain) return fail({ check: 'signature', reason: 'chain_mismatch' });
  if (record.sig.alg !== adapter.sigAlg) return fail({ check: 'signature', reason: 'alg_mismatch' });
  const digest = await recordDigest(record);
  if (!(await adapter.verify(digest, record.sig.value, record.agent.address))) {
    return fail({ check: 'signature', reason: 'invalid_signature' });
  }
  checks.signature = 'pass';

  // 2. settlement
  const payments = await adapter.readSettlement(record.settlement.ref);
  if (payments.length === 0) {
    const reason = (await issuedBeforeHistory(record, adapter)) ? 'history_unavailable' : 'not_found';
    return fail({ check: 'settlement', reason });
  }
  const settlement = payments.find(
    (p) =>
      p.payee === record.agent.address &&
      p.payer === record.settlement.payer &&
      p.asset === record.settlement.asset &&
      amountsEqual(p.amount, record.settlement.amount),
  );
  if (!settlement) return fail({ check: 'settlement', reason: 'no_matching_payment' });
  checks.settlement = 'pass';

  // 3. timing
  const settledAt = Date.parse(settlement.at);
  const issuedAt = Date.parse(record.issuedAt);
  if (issuedAt < settledAt - SETTLEMENT_CLOCK_SKEW_MS) return fail({ check: 'timing', reason: 'issued_before_settlement' }, settlement);
  const window = (opts.windowSeconds ?? DEFAULT_WINDOW_SECONDS) * 1000;
  if (issuedAt - settledAt > window) return fail({ check: 'timing', reason: 'issued_after_window' }, settlement);
  checks.timing = 'pass';

  // 4. identity (only when declared)
  if (record.agent.agentId !== undefined) {
    const binding = await adapter.resolveIdentity(record.agent.agentId);
    if (!binding) return fail({ check: 'identity', reason: 'unregistered' }, settlement);
    const bound = binding.owner === record.agent.address || binding.wallet === record.agent.address;
    if (!bound) return fail({ check: 'identity', reason: 'address_not_bound' }, settlement);
    checks.identity = 'pass';
  }

  if (record.v === '0.3' && record.mandate) mandate = await checkMandate(record.mandate.sha256, settlement, opts);
  return mandate ? { ok: true, checks, settlement, mandate } : { ok: true, checks, settlement };
}

/** Decimal whole units → base units, tolerating trailing zeros past the asset's precision ("0.0100000" for 6 decimals). */
function baseUnits(amount: string, decimals: number): bigint {
  const trimmed = amount.includes('.') ? amount.replace(/0+$/, '').replace(/\.$/, '') : amount;
  return parseUnits(trimmed, decimals);
}

/** `s` is the settlement read from the chain and matched to the record: its payee is the record's signer. */
async function checkMandate(id: string, s: Settlement, opts: VerifyOptions): Promise<MandateVerdict> {
  const verdict = (status: MandateVerdict['status'], reason?: MandateCheckReason): MandateVerdict => ({
    status, ...(reason ? { reason } : {}), mandateId: id, revocation: 'not_checked', windows: 'not_checked',
  });
  let supplied: unknown;
  try {
    supplied = typeof opts.mandate === 'function' ? await opts.mandate(id) : opts.mandate;
  } catch {
    supplied = null;
  }
  if (supplied === undefined || supplied === null) return verdict('not_supplied');
  try {
    let m: Mandate;
    try {
      m = parseMandate(supplied);
    } catch {
      return verdict('failed', 'bad_mandate');
    }
    if ((await mandateId(m)) !== id) return verdict('failed', 'id_mismatch');
    const sig = await verifyMandateSignature(m, opts.mandateVerifiers ?? {});
    if (!sig.ok) return verdict('failed', sig.reason);

    const evm = isEvmChain(s.chain);
    const same = (a: string, b: string) => (evm ? a.toLowerCase() === b.toLowerCase() : a === b);
    if (!m.agents.some((x) => x.chain === s.chain && same(x.address, s.payer))) return verdict('failed', 'payer_mismatch');
    const rule = m.rules.find((r) => networkFor(r.network).chain === s.chain && same(r.asset, s.asset));
    if (!rule) return verdict('failed', 'no_rule');
    const decimals = Object.values(networkFor(rule.network).assets).find((a) => a.asset === rule.asset)!.decimals;
    let amount: bigint;
    try {
      amount = baseUnits(s.amount, decimals);
    } catch {
      return verdict('failed', 'bad_amount');
    }
    if (amount <= 0n) return verdict('failed', 'bad_amount');
    if (amount > parseUnits(rule.perTx, decimals)) return verdict('failed', 'over_per_tx');
    if (rule.payTo && !rule.payTo.some((p) => same(p, s.payee))) return verdict('failed', 'pay_to_not_allowed');
    const at = Date.parse(s.at);
    if (at < Date.parse(m.notBefore) || at >= Date.parse(m.expiresAt)) return verdict('failed', 'outside_validity');
    return verdict('ok');
  } catch {
    return verdict('failed', 'bad_mandate');
  }
}

/**
 * True when the record claims a time before the oldest ledger the adapter can
 * read: its settlement may have existed and been reset or pruned away. Still a
 * failure, never a pass; it only stops calling such a record "not found".
 */
async function issuedBeforeHistory(record: EnactmentRecord, adapter: ChainAdapter): Promise<boolean> {
  if (!adapter.historyStart) return false;
  try {
    const start = await adapter.historyStart();
    return start !== null && Date.parse(record.issuedAt) < Date.parse(start);
  } catch {
    return false;
  }
}
