import { afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { Address, Keypair, Networks, authorizeEntry, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { privateKeyToAccount } from 'viem/accounts';
import { mandateId, mandateTypedData, normalizeMandate, type Mandate, type UnsignedMandate } from '../src/mandate.js';
import { createMemoryLedger, type SpendPolicy } from '../src/policy.js';
import { createPolicySigner, type PolicySignerOptions, type ShadowRefusal } from '../src/signer.js';
import { evmPaySigner, stellarPaySigner, type SignerTransport, type WalletInfo } from '../src/wallet.js';
import { VECTORS, vectorDraft } from './mandate-vectors.js';

// Test-only keys from the mandate vectors (tests/vectors/mandate/vectors.json): public on purpose, never funded.
const seed = async (t: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString('hex')}` as const;
let OWNER: ReturnType<typeof privateKeyToAccount>;
let AGENT_SECRET: `0x${string}`;
let AGENT: string;
const NETWORK = 'eip155:84532' as const;
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const SELLER = '0x00000000000000000000000000000000000000aa';
const NOW = new Date('2026-12-20T12:00:00Z');
const USD = 1_000_000n;
let clock: Date = NOW;
const clockS = () => BigInt(Math.floor(clock.getTime() / 1000));

/** The operator's own policy: looser than the mandate, so the mandate is what refuses. */
const operator: SpendPolicy = { rules: [{ network: NETWORK, asset: USDC, perTx: '2', perWindow: '100' }] };

const draft = (): UnsignedMandate => vectorDraft('evm-base-sepolia');
const signMandate = async (m: UnsignedMandate): Promise<Mandate> => {
  const n = normalizeMandate(m);
  return { ...n, sig: { alg: 'secp256k1-eip712', value: await OWNER.signTypedData(await mandateTypedData(n)) } };
};

/** EIP-3009 typed data as @x402/evm hands it to its signer. */
const auth = (value: bigint, to = SELLER, nonce = 1) => ({
  domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' },
  types: {
    TransferWithAuthorization: [
      { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
    ],
  },
  primaryType: 'TransferWithAuthorization',
  message: {
    from: privateKeyToAccount(AGENT_SECRET).address, to, value,
    validAfter: clockS() - 600n, validBefore: clockS() + 300n, nonce: `0x${nonce.toString(16).padStart(64, '0')}`,
  },
});

const build = async (o: Partial<PolicySignerOptions> = {}) => {
  const ledger = o.ledger ?? createMemoryLedger();
  const signer = await createPolicySigner({ keys: [{ network: NETWORK, secret: AGENT_SECRET }], policy: operator, ledger, now: () => clock, ...o });
  const transport: SignerTransport = async (req) => JSON.parse(JSON.stringify(await signer.handle(JSON.parse(JSON.stringify(req)))));
  const wallet: WalletInfo = { network: NETWORK, address: AGENT };
  let n = 0;
  const pay = (value: bigint, to?: string) =>
    evmPaySigner(transport, wallet).signTypedData(auth(value, to, ++n) as never).then(() => 'signed', (e: { reason?: string }) => e.reason);
  return { signer, ledger: ledger as ReturnType<typeof createMemoryLedger>, pay };
};
/** A Stellar testnet USDC transfer from kp, signed through the policy signer (SAC auth entry as simulation hands it over). */
const STELLAR_USDC = 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const stellarPolicy: SpendPolicy = { rules: [...operator.rules, { network: 'stellar:testnet', asset: STELLAR_USDC, perTx: '1', perWindow: '10' }] };
const payStellar = (signer: { handle: SignerTransport }, kp: Keypair, amount: bigint): Promise<string | undefined> => {
  const transport: SignerTransport = async (req) => signer.handle(req);
    // A SAC transfer exactly as simulation hands it to authorizeEntry; the operator policy would allow it.
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
        address: new Address(kp.publicKey()).toScAddress(), nonce: xdr.Int64.fromString('7'), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
      })),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
          contractAddress: new Address('CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA').toScAddress(),
          functionName: 'transfer',
          args: [new Address(kp.publicKey()).toScVal(), new Address(Keypair.random().publicKey()).toScVal(), nativeToScVal(amount, { type: 'i128' })],
        })),
        subInvocations: [],
      }),
    });
    return authorizeEntry(entry, async (pre) => {
      const { signedAuthEntry } = await stellarPaySigner(transport, { network: 'stellar:testnet', address: kp.publicKey() }).signAuthEntry(pre.toXDR('base64'));
      return Buffer.from(signedAuthEntry, 'base64');
    }, 1000, Networks.TESTNET).then(() => 'signed', (e: { reason?: string }) => e.reason);
};
afterEach(() => {
  clock = NOW;
});
const loadRefusal = (p: Promise<unknown>) => p.then(() => 'loaded', (e: { reason?: string }) => e.reason);

beforeAll(async () => {
  OWNER = privateKeyToAccount(hex(await seed('agentenact mandate vector key v1')));
  AGENT_SECRET = hex(await seed('agentenact mandate vector agent key v1'));
  AGENT = privateKeyToAccount(AGENT_SECRET).address.toLowerCase();
  clock = NOW;
});

describe('enforce: the signer refuses to load without a valid, held, current mandate', () => {
  it('no mandate', async () => {
    expect(await loadRefusal(build({ mandate: { mode: 'enforce' } }))).toBe('no_mandate');
  });
  it('a signature that does not verify, or a document that does not validate', async () => {
    const m = await signMandate(draft());
    expect(await loadRefusal(build({ mandate: { mode: 'enforce', mandate: { ...m, nonce: 'ff'.repeat(16) } } }))).toBe('bad_mandate');
    expect(await loadRefusal(build({ mandate: { mode: 'enforce', mandate: { ...m, v: '2' } as never } }))).toBe('bad_mandate');
  });
  it('a principal this version cannot check (Stellar passkey) is a bad mandate in enforce', async () => {
    const st = structuredClone(VECTORS.valid[1]!.mandate) as Mandate;
    st.principal.address = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
    expect(await loadRefusal(build({ mandate: { mode: 'enforce', mandate: st } }))).toBe('bad_mandate');
  });
  it('a mandate for no wallet the signer holds is no mandate', async () => {
    const m = await signMandate({ ...draft(), agents: [{ chain: 'base', address: '0x00000000000000000000000000000000000000dd' }], rules: [draft().rules[0]!] });
    expect(await loadRefusal(build({ mandate: { mode: 'enforce', mandate: m } }))).toBe('no_mandate');
  });
  it('before notBefore and at expiresAt', async () => {
    const m = await signMandate(draft());
    clock = new Date('2026-12-14T23:59:59Z');
    expect(await loadRefusal(build({ mandate: { mode: 'enforce', mandate: m } }))).toBe('mandate_expired');
    clock = new Date('2027-01-14T00:00:00Z');
    expect(await loadRefusal(build({ mandate: { mode: 'enforce', mandate: m } }))).toBe('mandate_expired');
    clock = NOW;
  });
  it('an unknown mode throws', async () => {
    await expect(build({ mandate: { mode: 'strict' as never } })).rejects.toThrow(/mode/);
  });
});

describe('enforce: signing', () => {
  it('signs inside the mandate and stores its id with the ledger entry', async () => {
    const m = await signMandate(draft());
    const { ledger, pay } = await build({ mandate: { mode: 'enforce', mandate: m } });
    expect(await pay(USD)).toBe('signed');
    expect(ledger.entries()).toHaveLength(1);
    expect(ledger.entries()[0]).toMatchObject({ amount: USD, from: AGENT, payTo: SELLER, mandateId: await mandateId(m) });
  });
  it.each([
    ['over the mandate per-tx cap (the operator would allow it)', USD + 1n, SELLER, 'over_per_tx'],
    ['a payee outside the mandate', USD, '0x00000000000000000000000000000000000000cc', 'pay_to_not_allowed'],
  ] as const)('mandate refuses %s → nothing signed, nothing counted', async (_n, value, to, reason) => {
    const { ledger, pay } = await build({ mandate: { mode: 'enforce', mandate: await signMandate(draft()) } });
    expect(await pay(value, to)).toBe(reason);
    expect(ledger.entries()).toHaveLength(0);
  });
  it('the daily window of the mandate holds: the sixth dollar in a day is refused and not counted', async () => {
    const { ledger, pay } = await build({ mandate: { mode: 'enforce', mandate: await signMandate(draft()) } });
    for (let i = 0; i < 5; i++) expect(await pay(USD)).toBe('signed');
    expect(await pay(1n)).toBe('over_window');
    expect(ledger.entries()).toHaveLength(5);
  });
  it('the operator policy still applies: it can only tighten', async () => {
    const { ledger, pay } = await build({
      policy: { rules: [{ network: NETWORK, asset: USDC, perTx: '0.5', perWindow: '100' }] },
      mandate: { mode: 'enforce', mandate: await signMandate(draft()) },
    });
    expect(await pay(USD)).toBe('over_per_tx');
    expect(ledger.entries()).toHaveLength(0);
  });
  it('a mandate that expires while loaded stops signing at once', async () => {
    const { ledger, pay } = await build({ mandate: { mode: 'enforce', mandate: await signMandate(draft()) } });
    expect(await pay(USD)).toBe('signed');
    clock = new Date('2027-01-14T00:00:00Z');
    expect(await pay(USD)).toBe('mandate_expired');
    clock = NOW;
    expect(ledger.entries()).toHaveLength(1);
  });
  it('another wallet the signer holds has no mandate: nothing signed, nothing counted', async () => {
    const other = Keypair.random();
    const { signer, ledger } = await build({
      keys: [{ network: NETWORK, secret: AGENT_SECRET }, { network: 'stellar:testnet', secret: other.secret() }],
      policy: stellarPolicy,
      mandate: { mode: 'enforce', mandate: await signMandate(draft()) },
    });
    expect(await payStellar(signer, other, 100_000n)).toBe('no_mandate');
    expect(ledger.entries()).toHaveLength(0);
  });
  it('one mandate covers both listed wallets: Base and Stellar sign under their own rule', async () => {
    const stellarAgent = Keypair.fromRawEd25519Seed(Buffer.from(await seed('agentenact mandate vector agent key v1')));
    const m = await signMandate(draft());
    const { signer, ledger, pay } = await build({
      keys: [{ network: NETWORK, secret: AGENT_SECRET }, { network: 'stellar:testnet', secret: stellarAgent.secret() }],
      policy: stellarPolicy,
      mandate: { mode: 'enforce', mandate: m },
    });
    expect(await pay(1n * USD)).toBe('signed');
    expect(await payStellar(signer, stellarAgent, 500_000n)).toBe('signed'); // 0.05: the Stellar rule's perTx
    expect(await payStellar(signer, stellarAgent, 500_001n)).toBe('over_per_tx');
    const id = await mandateId(m);
    expect(ledger.entries().map((e) => [e.network, e.from, e.mandateId])).toEqual([
      [NETWORK, AGENT, id],
      ['stellar:testnet', stellarAgent.publicKey(), id],
    ]);
  });
});

describe('window counters survive a mandate replacement', () => {
  it('a new mandate (new id, same caps) sees the old one\'s spend in the same window', async () => {
    const ledger = createMemoryLedger();
    const first = await signMandate(draft());
    const a = await build({ ledger, mandate: { mode: 'enforce', mandate: first } });
    for (let i = 0; i < 5; i++) expect(await a.pay(USD)).toBe('signed');
    const second = await signMandate({ ...draft(), nonce: 'ab'.repeat(16) });
    expect(await mandateId(second)).not.toBe(await mandateId(first));
    const b = await build({ ledger, mandate: { mode: 'enforce', mandate: second } });
    expect(await b.pay(1n)).toBe('over_window');
    expect(new Set(ledger.entries().map((e) => e.mandateId))).toEqual(new Set([await mandateId(first)]));
  });
});

describe('shadow: signs under the operator policy and reports what the mandate would refuse', () => {
  it('reports over_per_tx but signs; no mandate id on the entry', async () => {
    const seen: ShadowRefusal[] = [];
    const m = await signMandate(draft());
    const { ledger, pay } = await build({ mandate: { mode: 'shadow', mandate: m, onShadow: (r) => void seen.push(r) } });
    expect(await pay(USD)).toBe('signed');
    expect(seen).toHaveLength(0);
    expect(await pay(USD + 1n)).toBe('signed');
    expect(seen).toEqual([{ reason: 'over_per_tx', intent: expect.objectContaining({ amount: USD + 1n }), mandateId: await mandateId(m), at: NOW }]);
    expect(ledger.entries().every((e) => e.mandateId === undefined)).toBe(true);
  });
  it('with no mandate, or a bad one, every signature is reported and still signed', async () => {
    const seen: string[] = [];
    const none = await build({ mandate: { mode: 'shadow', onShadow: (r) => void seen.push(r.reason) } });
    expect(await none.pay(USD)).toBe('signed');
    const bad = await build({ mandate: { mode: 'shadow', mandate: { ...(await signMandate(draft())), nonce: 'ff'.repeat(16) }, onShadow: (r) => void seen.push(r.reason) } });
    expect(await bad.pay(USD)).toBe('signed');
    expect(seen).toEqual(['no_mandate', 'bad_mandate']);
  });
  it('the operator policy still refuses in shadow, and then nothing is reported', async () => {
    const seen: string[] = [];
    const { pay } = await build({ mandate: { mode: 'shadow', mandate: await signMandate(draft()), onShadow: (r) => void seen.push(r.reason) } });
    expect(await pay(2n * USD + 1n)).toBe('over_per_tx');
    expect(seen).toEqual([]);
  });
  it('a throwing or rejecting onShadow never stops a signature', async () => {
    const m = await signMandate(draft());
    const thrower = await build({ mandate: { mode: 'shadow', mandate: m, onShadow: () => { throw new Error('log down'); } } });
    expect(await thrower.pay(USD + 1n)).toBe('signed');
    const rejecter = await build({ mandate: { mode: 'shadow', mandate: m, onShadow: () => Promise.reject(new Error('log down')) } });
    expect(await rejecter.pay(USD + 1n)).toBe('signed');
  });
});

describe('off', () => {
  it('ignores the mandate, even an invalid one: today\'s behaviour', async () => {
    const { ledger, pay } = await build({ mandate: { mode: 'off', mandate: { v: 'nope' } as never } });
    expect(await pay(2n * USD)).toBe('signed');
    expect(ledger.entries()[0]!.mandateId).toBeUndefined();
  });
});
