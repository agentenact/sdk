/**
 * The fifth check: a v0.3 record's mandate verdict, from the pinned mandate vector (EVM, Base Sepolia).
 * The record and its settlement are signed and read by the real EVM adapter over a fake chain client.
 */
import { beforeAll, describe, expect, it } from 'bun:test';
import { encodeAbiParameters, keccak256, pad, toHex, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { hexToBytes, signRecord, verifyRecord, type EnactmentRecord, type UnsignedEnactmentRecord } from '../src/index.js';
import { createEvmAdapter, type EvmReadClient } from '../src/adapters/evm.js';
import { mandateTypedData, normalizeMandate, type Mandate, type UnsignedMandate } from '../src/mandate.js';
import { mandateVerifiers } from '../src/signer.js';
import { VECTORS, vectorDraft, vectorMandate } from './mandate-vectors.js';

const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const TX = `0x${'ab'.repeat(32)}` as Hex;
const ID = VECTORS.valid[0]!.id;
const PAYER = vectorMandate('evm-base-sepolia').agents[0]!.address; // the mandate's Base agent wallet pays
const SELLER_KEY = generatePrivateKey();
const SELLER = privateKeyToAccount(SELLER_KEY).address.toLowerCase();
let amount = 1_000_000n;
let payer = PAYER;
let blockAt = '2026-12-20T11:59:50Z';

const chain: EvmReadClient = {
  async getTransactionReceipt({ hash }) {
    if (hash !== TX) throw new Error('not found');
    return {
      status: 'success', blockNumber: 1n,
      logs: [{ address: USDC, topics: [keccak256(toHex('Transfer(address,address,uint256)')), pad(payer as Hex), pad(SELLER as Hex)], data: encodeAbiParameters([{ type: 'uint256' }], [amount]) }],
    };
  },
  async getBlock() { return { timestamp: BigInt(Date.parse(blockAt) / 1000) }; },
  async readContract() { return SELLER; },
};
const adapter = createEvmAdapter({ network: 'eip155:84532', client: chain });

const record = async (o: { mandate?: string; amount?: string; payer?: string; issuedAt?: string } = {}): Promise<EnactmentRecord> => {
  const unsigned: UnsignedEnactmentRecord = {
    v: '0.3',
    agent: { chain: 'base', address: SELLER },
    input: { sha256: 'a'.repeat(64) },
    output: { sha256: 'b'.repeat(64) },
    skills: [],
    mandate: { sha256: o.mandate ?? ID },
    settlement: { chain: 'base', ref: TX, payer: o.payer ?? PAYER, amount: o.amount ?? '1.000000', asset: USDC },
    issuedAt: o.issuedAt ?? '2026-12-20T12:00:00Z',
    nonce: '00'.repeat(16),
  };
  return signRecord(unsigned, adapter, hexToBytes(SELLER_KEY.slice(2)));
};
const verify = (r: EnactmentRecord, mandate: unknown = vectorMandate('evm-base-sepolia'), verifiers = mandateVerifiers) =>
  verifyRecord(r, adapter, { windowSeconds: 3600, mandate: mandate as Mandate, mandateVerifiers: verifiers });

/** The vector mandate with the seller as its only payee, re-signed by the vector owner key. */
let sellerMandate: Mandate;
beforeAll(async () => {
  const owner = privateKeyToAccount(`0x${Buffer.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('agentenact mandate vector key v1')))).toString('hex')}`);
  const draft: UnsignedMandate = normalizeMandate({ ...vectorDraft('evm-base-sepolia'), rules: [{ ...vectorDraft('evm-base-sepolia').rules[0]!, payTo: [SELLER] }] });
  sellerMandate = { ...draft, sig: { alg: 'secp256k1-eip712', value: await owner.signTypedData(await mandateTypedData(draft)) } };
});

describe('verifyRecord: the mandate verdict (v0.3)', () => {
  it('ok when the mandate allows the payment; the four checks are unchanged', async () => {
    const { mandateId } = await import('../src/mandate.js');
    const r = await verify(await record({ mandate: await mandateId(sellerMandate) }), sellerMandate);
    expect(r.ok).toBe(true);
    expect(r.checks).toEqual({ signature: 'pass', settlement: 'pass', timing: 'pass', identity: 'skipped' });
    expect(r.mandate).toEqual({ status: 'ok', mandateId: await mandateId(sellerMandate), revocation: 'not_checked', windows: 'not_checked' });
  });
  it('any listed agent may pay: a second Base wallet on the same mandate is ok, matched on chain and address', async () => {
    const { mandateId } = await import('../src/mandate.js');
    const other = '0x00000000000000000000000000000000000000dd';
    const owner = privateKeyToAccount(`0x${Buffer.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('agentenact mandate vector key v1')))).toString('hex')}`);
    const draft = normalizeMandate({ ...sellerMandate, agents: [...sellerMandate.agents, { chain: 'base', address: other }] } as UnsignedMandate);
    const two: Mandate = { ...draft, sig: { alg: 'secp256k1-eip712', value: await owner.signTypedData(await mandateTypedData(draft)) } };
    payer = other;
    try {
      const r = await verify(await record({ mandate: await mandateId(two), payer: other }), two);
      expect(r.mandate?.status).toBe('ok');
    } finally {
      payer = PAYER;
    }
  });
  it('a resolver gets the record\'s mandate id', async () => {
    const { mandateId } = await import('../src/mandate.js');
    const id = await mandateId(sellerMandate);
    let asked = '';
    const r = await verifyRecord(await record({ mandate: id }), adapter, {
      windowSeconds: 3600, mandateVerifiers, mandate: async (x) => ((asked = x), sellerMandate),
    });
    expect(asked).toBe(id);
    expect(r.mandate?.status).toBe('ok');
  });
  it('not_supplied without a mandate or when the resolver finds none or throws; ok still from the four checks', async () => {
    const rec = await record();
    expect((await verifyRecord(rec, adapter, { windowSeconds: 3600 })).mandate).toEqual({ status: 'not_supplied', mandateId: ID, revocation: 'not_checked', windows: 'not_checked' });
    expect((await verifyRecord(rec, adapter, { windowSeconds: 3600, mandate: async () => null })).mandate?.status).toBe('not_supplied');
    const thrown = await verifyRecord(rec, adapter, { windowSeconds: 3600, mandate: async () => { throw new Error('down'); } });
    expect(thrown.mandate?.status).toBe('not_supplied');
    expect(thrown.ok).toBe(true);
  });
  it('a failed mandate verdict never changes ok or the four checks', async () => {
    const r = await verify(await record({ mandate: 'f'.repeat(64) }));
    expect(r.ok).toBe(true);
    expect(r.mandate).toMatchObject({ status: 'failed', reason: 'id_mismatch' });
  });

  const cases: [string, () => Promise<[EnactmentRecord, unknown?, object?]>, string][] = [
    ['another mandate than the record names', async () => [await record({ mandate: 'f'.repeat(64) })], 'id_mismatch'],
    ['a document that does not validate', async () => [await record(), { ...vectorMandate('evm-base-sepolia'), v: '2' }], 'bad_mandate'],
    ['a forged owner signature', async () => [await record(), { ...vectorMandate('evm-base-sepolia'), sig: { alg: 'secp256k1-eip712', value: `0x${'11'.repeat(65)}` } }], 'bad_signature'],
    ['no verifier injected', async () => [await record(), undefined, {}], 'unsupported_signer'],
    ['a payer other than the mandate agent', async () => { payer = '0x00000000000000000000000000000000000000dd'; return [await record({ payer })]; }, 'payer_mismatch'],
    ['an amount over perTx', async () => { amount = 1_000_001n; return [await record({ amount: '1.000001' })]; }, 'over_per_tx'],
    ['a payee outside payTo (the record signer)', async () => [await record()], 'pay_to_not_allowed'],
    // Judged on the chain's settlement time: a seller-written issuedAt cannot move a payment into the window.
    ['settled before notBefore', async () => { blockAt = '2026-12-14T23:59:00Z'; return [await record({ issuedAt: '2026-12-15T00:00:30Z' })]; }, 'outside_validity'],
  ];
  for (const [name, make, reason] of cases) {
    it(`failed: ${name} → ${reason}`, async () => {
      amount = 1_000_000n;
      payer = PAYER;
      const [rec, m, verifiers] = await make();
      const { mandateId } = await import('../src/mandate.js');
      // Cases after the id check use the seller-payee mandate unless they bring their own, so only the named rule breaks.
      const useSeller = reason !== 'pay_to_not_allowed' && reason !== 'id_mismatch' && m === undefined;
      const mandate = m ?? (useSeller ? sellerMandate : vectorMandate('evm-base-sepolia'));
      const rec2 = useSeller ? await record({ mandate: await mandateId(sellerMandate), payer: rec.settlement.payer, amount: rec.settlement.amount, issuedAt: rec.issuedAt }) : rec;
      const r = await verify(rec2, mandate, (verifiers as never) ?? mandateVerifiers);
      expect(r.mandate).toMatchObject({ status: 'failed', reason });
      amount = 1_000_000n;
      payer = PAYER;
      blockAt = '2026-12-20T11:59:50Z';
    });
  }
  it('skipped, never ok, when a record check fails: no verdict on unverified data', async () => {
    const { mandateId } = await import('../src/mandate.js');
    const id = await mandateId(sellerMandate);
    const rec = await record({ mandate: id });
    const tampered = { ...rec, settlement: { ...rec.settlement, amount: '0.500000' } }; // signature no longer matches
    const r = await verify(tampered, sellerMandate);
    expect(r.ok).toBe(false);
    expect(r.mandate).toEqual({ status: 'skipped', mandateId: id, revocation: 'not_checked', windows: 'not_checked' });
    blockAt = '2026-12-20T09:00:00Z'; // issuedAt is 3 h after settlement: the timing check fails
    const late = await verify(await record({ mandate: id }), sellerMandate);
    blockAt = '2026-12-20T11:59:50Z';
    expect(late.checks.timing).toBe('fail');
    expect(late.mandate?.status).toBe('skipped');
  });
  it('no verdict for v0.1 and v0.2 records, even with a mandate supplied', async () => {
    const v2 = await signRecord({ ...(await record()), v: '0.2' } as UnsignedEnactmentRecord, adapter, hexToBytes(SELLER_KEY.slice(2)));
    const r = await verify(v2);
    expect(r).not.toHaveProperty('mandate');
  });
});
