/* Offline support: app files network-first, map tiles cache-first (only tiles you have already seen are kept). */
const APP='marshrut-app-v40',TILES='marshrut-tiles-v1',DATA='marshrut-data-v1',MAXT=6000,TILE_AGE=21*864e5;
const SHELL=['./','index.html','manifest.webmanifest','icon-192.png','lib/leaflet.js','lib/leaflet.css','lib/jszip.min.js','lib/router.js'];
/* offline map / road data: versioned file names, kept across app updates, fetched once */
const DATAF=['data/graph-v1.bin.gz','data/names-v1.json','data/map-v1.bin'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(APP).then(c=>c.addAll(SHELL)).then(()=>caches.open(DATA)).then(c=>Promise.all(DATAF.map(u=>c.match(u).then(h=>h||c.add(u)).catch(()=>{})))).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==APP&&k!==TILES&&k!==DATA).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
let puts=0;
async function trim(){const c=await caches.open(TILES);const ks=await c.keys();if(ks.length>MAXT)for(const k of ks.slice(0,ks.length-MAXT))await c.delete(k)}
async function tile(req){const c=await caches.open(TILES);const hit=await c.match(req);
 if(hit){const d=Date.parse(hit.headers.get('date')||'');if(!d||Date.now()-d<TILE_AGE)return hit}
 try{const r=await fetch(req);if(r.ok){await c.put(req,r.clone());if(++puts%100===0)trim()}return r}catch(e){if(hit)return hit;throw e}}
async function data(req){const c=await caches.open(DATA);const hit=await c.match(req);if(hit)return hit;const r=await fetch(req);if(r.ok)c.put(req,r.clone());return r}
async function app(req){const c=await caches.open(APP);
 try{const r=await fetch(req);if(r.ok)c.put(req,r.clone());return r}
 catch(e){const hit=await c.match(req,{ignoreSearch:true})||(req.mode==='navigate'?await c.match('index.html'):null);if(hit)return hit;throw e}}
self.addEventListener('fetch',e=>{const r=e.request;if(r.method!=='GET')return;const u=new URL(r.url);
 if(u.hostname==='tile.openstreetmap.org'){e.respondWith(tile(r));return}
 if(u.origin===self.location.origin){e.respondWith(/\/data\//.test(u.pathname)?data(r):app(r))}});
