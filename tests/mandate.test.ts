import { describe, expect, it } from 'bun:test';
import {
  MANDATE_EIP712_DOMAIN, MANDATE_EIP712_TYPES, isMandateError, mandateCanonicalBytes, mandateId, mandateToPolicy,
  mandateTypedData, normalizeMandate, parseMandate, parseUnsignedMandate, type UnsignedMandate,
} from '../src/mandate.js';
import { compilePolicy } from '../src/policy.js';
import { VECTORS, vectorDraft, vectorMandate, withPatch } from './mandate-vectors.js';

const unsigned = vectorDraft;
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return isMandateError(e) ? e.code : `not a MandateError: ${(e as Error).message}`;
  }
  return 'accepted';
};
const EVM = 'evm-base-sepolia';

describe('mandate vectors: canonical bytes and id', () => {
  // Golden digests, pinned here too: the canonical strings were written by hand and hashed with `shasum -a 256`.
  it('pins the golden ids', () => {
    expect(VECTORS.valid.map((v) => [v.name, v.id])).toEqual([
      ['evm-base-sepolia', '36dfde0f3a12df7ef73198c807059d7767634309df509c723b2d1240b5d038a5'],
      ['stellar-testnet', '78dc06177f2254fc0fa855e721c13039d61a335f75dad54e7c6a9acbcc1c2f79'],
    ]);
  });
  for (const v of VECTORS.valid) {
    it(`${v.name}: canonical bytes and id match the hand-written vector`, async () => {
      expect(new TextDecoder().decode(mandateCanonicalBytes(v.mandate))).toBe(v.canonical);
      expect(await mandateId(v.mandate)).toBe(v.id);
    });
  }
  it('sig and key order do not change the bytes; any field change does', async () => {
    const m = unsigned(EVM);
    const shuffled = Object.fromEntries([...Object.entries(m).reverse(), ['sig', { alg: 'ed25519', value: 'x' }]]);
    expect(await mandateId(shuffled)).toBe(VECTORS.valid[0]!.id);
    expect(await mandateId(withPatch(m, { 'rules.0.windows.1.max': '51' }) as never)).not.toBe(VECTORS.valid[0]!.id);
  });
});

describe('mandate vectors: invalid documents', () => {
  for (const v of VECTORS.invalid) {
    it(`${v.name} → ${v.code}`, () => {
      const m = withPatch(VECTORS.valid.find((x) => x.name === v.base)!.mandate, v.set);
      expect(code(() => parseUnsignedMandate(m))).toBe(v.code);
      expect(code(() => mandateCanonicalBytes(m as never))).toBe(v.code);
    });
  }
});

describe('mandate validation', () => {
  it('lifetime bounds are inclusive: exactly 7 and exactly 90 days load', () => {
    expect(code(() => parseUnsignedMandate(withPatch(unsigned(EVM), { expiresAt: '2026-12-22T00:00:00Z' })))).toBe('accepted');
    expect(code(() => parseUnsignedMandate(unsigned('stellar-testnet')))).toBe('accepted');
    expect(code(() => parseUnsignedMandate(withPatch(unsigned('stellar-testnet'), { expiresAt: '2027-03-15T00:00:01Z' })))).toBe('bad_lifetime');
    expect(code(() => parseUnsignedMandate(withPatch(unsigned(EVM), { expiresAt: '2026-12-14T00:00:00Z' })))).toBe('bad_lifetime');
  });
  it.each([
    ['an empty payee list', { 'rules.0.payTo': [] }, 'bad_rule'],
    ['an empty agentId', { 'agents.0.agentId': '' }, 'malformed'],
    ['no rules', { rules: [] }, 'bad_rule'],
    ['a payee from another chain', { 'rules.0.payTo': ['GCDYTYKXQMRHCRR3OLDSTD36VVPFZGHTDAJKP2PZKWXLPS7AYMQ6Q6YG'] }, 'bad_address'],
    ['windows out of order', { 'rules.0.windows': [{ seconds: 2592000, max: '50' }, { seconds: 86400, max: '5' }] }, 'bad_rule'],
    ['a fractional window', { 'rules.0.windows.0.seconds': 86400.5 }, 'bad_rule'],
    ['an unknown chain', { 'agents.0.chain': 'ethereum' }, 'bad_chain'],
    ['an impossible date', { notBefore: '2026-02-30T00:00:00Z' }, 'bad_timestamp'],
    ['a free-text purpose', { purpose: 'research' }, 'unknown_key'],
    ['another revocation method', { 'revocation.method': 'stellar-manage-data' }, 'bad_revocation'],
  ])('rejects %s', (_n, set, expected) => {
    expect(code(() => parseUnsignedMandate(withPatch(unsigned(EVM), set)))).toBe(expected);
  });
  it('agents: at most eight; normalizeMandate sorts them by chain, then address', () => {
    const m = unsigned(EVM);
    const base = (i: number) => ({ chain: 'base', address: `0x${i.toString(16).padStart(40, '0')}` });
    const nine = [...Array.from({ length: 8 }, (_, i) => base(i + 1)), m.agents[1]!];
    expect(code(() => parseUnsignedMandate({ ...m, agents: nine.slice(1) }))).toBe('accepted');
    expect(code(() => parseUnsignedMandate({ ...m, agents: nine }))).toBe('malformed');
    const reversed = { ...m, agents: [...m.agents].reverse() };
    expect(code(() => parseUnsignedMandate(reversed))).toBe('malformed');
    expect(normalizeMandate(reversed)).toEqual(m);
  });
  it('a Stellar agent must be an account; a Stellar principal may be a contract (passkey wallet)', () => {
    const st = unsigned('stellar-testnet');
    const contract = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
    expect(code(() => parseUnsignedMandate(withPatch(st, { 'agents.0.address': contract })))).toBe('bad_address');
    expect(code(() => parseUnsignedMandate(withPatch(st, { 'principal.address': contract })))).toBe('accepted');
  });
  it('rules sort by network then asset, one rule per pair', () => {
    const m = unsigned(EVM);
    const stellarRule = unsigned('stellar-testnet').rules[0]!;
    expect(code(() => parseUnsignedMandate({ ...m, rules: [m.rules[0], stellarRule] }))).toBe('accepted');
    expect(code(() => parseUnsignedMandate({ ...m, rules: [stellarRule, m.rules[0]] }))).toBe('malformed');
    expect(code(() => parseUnsignedMandate({ ...m, rules: [m.rules[0], m.rules[0]] }))).toBe('malformed');
  });
  it('parseMandate requires a sig with a known alg', () => {
    expect(code(() => parseMandate(unsigned(EVM)))).toBe('malformed');
    expect(code(() => parseMandate({ ...unsigned(EVM), sig: { alg: 'rsa', value: 'x' } }))).toBe('bad_sig_alg');
    expect(code(() => parseMandate({ ...unsigned(EVM), sig: { alg: 'ed25519', value: 'x', extra: 1 } }))).toBe('unknown_key');
  });
  it('normalizeMandate puts a sloppy draft in canonical form, and changes nothing canonical', async () => {
    const m = unsigned(EVM);
    const sloppy = withPatch(m, {
      'agents.0.address': m.agents[0]!.address.toUpperCase().replace('0X', '0x'),
      'rules.0.asset': '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      'rules.0.windows': [...m.rules[0]!.windows].reverse(),
      'rules.0.payTo': [...m.rules[0]!.payTo!, m.rules[0]!.payTo![0]!].reverse(),
      'revocation.revokers': [...m.revocation.revokers].reverse(),
    }) as unknown as UnsignedMandate;
    expect(code(() => parseUnsignedMandate(sloppy))).not.toBe('accepted');
    expect(await mandateId(normalizeMandate(sloppy))).toBe(VECTORS.valid[0]!.id);
    expect(normalizeMandate(m)).toEqual(m);
  });
});

describe('mandateToPolicy', () => {
  it('gives the rules and expiry the signer enforces; the policy compiles', () => {
    const p = mandateToPolicy(unsigned(EVM));
    expect(p).toEqual({
      rules: [{
        network: 'eip155:84532', asset: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', perTx: '1',
        windows: [{ seconds: 86400, max: '5' }, { seconds: 2592000, max: '50' }],
        payTo: ['0x00000000000000000000000000000000000000aa', '0x00000000000000000000000000000000000000bb'],
      }, unsigned(EVM).rules[1]],
      expiresAt: '2027-01-14T00:00:00Z',
    });
    expect(p.rules[1]).toMatchObject({ network: 'stellar:testnet', perTx: '0.05' });
    expect(compilePolicy(p).rules[0]!.windows).toHaveLength(2);
    expect(mandateToPolicy(unsigned('stellar-testnet')).rules[0]).not.toHaveProperty('payTo');
  });
});

describe('EIP-712 description', () => {
  it('is plain data: a name and version, no chainId, no verifyingContract', () => {
    expect(MANDATE_EIP712_DOMAIN).toEqual({ name: 'AgentEnact Mandate', version: '1' });
    expect(JSON.parse(JSON.stringify(MANDATE_EIP712_TYPES))).toEqual(MANDATE_EIP712_TYPES);
  });
  it('carries the mandate id and every field, absent optionals as empty values', async () => {
    const td = await mandateTypedData(unsigned('stellar-testnet'));
    expect(td.primaryType).toBe('Mandate');
    expect(td.message.mandateId).toBe(`0x${VECTORS.valid[1]!.id}`);
    expect(td.message.agents).toEqual([{ chain: 'stellar', address: 'GBKIQBRHZJSJEZEHDPOGIP26B7HIBPFEIF4OYYWOC4QUXNPO3DYNMT4M', agentId: '' }]);
    expect(Object.keys(td.message.agents[0]!)).toEqual(MANDATE_EIP712_TYPES.Agent.map((f) => f.name));
    expect(td.message.rules[0]!.payTo).toEqual([]);
    expect(Object.keys(td.message)).toEqual(MANDATE_EIP712_TYPES.Mandate.map((f) => f.name));
    expect(Object.keys(td.message.rules[0]!)).toEqual(MANDATE_EIP712_TYPES.Rule.map((f) => f.name));
    expect(JSON.parse(JSON.stringify(td))).toEqual(td);
  });
  it('refuses to describe an invalid mandate', async () => {
    await expect(mandateTypedData(withPatch(unsigned(EVM), { nonce: 'x' }) as never)).rejects.toThrow(/nonce/);
  });
});

describe('verifyMandateSignature', () => {
  // Imported here so the zero-dep checks above never load a chain SDK.
  const load = async () => ({
    ...(await import('../src/mandate.js')),
    verifiers: (await import('../src/signer.js')).mandateVerifiers,
  });
  const signed = vectorMandate;

  it('accepts both pinned vector signatures: EVM EIP-712 and Stellar ed25519 over the id', async () => {
    const { verifyMandateSignature, verifiers } = await load();
    expect(await verifyMandateSignature(signed(EVM), verifiers)).toEqual({ ok: true, mandateId: VECTORS.valid[0]!.id });
    expect(await verifyMandateSignature(signed('stellar-testnet'), verifiers)).toEqual({ ok: true, mandateId: VECTORS.valid[1]!.id });
  });
  it('fails when any signed field changes: the typed data is rebuilt from the mandate, never taken from outside', async () => {
    const { verifyMandateSignature, verifiers } = await load();
    const edits: Record<string, unknown>[] = [
      { 'principal.address': '0x00000000000000000000000000000000000000cc' },
      { 'agents.0.address': '0x00000000000000000000000000000000000000dd' },
      { 'agents.0.agentId': '1235' },
      { agents: [{ chain: 'base', address: '0x00000000000000000000000000000000000000dd' }, ...signed(EVM).agents] }, // an added wallet, still canonical
      { 'rules.0.perTx': '2' },
      { 'rules.0.windows.0.seconds': 86401 },
      { 'rules.0.windows.1.max': '51' },
      { 'rules.0.payTo': ['0x00000000000000000000000000000000000000aa'] },
      { notBefore: '2026-12-15T00:00:01Z' },
      { expiresAt: '2027-01-14T00:00:01Z' },
      { nonce: '000102030405060708090a0b0c0d0e10' },
      { 'revocation.network': 'eip155:8453' },
      { 'revocation.revokers': ['0xa0bf3e62a8166d44c9ab79426e1ee8be24f6fac2'] },
    ];
    for (const set of edits) {
      expect({ set, r: await verifyMandateSignature(withPatch(signed(EVM), set), verifiers) }).toMatchObject({ r: { ok: false, reason: 'bad_signature' } });
    }
    const st = withPatch(signed('stellar-testnet'), { 'rules.0.perTx': '0.04' });
    expect(await verifyMandateSignature(st, verifiers)).toMatchObject({ ok: false, reason: 'bad_signature' });
  });
  it('a signature by someone other than the principal fails', async () => {
    const { verifyMandateSignature, verifiers, mandateTypedData } = await load();
    const { privateKeyToAccount, generatePrivateKey } = await import('viem/accounts');
    const m = signed(EVM);
    m.sig = { alg: 'secp256k1-eip712', value: await privateKeyToAccount(generatePrivateKey()).signTypedData(await mandateTypedData(m)) };
    expect(await verifyMandateSignature(m, verifiers)).toMatchObject({ ok: false, reason: 'bad_signature' });
  });
  it('an alg for the other chain, or garbage, is a bad signature; never a throw', async () => {
    const { verifyMandateSignature, verifiers } = await load();
    const evm = signed(EVM);
    expect(await verifyMandateSignature({ ...evm, sig: { alg: 'ed25519', value: evm.sig!.value } }, verifiers)).toMatchObject({ reason: 'bad_signature' });
    expect(await verifyMandateSignature({ ...evm, sig: { alg: 'secp256k1-eip712', value: '0xzz' } }, verifiers)).toMatchObject({ reason: 'bad_signature' });
    const st = signed('stellar-testnet');
    expect(await verifyMandateSignature({ ...st, sig: { alg: 'ed25519', value: 'ab' } }, verifiers)).toMatchObject({ reason: 'bad_signature' });
  });
  it('passkey (Stellar C…) and Solana principals, and a missing verifier, are unsupported signers', async () => {
    const { verifyMandateSignature, verifiers } = await load();
    const passkey = withPatch(signed('stellar-testnet'), { 'principal.address': 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA' });
    expect(await verifyMandateSignature(passkey, verifiers)).toMatchObject({ ok: false, reason: 'unsupported_signer' });
    const solana = withPatch(signed('stellar-testnet'), { principal: { chain: 'solana', address: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' } });
    expect(await verifyMandateSignature(solana, verifiers)).toMatchObject({ ok: false, reason: 'unsupported_signer' });
    expect(await verifyMandateSignature(signed(EVM), {})).toMatchObject({ ok: false, reason: 'unsupported_signer' });
  });
  it('an invalid document is bad_mandate before any signature check', async () => {
    const { verifyMandateSignature } = await load();
    let called = false;
    const spy = { eip712: async () => ((called = true), true) };
    expect(await verifyMandateSignature(withPatch(signed(EVM), { expiresAt: '2027-03-16T00:00:00Z' }), spy)).toEqual({ ok: false, reason: 'bad_mandate' });
    expect(called).toBe(false);
  });
});
