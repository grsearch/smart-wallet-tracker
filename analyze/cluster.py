"""
analyze/cluster.py
跑：python3 analyze/cluster.py [WALLET]

对某个钱包的所有 closed positions 做 K-means 聚类，
看出"卖出模式"的几个主要类别。

依赖: pandas, numpy, scikit-learn
  pip install pandas numpy scikit-learn --break-system-packages
"""

import sqlite3
import sys
import os
import pandas as pd
import numpy as np
from sklearn.cluster import KMeans
from sklearn.preprocessing import StandardScaler

DB = os.environ.get('DB_PATH', os.path.join(os.path.dirname(__file__), '..', 'data', 'tracker.db'))


def load_positions(wallet=None):
    con = sqlite3.connect(DB)
    q = """
      SELECT p.*,
        (SELECT s.rsi_7 FROM snapshots s
         JOIN trades t ON t.id = s.trade_id
         WHERE t.signature IN (
           SELECT value FROM json_each(p.sell_trade_ids)
         ) LIMIT 1) AS sell_rsi
      FROM positions p
      WHERE p.status = 'closed' AND p.pnl_pct IS NOT NULL
    """
    if wallet:
        q += f" AND p.wallet = '{wallet}'"
    df = pd.read_sql(q, con)
    con.close()
    return df


def cluster(df, k=4):
    if len(df) < 20:
        print(f"[cluster] only {len(df)} closed positions, need at least 20 for meaningful clustering")
        return None

    # 特征工程
    df = df.copy()
    df['hold_min'] = df['hold_seconds'] / 60
    df['log_hold'] = np.log1p(df['hold_min'])

    features = ['pnl_pct', 'log_hold']
    # 如果 sell_rsi 存在，也加进来
    if 'sell_rsi' in df.columns and df['sell_rsi'].notna().sum() > len(df) * 0.5:
        features.append('sell_rsi')
        df = df.dropna(subset=features)

    X = df[features].values
    scaler = StandardScaler()
    Xs = scaler.fit_transform(X)

    km = KMeans(n_clusters=k, n_init=10, random_state=42)
    df['cluster'] = km.fit_predict(Xs)

    # 总结每个簇
    print(f"\n{'='*70}")
    print(f"找到 {k} 个交易模式 (基于 {len(df)} 个闭合持仓)")
    print('='*70)
    for c in range(k):
        sub = df[df['cluster'] == c]
        print(f"\n模式 #{c} ({len(sub)} 笔, {len(sub)/len(df)*100:.0f}%):")
        print(f"  PnL: 中位 {sub['pnl_pct'].median():+.1f}% (范围 {sub['pnl_pct'].quantile(0.1):+.1f}% ~ {sub['pnl_pct'].quantile(0.9):+.1f}%)")
        print(f"  持仓: 中位 {sub['hold_min'].median():.1f}m (范围 {sub['hold_min'].quantile(0.1):.1f}m ~ {sub['hold_min'].quantile(0.9):.1f}m)")
        if 'sell_rsi' in features:
            print(f"  卖出RSI: 中位 {sub['sell_rsi'].median():.1f}")

        # 用最简单的标签描述
        label = label_cluster(sub)
        print(f"  → 推测策略: {label}")

    return df


def label_cluster(sub):
    pnl_med = sub['pnl_pct'].median()
    hold_med = sub['hold_min'].median()

    if pnl_med > 15 and hold_med < 60:
        return "快速止盈 (~15-30%, 短持仓)"
    if pnl_med > 50:
        return "放飞盈利 (>50%, trailing/RSI 超买?)"
    if pnl_med > 0 and pnl_med < 15:
        return "保本/小赚出场"
    if pnl_med < -20:
        return "深亏认输 (止损或超时)"
    if pnl_med < 0:
        return "小亏出场"
    return "未分类"


def main():
    wallet = sys.argv[1] if len(sys.argv) > 1 else None
    df = load_positions(wallet)
    print(f"加载 {len(df)} 个闭合持仓" + (f" (wallet={wallet[:6]}...)" if wallet else ""))
    if len(df) == 0:
        print("没数据，等 tracker 多跑一会再来")
        return

    # 总体统计
    print(f"\n总体: 胜率 {(df['pnl_pct']>0).mean()*100:.1f}%, "
          f"平均 PnL {df['pnl_pct'].mean():+.1f}%, "
          f"中位 PnL {df['pnl_pct'].median():+.1f}%")

    # 聚类
    cluster(df, k=4)


if __name__ == '__main__':
    main()
