// src/pair-matcher.js
// 按方案 B 配对：同一 (wallet, token) 上的所有 buy 累计，
// 直到 sell 累计接近 buy 累计 token 量时 → 闭合为一笔 position。
// 可作为定时任务跑（每 10 分钟一次），也可手动 `npm run match`。

require('dotenv').config();
const { db } = require('./db');

const CLEAR_RATIO = 0.95; // sell 量到达 buy 量的 95% 视为清仓

function matchAll() {
  // 找所有有交易的 (wallet, token) 对
  const pairs = db.prepare(`
    SELECT DISTINCT wallet, token FROM trades
    ORDER BY wallet, token
  `).all();

  let created = 0, updated = 0;
  for (const { wallet, token } of pairs) {
    const r = matchOne(wallet, token);
    created += r.created;
    updated += r.updated;
  }
  console.log(`[pair-matcher] created=${created} updated=${updated} pairs=${pairs.length}`);
  return { created, updated };
}

function matchOne(wallet, token) {
  const trades = db.prepare(`
    SELECT t.*, s.price_now AS snap_price
    FROM trades t
    LEFT JOIN snapshots s ON s.trade_id = t.id
    WHERE wallet = ? AND token = ?
    ORDER BY block_time ASC, id ASC
  `).all(wallet, token);

  // 找出已经记录的最早 open position 起始 block_time
  const existing = db.prepare(`
    SELECT * FROM positions WHERE wallet = ? AND token = ?
    ORDER BY buy_time ASC
  `).all(wallet, token);

  // 简化：删除该 (wallet, token) 的旧 positions，全部重算
  // 因为新数据可能改变之前 open 的状态
  db.prepare(`DELETE FROM positions WHERE wallet = ? AND token = ?`).run(wallet, token);

  // 滚动配对
  let openBuys = [];   // { trade_id, time, sol, tokens, price }
  let openSells = [];  // 同上
  const positions = [];

  for (const t of trades) {
    const price = t.price_usd || t.snap_price || estimatePriceFromTrade(t);
    if (t.side === 'buy') {
      openBuys.push({
        trade_id: t.id, time: t.block_time,
        sol: t.sol_amount, tokens: t.token_amount, price,
      });
    } else {
      openSells.push({
        trade_id: t.id, time: t.block_time,
        sol: t.sol_amount, tokens: t.token_amount, price,
      });
    }

    // 累计 buy/sell 量
    const totalBuyTokens = openBuys.reduce((s, x) => s + x.tokens, 0);
    const totalSellTokens = openSells.reduce((s, x) => s + x.tokens, 0);

    // 如果 sell 累计 ≥ 95% × buy 累计 → 视为清仓
    if (openBuys.length > 0 && totalSellTokens >= totalBuyTokens * CLEAR_RATIO) {
      const pos = buildPosition(wallet, token, openBuys, openSells);
      positions.push(pos);
      openBuys = [];
      openSells = [];
    }
  }

  // 还有未平仓的 buy → open position
  if (openBuys.length > 0) {
    const pos = buildPosition(wallet, token, openBuys, openSells, /* open */ true);
    positions.push(pos);
  }

  const insertStmt = db.prepare(`
    INSERT INTO positions (
      wallet, token, buy_time, sell_time, hold_seconds,
      buy_price, sell_price, pnl_pct,
      buy_sol, sell_sol, status,
      buy_trade_ids, sell_trade_ids, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%s','now'))
  `);

  let created = 0;
  for (const p of positions) {
    insertStmt.run(
      p.wallet, p.token, p.buy_time, p.sell_time, p.hold_seconds,
      p.buy_price, p.sell_price, p.pnl_pct,
      p.buy_sol, p.sell_sol, p.status,
      JSON.stringify(p.buy_trade_ids), JSON.stringify(p.sell_trade_ids),
    );
    created++;
  }

  return { created, updated: 0 };
}

function buildPosition(wallet, token, buys, sells, isOpen = false) {
  const totalBuySol = buys.reduce((s, x) => s + x.sol, 0);
  const totalBuyTokens = buys.reduce((s, x) => s + x.tokens, 0);
  const avgBuyPrice = totalBuySol / totalBuyTokens; // SOL per token (近似)

  const totalSellSol = sells.reduce((s, x) => s + x.sol, 0);
  const totalSellTokens = sells.reduce((s, x) => s + x.tokens, 0);
  const avgSellPrice = totalSellTokens > 0 ? totalSellSol / totalSellTokens : null;

  const buyTime = buys[0].time;
  const sellTime = sells.length > 0 ? sells[sells.length - 1].time : null;
  const holdSeconds = sellTime ? sellTime - buyTime : null;

  const pnlPct = avgSellPrice && avgBuyPrice
    ? ((avgSellPrice - avgBuyPrice) / avgBuyPrice) * 100
    : null;

  return {
    wallet, token,
    buy_time: buyTime,
    sell_time: sellTime,
    hold_seconds: holdSeconds,
    buy_price: avgBuyPrice,
    sell_price: avgSellPrice,
    pnl_pct: pnlPct,
    buy_sol: totalBuySol,
    sell_sol: totalSellSol,
    status: isOpen ? 'open' : 'closed',
    buy_trade_ids: buys.map(b => b.trade_id),
    sell_trade_ids: sells.map(s => s.trade_id),
  };
}

function estimatePriceFromTrade(t) {
  // 从交易本身反推单价（SOL 计价）
  if (t.token_amount > 0) return t.sol_amount / t.token_amount;
  return null;
}

if (require.main === module) {
  const { init } = require('./db');
  init();
  matchAll();
  process.exit(0);
}

module.exports = { matchAll, matchOne };
