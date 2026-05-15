// src/index.js
// 入口：起 tracker + API server + 静态 dashboard

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const path = require('path');

const dbModule = require('./db');
const Tracker = require('./tracker');
const { matchAll } = require('./pair-matcher');

// 1. 初始化 DB
dbModule.init();

// 2. 启动 tracker
const tracker = new Tracker();
tracker.start();

// 3. 定时跑 pair-matcher
const MATCH_INTERVAL = parseInt(process.env.PAIR_MATCH_INTERVAL_MIN || '10') * 60 * 1000;
setInterval(() => {
  try {
    matchAll();
  } catch (e) {
    console.error('[index] match error:', e.message);
  }
}, MATCH_INTERVAL);
// 启动后 30s 跑一次
setTimeout(() => { try { matchAll(); } catch (e) { console.error(e); } }, 30000);

// 4. API
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// 钱包管理
app.get('/api/wallets', (req, res) => {
  const rows = dbModule.db.prepare(`
    SELECT w.*, 
      (SELECT COUNT(*) FROM trades WHERE wallet = w.address) AS trade_count,
      (SELECT MAX(block_time) FROM trades WHERE wallet = w.address) AS last_trade_time
    FROM wallets w
    ORDER BY w.added_at DESC
  `).all();
  res.json(rows);
});

app.post('/api/wallets', (req, res) => {
  const { address, label } = req.body;
  if (!address || address.length < 32) {
    return res.status(400).json({ error: 'invalid address' });
  }
  dbModule.addWallet(address, label || null);
  tracker.refreshWallets();
  res.json({ ok: true });
});

app.delete('/api/wallets/:address', (req, res) => {
  dbModule.removeWallet(req.params.address);
  tracker.refreshWallets();
  res.json({ ok: true });
});

app.post('/api/wallets/:address/reactivate', (req, res) => {
  dbModule.reactivateWallet(req.params.address);
  tracker.refreshWallets();
  res.json({ ok: true });
});

// 交易列表
app.get('/api/trades', (req, res) => {
  const wallet = req.query.wallet;
  const limit = Math.min(parseInt(req.query.limit) || 100, 1000);
  let sql = `
    SELECT t.*, s.rsi_7, s.price_now, s.price_5m_ago, s.market_cap, s.liquidity
    FROM trades t
    LEFT JOIN snapshots s ON s.trade_id = t.id
  `;
  const params = [];
  if (wallet) { sql += ` WHERE t.wallet = ?`; params.push(wallet); }
  sql += ` ORDER BY t.block_time DESC LIMIT ?`;
  params.push(limit);
  res.json(dbModule.db.prepare(sql).all(...params));
});

// 持仓 (positions)
app.get('/api/positions', (req, res) => {
  const wallet = req.query.wallet;
  let sql = `SELECT * FROM positions`;
  const params = [];
  if (wallet) { sql += ` WHERE wallet = ?`; params.push(wallet); }
  sql += ` ORDER BY buy_time DESC LIMIT 500`;
  res.json(dbModule.db.prepare(sql).all(...params));
});

// 钱包统计（核心反推依据）
app.get('/api/stats/:wallet', (req, res) => {
  const wallet = req.params.wallet;
  const closed = dbModule.db.prepare(`
    SELECT * FROM positions WHERE wallet = ? AND status = 'closed' AND pnl_pct IS NOT NULL
  `).all(wallet);

  if (closed.length === 0) {
    return res.json({ wallet, count: 0 });
  }

  const wins = closed.filter(p => p.pnl_pct > 0);
  const winRate = wins.length / closed.length;
  const avgPnl = mean(closed.map(p => p.pnl_pct));
  const medianPnl = median(closed.map(p => p.pnl_pct));
  const avgHoldMin = mean(closed.map(p => p.hold_seconds / 60));

  // 卖出 PnL 分布桶
  const buckets = bucketize(closed.map(p => p.pnl_pct), [
    -100, -50, -30, -15, -5, 0, 5, 15, 30, 50, 100, 200, 500, 10000,
  ]);

  // 持仓时长桶（分钟）
  const holdBuckets = bucketize(closed.map(p => p.hold_seconds / 60), [
    0, 1, 5, 15, 30, 60, 120, 240, 480, 1440, 10000,
  ]);

  res.json({
    wallet,
    count: closed.length,
    win_rate: winRate,
    avg_pnl_pct: avgPnl,
    median_pnl_pct: medianPnl,
    avg_hold_min: avgHoldMin,
    pnl_buckets: buckets,
    hold_buckets: holdBuckets,
  });
});

function mean(arr) { return arr.reduce((s, x) => s + x, 0) / arr.length; }
function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function bucketize(values, bins) {
  const counts = new Array(bins.length - 1).fill(0);
  for (const v of values) {
    for (let i = 0; i < bins.length - 1; i++) {
      if (v >= bins[i] && v < bins[i + 1]) { counts[i]++; break; }
    }
  }
  return bins.slice(0, -1).map((b, i) => ({ from: b, to: bins[i+1], count: counts[i] }));
}

// 触发即时配对（debug）
app.post('/api/match', (req, res) => {
  const result = matchAll();
  res.json(result);
});

// 健康检查
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    stats: tracker.stats,
    wallets: dbModule.getActiveWallets().length,
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`[index] dashboard on http://localhost:${PORT}`);
});

process.on('SIGINT', () => {
  console.log('shutting down...');
  if (tracker.ws) tracker.ws.stop();
  process.exit(0);
});
