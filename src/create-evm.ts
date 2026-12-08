/**
 * `create-evm` — an agent identity on an ERC-8004 IdentityRegistry (Base Sepolia first).
 *
 *  - Model A: the agent's own key owns the identity. `register` simulates `register(string agentURI)`,
 *    signs one EIP-1559 tx with the account, sends it, waits, and reads the agentId from the receipt's
 *    `Registered` event emitted by the registry (never from the simulation: ids are assigned at inclusion).
 *    The registry also sets agentWallet = msg.sender at registration.
 *  - Vault flow (the key lives in a remote signer): `prepareRegister` builds the unsigned tx and reports gas;
 *    the signer runs `checkRegisterTransaction` on it and signs the returned hash; `submitRegister` sends.
 *  - Model B helpers: `agentWalletTypedData` (EIP-712 `AgentWalletSet`, domain read live from the registry)
 *    for the new wallet to sign, and `setAgentWallet` for the owner to submit it.
 *
 * Every tx built here is bounded before it is signed or handed out: gas ≤ a per-function cap,
 * priority fee ≤ max fee, gas × maxFeePerGas ≤ 0.01 native token.
 * Mainnets are refused unless `allowMainnet` (fail closed: only the testnets below count as testnets).
 * Every failure after a broadcast carries `txHash`: `register` mints a new id per call, so never retry blindly.
 * Only this module (and the EVM adapter) loads viem, an optional peer.
 * Facts pinned against erc-8004-contracts IdentityRegistryUpgradeable.sol (getVersion 2.0.0) and read live on
 * Base Sepolia 2026-12-08: eip712Domain() = ("ERC8004IdentityRegistry", "1", 84532, 0x8004A818…BD9e).
 */
import {
  createPublicClient, decodeFunctionData, encodeFunctionData, getAddress, http, isAddress, keccak256, parseAbi,
  parseTransaction, recoverTransactionAddress, serializeTransaction,
  type Hex, type LocalAccount, type TransactionSerializableEIP1559, type TransactionSerializedEIP1559,
} from 'viem';
import { NETWORKS, type Caip2 } from './networks.js';

/** The read/send surface used here; a viem PublicClient satisfies it. Test seam. */
export interface EvmIdentityClient {
  getChainId(): Promise<number>;
  readContract(a: { address: Hex; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown>;
  simulateContract(a: { address: Hex; abi: readonly unknown[]; functionName: string; args: readonly unknown[]; account: Hex }): Promise<{ result: unknown }>;
  estimateGas(a: { account: Hex; to: Hex; data: Hex; value?: bigint }): Promise<bigint>;
  estimateFeesPerGas(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  getBalance(a: { address: Hex }): Promise<bigint>;
  getTransactionCount(a: { address: Hex; blockTag: 'pending' }): Promise<number>;
  sendRawTransaction(a: { serializedTransaction: Hex }): Promise<Hex>;
  waitForTransactionReceipt(a: { hash: Hex }): Promise<{
    status: 'success' | 'reverted';
    transactionHash: Hex;
    logs: ReadonlyArray<{ address: string; topics: readonly Hex[]; data: Hex }>;
  }>;
}

export interface CreateEvmIdentityOptions {
  /** An eip155 network in NETWORKS with an identityRegistry. */
  network: Caip2;
  /** Default: the network's public RPC from NETWORKS. */
  rpcUrl?: string;
  /** Default: NETWORKS[network].identityRegistry. */
  identityRegistry?: Hex;
  /** Default false: a mainnet network throws at construction. */
  allowMainnet?: boolean;
  /** Test seam: a viem PublicClient-like. */
  client?: EvmIdentityClient;
}

/** A viem local or custom account (anything that can sign a serialized transaction). */
export type EvmTxSigner = Pick<LocalAccount, 'address' | 'signTransaction'>;

export type PrepareRegisterResult =
  | { state: 'ready'; unsigned: Hex; feeWei: string; balanceWei: string }
  /** needWei = feeWei - balanceWei: the shortfall to fund at the quoted fee. */
  | { state: 'needs-gas'; address: Hex; needWei: string; feeWei: string; balanceWei: string };

export interface AgentWalletTypedData {
  domain: { name: string; version: string; chainId: number; verifyingContract: Hex };
  types: { AgentWalletSet: Array<{ name: string; type: string }> };
  primaryType: 'AgentWalletSet';
  message: { agentId: bigint; newWallet: Hex; owner: Hex; deadline: bigint };
}

export interface RegisterResult {
  agentId: string;
  txHash: Hex;
  /** The identity owner from the Registered event, lowercase. */
  owner: Hex;
}

/** register(string) */
export const REGISTER_SELECTOR = '0xf2c298be';
/** keccak256("AgentWalletSet(uint256 agentId,address newWallet,address owner,uint256 deadline)") */
export const AGENT_WALLET_SET_TYPEHASH = '0x678b53cd718d595370ab070ebf48edfdcd834beac116bf23e625fc7f4d5b7d32';
/** keccak256("Registered(uint256,string,address)") */
const REGISTERED_TOPIC = '0xca52e62c367d81bb2e328eb795f7c7ba24afb478408a26c0e201d155c449bc4a';
/** The registry's MAX_DEADLINE_DELAY. */
const MAX_DEADLINE_DELAY = 300n;
/** Bounds a signer accepts: register with an 8 KiB URI stays well under 10M gas; 0.01 ETH caps what one tx can burn. */
const MAX_AGENT_URI_BYTES = 8192;
const MAX_REGISTER_GAS = 10_000_000n;
/** setAgentWallet: ownerOf, ECDSA or an ERC-1271 call, one storage write; ~100k in practice. */
const MAX_SET_AGENT_WALLET_GAS = 1_000_000n;
const GAS_CAP = { register: MAX_REGISTER_GAS, setAgentWallet: MAX_SET_AGENT_WALLET_GAS } as const;
const MAX_FEE_WEI = 10n ** 16n;
/** Fail closed: every eip155 chain not listed here is treated as a mainnet. */
const TESTNET_CHAIN_IDS = new Set([84532, 421614, 43113, 80002, 5042002]);

const REGISTRY_ABI = parseAbi([
  'function register(string agentURI) returns (uint256 agentId)',
  'function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes signature)',
  'function getAgentWallet(uint256 agentId) view returns (address)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)',
]);
const REGISTER_ONLY_ABI = parseAbi(['function register(string agentURI) returns (uint256 agentId)']);
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const lower = (a: string) => a.toLowerCase() as Hex;

function evmNetwork(network: Caip2, allowMainnet: boolean | undefined): { chainId: number; registry?: Hex; rpcUrl?: string } {
  if (!network.startsWith('eip155:')) throw new Error(`agentenact: ${network} is not an eip155 network`);
  const net = NETWORKS[network];
  if (!net) throw new Error(`agentenact: unsupported network ${network}`);
  const chainId = Number(network.slice('eip155:'.length));
  if (!TESTNET_CHAIN_IDS.has(chainId) && !allowMainnet) throw new Error(`agentenact: ${network} is a mainnet; pass allowMainnet to use it`);
  return { chainId, registry: net.identityRegistry as Hex | undefined, rpcUrl: net.rpcUrl };
}

function checkAgentUri(uri: unknown): string {
  if (typeof uri !== 'string' || uri.length === 0) throw new Error('agentenact: agentURI must be a non-empty string');
  if (new TextEncoder().encode(uri).byteLength > MAX_AGENT_URI_BYTES) throw new Error(`agentenact: agentURI exceeds ${MAX_AGENT_URI_BYTES} bytes`);
  return uri;
}

const isSigned = (tx: { r?: unknown; s?: unknown; v?: unknown; yParity?: unknown }) =>
  tx.r !== undefined || tx.s !== undefined || tx.v !== undefined || tx.yParity !== undefined;

/** Shape checks shared by the vault guard and submitRegister. Returns the decoded agentURI. */
function checkRegisterBody(
  tx: ReturnType<typeof parseTransaction>,
  o: { chainId: number; registry: Hex; agentURI?: string },
  fail: (why: string) => never,
): string {
  if (tx.type !== 'eip1559') fail('not eip1559');
  if (tx.chainId !== o.chainId) fail(`chain id ${tx.chainId ?? 'missing'}, expected ${o.chainId}`);
  if (!tx.to || lower(tx.to) !== lower(o.registry)) fail('another contract');
  if (tx.value !== undefined && tx.value !== 0n) fail('value is not zero');
  if (tx.accessList && tx.accessList.length > 0) fail('access list');
  if (!tx.data || tx.data.slice(0, 10).toLowerCase() !== REGISTER_SELECTOR) fail('another function');
  let uri: string;
  try {
    const decoded = decodeFunctionData({ abi: REGISTER_ONLY_ABI, data: tx.data! });
    uri = decoded.args[0];
  } catch {
    return fail('calldata');
  }
  if (encodeFunctionData({ abi: REGISTER_ONLY_ABI, functionName: 'register', args: [uri] }) !== tx.data!.toLowerCase()) fail('calldata');
  try {
    checkAgentUri(uri);
  } catch {
    fail('agentURI out of bounds');
  }
  if (o.agentURI !== undefined && uri !== o.agentURI) fail('another agentURI');
  if (tx.gas === undefined || tx.gas <= 0n || tx.gas > MAX_REGISTER_GAS) fail('gas limit');
  const maxFee = tx.maxFeePerGas;
  if (maxFee === undefined || tx.maxPriorityFeePerGas === undefined || tx.maxPriorityFeePerGas > maxFee || tx.gas! * maxFee > MAX_FEE_WEI) fail('fee');
  return uri;
}

/**
 * Vault-side guard (like checkBirthTransaction on Stellar): accept a serialized UNSIGNED tx only if it is exactly
 * `register(string)` (optionally with the given agentURI) to NETWORKS[network].identityRegistry, value 0, chain id
 * (read from the tx) equal to the network's, EIP-1559, no access list, gas ≤ 10M and gas × maxFeePerGas ≤ 0.01 ETH.
 * Mainnet chain ids throw unless `allowMainnet`. Returns the hash to sign (keccak256 of the unsigned bytes, the
 * EIP-1559 signing hash); throws `agentenact: not a register transaction: <why>` otherwise.
 * `from` is validated as an address only: an unsigned EIP-1559 tx carries no sender, so it cannot be bound here.
 * The vault binds the sender by signing with its own key.
 */
export function checkRegisterTransaction(
  unsigned: Hex,
  o: { network: Caip2; from?: Hex; agentURI?: string; allowMainnet?: boolean },
): Hex {
  const fail = (why: string): never => {
    throw new Error(`agentenact: not a register transaction: ${why}`);
  };
  let net: ReturnType<typeof evmNetwork>;
  try {
    net = evmNetwork(o.network, o.allowMainnet);
  } catch (e) {
    return fail((e as Error).message.replace(/^agentenact: /, ''));
  }
  if (!net.registry) fail(`no identity registry on ${o.network}`);
  if (o.from !== undefined && !isAddress(o.from, { strict: false })) fail('from is not an address');
  let tx: ReturnType<typeof parseTransaction>;
  try {
    tx = parseTransaction(unsigned);
  } catch {
    return fail('unreadable');
  }
  if (tx.type !== 'eip1559') fail('not eip1559');
  if (isSigned(tx)) fail('signed (the guard takes unsigned bytes)');
  let canonical: Hex;
  try {
    canonical = serializeTransaction(tx as TransactionSerializableEIP1559);
  } catch {
    return fail('unreadable');
  }
  if (canonical.toLowerCase() !== unsigned.toLowerCase()) fail('non-canonical encoding');
  checkRegisterBody(tx, { chainId: net.chainId, registry: net.registry!, agentURI: o.agentURI }, fail);
  return keccak256(unsigned);
}

export function createEvmIdentity(opts: CreateEvmIdentityOptions) {
  const net = evmNetwork(opts.network, opts.allowMainnet);
  const registry = (opts.identityRegistry ?? net.registry) as Hex | undefined;
  if (!registry || !isAddress(registry, { strict: false })) throw new Error(`agentenact: no identity registry for ${opts.network}`);
  const chainId = net.chainId;
  let client = opts.client;
  if (!client) {
    const rpcUrl = opts.rpcUrl ?? net.rpcUrl;
    if (!rpcUrl) throw new Error(`agentenact: rpcUrl is required for ${opts.network}`);
    client = createPublicClient({ transport: http(rpcUrl) }) as unknown as EvmIdentityClient;
  }
  const c = client;

  /** An rpcUrl override can point anywhere: compare the RPC's chain before reading state that a tx will rely on. */
  async function assertChain(): Promise<void> {
    const got = await c.getChainId();
    if (got !== chainId) throw new Error(`agentenact: RPC is on chain ${got}, expected ${chainId} (${opts.network})`);
  }

  function assertSigner(account: EvmTxSigner): void {
    if (!account || typeof account.signTransaction !== 'function' || !isAddress(account.address, { strict: false })) {
      throw new Error('agentenact: account must be a viem local or custom account that can signTransaction');
    }
  }

  /** Every path (register, prepareRegister, setAgentWallet) signs or hands out only a tx inside these bounds. */
  async function buildTx(fn: keyof typeof GAS_CAP, from: Hex, data: Hex): Promise<{ tx: TransactionSerializableEIP1559; fee: bigint; balance: bigint }> {
    const [nonce, estimate, fees, balance] = await Promise.all([
      c.getTransactionCount({ address: from, blockTag: 'pending' }),
      c.estimateGas({ account: from, to: registry!, data, value: 0n }),
      c.estimateFeesPerGas(),
      c.getBalance({ address: from }),
    ]);
    const gas = estimate + estimate / 5n; // 20% headroom over the estimate
    const refuse = (why: string): never => {
      throw new Error(`agentenact: refusing to sign ${fn}: ${why}`);
    };
    if (gas <= 0n || gas > GAS_CAP[fn]) refuse(`gas limit ${gas} exceeds ${GAS_CAP[fn]}`);
    if (fees.maxPriorityFeePerGas > fees.maxFeePerGas) refuse('priority fee above the max fee');
    if (gas * fees.maxFeePerGas > MAX_FEE_WEI) refuse(`fee ${gas * fees.maxFeePerGas} wei exceeds ${MAX_FEE_WEI}`);
    const tx: TransactionSerializableEIP1559 = {
      type: 'eip1559', chainId, nonce, to: registry!, value: 0n, data, gas,
      maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    };
    return { tx, fee: gas * fees.maxFeePerGas, balance };
  }

  const afterSend = (hash: Hex, why: string): Error =>
    Object.assign(new Error(`agentenact: tx ${hash} was broadcast but ${why}; check it on chain before retrying`), { txHash: hash });

  async function sendAndWait(signed: Hex) {
    const hash = await c.sendRawTransaction({ serializedTransaction: signed });
    let receipt: Awaited<ReturnType<EvmIdentityClient['waitForTransactionReceipt']>>;
    try {
      receipt = await c.waitForTransactionReceipt({ hash });
    } catch {
      throw afterSend(hash, 'no receipt arrived');
    }
    if (receipt.status !== 'success') throw afterSend(hash, 'it reverted');
    return { hash, receipt };
  }

  /** agentId + owner from the registry's own Registered event; a look-alike event from another contract is ignored. */
  function registered(hash: Hex, logs: ReadonlyArray<{ address: string; topics: readonly Hex[] }>, sender: Hex): RegisterResult {
    const log = logs.find((l) => lower(l.address) === lower(registry!) && l.topics[0]?.toLowerCase() === REGISTERED_TOPIC && l.topics.length === 3);
    if (!log) throw afterSend(hash, 'no Registered event from the registry is in its receipt');
    const owner = lower(`0x${log.topics[2]!.slice(-40)}`);
    if (owner !== lower(sender)) throw afterSend(hash, `the Registered owner ${owner} is not the sender ${lower(sender)}`);
    return { agentId: BigInt(log.topics[1]!).toString(), txHash: hash, owner };
  }

  async function simulate(functionName: 'register' | 'setAgentWallet', args: readonly unknown[], account: Hex): Promise<void> {
    await c.simulateContract({ address: registry!, abi: REGISTRY_ABI, functionName, args, account });
  }

  const toId = (agentId: string | bigint): bigint => {
    if (typeof agentId === 'bigint' ? agentId < 0n : !/^\d+$/.test(agentId)) throw new Error(`agentenact: bad agentId ${String(agentId)}`);
    return BigInt(agentId);
  };

  return {
    network: opts.network,
    chainId,
    identityRegistry: registry,

    /** Model A: the account owns the new identity. Simulates, sends, waits; agentId comes from the Registered log. */
    async register(p: { account: EvmTxSigner; agentURI: string }): Promise<RegisterResult> {
      const uri = checkAgentUri(p.agentURI);
      assertSigner(p.account);
      await assertChain();
      const from = getAddress(p.account.address);
      await simulate('register', [uri], from);
      const { tx, fee, balance } = await buildTx('register', from, encodeFunctionData({ abi: REGISTRY_ABI, functionName: 'register', args: [uri] }));
      if (balance < fee) throw new Error(`agentenact: ${from} needs ${fee - balance} more wei of gas to register (fee ${fee}, balance ${balance})`);
      checkRegisterBody(parseTransaction(serializeTransaction(tx)), { chainId, registry: registry!, agentURI: uri }, (why) => {
        throw new Error(`agentenact: built a bad register transaction: ${why}`);
      });
      const signed = await p.account.signTransaction(tx);
      const { hash, receipt } = await sendAndWait(signed);
      return registered(hash, receipt.logs, from);
    },

    /** For a remote signer: the unsigned EIP-1559 register tx from `from`, or how much gas it still needs. Sends nothing. */
    async prepareRegister(p: { from: Hex; agentURI: string }): Promise<PrepareRegisterResult> {
      const uri = checkAgentUri(p.agentURI);
      if (!isAddress(p.from, { strict: false })) throw new Error(`agentenact: bad from address ${p.from}`);
      await assertChain();
      const from = getAddress(p.from);
      await simulate('register', [uri], from);
      const { tx, fee, balance } = await buildTx('register', from, encodeFunctionData({ abi: REGISTRY_ABI, functionName: 'register', args: [uri] }));
      if (balance < fee) return { state: 'needs-gas', address: from, needWei: String(fee - balance), feeWei: String(fee), balanceWei: String(balance) };
      return { state: 'ready', unsigned: serializeTransaction(tx), feeWei: String(fee), balanceWei: String(balance) };
    },

    /** Send a signed serialized register tx (checked first: same shape as checkRegisterTransaction), wait, parse Registered. */
    async submitRegister(signed: Hex): Promise<RegisterResult> {
      const fail = (why: string): never => {
        throw new Error(`agentenact: not a register transaction: ${why}`);
      };
      let tx: ReturnType<typeof parseTransaction>;
      try {
        tx = parseTransaction(signed);
      } catch {
        return fail('unreadable');
      }
      if (tx.type !== 'eip1559') fail('not eip1559');
      if (tx.r === undefined || tx.s === undefined) fail('not signed');
      checkRegisterBody(tx, { chainId, registry: registry! }, fail);
      const sender = await recoverTransactionAddress({ serializedTransaction: signed as TransactionSerializedEIP1559 });
      await assertChain();
      const { hash, receipt } = await sendAndWait(signed);
      return registered(hash, receipt.logs, sender);
    },

    /** EIP-712 AgentWalletSet for `newWallet` to sign: domain read live (eip712Domain) and checked, owner = ownerOf(agentId). */
    async agentWalletTypedData(p: { agentId: string | bigint; newWallet: Hex; deadline: bigint }): Promise<AgentWalletTypedData> {
      const agentId = toId(p.agentId);
      if (!isAddress(p.newWallet, { strict: false }) || lower(p.newWallet) === ZERO_ADDRESS) throw new Error(`agentenact: bad newWallet ${p.newWallet}`);
      const now = BigInt(Math.floor(Date.now() / 1000));
      if (typeof p.deadline !== 'bigint' || p.deadline < now || p.deadline > now + MAX_DEADLINE_DELAY) {
        throw new Error('agentenact: deadline must be within the next 5 minutes (the registry refuses anything else)');
      }
      const [domain, owner] = await Promise.all([
        c.readContract({ address: registry!, abi: REGISTRY_ABI, functionName: 'eip712Domain' }) as Promise<readonly [Hex, string, string, bigint, Hex, Hex, readonly bigint[]]>,
        c.readContract({ address: registry!, abi: REGISTRY_ABI, functionName: 'ownerOf', args: [agentId] }) as Promise<Hex>,
      ]);
      const [, name, version, domainChainId, verifyingContract] = domain;
      if (domainChainId !== BigInt(chainId) || lower(verifyingContract) !== lower(registry!)) {
        throw new Error(`agentenact: registry EIP-712 domain mismatch (chain ${domainChainId}, contract ${verifyingContract})`);
      }
      return {
        domain: { name, version, chainId, verifyingContract: getAddress(verifyingContract) },
        types: {
          AgentWalletSet: [
            { name: 'agentId', type: 'uint256' },
            { name: 'newWallet', type: 'address' },
            { name: 'owner', type: 'address' },
            { name: 'deadline', type: 'uint256' },
          ],
        },
        primaryType: 'AgentWalletSet',
        message: { agentId, newWallet: getAddress(p.newWallet), owner: getAddress(owner), deadline: p.deadline },
      };
    },

    /** The owner (or an approved operator) binds `newWallet` with its EIP-712 signature. Simulates first. */
    async setAgentWallet(p: { account: EvmTxSigner; agentId: string | bigint; newWallet: Hex; deadline: bigint; signature: Hex }): Promise<{ txHash: Hex }> {
      const agentId = toId(p.agentId);
      if (!isAddress(p.newWallet, { strict: false })) throw new Error(`agentenact: bad newWallet ${p.newWallet}`);
      assertSigner(p.account);
      await assertChain();
      const from = getAddress(p.account.address);
      const args = [agentId, getAddress(p.newWallet), p.deadline, p.signature] as const;
      await simulate('setAgentWallet', args, from);
      const { tx, fee, balance } = await buildTx('setAgentWallet', from, encodeFunctionData({ abi: REGISTRY_ABI, functionName: 'setAgentWallet', args }));
      if (balance < fee) throw new Error(`agentenact: ${from} needs ${fee - balance} more wei of gas (fee ${fee}, balance ${balance})`);
      const { hash } = await sendAndWait(await p.account.signTransaction(tx));
      return { txHash: hash };
    },

    /** The bound agent wallet, lowercase, or null when unset. */
    async getAgentWallet(agentId: string | bigint): Promise<Hex | null> {
      const w = (await c.readContract({ address: registry!, abi: REGISTRY_ABI, functionName: 'getAgentWallet', args: [toId(agentId)] })) as Hex;
      return !w || lower(w) === ZERO_ADDRESS ? null : lower(w);
    },
  };
}

export type EvmIdentity = ReturnType<typeof createEvmIdentity>;
