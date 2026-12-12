/**
 * Mandate (`agentenact.mandate/1`): the spend policy, signed by the human who owns the agent.
 *
 * A policy signer in `enforce` mode (signer.ts) loads a policy only from a mandate whose owner signature verifies,
 * and the buyer names the mandate on a paid request with the `AgentEnact-Mandate: <id>` header.
 *
 * Mandate id = sha256(canonicalBytes(mandate)), lowercase hex. Canonical form is JSON with a FIXED key order (below),
 * no whitespace, `sig` excluded, absent optional fields omitted, built like a record (record.ts). There is exactly one
 * spelling of each mandate: input that is not already canonical (an uppercase EVM address, an unsorted payee list,
 * "0.050") is rejected, never normalised, so one mandate can never get two ids. `normalizeMandate` puts a draft in
 * canonical form before it is signed.
 *
 * Field names follow AP2's open payment mandate constraints where one exists:
 *   AP2 `payment.amount_range` (max)  → `rules[].perTx`
 *   AP2 `payment.allowed_payees`      → `rules[].payTo`
 *   AP2 `payment.budget`              → `rules[].windows` (rolling: `{ seconds, max }`)
 *   AP2 mandate expiry                → `expiresAt` (with `notBefore`)
 * AP2 has no asset or address fields; `network` and `asset` are ours. There is no free-text purpose field.
 *
 * Signatures (checked by `verifyMandateSignature`, with the chain code injected):
 *   EVM principal     → `secp256k1-eip712`: EIP-712 typed data (`mandateTypedData`), 0x-hex signature.
 *   Stellar G… owner  → `ed25519` over the 32-byte mandate id, hex signature.
 *   Stellar C… passkey, Solana, ERC-1271 smart wallets → `unsupported_signer` for now.
 *
 * Revocation: the mandate names where its revocation is published (EAS `revokeOffchain(id)` on Base) and whose
 * entry counts. Reading it is not part of this module.
 *
 * Zero dependencies: this file knows the network table, the policy compiler and sha256, nothing else.
 */
import { CHAINS, bytesToHex, hexToBytes, sha256, type Chain } from './record.js';
import { networkFor, type Caip2 } from './networks.js';
import { compilePolicy, type SpendPolicy } from './policy.js';

export const MANDATE_VERSION = '1' as const;
/** HTTP header a buyer sends on a paid request to name the mandate it pays under: 64 lowercase hex. */
export const MANDATE_HEADER = 'AgentEnact-Mandate' as const;
export const MANDATE_ID_RE = /^[0-9a-f]{64}$/;

export const MANDATE_MIN_SECONDS = 7 * 86_400;
export const MANDATE_MAX_SECONDS = 90 * 86_400;
export const MAX_MANDATE_RULES = 32;
export const MAX_MANDATE_AGENTS = 8;
export const MAX_RULE_WINDOWS = 8;
export const MAX_RULE_PAYEES = 64;
export const MAX_REVOKERS = 8;

export type MandateSigAlg = 'secp256k1-eip712' | 'ed25519';
export const MANDATE_SIG_ALGS: readonly MandateSigAlg[] = ['secp256k1-eip712', 'ed25519'];

export interface MandateRule {
  network: Caip2;
  /** The pinned asset exactly as NETWORKS spells it: `CODE:ISSUER` on Stellar, the lowercase token contract on EVM. */
  asset: string;
  /** Most one payment may move, whole units, canonical decimal ("0.05"). AP2 amount_range. */
  perTx: string;
  /** Rolling budgets, ascending by `seconds`, each checked on its own. AP2 budget. */
  windows: { seconds: number; max: string }[];
  /** When set: the only payees, sorted, unique, non-empty. AP2 allowed_payees. */
  payTo?: string[];
}

export interface MandateAgent {
  chain: Chain;
  address: string;
  agentId?: string;
}

export interface UnsignedMandate {
  v: typeof MANDATE_VERSION;
  /** Who signs: the on-chain owner of every listed agent identity (an agentId's owner; checked by registry reads later, not by this module). */
  principal: { chain: Chain; address: string };
  /**
   * The paying wallets the signer holds, one signature for all of them (a Stellar and a Base wallet, say). Sorted by
   * chain, then address; unique; 1 to MAX_MANDATE_AGENTS. Every rule's network must be on the chain of one of them.
   */
  agents: MandateAgent[];
  /** Sorted by `network`, then `asset`; one rule per pair. */
  rules: MandateRule[];
  /** RFC 3339 UTC, whole seconds, `Z`. Lifetime (expiresAt − notBefore) is 7 to 90 days. */
  notBefore: string;
  expiresAt: string;
  /** 16 random bytes, lowercase hex. */
  nonce: string;
  /** Where a revocation of this mandate's id is published, and whose entry counts (sorted, unique, lowercase). */
  revocation: { method: 'eas-offchain'; network: Caip2; revokers: string[] };
}

export interface Mandate extends UnsignedMandate {
  sig: { alg: MandateSigAlg; value: string };
}

export type MandateErrorCode =
  | 'malformed' | 'unsupported_version' | 'unknown_key' | 'bad_chain' | 'bad_address' | 'bad_rule'
  | 'bad_timestamp' | 'bad_lifetime' | 'bad_nonce' | 'bad_revocation' | 'bad_sig_alg';

export type MandateError = Error & { code: MandateErrorCode };

export function createMandateError(code: MandateErrorCode, message: string): MandateError {
  return Object.assign(new Error(`agentenact: ${message}`), { name: 'MandateError', code });
}

export const isMandateError = (e: unknown): e is MandateError =>
  e instanceof Error && e.name === 'MandateError' && typeof (e as { code?: unknown }).code === 'string';

// ─── validation ─────────────────────────────────────────────────────────────

const EVM_CHAINS: readonly Chain[] = ['celo', 'arc', 'base', 'arbitrum', 'avalanche', 'polygon'];
const NONCE_RE = /^[0-9a-f]{32}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const DECIMAL_RE = /^(0|[1-9]\d*)(\.\d*[1-9])?$/;
const EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const STELLAR_ACCOUNT_RE = /^G[A-Z2-7]{55}$/;
const STELLAR_ANY_RE = /^[GC][A-Z2-7]{55}$/;
const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const AGENT_ID_RE = /^(0|[1-9]\d*)$/;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compareAgents = (a: MandateAgent, b: MandateAgent) => cmp(a.chain, b.chain) || cmp(a.address, b.address);
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
export const isEvmChain = (c: Chain): boolean => EVM_CHAINS.includes(c);

function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) throw createMandateError('unknown_key', `${path}.${k} is not a mandate field`);
  }
}

function object(v: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  if (!isObject(v)) throw createMandateError('malformed', `${path} must be an object`);
  onlyKeys(v, allowed, path);
  return v;
}

function chainOf(v: unknown, path: string): Chain {
  if (typeof v !== 'string' || !(CHAINS as readonly string[]).includes(v)) throw createMandateError('bad_chain', `${path} is not a known chain`);
  return v as Chain;
}

/** `principal` may be a Stellar contract (C…, a passkey wallet); a paying `agent` is always an account. */
function addressOn(chain: Chain, v: unknown, path: string, contractOk = false): string {
  const ok = typeof v === 'string' && (
    isEvmChain(chain) ? EVM_ADDRESS_RE.test(v)
      : chain === 'stellar' ? (contractOk ? STELLAR_ANY_RE : STELLAR_ACCOUNT_RE).test(v)
        : SOLANA_ADDRESS_RE.test(v));
  if (!ok) throw createMandateError('bad_address', `${path} is not a ${chain} address in canonical form${isEvmChain(chain) ? ' (lowercase 0x hex)' : ''}`);
  return v as string;
}

function sortedUnique(list: string[], path: string): void {
  for (let i = 1; i < list.length; i++) {
    if (!(list[i - 1]! < list[i]!)) throw createMandateError('malformed', `${path} must be sorted and unique`);
  }
}

function decimal(v: unknown, path: string): string {
  if (typeof v !== 'string' || !DECIMAL_RE.test(v)) throw createMandateError('bad_rule', `${path} must be a canonical decimal ("0.05", not "0.050" or ".05")`);
  return v;
}

function parseRule(v: unknown, i: number): MandateRule {
  const path = `rules[${i}]`;
  const r = object(v, path, ['network', 'asset', 'perTx', 'windows', 'payTo']);
  if (typeof r.network !== 'string') throw createMandateError('bad_rule', `${path}.network must be a string`);
  let chain: Chain;
  try {
    chain = networkFor(r.network).chain;
  } catch {
    throw createMandateError('bad_rule', `${path}.network ${r.network} is not supported`);
  }
  const network = r.network as Caip2;
  if (typeof r.asset !== 'string') throw createMandateError('bad_rule', `${path}.asset must be a string`);
  if (!Object.values(networkFor(network).assets).some((a) => a.asset === r.asset)) {
    throw createMandateError('bad_rule', `${path}.asset ${r.asset} is not pinned on ${network}`);
  }
  const perTx = decimal(r.perTx, `${path}.perTx`);
  if (!Array.isArray(r.windows) || r.windows.length === 0 || r.windows.length > MAX_RULE_WINDOWS) {
    throw createMandateError('bad_rule', `${path}.windows must hold 1 to ${MAX_RULE_WINDOWS} windows`);
  }
  const windows = r.windows.map((w, j) => {
    const o = object(w, `${path}.windows[${j}]`, ['seconds', 'max']);
    if (typeof o.seconds !== 'number' || !Number.isInteger(o.seconds) || o.seconds < 1 || o.seconds > 0xffffffff) {
      throw createMandateError('bad_rule', `${path}.windows[${j}].seconds must be an integer from 1 to 2^32-1 (EIP-712 uint32)`);
    }
    return { seconds: o.seconds, max: decimal(o.max, `${path}.windows[${j}].max`) };
  });
  for (let j = 1; j < windows.length; j++) {
    if (!(windows[j - 1]!.seconds < windows[j]!.seconds)) throw createMandateError('bad_rule', `${path}.windows must ascend by seconds`);
  }
  const rule: MandateRule = { network, asset: r.asset, perTx, windows };
  if (r.payTo !== undefined) {
    if (!Array.isArray(r.payTo) || r.payTo.length === 0 || r.payTo.length > MAX_RULE_PAYEES) {
      throw createMandateError('bad_rule', `${path}.payTo must hold 1 to ${MAX_RULE_PAYEES} addresses when present`);
    }
    const payTo = r.payTo.map((a, j) => addressOn(chain, a, `${path}.payTo[${j}]`));
    sortedUnique(payTo, `${path}.payTo`);
    rule.payTo = payTo;
  }
  return rule;
}

function time(v: unknown, path: string): number {
  if (typeof v !== 'string' || !TIME_RE.test(v)) throw createMandateError('bad_timestamp', `${path} must be RFC 3339 UTC, whole seconds, Z`);
  const t = Date.parse(v);
  if (Number.isNaN(t) || new Date(t).toISOString().replace('.000Z', 'Z') !== v) throw createMandateError('bad_timestamp', `${path} is not a real time`);
  return t;
}

/** Validate an unsigned mandate (a `sig` key, if present, is ignored). Throws MandateError. Returns a fresh copy. */
export function parseUnsignedMandate(input: unknown): UnsignedMandate {
  const m = object(input, 'mandate', ['v', 'principal', 'agents', 'rules', 'notBefore', 'expiresAt', 'nonce', 'revocation', 'sig']);
  if (m.v !== MANDATE_VERSION) throw createMandateError('unsupported_version', `unsupported mandate version ${String(m.v)}`);

  const p = object(m.principal, 'principal', ['chain', 'address']);
  const pChain = chainOf(p.chain, 'principal.chain');
  const principal = { chain: pChain, address: addressOn(pChain, p.address, 'principal.address', true) };

  if (!Array.isArray(m.agents) || m.agents.length === 0 || m.agents.length > MAX_MANDATE_AGENTS) {
    throw createMandateError('malformed', `agents must hold 1 to ${MAX_MANDATE_AGENTS} wallets`);
  }
  const agents = m.agents.map((x, i): MandateAgent => {
    const a = object(x, `agents[${i}]`, ['chain', 'address', 'agentId']);
    const chain = chainOf(a.chain, `agents[${i}].chain`);
    const agent: MandateAgent = { chain, address: addressOn(chain, a.address, `agents[${i}].address`) };
    if (a.agentId !== undefined) {
      if (typeof a.agentId !== 'string' || !AGENT_ID_RE.test(a.agentId)) throw createMandateError('malformed', `agents[${i}].agentId must be a decimal integer string`);
      agent.agentId = a.agentId;
    }
    return agent;
  });
  for (let i = 1; i < agents.length; i++) {
    if (compareAgents(agents[i - 1]!, agents[i]!) >= 0) throw createMandateError('malformed', 'agents must be sorted by chain, then address, and unique');
  }

  if (!Array.isArray(m.rules) || m.rules.length === 0 || m.rules.length > MAX_MANDATE_RULES) {
    throw createMandateError('bad_rule', `rules must hold 1 to ${MAX_MANDATE_RULES} rules`);
  }
  const rules = m.rules.map(parseRule);
  for (const [i, r] of rules.entries()) {
    const chain = networkFor(r.network).chain;
    if (!agents.some((a) => a.chain === chain)) throw createMandateError('bad_rule', `rules[${i}] is on ${chain}, where no listed agent pays`);
  }
  sortedUnique(rules.map((r) => `${r.network} ${r.asset}`), 'rules (by network, then asset)');

  const notBefore = time(m.notBefore, 'notBefore');
  const expiresAt = time(m.expiresAt, 'expiresAt');
  const life = (expiresAt - notBefore) / 1000;
  if (life < MANDATE_MIN_SECONDS || life > MANDATE_MAX_SECONDS) throw createMandateError('bad_lifetime', 'a mandate lives 7 to 90 days');

  if (typeof m.nonce !== 'string' || !NONCE_RE.test(m.nonce)) throw createMandateError('bad_nonce', 'nonce must be 32 lowercase hex chars');

  const rv = object(m.revocation, 'revocation', ['method', 'network', 'revokers']);
  if (rv.method !== 'eas-offchain') throw createMandateError('bad_revocation', 'revocation.method must be eas-offchain');
  let revNetwork: Caip2;
  try {
    if (typeof rv.network !== 'string' || networkFor(rv.network).chain !== 'base') throw new Error();
    revNetwork = rv.network as Caip2;
  } catch {
    throw createMandateError('bad_revocation', 'revocation.network must be a Base network (EAS predeploy)');
  }
  if (!Array.isArray(rv.revokers) || rv.revokers.length === 0 || rv.revokers.length > MAX_REVOKERS) {
    throw createMandateError('bad_revocation', `revocation.revokers must hold 1 to ${MAX_REVOKERS} addresses`);
  }
  const revokers = rv.revokers.map((x, i) => {
    if (typeof x !== 'string' || !EVM_ADDRESS_RE.test(x)) throw createMandateError('bad_revocation', `revocation.revokers[${i}] must be a lowercase EVM address`);
    return x;
  });
  sortedUnique(revokers, 'revocation.revokers');
  // An EVM owner can always revoke its own mandate; nobody can be listed in its place.
  if (isEvmChain(principal.chain) && !revokers.includes(principal.address)) {
    throw createMandateError('bad_revocation', 'revocation.revokers must include an EVM principal');
  }

  const out: UnsignedMandate = {
    v: MANDATE_VERSION, principal, agents, rules,
    notBefore: m.notBefore as string, expiresAt: m.expiresAt as string, nonce: m.nonce,
    revocation: { method: 'eas-offchain', network: revNetwork, revokers },
  };
  // Caps, decimals and perTx ≤ every window go through the same compiler the signer uses.
  try {
    compilePolicy(mandateRulesToPolicy(out));
  } catch (e) {
    throw createMandateError('bad_rule', (e as Error).message.replace(/^agentenact: /, ''));
  }
  return out;
}

export function parseMandate(input: unknown): Mandate {
  const unsigned = parseUnsignedMandate(input);
  const sig = object((input as Record<string, unknown>).sig, 'sig', ['alg', 'value']);
  if (typeof sig.alg !== 'string' || !(MANDATE_SIG_ALGS as readonly string[]).includes(sig.alg)) {
    throw createMandateError('bad_sig_alg', `sig.alg must be one of ${MANDATE_SIG_ALGS.join(', ')}`);
  }
  if (typeof sig.value !== 'string' || sig.value.length === 0) throw createMandateError('malformed', 'sig.value must be a non-empty string');
  return { ...unsigned, sig: { alg: sig.alg as MandateSigAlg, value: sig.value } };
}

/**
 * Put a draft in canonical form before signing: lowercase EVM addresses, sorted unique payees and revokers, windows
 * ascending, rules sorted. It does not invent values or fix decimals; the result still goes through validation.
 */
export function normalizeMandate(draft: UnsignedMandate): UnsignedMandate {
  const evmLower = (chain: Chain, a: string) => (isEvmChain(chain) ? a.toLowerCase() : a);
  const uniq = (xs: string[]) => [...new Set(xs)].sort();
  const rules = draft.rules.map((r): MandateRule => {
    const chain = networkFor(r.network).chain;
    const rule: MandateRule = {
      network: r.network, asset: evmLower(chain, r.asset), perTx: r.perTx,
      windows: [...r.windows].map((w) => ({ seconds: w.seconds, max: w.max })).sort((x, y) => x.seconds - y.seconds),
    };
    if (r.payTo !== undefined) rule.payTo = uniq(r.payTo.map((a) => evmLower(chain, a)));
    return rule;
  }).sort((x, y) => (`${x.network} ${x.asset}` < `${y.network} ${y.asset}` ? -1 : 1));
  const agents = draft.agents.map((a): MandateAgent => {
    const out: MandateAgent = { chain: a.chain, address: evmLower(a.chain, a.address) };
    if (a.agentId !== undefined) out.agentId = a.agentId;
    return out;
  }).sort(compareAgents);
  return parseUnsignedMandate({
    v: draft.v,
    principal: { chain: draft.principal.chain, address: evmLower(draft.principal.chain, draft.principal.address) },
    agents, rules, notBefore: draft.notBefore, expiresAt: draft.expiresAt, nonce: draft.nonce,
    revocation: { method: draft.revocation.method, network: draft.revocation.network, revokers: uniq(draft.revocation.revokers.map((a) => a.toLowerCase())) },
  });
}

// ─── canonical form and id ──────────────────────────────────────────────────

/**
 * Fixed-order JSON of the validated mandate, `sig` excluded:
 * v, principal{chain,address}, agents[{chain,address,agentId?}], rules[{network,asset,perTx,windows[{seconds,max}],payTo?}],
 * notBefore, expiresAt, nonce, revocation{method,network,revokers}.
 */
export function mandateCanonicalBytes(mandate: UnsignedMandate | Mandate): Uint8Array {
  const m = parseUnsignedMandate(mandate);
  const ordered = {
    v: m.v,
    principal: { chain: m.principal.chain, address: m.principal.address },
    agents: m.agents.map((a) => ({ chain: a.chain, address: a.address, agentId: a.agentId })),
    rules: m.rules.map((r) => ({
      network: r.network,
      asset: r.asset,
      perTx: r.perTx,
      windows: r.windows.map((w) => ({ seconds: w.seconds, max: w.max })),
      payTo: r.payTo,
    })),
    notBefore: m.notBefore,
    expiresAt: m.expiresAt,
    nonce: m.nonce,
    revocation: { method: m.revocation.method, network: m.revocation.network, revokers: m.revocation.revokers },
  };
  return new TextEncoder().encode(JSON.stringify(ordered));
}

/** The 32 bytes an ed25519 principal signs, and what EAS `revokeOffchain` revokes. */
export async function mandateDigest(mandate: UnsignedMandate | Mandate): Promise<Uint8Array> {
  return sha256(mandateCanonicalBytes(mandate));
}

/** sha256(canonicalBytes), 64 lowercase hex. */
export async function mandateId(mandate: UnsignedMandate | Mandate): Promise<string> {
  return bytesToHex(await mandateDigest(mandate));
}

// ─── policy ─────────────────────────────────────────────────────────────────

function mandateRulesToPolicy(m: UnsignedMandate): SpendPolicy {
  return {
    rules: m.rules.map((r) => ({
      network: r.network, asset: r.asset, perTx: r.perTx,
      windows: r.windows.map((w) => ({ seconds: w.seconds, max: w.max })),
      ...(r.payTo ? { payTo: [...r.payTo] } : {}),
    })),
    expiresAt: m.expiresAt,
  };
}

/** The SpendPolicy a signer enforces for this mandate. notBefore is the signer's to check (it has no policy field). */
export function mandateToPolicy(mandate: UnsignedMandate | Mandate): SpendPolicy {
  return mandateRulesToPolicy(parseUnsignedMandate(mandate));
}

// ─── EIP-712 ────────────────────────────────────────────────────────────────

/**
 * EIP-712 domain: a name and a version, no chainId and no verifyingContract, so one signature holds on every chain
 * and binds to no contract of ours. Replay across documents is prevented by the mandate id inside the message.
 */
export const MANDATE_EIP712_DOMAIN = { name: 'AgentEnact Mandate', version: '1' } as const;

/**
 * EIP-712 types. Flat where it can be: the principal and revocation objects become prefixed fields; agents, rules and
 * windows are struct lists. Absent optionals are the
 * empty string (`agentId`) or the empty list (`payTo`), which validation never allows as present values, so the
 * mapping is one-to-one. `mandateId` is the sha256 of the canonical bytes, so the signature commits to every field
 * even if a future field were missing here.
 */
export const MANDATE_EIP712_TYPES = {
  Mandate: [
    { name: 'mandateId', type: 'bytes32' },
    { name: 'v', type: 'string' },
    { name: 'principalChain', type: 'string' },
    { name: 'principal', type: 'string' },
    { name: 'agents', type: 'Agent[]' },
    { name: 'rules', type: 'Rule[]' },
    { name: 'notBefore', type: 'string' },
    { name: 'expiresAt', type: 'string' },
    { name: 'nonce', type: 'string' },
    { name: 'revocationMethod', type: 'string' },
    { name: 'revocationNetwork', type: 'string' },
    { name: 'revokers', type: 'string[]' },
  ],
  Agent: [
    { name: 'chain', type: 'string' },
    { name: 'address', type: 'string' },
    { name: 'agentId', type: 'string' },
  ],
  Rule: [
    { name: 'network', type: 'string' },
    { name: 'asset', type: 'string' },
    { name: 'perTx', type: 'string' },
    { name: 'windows', type: 'Window[]' },
    { name: 'payTo', type: 'string[]' },
  ],
  Window: [
    { name: 'seconds', type: 'uint32' },
    { name: 'max', type: 'string' },
  ],
} as const;

export interface MandateTypedData {
  domain: typeof MANDATE_EIP712_DOMAIN;
  types: typeof MANDATE_EIP712_TYPES;
  primaryType: 'Mandate';
  message: {
    mandateId: `0x${string}`;
    v: string;
    principalChain: string;
    principal: string;
    agents: { chain: string; address: string; agentId: string }[];
    rules: { network: string; asset: string; perTx: string; windows: { seconds: number; max: string }[]; payTo: string[] }[];
    notBefore: string;
    expiresAt: string;
    nonce: string;
    revocationMethod: string;
    revocationNetwork: string;
    revokers: string[];
  };
}

/** The typed data an EVM principal signs (`eth_signTypedData_v4`), built from the validated mandate only. */
export async function mandateTypedData(mandate: UnsignedMandate | Mandate): Promise<MandateTypedData> {
  const m = parseUnsignedMandate(mandate);
  return {
    domain: MANDATE_EIP712_DOMAIN,
    types: MANDATE_EIP712_TYPES,
    primaryType: 'Mandate',
    message: {
      mandateId: `0x${await mandateId(m)}`,
      v: m.v,
      principalChain: m.principal.chain,
      principal: m.principal.address,
      agents: m.agents.map((a) => ({ chain: a.chain, address: a.address, agentId: a.agentId ?? '' })),
      rules: m.rules.map((r) => ({
        network: r.network, asset: r.asset, perTx: r.perTx,
        windows: r.windows.map((w) => ({ seconds: w.seconds, max: w.max })),
        payTo: r.payTo ? [...r.payTo] : [],
      })),
      notBefore: m.notBefore,
      expiresAt: m.expiresAt,
      nonce: m.nonce,
      revocationMethod: m.revocation.method,
      revocationNetwork: m.revocation.network,
      revokers: [...m.revocation.revokers],
    },
  };
}

// ─── signature ──────────────────────────────────────────────────────────────

/**
 * The chain code a signature check needs, injected so this file imports none. `agentenact/signer` exports
 * `mandateVerifiers`, which loads the EVM and Stellar adapters lazily.
 */
export interface MandateVerifiers {
  /** True when `signature` (0x hex) over `typedData` recovers to `address`. EOA only. */
  eip712?(typedData: MandateTypedData, signature: string, address: string): Promise<boolean>;
  /** True when `signature` (hex) is a valid ed25519 signature of `message` (the 32-byte id) by the G… `address`. */
  ed25519?(message: Uint8Array, signature: string, address: string): Promise<boolean>;
}

export type MandateSignatureResult =
  | { ok: true; mandateId: string }
  | { ok: false; reason: 'bad_mandate' | 'bad_signature' | 'unsupported_signer'; mandateId?: string };

/**
 * Check the principal's signature on a mandate. Never throws. `bad_mandate`: the document fails validation.
 * `unsupported_signer`: a passkey (Stellar C…), Solana or other principal this version cannot check, or no verifier
 * injected for the chain. `bad_signature`: anything else that does not verify, including an alg for the wrong chain.
 */
export async function verifyMandateSignature(input: unknown, deps: MandateVerifiers): Promise<MandateSignatureResult> {
  let m: Mandate;
  let id: string;
  try {
    m = parseMandate(input);
    id = await mandateId(m);
  } catch {
    return { ok: false, reason: 'bad_mandate' };
  }
  const { chain, address } = m.principal;
  try {
    if (isEvmChain(chain)) {
      if (!deps.eip712) return { ok: false, reason: 'unsupported_signer', mandateId: id };
      if (m.sig.alg !== 'secp256k1-eip712') return { ok: false, reason: 'bad_signature', mandateId: id };
      const ok = await deps.eip712(await mandateTypedData(m), m.sig.value, address);
      return ok ? { ok: true, mandateId: id } : { ok: false, reason: 'bad_signature', mandateId: id };
    }
    if (chain === 'stellar' && STELLAR_ACCOUNT_RE.test(address)) {
      if (!deps.ed25519) return { ok: false, reason: 'unsupported_signer', mandateId: id };
      if (m.sig.alg !== 'ed25519') return { ok: false, reason: 'bad_signature', mandateId: id };
      const ok = await deps.ed25519(hexToBytes(id), m.sig.value, address);
      return ok ? { ok: true, mandateId: id } : { ok: false, reason: 'bad_signature', mandateId: id };
    }
    return { ok: false, reason: 'unsupported_signer', mandateId: id };
  } catch {
    return { ok: false, reason: 'bad_signature', mandateId: id };
  }
}
