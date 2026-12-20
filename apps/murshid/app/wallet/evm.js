'use strict';

// Ethereum and the EVM networks: balances, transfers, signatures, and the
// read-only RPC calls websites make through window.ethereum. All of it goes
// through viem, with the wallet's own public RPC endpoints.

const viem = require('viem');
const actions = require('viem/actions');
const { estimateL1Fee } = require('viem/op-stack');
const { OP_STACK_GAS_ORACLE } = require('./networks');
const { WalletError } = require('./errors');

// What websites may ask the node through the wallet: reading only. Anything
// that signs, sends or changes the wallet goes through an approval instead.
const READ_ONLY_METHODS = new Set([
  'eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_feeHistory', 'eth_gasPrice',
  'eth_getBalance', 'eth_getBlockByHash', 'eth_getBlockByNumber', 'eth_getBlockReceipts',
  'eth_getBlockTransactionCountByHash', 'eth_getBlockTransactionCountByNumber', 'eth_getCode',
  'eth_getFilterChanges', 'eth_getFilterLogs', 'eth_getLogs', 'eth_getProof', 'eth_getStorageAt',
  'eth_getTransactionByBlockHashAndIndex', 'eth_getTransactionByBlockNumberAndIndex',
  'eth_getTransactionByHash', 'eth_getTransactionCount', 'eth_getTransactionReceipt',
  'eth_getUncleByBlockHashAndIndex', 'eth_getUncleByBlockNumberAndIndex',
  'eth_getUncleCountByBlockHash', 'eth_getUncleCountByBlockNumber', 'eth_maxPriorityFeePerGas',
  'eth_newBlockFilter', 'eth_newFilter', 'eth_newPendingTransactionFilter', 'eth_syncing',
  'eth_uninstallFilter', 'eth_blobBaseFee', 'eth_simulateV1', 'net_listening', 'web3_sha3',
]);

// Function selectors worth a warning: these let someone else move your tokens.
const SELECTORS = {
  '0x095ea7b3': 'approve', // approve(address,uint256)
  '0xa22cb465': 'setApprovalForAll', // setApprovalForAll(address,bool)
  '0x39509351': 'increaseAllowance', // increaseAllowance(address,uint256)
  '0xa9059cbb': 'transfer', // transfer(address,uint256)
  '0x23b872dd': 'transferFrom', // transferFrom(address,address,uint256)
};

function validAddress(address) {
  if (typeof address !== 'string') return false;
  const trimmed = address.trim();
  // EIP-55: all-lowercase and all-uppercase have no checksum; mixed-case must match its checksum.
  if (/^0x[0-9A-F]{40}$/.test(trimmed)) return true;
  return viem.isAddress(trimmed, { strict: true });
}

function checksumAddress(address) {
  return viem.getAddress(String(address).trim());
}

function isNetworkError(error) {
  const names = [error?.name, error?.cause?.name];
  if (names.some((n) => n === 'HttpRequestError' || n === 'TimeoutError' || n === 'WebSocketRequestError')) return true;
  const text = `${error?.shortMessage || ''} ${error?.details || ''} ${error?.message || ''} ${error?.cause?.message || ''}`;
  return /HTTP request failed|timed out|no complete answer|fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_/i.test(text);
}

/** A quantity from a website: 0x-hex, a decimal string or a number. */
function quantity(value, name) {
  if (value === undefined || value === null || value === '') return undefined;
  try {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
    if (typeof value === 'string' && /^(0x[0-9a-f]+|\d+)$/i.test(value.trim())) return BigInt(value.trim());
  } catch {}
  throw new WalletError('failed', `invalid ${name}`);
}

function hexData(value) {
  if (value === undefined || value === null || value === '' || value === '0x') return undefined;
  if (typeof value === 'string' && /^0x([0-9a-f]{2})*$/i.test(value)) return value;
  throw new WalletError('failed', 'invalid data');
}

/** Plain words from a node's error, without viem's long "Request Arguments" tail. */
function reason(error) {
  const text = String(error?.shortMessage || error?.details || error?.message || error);
  return text.split('\n')[0].slice(0, 300);
}

class EvmClient {
  /** @param {typeof fetch} fetchFn */
  constructor(fetchFn) {
    this.fetchFn = fetchFn;
    this.clients = new Map();
    // The two node calls a transfer is prepared with (replaceable in tests).
    this.fill = (client, request) => actions.prepareTransactionRequest(client, request);
    this.l1DataFee = (client, args) => estimateL1Fee(client, args);
  }

  client(net) {
    let client = this.clients.get(net.id);
    if (!client) {
      const chain = viem.defineChain({
        id: net.chainId,
        name: net.name,
        nativeCurrency: { name: net.symbol, symbol: net.symbol, decimals: 18 },
        rpcUrls: { default: { http: [...net.rpc] } },
        blockExplorers: { default: { name: net.name, url: net.explorer } },
        testnet: net.testnet,
      });
      const transport = viem.fallback(net.rpc.map((url) => viem.http(url, { fetchFn: this.fetchFn, timeout: 15000, retryCount: 1 })));
      client = viem.createPublicClient({ chain, transport });
      this.clients.set(net.id, client);
    }
    return client;
  }

  async balance(net, address) {
    try {
      return await actions.getBalance(this.client(net), { address });
    } catch (error) {
      throw new WalletError('network', reason(error));
    }
  }

  /** A read-only call a website made. */
  async rpc(net, method, params) {
    if (!READ_ONLY_METHODS.has(method)) throw Object.assign(new Error(`${method} is not supported`), { rpcCode: 4200 });
    return this.client(net).request({ method, params: Array.isArray(params) ? params : [] });
  }

  /**
   * Fills in a transaction (nonce, gas, fees) so it can be shown and then signed
   * as is. `fee` is the most it can cost, L1 data fee included on OP chains.
   */
  async prepare(net, account, tx) {
    const client = this.client(net);
    const request = {
      account,
      chain: client.chain,
      to: tx.to,
      value: tx.value ?? 0n,
      data: tx.data,
      gas: tx.gas,
      nonce: tx.nonce,
      // EIP-1559 when either cap is given: a tip set on its own (zero
      // included) is kept and only the missing cap is estimated.
      ...(tx.maxFeePerGas !== undefined || tx.maxPriorityFeePerGas !== undefined
        ? { maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas }
        : tx.gasPrice !== undefined ? { gasPrice: tx.gasPrice } : {}),
    };
    for (const key of Object.keys(request)) if (request[key] === undefined) delete request[key];
    if (request.maxFeePerGas !== undefined && request.maxPriorityFeePerGas !== undefined && request.maxPriorityFeePerGas > request.maxFeePerGas) {
      throw new WalletError('failed', 'maxPriorityFeePerGas exceeds maxFeePerGas');
    }
    let prepared;
    try {
      prepared = await this.fill(client, request);
    } catch (error) {
      if (/insufficient funds/i.test(String(error?.message))) throw new WalletError('insufficient');
      if (isNetworkError(error)) throw new WalletError('network', reason(error));
      throw new WalletError('willFail', reason(error));
    }
    // What was asked for is what gets signed: a node filling the transaction
    // (eth_fillTransaction) may answer with its own tip or caps.
    for (const key of ['gas', 'nonce', 'maxFeePerGas', 'maxPriorityFeePerGas', 'gasPrice']) {
      if (request[key] !== undefined) prepared[key] = request[key];
    }
    if (prepared.maxFeePerGas !== undefined && prepared.maxPriorityFeePerGas !== undefined && prepared.maxPriorityFeePerGas > prepared.maxFeePerGas) {
      if (request.maxPriorityFeePerGas === undefined) prepared.maxPriorityFeePerGas = prepared.maxFeePerGas;
      else throw new WalletError('failed', 'maxPriorityFeePerGas exceeds maxFeePerGas');
    }
    const price = prepared.maxFeePerGas ?? prepared.gasPrice ?? 0n;
    let l1Fee = 0n;
    if (net.opStack) {
      // OP chains also charge for posting the transaction to Ethereum. An
      // unknown fee is not a free one: without it the "up to" shown would be
      // too low and Send all would leave nothing to pay it with.
      try {
        l1Fee = await this.l1DataFee(client, { account, chain: client.chain, to: prepared.to, value: prepared.value, data: prepared.data, gasPriceOracleAddress: OP_STACK_GAS_ORACLE });
      } catch (error) {
        throw new WalletError('network', `L1 data fee: ${reason(error)}`);
      }
    }
    return { request: prepared, fee: prepared.gas * price + l1Fee, l1Fee };
  }

  /**
   * Everything but the fee, for "Max". Gas is always estimated for a transfer
   * that carries value (a contract can need more gas for one, or refuse an
   * empty one), and the fee is reserved from the estimate for the value sent.
   */
  async prepareMax(net, account, to, balance) {
    if (balance <= 0n) throw new WalletError('insufficient');
    // First estimate: half the balance, a nonzero amount the account can usually
    // afford. When the fee takes more than the other half, ask again with the
    // smallest amount, before concluding there is nothing to send.
    let probe;
    for (const value of [balance / 2n > 0n ? balance / 2n : 1n, 1n]) {
      try {
        probe = await this.prepare(net, account, { to, value });
        break;
      } catch (error) {
        if (error?.code !== 'insufficient' || value === 1n) throw error;
      }
    }
    const { nonce, maxFeePerGas, maxPriorityFeePerGas, gasPrice } = probe.request;
    const prices = maxFeePerGas !== undefined ? { maxFeePerGas, maxPriorityFeePerGas } : { gasPrice };
    const price = maxFeePerGas ?? gasPrice ?? 0n;
    let gas = probe.request.gas;
    let l1Fee = probe.l1Fee;
    for (let attempt = 0; attempt < 3; attempt++) {
      // The L1 data fee moves the most; reserve it twice.
      const value = balance - gas * price - l1Fee * 2n;
      if (value <= 0n) throw new WalletError('insufficient');
      // Estimate again for exactly this value, at the same prices.
      const prepared = await this.prepare(net, account, { to, value, nonce, ...prices });
      if (prepared.request.gas <= gas && value + prepared.fee <= balance) return prepared; // the reserve covers it
      if (prepared.request.gas > gas) gas = prepared.request.gas;
      if (prepared.l1Fee > l1Fee) l1Fee = prepared.l1Fee;
    }
    throw new WalletError('failed', 'the gas estimate kept rising');
  }

  async send(net, account, prepared) {
    const client = this.client(net);
    try {
      const serializedTransaction = await account.signTransaction(prepared.request);
      return await actions.sendRawTransaction(client, { serializedTransaction });
    } catch (error) {
      if (/insufficient funds/i.test(String(error?.message))) throw new WalletError('insufficient');
      throw new WalletError('failed', reason(error));
    }
  }
}

/** What a website's transaction does, as far as the wallet can tell without an ABI. */
function describeCall(data) {
  if (!data || data.length < 10) return null;
  const name = SELECTORS[data.slice(0, 10).toLowerCase()];
  if (!name) return { selector: data.slice(0, 10) };
  const word = (i) => `0x${data.slice(10 + i * 64, 10 + (i + 1) * 64)}`;
  const fullWord = (i) => {
    const w = word(i);
    return w.length === 66 ? w : null;
  };
  const addressAt = (i) => {
    const w = fullWord(i);
    return w && /^0x0{24}[0-9a-f]{40}$/i.test(w) ? viem.getAddress(`0x${w.slice(26)}`) : null;
  };
  try {
    if (name === 'approve' || name === 'increaseAllowance') {
      const rawAmount = fullWord(1);
      const spender = addressAt(0);
      if (!rawAmount || !spender) return { name };
      const amount = BigInt(rawAmount);
      return { name, spender, unlimited: amount >= 2n ** 255n, revoking: name === 'approve' && amount === 0n };
    }
    if (name === 'setApprovalForAll') {
      const rawFlag = fullWord(1);
      const spender = addressAt(0);
      if (!rawFlag || !spender) return { name };
      return { name, spender, approved: BigInt(rawFlag) !== 0n };
    }
    if (name === 'transfer') {
      const recipient = addressAt(0);
      return recipient && fullWord(1) ? { name, recipient } : { name };
    }
    if (name === 'transferFrom') {
      const recipient = addressAt(1);
      return addressAt(0) && recipient && fullWord(2) ? { name, recipient } : { name };
    }
  } catch {}
  return { name };
}

/** Signs EIP-712 typed data given as a website sends it (JSON text or an object). */
async function signTypedData(account, input) {
  let data = input;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { throw new WalletError('failed', 'typed data is not JSON'); }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || !data.types || typeof data.types !== 'object' || Array.isArray(data.types)
    || typeof data.primaryType !== 'string' || !data.primaryType
    || !data.message || typeof data.message !== 'object' || Array.isArray(data.message)) {
    throw new WalletError('failed', 'incomplete typed data');
  }
  if (data.domain !== undefined && (typeof data.domain !== 'object' || data.domain === null || Array.isArray(data.domain))) {
    throw new WalletError('failed', 'invalid typed data domain');
  }
  const { EIP712Domain: domainType, ...types } = data.types;
  let domain = { ...(data.domain || {}) };
  // Per EIP-712, if EIP712Domain is declared, only its listed fields belong to the domain separator.
  if (Array.isArray(domainType)) {
    const allowed = new Set(domainType.map((f) => f && typeof f.name === 'string' ? f.name : null).filter(Boolean));
    domain = Object.fromEntries(Object.entries(domain).filter(([k]) => allowed.has(k)));
  }
  if (domain.chainId !== undefined) domain.chainId = quantity(domain.chainId, 'chainId');
  try {
    return await account.signTypedData({ domain, types, primaryType: data.primaryType, message: data.message });
  } catch (error) {
    throw new WalletError('failed', reason(error));
  }
}

/** The chain a typed data request names, if any (to warn when it is not the current one). */
function typedDataChain(input) {
  try {
    const data = typeof input === 'string' ? JSON.parse(input) : input;
    const id = data?.domain?.chainId;
    if (id === undefined || id === null || id === '') return null;
    return quantity(id, 'chainId') ?? null;
  } catch {
    return null;
  }
}

module.exports = { EvmClient, READ_ONLY_METHODS, validAddress, checksumAddress, quantity, hexData, describeCall, signTypedData, typedDataChain, reason };
