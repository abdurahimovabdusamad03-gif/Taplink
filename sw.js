/* Offline support: app files network-first, map tiles cache-first (only tiles you have already seen are kept). */
const APP='marshrut-app-v22',TILES='marshrut-tiles-v1',MAXT=6000,TILE_AGE=21*864e5;
const SHELL=['./','index.html','manifest.webmanifest','icon-192.png','lib/leaflet.js','lib/leaflet.css','lib/jszip.min.js'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(APP).then(c=>c.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==APP&&k!==TILES).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
let puts=0;
async function trim(){const c=await caches.open(TILES);const ks=await c.keys();if(ks.length>MAXT)for(const k of ks.slice(0,ks.length-MAXT))await c.delete(k)}
async function tile(req){const c=await caches.open(TILES);const hit=await c.match(req);
 if(hit){const d=Date.parse(hit.headers.get('date')||'');if(!d||Date.now()-d<TILE_AGE)return hit}
 try{const r=await fetch(req);if(r.ok){await c.put(req,r.clone());if(++puts%100===0)trim()}return r}catch(e){if(hit)return hit;throw e}}
async function app(req){const c=await caches.open(APP);
 try{const r=await fetch(req);if(r.ok)c.put(req,r.clone());return r}
 catch(e){const hit=await c.match(req,{ignoreSearch:true})||(req.mode==='navigate'?await c.match('index.html'):null);if(hit)return hit;throw e}}
self.addEventListener('fetch',e=>{const r=e.request;if(r.method!=='GET')return;const u=new URL(r.url);
 if(u.hostname==='tile.openstreetmap.org'){e.respondWith(tile(r));return}
 if(u.origin===self.location.origin){e.respondWith(app(r))}});
