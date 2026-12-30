# tokens.py OUT : the recorded pools of study/room_study.py as one small file for scripts/room-figures.ts. The same choice of pools.
import json, sys
L = '/Users/khubair/leanmig/lanes/'
read = []
for t in json.load(open(L + 'pm-cost-0126/data/onchain_judged_pools.json'))['tokens']:
    p = t['verdict'].get('picked') or []
    if p: read.append([t['symbol'], sum(x['countedUsd'] for x in p), min(x['feeRateBps'] for x in p), sum(x['vol24hUsd'] or 0 for x in p)])
best = {}
for k in ('trending_pools', 'pools'):
    for x in json.load(open(L + f'mn-room-volume-1230/study/gecko-{k}.json'))['data']:
        if x['relationships']['dex']['data']['id'] not in ('pumpswap', 'raydium', 'meteora-damm-v2'): continue
        a = x['attributes']; b = x['relationships']['base_token']['data']['id']; d = float(a['reserve_in_usd'] or 0); v = float(a['volume_usd']['h24'] or 0)
        if d >= 25000 and (b not in best or best[b][0] < d): best[b] = (d, v)
json.dump({'read': [[n, round(d, 2), f, round(v, 2)] for n, d, f, v in read], 'busy': [[round(d, 2), round(v, 2)] for d, v in best.values()]}, open(sys.argv[1], 'w'), separators=(',', ':'))
print(len(read), len(best))
