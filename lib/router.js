/* Marshrut offline car router (runs in a Web Worker).
   Graph: lib/graph.bin.gz built from OpenStreetMap (see tools/build_graph.py).
   Messages in:  {id, op:'route'|'table'|'snap'|'dist', ...}
   Messages out: {id, ok, res|err}                                   */
'use strict';
let G = null, NAMES = [], loadErr = null;
const R = 6371000, rad = x => x * Math.PI / 180, deg = x => x * 180 / Math.PI;
function hav(la1, lo1, la2, lo2) { const a = Math.sin(rad(la2 - la1) / 2) ** 2 + Math.cos(rad(la1)) * Math.cos(rad(la2)) * Math.sin(rad(lo2 - lo1) / 2) ** 2; return 2 * R * Math.asin(Math.min(1, Math.sqrt(a))) }
function brg(la1, lo1, la2, lo2) { const y = Math.sin(rad(lo2 - lo1)) * Math.cos(rad(la2)), x = Math.cos(rad(la1)) * Math.sin(rad(la2)) - Math.sin(rad(la1)) * Math.cos(rad(la2)) * Math.cos(rad(lo2 - lo1)); return (deg(Math.atan2(y, x)) + 360) % 360 }
const adiff = (a, b) => ((b - a + 540) % 360) - 180;

async function load(f) {
  const r = await fetch(f.graph);
  if (!r.ok) throw new Error('graph ' + r.status);
  let buf;
  if (r.headers.get('content-encoding')) buf = await r.arrayBuffer();
  else {
    const raw = await r.arrayBuffer(), u = new Uint8Array(raw);
    buf = (u[0] === 0x1f && u[1] === 0x8b) ? await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer() : raw;
  }
  NAMES = await (await fetch(f.names)).json();
  const h = new Uint32Array(buf, 0, 4);
  if (h[0] !== 0x3147524d) throw new Error('magic');
  const nN = h[1], nE = h[2], nG = h[3];
  let o = 16; const take = (T, n) => { const a = new T(buf, o, n); o += n * T.BYTES_PER_ELEMENT; return a };
  const nc = take(Int32Array, nN * 2), eu = take(Uint32Array, nE), ev = take(Uint32Array, nE), el = take(Float32Array, nE),
    go = take(Uint32Array, nE), en = take(Uint32Array, nE), gc = take(Uint16Array, nE), ecl = take(Uint8Array, nE), esp = take(Uint8Array, nE),
    emx = take(Uint8Array, nE), efl = take(Uint8Array, nE);
  o = (o + 3) & ~3; const gg = take(Int32Array, nG * 2);
  const lat = new Float64Array(nN), lon = new Float64Array(nN);
  for (let i = 0; i < nN; i++) { lat[i] = nc[2 * i] / 1e6; lon[i] = nc[2 * i + 1] / 1e6 }
  // edge travel time (s)
  const et = new Float32Array(nE);
  for (let e = 0; e < nE; e++) { let s = esp[e]; if (emx[e] && emx[e] < s) s = emx[e]; et[e] = el[e] / (Math.max(5, s) / 3.6) }
  // CSR adjacency of directed arcs: arc = e*2 + dir (0: u->v, 1: v->u)
  const deg_ = new Uint32Array(nN + 1);
  for (let e = 0; e < nE; e++) { if (efl[e] & 1) deg_[eu[e]]++; if (efl[e] & 2) deg_[ev[e]]++ }
  const off = new Uint32Array(nN + 1); for (let i = 0; i < nN; i++) off[i + 1] = off[i] + deg_[i];
  const arcs = new Uint32Array(off[nN]), fill = off.slice(0, nN);
  for (let e = 0; e < nE; e++) { if (efl[e] & 1) arcs[fill[eu[e]]++] = e * 2; if (efl[e] & 2) arcs[fill[ev[e]]++] = e * 2 + 1 }
  // undirected degree (for intersection detection)
  const ud = new Uint16Array(nN); for (let e = 0; e < nE; e++) { ud[eu[e]]++; ud[ev[e]]++ }
  G = { nN, nE, lat, lon, eu, ev, el, go, gc, en, ecl, esp, emx, efl, gg, et, off, arcs, ud };
  buildGrid();
}

/* ---------- spatial grid over edge segments ---------- */
const CELL = 0.0025;
let grid = null, gS, gW, gR, gC;
function epts(e, rev) { // polyline of edge e as flat [lat,lon,...]
  const { eu, ev, go, gc, gg, lat, lon } = G, n = gc[e], out = new Float64Array((n + 2) * 2);
  out[0] = lat[eu[e]]; out[1] = lon[eu[e]];
  for (let i = 0; i < n; i++) { out[2 + 2 * i] = gg[2 * (go[e] + i)] / 1e6; out[3 + 2 * i] = gg[2 * (go[e] + i) + 1] / 1e6 }
  out[2 * n + 2] = lat[ev[e]]; out[2 * n + 3] = lon[ev[e]];
  if (rev) { const r = new Float64Array(out.length); for (let i = 0, k = out.length / 2; i < k; i++) { r[2 * i] = out[2 * (k - 1 - i)]; r[2 * i + 1] = out[2 * (k - 1 - i) + 1] } return r }
  return out;
}
function buildGrid() {
  let S = 90, N = -90, W = 180, E = -180;
  for (let i = 0; i < G.nN; i++) { if (G.lat[i] < S) S = G.lat[i]; if (G.lat[i] > N) N = G.lat[i]; if (G.lon[i] < W) W = G.lon[i]; if (G.lon[i] > E) E = G.lon[i] }
  gS = S; gW = W; gR = Math.ceil((N - S) / CELL) + 1; gC = Math.ceil((E - W) / CELL) + 1;
  G.box = [S, W, N, E];
  const cells = new Map();
  for (let e = 0; e < G.nE; e++) {
    const p = epts(e);
    for (let i = 0; i + 3 < p.length; i += 2) {
      const r0 = Math.floor((Math.min(p[i], p[i + 2]) - gS) / CELL), r1 = Math.floor((Math.max(p[i], p[i + 2]) - gS) / CELL),
        c0 = Math.floor((Math.min(p[i + 1], p[i + 3]) - gW) / CELL), c1 = Math.floor((Math.max(p[i + 1], p[i + 3]) - gW) / CELL);
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) { const k = r * gC + c; let a = cells.get(k); if (!a) cells.set(k, a = []); if (a[a.length - 1] !== e) a.push(e) }
    }
  }
  grid = cells;
}
function segProj(la, lo, a0, o0, a1, o1) {
  const k = Math.cos(rad(la)) * 111320, m = 110540, ax = (o0 - lo) * k, ay = (a0 - la) * m, bx = (o1 - lo) * k, by = (a1 - la) * m, dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  let t = L2 ? -(ax * dx + ay * dy) / L2 : 0; t = Math.max(0, Math.min(1, t));
  return [Math.hypot(ax + t * dx, ay + t * dy), t];
}
/* nearest edge to a point; head (deg) prefers edges running along the driving direction */
function snap(la, lo, head, maxD = 400) {
  if (!grid) return null;
  const r = Math.floor((la - gS) / CELL), c = Math.floor((lo - gW) / CELL);
  let best = null;
  for (let ring = 0; ring <= 3; ring++) {
    for (let dr = -ring; dr <= ring; dr++) for (let dc = -ring; dc <= ring; dc++) {
      if (Math.max(Math.abs(dr), Math.abs(dc)) !== ring) continue;
      const a = grid.get((r + dr) * gC + (c + dc)); if (!a) continue;
      for (const e of a) {
        const p = epts(e); let along = 0;
        for (let i = 0; i + 3 < p.length; i += 2) {
          const sl = hav(p[i], p[i + 1], p[i + 2], p[i + 3]);
          const [d, t] = segProj(la, lo, p[i], p[i + 1], p[i + 2], p[i + 3]);
          let score = d;
          if (head != null && G.ecl[e] !== 14) { const b = brg(p[i], p[i + 1], p[i + 2], p[i + 3]); const df = Math.abs(adiff(head, b)); const dd = Math.min(df, 180 - df); score += dd > 45 ? 25 : 0 }
          else if (G.ecl[e] === 14) score += 6; // prefer real streets over service roads
          if (!best || score < best.score) best = { e, d, score, pos: along + t * sl, seg: i / 2, t, b: brg(p[i], p[i + 1], p[i + 2], p[i + 3]) };
          along += sl;
        }
      }
    }
    if (best && best.d < ring * CELL * 111000 * 0.7) break;
  }
  if (!best || best.d > maxD) return null;
  const e = best.e, p = epts(e); let L = 0; for (let i = 0; i + 3 < p.length; i += 2) L += hav(p[i], p[i + 1], p[i + 2], p[i + 3]);
  best.len = L; best.f = L ? best.pos / L : 0;
  const pi = best.seg * 2; best.lat = p[pi] + (p[pi + 2] - p[pi]) * best.t; best.lon = p[pi + 1] + (p[pi + 3] - p[pi + 1]) * best.t;
  return best;
}

/* ---------- binary heap ---------- */
class Heap {
  constructor(n) { this.k = new Float64Array(n); this.v = new Int32Array(n); this.n = 0 }
  push(key, val) {
    if (this.n >= this.k.length) { const k = new Float64Array(this.k.length * 2), v = new Int32Array(this.k.length * 2); k.set(this.k); v.set(this.v); this.k = k; this.v = v }
    let i = this.n++; const K = this.k, V = this.v;
    while (i > 0) { const p = (i - 1) >> 1; if (K[p] <= key) break; K[i] = K[p]; V[i] = V[p]; i = p }
    K[i] = key; V[i] = val;
  }
  pop() {
    const K = this.k, V = this.v, top = V[0]; this.topK = K[0]; const n = --this.n; if (n === 0) return top;
    const key = K[n], val = V[n]; let i = 0;
    for (;;) { let c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && K[c + 1] < K[c]) c++; if (K[c] >= key) break; K[i] = K[c]; V[i] = V[c]; i = c }
    K[i] = key; V[i] = val; return top;
  }
}
let distA = null, prevA = null, seen = null, stamp = 0, extraA = null;
function work() { if (!distA || distA.length !== G.nN) { distA = new Float64Array(G.nN); prevA = new Int32Array(G.nN); seen = new Uint32Array(G.nN); extraA = new Float64Array(G.nN) } stamp++; if (stamp > 4e9) { seen.fill(0); stamp = 1 } }

let badSet = new Set(), badKey = '';
function setBad(list) {
  const key = (list || []).map(b => b.lat.toFixed(5) + ',' + b.lon.toFixed(5)).join(';'); if (key === badKey) return; badKey = key; badSet = new Set();
  for (const b of list || []) {
    const r = Math.floor((b.lat - gS) / CELL), c = Math.floor((b.lon - gW) / CELL);
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      const a = grid.get((r + dr) * gC + (c + dc)); if (!a) continue;
      for (const e of a) { const p = epts(e); for (let i = 0; i + 3 < p.length; i += 2) if (segProj(b.lat, b.lon, p[i], p[i + 1], p[i + 2], p[i + 3])[0] < 25) { badSet.add(e); break } }
    }
  }
}
const arcCost = e => G.et[e] + (badSet.has(e) ? 900 : 0);
const speedOf = e => Math.max(5, (G.emx[e] && G.emx[e] < G.esp[e]) ? G.emx[e] : G.esp[e]) / 3.6;

/* sources/targets on a snapped edge: [{node, cost, dist}] */
function seeds(s, head, asTarget) {
  const e = s.e, fl = G.efl[e], v = speedOf(e), out = [], pen = badSet.has(e) ? 900 : 0;
  // leaving the snap point towards v (u->v) or towards u (v->u)
  const fw = asTarget ? 1 : 1, bw = 2;
  if (!asTarget) {
    if (fl & fw) { let c = (s.len - s.pos) / v + pen; if (head != null && Math.abs(adiff(head, s.b)) > 110) c += 40; out.push({ node: G.ev[e], cost: c, dist: s.len - s.pos }) }
    if (fl & bw) { let c = s.pos / v + pen; if (head != null && Math.abs(adiff(head, (s.b + 180) % 360)) > 110) c += 40; out.push({ node: G.eu[e], cost: c, dist: s.pos }) }
  } else {
    // arriving at the snap point from u (moving u->v) or from v (moving v->u)
    if (fl & 1) out.push({ node: G.eu[e], cost: s.pos / v + pen, dist: s.pos });
    if (fl & 2) out.push({ node: G.ev[e], cost: (s.len - s.pos) / v + pen, dist: s.len - s.pos });
  }
  return out;
}

function astar(src, dst, head) {
  work(); const H = new Heap(1024), D = distA, P = prevA, S = seen, X = extraA, st = stamp, { lat, lon, off, arcs, eu, ev, el } = G;
  const VMAX = 22;
  const tl = dst.lat, to = dst.lon;
  for (const s of seeds(src, head, false)) { if (S[s.node] !== st || s.cost < D[s.node]) { S[s.node] = st; D[s.node] = s.cost; P[s.node] = -1; X[s.node] = s.dist; H.push(s.cost + hav(lat[s.node], lon[s.node], tl, to) / VMAX, s.node) } }
  const tg = new Map(); for (const t of seeds(dst, null, true)) { const o = tg.get(t.node); if (!o || t.cost < o.cost) tg.set(t.node, t) }
  let best = Infinity, bestN = -1, done = new Uint8Array(0);
  // direct: both on the same edge going the right way
  let direct = null;
  if (src.e === dst.e) {
    const e = src.e, v = speedOf(e);
    if (dst.pos >= src.pos && (G.efl[e] & 1)) direct = { cost: (dst.pos - src.pos) / v, dist: dst.pos - src.pos, fwd: true };
    else if (dst.pos < src.pos && (G.efl[e] & 2)) direct = { cost: (src.pos - dst.pos) / v, dist: src.pos - dst.pos, fwd: false };
    if (direct && head != null && Math.abs(adiff(head, direct.fwd ? src.b : (src.b + 180) % 360)) > 110) direct.cost += 40;
    if (direct) best = direct.cost;
  }
  let pops = 0;
  while (H.n) {
    const k = H.k[0]; if (k >= best) break;
    const u = H.pop(); pops++;
    const du = D[u];
    if (H.topK > du + hav(lat[u], lon[u], tl, to) / VMAX + 1e-6) continue; // stale
    const t = tg.get(u); if (t && du + t.cost < best) { best = du + t.cost; bestN = u }
    for (let i = off[u], n = off[u + 1]; i < n; i++) {
      const a = arcs[i], e = a >> 1, w = a & 1 ? eu[e] : ev[e], nd = du + arcCost(e);
      if (S[w] !== st || nd < D[w]) { S[w] = st; D[w] = nd; P[w] = a; X[w] = X[u] + el[e]; H.push(nd + hav(lat[w], lon[w], tl, to) / VMAX, w) }
    }
  }
  if (bestN < 0) { if (direct) return { direct, src, dst }; return null }
  const path = []; let x = bestN; while (P[x] >= 0) { path.push(P[x]); const e = P[x] >> 1; x = P[x] & 1 ? ev[e] : eu[e] } path.reverse();
  return { start: x, end: bestN, arcs: path, cost: best, src, dst, dist: X[bestN] + tg.get(bestN).dist };
}

/* geometry + OSRM-like steps */
function build(res) {
  const { src, dst } = res, coords = [], push = (la, lo) => { const n = coords.length; if (n && Math.abs(coords[n - 1][0] - lo) < 1e-7 && Math.abs(coords[n - 1][1] - la) < 1e-7) return; coords.push([lo, la]) };
  const partial = (e, rev, from, to) => { // polyline of edge e between distances from..to (measured in travel direction)
    const p = epts(e, rev); let acc = 0; const out = [];
    for (let i = 0; i + 3 < p.length; i += 2) {
      const sl = hav(p[i], p[i + 1], p[i + 2], p[i + 3]), a = acc, b = acc + sl; acc = b;
      if (b < from || a > to) continue;
      const t0 = sl ? Math.max(0, (from - a) / sl) : 0, t1 = sl ? Math.min(1, (to - a) / sl) : 1;
      out.push([p[i] + (p[i + 2] - p[i]) * t0, p[i + 1] + (p[i + 3] - p[i + 1]) * t0]);
      out.push([p[i] + (p[i + 2] - p[i]) * t1, p[i + 1] + (p[i + 3] - p[i + 1]) * t1]);
    }
    return out;
  };
  push(src.lat, src.lon);
  if (res.direct) {
    const d = res.direct, rev = !d.fwd, L = src.len;
    for (const q of partial(src.e, rev, rev ? L - src.pos : src.pos, rev ? L - dst.pos : dst.pos)) push(q[0], q[1]);
    push(dst.lat, dst.lon);
    return { coords, steps: [step('depart', null, coords[0], NAMES[G.en[src.e]] || ''), step('arrive', null, coords[coords.length - 1], '')], distance: d.dist, duration: d.cost };
  }
  // first partial edge
  const e0 = src.e, startAtV = res.start === G.ev[e0];
  const firstRev = !startAtV; // moving v->u means reversed polyline
  for (const q of partial(e0, firstRev, firstRev ? src.len - src.pos : src.pos, src.len)) push(q[0], q[1]);
  const legs = []; // {e, rev, startIdx}
  for (const a of res.arcs) { const e = a >> 1, rev = !!(a & 1); legs.push({ e, rev, i: coords.length - 1 }); const p = epts(e, rev); for (let i = 0; i < p.length; i += 2) push(p[i], p[i + 1]) }
  const eN = dst.e, endFromU = res.end === G.eu[eN];
  const lastRev = !endFromU;
  for (const q of partial(eN, lastRev, 0, lastRev ? dst.len - dst.pos : dst.pos)) push(q[0], q[1]);
  push(dst.lat, dst.lon);
  // steps
  const nameOf = e => NAMES[G.en[e]] || '';
  const seq = [{ e: e0, rev: firstRev }, ...legs, { e: eN, rev: lastRev }];
  const steps = [step('depart', null, coords[0], nameOf(e0))];
  const inB = l => { const p = epts(l.e, l.rev), n = p.length; return brg(p[n - 4], p[n - 3], p[n - 2], p[n - 1]) };
  const outB = l => { const p = epts(l.e, l.rev); return brg(p[0], p[1], p[2], p[3]) };
  const nodeAt = l => l.rev ? G.eu[l.e] : G.ev[l.e];
  for (let i = 0; i < seq.length - 1; i++) {
    const a = seq[i], b = seq[i + 1]; if (a.e === b.e && a.rev === b.rev && i === 0) continue;
    const n = nodeAt(a), ang = adiff(inB(a), outB(b)), na = nameOf(a.e), nb = nameOf(b.e);
    const rbA = G.efl[a.e] & 4, rbB = G.efl[b.e] & 4;
    const loc = [G.lon[n], G.lat[n]];
    if (!rbA && rbB) { // entering a roundabout: count exits until we leave
      let exits = 0, j = i + 1;
      for (; j < seq.length - 1; j++) { const m = nodeAt(seq[j]); if (!(G.efl[seq[j + 1].e] & 4)) { exits++; break } if (hasExit(m, seq[j].e)) exits++ }
      const s = step('roundabout', mod(ang), loc, nameOf(seq[Math.min(j + 1, seq.length - 1)].e)); s.maneuver.exit = Math.max(1, exits); steps.push(s); continue;
    }
    if (rbA && rbB) continue;
    if (rbA && !rbB) { continue }
    const inter = G.ud[n] > 2, aa = Math.abs(ang);
    if (aa >= 28 && (inter || aa >= 60)) steps.push(step('turn', mod(ang), loc, nb));
    else if (inter && na !== nb && nb && aa >= 12) steps.push(step('continue', mod(ang), loc, nb));
  }
  steps.push(step('arrive', null, coords[coords.length - 1], ''));
  return { coords, steps, distance: res.dist, duration: res.cost };
}
function hasExit(n, eIn) { for (let i = G.off[n]; i < G.off[n + 1]; i++) { const e = G.arcs[i] >> 1; if (e !== eIn && !(G.efl[e] & 4)) return true } return false }
function mod(a) { const x = Math.abs(a), s = a > 0 ? 'right' : 'left'; if (x < 20) return 'straight'; if (x < 55) return 'slight ' + s; if (x < 135) return s; if (x < 170) return 'sharp ' + s; return 'uturn' }
function step(type, modifier, loc, name) { const m = { type, location: loc }; if (modifier) m.modifier = modifier; return { maneuver: m, name } }

function route(a, b, head) {
  const s = snap(a.lat, a.lon, head, 600), t = snap(b.lat, b.lon, null, 600);
  if (!s || !t) return null;
  const r = astar(s, t, head); if (!r) return null;
  const g = build(r);
  return { code: 'Ok', routes: [{ distance: g.distance + s.d + t.d, duration: g.duration, geometry: { coordinates: g.coords }, legs: [{ steps: g.steps }] }] };
}

/* many-to-many durations/distances (OSRM table format) */
function table(pts) {
  const n = pts.length, sn = pts.map(p => snap(p.lat, p.lon, null, 800));
  const dur = [], dis = [];
  const tg = new Map(); // node -> [{i,cost,dist}]
  sn.forEach((s, i) => { if (!s) return; for (const t of seeds(s, null, true)) { let a = tg.get(t.node); if (!a) tg.set(t.node, a = []); a.push({ i, cost: t.cost, dist: t.dist }) } });
  for (let i = 0; i < n; i++) {
    const rowD = new Array(n).fill(null), rowS = new Array(n).fill(null); dur.push(rowD); dis.push(rowS);
    const s = sn[i]; if (!s) continue;
    work(); const H = new Heap(4096), D = distA, S = seen, X = extraA, st = stamp, { off, arcs, eu, ev, el } = G;
    for (const q of seeds(s, null, false)) if (S[q.node] !== st || q.cost < D[q.node]) { S[q.node] = st; D[q.node] = q.cost; X[q.node] = q.dist; H.push(q.cost, q.node) }
    let left = sn.filter(Boolean).length, got = new Uint8Array(n), maxNeed = Infinity;
    while (H.n) {
      const k = H.k[0]; const u = H.pop(); if (k > D[u] + 1e-9) continue; if (k > maxNeed) break;
      const ts = tg.get(u);
      if (ts) for (const t of ts) { const c = D[u] + t.cost; if (rowD[t.i] == null || c < rowD[t.i]) { rowD[t.i] = c; rowS[t.i] = X[u] + t.dist + sn[t.i].d + s.d } if (!got[t.i]) { got[t.i] = 1; left--; if (!left) maxNeed = k + 600 } }
      for (let j = off[u], m = off[u + 1]; j < m; j++) { const a = arcs[j], e = a >> 1, w = a & 1 ? eu[e] : ev[e], nd = D[u] + arcCost(e); if (S[w] !== st || nd < D[w]) { S[w] = st; D[w] = nd; X[w] = X[u] + el[e]; H.push(nd, w) } }
    }
    // same edge shortcuts
    sn.forEach((t, j) => { if (!t || j === i || t.e !== s.e) return; const v = speedOf(s.e); let c = null; if (t.pos >= s.pos && (G.efl[s.e] & 1)) c = (t.pos - s.pos) / v; else if (t.pos < s.pos && (G.efl[s.e] & 2)) c = (s.pos - t.pos) / v; if (c != null && (rowD[j] == null || c < rowD[j])) { rowD[j] = c; rowS[j] = Math.abs(t.pos - s.pos) } });
    rowD[i] = 0; rowS[i] = 0;
  }
  return { code: 'Ok', durations: dur, distances: dis };
}

/* total road distance along a list of points */
function chain(pts) { let m = 0; for (let i = 0; i + 1 < pts.length; i++) { const r = route(pts[i], pts[i + 1], null); if (!r) return null; m += r.routes[0].distance } return m }

let ready = null;
self.onmessage = async ev => {
  const q = ev.data;
  if (q.op === 'init') { ready = load(q.files).then(() => self.postMessage({ id: q.id, ok: true, res: { box: G.box, nodes: G.nN, edges: G.nE } }), e => { loadErr = e; self.postMessage({ id: q.id, ok: false, err: String(e && e.message || e) }) }); return }
  try {
    await ready; if (!G) throw new Error('no graph');
    if (q.bad) setBad(q.bad);
    let res;
    if (q.op === 'route') res = route(q.a, q.b, q.head);
    else if (q.op === 'table') res = table(q.pts);
    else if (q.op === 'chain') res = chain(q.pts);
    else if (q.op === 'snap') { const s = snap(q.lat, q.lon, q.head, 40); res = s ? { d: s.d, mx: G.emx[s.e], name: NAMES[G.en[s.e]] || '', cls: G.ecl[s.e], b: s.b } : null }
    self.postMessage({ id: q.id, ok: true, res });
  } catch (e) { self.postMessage({ id: q.id, ok: false, err: String(e && e.message || e) }) }
};
