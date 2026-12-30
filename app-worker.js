// Rapfi WASM worker for play and analysis. GPL-3.0-or-later.
importScripts('rapfi-single-simd128.js');
let mod=null, lines=[], curId=null, ttReady=false, queued=[], dbEnabled=false;
let lastProgressAt=0, pendingProgress={}, curPvIdx=-1;
// TT dump/load via FS_createDevice char device (FS.readFile not
// exported by the glue; verified in Node: 500k search dump 2.2MB,
// load restores). Searches queue until load decision arrives.
async function init(){
  const t0=performance.now();
  mod=await Rapfi({noExitRuntime:true, locateFile:p=>p,
    onReceiveStdout:s=>{lines.push(s);
      // Battery (measured 2026-12-21): the engine emits ~800 INFO
      // lines/s; posting each one woke the main thread ~800x/s.
      // Progress display updates at most every 100ms anyway, so
      // post at that rate, keeping the latest line of each kind.
      // Only the best-line block (PV 0) is forwarded. Candidate
      // blocks (PV 1+) carry their own EVAL/BESTLINE: forwarding
      // them under throttling dropped the "INFO PV 1" header while
      // a later "INFO EVAL -M8" from that candidate was posted, so
      // the app adopted a worse candidate's mate bound as the
      // position's bound (photo position 2026-12-24: true bound
      // -M24 via j7, candidates j4/j9 -M8; display stuck at -M8
      // and reconstruction within 8 plies could never succeed).
      const pvHead=/^INFO PV (\d+)$/.exec(s);
      if(pvHead) curPvIdx=+pvHead[1];
      else if(s==='INFO PV DONE') curPvIdx=-1;
      else if(curPvIdx===0&&
          /^INFO (BESTLINE|DEPTH|EVAL|TOTALNODES) /.test(s)){
        const now=performance.now();
        if(now-lastProgressAt>=100){ lastProgressAt=now; pendingProgress={};
          postMessage({type:'progress',id:curId,line:s}); }
        else pendingProgress[s.split(' ')[1]]=s;
      }},
    onReceiveStderr:s=>postMessage({type:'stderr',line:s}),
    print:()=>{}, printErr:s=>postMessage({type:'stderr',line:s})});
  postMessage({type:'ready',initMs:Math.round(performance.now()-t0)});
}
init().catch(e=>postMessage({type:'error',message:String(e&&e.message||e)}));
// 3.9: past-computation database. One file holds the bundled opening
// records plus everything this browser has searched since (play at any
// budget, opening, analysis, realtime, hint, pondering, editor): the
// engine writes records during every search and queries them in the
// first 6 plies, skipping already-computed parts to read deeper.
// The set budget still counts newly searched nodes only. A missing or
// broken file never stops play: the search simply runs without records.
const DB_CAP_BYTES=16*1024*1024;
function pruneDB(buf){
  if(buf.length<=DB_CAP_BYTES) return buf;
  // Raw YixinDB: u32 count, then (u16 keyLen, key, u16 recLen, rec).
  // rec[0]=label, i16 at rec+3 = depth<<2|bound. Over the cap, keep
  // determined labels and deeper records first (same rule that made
  // the bundled file), raising the depth bar until it fits.
  try{
    const dv=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);
    const n=dv.getUint32(0,true); let off=4; const recs=[];
    for(let i=0;i<n;i++){ const klen=dv.getUint16(off,true); off+=2;
      const key=buf.subarray(off,off+klen); off+=klen;
      const rlen=dv.getUint16(off,true); off+=2;
      const rec=buf.subarray(off,off+rlen); off+=rlen;
      recs.push([key,rec]); }
    if(off!==buf.length) return null;
    for(const minDepth of [15,18,21,24,27,30]){
      const keep=recs.filter(([k,r])=>r.length>=5&&
        ('wld'.includes(String.fromCharCode(r[0]))||
         (new DataView(r.buffer,r.byteOffset,r.byteLength).getInt16(3,true)>>2)>=minDepth));
      let size=4; for(const [k,r] of keep) size+=4+k.length+r.length;
      if(size>DB_CAP_BYTES&&minDepth<30) continue;
      const out=new Uint8Array(size); const odv=new DataView(out.buffer);
      odv.setUint32(0,keep.length,true); let o=4;
      for(const [k,r] of keep){ odv.setUint16(o,k.length,true); o+=2;
        out.set(k,o); o+=k.length; odv.setUint16(o,r.length,true); o+=2;
        out.set(r,o); o+=r.length; }
      return out;
    }
  }catch(e){}
  return null;
}
function validDB(buf){
  // A garbage file made the engine spend 174s "loading" 0 records
  // (measured 2026-12-30), so never hand it an unchecked file.
  if(!buf||buf.length<8) return false;
  if(buf[0]===0x04&&buf[1]===0x22&&buf[2]===0x4d&&buf[3]===0x18)
    return true; // LZ4 frame (the bundled file)
  try{ // raw format: walk the records, must end exactly at EOF
    const dv=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);
    const n=dv.getUint32(0,true);
    if(!n||n>4000000) return false;
    let off=4;
    for(let i=0;i<n;i++){ const klen=dv.getUint16(off,true); off+=2+klen;
      const rlen=dv.getUint16(off,true); off+=2+rlen;
      if(off>buf.length) return false; }
    return off===buf.length;
  }catch(e){ return false; }
}
async function setupDB(userBytes){
  dbEnabled=false;
  let bytes=userBytes&&(userBytes.length||userBytes.byteLength)?
    new Uint8Array(userBytes):null;
  if(bytes&&!validDB(bytes)) bytes=null; // broken saved file: reseed
  let source=bytes?'saved':'bundled';
  if(!bytes){
    try{ const r=await fetch('rapfi-records.db?v=1');
      if(r.ok) bytes=new Uint8Array(await r.arrayBuffer());
    }catch(e){}
  }
  if(!bytes||!validDB(bytes)){ postMessage({type:'dbLoaded',ok:false}); return; }
  try{
    try{mod.FS_unlink('/rapfi.db');}catch(e){}
    mod.FS_createDataFile('/','rapfi.db',bytes,true,true);
    lines=[]; mod.sendCommand('START 15');
    mod.sendCommand('INFO usedatabase 1');
    mod.sendCommand('INFO database_readonly 0');
    const m=/Loaded Yixin database \((\d+) records\)/.exec(lines.join('\n'));
    dbEnabled=!!m&&+m[1]>0;
    postMessage({type:'dbLoaded',ok:dbEnabled,source,
      records:m?+m[1]:0,bytes:bytes.length});
    if(!dbEnabled){ // broken file: drop it, play on without records
      try{mod.sendCommand('INFO usedatabase 0');}catch(e){}
      try{mod.FS_unlink('/rapfi.db');}catch(e){}
    }
  }catch(e){ postMessage({type:'dbLoaded',ok:false}); }
}
function dumpDB(){
  if(!dbEnabled){ postMessage({type:'dbDump',bytes:null}); return; }
  try{
    lines=[]; mod.sendCommand('YXSAVEDATABASE');
    let buf=mod.FS.readFile('/rapfi.db');
    buf=pruneDB(buf);
    if(!buf){ postMessage({type:'dbDump',bytes:null}); return; }
    const out=buf.slice();
    postMessage({type:'dbDump',bytes:out.buffer},[out.buffer]);
  }catch(e){ postMessage({type:'dbDump',bytes:null}); }
}
async function resetDB(){
  try{mod.sendCommand('INFO usedatabase 0');}catch(e){}
  try{mod.FS_unlink('/rapfi.db');}catch(e){}
  await setupDB(null); // back to the bundled records only
}
function loadTT(bytes,dbBytes){
  let ok=false;
  if(bytes&&(bytes.length||bytes.byteLength)){
    try{ let idx=0; const buf=new Uint8Array(bytes);
      try{mod.FS_unlink('/dev/ttload');}catch(e){}
      mod.FS_createDevice('/dev','ttload',()=>idx<buf.length?buf[idx++]:null,()=>{});
      lines=[]; mod.sendCommand('YXHASHLOAD /dev/ttload');
      ok=lines.some(l=>l.includes('loaded successfully'));
    }catch(e){}
  }
  setupDB(dbBytes).then(()=>{
    ttReady=true;
    postMessage({type:'ttLoaded',ok});
    const q=queued; queued=[]; q.forEach(runSearch);
  });
}
function dumpTT(){
  try{ const captured=[];
    try{mod.FS_unlink('/dev/ttdump');}catch(e){}
    mod.FS_createDevice('/dev','ttdump',()=>null,c=>{captured.push(c&255);});
    lines=[]; mod.sendCommand('YXHASHDUMP /dev/ttdump');
    const buf=new Uint8Array(captured);
    postMessage({type:'ttDump',bytes:buf.buffer},[buf.buffer]);
  }catch(e){ postMessage({type:'ttDump',bytes:null}); }
}
function runSearch(d){
  lines=[]; curId=d.id; curPvIdx=-1; pendingProgress={}; lastProgressAt=0;
  const send=c=>mod.sendCommand(c);
  send('START 15'); send('INFO rule '+d.rule); send('INFO thread_num 1');
  send('INFO show_detail 2'); send('INFO max_node '+d.nodes);
  // Reset depth limits every search (options persist in the engine);
  // mate refinement raises start_depth so each chunk searches deeper
  // instead of re-proving the same mate from scratch (TT is kept).
  send('INFO max_depth '+(d.maxDepth||99));
  send('INFO start_depth '+(d.startDepth||1));
  const boardCmd=d.type==='analyze'?'YXBOARD':'BOARD';
  const board=[boardCmd].concat(d.own.map(p=>p[0]+','+p[1]+',1'))
    .concat(d.opp.map(p=>p[0]+','+p[1]+',2')).concat(['DONE']).join('\n');
  const t0=performance.now(); send(board);
  if(d.type==='analyze') send('YXNBEST 5');
  for(const k in pendingProgress)
    postMessage({type:'progress',id:d.id,line:pendingProgress[k]});
  pendingProgress={};
  const move=lines.filter(l=>/^\d+,\d+$/.test(l)).pop()||'';
  const evalLine=lines.filter(l=>l.startsWith('INFO EVAL')).pop()||'';
  let dbHits=0,dbCuts=0;
  if(dbEnabled){ const keep=lines; lines=[]; send('YXDBSTATS');
    const m=/DBSTATS hits=(\d+) cuts=(\d+)/.exec(lines.join('\n'));
    if(m){ dbHits=+m[1]; dbCuts=+m[2]; } lines=keep; }
  postMessage({type:'result',id:d.id,wallMs:Math.round(performance.now()-t0),move,evalLine,lines,dbHits,dbCuts});
}
onmessage=ev=>{
  const d=ev.data; if(!mod) return;
  if(d.type==='loadTT'){ loadTT(d.bytes,d.dbBytes); return; }
  if(d.type==='dumpTT'){ if(ttReady){ dumpTT(); dumpDB(); } return; }
  if(d.type==='resetDB'){ if(ttReady) resetDB(); return; }
  if(d.type!=='search'&&d.type!=='analyze') return;
  if(!ttReady){ queued.push(d); return; }
  runSearch(d);
};
