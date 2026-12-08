/**
 * ERC-8004 identity on EVM (Base Sepolia first): register(string) with the agent's own key, the vault flow
 * (prepare → checkRegisterTransaction → sign elsewhere → submit), and the setAgentWallet EIP-712 helpers.
 * The fake client answers with the shapes Base Sepolia returned on 2026-12-08 (read-only probe): simulate
 * result 11157, estimateGas 134924, fees 0.007/0.001 gwei, eip712Domain ("ERC8004IdentityRegistry", "1", 84532).
 */
import { describe, expect, it } from 'bun:test';
import {
  concat, decodeFunctionData, encodeAbiParameters, encodeFunctionData, getAddress, hashTypedData, keccak256, pad,
  parseAbi, parseTransaction, recoverTransactionAddress, recoverTypedDataAddress, serializeTransaction, toHex,
  type Hex, type TransactionSerializableEIP1559,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount, sign } from 'viem/accounts';
import { NETWORKS, type Caip2 } from '../src/networks.js';
import {
  AGENT_WALLET_SET_TYPEHASH, REGISTER_SELECTOR, checkRegisterTransaction, createEvmIdentity, type EvmIdentityClient,
} from '../src/create-evm.js';

const NETWORK = 'eip155:84532' as const;
const REGISTRY = '0x8004A818BFB912233c491871b3d84c89A494BD9e' as const;
const URI = 'https://agent.example/.well-known/agent-registration.json';
const ABI = parseAbi([
  'function register(string agentURI) returns (uint256 agentId)',
  'function register() returns (uint256 agentId)',
  'function register(string agentURI, (string metadataKey, bytes metadataValue)[] metadata) returns (uint256 agentId)',
  'function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes signature)',
]);
const REGISTERED_TOPIC = keccak256(toHex('Registered(uint256,string,address)'));
const TRANSFER_TOPIC = keccak256(toHex('Transfer(address,address,uint256)'));
const METADATA_SET_TOPIC = keccak256(toHex('MetadataSet(uint256,string,string,bytes)'));
const ZERO = '0x0000000000000000000000000000000000000000';

const ownerKey = generatePrivateKey();
const owner = privateKeyToAccount(ownerKey);
const walletKey = generatePrivateKey();
const wallet = privateKeyToAccount(walletKey);

interface FakeOpts {
  chainId?: number;
  balance?: bigint;
  simulateRevert?: boolean;
  receiptStatus?: 'success' | 'reverted';
  noRegisteredLog?: boolean;
  mintedId?: bigint;
  domain?: readonly [Hex, string, string, bigint, Hex, Hex, readonly bigint[]];
  agentWallet?: Hex;
  fees?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  gas?: bigint;
}

function fakeClient(o: FakeOpts = {}) {
  const sent: Hex[] = [];
  const simulated: Array<{ functionName: string; args: readonly unknown[]; account: unknown }> = [];
  const chainId = o.chainId ?? 84532;
  const minted = o.mintedId ?? 11158n;
  const client: EvmIdentityClient = {
    async getChainId() { return chainId; },
    async readContract({ functionName, args }) {
      if (functionName === 'eip712Domain') return o.domain ?? ['0x0f', 'ERC8004IdentityRegistry', '1', BigInt(chainId), REGISTRY, `0x${'00'.repeat(32)}`, []];
      if (functionName === 'ownerOf') { expect(args).toEqual([11158n]); return owner.address; } // checksummed, as on chain
      if (functionName === 'getAgentWallet') return o.agentWallet ?? ZERO;
      throw new Error(`unexpected read ${functionName}`);
    },
    async simulateContract(a) {
      simulated.push({ functionName: a.functionName, args: a.args, account: a.account });
      if (o.simulateRevert) throw new Error('The contract function "register" reverted with the following reason:\nERC721InvalidReceiver');
      return { result: a.functionName === 'register' ? 11157n : undefined }; // stale on purpose: the id comes from the receipt
    },
    async estimateGas() { return o.gas ?? 134_924n; },
    async estimateFeesPerGas() { return o.fees ?? { maxFeePerGas: 7_000_000n, maxPriorityFeePerGas: 1_000_000n }; },
    async getBalance() { return o.balance ?? 10n ** 15n; },
    async getTransactionCount() { return 3; },
    async sendRawTransaction({ serializedTransaction }) {
      sent.push(serializedTransaction);
      return keccak256(serializedTransaction);
    },
    async waitForTransactionReceipt({ hash }) {
      const tx = parseTransaction(sent.find((s) => keccak256(s) === hash)!);
      const from = await recoverTransactionAddress({ serializedTransaction: sent.find((s) => keccak256(s) === hash)! as `0x02${string}` });
      const uri = tx.data && tx.data.startsWith(REGISTER_SELECTOR) ? (decodeFunctionData({ abi: ABI, data: tx.data }).args?.[0] as string) : '';
      const id = pad(toHex(minted));
      const logs = [
        // A look-alike Registered event from another contract comes first: it must be ignored.
        { address: '0x1111111111111111111111111111111111111111', topics: [REGISTERED_TOPIC, pad(toHex(1n)), pad(from)], data: encodeAbiParameters([{ type: 'string' }], ['x']) },
        { address: getAddress(tx.to!), topics: [TRANSFER_TOPIC, pad(ZERO), pad(from), id], data: '0x' as Hex },
        ...(o.noRegisteredLog ? [] : [{ address: getAddress(tx.to!), topics: [REGISTERED_TOPIC, id, pad(from)], data: encodeAbiParameters([{ type: 'string' }], [uri]) }]),
        { address: getAddress(tx.to!), topics: [METADATA_SET_TOPIC, id, keccak256(toHex('agentWallet'))], data: encodeAbiParameters([{ type: 'string' }, { type: 'bytes' }], ['agentWallet', from]) },
      ];
      return { status: o.receiptStatus ?? 'success', transactionHash: hash, blockNumber: 34_567_890n, logs };
    },
  };
  return { client, sent, simulated };
}

/** A well-formed unsigned register tx on Base Sepolia; override any field to break it. */
function unsignedTx(over: Partial<TransactionSerializableEIP1559> = {}): Hex {
  return serializeTransaction({
    type: 'eip1559', chainId: 84532, nonce: 0, to: REGISTRY, value: 0n,
    data: encodeFunctionData({ abi: ABI, functionName: 'register', args: [URI] }),
    gas: 161_908n, maxFeePerGas: 7_000_000n, maxPriorityFeePerGas: 1_000_000n,
    ...over,
  } as TransactionSerializableEIP1559);
}

describe('createEvmIdentity: register (model A, the agent key owns the identity)', () => {
  it('simulates, sends one signed eip1559 register(string) to the registry, returns agentId from the Registered log', async () => {
    const f = fakeClient();
    const id = createEvmIdentity({ network: NETWORK, client: f.client });
    const out = await id.register({ account: owner, agentURI: URI });
    expect(f.simulated).toHaveLength(1);
    expect(f.simulated[0]!.functionName).toBe('register');
    expect(f.sent).toHaveLength(1);
    expect(out.agentId).toBe('11158'); // the log, never the simulation (11157)
    expect(out.txHash).toBe(keccak256(f.sent[0]!));
    expect(out.owner).toBe(owner.address.toLowerCase() as Hex);
    const tx = parseTransaction(f.sent[0]!);
    expect(tx).toMatchObject({ type: 'eip1559', chainId: 84532, to: REGISTRY.toLowerCase(), nonce: 3, maxFeePerGas: 7_000_000n });
    expect(tx.value ?? 0n).toBe(0n);
    expect(tx.gas!).toBeGreaterThanOrEqual(134_924n);
    expect(decodeFunctionData({ abi: ABI, data: tx.data! })).toEqual({ functionName: 'register', args: [URI] });
    expect(await recoverTransactionAddress({ serializedTransaction: f.sent[0]! as `0x02${string}` })).toBe(owner.address);
  });

  it('a reverting simulation sends nothing', async () => {
    const f = fakeClient({ simulateRevert: true });
    await expect(createEvmIdentity({ network: NETWORK, client: f.client }).register({ account: owner, agentURI: URI })).rejects.toThrow(/reverted/);
    expect(f.sent).toHaveLength(0);
  });

  it('an RPC on another chain is refused before anything is signed or sent', async () => {
    const f = fakeClient({ chainId: 8453 });
    await expect(createEvmIdentity({ network: NETWORK, client: f.client }).register({ account: owner, agentURI: URI })).rejects.toThrow(/chain 8453/);
    expect(f.sent).toHaveLength(0);
    expect(f.simulated).toHaveLength(0);
  });

  it('an account that cannot sign transactions is refused before sending', async () => {
    const f = fakeClient();
    const jsonRpcAccount = { address: owner.address, type: 'json-rpc' } as unknown as typeof owner;
    await expect(createEvmIdentity({ network: NETWORK, client: f.client }).register({ account: jsonRpcAccount, agentURI: URI })).rejects.toThrow(/signTransaction/);
    expect(f.sent).toHaveLength(0);
  });

  it('a reverted receipt throws and carries the txHash (never retry blindly: every register mints a new id)', async () => {
    const f = fakeClient({ receiptStatus: 'reverted' });
    const err = await createEvmIdentity({ network: NETWORK, client: f.client }).register({ account: owner, agentURI: URI }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/reverted/);
    expect(err.txHash).toBe(keccak256(f.sent[0]!));
  });

  it('a receipt without a Registered log from the registry throws and carries the txHash (a look-alike log elsewhere is ignored)', async () => {
    const f = fakeClient({ noRegisteredLog: true });
    const err = await createEvmIdentity({ network: NETWORK, client: f.client }).register({ account: owner, agentURI: URI }).catch((e) => e);
    expect(err.message).toMatch(/no Registered event/);
    expect(err.txHash).toBe(keccak256(f.sent[0]!));
  });

  it('an empty or oversized agentURI is refused before anything is sent', async () => {
    const f = fakeClient();
    const id = createEvmIdentity({ network: NETWORK, client: f.client });
    await expect(id.register({ account: owner, agentURI: '' })).rejects.toThrow(/agentURI/);
    await expect(id.register({ account: owner, agentURI: 'x'.repeat(8_193) })).rejects.toThrow(/agentURI/);
    expect(f.sent).toHaveLength(0);
  });
});

describe('mainnet refusal', () => {
  const testnets = new Set(['eip155:84532', 'eip155:421614', 'eip155:43113', 'eip155:80002', 'eip155:5042002']);
  const evm = (Object.keys(NETWORKS) as Caip2[]).filter((n) => n.startsWith('eip155:'));

  it('every eip155 network in the table is classified: testnets construct, mainnets (Celo included) throw by default', () => {
    for (const n of evm) {
      const make = () => createEvmIdentity({ network: n, client: fakeClient().client });
      if (testnets.has(n)) expect(make).not.toThrow();
      else expect(make).toThrow(/mainnet/);
    }
    expect(evm.filter((n) => !testnets.has(n)).sort()).toEqual(['eip155:137', 'eip155:42161', 'eip155:42220', 'eip155:43114', 'eip155:8453']);
  });

  it('Base mainnet (8453) works only with allowMainnet (fake client, nothing live)', async () => {
    expect(() => createEvmIdentity({ network: 'eip155:8453', client: fakeClient({ chainId: 8453 }).client })).toThrow(/mainnet/);
    const f = fakeClient({ chainId: 8453 });
    const out = await createEvmIdentity({ network: 'eip155:8453', allowMainnet: true, client: f.client }).register({ account: owner, agentURI: URI });
    expect(out.agentId).toBe('11158');
    const tx = parseTransaction(f.sent[0]!);
    expect(tx.chainId).toBe(8453);
    expect(tx.to).toBe('0x8004a169fb4a3325136eb29fa0ceb6d2e539a432');
  });

  it('a non-EVM network or one without a registry is refused', () => {
    expect(() => createEvmIdentity({ network: 'stellar:testnet' as Caip2, client: fakeClient().client })).toThrow(/eip155/);
    expect(() => createEvmIdentity({ network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1' as Caip2, client: fakeClient().client })).toThrow(/eip155/);
  });
});

describe('vault flow: prepareRegister → checkRegisterTransaction → sign elsewhere → submitRegister', () => {
  it('ready: the unsigned tx passes the guard, its hash is the EIP-1559 sighash, and submit returns the logged agentId', async () => {
    const f = fakeClient({ balance: 10n ** 15n });
    const id = createEvmIdentity({ network: NETWORK, client: f.client });
    const p = await id.prepareRegister({ from: owner.address, agentURI: URI });
    if (p.state !== 'ready') throw new Error('expected ready');
    expect(f.simulated[0]!.account).toBe(owner.address);
    const tx = parseTransaction(p.unsigned);
    expect(BigInt(p.feeWei)).toBe(tx.gas! * tx.maxFeePerGas!);
    expect(p.balanceWei).toBe(String(10n ** 15n));
    expect(f.sent).toHaveLength(0);

    // The vault side: guard, sign the returned hash, serialize with the signature.
    const hash = checkRegisterTransaction(p.unsigned, { network: NETWORK, agentURI: URI });
    expect(hash).toBe(keccak256(p.unsigned));
    const sig = await sign({ hash, privateKey: ownerKey });
    const signed = serializeTransaction(tx as TransactionSerializableEIP1559, sig);
    expect(await recoverTransactionAddress({ serializedTransaction: signed as `0x02${string}` })).toBe(owner.address);

    const out = await id.submitRegister(signed);
    expect(out).toEqual({ agentId: '11158', txHash: keccak256(signed), owner: owner.address.toLowerCase() as Hex });
    expect(f.sent).toEqual([signed]);
  });

  it('needs-gas when the balance is below the fee: needWei is the shortfall', async () => {
    const f = fakeClient({ balance: 1000n });
    const p = await createEvmIdentity({ network: NETWORK, client: f.client }).prepareRegister({ from: owner.address, agentURI: URI });
    if (p.state !== 'needs-gas') throw new Error('expected needs-gas');
    expect(p.address).toBe(owner.address);
    expect(p.balanceWei).toBe('1000');
    expect(BigInt(p.needWei)).toBe(BigInt(p.feeWei) - 1000n);
    expect(BigInt(p.feeWei)).toBeGreaterThanOrEqual(134_924n * 7_000_000n);
    expect(f.sent).toHaveLength(0);
  });

  it('a reverting simulation fails prepareRegister', async () => {
    await expect(createEvmIdentity({ network: NETWORK, client: fakeClient({ simulateRevert: true }).client }).prepareRegister({ from: owner.address, agentURI: URI })).rejects.toThrow(/reverted/);
  });

  it('submitRegister refuses a signed tx that is not a register to the registry, and sends nothing', async () => {
    const f = fakeClient();
    const id = createEvmIdentity({ network: NETWORK, client: f.client });
    const other = await owner.signTransaction({ type: 'eip1559', chainId: 84532, nonce: 0, to: wallet.address, value: 1n, gas: 21_000n, maxFeePerGas: 7_000_000n, maxPriorityFeePerGas: 1_000_000n });
    await expect(id.submitRegister(other)).rejects.toThrow(/not a register transaction/);
    await expect(id.submitRegister(unsignedTx())).rejects.toThrow(/not signed/);
    expect(f.sent).toHaveLength(0);
  });
});

describe('checkRegisterTransaction', () => {
  const ok = { network: NETWORK } as const;
  it('accepts exactly register(string) to the registry and returns keccak256 of the unsigned bytes', () => {
    const u = unsignedTx();
    expect(checkRegisterTransaction(u, ok)).toBe(keccak256(u));
    expect(checkRegisterTransaction(u, { ...ok, agentURI: URI })).toBe(keccak256(u));
  });
  it.each([
    ['another contract', unsignedTx({ to: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432' }), /another contract/],
    ['no recipient (contract creation)', unsignedTx({ to: undefined }), /another contract/],
    ['register() (other selector)', unsignedTx({ data: encodeFunctionData({ abi: ABI, functionName: 'register', args: [] }) }), /another function/],
    ['register(string,(string,bytes)[])', unsignedTx({ data: encodeFunctionData({ abi: ABI, functionName: 'register', args: [URI, [{ metadataKey: 'k', metadataValue: '0x01' }]] }) }), /another function/],
    ['setAgentWallet', unsignedTx({ data: encodeFunctionData({ abi: ABI, functionName: 'setAgentWallet', args: [1n, getAddress(wallet.address), 1n, '0x'] }) }), /another function/],
    ['trailing calldata', unsignedTx({ data: concat([encodeFunctionData({ abi: ABI, functionName: 'register', args: [URI] }), '0xdeadbeef']) }), /calldata/],
    ['value > 0', unsignedTx({ value: 1n }), /value/],
    ['another chain id (Arbitrum Sepolia)', unsignedTx({ chainId: 421614 }), /chain id 421614/],
    ['an access list', unsignedTx({ accessList: [{ address: REGISTRY, storageKeys: [] }] }), /access list/],
    ['an absurd gas limit', unsignedTx({ gas: 10_000_001n }), /gas/],
    ['an absurd fee', unsignedTx({ maxFeePerGas: 10n ** 12n, maxPriorityFeePerGas: 10n ** 9n }), /fee/],
    ['a legacy tx', serializeTransaction({ type: 'legacy', chainId: 84532, nonce: 0, to: REGISTRY, gas: 161_908n, gasPrice: 7_000_000n, data: encodeFunctionData({ abi: ABI, functionName: 'register', args: [URI] }) }), /eip1559/],
    ['garbage', '0x02deadbeef' as Hex, /unreadable/],
  ] as const)('rejects %s', (_n, tx, why) => {
    expect(() => checkRegisterTransaction(tx as Hex, ok)).toThrow(/^agentenact: not a register transaction: /);
    expect(() => checkRegisterTransaction(tx as Hex, ok)).toThrow(why);
  });
  it('rejects a wrong agentURI', () => {
    expect(() => checkRegisterTransaction(unsignedTx(), { ...ok, agentURI: 'https://evil.example/a.json' })).toThrow(/agentURI/);
  });
  it('rejects a signed tx (the guard signs unsigned bytes only)', async () => {
    const signed = await owner.signTransaction(parseTransaction(unsignedTx()) as TransactionSerializableEIP1559);
    expect(() => checkRegisterTransaction(signed, ok)).toThrow(/signed/);
  });
  it('a mainnet chain id throws unless allowMainnet', () => {
    const main = unsignedTx({ chainId: 8453, to: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432' });
    expect(() => checkRegisterTransaction(main, { network: 'eip155:8453' })).toThrow(/mainnet/);
    expect(checkRegisterTransaction(main, { network: 'eip155:8453', allowMainnet: true })).toBe(keccak256(main));
    // A mainnet tx presented as a Base Sepolia one is still refused on its own chain id.
    expect(() => checkRegisterTransaction(main, { network: NETWORK, allowMainnet: true })).toThrow(/chain id 8453/);
  });
  it('a malformed `from` is refused (it cannot be checked against an unsigned tx, only validated)', () => {
    expect(() => checkRegisterTransaction(unsignedTx(), { ...ok, from: '0x1234' as Hex })).toThrow(/from/);
    expect(checkRegisterTransaction(unsignedTx(), { ...ok, from: owner.address })).toBe(keccak256(unsignedTx()));
  });
});

describe('agent wallet (model B): EIP-712 AgentWalletSet', () => {
  it('the typehash constant is keccak256 of the type string in IdentityRegistryUpgradeable.sol', () => {
    expect(AGENT_WALLET_SET_TYPEHASH).toBe(keccak256(toHex('AgentWalletSet(uint256 agentId,address newWallet,address owner,uint256 deadline)')));
    expect(REGISTER_SELECTOR).toBe('0xf2c298be');
  });

  it('typed data uses the live domain and ownerOf; its digest equals the contract formula; newWallet signs it', async () => {
    const f = fakeClient();
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 240);
    const td = await createEvmIdentity({ network: NETWORK, client: f.client }).agentWalletTypedData({ agentId: '11158', newWallet: wallet.address, deadline });
    expect(td.domain).toEqual({ name: 'ERC8004IdentityRegistry', version: '1', chainId: 84532, verifyingContract: REGISTRY });
    expect(td.primaryType).toBe('AgentWalletSet');
    expect(td.message).toEqual({ agentId: 11158n, newWallet: wallet.address, owner: owner.address, deadline });

    // The contract: keccak256(0x1901 ‖ domainSeparator ‖ keccak256(abi.encode(TYPEHASH, agentId, newWallet, owner, deadline))).
    const domainSeparator = keccak256(encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
      [keccak256(toHex('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')), keccak256(toHex('ERC8004IdentityRegistry')), keccak256(toHex('1')), 84532n, REGISTRY],
    ));
    const structHash = keccak256(encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }],
      [AGENT_WALLET_SET_TYPEHASH, 11158n, wallet.address, owner.address, deadline],
    ));
    expect(hashTypedData(td)).toBe(keccak256(concat(['0x1901', domainSeparator, structHash])));

    const signature = await wallet.signTypedData(td);
    expect(await recoverTypedDataAddress({ ...td, signature })).toBe(wallet.address);
  });

  it('a fixed vector: the digest for agentId 7 on Base Sepolia is stable', async () => {
    const td = {
      domain: { name: 'ERC8004IdentityRegistry', version: '1', chainId: 84532, verifyingContract: REGISTRY },
      types: { AgentWalletSet: [{ name: 'agentId', type: 'uint256' }, { name: 'newWallet', type: 'address' }, { name: 'owner', type: 'address' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'AgentWalletSet',
      message: { agentId: 7n, newWallet: '0x00000000000000000000000000000000000000aa', owner: '0x00000000000000000000000000000000000000bb', deadline: 1_765_200_000n },
    } as const;
    const structHash = keccak256(encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }],
      [AGENT_WALLET_SET_TYPEHASH, 7n, td.message.newWallet, td.message.owner, td.message.deadline],
    ));
    const domainSeparator = keccak256(encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
      [keccak256(toHex('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')), keccak256(toHex('ERC8004IdentityRegistry')), keccak256(toHex('1')), 84532n, REGISTRY],
    ));
    expect(hashTypedData(td)).toBe(keccak256(concat(['0x1901', domainSeparator, structHash])));
    expect(hashTypedData(td)).toBe('0x7fca64fe7c4d36f7a5e3b357e778817cdc052d677ca41e579a0d32dfac98c955');
  });

  it('a live domain that disagrees with the network (chain id or verifying contract) throws', async () => {
    const wrongContract = fakeClient({ domain: ['0x0f', 'ERC8004IdentityRegistry', '1', 84532n, '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432', `0x${'00'.repeat(32)}`, []] });
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 120);
    await expect(createEvmIdentity({ network: NETWORK, client: wrongContract.client }).agentWalletTypedData({ agentId: 11158n, newWallet: wallet.address, deadline })).rejects.toThrow(/domain/);
    const wrongChain = fakeClient({ domain: ['0x0f', 'ERC8004IdentityRegistry', '1', 8453n, REGISTRY, `0x${'00'.repeat(32)}`, []] });
    await expect(createEvmIdentity({ network: NETWORK, client: wrongChain.client }).agentWalletTypedData({ agentId: 11158n, newWallet: wallet.address, deadline })).rejects.toThrow(/domain/);
  });

  it('a deadline in the past or more than 5 minutes out is refused (the contract would revert)', async () => {
    const id = createEvmIdentity({ network: NETWORK, client: fakeClient().client });
    const now = BigInt(Math.floor(Date.now() / 1000));
    await expect(id.agentWalletTypedData({ agentId: 11158n, newWallet: wallet.address, deadline: now - 1n })).rejects.toThrow(/deadline/);
    await expect(id.agentWalletTypedData({ agentId: 11158n, newWallet: wallet.address, deadline: now + 301n })).rejects.toThrow(/deadline/);
  });

  it('setAgentWallet simulates as the owner, then sends setAgentWallet(agentId, newWallet, deadline, signature)', async () => {
    const f = fakeClient();
    const id = createEvmIdentity({ network: NETWORK, client: f.client });
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 240);
    const signature = await wallet.signTypedData(await id.agentWalletTypedData({ agentId: 11158n, newWallet: wallet.address, deadline }));
    const out = await id.setAgentWallet({ account: owner, agentId: '11158', newWallet: wallet.address, deadline, signature });
    expect(f.simulated.map((s) => s.functionName)).toEqual(['setAgentWallet']);
    expect(f.sent).toHaveLength(1);
    expect(out.txHash).toBe(keccak256(f.sent[0]!));
    const tx = parseTransaction(f.sent[0]!);
    expect(tx.to).toBe(REGISTRY.toLowerCase() as Hex);
    expect(decodeFunctionData({ abi: ABI, data: tx.data! })).toEqual({ functionName: 'setAgentWallet', args: [11158n, wallet.address, deadline, signature] });
  });

  it.each([
    ['an inflated fee (gas x maxFeePerGas over 0.01 ETH)', { fees: { maxFeePerGas: 10n ** 12n, maxPriorityFeePerGas: 10n ** 9n } }, /fee/],
    ['a priority fee above the max fee', { fees: { maxFeePerGas: 7_000_000n, maxPriorityFeePerGas: 8_000_000n } }, /fee/],
    ['an absurd gas estimate', { gas: 5_000_000n }, /gas/],
  ] as const)('setAgentWallet with %s is refused before signing, nothing sent', async (_n, over, why) => {
    const f = fakeClient({ ...over, balance: 10n ** 20n });
    let signed = 0;
    const counting = { address: owner.address, signTransaction: async (tx: Parameters<typeof owner.signTransaction>[0]) => { signed++; return owner.signTransaction(tx); } } as typeof owner;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 240);
    await expect(createEvmIdentity({ network: NETWORK, client: f.client }).setAgentWallet({ account: counting, agentId: 11158n, newWallet: wallet.address, deadline, signature: `0x${'00'.repeat(65)}` })).rejects.toThrow(why);
    expect(signed).toBe(0);
    expect(f.sent).toHaveLength(0);
  });

  it('register with an inflated fee is refused before signing, and prepareRegister never returns an unbounded tx', async () => {
    const f = fakeClient({ fees: { maxFeePerGas: 10n ** 12n, maxPriorityFeePerGas: 10n ** 9n }, balance: 10n ** 20n });
    const id = createEvmIdentity({ network: NETWORK, client: f.client });
    await expect(id.register({ account: owner, agentURI: URI })).rejects.toThrow(/fee/);
    await expect(id.prepareRegister({ from: owner.address, agentURI: URI })).rejects.toThrow(/fee/);
    expect(f.sent).toHaveLength(0);
  });

  it('setAgentWallet with a reverting simulation sends nothing', async () => {
    const f = fakeClient({ simulateRevert: true });
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 240);
    await expect(createEvmIdentity({ network: NETWORK, client: f.client }).setAgentWallet({ account: owner, agentId: 11158n, newWallet: wallet.address, deadline, signature: `0x${'00'.repeat(65)}` })).rejects.toThrow();
    expect(f.sent).toHaveLength(0);
  });

  it('getAgentWallet: the zero address is null, a set wallet is lowercase', async () => {
    expect(await createEvmIdentity({ network: NETWORK, client: fakeClient().client }).getAgentWallet('11158')).toBeNull();
    expect(await createEvmIdentity({ network: NETWORK, client: fakeClient({ agentWallet: wallet.address }).client }).getAgentWallet(11158n)).toBe(wallet.address.toLowerCase() as Hex);
  });
});

// Read-only, Base Sepolia only. Never sends: prepareRegister from a fresh key with zero balance.
describe.skipIf(process.env.AGENTENACT_LIVE_BASE_SEPOLIA !== '1')('live: Base Sepolia registry (read-only)', () => {
  it('reads eip712Domain + ownerOf(0) through agentWalletTypedData, and a zero-balance prepareRegister says needs-gas', async () => {
    const id = createEvmIdentity({ network: NETWORK });
    const fresh = privateKeyToAccount(generatePrivateKey()).address;
    const td = await id.agentWalletTypedData({ agentId: 0n, newWallet: fresh, deadline: BigInt(Math.floor(Date.now() / 1000) + 120) });
    expect(td.domain).toEqual({ name: 'ERC8004IdentityRegistry', version: '1', chainId: 84532, verifyingContract: REGISTRY });
    expect(td.message.owner).toMatch(/^0x[0-9a-fA-F]{40}$/);
    const p = await id.prepareRegister({ from: fresh, agentURI: URI });
    expect(p.state).toBe('needs-gas');
  }, 60_000);
});
