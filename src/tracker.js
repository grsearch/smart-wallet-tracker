// src/tracker.js
// 主服务：订阅 WS → 落库 → 拉快照 → 异步存快照

const HeliusWS = require('./helius-ws');
const { Snapshotter } = require('./snapshot');
const dbModule = require('./db');

class Tracker {
  constructor() {
    this.ws = null;
    this.snapper = new Snapshotter(process.env.BIRDEYE_API_KEY);
    this.recentSigs = new Set(); // 简单去重缓存
    this.recentSigsList = [];
    this.stats = { trades: 0, snapshots: 0, errors: 0 };
  }

  start() {
    const wallets = dbModule.getActiveWallets().map(w => w.address);
    if (wallets.length === 0) {
      console.warn('[tracker] no active wallets, idling. Add via /api/wallets');
    }

    this.ws = new HeliusWS(process.env.HELIUS_API_KEY, wallets);
    this.ws.on('swap', (swap) => this._onSwap(swap));
    this.ws.start();
  }

  refreshWallets() {
    const wallets = dbModule.getActiveWallets().map(w => w.address);
    console.log(`[tracker] refreshing wallets: ${wallets.length}`);
    if (this.ws) this.ws.updateWallets(wallets);
  }

  async _onSwap(swap) {
    // 去重
    if (this.recentSigs.has(swap.signature + ':' + swap.wallet)) return;
    this.recentSigs.add(swap.signature + ':' + swap.wallet);
    this.recentSigsList.push(swap.signature + ':' + swap.wallet);
    if (this.recentSigsList.length > 1000) {
      const old = this.recentSigsList.shift();
      this.recentSigs.delete(old);
    }

    // 价格 = solAmount / tokenAmount（近似，SOL 计价；快照里再补 USD）
    const priceSol = swap.tokenAmount > 0 ? swap.solAmount / swap.tokenAmount : null;

    const trade = {
      wallet: swap.wallet,
      token: swap.token,
      side: swap.side,
      signature: swap.signature,
      block_time: swap.blockTime,
      sol_amount: swap.solAmount,
      token_amount: swap.tokenAmount,
      price_usd: null, // 快照里填
      dex: swap.dex,
      raw_json: null,
    };

    const tradeId = dbModule.insertTrade(trade);
    if (!tradeId) {
      // 已存在（UNIQUE signature 冲突），跳过
      return;
    }
    this.stats.trades++;
    console.log(`[${swap.side.toUpperCase()}] ${swap.wallet.slice(0,4)}.. ${swap.token.slice(0,4)}.. ` +
      `${swap.solAmount.toFixed(3)} SOL / ${swap.tokenAmount.toFixed(2)} tok (priceSol=${priceSol?.toExponential(3)})`);

    // 异步抓快照，不阻塞下一笔
    this._fetchSnapshot(tradeId, swap).catch(e => {
      console.error('[tracker] snapshot error:', e.message);
      this.stats.errors++;
    });
  }

  async _fetchSnapshot(tradeId, swap) {
    const snap = await this.snapper.fetch(swap.token, swap.blockTime);
    dbModule.insertSnapshot({ trade_id: tradeId, ...snap });
    this.stats.snapshots++;
    if (snap.price_now && snap.rsi_7 != null) {
      // 顺便把 price_usd 回填到 trade
      dbModule.db.prepare(`UPDATE trades SET price_usd = ? WHERE id = ?`)
        .run(snap.price_now, tradeId);
    }
  }
}

module.exports = Tracker;
