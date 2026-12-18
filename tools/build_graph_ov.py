#!/usr/bin/env python3
"""Build the Marshrut routing graph (same binary layout as build_graph.py) from Overture Maps
transportation data (segment.parquet + connector.parquet, already cut to the Tashkent box)."""
import sys, struct, gzip, json, math, array
from collections import defaultdict
import pyarrow.parquet as pq
from shapely import wkb

SEG, CON, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
CLS = {'motorway': (1, 80), 'trunk': (3, 70), 'primary': (5, 55), 'secondary': (7, 45), 'tertiary': (9, 38),
       'unclassified': (11, 30), 'residential': (12, 25), 'living_street': (13, 18), 'service': (14, 15), 'unknown': (15, 20)}
LINK = {1: (2, 45), 3: (4, 40), 5: (6, 35), 7: (8, 30), 9: (10, 28)}
MOTOR = {'motor_vehicle', 'car', 'vehicle'}


def hav(a, b):
    R = 6371000
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    x = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * R * math.asin(math.sqrt(x))


con = {r['id']: wkb.loads(r['geometry']).coords[0] for r in pq.read_table(CON, columns=['id', 'geometry']).to_pylist()}
rows = pq.read_table(SEG).to_pylist()
nid, ncoord = {}, []
def node(cid):
    if cid not in nid:
        nid[cid] = len(ncoord)
        lo, la = con[cid]
        ncoord.append((la, lo))
    return nid[cid]

names, nlist = {'': 0}, ['']
edges = []
skipped = defaultdict(int)
for r in rows:
    if r['subtype'] != 'road' or r['class'] not in CLS:
        skipped['class'] += 1; continue
    flags = {f for x in (r['road_flags'] or []) for f in x['values'] if not x.get('between')}
    if flags & {'is_under_construction', 'is_abandoned', 'is_indoor'}:
        skipped['flag'] += 1; continue
    if r['subclass'] in ('parking_aisle', 'sidewalk', 'crosswalk'):
        skipped['sub'] += 1; continue
    cid, sp = CLS[r['class']]
    if r['subclass'] == 'link' and cid in LINK:
        cid, sp = LINK[cid]
    if r['subclass'] == 'driveway':
        sp = 10
    fwd = bwd = True
    for a in r['access_restrictions'] or []:
        w = a['when'] or {}
        modes = set(w.get('mode') or [])
        if a['access_type'] != 'denied' or a['between'] or w.get('using') or w.get('vehicle') or w.get('during'):
            continue
        if modes and not (modes & MOTOR):
            continue
        h = w.get('heading')
        if h == 'backward': bwd = False
        elif h == 'forward': fwd = False
        else: fwd = bwd = False
    if not fwd and not bwd:
        if r['class'] == 'service':
            fwd = bwd = True; sp = 8
        else:
            skipped['access'] += 1; continue
    ms = 0
    for s in r['speed_limits'] or []:
        m = s.get('max_speed')
        if m and m.get('value') and not s.get('when'):
            b = s.get('between')
            if not b or b[1] - b[0] > 0.5:
                v = m['value'] * (1.609 if m.get('unit') == 'mph' else 1)
                if 5 <= v <= 140: ms = round(v)
    nm = (r['names'] or {}).get('primary') or ''
    if nm not in names:
        names[nm] = len(nlist); nlist.append(nm)
    ni = names[nm]
    g = list(wkb.loads(r['geometry']).coords)  # (lon, lat)
    cons = sorted(r['connectors'] or [], key=lambda c: c['at'])
    # split vertex index for every connector (nearest vertex, scanning forward)
    cuts, j = [], 0
    for c in cons:
        if c['connector_id'] not in con: continue
        p = con[c['connector_id']]
        best, bi = 1e18, j
        for k in range(j, len(g)):
            d = (g[k][0] - p[0]) ** 2 + (g[k][1] - p[1]) ** 2
            if d < best: best, bi = d, k
            if d == 0: break
        cuts.append((bi, c['connector_id'])); j = bi
    if len(cuts) < 2:
        skipped['noconn'] += 1; continue
    for (i0, c0), (i1, c1) in zip(cuts, cuts[1:]):
        if i1 <= i0 or c0 == c1: continue
        seg = g[i0:i1 + 1]
        L = sum(hav((seg[k][1], seg[k][0]), (seg[k + 1][1], seg[k + 1][0])) for k in range(len(seg) - 1))
        if L < 0.3: continue
        u, v = node(c0), node(c1)
        fl = (1 if fwd else 0) | (2 if bwd else 0)
        edges.append((u, v, L, cid, sp, ms, fl, ni, [(p[1], p[0]) for p in seg[1:-1]]))
print('skipped', dict(skipped))

# largest connected component
par = list(range(len(ncoord)))
def find(x):
    while par[x] != x:
        par[x] = par[par[x]]; x = par[x]
    return x
for e in edges:
    a, b = find(e[0]), find(e[1])
    if a != b: par[a] = b
cnt = defaultdict(int)
for i in range(len(ncoord)): cnt[find(i)] += 1
big = max(cnt, key=cnt.get)
remap, nodes = {}, []
for i, c in enumerate(ncoord):
    if find(i) == big:
        remap[i] = len(nodes); nodes.append(c)
edges = [(remap[e[0]], remap[e[1]]) + e[2:] for e in edges if e[0] in remap]
print('nodes', len(nodes), 'edges', len(edges), 'names', len(nlist), 'oneway', sum(1 for e in edges if e[6] != 3), 'maxspeed', sum(1 for e in edges if e[5]))

geo, gOff, gCnt = [], [], []
for e in edges:
    gOff.append(len(geo)); gCnt.append(len(e[8])); geo.extend(e[8])
A = lambda t, xs: array.array(t, xs).tobytes()
b = bytearray(b'MRG1') + struct.pack('<III', len(nodes), len(edges), len(geo))
b += A('i', [v for la, lo in nodes for v in (round(la * 1e6), round(lo * 1e6))])
b += A('I', [e[0] for e in edges]) + A('I', [e[1] for e in edges]) + A('f', [e[2] for e in edges]) + A('I', gOff) + A('I', [e[7] for e in edges]) + A('H', [min(c, 65535) for c in gCnt])
b += bytes(e[3] for e in edges) + bytes(e[4] for e in edges) + bytes(min(e[5], 255) for e in edges) + bytes(e[6] for e in edges)
while len(b) % 4: b += b'\0'
b += A('i', [v for la, lo in geo for v in (round(la * 1e6), round(lo * 1e6))])
with gzip.open(OUT + '/graph.bin.gz', 'wb', 9) as f: f.write(bytes(b))
json.dump(nlist, open(OUT + '/names.json', 'w'), ensure_ascii=False, separators=(',', ':'))
print('raw', len(b))
