// src/db.js
// SQLite 封装。表结构在 init() 里，加字段直接 ALTER TABLE。

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'tracker.db');

// 确保目录存在
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

function init() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS wallets (
      address TEXT PRIMARY KEY,
      label TEXT,
      active INTEGER DEFAULT 1,
      added_at INTEGER DEFAULT (strftime('%s','now'))
    );

    CREATE TABLE IF NOT EXISTS trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wallet TEXT NOT NULL,
      token TEXT NOT NULL,
      side TEXT NOT NULL,
      signature TEXT UNIQUE NOT NULL,
      block_time INTEGER NOT NULL,
      sol_amount REAL NOT NULL,
      token_amount REAL NOT NULL,
      price_usd REAL,
      dex TEXT,
      raw_json TEXT,
      created_at INTEGER DEFAULT (strftime('%s','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_trades_wallet_token ON trades(wallet, token, block_time);
    CREATE INDEX IF NOT EXISTS idx_trades_block_time ON trades(block_time);

    CREATE TABLE IF NOT EXISTS snapshots (
      trade_id INTEGER PRIMARY KEY,
      price_now REAL,
      price_60s_ago REAL,
      price_5m_ago REAL,
      price_30m_ago REAL,
      high_5m REAL,
      low_5m REAL,
      volume_60s_buy REAL,
      volume_60s_sell REAL,
      volume_5m_buy REAL,
      volume_5m_sell REAL,
      rsi_7 REAL,
      market_cap REAL,
      liquidity REAL,
      holders INTEGER,
      token_age_hours REAL,
      fetched_at INTEGER DEFAULT (strftime('%s','now')),
      FOREIGN KEY (trade_id) REFERENCES trades(id)
    );

    CREATE TABLE IF NOT EXISTS positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wallet TEXT NOT NULL,
      token TEXT NOT NULL,
      buy_time INTEGER NOT NULL,
      sell_time INTEGER,
      hold_seconds INTEGER,
      buy_price REAL NOT NULL,
      sell_price REAL,
      pnl_pct REAL,
      max_price_during_hold REAL,
      max_pnl_pct REAL,
      drawdown_from_peak REAL,
      buy_sol REAL NOT NULL,
      sell_sol REAL,
      status TEXT DEFAULT 'open',
      buy_trade_ids TEXT,
      sell_trade_ids TEXT,
      updated_at INTEGER DEFAULT (strftime('%s','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_positions_wallet ON positions(wallet, token, status);
  `);
}

const stmts = {
  insertTrade: db.prepare(`
    INSERT OR IGNORE INTO trades
      (wallet, token, side, signature, block_time, sol_amount, token_amount, price_usd, dex, raw_json)
    VALUES (@wallet, @token, @side, @signature, @block_time, @sol_amount, @token_amount, @price_usd, @dex, @raw_json)
  `),
  insertSnapshot: db.prepare(`
    INSERT OR REPLACE INTO snapshots (
      trade_id, price_now, price_60s_ago, price_5m_ago, price_30m_ago,
      high_5m, low_5m,
      volume_60s_buy, volume_60s_sell, volume_5m_buy, volume_5m_sell,
      rsi_7, market_cap, liquidity, holders, token_age_hours
    ) VALUES (
      @trade_id, @price_now, @price_60s_ago, @price_5m_ago, @price_30m_ago,
      @high_5m, @low_5m,
      @volume_60s_buy, @volume_60s_sell, @volume_5m_buy, @volume_5m_sell,
      @rsi_7, @market_cap, @liquidity, @holders, @token_age_hours
    )
  `),
  getActiveWallets: db.prepare(`SELECT address, label FROM wallets WHERE active = 1`),
  addWallet: db.prepare(`
    INSERT OR REPLACE INTO wallets (address, label, active)
    VALUES (?, ?, 1)
  `),
  removeWallet: db.prepare(`UPDATE wallets SET active = 0 WHERE address = ?`),
  reactivateWallet: db.prepare(`UPDATE wallets SET active = 1 WHERE address = ?`),
};

function insertTrade(trade) {
  const result = stmts.insertTrade.run({
    ...trade,
    raw_json: trade.raw_json ? JSON.stringify(trade.raw_json) : null,
  });
  return result.lastInsertRowid;
}

function insertSnapshot(snapshot) {
  stmts.insertSnapshot.run(snapshot);
}

function getActiveWallets() {
  return stmts.getActiveWallets.all();
}

function addWallet(address, label = null) {
  stmts.addWallet.run(address, label);
}

function removeWallet(address) {
  stmts.removeWallet.run(address);
}

function reactivateWallet(address) {
  stmts.reactivateWallet.run(address);
}

module.exports = {
  db,
  init,
  insertTrade,
  insertSnapshot,
  getActiveWallets,
  addWallet,
  removeWallet,
  reactivateWallet,
};
