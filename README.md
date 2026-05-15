# Smart Wallet Tracker

追踪 Solana 聪明钱包，通过完整的交易快照反推他们的卖出策略。

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 配置 API keys
cp .env.example .env
# 编辑 .env 填入 HELIUS_API_KEY 和 BIRDEYE_API_KEY

# 3. 启动
npm start
```

打开 `http://localhost:3000` 看 dashboard。在 UI 里添加要监控的钱包地址即可开跑。

## 工作原理

1. **Helius Enhanced WS** (`transactionSubscribe`) 实时推送被监控钱包的每笔交易
2. **TX Parser** 通过比对 pre/post token balance + SOL balance 判断 buy/sell 方向、token、数量
3. **Birdeye Snapshot** 每笔交易触发时，拉过去 30 分钟的 1m K 线，算 RSI(7)、价格上下文、市值、流动性
4. **Pair Matcher** 每 10 分钟把同 (wallet, token) 的 buy/sell 配对成 position，算出实际 PnL 和持仓时长
5. **Dashboard** 展示统计：胜率、PnL 分布、持仓时长分布
6. **聚类分析**（离线 Python 脚本）把 positions 按特征聚类，反推出几种"卖出模式"

## 关键文件

```
src/
  index.js          # 入口，起 tracker + Express API
  tracker.js        # 主服务，串联 WS + 快照 + DB
  helius-ws.js      # Helius WS 订阅，含 swap 解析
  snapshot.js       # Birdeye 拉数据 + RSI 计算
  pair-matcher.js   # buy/sell 配对成 position
  db.js             # SQLite schema + helpers
public/
  index.html        # Dashboard (vanilla JS)
analyze/
  cluster.py        # K-means 聚类分析
data/
  tracker.db        # SQLite 数据
```

## 数据采集到分析的时间线

- **第 1 小时**：开始有交易数据，dashboard 能看到实时流
- **第 1 天**：每个钱包大概 50-200 个交易，能看到 PnL 分布初步形态
- **第 3-7 天**：positions 数据够多了（>50），跑 `npm run analyze` 看聚类结果
- **第 14 天+**：能可靠区分不同钱包的策略差异

## 反推策略的关键指标

dashboard 的统计提供 4 个关键信号：

1. **PnL 分布的形态**
   - 集中在 +15-25%：固定百分比止盈
   - 双峰（一个在 +20%，一个在 +100%）：trailing stop 或 RSI 退出
   - 长尾右侧：让利润奔跑

2. **持仓时长分布**
   - 集中在 <30 分钟：纯短线
   - 集中在 1-4 小时：等回弹
   - 分散 0-24 小时：跟价格走，无时间约束

3. **卖出时的 RSI 分布**（聚类脚本里）
   - 集中在 70-90：RSI 超买离场
   - 分散 30-70：纯价格策略

4. **亏损单的持仓时长**
   - 短（<1h）：有止损
   - 长（>6h）：扛单，靠胜率覆盖

## 命令

```bash
npm start                # 启动主服务
npm run match            # 手动触发一次 buy/sell 配对
python3 analyze/cluster.py [WALLET]  # 跑聚类分析
```

## API

| 接口 | 说明 |
|---|---|
| `GET /api/wallets` | 列出所有钱包 |
| `POST /api/wallets` | 添加钱包 `{address, label?}` |
| `DELETE /api/wallets/:address` | 停止追踪 |
| `GET /api/trades?wallet=...` | 查交易 |
| `GET /api/positions?wallet=...` | 查持仓 |
| `GET /api/stats/:wallet` | 钱包统计 (供 dashboard) |
| `POST /api/match` | 手动触发配对 |
| `GET /api/health` | 健康检查 |

## 已知限制

- 复杂多 hop swap（路由 3+ pool）解析可能不准，会被记成主要 token 的 swap
- 跨链桥、staking、NFT 操作会被错认为 swap → 会被价格快照空值过滤掉
- token_age 依赖 Birdeye security 接口，新发币可能为空
- 配对器按 95% 清仓比例闭合，遗留小尾巴 token 不影响后续配对（重新累计）
