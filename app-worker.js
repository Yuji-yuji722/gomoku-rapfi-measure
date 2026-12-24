// Rapfi WASM worker for play and analysis. GPL-3.0-or-later.
importScripts('rapfi-single-simd128.js');
let mod=null, lines=[], curId=null, ttReady=false, queued=[];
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
function loadTT(bytes){
  let ok=false;
  if(bytes&&(bytes.length||bytes.byteLength)){
    try{ let idx=0; const buf=new Uint8Array(bytes);
      try{mod.FS_unlink('/dev/ttload');}catch(e){}
      mod.FS_createDevice('/dev','ttload',()=>idx<buf.length?buf[idx++]:null,()=>{});
      lines=[]; mod.sendCommand('YXHASHLOAD /dev/ttload');
      ok=lines.some(l=>l.includes('loaded successfully'));
    }catch(e){}
  }
  ttReady=true;
  postMessage({type:'ttLoaded',ok});
  const q=queued; queued=[]; q.forEach(runSearch);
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
  postMessage({type:'result',id:d.id,wallMs:Math.round(performance.now()-t0),move,evalLine,lines});
}
onmessage=ev=>{
  const d=ev.data; if(!mod) return;
  if(d.type==='loadTT'){ loadTT(d.bytes); return; }
  if(d.type==='dumpTT'){ if(ttReady) dumpTT(); return; }
  if(d.type!=='search'&&d.type!=='analyze') return;
  if(!ttReady){ queued.push(d); return; }
  runSearch(d);
};
