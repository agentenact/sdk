/**
 * Facilitator auth through the REAL createX402Server (HTTPFacilitatorClient over a fake global fetch):
 * a Bearer api key, a caller-built auth header function (e.g. Coinbase CDP signed JWTs), or no auth at all
 * (x402.org). Money path stays verify → handler → settle → sign → send.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentPayload } from '@x402/core/types';
import { encodeAbiParameters, getAddress, keccak256, pad, toHex, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ENACTMENT_HEADER, hexToBytes } from '../src/index.js';
import { createEvmAdapter, type EvmReadClient } from '../src/adapters/evm.js';
import { createEnactServer, type EnactServerOptions, type FacilitatorAuthHeaders, type FacilitatorConfig, type X402Server } from '../src/serve.js';

const NETWORK = 'eip155:84532' as const;
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const FACILITATOR = 'https://facilitator.example';
const TX = '0x8f3c1e0a5b7d9c2e4f6a8b0c1d3e5f7a9b2c4d6e8f0a1b3c5d7e9f1a2b4c6d8e' as Hex;
const key = generatePrivateKey();
const agent = privateKeyToAccount(key).address.toLowerCase();
const payer = getAddress(privateKeyToAccount(generatePrivateKey()).address);
const facilitatorSigner = getAddress(privateKeyToAccount(generatePrivateKey()).address);

const chain: EvmReadClient = {
  async getTransactionReceipt() {
    return {
      status: 'success',
      blockNumber: 33_000_001n,
      logs: [{ address: USDC, topics: [keccak256(toHex('Transfer(address,address,uint256)')), pad(payer as Hex), pad(agent as Hex)], data: encodeAbiParameters([{ type: 'uint256' }], [10_000n]) }],
    };
  },
  async getBlock() { return { timestamp: BigInt(Math.floor(Date.now() / 1000) - 3) }; },
  async readContract() { return agent; },
};

interface Seen { path: string; method: string; headers: Record<string, string> }
let seen: Seen[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  seen = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== FACILITATOR) throw new Error(`unexpected fetch to ${url.origin}`);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    seen.push({ path: url.pathname, method: init?.method ?? 'GET', headers });
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/supported') {
      return json({ kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK }], extensions: [], signers: { 'eip155:*': [facilitatorSigner] } });
    }
    if (url.pathname === '/verify') return json({ isValid: true, payer });
    if (url.pathname === '/settle') return json({ success: true, transaction: TX, network: NETWORK, payer, amount: '10000' });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function build(facilitator: FacilitatorConfig, extra: Partial<EnactServerOptions> = {}) {
  const state = { ran: 0 };
  const handle = createEnactServer({
    network: NETWORK,
    agent: { address: agent, agentId: '7', secret: hexToBytes(key.slice(2)) },
    adapter: createEvmAdapter({ network: NETWORK, client: chain }),
    price: '$0.01',
    facilitator,
    resource: 'https://agent.example/echo',
    handler: async (input) => {
      state.ran++;
      return { body: new TextEncoder().encode(`secret-output:${new TextDecoder().decode(input)}`), mediaType: 'text/plain' };
    },
    ...extra,
  });
  return { handle, state };
}

/** A paid request for whatever the server advertises (accepted = its own first requirement). */
async function paidRequest(handle: (r: Request) => Promise<Response>): Promise<Response> {
  const unpaid = await handle(new Request('https://agent.example/echo', { method: 'POST', body: 'hi' }));
  expect(unpaid.status).toBe(402);
  const required = (await unpaid.json()) as { accepts: PaymentPayload['accepted'][] };
  const payload: PaymentPayload = {
    x402Version: 2,
    accepted: required.accepts[0]!,
    payload: {
      signature: `0x${'ab'.repeat(65)}`,
      authorization: {
        from: payer, to: getAddress(agent), value: '10000',
        validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 300), nonce: `0x${'11'.repeat(32)}`,
      },
    },
  };
  return handle(new Request('https://agent.example/echo', { method: 'POST', body: 'hi', headers: { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payload) } }));
}

const calls = (path: string) => seen.filter((s) => s.path === path);

describe('serve facilitator auth', () => {
  it('apiKey still sends Authorization: Bearer <key> to supported, verify and settle', async () => {
    const { handle } = build({ url: FACILITATOR, apiKey: 'test-key-123' });
    const res = await paidRequest(await handle);
    expect(res.status).toBe(200);
    for (const p of ['/supported', '/verify', '/settle']) {
      expect(calls(p).length).toBe(1);
      expect(calls(p)[0]!.headers.authorization).toBe('Bearer test-key-123');
    }
  });

  it('createAuthHeaders headers reach the verify and settle calls, per path', async () => {
    let n = 0;
    const createAuthHeaders = async (): Promise<FacilitatorAuthHeaders> => {
      n++;
      return {
        verify: { Authorization: `Bearer jwt-verify-${n}`, 'Correlation-Context': 'sdk=agentenact' },
        settle: { Authorization: `Bearer jwt-settle-${n}`, 'Correlation-Context': 'sdk=agentenact' },
        supported: { Authorization: `Bearer jwt-supported-${n}` },
      };
    };
    const { handle, state } = build({ url: FACILITATOR, createAuthHeaders });
    const res = await paidRequest(await handle);
    expect(res.status).toBe(200);
    expect(state.ran).toBe(1);
    expect(calls('/supported')[0]!.headers.authorization).toMatch(/^Bearer jwt-supported-\d$/);
    expect(calls('/verify')[0]!.headers.authorization).toMatch(/^Bearer jwt-verify-\d$/);
    expect(calls('/verify')[0]!.headers['correlation-context']).toBe('sdk=agentenact');
    expect(calls('/settle')[0]!.headers.authorization).toMatch(/^Bearer jwt-settle-\d$/);
    expect(res.headers.get(ENACTMENT_HEADER)).not.toBeNull();
  });

  it('{ url } alone sends no Authorization header (public facilitator)', async () => {
    const { handle } = build({ url: FACILITATOR });
    const res = await paidRequest(await handle);
    expect(res.status).toBe(200);
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const s of seen) expect(s.headers.authorization).toBeUndefined();
  });

  it('an auth function that throws at verify time: 5xx, handler not run, nothing settled, no leak of the error', async () => {
    let fail = false;
    const createAuthHeaders = async (): Promise<FacilitatorAuthHeaders> => {
      if (fail) throw new Error('cdp key expired: sk_live_should_never_leak');
      return { verify: {}, settle: {}, supported: {} };
    };
    const { handle, state } = build({ url: FACILITATOR, createAuthHeaders });
    const h = await handle;
    fail = true;
    const res = await paidRequest(h);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain('sk_live');
    expect(JSON.parse(text)).toEqual({ error: 'facilitator_unavailable' });
    expect(state.ran).toBe(0);
    expect(calls('/verify').length).toBe(0);
    expect(calls('/settle').length).toBe(0);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
  });

  it('an auth function that throws at settle time (after the handler ran): nothing settled, no output, no record', async () => {
    let calls_ = 0;
    let failFrom = Infinity;
    const createAuthHeaders = async (): Promise<FacilitatorAuthHeaders> => {
      if (++calls_ >= failFrom) throw new Error('signing service down');
      return { verify: {}, settle: {}, supported: {} };
    };
    const { handle, state } = build({ url: FACILITATOR, createAuthHeaders });
    const h = await handle;
    failFrom = calls_ + 2; // the next call is verify, the one after is settle
    const res = await paidRequest(h);
    expect(state.ran).toBe(1);
    expect(calls('/verify').length).toBe(1);
    expect(calls('/settle').length).toBe(0);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain('secret-output');
    expect(JSON.parse(text)).toEqual({ error: 'settlement_unconfirmed' });
    expect(res.headers.get(ENACTMENT_HEADER)).toBeNull();
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
  });

  it('a post-settle failure (remote record signer down) still carries PAYMENT-RESPONSE with the settlement tx', async () => {
    const { handle } = build(
      { url: FACILITATOR, createAuthHeaders: async () => ({ verify: {}, settle: {}, supported: {} }) },
      { agent: { address: agent, agentId: '7', signRecord: async () => { throw new Error('vault unreachable'); } }, recordSignTimeoutMs: 50 },
    );
    const res = await paidRequest(await handle);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'record_failed', transaction: TX });
    expect(decodePaymentResponseHeader(res.headers.get('PAYMENT-RESPONSE')!).transaction).toBe(TX);
    expect(res.headers.get(ENACTMENT_HEADER)).toBeNull();
  });

  it('a slow remote record signer (timeout) still carries PAYMENT-RESPONSE with the settlement tx', async () => {
    const { handle } = build({ url: FACILITATOR }, {
      agent: { address: agent, agentId: '7', signRecord: () => new Promise<never>(() => {}) }, recordSignTimeoutMs: 30,
    });
    const res = await paidRequest(await handle);
    expect(res.status).toBe(500);
    expect(decodePaymentResponseHeader(res.headers.get('PAYMENT-RESPONSE')!).transaction).toBe(TX);
  });

  it('apiKey together with createAuthHeaders is refused at construction, even with the x402 seam', async () => {
    const both = { url: FACILITATOR, apiKey: 'k', createAuthHeaders: async () => ({ verify: {}, settle: {}, supported: {} }) } as unknown as FacilitatorConfig;
    await expect(build(both).handle).rejects.toThrow(/apiKey or createAuthHeaders, not both/);
    await expect(build(both, { x402: {} as X402Server }).handle).rejects.toThrow(/not both/);
    expect(seen.length).toBe(0);
  });

  it('a seam whose verify or settle throws never crashes the request', async () => {
    const base = {
      async accepts() { return []; },
      async paymentRequired() { return { status: 402 as const, headers: {}, body: '{}' }; },
    };
    const verifyThrows = build({ url: FACILITATOR }, { x402: { ...base, async verify() { throw new Error('x'); }, async settle() { throw new Error('unreached'); } } });
    const r1 = await (await verifyThrows.handle)(new Request('https://agent.example/echo', { method: 'POST', body: 'hi', headers: { 'PAYMENT-SIGNATURE': 'x' } }));
    expect(r1.status).toBe(502);
    expect(verifyThrows.state.ran).toBe(0);

    const okVerify = { ok: true as const, requirements: {} as never, payload: {} as never, payer: payer, asset: USDC.toLowerCase(), decimals: 6 };
    const settleThrows = build({ url: FACILITATOR }, { x402: { ...base, async verify() { return okVerify; }, async settle() { throw new Error('timeout'); } } });
    const r2 = await (await settleThrows.handle)(new Request('https://agent.example/echo', { method: 'POST', body: 'hi', headers: { 'PAYMENT-SIGNATURE': 'x' } }));
    expect(r2.status).toBe(502);
    expect(settleThrows.state.ran).toBe(1);
    expect(await r2.json()).toEqual({ error: 'settlement_unconfirmed' });
    expect(r2.headers.get(ENACTMENT_HEADER)).toBeNull();
  });
});
