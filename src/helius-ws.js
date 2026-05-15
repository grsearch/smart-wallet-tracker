// src/helius-ws.js
// Helius Enhanced WebSocket: transactionSubscribe
// 直接拿到已经解析好的 swap (tokenTransfers + nativeTransfers)

const WebSocket = require('ws');
const EventEmitter = require('events');

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const WSOL_MINT = 'So11111111111111111111111111111111111111112';

class HeliusWS extends EventEmitter {
  constructor(apiKey, wallets) {
    super();
    this.apiKey = apiKey;
    this.wallets = new Set(wallets);
    this.ws = null;
    this.reqId = 1;
    this.subId = null;
    this.reconnectDelay = 1000;
    this.alive = false;
    this.pingTimer = null;
  }

  url() {
    return `wss://atlas-mainnet.helius-rpc.com/?api-key=${this.apiKey}`;
  }

  start() {
    this.alive = true;
    this._connect();
  }

  stop() {
    this.alive = false;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.ws) this.ws.close();
  }

  updateWallets(wallets) {
    this.wallets = new Set(wallets);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      // 重新订阅
      this._unsubscribe();
      setTimeout(() => this._subscribe(), 300);
    }
  }

  _connect() {
    console.log(`[helius-ws] connecting (${this.wallets.size} wallets)...`);
    this.ws = new WebSocket(this.url());

    this.ws.on('open', () => {
      console.log('[helius-ws] connected');
      this.reconnectDelay = 1000;
      this._subscribe();
      // Helius 建议每 30s 一次 ping
      this.pingTimer = setInterval(() => {
        if (this.ws.readyState === WebSocket.OPEN) this.ws.ping();
      }, 30000);
    });

    this.ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        this._handle(msg);
      } catch (e) {
        console.error('[helius-ws] parse error:', e.message);
      }
    });

    this.ws.on('close', (code, reason) => {
      console.warn(`[helius-ws] closed code=${code} reason=${reason}`);
      if (this.pingTimer) clearInterval(this.pingTimer);
      if (!this.alive) return;
      setTimeout(() => this._connect(), this.reconnectDelay);
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30000);
    });

    this.ws.on('error', (err) => {
      console.error('[helius-ws] error:', err.message);
    });
  }

  _subscribe() {
    if (this.wallets.size === 0) {
      console.warn('[helius-ws] no wallets to subscribe');
      return;
    }
    const req = {
      jsonrpc: '2.0',
      id: this.reqId++,
      method: 'transactionSubscribe',
      params: [
        {
          accountInclude: Array.from(this.wallets),
          failed: false,
        },
        {
          commitment: 'confirmed',
          encoding: 'jsonParsed',
          transactionDetails: 'full',
          showRewards: false,
          maxSupportedTransactionVersion: 0,
        },
      ],
    };
    this.ws.send(JSON.stringify(req));
    console.log(`[helius-ws] subscribed ${this.wallets.size} wallets`);
  }

  _unsubscribe() {
    if (!this.subId) return;
    this.ws.send(JSON.stringify({
      jsonrpc: '2.0',
      id: this.reqId++,
      method: 'transactionUnsubscribe',
      params: [this.subId],
    }));
    this.subId = null;
  }

  _handle(msg) {
    // 订阅确认: { id, result: <subscriptionId> }
    if (msg.id && typeof msg.result === 'number') {
      this.subId = msg.result;
      return;
    }
    // 数据推送: { method: 'transactionNotification', params: { result: {...} } }
    if (msg.method === 'transactionNotification') {
      const payload = msg.params?.result;
      if (payload) this._processTx(payload);
    }
  }

  _processTx(payload) {
    // payload 结构: { signature, transaction, slot, ... }
    // 关键字段: transaction.meta, transaction.transaction.message
    const sig = payload.signature;
    const tx = payload.transaction;
    if (!tx || !tx.meta) return;

    const meta = tx.meta;
    if (meta.err) return; // 失败交易跳过

    const accountKeys = tx.transaction?.message?.accountKeys || [];
    // 找到这笔交易里出现的是哪个 watched wallet（payload 里通常有所有 account）
    const matchedWallets = [];
    for (const k of accountKeys) {
      const addr = typeof k === 'string' ? k : k.pubkey;
      if (this.wallets.has(addr)) matchedWallets.push(addr);
    }
    if (matchedWallets.length === 0) return;

    // 对每个 matched wallet 解析 swap
    for (const wallet of matchedWallets) {
      const swap = this._extractSwap(meta, accountKeys, wallet);
      if (swap) {
        this.emit('swap', {
          wallet,
          signature: sig,
          blockTime: payload.blockTime || Math.floor(Date.now() / 1000),
          slot: payload.slot,
          ...swap,
        });
      }
    }
  }

  /**
   * 从 tx.meta 解析这个 wallet 的 swap。
   * 策略: 比对 pre/post token balances + pre/post SOL balance。
   *   - wallet 的 SOL 减少 + 某 token 增加 = buy
   *   - wallet 的 SOL 增加 + 某 token 减少 = sell
   * 用 balance diff 比解析 instruction 更稳，跨 DEX 都适用。
   */
  _extractSwap(meta, accountKeys, wallet) {
    const preTokens = meta.preTokenBalances || [];
    const postTokens = meta.postTokenBalances || [];

    // 找 wallet 在 accountKeys 中的 index（用于匹配 SOL balance）
    let walletIdx = -1;
    for (let i = 0; i < accountKeys.length; i++) {
      const addr = typeof accountKeys[i] === 'string' ? accountKeys[i] : accountKeys[i].pubkey;
      if (addr === wallet) { walletIdx = i; break; }
    }
    if (walletIdx < 0) return null;

    // SOL diff（不含手续费扣除是不可能的，所以容忍误差）
    const preSol = meta.preBalances[walletIdx] || 0;
    const postSol = meta.postBalances[walletIdx] || 0;
    const fee = meta.fee || 0;
    // walletIdx === 0 时 fee 是这个钱包付的
    const solDiff = (postSol - preSol + (walletIdx === 0 ? fee : 0)) / 1e9;

    // 按 owner 聚合 token diff
    const tokenDiffs = {}; // mint -> { pre, post }
    for (const tb of preTokens) {
      if (tb.owner !== wallet) continue;
      const mint = tb.mint;
      tokenDiffs[mint] = tokenDiffs[mint] || { pre: 0, post: 0 };
      tokenDiffs[mint].pre += parseFloat(tb.uiTokenAmount?.uiAmountString || '0');
    }
    for (const tb of postTokens) {
      if (tb.owner !== wallet) continue;
      const mint = tb.mint;
      tokenDiffs[mint] = tokenDiffs[mint] || { pre: 0, post: 0 };
      tokenDiffs[mint].post += parseFloat(tb.uiTokenAmount?.uiAmountString || '0');
    }

    // 排除 WSOL（它和 SOL 是一体的）
    delete tokenDiffs[WSOL_MINT];

    // 找出变化最大的 token（绝对值）
    let bestMint = null;
    let bestDelta = 0;
    for (const [mint, { pre, post }] of Object.entries(tokenDiffs)) {
      const delta = post - pre;
      if (Math.abs(delta) > Math.abs(bestDelta)) {
        bestMint = mint;
        bestDelta = delta;
      }
    }

    if (!bestMint || Math.abs(bestDelta) < 1e-9) return null;
    // 噪音过滤: SOL 变化 < 0.001 视为非 swap（手续费/dust）
    if (Math.abs(solDiff) < 0.001) return null;

    const side = bestDelta > 0 ? 'buy' : 'sell';
    // buy: SOL 应该减少 → solDiff < 0；sell: solDiff > 0
    if (side === 'buy' && solDiff > 0) return null;
    if (side === 'sell' && solDiff < 0) return null;

    return {
      token: bestMint,
      side,
      tokenAmount: Math.abs(bestDelta),
      solAmount: Math.abs(solDiff),
      dex: this._guessDex(accountKeys),
    };
  }

  _guessDex(accountKeys) {
    const keys = accountKeys.map(k => typeof k === 'string' ? k : k.pubkey);
    // 常见 program id
    const programs = {
      '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'raydium',
      '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P': 'pump',
      'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK': 'meteora',
      'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc': 'orca',
    };
    for (const k of keys) {
      if (programs[k]) return programs[k];
    }
    return 'unknown';
  }
}

module.exports = HeliusWS;
