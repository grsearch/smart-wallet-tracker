// src/snapshot.js
// 在交易触发时拉 Birdeye 数据，算 RSI(7)，存快照
// Birdeye API docs: https://docs.birdeye.so/

const axios = require('axios');

const BIRDEYE_BASE = 'https://public-api.birdeye.so';

class Snapshotter {
  constructor(apiKey) {
    this.apiKey = apiKey;
    this.client = axios.create({
      baseURL: BIRDEYE_BASE,
      headers: {
        'X-API-KEY': apiKey,
        'x-chain': 'solana',
        Accept: 'application/json',
      },
      timeout: parseInt(process.env.SNAPSHOT_TIMEOUT_MS || '8000'),
    });
  }

  /**
   * 抓取一个 token 在 `blockTime` 时点的市场快照。
   * 返回 snapshot 对象 (与 db.snapshots 表字段对齐)。
   */
  async fetch(tokenMint, blockTime) {
    // 并行拉 3 个 endpoint
    const [ohlcv, overview, security] = await Promise.allSettled([
      this._getOHLCV(tokenMint, blockTime),
      this._getOverview(tokenMint),
      this._getSecurity(tokenMint),
    ]);

    const candles = ohlcv.status === 'fulfilled' ? ohlcv.value : [];
    const ov = overview.status === 'fulfilled' ? overview.value : {};
    const sec = security.status === 'fulfilled' ? security.value : {};

    const snap = this._buildSnapshot(candles, ov, sec, blockTime);
    return snap;
  }

  /**
   * 拉 blockTime 之前的 30 分钟 1m K 线（足够算 RSI(7) + 上下文）。
   */
  async _getOHLCV(mint, blockTime) {
    const timeFrom = blockTime - 30 * 60;
    const timeTo = blockTime;
    try {
      const { data } = await this.client.get('/defi/ohlcv', {
        params: {
          address: mint,
          type: '1m',
          time_from: timeFrom,
          time_to: timeTo,
        },
      });
      return data?.data?.items || [];
    } catch (e) {
      console.warn(`[snapshot] OHLCV failed for ${mint.slice(0,6)}: ${e.message}`);
      return [];
    }
  }

  async _getOverview(mint) {
    try {
      const { data } = await this.client.get('/defi/token_overview', {
        params: { address: mint },
      });
      return data?.data || {};
    } catch (e) {
      console.warn(`[snapshot] overview failed for ${mint.slice(0,6)}: ${e.message}`);
      return {};
    }
  }

  async _getSecurity(mint) {
    try {
      const { data } = await this.client.get('/defi/token_security', {
        params: { address: mint },
      });
      return data?.data || {};
    } catch (e) {
      return {};
    }
  }

  _buildSnapshot(candles, ov, sec, blockTime) {
    const snap = {
      price_now: null,
      price_60s_ago: null,
      price_5m_ago: null,
      price_30m_ago: null,
      high_5m: null,
      low_5m: null,
      volume_60s_buy: null,
      volume_60s_sell: null,
      volume_5m_buy: null,
      volume_5m_sell: null,
      rsi_7: null,
      market_cap: ov.mc ?? ov.marketCap ?? null,
      liquidity: ov.liquidity ?? null,
      holders: ov.holder ?? null,
      token_age_hours: null,
    };

    if (candles.length > 0) {
      const last = candles[candles.length - 1];
      snap.price_now = last.c;

      const findClosest = (target) => {
        let best = null;
        let bestDiff = Infinity;
        for (const c of candles) {
          const diff = Math.abs(c.unixTime - target);
          if (diff < bestDiff) {
            bestDiff = diff;
            best = c;
          }
        }
        return best;
      };

      const c60 = findClosest(blockTime - 60);
      const c5m = findClosest(blockTime - 5 * 60);
      const c30m = findClosest(blockTime - 30 * 60);
      snap.price_60s_ago = c60?.c ?? null;
      snap.price_5m_ago = c5m?.c ?? null;
      snap.price_30m_ago = c30m?.c ?? null;

      // 5 分钟内的高低 + 成交量
      const last5 = candles.filter(c => c.unixTime >= blockTime - 5 * 60);
      if (last5.length) {
        snap.high_5m = Math.max(...last5.map(c => c.h));
        snap.low_5m = Math.min(...last5.map(c => c.l));
        snap.volume_5m_buy = last5.reduce((s, c) => s + (c.vBuy || 0), 0);
        snap.volume_5m_sell = last5.reduce((s, c) => s + (c.vSell || 0), 0);
      }
      // 60s 成交量（取最后一根 1m 蜡烛）
      if (last) {
        snap.volume_60s_buy = last.vBuy ?? null;
        snap.volume_60s_sell = last.vSell ?? null;
      }

      // RSI(7)
      snap.rsi_7 = computeRSI(candles.map(c => c.c), 7);
    }

    if (sec.creationTime) {
      snap.token_age_hours = (blockTime - sec.creationTime) / 3600;
    }

    return snap;
  }
}

/**
 * Wilder's RSI. 数据不够时返回 null。
 */
function computeRSI(closes, period = 7) {
  if (!closes || closes.length < period + 1) return null;
  let gains = 0, losses = 0;
  // 初始平均（前 period 个）
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;

  // Wilder 平滑后续
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

module.exports = { Snapshotter, computeRSI };
