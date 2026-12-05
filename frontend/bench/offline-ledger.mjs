// Synthetic Node/SQLite microbenchmark; no SQLCipher, device or network claims.
// Baseline: git show 32c3733:frontend/js/utils/offline-ledger.js > /tmp/ledger-baseline.mjs
// LEDGER_MODULE=/tmp/ledger-baseline.mjs node frontend/bench/offline-ledger.mjs
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
const module = process.env.LEDGER_MODULE || new URL('../js/utils/offline-ledger.js', import.meta.url).pathname;
const { createOfflineLedger } = await import(pathToFileURL(module));
const originalTimeout = global.setTimeout;
const originalClear = global.clearTimeout;
let scheduled = new Map();
let timer = 0;
global.setTimeout = (callback) => { scheduled.set(++timer, callback); return timer; };
global.clearTimeout = (id) => scheduled.delete(id);
const tick = async () => { const [id, callback] = scheduled.entries().next().value; scheduled.delete(id); await callback(); };
const results = [];
try {
  for (const count of [1000, 10000, 50000]) {
    scheduled.clear();
    const db = new DatabaseSync(':memory:');
    global.window = { Capacitor: { Plugins: { VaravuLedger: {
      open: async () => {},
      query: async ({ statement, values=[] }) => ({ values: db.prepare(statement).all(...values) }),
      write: async ({ statements }) => {
        db.exec('BEGIN');
        try { for (const { statement, values=[] } of statements) db.prepare(statement).run(...values); db.exec('COMMIT'); }
        catch (e) { db.exec('ROLLBACK'); throw e; }
      },
    } } } };
    const entries = Array.from({ length: count }, (_, i) => ({
      id: i+1, userId:'benchmark', name:`Synthetic ${i}`, amount:'10.25', currency:'INR',
      type:'EXPENSE', category:'OTHERS', createdAt:new Date(Date.UTC(2020,0,1)+i*60000).toISOString(),
      updatedAt:'2026-12-04T12:00:00Z', description:'Synthetic fixture',
    }));
    let requests = 0, bytes = 0;
    const transport = async (_owner, _method, path, { params }) => {
      requests++;
      let result;
      if (path === '/upsert/ledger/snapshot') {
        result = params.probe ? { outboxProtocol:1,snapshot:'stable' }
          : { outboxProtocol:1,snapshot:'stable',content:entries.slice(params.after,params.after+200),next:params.after+200<count?params.after+200:null };
      } else result = { content:entries.slice(params.page*params.size,(params.page+1)*params.size),totalElements:count };
      bytes += Buffer.byteLength(JSON.stringify(result));
      return result;
    };
    const ledger = createOfflineLedger({ transport,currentOwner:()=> 'benchmark',onChange:()=>{} });
    const start = performance.now(); ledger.kick(); await tick();
    const initialMs = performance.now()-start;
    const initialRequests=requests,initialBytes=bytes;
    requests=0;bytes=0;
    for (let i=0;i<5;i++) await tick();
    const times=[];
    for (let i=0;i<12;i++) {
      const at=performance.now();
      await ledger.read('benchmark','/upsert/entries',{page:i,size:20,q:'synthetic'});
      times.push(performance.now()-at);
    }
    times.sort((a,b)=>a-b);
    results.push({rows:count,initialRequests,initialBytes,initialMs:+initialMs.toFixed(1),
      idleRequestsPerMinute:requests/5,idleBytesPerMinute:bytes/5,
      readMedianMs:+times[6].toFixed(1),readP95Ms:+times[11].toFixed(1)});
    db.close();
  }
} finally { global.setTimeout=originalTimeout; global.clearTimeout=originalClear; }
console.log(JSON.stringify({module,results},null,2));
