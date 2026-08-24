#!/usr/bin/env python3
"""
Phase 2 数据层 / 双源漏斗 第一阶段拉数
The Graph 全量枚举 BSC + ETH，粗筛候选池，落库 pool_universe。

授权范围：只读 The Graph (POST GraphQL) + 写 SQLite (research.db.pool_universe)。
不碰 Gecko、不拉历史序列。
"""
import json, time, sqlite3, sys
import requests

KEY = open('/root/.openclaw/workspace/crypto-dashboard/secrets/thegraph.key').read().strip()
DB_PATH = '/root/.openclaw/workspace/crypto-dashboard/data/research.db'

SUBGRAPHS = {
    'bsc': {
        'subgraph_id': 'Hv1GncLY5docZoGtXjo4kwbTvxm3MAhVZqBZE4sUT9eZ',
        'protocol': 'pancakeswap-v3',
    },
    'eth': {
        'subgraph_id': '5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV',
        'protocol': 'uniswap-v3',
    },
}

# 稳定币白名单（按 chain，地址统一小写比较）
STABLE_WHITELIST = {
    'bsc': {
        '0x55d398326f99059ff775485246999027b3197955',  # USDT
        '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',  # USDC (Binance-Peg, corrected)
        '0xe9e7cea3dedca5984780bafc599bd69add087d56',  # BUSD
    },
    'eth': {
        '0xdac17f958d2ee523a2206206994597c13d831ec7',  # USDT
        '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',  # USDC
        '0x6b175474e89094c44da98b954eedeac495271d0f',  # DAI
    },
}

# 硬过滤阈值（CEO 已拍板）
TVL_MIN = 50000.0          # USD
VOLUME_MIN = 1000.0        # 累计 USD
POOL_AGE_MIN_SEC = 30 * 86400  # 30 天

POOL_FIELDS = """{
  id feeTier liquidity sqrtPrice volumeUSD feesUSD totalValueLockedUSD txCount createdAtTimestamp
  token0 { id symbol decimals }
  token1 { id symbol decimals }
}"""


def build_query(first=1000, order_by_volume=True):
    if order_by_volume:
        return ('{ pools(first: %d, orderBy: volumeUSD, orderDirection: desc) ' % first) + POOL_FIELDS + '}'
    return ('{ pools(first: %d) ' % first) + POOL_FIELDS + '}'


def graphql(url, query, chain, max_retries=6):
    """POST GraphQL，429/5xx 指数退避，bad indexers 重试。返回 data dict 或抛异常。"""
    backoff = 10.0
    for attempt in range(1, max_retries + 1):
        try:
            r = requests.post(url, json={'query': query}, timeout=150)
        except requests.exceptions.RequestException as e:
            print(f"    [{chain}] attempt {attempt}: network error {e!r}", flush=True)
            if attempt >= max_retries:
                raise
            time.sleep(min(backoff, 120.0))
            backoff = min(backoff * 2, 120.0)
            continue

        # 429 / 5xx 指数退避
        if r.status_code == 429 or r.status_code >= 500:
            print(f"    [{chain}] attempt {attempt}: HTTP {r.status_code}, backoff {backoff:.0f}s", flush=True)
            if attempt >= max_retries:
                raise RuntimeError(f"HTTP {r.status_code} after {max_retries} attempts")
            time.sleep(min(backoff, 120.0))
            backoff = min(backoff * 2, 120.0)
            continue

        try:
            d = r.json()
        except Exception:
            print(f"    [{chain}] attempt {attempt}: non-JSON body: {r.text[:200]!r}", flush=True)
            time.sleep(min(backoff, 120.0))
            backoff = min(backoff * 2, 120.0)
            continue

        if 'errors' in d:
            err = json.dumps(d['errors'])
            if 'bad indexers' in err:
                print(f"    [{chain}] attempt {attempt}: bad indexers, retry after 2s", flush=True)
                time.sleep(2.0)
                continue
            raise RuntimeError(f"GraphQL error (non-retryable): {err}")

        if 'data' not in d:
            raise RuntimeError(f"no data in response: {json.dumps(d)[:300]}")

        return d['data']

    raise RuntimeError(f"exhausted retries for {chain}")


def parse_pool(p):
    t0 = p.get('token0') or {}
    t1 = p.get('token1') or {}
    return {
        'id': (p.get('id') or '').lower(),
        'fee_tier': p.get('feeTier'),
        'liquidity': p.get('liquidity'),
        'sqrt_price': p.get('sqrtPrice'),
        'volume_usd': float(p.get('volumeUSD') or 0),
        'fees_usd': float(p.get('feesUSD') or 0),
        'tvl_usd': float(p.get('totalValueLockedUSD') or 0),
        'tx_count': int(p.get('txCount') or 0),
        'created_at': int(p.get('createdAtTimestamp') or 0) if p.get('createdAtTimestamp') else None,
        'token0': (t0.get('id') or '').lower(),
        'token1': (t1.get('id') or '').lower(),
        'token0_symbol': t0.get('symbol'),
        'token1_symbol': t1.get('symbol'),
        'token0_decimals': int(t0.get('decimals') or 0) if t0.get('decimals') not in (None, '') else None,
        'token1_decimals': int(t1.get('decimals') or 0) if t1.get('decimals') not in (None, '') else None,
    }


def hard_filter(pool, chain, now_ts):
    """返回 (drop_reason or None, checks)。checks 记录各条件独立命中情况。"""
    checks = {}
    wl = STABLE_WHITELIST[chain]

    checks['dual_stable'] = (pool['token0'] in wl) and (pool['token1'] in wl)
    checks['tvl_low'] = pool['tvl_usd'] < TVL_MIN
    checks['dead'] = (pool['volume_usd'] < VOLUME_MIN) or (pool['tx_count'] == 0)
    checks['too_young'] = False
    if pool['created_at'] is not None:
        checks['too_young'] = (now_ts - pool['created_at']) < POOL_AGE_MIN_SEC

    # 优先级：双稳定币 > 池龄不足 > 死池 > TVL不足
    if checks['dual_stable']:
        return '双稳定币', checks
    if checks['too_young']:
        return '池龄不足', checks
    if checks['dead']:
        return '死池', checks
    if checks['tvl_low']:
        return 'TVL不足', checks
    return None, checks


def main():
    now_ts = int(time.time())
    ingested_at = now_ts
    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()

    # ─── 冻结守卫（P0-2）：pool_universe 处于 freeze 态则中止，避免 INSERT OR REPLACE 静默覆盖 ───
    try:
        cur.execute("SELECT checksum FROM dataset_version WHERE ds_id = 'DS-main:pool_universe' AND kind = 'freeze'")
        _frozen = cur.fetchone()
    except sqlite3.OperationalError:
        _frozen = None  # dataset_version 表不存在则视为未冻结
    if _frozen:
        print('🛑 [freeze-guard] pool_universe 处于冻结态（DS-main:pool_universe，checksum=' + str(_frozen[0])[:16] + '…）。禁止 INSERT OR REPLACE 静默覆盖冻结数据。请先解冻。', flush=True)
        conn.close()
        sys.exit(3)

    total_summary = {}
    for chain, cfg in SUBGRAPHS.items():
        url = f"https://gateway.thegraph.com/api/{KEY}/subgraphs/id/{cfg['subgraph_id']}"
        print(f"=== chain={chain} protocol={cfg['protocol']} ===", flush=True)

        pools_raw = None
        # 方案1：orderBy volumeUSD desc 拉 first 1000
        try:
            data = graphql(url, build_query(first=1000, order_by_volume=True), chain)
            pools_raw = data.get('pools') or []
            print(f"    pulled (orderBy volumeUSD) = {len(pools_raw)}", flush=True)
        except Exception as e:
            print(f"    orderBy volumeUSD failed: {e!r}", flush=True)
            # 方案2：不加 orderBy 拉 first 1000，本地按 volumeUSD 排序
            try:
                time.sleep(2.0)
                data = graphql(url, build_query(first=1000, order_by_volume=False), chain)
                pools_raw = data.get('pools') or []
                pools_raw.sort(key=lambda p: float(p.get('volumeUSD') or 0), reverse=True)
                print(f"    pulled (no orderBy, local sort) = {len(pools_raw)}", flush=True)
            except Exception as e2:
                print(f"    FALLBACK also failed: {e2!r}", flush=True)
                total_summary[chain] = {'error': f'{e} | fallback: {e2}'}
                continue

        # 去重（子图理论上无重复，稳妥起见按 id 去重）
        seen = set()
        pools = []
        for p in pools_raw:
            pid = (p.get('id') or '').lower()
            if pid in seen:
                continue
            seen.add(pid)
            pools.append(parse_pool(p))

        kept = []
        drop_reason_count = {}
        check_count = {'dual_stable': 0, 'tvl_low': 0, 'dead': 0, 'too_young': 0}
        susp = {'vol': 0, 'tvl': 0}

        for pool in pools:
            reason, checks = hard_filter(pool, chain, now_ts)
            for k, v in checks.items():
                if v:
                    check_count[k] += 1
            if reason:
                drop_reason_count[reason] = drop_reason_count.get(reason, 0) + 1
            else:
                kept.append(pool)
                if pool['volume_usd'] > 1e12:
                    susp['vol'] += 1
                if pool['tvl_usd'] > 1e9:
                    susp['tvl'] += 1

        # 落库（仅保留 survivors）
        n = 0
        for pool in kept:
            cur.execute("""
                INSERT OR REPLACE INTO pool_universe
                (chain, canonical_address, protocol, fee_tier, token0, token1,
                 token0_symbol, token1_symbol, token0_decimals, token1_decimals,
                 volume_usd, fees_usd, tvl_usd, tx_count, liquidity, sqrt_price,
                 stage, status, drop_reason, created_at_timestamp, ingested_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """, (
                chain, pool['id'], cfg['protocol'], pool['fee_tier'],
                pool['token0'], pool['token1'],
                pool['token0_symbol'], pool['token1_symbol'],
                pool['token0_decimals'], pool['token1_decimals'],
                pool['volume_usd'], pool['fees_usd'], pool['tvl_usd'],
                pool['tx_count'], pool['liquidity'], pool['sqrt_price'],
                1, '保留', None, pool['created_at'], ingested_at,
            ))
            n += 1

        total_summary[chain] = {
            'pulled': len(pools),
            'kept': n,
            'drop_reason_count': drop_reason_count,
            'check_count': check_count,
            'suspicious': susp,
            'top': sorted(kept, key=lambda p: p['volume_usd'], reverse=True)[:10],
        }
        print(f"    pulled={len(pools)} kept={n} drop_reasons={drop_reason_count}", flush=True)
        print(f"    independent check hits={check_count} suspicious(vol>1e12/tvl>1e9)={susp}", flush=True)
        time.sleep(2.0)

    conn.commit()
    cur.execute("SELECT COUNT(*) FROM pool_universe")
    total_rows = cur.fetchone()[0]
    conn.close()

    print("\n===== FINAL SUMMARY =====", flush=True)
    print(json.dumps({c: {k: (v if k != 'top' else [(dict(x) if isinstance(x, dict) else x) for x in v]) for k, v in s.items()} for c, s in total_summary.items()}, ensure_ascii=False, indent=2, default=str), flush=True)
    print(f"TOTAL pool_universe rows = {total_rows}", flush=True)


if __name__ == '__main__':
    main()
