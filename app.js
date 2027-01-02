// Play UI. GPL-3.0-or-later.
'use strict';
const $=id=>document.getElementById(id);
// swap2 opening placement/choice uses openingBudget() (same purpose
// as taraguchi opening decisions; no separate hidden fixed budget).
// 4/9: play budget freely changeable anytime (incl. mid-game), default 2M,
// persisted; a change during AI thinking applies from the next AI move.
function playBudget(){
  const v=Math.floor(+($('playBudget')&&$('playBudget').value));
  return (isFinite(v)&&v>=1000)?v:2000000;
}
// 7.3: taraguchi opening budget, freely changeable, default 2M, persisted
function openingBudget(){
  const v=Math.floor(+($('openingBudget')&&$('openingBudget').value));
  return (isFinite(v)&&v>=1000)?v:2000000;
}
// 4: computer vs computer — black/white budgets separately changeable
// anytime (incl. mid-game), default 2M each, persisted; a change during
// thinking applies from that colour's next move.
function colorBudget(color){
  const el=$(color===Rules.BLACK?'blackBudget':'whiteBudget');
  const v=Math.floor(+(el&&el.value));
  return (isFinite(v)&&v>=1000)?v:2000000;
}
// Auto-play control for aivai. Starts paused on reload/import (never an
// infinite loop after reload); new game/rematch starts it.
let aivaiAuto=false, aivaiStep=false;
function isAIActor(actor){
  if(!actor||!state) return false;
  if(state.mode==='aivai') return aivaiAuto||aivaiStep;
  return state.mode==='ai'&&actor==='B';
}
let aiTaraMove=null; // placement chosen during AI decision search (avoid re-search)
let state=null, worker=null, workerReady=false, searchSeq=0, pending=null, lastBest=null, thinkTimer=null, thinkStart=0;
let statusMsg='';
let thinkInfo=null, lastSearch=null; // {depth,eval,nodes,pv} / last AI search summary
// 3.8: saved nodes are NOT reinvested beyond the set budget
// (user decision 2026-12-27: the set node count is the upper
// bound; a record that saves searching simply plays sooner).

// ---- Computation reuse: persistent TT + position records ----
// IndexedDB holds (1) Rapfi's whole transposition-table dump and
// (2) every position record. Both survive reload, new games, mode
// switches and worker restarts (interrupt/watchdog reload the TT
// from memory/IDB). Dump is throttled: ~1.3s/2.2MB after 500k
// nodes (measured), so at most once per 20s of searching, plus on
// page hide. Limits: TT is 32MB finite, old entries are replaced;
// a dump reflects the last completed dump, not the final instant.
let ttBytes=null, ttRestored=false, lastTTDump=0, ttDumpTimer=null;
// 3.9/3.10: accumulated past-computation records (bundled opening
// records, the aggregated chunks merged in once per published
// version, plus every search this browser has run). Stored as one
// file in IndexedDB next to the TT dump, with the merged chunk
// version beside it so a version is never merged twice, plus a side
// record (dbMeta: merged version/mode, the accumulation's epochs,
// and the merged chunks' engine/weights provenance and epochs; see
// db-version-design.md) so records from another generation are
// merged as determined labels only, or converted, by the worker.
// The worker seeds the file from the bundled records on first use.
// Size is managed by
// the depth bar in app-worker.js, not a hard cap: only past a 128MB
// soft limit are shallow records pruned (bar 15 -> 18 -> ...,
// determined labels stay). See the note by renderDbNote below.
let dbBytes=null, dbInfo=null, dbVersion=null, dbMeta=null;
function sendLoadTT(){
  if(ttLoadSent) return; ttLoadSent=true;
  try{ worker.postMessage({type:'loadTT',bytes:ttBytes,dbBytes,dbVersion,dbMeta}); }catch(e){}
}
let ttDirty=false; // searches since last TT dump; no dump when unchanged
// Battery (2026-12-21 measured): a hidden tab kept realtime search
// running at full rate (28 slices/12s, ~9,300 progress messages).
// Nothing may start new engine work while the page is hidden; the
// running slice (time-bounded) finishes, then the worker idles.
// Work resumes on return. Search budgets/strength are unchanged.
function pageHidden(){ return typeof document!=='undefined'&&!!document.hidden; }
let reuseLoaded=false, ttLoadSent=false;
let idb=null;
function idbOpen(){ return new Promise(res=>{
  if(typeof indexedDB==='undefined') return res(null);
  try{ const r=indexedDB.open('gomoku-reuse',1);
    r.onupgradeneeded=()=>r.result.createObjectStore('kv');
    r.onsuccess=()=>res(r.result); r.onerror=()=>res(null);
  }catch(e){ res(null); } }); }
function idbPut(k,v){ if(!idb) return;
  try{ idb.transaction('kv','readwrite').objectStore('kv').put(v,k); }catch(e){} }
function idbDelete(k){ if(!idb) return;
  try{ idb.transaction('kv','readwrite').objectStore('kv').delete(k); }catch(e){} }
function idbGet(k){ return new Promise(res=>{ if(!idb) return res(null);
  try{ const r=idb.transaction('kv').objectStore('kv').get(k);
    r.onsuccess=()=>res(r.result||null); r.onerror=()=>res(null);
  }catch(e){ res(null); } }); }
async function loadReuseStore(){
  idb=await idbOpen();
  if(!idb){ reuseLoaded=true;
    if(worker&&workerReady) sendLoadTT();
    return; }
  const tt=await idbGet('tt'); if(tt) ttBytes=tt;
  const db=await idbGet('db'); if(db) dbBytes=db;
  const dbv=await idbGet('dbVersion'); if(dbv!=null) dbVersion=dbv;
  const dbm=await idbGet('dbMeta');
  if(dbm&&typeof dbm==='object') dbMeta=dbm;
  const recs=await idbGet('posCache');
  // Version 1 (bare array) may contain mate bounds leaked from
  // candidate progress lines (2026-12-24 photo position: -M8
  // stored for a -M24 position), so it is discarded. Version 2
  // keys are move sequences in actual orientation; version 3 keys
  // are symmetry-canonical (3.8). V2 records are migrated, not
  // dropped: parse the move list, canonicalise, map the search.
  if(recs&&recs.v===3&&Array.isArray(recs.entries))
    for(const [k,v] of recs.entries) Reuse.mergeRecord(posCache,k,v);
  else if(recs&&recs.v===2&&Array.isArray(recs.entries))
    for(const [k,v] of recs.entries){
      const bar=k.indexOf('|'); if(bar<0) continue;
      const rule=k.slice(0,bar);
      const moves=k.slice(bar+1)?k.slice(bar+1).split(';').map(p=>{
        const [x,y]=p.split(',').map(Number); return {x,y}; }):[];
      if(moves.some(m=>!isFinite(m.x)||!isFinite(m.y))) continue;
      const c=Reuse.canonical(rule,moves);
      Reuse.mergeRecord(posCache,c.key,Object.assign({},v,
        {search:Reuse.toCanonical(v.search,c.transform)}));
    }
  mergeBundledRecords();
  Reuse.prune(posCache,POS_CACHE_LIMIT,POS_CACHE_TARGET);
  reuseLoaded=true;
  if(worker&&workerReady) sendLoadTT();
}
function scheduleTTDump(){
  if(!ttDirty) return; // unchanged TT: dumping again is pure waste
  // A dump blocks the worker for ~1.3s (measured); a search posted
  // behind it waits that long. Dump at most once a minute, only
  // while nothing is searching, so it never sits in front of the
  // next position's first result. Page-hide still dumps at once.
  if(Date.now()-lastTTDump<60000||ttDumpTimer) return;
  ttDumpTimer=setTimeout(()=>{ ttDumpTimer=null;
    if(pending){ ttDumpTimer=setTimeout(()=>{ttDumpTimer=null;
      scheduleTTDump();},5000); return; }
    lastTTDump=Date.now(); ttDirty=false;
    try{ worker.postMessage({type:'dumpTT'}); }catch(e){}
    persistPosCache();
  },1500);
}
let posPersistTimer=null, posCacheDirty=false;
function persistPosCache(now){
  posCacheDirty=true;
  if(now){ if(posPersistTimer){clearTimeout(posPersistTimer);posPersistTimer=null;}
    posCacheDirty=false;
    idbPut('posCache',{v:3,entries:[...posCache.entries()]});
    return; }
  if(posPersistTimer) return;
  // Measured: during search this wrote the whole record set to
  // IndexedDB about once a second. Records are also kept in memory;
  // persisting at most every 15s (and on hide) loses nothing in use.
  posPersistTimer=setTimeout(()=>{ posPersistTimer=null;
    if(posCacheDirty) persistPosCache(true); },15000);
}
if(typeof addEventListener!=='undefined'){
  addEventListener('pagehide',()=>{ lastTTDump=0; scheduleTTDump(); persistPosCache(true); flushAnaCache(); });
  if(typeof document!=='undefined'&&document.addEventListener)
    document.addEventListener('visibilitychange',()=>{
      if(pageHidden()){
        // Stop starting new work; drop the realtime slice chain.
        if(pending&&pending.kind==='realtime') cancelRealtimeSearch();
        if(typeof cancelPonder==='function') cancelPonder();
        persistPosCache(true); flushAnaCache();
        lastTTDump=0; scheduleTTDump();
      } else {
        if(typeof maybeRealtime==='function') maybeRealtime();
        if(typeof maybeAI==='function') maybeAI();
        render();
      }
    });
}
function startWorker(){
  workerReady=false; ttLoadSent=false; worker=new Worker('app-worker.js?v=11');
  worker.onmessage=ev=>{ const d=ev.data;
    if(d.type==='ready'){ workerReady=true;
      // Restore all past computation (TT dump) before any search;
      // worker queues searches until this arrives.
      if(reuseLoaded) sendLoadTT();
      render(); maybeAI(); maybeRealtime(); }
    else if(d.type==='ttDump'&&d.bytes){ ttBytes=d.bytes; idbPut('tt',d.bytes); }
    else if(d.type==='dbDump'&&d.bytes){ dbBytes=d.bytes; idbPut('db',d.bytes); }
    else if(d.type==='dbLoaded'){ dbInfo=d;
      // A merge (or epoch conversion) just finished: persist the
      // file, its version and the side record together, so this
      // version is not merged again in full.
      if(d.saveBytes){ dbBytes=d.saveBytes; idbPut('db',d.saveBytes); }
      if(d.meta){ dbMeta=d.meta; idbPut('dbMeta',d.meta);
        dbVersion=d.meta.merged_version;
        idbPut('dbVersion',d.meta.merged_version); }
      else if(d.version!=null){ dbVersion=d.version; idbPut('dbVersion',d.version); }
      renderDbNote(); }
    else if(d.type==='ttLoaded'){ ttRestored=!!d.ok; }
    else if(d.type==='progress'&&pending&&d.id===pending.id&&pending.kind==='realtime'){
      onRealtimeProgress(d.line);
    }
    else if(d.type==='progress'&&pending&&d.id===pending.id&&pending.kind==='play'){
      thinkInfo=thinkInfo||{};
      let m=/INFO BESTLINE\s+(.+)$/.exec(d.line);
      if(m){ const pv=m[1].trim().split(/\s+/).map(s=>{const q=/(\d+),(\d+)/.exec(s);return q?{x:+q[1],y:+q[2]}:null;}).filter(Boolean);
        if(pv.length){ lastBest=pv[0]; thinkInfo.pv=pv; } }
      m=/INFO DEPTH (\d+)/.exec(d.line); if(m) thinkInfo.depth=+m[1];
      m=/INFO EVAL (\S+)/.exec(d.line); if(m) thinkInfo.eval=m[1];
      m=/INFO TOTALNODES (\d+)/.exec(d.line); if(m) thinkInfo.nodes=+m[1];
    }
    else if(d.type==='result'&&pending&&d.id===pending.id){ const p=pending; pending=null; stopThinkUI(); ttDirty=true; p.resolve(d); scheduleTTDump(); }
    else if(d.type==='error'){ statusMsg='エンジンエラー: '+d.message; render(); }
  };
  worker.onerror=e=>{ statusMsg='Workerエラー: '+e.message; render(); };
}
function engineSearch(nodes){
  return new Promise(resolve=>{
    const color=Game.turnColor(state);
    const own=[],opp=[];
    state.moves.forEach((m,i)=>{ ((i%2===0?Rules.BLACK:Rules.WHITE)===color?own:opp).push([m.x,m.y]); });
    lastBest=null; thinkInfo=null; pending={id:++searchSeq,resolve,kind:'play',budget:nodes,color};
    startThinkUI();
    worker.postMessage({type:'search',id:pending.id,rule:state.rule==='renju'?4:0,nodes,own,opp});
  });
}
function startThinkUI(){ thinkStart=Date.now(); $('interrupt').style.visibility='visible';
  clearInterval(thinkTimer); thinkTimer=setInterval(renderStatus,500); renderStatus(); }
function stopThinkUI(){ $('interrupt').style.visibility='hidden'; clearInterval(thinkTimer); }
$('interrupt').onclick=()=>{
  if(!pending||pending.kind==='realtime') return;
  const p=pending; pending=null; stopThinkUI();
  worker.terminate(); startWorker(); // reload engine (cached) for next search
  const mv=lastBest||firstLegal();
  p.resolve({move:mv?mv.x+','+mv.y:'',evalLine:'',interrupted:true,wallMs:Date.now()-thinkStart,nodes:thinkInfo?thinkInfo.nodes:null});
};
function firstLegal(){ const b=Rules.boardFromMoves(state.moves);
  for(let r=0;r<8;r++)for(let y=7-r;y<=7+r;y++)for(let x=7-r;x<=7+r;x++)
    if(x>=0&&x<15&&y>=0&&y<15&&Rules.evaluateMove(b,x,y,Game.turnColor(state),state.rule).legal) return {x,y};
  return null; }
function parseEval(line){ const m=/INFO EVAL\s+([+-]?M?\d+)/.exec(line||''); if(!m) return 0;
  if(m[1].includes('M')) return m[1].startsWith('-')?-100000:100000; return parseInt(m[1],10); }

// ---- 7.3 Taraguchi-10 AI ----
// Balance-oriented heuristics on Rapfi evals (documented, not yet calibrated
// by measurement): swap when the colour to move is clearly worse even with
// the best move; place the candidate whose eval is closest to even (a move
// that is too strong invites a swap); declare the 10-option when black is
// already clearly better before black 5. Move 6 is played strongest.
const TARA_SWAP_EVAL=-150, TARA_TEN_EVAL=250;
async function openingSearch(moves,budget,label){
  startThinkUI();
  const r=await engineAnalyzeMoves(moves,budget,'play');
  stopThinkUI();
  if(r.interrupted){ statusMsg='AIは開局の考えを中断した'; return null; }
  const search=Analysis.parseSearch(r.lines||[]);
  cacheSearchResult(moves,search,budget);
  lastSearch={move:label,budget,nodes:search.totalNodes,wallMs:r.wallMs,
    eval:Analysis.score(search.bestEval),provisional:false,dbCuts:r.dbCuts||0};
  return search;
}
function taraLegal(x,y){
  const n=state.moves.length+1;
  if(Math.max(Math.abs(x-7),Math.abs(y-7))>Game.taraRadius(n)) return false;
  const b=Rules.boardFromMoves(state.moves);
  return Rules.evaluateMove(b,x,y,Game.turnColor(state),state.rule).legal;
}
function firstLegalInRange(){
  for(let r=0;r<8;r++)for(let y=7-r;y<=7+r;y++)for(let x=7-r;x<=7+r;x++)
    if(x>=0&&x<15&&y>=0&&y<15&&taraLegal(x,y)) return {x,y};
  return firstLegal();
}
function balanceMove(search){
  const cands=(search.candidates||[]).filter(c=>taraLegal(c.move.x,c.move.y));
  if(cands.length)
    return cands.slice().sort((a,b)=>
      Math.abs(Analysis.score(a.eval)??0)-Math.abs(Analysis.score(b.eval)??0))[0].move;
  if(search.bestMove&&taraLegal(search.bestMove.x,search.bestMove.y)) return search.bestMove;
  return firstLegalInRange();
}
async function aiTaraguchi(){
  const n=state.moves.length+1;
  // aivai: budget of the colour concerned (candidates=black, choose=white,
  // otherwise the colour of the next stone); ai mode: opening budget.
  const budget=state.mode==='aivai'?
    colorBudget(state.phase==='taraCandidates'?Rules.BLACK:
      state.phase==='taraChoose'?Rules.WHITE:Game.turnColor(state)):
    openingBudget();
  if(state.phase==='taraDecide'){
    const search=await openingSearch(state.moves,budget,'開局の判断');
    const ev=search?Analysis.score(search.bestEval):null;
    let choice='place';
    if(ev!=null&&n===5&&ev>=TARA_TEN_EVAL) choice='ten';
    else if(ev!=null&&ev<=TARA_SWAP_EVAL) choice='swap';
    if(choice==='place'&&search) aiTaraMove={at:state.moves.length,move:balanceMove(search)};
    statusMsg=actorName(state.tara.decider)+'の判断：'+(choice==='ten'?'10題オプションを宣言した':
      choice==='swap'?'スワップした':'自分で置く');
    Game.applyChoice(state,choice);
  } else if(state.phase==='taraCandidates'){
    statusMsg=actorName(state.tara.declarer)+'が黒5の候補10か所を示している';
    const pool=[];
    const board=Rules.boardFromMoves(state.moves);
    for(let y=0;y<15;y++)for(let x=0;x<15;x++){
      if(board[y][x]!==0) continue;
      if(Math.max(Math.abs(x-7),Math.abs(y-7))>4) continue;
      if(!Rules.evaluateMove(board,x,y,Rules.BLACK,state.rule).legal) continue;
      let near=0;
      for(const m of state.moves)
        if(Math.max(Math.abs(x-m.x),Math.abs(y-m.y))<=2) near++;
      pool.push({x,y,near,d:Math.max(Math.abs(x-7),Math.abs(y-7))});
    }
    pool.sort((a,b)=>b.near-a.near||a.d-b.d);
    const targets=pool.slice(0,24);
    const per=Math.max(5000,Math.floor(budget/Math.max(1,targets.length)));
    const scored=[];
    for(let k=0;k<targets.length;k++){
      $('anaProgress').textContent='AIが候補を調べている：'+(k+1)+'／'+targets.length;
      const search=await openingSearch(state.moves.concat([targets[k]]),per,'候補の評価');
      scored.push({move:targets[k],
        score:search?-(Analysis.score(search.bestEval)??0):-99999});
    }
    $('anaProgress').textContent='';
    scored.sort((a,b)=>b.score-a.score);
    for(const s of scored){
      if(state.tara.candidates.length>=10) break;
      Game.applyCandidate(state,s.move.x,s.move.y); // symmetry/forbidden rejected inside
    }
    // fill from wider pool if symmetry left fewer than 10
    for(const p of pool){
      if(state.tara.candidates.length>=10) break;
      Game.applyCandidate(state,p.x,p.y);
    }
    statusMsg=actorName(state.tara.declarer)+'が黒5の候補10か所を示した';
  } else if(state.phase==='taraChoose'){
    const per=Math.max(5000,Math.floor(budget/10));
    let best=null,bestScore=-Infinity;
    for(let k=0;k<state.tara.candidates.length;k++){
      const c=state.tara.candidates[k];
      $('anaProgress').textContent='AIが候補を選んでいる：'+(k+1)+'／'+state.tara.candidates.length;
      const search=await openingSearch(state.moves.concat([c]),per,'候補の選択');
      const sc=search?(Analysis.score(search.bestEval)??0):0; // white to move
      if(sc>bestScore){ bestScore=sc; best=c; }
    }
    $('anaProgress').textContent='';
    if(best){ Game.applyMove(state,best.x,best.y);
      statusMsg=actorName(state.whitePlayer)+'は候補から'+Rules.coordName(best.x,best.y)+'を選んだ'; }
  } else if(state.phase==='taraPlace'){
    let mv=null;
    if(n===1) mv={x:7,y:7};
    else if(aiTaraMove&&aiTaraMove.at===state.moves.length) mv=aiTaraMove.move;
    else {
      const search=await openingSearch(state.moves,budget,'開局の着手');
      if(search) mv=(n===6&&search.bestMove&&taraLegal(search.bestMove.x,search.bestMove.y))?
        search.bestMove:balanceMove(search);
    }
    aiTaraMove=null;
    if(!mv||!taraLegal(mv.x,mv.y)) mv=firstLegalInRange();
    if(mv) Game.applyMove(state,mv.x,mv.y);
    if(state.phase==='play') statusMsg='開局が終わった。黒は'+actorName(state.blackPlayer)+'、白は'+actorName(state.whitePlayer);
  }
  save(); render(); maybeAI();
}

async function maybeAI(){
  if(state&&state.phase==='finished'&&(aivaiAuto||aivaiStep)){
    aivaiAuto=false; aivaiStep=false; render(); }
  if(pageHidden()) return;
  if(!state||state.mode==='hh'||!workerReady||pending||analyzing) return;
  if(state.mode==='aivai'&&!aivaiAuto&&!aivaiStep) return;
  if(state.mode==='aivai'&&aivaiStep&&!aivaiAuto) aivaiStep=false; // one action only
  if(state.opening==='taraguchi'&&state.phase.startsWith('tara')){
    const actor=Game.actorToPlace(state)||Game.actorToChoose(state);
    if(isAIActor(actor)||state.mode==='aivai'){ await aiTaraguchi(); return; }
    return;
  }
  const place=Game.actorToPlace(state), choose=Game.actorToChoose(state);
  if(isAIActor(place)||(state.mode==='aivai'&&place)){
    const budget=state.mode==='aivai'?colorBudget(Game.turnColor(state)):
      (state.phase==='play')?playBudget():openingBudget();
    const color=Game.turnColor(state);
    // 3.8 (direction corrected 2026-12-29): past computation is
    // history to skip, not a best move to copy. A proven mate
    // plays instantly; any other record means the full budget is
    // searched on top of the warm transposition table, so the
    // move is decided deeper than either computation alone.
    // Opening placements keep their balance-oriented search.
    let record=null, decision={action:'search',nodes:budget,
      history:false,recordBudget:0};
    if(state.phase==='play'){
      record=cachedSearchResult(state.moves,0);
      decision=Reuse.decide(record,budget);
      // A record move must still be legal here (forbidden point,
      // occupied): symmetry mapping is exact, but never trust a
      // stored move blindly.
      if(decision.action==='instant'){
        const bm=record.search.bestMove;
        const board=Rules.boardFromMoves(state.moves);
        if(!bm||!Rules.evaluateMove(board,bm.x,bm.y,color,state.rule).legal)
          decision={action:'search',nodes:budget,history:false,
            recordBudget:0};
      }
    }
    let r, nodes=decision.nodes;
    if(decision.action==='instant'){
      const bm=record.search.bestMove;
      r={move:bm.x+','+bm.y,lines:null,wallMs:0,nodes:0,
        evalLine:'INFO EVAL '+(record.search.bestEval.text||'')};
    } else {
      r=await engineSearch(nodes);
    }
    const m=/(\d+),(\d+)/.exec(r.move||'');
    const mv=m?{x:+m[1],y:+m[2]}:firstLegal();
    if(mv){ const idx=state.moves.length; const res=Game.applyMove(state,mv.x,mv.y);
      let placed=res.ok?mv:null;
      if(!res.ok){ const f=firstLegal(); if(f&&Game.applyMove(state,f.x,f.y).ok) placed=f; }
      if(placed){
        if(!r.interrupted&&r.lines) cacheSearchResult(state.moves.slice(0,idx),
          Analysis.parseSearch(r.lines),
          // Effective computation behind the record accumulates:
          // history nodes plus the nodes newly searched on top.
          decision.history?(decision.recordBudget+budget):budget);
        const msg=(r.lines||[]).filter(l=>l.startsWith('MESSAGE Speed')).pop()||'';
        const nm=/Node (\d+)K/.exec(msg);
        lastSearch={move:Rules.coordName(placed.x,placed.y),budget,
          color:idx%2===0?Rules.BLACK:Rules.WHITE,
          nodes:r.nodes!=null?r.nodes:(nm?+nm[1]*1000:null),wallMs:r.wallMs,
          eval:parseEval(r.evalLine),provisional:!!r.interrupted,dbCuts:r.dbCuts||0,
          reuse:decision.action==='instant'?
            {kind:'mate',recordBudget:record.budget||0,
             ponder:record.source==='ponder'}:
            decision.history?
            {kind:'history',recordBudget:decision.recordBudget,
             ponder:record.source==='ponder'}:null};
        if(r.interrupted){ state.provisional=(state.provisional||[]).concat([idx]);
          statusMsg=(state.mode==='aivai'?(lastSearch.color===Rules.BLACK?'黒':'白')+'のコンピュータ':'AI')+
            'は考えを中断し、暫定手 '+lastSearch.move+' を指した（探索完了前の手）'; }
        else if(state.phase==='play') statusMsg='';
      } }
    save(); render(); maybeAI();
  } else if(isAIActor(choose)||(state.mode==='aivai'&&choose)){
    // Evaluate position for side to move (white). Choose colour by eval; add2 if balanced (choice1).
    // aivai: chooser's provisional colour budget (A=black side, B=white side).
    const r=await engineSearch(state.mode==='aivai'?
      colorBudget(choose==='A'?Rules.BLACK:Rules.WHITE):openingBudget());
    const ev=parseEval(r.evalLine); // positive = white (side to move) is better
    let choice;
    if(state.phase==='swapChoice1'&&Math.abs(ev)<=150) choice='add2';
    else choice=ev>0?'white':'black';
    statusMsg=actorName(choose)+'の選択: '+(choice==='add2'?'2手追加する':choice==='white'?'白を取る':'黒を取る');
    Game.applyChoice(state,choice); save(); render(); maybeAI();
  }
}
function actorName(a){
  if(state.mode==='ai') return a==='A'?'あなた':'AI';
  if(state.mode==='aivai'){
    if(a===state.blackPlayer) return '黒のコンピュータ';
    if(a===state.whitePlayer) return '白のコンピュータ';
    return a===state.proposer?'3手置く側のコンピュータ':'選ぶ側のコンピュータ';
  }
  return a==='A'?'先手側':'後手側';
}
function statusText(){
  if(typeof quiz!=='undefined'&&quiz){
    const p=quiz.problems[quiz.idx];
    return '最善手を当てる練習 '+(quiz.idx+1)+'／'+quiz.problems.length+'問：'+
      (p.moves.length%2===0?'黒':'白')+'の手番。最善と思う場所を盤で選ぶ'+
      (quiz.answered?'（答え合わせ済み）':'');
  }
  if(!workerReady&&state.mode!=='hh') return 'エンジン読み込み中…（初回は約40MBの読み込みがある）';
  // Only play searches are "AI考え中". Realtime/analysis pending must not
  // show it: thinkStart is 0 in human-human mode, which printed epoch
  // seconds and the play budget during realtime analysis.
  if(pending&&pending.kind==='play'){ let s=(state.mode==='aivai'?
      ((pending.color===Rules.WHITE?'白':'黒')+'のコンピュータ考え中… '):'AI考え中… ')+
      Math.round((Date.now()-thinkStart)/1000)+'秒（予算'+(pending.budget||playBudget()).toLocaleString()+'局面）';
    if(thinkInfo){ const p=[];
      if(thinkInfo.depth!=null) p.push('深さ'+thinkInfo.depth);
      const thinkMate=Analysis.mateDisplayState(
        thinkInfo.eval!=null?Analysis.parseEvalToken(thinkInfo.eval):null,
        thinkInfo.pv||[],!!(thinkInfo.pv&&thinkInfo.pv.length&&
          pvEndsInWin(state.moves.length,thinkInfo.pv)));
      if(thinkInfo.eval!=null)
        p.push('評価'+(thinkMate.eval?Analysis.evalText(thinkMate.eval):thinkInfo.eval));
      if(thinkInfo.nodes!=null) p.push(thinkInfo.nodes.toLocaleString()+'局面');
      if(thinkMate.pv.length) p.push('読み筋 '+thinkMate.pv.slice(0,8).map(m=>Rules.coordName(m.x,m.y)).join(' '));
      if(thinkMate.state==='bound-shorter-than-line') p.push(thinkMate.note);
      if(p.length) s+='（'+p.join('、')+'）'; }
    return s; }
  if(state.phase==='finished')
    return '対局終了：'+(state.winner===0?'引き分け':(state.winner===Rules.BLACK?'黒':'白')+'の勝ち')+'（'+state.winReason+'）';
  if(state.phase==='swap3') return actorName(state.proposer)+'が開局の3手（黒・白・黒）を置いている（'+(state.moves.length+1)+'手目）';
  if(state.phase==='swapChoice1') return actorName(state.chooser)+'の選択：黒を取る／白を取る／2手追加する';
  if(state.phase==='swapAdd2') return actorName(state.chooser)+'が追加の2手（白・黒）を置いている';
  if(state.phase==='swapChoice2') return actorName(state.proposer)+'の選択：黒を取る／白を取る';
  if(state.phase==='taraPlace'){ const n=state.moves.length+1, r=Game.taraRadius(n);
    return '公式開局：'+actorName(state.tara.placer)+'が'+(n%2===1?'黒':'白')+n+'を置く番'+
      (n===1?'（天元）':r<99?'（置ける範囲は中央'+(2*r+1)+'×'+(2*r+1)+'）':'（どこでもよい）'); }
  if(state.phase==='taraDecide'){ const n=state.moves.length+1;
    return '公式開局：'+actorName(state.tara.decider)+'の判断。'+(n%2===1?'黒':'白')+n+
      'を自分で置く／スワップ（相手に置かせる）'+(n===5?'／10題オプションを宣言':''); }
  if(state.phase==='taraCandidates')
    return '公式開局：'+actorName(state.tara.declarer)+'が黒5の候補を示す番（'+
      state.tara.candidates.length+'／10か所。印をもう一度押すと取り消す）';
  if(state.phase==='taraChoose')
    return '公式開局：'+actorName(state.whitePlayer)+'が候補10か所から黒5を選ぶ番';
  const c=Game.turnColor(state);
  return (c===Rules.BLACK?'黒':'白')+'の手番（'+actorName(Game.actorToPlace(state))+'）';
}
function renderStatus(){ $('status').textContent=(statusMsg?statusMsg+'　':'')+statusText()+
  (state&&state.mode==='aivai'&&!aivaiAuto&&!pending&&state.phase!=='finished'?
    '（一時停止中。「開始」か「1手進める」で進む）':''); }
function draw(){
  const cv=$('board'), avail=(cv.parentElement?cv.parentElement.clientWidth-parseFloat(getComputedStyle(cv.parentElement).paddingLeft)-parseFloat(getComputedStyle(cv.parentElement).paddingRight)-12:560),
    size=Math.max(240,Math.min(window.innerWidth*0.96,560,avail,window.innerWidth<900?window.innerHeight*0.58:560)), dpr=window.devicePixelRatio||1;
  // Resizing a canvas reallocates its backing store; draw() runs up
  // to 10x/s during analysis progress, so only resize on change.
  if(cv._drawSize!==size||cv._drawDpr!==dpr){ cv._drawSize=size; cv._drawDpr=dpr;
    cv.style.width=size+'px'; cv.style.height=size+'px';
    cv.width=size*dpr; cv.height=size*dpr; }
  const ctx=cv.getContext('2d'); ctx.setTransform(dpr,0,0,dpr,0,0); // reset: scale() would accumulate on reused canvas
  const geo=BoardView.geometry(size), pad=geo.pad, step=geo.step;
  ctx.fillStyle='#dcb35c'; ctx.fillRect(0,0,size,size);
  ctx.strokeStyle='#333'; ctx.lineWidth=1;
  for(let i=0;i<15;i++){ ctx.beginPath();ctx.moveTo(pad+i*step,pad);ctx.lineTo(pad+i*step,pad+14*step);ctx.stroke();
    ctx.beginPath();ctx.moveTo(pad,pad+i*step);ctx.lineTo(pad+14*step,pad+i*step);ctx.stroke(); }
  ctx.fillStyle='#333'; ctx.font=geo.font+'px sans-serif'; ctx.textAlign='center';
  for(let i=0;i<15;i++){ ctx.fillText('abcdefghijklmno'[i],pad+i*step,geo.letterY);
    ctx.fillText(String(15-i),geo.numX,pad+i*step+step*0.15); }
  [3,7,11].forEach(x=>[3,7,11].forEach(y=>{ctx.beginPath();ctx.arc(pad+x*step,pad+y*step,step*0.09,0,7);ctx.fill();}));
  // 7.3: allowed range + 10-option candidate markers (latest view only)
  if(!quiz&&!replay&&viewUpTo==null&&state.opening==='taraguchi'&&state.tara){
    if(state.phase==='taraPlace'){
      const r=Game.taraRadius(state.moves.length+1);
      if(r<99){ ctx.strokeStyle='#06c'; ctx.lineWidth=2.5;
        ctx.strokeRect(pad+(7-r)*step-step*0.42,pad+(7-r)*step-step*0.42,
          (2*r)*step+step*0.84,(2*r)*step+step*0.84); }
    }
    if(state.phase==='taraCandidates'||state.phase==='taraChoose'){
      ctx.strokeStyle='#06c'; ctx.fillStyle='#06c'; ctx.lineWidth=2.5;
      ctx.font='bold '+(step*0.5)+'px sans-serif'; ctx.textAlign='center';
      state.tara.candidates.forEach((c,i)=>{
        const cx=pad+c.x*step, cy=pad+c.y*step;
        ctx.beginPath(); ctx.arc(cx,cy,step*0.42,0,7); ctx.stroke();
        ctx.fillText(String(i+1),cx,cy+step*0.18);
      });
    }
  }
  const drawMoves=(typeof editor!=='undefined'&&editor)?[]:(typeof quiz!=='undefined'&&quiz)?
    quiz.problems[quiz.idx].moves.concat(quiz.answered&&quiz.tap?[quiz.tap]:[]):
    BoardView.displayedMoves(state.moves,viewUpTo,replay);
  drawMoves.forEach((m,i)=>{
    const cx=pad+m.x*step, cy=pad+m.y*step, r=step*0.46;
    const g=ctx.createRadialGradient(cx-r*0.3,cy-r*0.3,r*0.1,cx,cy,r);
    if(i%2===0){ g.addColorStop(0,'#666'); g.addColorStop(1,'#000'); }
    else { g.addColorStop(0,'#fff'); g.addColorStop(1,'#bbb'); }
    ctx.fillStyle=g; ctx.beginPath(); ctx.arc(cx,cy,r,0,7); ctx.fill();
    ctx.strokeStyle='#333'; ctx.lineWidth=1; ctx.stroke();
    if(i===drawMoves.length-1){ ctx.strokeStyle=replay?'#06c':'#c00'; ctx.lineWidth=2;
      ctx.beginPath(); ctx.arc(cx,cy,r*0.45,0,7); ctx.stroke(); }
  });
  // 5.9: real-time analysis PV as translucent numbered stones. Canvas
  // drawing only, so taps pass through (incl. tapping a PV point).
  if(!(typeof editor!=='undefined'&&editor)&&typeof rt!=='undefined'&&rt&&rt.pv&&rt.pv.length&&
     typeof Realtime!=='undefined'&&realtimeVisible()){
    const stones=Realtime.overlayStones(Realtime.visiblePv(rtMateState().pv,rtDisplayMode()),state.moves,Infinity);
    ctx.textAlign='center';
    for(const s of stones){
      const cx=pad+s.x*step, cy=pad+s.y*step, r=step*0.46;
      ctx.globalAlpha=0.55;
      ctx.fillStyle=s.black?'#111':'#fff';
      ctx.beginPath(); ctx.arc(cx,cy,r,0,7); ctx.fill();
      ctx.globalAlpha=0.9;
      ctx.strokeStyle=s.black?'#000':'#666'; ctx.lineWidth=1.2; ctx.stroke();
      ctx.fillStyle=s.black?'#fff':'#111';
      ctx.font='bold '+(step*(s.number>=10?0.42:0.5))+'px sans-serif';
      ctx.fillText(String(s.number),cx,cy+step*0.18);
      ctx.globalAlpha=1;
    }
  }
  // 7.4/4.6: editor stones and hint/editor PV overlay
  if(typeof editor!=='undefined'&&editor){
    const drawStone=(m,black)=>{const cx=pad+m.x*step,cy=pad+m.y*step,r=step*0.46;
      const g=ctx.createRadialGradient(cx-r*0.3,cy-r*0.3,r*0.1,cx,cy,r);
      if(black){g.addColorStop(0,'#666');g.addColorStop(1,'#000');}
      else{g.addColorStop(0,'#fff');g.addColorStop(1,'#bbb');}
      ctx.fillStyle=g;ctx.beginPath();ctx.arc(cx,cy,r,0,7);ctx.fill();
      ctx.strokeStyle='#333';ctx.lineWidth=1;ctx.stroke();};
    // clear game stones area by repainting board background/grid is costly;
    // editor stones are drawn over, and entering editor clears via full redraw flag
    editor.blacks.forEach(m=>drawStone(m,true));
    editor.whites.forEach(m=>drawStone(m,false));
  }
  const overlayPv=(typeof editor!=='undefined'&&editor&&editor.pv)?editor.pv:
    (typeof hintPv!=='undefined'?hintPv:null);
  if(overlayPv&&overlayPv.length){
    const startBlack=(typeof editor!=='undefined'&&editor&&editor.pv)?editor.pvBlack:hintPvBlack;
    ctx.textAlign='center';
    overlayPv.forEach((m,i)=>{const cx=pad+m.x*step,cy=pad+m.y*step,r=step*0.46;
      const black=startBlack?(i%2===0):(i%2!==0);
      ctx.globalAlpha=0.55;ctx.fillStyle=black?'#111':'#fff';
      ctx.beginPath();ctx.arc(cx,cy,r,0,7);ctx.fill();ctx.globalAlpha=0.9;
      ctx.strokeStyle=black?'#000':'#666';ctx.stroke();
      ctx.fillStyle=black?'#fff':'#111';
      ctx.font='bold '+(step*(i+1>=10?0.42:0.5))+'px sans-serif';
      ctx.fillText(String(i+1),cx,cy+step*0.18);ctx.globalAlpha=1;});
  }
  // forbidden points (renju, black to move): drawn last so the marks stay
  // visible over the translucent PV stones
  if(!(typeof editor!=='undefined'&&editor)&&!quiz&&!replay&&viewUpTo==null&&state.rule==='renju'&&state.phase!=='finished'&&Game.turnColor(state)===Rules.BLACK){
    const board=Rules.boardFromMoves(state.moves);
    ctx.strokeStyle='#c00'; ctx.lineWidth=2;
    for(const p of Rules.forbiddenPoints(board)){
      const cx=pad+p.x*step, cy=pad+p.y*step, r=step*0.28;
      ctx.beginPath();ctx.moveTo(cx-r,cy-r);ctx.lineTo(cx+r,cy+r);ctx.moveTo(cx+r,cy-r);ctx.lineTo(cx-r,cy+r);ctx.stroke();
    }
  }
  if(typeof quiz!=='undefined'&&quiz&&quiz.answered&&quiz.problems[quiz.idx].bestMove){
    const bm=quiz.problems[quiz.idx].bestMove;
    ctx.strokeStyle='#06c'; ctx.lineWidth=3;
    ctx.beginPath(); ctx.arc(pad+bm.x*step,pad+bm.y*step,step*0.46,0,7); ctx.stroke();
  }
  cv._pad=pad; cv._step=step; cv._size=size;
}
function render(){
  if(!state) return;
  draw(); renderStatus();
  const budgetNote=state.mode==='aivai'?
    '黒の設定：'+colorBudget(Rules.BLACK).toLocaleString()+'局面、白の設定：'+
    colorBudget(Rules.WHITE).toLocaleString()+'局面（それぞれ次の手から）':
    '対局の探索局面数の設定：'+playBudget().toLocaleString()+'局面（次のAIの手から）';
  const ls=$('lastSearch'); if(ls) ls.textContent=lastSearch?
    '直近のAI探索：'+(state.mode==='aivai'&&lastSearch.color!=null?
      (lastSearch.color===Rules.BLACK?'黒':'白')+' ':'')+lastSearch.move+
    '、予算'+lastSearch.budget.toLocaleString()+'局面'+
    (lastSearch.nodes!=null?'、実探索'+lastSearch.nodes.toLocaleString()+'局面':'')+
    (lastSearch.wallMs!=null?'、'+(lastSearch.wallMs/1000).toFixed(1)+'秒':'')+
    (lastSearch.provisional?'、暫定手（中断）':
     lastSearch.reuse&&lastSearch.reuse.kind==='mate'?
       '、詰みの記録から即指し（探索なし）':
     lastSearch.reuse&&lastSearch.reuse.kind==='history'?
       '、過去の計算（'+(lastSearch.reuse.ponder?'先読み':'記録')+
       lastSearch.reuse.recordBudget.toLocaleString()+
       '局面）を使って深く読んだ':
     '、探索完了')+
    (lastSearch.dbCuts>0?'、過去の解析記録を使って深く読んだ':'')+
    '。'+budgetNote:
    budgetNote;
  const ac=$('aivaiCtl');
  if(ac){ ac.style.display=state.mode==='aivai'?'':'none';
    $('aivaiToggle').textContent=aivaiAuto?'一時停止':'開始';
    $('aivaiStep').disabled=aivaiAuto||!!pending||state.phase==='finished'; }
  const choose=Game.actorToChoose(state);
  const showChoice=choose&&(state.mode==='hh'||choose==='A')&&state.phase!=='taraDecide'&&state.phase!=='taraChoose';
  $('choice').style.display=showChoice?'':'none';
  $('choiceAdd2').style.display=state.phase==='swapChoice1'?'':'none';
  const showTara=state.phase==='taraDecide'&&(state.mode==='hh'||state.tara.decider==='A');
  $('taraChoice').style.display=showTara?'':'none';
  $('taraTen').style.display=state.moves.length===4?'':'none';
  renderAnalysis();
  if(typeof renderEditor==='function') renderEditor();
  const hb=$('hintBtn'); if(hb) hb.disabled=!(state.mode==='ai'&&state.phase==='play'&&(!pending||pending.kind==='ponder')&&Game.actorToPlace(state)==='A');
  if(typeof renderLearning==='function') renderLearning();
  if(typeof syncRealtimeUI==='function') syncRealtimeUI();
  if(typeof maybeRealtime==='function') maybeRealtime();
  if(typeof maybePonder==='function') maybePonder();
}
function save(){ try{ localStorage.setItem('gomoku-state',JSON.stringify(state)); }catch(e){} }
function newGameFromUI(){
  if($('opening').value!=='free') $('rule').value='renju';
  aiTaraMove=null;
  state=Game.newGame({rule:$('rule').value,opening:$('opening').value,mode:$('mode').value,humanSide:$('side').value});
  aivaiAuto=state.mode==='aivai'; aivaiStep=false;
  cancelPonder();
  viewUpTo=null; replay=null; anaSelected=null; quiz=null; $('replayCtl').style.display='none';
  statusMsg=''; save(); render(); maybeAI();
}
$('new').onclick=newGameFromUI;
$('rematch').onclick=newGameFromUI;
// 4: computer vs computer controls. Pause takes effect after the move
// being thought; step advances exactly one action while paused; stop
// halts auto-play (interrupting a search places its provisional move).
if($('aivaiToggle')) $('aivaiToggle').onclick=()=>{
  if(!state||state.mode!=='aivai') return;
  aivaiAuto=!aivaiAuto; aivaiStep=false;
  statusMsg=aivaiAuto?'コンピュータ同士の対局を再開した':
    (pending?'考え中の手が終わったら一時停止する':'一時停止した');
  render(); if(aivaiAuto) maybeAI(); };
if($('aivaiStep')) $('aivaiStep').onclick=()=>{
  if(!state||state.mode!=='aivai'||aivaiAuto||pending||state.phase==='finished') return;
  aivaiStep=true; statusMsg=''; render(); maybeAI(); };
if($('aivaiStop')) $('aivaiStop').onclick=()=>{
  if(!state||state.mode!=='aivai') return;
  aivaiAuto=false; aivaiStep=false;
  statusMsg='コンピュータ同士の対局を止めた。「開始」で再開、「再戦」で最初から';
  if(pending&&pending.kind==='play') $('interrupt').onclick();
  render(); };
$('undo').onclick=()=>{ if(pending&&pending.kind==='ponder') cancelPonder();
  if((pending&&pending.kind!=='realtime')||quiz) return;
  if(pending&&pending.kind==='realtime') cancelRealtimeSearch();
  aivaiAuto=false; aivaiStep=false;
  viewUpTo=null; replay=null; $('replayCtl').style.display='none'; const r=Game.undo(state); if(state.provisional) state.provisional=state.provisional.filter(i=>i<state.moves.length);
  statusMsg=r.ok?'':r.reason; save(); render(); };
$('resign').onclick=()=>{ if(quiz||state.phase==='finished')return;
  aivaiAuto=false; aivaiStep=false;
  const actor=state.mode==='ai'?'A':(Game.actorToPlace(state)||Game.actorToChoose(state));
  Game.resign(state,actor); save(); render(); };
document.querySelectorAll('#choice button').forEach(b=>b.onclick=()=>{
  const r=Game.applyChoice(state,b.dataset.choice);
  statusMsg=r.ok?'':r.reason; save(); render(); maybeAI(); });
document.querySelectorAll('#taraChoice button').forEach(b=>b.onclick=()=>{
  const r=Game.applyChoice(state,b.dataset.tara);
  statusMsg=r.ok?(b.dataset.tara==='ten'?'10題オプションを宣言した。黒5の候補10か所を盤で示す':
    b.dataset.tara==='swap'?'スワップした':''):r.reason;
  save(); render(); maybeAI(); });
$('opening').onchange=()=>{ if($('opening').value!=='free') $('rule').value='renju'; };
$('playBudget').onchange=()=>{
  try{ localStorage.setItem('gomoku-play-budget',String(playBudget())); }catch(e){}
  $('playBudget').value=playBudget();
  statusMsg=pending?'対局の探索局面数を'+playBudget().toLocaleString()+'局面に変えた。考え中の手はそのまま、次のAIの手から使う'
    :'対局の探索局面数を'+playBudget().toLocaleString()+'局面に変えた。次のAIの手から使う';
  render(); };
$('openingBudget').onchange=()=>{
  try{ localStorage.setItem('gomoku-opening-budget',String(openingBudget())); }catch(e){}
  $('openingBudget').value=openingBudget(); };
for(const [id,color,label,key] of [['blackBudget',Rules.BLACK,'黒','gomoku-black-budget'],
    ['whiteBudget',Rules.WHITE,'白','gomoku-white-budget']]){
  if($(id)) $(id).onchange=()=>{
    try{ localStorage.setItem(key,String(colorBudget(color))); }catch(e){}
    $(id).value=colorBudget(color);
    statusMsg=label+'の探索局面数を'+colorBudget(color).toLocaleString()+'局面に変えた。'+
      (pending&&pending.color===color?'考え中の手はそのまま、':'')+label+'の次の手から使う';
    render(); };
}
$('export').onclick=()=>{ $('kifuText').value=Game.formatKifu(state); $('kifuText').select(); };
$('exportPlain').onclick=()=>{ $('kifuText').value=Game.formatKifuPlain(state); $('kifuText').select();
  statusMsg='座標だけ書き出した（開局の判断やルールは含まれない）'; render(); };
$('import').onclick=()=>{ const r=Game.parseKifu($('kifuText').value,{rule:$('rule').value,mode:$('mode').value,humanSide:$('side').value});
  if(!r.ok){ statusMsg='読み込み失敗：'+r.reason; render(); return; }
  state=r.state; cancelPonder(); aivaiAuto=false; aivaiStep=false; // imported aivai game starts paused
  viewUpTo=null; replay=null; anaSelected=null; quiz=null; $('replayCtl').style.display='none'; $('rule').value=state.rule; $('opening').value=state.opening;
  $('mode').value=state.mode; $('side').value=state.humanSide;
  statusMsg='棋譜を読み込んだ（'+(r.format||'形式不明')+'）'; save(); render(); maybeAI(); };
$('board').addEventListener('click',ev=>{
  if(pending&&pending.kind==='ponder') cancelPonder();
  if((pending&&pending.kind!=='realtime')||analyzing||replay||!state) return;
  const cv=$('board'), rect=cv.getBoundingClientRect();
  const px=(ev.clientX-rect.left)*(cv._size/rect.width), py=(ev.clientY-rect.top)*(cv._size/rect.height);
  const x=Math.round((px-cv._pad)/cv._step), y=Math.round((py-cv._pad)/cv._step);
  if(x<0||x>14||y<0||y>14) return;
  if(Math.abs(px-(cv._pad+x*cv._step))>cv._step*0.5||Math.abs(py-(cv._pad+y*cv._step))>cv._step*0.5) return;
  if(typeof editor!=='undefined'&&editor){ editorClick(x,y); return; }
  if(typeof quiz!=='undefined'&&quiz){ answerQuiz(x,y); return; }
  if(viewUpTo!=null&&viewUpTo<state.moves.length){ statusMsg='棋譜の途中を表示中。最新局面に戻るには「最新局面」ボタンを押す'; render(); return; }
  const actor=Game.actorToPlace(state); if(!actor) return;
  if(state.mode==='aivai') return; // both sides are computers
  if(state.mode==='ai'&&actor!=='A') return;
  // 5.9: placing a stone (incl. on a PV point) cancels the running
  // real-time search; render() then starts analysis of the new position.
  if(pending&&pending.kind==='realtime') cancelRealtimeSearch();
  const r=Game.applyMove(state,x,y);
  if(r.ok){hintPv=null;const hi=$('hintInfo');if(hi)hi.textContent='';} statusMsg=r.ok?'':r.reason; save(); render(); if(r.ok) maybeAI();
});
window.addEventListener('resize',draw);
$('viewLatest').onclick=()=>{ viewUpTo=null; replay=null; $('replayCtl').style.display='none'; render(); scrollBoardIntoView(); };
// ---- 5.9 Real-time analysis (human vs human only) ----
// After each move (and at the start) the current position is analysed
// automatically; eval + PV text shows near the board and the PV moves are
// drawn as translucent numbered stones. Budget is selectable, including
// 制限なし (no node cap: searching continues, PV/eval keep updating,
// until the position changes, pause, or toggle off). Pause keeps the
// current PV overlay; resume restarts the search for the same position.
// Scope is human-human only, so AI thinking in other modes is untouched.
let rtOn=false, rtPaused=false, rt=null, rtCarry=null;
// Position cache: every completed search is recorded by board+rule,
// together with the positions along its PV (eval stepped down the
// line, remaining PV attached). Revisiting a position (undo, move
// along the PV, extension continuation) reuses the record instead
// of recomputing what the engine already worked out. The worker
// itself is also kept alive so Rapfi's transposition table
// persists across searches (see cancelRealtimeSearch).
const posCache=new Map();
// 3.8: records are keyed by the symmetry-canonical position (rule
// + stone sets), so a rotated/reflected copy of a known position,
// or the same position reached in a different move order, hits the
// same record. Stored searches are in canonical orientation and
// mapped back on read. Eviction is by value (proven mates, then
// larger budgets), not age: the old FIFO dropped exactly the
// records worth most. Limit stays 5000: a typical record (5
// candidates, 15-ply PVs) serialises to about 2KB, so 5000 is
// already ~9MB in IndexedDB; raising it risks iPhone Safari
// quota eviction of the whole store, TT included.
const POS_CACHE_LIMIT=5000, POS_CACHE_TARGET=4500;
function mergeBundledRecords(){
  if(typeof BUNDLED_RECORDS==='undefined') return;
  for(const [k,v] of BUNDLED_RECORDS) Reuse.mergeRecord(posCache,k,v);
}
mergeBundledRecords();
function cacheSearchResult(moves,search,budget,source){
  if(!search||!search.bestEval) return;
  const put=(mv,entry)=>{
    const c=Reuse.canonical(state.rule,mv);
    // histT: board orientation this computation was done in. The
    // transposition table keys are orientation-specific, so the
    // history only matches a later visit in the same orientation
    // (same canonical transform); a rotated copy of the position
    // hits the record but not the table.
    Reuse.mergeRecord(posCache,c.key,Object.assign({},entry,
      {histT:c.transform,historyBudget:entry.budget||0,
       search:Reuse.toCanonical(entry.search,c.transform)}));
  };
  put(moves,{search,budget:budget||0,source:source||null});
  const pv=search.bestPv||[];
  // Sub-position records derived from the PV inherit bound-i only
  // if the PV itself is a line within the bound. A longer known
  // line under a shorter bound (mate refinement) proves nothing
  // about its own suffixes; deriving records there manufactured
  // mate bounds (even 0) for positions never proven.
  const ev0=search.bestEval;
  if(ev0&&(ev0.kind==='mate'||ev0.kind==='mated')&&pv.length>ev0.plies){
    Reuse.prune(posCache,POS_CACHE_LIMIT,POS_CACHE_TARGET);
    persistPosCache(); return;
  }
  for(let i=1;i<pv.length;i++){
    let ev=search.bestEval;
    for(let j=0;j<i;j++) ev=Analysis.negate(ev);
    if(ev&&(ev.kind==='mate'||ev.kind==='mated')) ev={kind:ev.kind,plies:Math.max(0,ev.plies-2*i),text:(ev.kind==='mate'?'+M':'-M')+Math.max(0,ev.plies-2*i)};
    put(moves.concat(pv.slice(0,i)),{budget:budget||0,source:source||null,search:{
      bestMove:pv[i],bestEval:ev,bestPv:pv.slice(i),
      candidates:[{move:pv[i],eval:ev,pv:pv.slice(i)}],
      depth:search.depth!=null?Math.max(1,search.depth-i):null,
      totalNodes:search.totalNodes}});
  }
  Reuse.prune(posCache,POS_CACHE_LIMIT,POS_CACHE_TARGET);
  persistPosCache();
}
// Record for a position, search mapped back to actual orientation.
// minBudget>0 hides insufficient non-mate records; play passes 0
// and lets Reuse.decide judge (mate instant, else search on top
// of the computation history).
function cachedSearchResult(moves,minBudget){
  const c=Reuse.canonical(state.rule,moves);
  const e=posCache.get(c.key);
  if(!e) return null;
  const ev=e.search.bestEval;
  if(!Reuse.isMate(ev)&&(e.budget||0)<(minBudget||0)) return null;
  return Object.assign({},e,
    {historyMatch:e.histT!=null&&e.histT===c.transform,
     // Records saved before historyBudget existed: an own record
     // with a known orientation counts its whole budget.
     historyBudget:e.historyBudget!=null?e.historyBudget:
       (e.source!=='bundled'&&e.histT!=null?(e.budget||0):0),
     search:Reuse.fromCanonical(e.search,c.transform)});
}

// ---- 3.8 Pondering (先読み): think during the opponent's turn ----
// Off by default (battery); only when the user turns it on. While
// the human is to move in AI mode, search the positions after the
// human's likely replies (top candidates), each up to the play
// budget, in short slices so a human move is never stuck behind a
// long search. Results land in the same position records (marked
// source:'ponder') and the live transposition table, so a hit
// means the play search starts from that history and goes
// deeper (2026-12-29 direction; it no longer plays instantly),
// and a miss is still a record for later. Hidden tab: no pondering
// (same battery rule as realtime analysis).
let ponderOn=false, ponderToken=0, ponderState=null;
function ponderInfoText(t){ const el=$('ponderInfo'); if(el) el.textContent=t||''; }
function cancelPonder(){
  ponderToken++;
  if(pending&&pending.kind==='ponder'){
    const p=pending; pending=null; p.resolve({interrupted:true,lines:[]});
  }
  ponderState=null; ponderInfoText('');
}
function ponderWanted(){
  return ponderOn&&state&&state.mode==='ai'&&state.phase==='play'&&
    workerReady&&!pending&&!analyzing&&!pageHidden()&&
    !(typeof quiz!=='undefined'&&quiz)&&!replay&&viewUpTo==null&&
    !(typeof editor!=='undefined'&&editor)&&
    Game.actorToPlace(state)==='A';
}
async function ponderSliceSearch(moves,budget,token,label){
  // Sliced cumulative search of one position up to `budget` nodes,
  // recording after every slice so partial pondering still counts.
  let spent=0, slice=Realtime.FIRST_SLICE_NODES, search=null;
  const existing=cachedSearchResult(moves,0);
  if(existing&&Reuse.isMate(existing.search.bestEval))
    return existing.search;
  // Pondering adds up to `budget` new nodes on top of whatever
  // history exists for this position (it deepens, it does not
  // stop at a sufficient record).
  const base=(existing&&existing.historyMatch)?
    (existing.historyBudget||0):0;
  spent=base;
  let startDepth=(existing&&existing.historyMatch&&
    existing.search.depth)?existing.search.depth:1;
  while(spent<base+budget){
    if(token!==ponderToken||pageHidden()) return null;
    const nodes=Math.min(slice,base+budget-spent);
    ponderInfoText('先読み中：'+label+'（過去の計算'+
      base.toLocaleString()+'局面＋新たに'+
      (spent-base).toLocaleString()+'／'+budget.toLocaleString()+
      '局面。電池を使う）');
    const r=await engineAnalyzeMoves(moves,nodes,'ponder',null,null,
      {startDepth});
    if(token!==ponderToken||r.interrupted) return null;
    search=Analysis.parseSearch(r.lines||[]);
    spent+=(search.totalNodes||nodes);
    if(search.depth) startDepth=search.depth;
    if(search.bestEval) cacheSearchResult(moves,search,spent,'ponder');
    slice=Realtime.nextSliceNodes(nodes,search.totalNodes||nodes,r.wallMs);
    if(search.totalNodes!=null&&search.totalNodes<nodes*0.5) break;
    if(Reuse.isMate(search.bestEval)) break;
  }
  return search;
}
async function runPonder(token){
  const base=state.moves.slice(), budget=playBudget();
  ponderState={baseLen:base.length};
  // Candidate replies: from an existing record if it has them,
  // else one short slice on the current position to rank replies.
  let candidates=[];
  const rec=cachedSearchResult(base,0);
  if(rec&&rec.search.candidates&&rec.search.candidates.length)
    candidates=rec.search.candidates.map(c=>c.move);
  if(!candidates.length){
    const s=await ponderSliceSearch(base,
      Math.min(budget,100000),token,'相手の応手を調べている');
    if(token!==ponderToken||!s) return;
    candidates=(s.candidates||[]).map(c=>c.move);
    if(!candidates.length&&s.bestMove) candidates=[s.bestMove];
  }
  const board=Rules.boardFromMoves(base);
  const humanColor=Game.turnColor(state);
  let done=0;
  for(const mv of candidates.slice(0,5)){
    if(token!==ponderToken||pageHidden()) return;
    if(!mv||!Rules.evaluateMove(board,mv.x,mv.y,humanColor,state.rule).legal)
      continue;
    const s=await ponderSliceSearch(base.concat([mv]),budget,token,
      '相手が'+Rules.coordName(mv.x,mv.y)+'と指した場合を調べている');
    if(token!==ponderToken) return;
    if(s) done++;
  }
  if(token===ponderToken){
    ponderState=null;
    ponderInfoText('先読み完了：相手の応手'+done+
      '通りを調べた（当たれば過去の計算を使って深く読む）');
  }
}
function maybePonder(){
  if(!ponderWanted()) return;
  if(ponderState&&ponderState.baseLen===state.moves.length) return;
  const token=++ponderToken;
  runPonder(token);
}
if($('ponderToggle')) $('ponderToggle').onchange=()=>{
  ponderOn=!!$('ponderToggle').checked;
  try{ localStorage.setItem('gomoku-ponder',ponderOn?'1':'0'); }catch(e){}
  if(!ponderOn) cancelPonder();
  statusMsg=ponderOn?
    '先読みを入れた。相手の手番の間に考え続けるので、電池の減りは速くなる':
    '先読みを切った';
  render();
};

// rt: {key,pv,eval,depth,nodes,done,started,budgetValue,movesLen,
//      carriedBound,carriedWinnerBlack}
// Mate numbers are upper bounds from separate searches, so consecutive
// positions can contradict each other (-M26, then +M31 one ply later).
// Carry the proven bound along the game line: after the losing side
// moves it drops by 1 (<=+M25), and the displayed number is the min
// of engine bound, carried bound and shown PV length at five.
function rtCarryOf(){
  return rt&&rt.carriedBound!=null?
    {winnerBlack:rt.carriedWinnerBlack,bound:rt.carriedBound}:null;
}
function effectiveRtEval(){
  if(!rt) return null;
  // A completed search that finds no mate contradicts a carried
  // bound: the carry was only as good as the original claim, and
  // one false claim must not propagate down the whole game
  // (traced 2026-12-21: +M43 at depth 2 / 90 nodes was carried
  // only; the engine eval there is +584, no mate at all).
  if(rt.done&&rt.eval&&rt.eval.kind==='eval') return rt.eval;
  return Analysis.effectiveMateEval(rt.eval,rt.movesLen,rtCarryOf(),
    rt.pv,!!(rt.pv&&rt.pv.length&&pvEndsInWin(rt.movesLen,rt.pv)));
}
// Record the tightest proven bound at the current position so the
// next position inherits bound-1 (see Analysis.carryMateBound).
function rtMateState(){
  if(!rt) return Analysis.mateDisplayState(null,[],false);
  return Analysis.mateDisplayState(effectiveRtEval(),rt.pv||[],
    !!(rt.pv&&rt.pv.length&&pvEndsInWin(rt.movesLen,rt.pv)));
}
// The tightest proven bound at this position: a completed winning
// line proves its own length even when the engine bound that led to
// it was looser (reconstruction found a 23-move line under +M31;
// the next chunk's +M27 then replaced it and the display went
// 23 -> 27, video 2027-01-02). Fold the line length into rt.eval
// and confirmedBound so the shown number can only shrink.
function tightenRtBound(){
  if(!rt||!rt.eval||(rt.eval.kind!=='mate'&&rt.eval.kind!=='mated'))
    return;
  if(rt.pv&&rt.pv.length&&pvEndsInWin(rt.movesLen,rt.pv)){
    const plies=Math.min(rt.eval.plies,rt.pv.length);
    rt.eval={kind:rt.eval.kind,plies,
      text:(rt.eval.kind==='mate'?'+M':'-M')+plies};
    rt.confirmedBound=rt.confirmedBound==null?rt.pv.length:
      Math.min(rt.confirmedBound,rt.pv.length);
    rt.mateConfirmed=true;
  }
}
function noteRtCarry(){
  // Only an engine-proven mate at THIS position seeds the carry;
  // a carried-only bound never re-seeds itself.
  const ev=(rt.eval&&(rt.eval.kind==='mate'||rt.eval.kind==='mated'))?
    effectiveRtEval():null;
  if(!ev||(ev.kind!=='mate'&&ev.kind!=='mated')) return;
  rtCarry={moves:state.moves.slice(0,rt.movesLen),
    winnerBlack:Analysis.mateWinnerBlack(ev,rt.movesLen),
    bound:ev.plies,
    // pvFirst seeds the carry only when the shown line is the
    // bound's own line; a longer known line's first move may not
    // preserve the shorter bound.
    pvFirst:rtMateState().state==='consistent'&&rt.pv.length?rt.pv[0]:null};
}
function rtBudgetValue(){ if($('rtUnlimited')&&$('rtUnlimited').checked) return 'unlimited';
  const v=Math.floor(+($('rtBudget')&&$('rtBudget').value));
  return String((isFinite(v)&&v>=1000)?v:500000); }
function rtDisplayMode(){
  return Realtime.normalizeDisplayMode($('rtDisplay')&&$('rtDisplay').value);
}
function currentRtKey(){
  return Realtime.positionKey(state.rule,state.moves,rtBudgetValue());
}
function realtimeVisible(){
  return !!(rtOn&&state&&state.mode==='hh'&&rt&&rt.key===currentRtKey());
}
function syncRealtimeUI(){
  const tg=$('rtToggle');
  if(tg&&tg.setAttribute) tg.setAttribute('aria-pressed',String(rtOn));
  const pb=$('rtPause');
  if(pb){ pb.disabled=!(rtOn&&state&&state.mode==='hh');
    pb.textContent=rtPaused?'分析を再開':'分析を一時停止'; }
  const info=$('rtInfo'); if(!info) return;
  if(!rtOn){ info.textContent=''; return; }
  if(!state||state.mode!=='hh'){
    info.textContent='リアルタイム分析は人間同士の対局で使う。'; return; }
  if(state.phase!=='play'){
    info.textContent='リアルタイム分析：対局が始まると表示する。'; return; }
  const budgetLabel=Realtime.isUnlimited(rtBudgetValue())?'制限なし':
    (Realtime.budgetNodes(rtBudgetValue())/10000)+'万局面';
  if(!rt||rt.key!==currentRtKey()){
    info.textContent='リアルタイム分析（'+budgetLabel+'）：調べている…'; return; }
  const parts=[(rt.movesLen%2===0?'黒':'白')+'の手番'];
  // Blank display must say why (2027-01-02 photo: 分析中 with no
  // move and no reason while records were still loading).
  if(!rt.pv.length&&!rt.eval){
    if(!workerReady) parts.push('エンジンを読み込んでいる');
    else if(typeof dbInfo!=='undefined'&&dbInfo&&dbInfo.merging)
      parts.push('過去の解析記録を後ろで読み込んでいる');
  }
  const mate=rtMateState();
  if(mate.eval) parts.push('評価 '+Analysis.evalText(mate.eval));
  if(rt.depth!=null) parts.push('深さ'+rt.depth);
  if(rt.nodes!=null) parts.push(rt.nodes.toLocaleString()+'局面');
  const disp=rtDisplayMode();
  if(disp==='off') parts.push('読み筋は表示off');
  else if(mate.pv.length&&disp==='next')
    parts.push('次の一手 '+Rules.coordName(mate.pv[0].x,mate.pv[0].y));
  else if(mate.pv.length) parts.push('読み筋 '+
    mate.pv.map(m=>Rules.coordName(m.x,m.y)).join(' '));
  // The mate note comes from the same state as eval+PV. A stale
  // extendNote from an older bound must never sit next to a
  // shortened bound (screenshot: -M30 + 36-move PV + "36手").
  if(mate.state==='bound-shorter-than-line')
    parts.push(rt.reconstructFailedSig===rtMateSig()?
      '最速の読み筋はまだ再構成できていない（手元の勝ち筋は'+
        mate.lineLength+'手で最速ではない）':mate.note);
  else if(rt.extendNote) parts.push(rt.extendNote);
  const stateLabel=rtPaused?'一時停止中':rt.extending?'読み筋の続きを調べている…':
    rt.mateRefining?'詰み発見・もっと早い詰みを探している…':
    rt.done?'分析完了':'分析中…';
  info.textContent='リアルタイム分析（'+budgetLabel+'、'+stateLabel+'）：'+parts.join('、');
}
function cancelRealtimeSearch(){
  // Fundamental reuse (2026-12-21): never terminate the worker to
  // cancel. Termination destroys Rapfi's transposition table (the
  // record of everything already searched) and reloads 40MB of
  // weights, so the next search redoes existing computation and a
  // mate proven via TT hits can no longer be extended. The worker
  // is single-threaded and synchronous: a posted search simply
  // queues behind the running one, TT intact (START keeps TT:
  // Engine.clear(false) does not clear it). Mark the pending
  // search stale and resolve it interrupted; its late result and
  // progress are dropped by id. Unlimited search runs in slices
  // (see startRealtimeSearch) so the queue delay is bounded.
  if(pending&&pending.kind==='realtime'){
    const p=pending; pending=null; p.resolve({interrupted:true,lines:[]});
  }
  if(rt) rt.started=false;
}
// Mate PV extension: engine PV is truncated, so a proven mate was shown
// only part-way. Re-search the continuation move by move (100k each, mate
// positions stop early) until five is completed, updating the overlay.
// Extension search: candidates must keep the proven mate.
// Escalate the budget step by step before giving up: a small search
// often cannot prove the mate at all, and giving up there left the PV
// at 11 moves under +M21. But escalation must be bounded: when the
// mate claim is stale/false (traced 2026-12-21: +M13 PV j9 h5 i10 j8,
// continuation candidates are non-mate even at 2M nodes), escalating
// to 20M/50M nodes per ply looks exactly like a hang, silently.
// Cap at 2M nodes per ply and enforce an overall deadline with a
// watchdog that terminates the worker; on timeout the caller reports
// honestly and resumes the main search to re-verify the mate.
const EXT_BUDGETS=[100000,500000,2000000];
let extDeadlineMs=45000; // overall extension budget (test-adjustable)
async function extensionCandidates(moves,remaining,winnerMover,kind,onPending,deadline,onBudget,opts){
  // Reconstruction (opts.reconstruct): the goal is a line within the
  // proven bound, so a loose candidate (bound past the plies left)
  // must not settle the ply at a small budget or from an old cache
  // entry -- escalate until a candidate that fits is visible, or
  // the budget cap is reached. Loose candidates are still returned
  // at the cap so extendPv can try them and backtrack; they are
  // never rejected outright. Normal extension keeps the old rule:
  // any mate candidate is enough (bound rejection abandoned proven
  // mates, traced 2026-12-21).
  const reconstruct=!!(opts&&opts.reconstruct);
  const mateCands=cands=>Analysis.sortedExtensionCandidates(
    cands,remaining,winnerMover);
  const fits=cands=>mateCands(cands).some(c=>c.eval.plies<=remaining);
  let loose=null, cachedBudget=0;
  const cached=cachedSearchResult(moves,0);
  if(cached){
    const cands=cached.search.candidates&&cached.search.candidates.length?
      cached.search.candidates:
      (cached.search.bestMove?[{move:cached.search.bestMove,eval:cached.search.bestEval}]:[]);
    if(mateCands(cands).length){
      if(!reconstruct||fits(cands)||
         (cached.budget||0)>=EXT_BUDGETS[EXT_BUDGETS.length-1])
        return {candidates:cands};
      loose=cands; cachedBudget=cached.budget||0;
    }
  }
  for(const budget of EXT_BUDGETS){
    if(reconstruct&&budget<=cachedBudget) continue;
    const left=deadline?deadline-Date.now():null;
    if(left!=null&&left<=0) return {candidates:[],timeout:true};
    if(onBudget) onBudget(budget);
    const promise=engineAnalyzeMoves(moves,budget,kind,null,left);
    if(onPending) onPending();
    const r=await promise;
    if(r.timeout) return {candidates:[],timeout:true};
    if(r.interrupted) return null;
    const search=Analysis.parseSearch(r.lines||[]);
    cacheSearchResult(moves,search,budget);
    const cands=search.candidates&&search.candidates.length?search.candidates:
      (search.bestMove?[{move:search.bestMove,eval:search.bestEval}]:[]);
    // Any mate candidate is enough to proceed (bound-based rejection
    // abandoned proven mates); escalate only when the search cannot
    // prove the mate at all. extendPv backtracks over candidates.
    // Reconstruction additionally escalates while no candidate fits
    // the plies left, then still returns the loose candidates.
    if(mateCands(cands).length){
      if(!reconstruct||fits(cands)) return {candidates:cands};
      loose=cands;
    }
  }
  return {candidates:loose||[]}; // no move keeps the mate: extension stops
}
function rtMateSig(){
  const ev=effectiveRtEval();
  return (ev?ev.plies:'')+'|'+(rt.pv||[]).map(m=>m.x+','+m.y).join(';');
}
async function extendRealtimePv(){
  if(pageHidden()) return;
  if(!rt||rt.extending||rtPaused) return;
  const key=rt.key, base=rt.movesLen;
  const ev=effectiveRtEval();
  if(!ev||(ev.kind!=='mate'&&ev.kind!=='mated')) return;
  const bound=ev.plies, winNow=pvEndsInWin(base,rt.pv);
  // Extend a truncated PV, and also re-search from scratch when the
  // shown line is longer than the proven (possibly carried) bound:
  // the number must never exceed the bound, and the line should be
  // the fastest one we can find within it.
  if(winNow&&rt.pv.length<=bound){ noteRtCarry();
    if(rt.pendingRefine&&!rtPaused){ rt.pendingRefine=false;
      rt.mateRefining=true; rt.done=false; startRealtimeSearch(); }
    return; }
  const sig=bound+'|'+rt.pv.map(m=>m.x+','+m.y).join(';');
  if(rt.extendedSig===sig) return;
  if(rt.extendFailedSig===sig&&Date.now()-(rt.extendFailedAt||0)<120000)
    return; // recently timed out on this line: do not loop silently
  rt.extending=true;
  const extStart=Date.now(), deadline=extStart+extDeadlineMs;
  let extTimedOut=false, extBudget=EXT_BUDGETS[0];
  let extReconstruct=false, extCurLen=0;
  const progressNote=()=>{
    if(!rt||rt.key!==key||!rt.extending) return;
    const sec=Math.round((Date.now()-extStart)/1000);
    rt.extendNote=(extReconstruct?'最速の読み筋を調べ直している（'+
        extCurLen+'手目まで、':'読み筋の続きを調べている（'+
        rt.pv.length+'手目まで、')+
      sec+'秒、探索'+(extBudget/10000)+'万局面'+
      (rt.extendNodes!=null?'、'+rt.extendNodes.toLocaleString()+'局面まで調べた':'')+'）…';
    syncRealtimeUI();
  };
  progressNote();
  const extTimer=setInterval(progressNote,500);
  draw(); syncRealtimeUI();
  const runExtend=(startPv,showProgress,reconstruct)=>{
    extReconstruct=!!reconstruct; extCurLen=startPv.length;
    return Analysis.extendPv({
      pv:startPv.slice(),
      matePlies:bound,mateKind:ev.kind,reconstruct:!!reconstruct,
      isWin:p=>pvEndsInWin(base,p),
      searchBest:async cur=>{
        // Cancelling the main search reloads the worker; a search posted
        // before it is ready is dropped by the worker and would hang the
        // extension forever with the truncated PV on screen. Wait first.
        while(!workerReady){
          if(!rt||rt.key!==key||rtPaused) return null;
          if(Date.now()>deadline){ extTimedOut=true; return null; }
          await new Promise(r=>setTimeout(r,100));
        }
        if(!rt||rt.key!==key||rtPaused) return null;
        // Do not paint the trial line: it grows ply by ply past the
        // proven bound and backtracks, so the board repainted whole
        // every step (video 2027-01-02: 34 numbered stones under
        // +M20). The previously shown line stays until the finished
        // result is known; progress is the note's move count only.
        extCurLen=cur.length; progressNote();
        const moves=state.moves.slice(0,base).concat(cur);
        const winnerMover=(ev.kind==='mate')===(cur.length%2===0);
        const r=await extensionCandidates(moves,bound-cur.length,
          winnerMover,'realtime',()=>{
            if(pending){ pending.rtKey=key; pending.rtPvIdx=1; pending.rtExtend=true; } },
          deadline,b=>{ extBudget=b; rt.extendNodes=null; progressNote(); },
          {reconstruct:!!reconstruct});
        if(r&&r.timeout){ extTimedOut=true; return null; }
        if(!r||!rt||rt.key!==key) return null;
        return r;
      }}); };
  try{
    let extended=winNow?rt.pv.slice():await runExtend(rt.pv,true);
    if(!rt||rt.key!==key) return;
    if(pvEndsInWin(base,extended)&&extended.length>bound){
      // Shown line is not fastest: reconstruct from scratch within
      // the proven bound, backtracking past the bound instead of
      // accepting the first longer line found.
      const faster=await runExtend([],false,true);
      if(!rt||rt.key!==key) return;
      if(pvEndsInWin(base,faster)&&faster.length<extended.length)
        extended=faster;
    }
    // Keep a known winning line unless the new result is a winning
    // line no longer than it: a failed/looser extension must not
    // regress the display to a partial or longer line.
    const oldWin=pvEndsInWin(base,rt.pv), newWin=pvEndsInWin(base,extended);
    if(!oldWin||(newWin&&extended.length<=rt.pv.length)) rt.pv=extended;
    else extended=rt.pv;
    rt.extendedSig=(pvEndsInWin(base,extended)||!rtPaused)?sig:null;
    tightenRtBound();
    noteRtCarry();
    const sec=Math.round((Date.now()-extStart)/1000);
    if(pvEndsInWin(base,extended)&&extended.length>bound)
      rt.reconstructFailedSig=rtMateSig();
    else rt.reconstructFailedSig=null;
    rt.extendNote=pvEndsInWin(base,extended)?
      (extended.length>bound?
        '最速の読み筋はまだ再構成できていない（手元の勝ち筋は'+
          extended.length+'手で最速ではない）':
        '読み筋を最後まで調べた（'+extended.length+'手）'):
      extTimedOut?
        '読み筋は'+extended.length+'手まで（続き調べは'+sec+'秒で打ち切り。分析を再開して詰みを確かめ直す）':
        '読み筋は'+extended.length+'手まで（続きを調べ切れなかった）';
    if(extTimedOut&&(!pvEndsInWin(base,extended)||
       extended.length>bound)){
      // Timed out (including reconstruction): do not mark this line
      // as settled, or reconstruction would never be retried.
      // Cooldown at entry prevents a silent loop; main search
      // resumes to re-verify / tighten the mate meanwhile.
      rt.extendFailedSig=sig; rt.extendFailedAt=Date.now();
      rt.extendedSig=null;
      rt.done=false; // resume main search: re-verify the mate claim
    }
  } finally {
    clearInterval(extTimer);
    if(rt&&rt.key===key){ rt.extending=false; draw(); syncRealtimeUI();
      if(rt.pendingRefine&&!rtPaused){ rt.pendingRefine=false;
        rt.mateRefining=true; rt.done=false; startRealtimeSearch(); }
      else if(extTimedOut&&!rt.done&&!rtPaused) maybeRealtime(); }
  }
}
function rtNeedsMateLine(){
  const st=rtMateState();
  return st.state==='line-incomplete'||
    st.state==='bound-shorter-than-line';
}
function rtShouldRefine(unlimited,budget){
  const ev=effectiveRtEval();
  return Realtime.shouldRefineMate({evalObj:ev,
    pvLength:rt.pv&&pvEndsInWin(rt.movesLen,rt.pv)?rt.pv.length:null,
    depth:rt.depth,spent:rt.spentNodes||0,budget,unlimited});
}
function startRealtimeSearch(){
  if(pageHidden()) return;
  if(!rt||rt.done||rtPaused||pending||analyzing||rt.extending) return;
  const unlimited=Realtime.isUnlimited(rt.budgetValue);
  const budget=unlimited?Infinity:Realtime.budgetNodes(rt.budgetValue);
  // Seed once from records (position cache / saved analysis): a mate
  // record is reused, not recomputed, but if budget remains it does
  // not end the search -- the rest is spent looking for a faster mate.
  if(!rt.seededCache&&!unlimited){
    rt.seededCache=true;
    const cached=cachedSearchResult(state.moves,0);
    const entry=cached?{search:cached.search}:
      (typeof anaCache!=='undefined'?anaCache.get(anaKey(rt.movesLen,budget)):null);
    if(entry&&entry.search&&entry.search.bestEval){
      rt.pv=entry.search.bestPv||[]; rt.eval=entry.search.bestEval;
      rt.candidates=entry.search.candidates||[];
      rt.depth=entry.search.depth;
      const mateSeed=entry.search.bestEval&&
        (entry.search.bestEval.kind==='mate'||
         entry.search.bestEval.kind==='mated');
      // 2026-12-29 direction: a non-mate record is shown at once
      // but does not end the analysis; the budget is searched on
      // top of the history to go deeper. A mate record keeps the
      // old behaviour (refine only while budget remains).
      rt.spentNodes=mateSeed?(entry.search.totalNodes||0):0;
      rt.nodes=rt.spentNodes; rt.started=true; noteRtCarry();
      if(cached&&cached.historyMatch&&entry.search.depth)
        rt.seedDepth=entry.search.depth;
      draw(); syncRealtimeUI();
      const incomplete=rtNeedsMateLine();
      if(!mateSeed){ startRealtimeSearch(); }
      else if(rtShouldRefine(false,budget)){
        rt.mateRefining=true;
        if(incomplete){ rt.pendingRefine=true; extendRealtimePv();
          if(!rt.extending&&rt.pendingRefine&&!rtPaused){
            rt.pendingRefine=false; startRealtimeSearch(); } }
        else startRealtimeSearch();
      } else { rt.done=true; extendRealtimePv(); }
      return;
    }
  }
  if(!workerReady){ syncRealtimeUI(); return; } // ready handler retries
  // Time-bounded slices (2026-12-21 latency): the worker search is
  // synchronous, so a move queues behind the running slice. The old
  // doubling slices (500k -> 64M) left seconds of blank 分析中 after
  // a move. Now the first slice is small and each slice is sized
  // from the measured node rate to ~0.4s, finite budgets included,
  // so queue delay is at most one short slice and the first result
  // lands fast. Same live worker/TT; mate-refinement chunks start
  // one depth deeper instead of re-proving the known mate.
  const slice=rt.sliceNodes||Realtime.FIRST_SLICE_NODES;
  const nodes=unlimited?slice:
    Math.min(slice,Math.max(0,budget-(rt.spentNodes||0)));
  if(nodes<=0){ rt.done=true; rt.mateRefining=false; syncRealtimeUI();
    extendRealtimePv(); return; }
  const startDepth=rt.mateRefining?
    Math.min(99,Math.max((rt.depth||0)+1,(rt.refineDepth||0)+1)):
    (rt.seedDepth||1);
  rt.seedDepth=null;
  if(rt.mateRefining) rt.refineDepth=startDepth;
  rt.started=true;
  const key=rt.key;
  const promise=engineAnalyzeMoves(state.moves.slice(),nodes,'realtime',
    null,null,{startDepth});
  if(pending){ pending.rtKey=key; pending.rtPvIdx=0; }
  syncRealtimeUI();
  promise.then(r=>{
    if(!rt||rt.key!==key) return; // stale: position changed meanwhile
    rt.started=false;
    if(r.interrupted){ syncRealtimeUI(); return; }
    const search=Analysis.parseSearch(r.lines||[]);
    rt.spentNodes=(rt.spentNodes||0)+(search.totalNodes||nodes);
    const oldEv=effectiveRtEval();
    const oldMate=oldEv&&(oldEv.kind==='mate'||oldEv.kind==='mated');
    const newEv=search.bestEval;
    const newMate=newEv&&(newEv.kind==='mate'||newEv.kind==='mated');
    // Keep the tightest mate record: a later chunk that finds only a
    // longer (or no) mate must not make the display regress. But a
    // bound that only ever arrived via progress lines (never from a
    // completed chunk) is unconfirmed: progress once leaked a worse
    // candidate's -M8 as the position bound (true -M24, photo
    // 2026-12-24) and every completed chunk was then rejected for
    // being looser, so reconstruction within 8 could never succeed.
    // A completed chunk overrides an unconfirmed tighter bound.
    const prevConfirmed=rt.confirmedBound;
    if(newMate){ rt.mateConfirmed=true;
      rt.confirmedBound=prevConfirmed==null?newEv.plies:
        Math.min(prevConfirmed,newEv.plies); }
    const oldUnconfirmed=oldMate&&
      (prevConfirmed==null||oldEv.plies<prevConfirmed);
    // Proven bound includes a completed winning line's length, not
    // just the engine bound: adopting a chunk looser than the shown
    // line made the mate number grow (23 -> 27, video 2027-01-02).
    const oldWinLen=pvEndsInWin(rt.movesLen,rt.pv)?rt.pv.length:null;
    const provenBound=Math.min(
      prevConfirmed==null?Infinity:prevConfirmed,
      oldWinLen==null?Infinity:oldWinLen);
    const adopt=provenBound!==Infinity?
      (newMate&&(newEv.plies<provenBound||
        (newEv.plies===provenBound&&oldWinLen==null&&
         pvEndsInWin(rt.movesLen,search.bestPv||[])&&
         (search.bestPv||[]).length<=provenBound))):
      !oldMate||(newMate&&newEv.plies<oldEv.plies)||
      (oldUnconfirmed&&newEv&&
        !(newMate&&newEv.plies<=oldEv.plies))||
      (newMate&&newEv.plies===oldEv.plies&&
        (pvEndsInWin(rt.movesLen,search.bestPv||[])||!rt.pv.length)&&
        !pvEndsInWin(rt.movesLen,rt.pv))||
      // A seeded mate (previous line / record) that a full search
      // cannot confirm is dropped, never shown forever.
      (!newMate&&oldMate&&!rt.mateConfirmed&&
        rt.spentNodes>=(unlimited?2000000:budget));
    if(adopt){ rt.pv=search.bestPv||[]; rt.eval=newEv;
      rt.candidates=search.candidates||[]; rt.extendedSig=null; }
    tightenRtBound();
    if(search.depth!=null) rt.depth=Math.max(rt.depth||0,search.depth);
    rt.nodes=Math.max(rt.nodes||0,rt.spentNodes);
    // Records must not store an unconfirmed progress-only bound:
    // cacheSearchResult keeps the tightest mate, so one leaked
    // candidate bound would poison the position record forever.
    const rtEv=rt.eval, rtMate=rtEv&&(rtEv.kind==='mate'||rtEv.kind==='mated');
    const unconfirmed=rtMate&&(rt.confirmedBound==null||
      rtEv.plies<rt.confirmedBound);
    const merged=unconfirmed?
      {bestMove:search.bestMove,bestEval:search.bestEval,
       bestPv:search.bestPv||[],candidates:search.candidates||[],
       depth:rt.depth,totalNodes:rt.spentNodes}:
      {bestMove:rt.pv[0]||search.bestMove,bestEval:rt.eval,
       bestPv:rt.pv,candidates:rt.candidates||search.candidates||[],
       depth:rt.depth,totalNodes:rt.spentNodes};
    cacheSearchResult(state.moves.slice(0,rt.movesLen),merged,
      unlimited?rt.spentNodes:budget);
    if(!unlimited&&typeof anaCache!=='undefined'){
      anaCache.set(anaKey(rt.movesLen,budget),
        {search:merged,wallMs:r.wallMs,budget});
      saveAnaCache();
    }
    noteRtCarry();
    // A shortened bound over an older longer line needs the line
    // reconstructed before more refinement, exactly like a
    // truncated PV. Previously only truncation triggered this,
    // so refinement shortened -M36 to -M30 over the 36-move line
    // and render combined them (screenshot).
    rt.sliceNodes=Realtime.nextSliceNodes(nodes,
      search.totalNodes||nodes,r.wallMs);
    const incomplete=rtNeedsMateLine();
    const refine=rtShouldRefine(unlimited,budget);
    rt.mateRefining=refine;
    // Finite budget: keep slicing until spent. If the engine used
    // far fewer nodes than the slice (finished early), stop.
    const moreFinite=!unlimited&&!refine&&rt.spentNodes<budget&&
      (search.totalNodes||0)>=nodes*0.5;
    draw(); syncRealtimeUI();
    if(incomplete){
      // Show the whole line first, then keep hunting for a faster mate.
      rt.done=false; rt.pendingRefine=refine;
      extendRealtimePv();
      if(!rt.extending&&(refine||moreFinite||unlimited)&&!rtPaused)
        startRealtimeSearch();
      else if(!rt.extending&&!refine){ rt.done=true; syncRealtimeUI(); }
    } else if(refine||unlimited||moreFinite){
      rt.done=false;
      startRealtimeSearch();
    } else { rt.done=true; rt.mateRefining=false; syncRealtimeUI(); }
  });
}
function maybeRealtime(){
  if(!state||typeof Realtime==='undefined') return;
  const run=!(typeof editor!=='undefined'&&editor)&&Realtime.shouldRun({on:rtOn,mode:state.mode,phase:state.phase,
    quiz:typeof quiz!=='undefined'&&!!quiz,replay:!!replay,viewUpTo});
  if(!run){
    if(pending&&pending.kind==='realtime') cancelRealtimeSearch();
    if(!rtOn){ rt=null; rtPaused=false; }
    syncRealtimeUI(); return;
  }
  const key=currentRtKey();
  if(rt&&rt.key===key){
    if(!rt.done&&!rt.started&&!rtPaused) startRealtimeSearch();
    else if(rt.done&&!rtPaused) extendRealtimePv(); // retry after worker reload
    syncRealtimeUI(); return;
  }
  // position or budget changed: drop the old result, analyse the new one.
  // Carry the proven mate bound from the previous position of this
  // game line (bound-1 after the losing side moved); undo, branch,
  // import and new game reset it (carryMateBound returns null).
  if(pending&&pending.kind==='realtime') cancelRealtimeSearch();
  const carried=Analysis.carryMateBound(rtCarry,state.moves);
  const carriedWinnerBlack=carried!=null?rtCarry.winnerBlack:null;
  if(carried==null) rtCarry=null;
  const prevRt=rt;
  rt={key,pv:[],eval:null,depth:null,nodes:null,done:false,started:false,
    budgetValue:rtBudgetValue(),movesLen:state.moves.length,extending:false,extendNote:'',extendedSig:null,
    carriedBound:carried,carriedWinnerBlack,spentNodes:0,mateRefining:false,
    pendingRefine:false,refineDepth:0,seededCache:false,candidates:[],
    confirmedBound:null,
    sliceNodes:prevRt&&prevRt.sliceNodes?prevRt.sliceNodes:
      Realtime.FIRST_SLICE_NODES};
  // Immediate display (2026-12-21): never a blank 分析中 for seconds.
  // Seed from the previous line if the played move follows it, else
  // from position records (any budget, incl. 制限なし). The search
  // then refines this instead of starting from nothing on screen.
  const played=state.moves[state.moves.length-1];
  const seed=(prevRt&&prevRt.movesLen===state.moves.length-1)?
    Realtime.seedFromPrevious(prevRt,played):null;
  if(seed&&(seed.pv.length||seed.eval)){
    rt.pv=seed.pv; rt.eval=seed.eval; rt.depth=seed.depth;
    rt.seededFromLine=true;
  } else {
    const cached=cachedSearchResult(state.moves,0);
    const entry=cached?{search:cached.search}:
      (typeof anaCache!=='undefined'?
        anaCache.get(anaKey(rt.movesLen,
          Realtime.isUnlimited(rt.budgetValue)?0:
            Realtime.budgetNodes(rt.budgetValue))):null);
    if(entry&&entry.search&&entry.search.bestEval){
      rt.pv=entry.search.bestPv||[]; rt.eval=entry.search.bestEval;
      rt.candidates=entry.search.candidates||[];
      rt.depth=entry.search.depth; rt.seededFromCache=true;
    }
  }
  draw(); syncRealtimeUI();
  if(!rtPaused) startRealtimeSearch();
  syncRealtimeUI();
}
function onRealtimeProgress(line){
  if(!rt||!pending||pending.rtKey!==rt.key) return;
  const hadEval=!!rt.eval, hadPv=!!(rt.pv&&rt.pv.length);
  // Extension searches report the continuation position, not this one:
  // their BESTLINE/EVAL would replace the displayed line (e.g. -M22 with
  // only the continuation's 11 stones) and must be ignored. Only the
  // node count is taken, as progress proof that it is not stuck.
  if(pending.rtExtend||rt.extending){
    const mm=/^INFO TOTALNODES (\d+)/.exec(line);
    if(mm){ rt.extendNodes=+mm[1];
      if(!rt._extUiAt||Date.now()-rt._extUiAt>500){
        rt._extUiAt=Date.now(); syncRealtimeUI(); } }
    return;
  }
  let m=/^INFO PV (\d+)$/.exec(line);
  if(m){ pending.rtPvIdx=+m[1]; return; }
  // MultiPV blocks: only block 0 is the best line; other blocks would
  // make the overlay jump between candidates.
  if(pending.rtPvIdx===0){
    m=/^INFO BESTLINE\s+(.+)$/.exec(line);
    if(m){ const pv=m[1].trim().split(/\s+/).map(s=>{
        const q=/(\d+),(\d+)/.exec(s); return q?{x:+q[1],y:+q[2]}:null;
      }).filter(Boolean);
      // Once a mate bound is shown, a progress line replaces the
      // shown line only if it is a complete win within the bound
      // (shorter, or the shown line is not complete yet); provisional
      // lines otherwise repaint the whole board mid-chunk.
      const boundEv=effectiveRtEval();
      const boundMate=boundEv&&
        (boundEv.kind==='mate'||boundEv.kind==='mated');
      const shorterWin=boundMate&&pvEndsInWin(rt.movesLen,pv)&&
        pv.length<=boundEv.plies&&
        (pv.length<boundEv.plies||!pvEndsInWin(rt.movesLen,rt.pv));
      const pvBetter=Realtime.mergeProgress(
        {depth:rt.depth,pv:rt.pv,eval:rt.eval},
        {depth:pending.rtChunkDepth||0,pv}).replaced;
      if(pv.length&&pvBetter&&(!boundMate||shorterWin||!rt.pv.length)&&
         !(rt.extendedSig&&Realtime.isPrefix(pv,rt.pv))){
        rt.pv=pv; rt.extendedSig=null; rt.extendNote='';
        tightenRtBound();
      } }
    m=/^INFO EVAL (\S+)/.exec(line);
    if(m){ const ev=Analysis.parseEvalToken(m[1]);
      const boundEv=effectiveRtEval();
      const boundMate=boundEv&&
        (boundEv.kind==='mate'||boundEv.kind==='mated');
      const evBetter=!rt.eval||(pending.rtChunkDepth||0)>=(rt.depth||0);
      // A shown mate bound only shrinks: progress evals that are
      // looser (or non-mate) never replace it.
      if(evBetter&&(!boundMate||(ev&&(ev.kind==='mate'||ev.kind==='mated')&&
         ev.plies<boundEv.plies))){
        if(ev&&boundEv&&ev.plies<boundEv.plies){
          rt.extendNote=''; rt.extendedSig=null;
          rt.reconstructFailedSig=null; }
        rt.eval=ev; } }
  }
  m=/^INFO DEPTH (\d+)/.exec(line);
  if(m){ pending.rtChunkDepth=+m[1];
    rt.depth=Realtime.mergeProgress({depth:rt.depth},{depth:+m[1]}).depth; }
  m=/^INFO TOTALNODES (\d+)/.exec(line);
  if(m) rt.nodes=Realtime.mergeProgress(
    {nodes:rt.nodes,spentNodes:rt.spentNodes||0},{chunkNodes:+m[1]}).nodes;
  if(rt.pv&&rt.pv.length) noteRtCarry();
  // First progress paints at once; later lines at most every 100ms
  // (canvas redraw per INFO line only adds jank).
  const nowMs=Date.now();
  if(!hadEval&&rt.eval||!hadPv&&rt.pv&&rt.pv.length||
     !rt._uiAt||nowMs-rt._uiAt>=100){ rt._uiAt=nowMs;
    draw(); syncRealtimeUI(); }
  // A proven mate with a truncated PV (e.g. -M22 but only 11 stones)
  // must not stay on screen while the search runs on: stop the search
  // and extend the line to the five completion instead. This applies
  // to every budget, not only 制限なし (which never completes).
  // A mate claim during a slice does not cancel anything: the
  // slice finishes (bounded), then extension runs on the same
  // live worker with the transposition table intact. Cancelling
  // here used to terminate the worker and destroy exactly the
  // record that proved the mate.
}
if($('rtToggle')) $('rtToggle').onclick=()=>{
  rtOn=!rtOn;
  try{ localStorage.setItem('gomoku-rt-on',rtOn?'1':'0'); }catch(e){}
  if(!rtOn){ cancelRealtimeSearch(); rt=null; rtPaused=false; }
  statusMsg=rtOn?'リアルタイム分析を入れた（人間同士の対局で、読み筋を盤に半透明で出す）'
    :'リアルタイム分析を切った';
  render();
};
function rtBudgetChanged(){
  if($('rtBudget')&&!Realtime.isUnlimited(rtBudgetValue()))
    $('rtBudget').value=Realtime.budgetNodes(rtBudgetValue());
  try{ localStorage.setItem('gomoku-rt-budget',rtBudgetValue()); }catch(e){}
  statusMsg='リアルタイム分析の探索局面数を'+
    (Realtime.isUnlimited(rtBudgetValue())?'制限なしにした。手が進むか一時停止するまで調べ続ける'
      :(Realtime.budgetNodes(rtBudgetValue())/10000)+'万局面にした');
  render(); // key change restarts analysis at the new budget
}
if($('rtBudget')) $('rtBudget').onchange=rtBudgetChanged;
if($('rtUnlimited')) $('rtUnlimited').onchange=rtBudgetChanged;
if($('rtDisplay')) $('rtDisplay').onchange=()=>{
  try{ localStorage.setItem('gomoku-rt-display',rtDisplayMode()); }catch(e){}
  statusMsg='リアルタイム分析の表示を'+
    ({off:'表示offにした（分析は続く）',next:'次の一手だけにした',
      max:'max（読み筋全部）にした'})[rtDisplayMode()];
  draw(); syncRealtimeUI(); renderStatus();
};
if($('rtPause')) $('rtPause').onclick=()=>{
  if(!rtOn) return;
  if(rtPaused){
    rtPaused=false;
    // after an unlimited mate was extended, resume searches again
    if(rt&&rt.done&&Realtime.isUnlimited(rt.budgetValue)) rt.done=false;
    statusMsg='リアルタイム分析を再開した';
    render(); // maybeRealtime restarts the search for this position
  } else {
    rtPaused=true;
    cancelRealtimeSearch(); // overlay stays as it is
    statusMsg='リアルタイム分析を一時停止した。読み筋はそのまま出す';
    draw(); syncRealtimeUI(); renderStatus();
  }
};

// ---- Move analysis (Phase 5) ----
let analyzing=false, anaStopFlag=false, replay=null, anaSelected=null;
let viewUpTo=null; // 5.4: board shows position after this many moves (null=latest)
// 9.1: kifu paired rows, grade symbols (普通 is unmarked), mistake filter,
// fixed-height scroll area with fullscreen overlay on demand.
const GRADE_SYMBOL={'最善手':'◎','好手':'◯','普通':'','疑問手':'？','悪手':'✕','敗着':'✕✕'};
const GRADE_CLASS={'最善手':'g-best','好手':'g-good','普通':'g-normal','疑問手':'g-dubious','悪手':'g-bad','敗着':'g-blunder'};
let kifuFilterMistakes=false, kifuFullscreen=false, kifuScrollKey='';
let kifuJustTapped=null; // move index whose tap animation plays once
let kifuPageY=null; // page position before fullscreen, restored on close
// 9.2: a kifu tap must never move the page. Rebuilding the list drops
// the focused button and expands the detail area; some browsers then
// jump the page a frame or two later (reported on iPhone), so restore
// the exact position synchronously and again over the next frames.
function keepPageScroll(fn){
  const y=(typeof window!=='undefined'&&window.scrollY)||0;
  const out=fn();
  const restore=()=>{ if(typeof window!=='undefined'&&window.scrollTo&&
    window.scrollY!==y) window.scrollTo(0,y); };
  restore();
  if(typeof requestAnimationFrame==='function') requestAnimationFrame(restore);
  setTimeout(restore,60); setTimeout(restore,250);
  return out;
}
function setKifuFullscreen(on){
  if(on&&!kifuFullscreen)
    kifuPageY=(typeof window!=='undefined'&&window.scrollY)||0;
  kifuFullscreen=!!on;
  const panel=$('kifuPanel');
  if(panel&&panel.classList) panel.classList.toggle('fullscreen',kifuFullscreen);
  const fb=$('kifuFullscreen');
  if(fb) fb.textContent=kifuFullscreen?'全画面を閉じる':'棋譜を全画面で見る';
  if(document.body&&document.body.style) document.body.style.overflow=kifuFullscreen?'hidden':'';
  kifuScrollKey=''; // re-follow selection in the new size
  renderAnalysis();
  if(!kifuFullscreen&&kifuPageY!=null){ // back to where the page was
    const y=kifuPageY; kifuPageY=null;
    const restore=()=>{ if(typeof window!=='undefined'&&window.scrollTo&&
      window.scrollY!==y) window.scrollTo(0,y); };
    restore();
    if(typeof requestAnimationFrame==='function') requestAnimationFrame(restore);
    setTimeout(restore,60); setTimeout(restore,250);
  }
}
if($('kifuFilter')) $('kifuFilter').onclick=()=>keepPageScroll(()=>{
  kifuFilterMistakes=!kifuFilterMistakes;
  $('kifuFilter').setAttribute&&$('kifuFilter').setAttribute('aria-pressed',String(kifuFilterMistakes));
  kifuScrollKey=''; renderAnalysis(); });
if($('kifuFullscreen')) $('kifuFullscreen').onclick=()=>setKifuFullscreen(!kifuFullscreen);
if($('kifuClose')) $('kifuClose').onclick=()=>setKifuFullscreen(false);
if(typeof document!=='undefined'&&document.addEventListener)
  document.addEventListener('keydown',e=>{ if(e.key==='Escape'&&kifuFullscreen) setKifuFullscreen(false); });
// 9/5.4: never scroll on move/replay clicks while the board is visible
// (sticky board); smooth scrollIntoView made the board rattle up/down.
// Only if the board is entirely off-screen, jump instantly to fixed offset.
function scrollBoardIntoView(){ const cv=$('board'); if(!cv||!cv.getBoundingClientRect) return;
  const r=cv.getBoundingClientRect();
  if(r.bottom>0&&r.top<window.innerHeight) return; // visible: zero scroll
  window.scrollTo(0,(window.scrollY||0)+r.top-8); }
let anaLevel='beginner'; // 6.1 explanation level
try{ const lv=localStorage.getItem('gomoku-ana-level');
  if(lv==='advanced'||lv==='beginner') anaLevel=lv; }catch(e){}
let anaCache=new Map(); // positionKey -> {search,wallMs,budget,researched?}
const ANA_STORE_KEY='gomoku-analysis-v1';
let anaCacheDirty=false, anaSaveTimer=null;
function flushAnaCache(){ if(!anaCacheDirty) return; anaCacheDirty=false;
  if(anaSaveTimer){ clearTimeout(anaSaveTimer); anaSaveTimer=null; }
  try{ localStorage.setItem(ANA_STORE_KEY,
    Analysis.serializeCache(anaCache)); }catch(e){} }
function saveAnaCache(){ anaCacheDirty=true;
  if(anaSaveTimer) return;
  anaSaveTimer=setTimeout(()=>{ anaSaveTimer=null; flushAnaCache(); },10000); }
function loadAnaCache(){ try{ anaCache=Analysis.deserializeCache(
  localStorage.getItem(ANA_STORE_KEY)); }catch(e){ anaCache=new Map(); } }
function clearAnaCache(){ anaCache=new Map();
  try{ localStorage.removeItem(ANA_STORE_KEY); }catch(e){} }
// 5: analysis budget is freely settable (numeric, persisted, default
// 50万, min 1000, no upper cap). Used for both whole-kifu and
// single-position analysis; saved-analysis keys include the budget.
function anaBudgetValue(){ const el=$('anaBudget');
  const v=el?Math.floor(+el.value):NaN;
  return (isFinite(v)&&v>=1000)?v:500000; }
function fmtBudget(v){ return v%10000===0?(v/10000)+'万':v.toLocaleString('en-US'); }
function updateAnaBudgetLabel(){ const b=$('anaAll');
  if(b) b.textContent='最初から（'+fmtBudget(anaBudgetValue())+'/手）'; }
(function initAnaBudget(){ const el=$('anaBudget'); if(!el) return;
  try{ const saved=+localStorage.getItem('gomoku-ana-budget');
    if(isFinite(saved)&&saved>=1000) el.value=String(Math.floor(saved)); }catch(e){}
  if(!el.value) el.value='500000';
  updateAnaBudgetLabel();
  el.oninput=updateAnaBudgetLabel;
  el.onchange=()=>{ el.value=String(anaBudgetValue());
    try{ localStorage.setItem('gomoku-ana-budget',el.value); }catch(e){}
    updateAnaBudgetLabel(); renderAnalysis(); };
})();
function anaKey(prefixLen,budget){ return Analysis.positionKey(state.rule,state.moves,prefixLen,budget); }
function engineAnalyze(prefixLen,budget){ return engineAnalyzeMoves(state.moves.slice(0,prefixLen),budget); }
function engineAnalyzeMoves(moves,budget,kind,rule,timeoutMs,opts){
  return new Promise(resolve=>{
    const prefixLen=moves.length;
    const color=prefixLen%2===0?Rules.BLACK:Rules.WHITE;
    const own=[],opp=[];
    moves.forEach((m,i)=>{
      ((i%2===0?Rules.BLACK:Rules.WHITE)===color?own:opp).push([m.x,m.y]); });
    const id=++searchSeq;
    pending={id,resolve,kind:kind||'analyze'};
    // Watchdog: the worker search is synchronous and cannot be
    // interrupted by message; only terminate+reload stops it. Without
    // this a single huge extension search hangs the UI silently.
    if(timeoutMs!=null&&isFinite(timeoutMs)){
      setTimeout(()=>{
        if(pending&&pending.id===id){
          pending=null; worker.terminate(); startWorker();
          resolve({interrupted:true,timeout:true,lines:[]});
        }
      },Math.max(0,timeoutMs));
    }
    worker.postMessage({type:'analyze',id,rule:(rule||state.rule)==='renju'?4:0,
      nodes:budget,own,opp,
      startDepth:opts&&opts.startDepth,maxDepth:opts&&opts.maxDepth});
  });
}
// One analysis search that does not stop at the first mate: while
// budget remains and the mate is not already minimal, further chunks
// (deeper start_depth, same live worker/TT) look for a faster mate.
// The tightest mate record is kept; display never regresses.
async function analyzeMovesMateRefining(moves,budget,kind,rule,shouldContinue){
  let spent=0,depth=0,best=null,wallMs=0;
  // History: an own record in this orientation means the table
  // already holds that work; start at its depth and search the
  // budget on top instead of re-deriving the same result.
  const hist=cachedSearchResult(moves,0);
  const histBudget=(hist&&hist.historyMatch)?
    (hist.historyBudget||0):0;
  const histDepth=histBudget&&hist.search.depth?hist.search.depth:1;
  while(true){
    const chunk=Math.max(0,budget-spent);
    if(chunk<=0) break;
    const startDepth=best?Math.min(99,depth+1):histDepth;
    const r=await engineAnalyzeMoves(moves,chunk,kind,rule,null,{startDepth});
    if(r.interrupted) return best?{search:best,wallMs,spent,interrupted:true}:null;
    wallMs+=r.wallMs||0;
    const search=Analysis.parseSearch(r.lines||[]);
    spent+=search.totalNodes||chunk;
    if(search.depth!=null) depth=Math.max(depth,search.depth);
    const be=best&&best.bestEval, ne=search.bestEval;
    const bMate=be&&(be.kind==='mate'||be.kind==='mated');
    const nMate=ne&&(ne.kind==='mate'||ne.kind==='mated');
    // A completed winning line proves its length: a later chunk
    // looser than that line must not replace it (mate number would
    // grow, same shape as the realtime display bug).
    const bWinLen=best&&best.bestPv&&best.bestPv.length&&
      pvEndsInWin(moves.length,best.bestPv)?best.bestPv.length:null;
    const bBound=bMate?Math.min(be.plies,
      bWinLen==null?Infinity:bWinLen):null;
    if(!best||!bMate||(nMate&&ne.plies<bBound)) best=search;
    else if(bWinLen!=null&&be.plies>bWinLen)
      best={...best,bestEval:{kind:be.kind,plies:bWinLen,
        text:(be.kind==='mate'?'+M':'-M')+bWinLen}};
    best={...best,depth,totalNodes:spent};
    cacheSearchResult(moves,best,histBudget+budget);
    const ev=best.bestEval;
    const pvWin=best.bestPv&&best.bestPv.length&&
      pvEndsInWin(moves.length,best.bestPv);
    if(!Realtime.shouldRefineMate({evalObj:ev,
        pvLength:pvWin?best.bestPv.length:null,depth,spent,budget,
        unlimited:false})) break;
    if(shouldContinue&&!shouldContinue()) break;
  }
  return best?{search:best,wallMs,spent}:null;
}
async function analyzePosition(prefixLen,budget){
  if(pending&&pending.kind==='ponder') cancelPonder();
  const key=anaKey(prefixLen,budget);
  if(anaCache.has(key)){
    const entry=anaCache.get(key);
    const ev=entry.search.bestEval;
    // A saved mate found with budget to spare is refined, not just reused.
    if(!Realtime.shouldRefineMate({evalObj:ev,pvLength:null,
        depth:entry.search.depth,spent:entry.search.totalNodes||0,
        budget,unlimited:false})) return entry;
  }
  const moves=state.moves.slice(0,prefixLen);
  const out=await analyzeMovesMateRefining(moves,budget,'analyze',null,
    ()=>!anaStopFlag);
  if(!out) return null;
  const entry={search:out.search,wallMs:out.wallMs,budget};
  anaCache.set(key,entry); saveAnaCache();
  return entry;
}
// grade for move index i (0-based), using searches before/after at given budget
function moveGrade(i,budget){
  if(Game.isOpeningMove(state,i)) return null; // 7.3: opening excluded
  const before=anaCache.get(anaKey(i,budget));
  const after=anaCache.get(anaKey(i+1,budget));
  if(!before||!after) return null;
  // Mate bounds must agree across consecutive analysed positions:
  // cap this position's bound by the previous position's proven
  // bound-1, and the actual move's bound by this position's bound.
  let bestEval=before.search.bestEval;
  if(i>0){
    const prev=anaCache.get(anaKey(i-1,budget));
    const prevEv=prev&&prev.search.bestEval;
    if(prevEv&&(prevEv.kind==='mate'||prevEv.kind==='mated')){
      const carried=Analysis.carryMateBound({moves:state.moves.slice(0,i-1),
        winnerBlack:Analysis.mateWinnerBlack(prevEv,i-1),bound:prevEv.plies,
        pvFirst:(prev.search.bestPv&&prev.search.bestPv.length<=prevEv.plies)?
          prev.search.bestPv[0]:null},
        state.moves.slice(0,i));
      if(carried!=null) bestEval=Analysis.effectiveMateEval(bestEval,i,
        {winnerBlack:Analysis.mateWinnerBlack(prevEv,i-1),bound:carried},
        before.search.bestPv,pvEndsInWin(i,before.search.bestPv||[]));
    }
  }
  let actualEval=Analysis.negate(after.search.bestEval);
  if(bestEval&&(bestEval.kind==='mate'||bestEval.kind==='mated')){
    const moverBlack=i%2===0;
    const winnerBlack=Analysis.mateWinnerBlack(bestEval,i);
    if(moverBlack!==winnerBlack||
        (before.search.bestPv&&state.moves[i].x===before.search.bestPv[0].x&&
         state.moves[i].y===before.search.bestPv[0].y))
      actualEval=Analysis.capMateEval(actualEval,bestEval.plies);
  }
  const g=Analysis.gradeMove({actualMove:state.moves[i],bestMove:before.search.bestMove,
    bestEval,actualEval,
    nodesUsed:before.search.totalNodes,nodeBudget:budget});
  return {...g,before,after,actualEval,bestEval};
}
function evalText(ev){ return Analysis.evalText(ev); }

// 5.5: candidate display. MultiPV evals mix depths -> label as 目安 with depth.
// After single-position analysis, top candidates are re-searched at equal
// budget each, so their evals are same-condition comparisons.
function candidateLine(entry,base){
  const s=entry.search;
  const fmt=c=>Rules.coordName(c.move.x,c.move.y)+' '+
    evalText(base==null?c.eval:Analysis.mateDisplayState(c.eval,c.pv,
      !!(c.pv&&c.pv.length&&pvEndsInWin(base,c.pv))).eval)+
    (c.depth!=null?'（深さ'+c.depth+'）':'');
  if(entry.researched&&entry.researched.results.length){
    const merged=Analysis.mergeResearched(s.candidates,entry.researched.results);
    return '他の候補（再探索：各'+fmtBudget(entry.researched.perBudget)+'局面）：'+merged.map(fmt).join('、');
  }
  return '他の候補（評価は目安。候補ごとに探索の深さが異なる）：'+
    s.candidates.map(fmt).join('、');
}
async function researchCandidates(prefixLen,budget){
  const entry=anaCache.get(anaKey(prefixLen,budget));
  if(!entry) return;
  const perBudget=budget; // same 解析局面数 per candidate, no hidden cap
  const targets=entry.search.candidates.slice(0,5).map(c=>c.move);
  if(prefixLen<state.moves.length){ const am=state.moves[prefixLen];
    if(!targets.some(m=>m.x===am.x&&m.y===am.y)) targets.push(am); }
  const results=[];
  for(let k=0;k<targets.length;k++){
    if(anaStopFlag) break;
    $('anaProgress').textContent='他の候補を再探索中：'+(k+1)+'／'+targets.length+
      '手（各'+(perBudget/10000)+'万局面）…';
    const moves=state.moves.slice(0,prefixLen).concat([targets[k]]);
    const out=await analyzeMovesMateRefining(moves,perBudget,'analyze',null,
      ()=>!anaStopFlag);
    if(!out) break;
    const search=out.search;
    results.push({move:targets[k],eval:Analysis.negate(search.bestEval),
      depth:search.depth,pv:[targets[k]].concat(search.bestPv||[])});
  }
  if(results.length){ entry.researched={perBudget,results}; saveAnaCache(); }
}
function renderAnalysis(){
  const list=$('anaList'); if(!list||!state) return;
  if(replay&&replay.base>state.moves.length){ replay=null; $('replayCtl').style.display='none'; }
  if(anaSelected!=null&&anaSelected>=state.moves.length) anaSelected=null;
  const prevListScroll=list.scrollTop||0; // rebuilding must not move the list
  list.innerHTML='';
  const isMistake=g=>!!g&&['疑問手','悪手','敗着'].includes(g.grade);
  let shown=0, followBtn=null;
  for(let r=0;r*2<state.moves.length;r++){
    const idx=[r*2,r*2+1].filter(i=>i<state.moves.length);
    const grades=idx.map(i=>Game.isOpeningMove(state,i)?null:moveGrade(i,anaBudgetValue()));
    if(kifuFilterMistakes&&!grades.some(isMistake)) continue;
    shown++;
    const row=document.createElement('div'); row.className='kifuRow';
    const num=document.createElement('span'); num.className='kifuNum';
    num.textContent=String(r+1)+'.'; row.appendChild(num);
    idx.forEach((i,k)=>{
      const m=state.moves[i], g=grades[k], opening=Game.isOpeningMove(state,i);
      const b=document.createElement('button');
      const sym=opening?'':(g?GRADE_SYMBOL[g.grade]||'':'');
      b.textContent=Rules.coordName(m.x,m.y);
      if(sym){ const s=document.createElement('span'); s.className='sym';
        s.textContent=sym; b.appendChild(s); }
      if(b.setAttribute) b.setAttribute('aria-label',
        (i+1)+'手目 '+(i%2===0?'黒':'白')+' '+Rules.coordName(m.x,m.y)+
        (opening?' 公式開局':(g?' '+g.grade:'')));
      b.className='moveBtn'+(opening?' opening':'')+
        (!opening&&g&&GRADE_CLASS[g.grade]?' '+GRADE_CLASS[g.grade]:'')+
        (anaSelected===i?' selected':'')+
        (anaSelected===i&&kifuJustTapped===i?' justTapped':'');
      b.onclick=()=>keepPageScroll(()=>{
        anaSelected=i; viewUpTo=i+1; replay=null; kifuJustTapped=i;
        $('replayCtl').style.display='none'; render();
        // Keep focus on the rebuilt selected button without scrolling
        // to it (dropping focus is what lets some browsers jump).
        const sel=document.querySelector&&
          document.querySelector('#anaList button.selected');
        if(sel&&sel.focus) try{ sel.focus({preventScroll:true}); }catch(e){}
      });
      row.appendChild(b);
      if(anaSelected===i||anaSelected==null) followBtn=b;
    });
    if(idx.length===1){ const sp=document.createElement('span'); row.appendChild(sp); }
    list.appendChild(row);
  }
  if(kifuFilterMistakes&&shown===0){
    const d=document.createElement('div'); d.className='kifuEmpty';
    d.textContent='疑問手以下の手はない（分析が済んでいない手は出ない）。';
    list.appendChild(d);
  }
  kifuJustTapped=null; // the tap animation plays on this rebuild only
  // Keep the list where it was. Follow the selected (or latest) move
  // only when it changes AND it is outside the visible part: a tapped
  // move is by definition visible, so tapping must never move the list.
  // (offsetTop is relative to the offset parent, not the list -- using
  // it directly scrolled the list far past the tapped move.)
  list.scrollTop=prevListScroll;
  const scrollKey=state.moves.length+'/'+anaSelected+'/'+kifuFilterMistakes+'/'+kifuFullscreen;
  if(followBtn&&scrollKey!==kifuScrollKey){
    kifuScrollKey=scrollKey;
    if(followBtn.getBoundingClientRect&&list.getBoundingClientRect){
      const lr=list.getBoundingClientRect(), br=followBtn.getBoundingClientRect();
      if(br.top<lr.top||br.bottom>lr.bottom)
        list.scrollTop=Math.max(0,list.scrollTop+(br.top-lr.top)-
          (list.clientHeight-br.height)/2);
    }
  }
  if(typeof recordAnalysedGame==='function') recordAnalysedGame();
  const det=$('anaDetail');
  if(anaSelected==null||anaSelected>=state.moves.length){ det.textContent=''; return; }
  const i=anaSelected, m=state.moves[i];
  if(Game.isOpeningMove(state,i)){
    det.textContent=(i+1)+'手目 '+(i%2===0?'黒':'白')+' '+Rules.coordName(m.x,m.y)+
      '：公式開局の手。分析の対象外。';
    return;
  }
  const g=moveGrade(i,anaBudgetValue());
  if(!g){ det.textContent=(i+1)+'手目 '+(i%2===0?'黒':'白')+' '+Rules.coordName(m.x,m.y)+
    '：未分析。「最初から」または「この手のみ」を実行する。'; return; }
  const s=g.before.search;
  // 6.1 explanation: rule-based, from engine result + board patterns only
  const candForExplain=(g.before.researched&&g.before.researched.results.length)?
    Analysis.mergeResearched(s.candidates,g.before.researched.results):s.candidates;
  const extKey=i+'|'+((g.bestEval||s.bestEval)&&
    (g.bestEval||s.bestEval).plies)+'|'+
    (s.bestPv||[]).map(p=>p.x+','+p.y).join(';');
  const bestPvRaw=(typeof pvExtendCache!=='undefined'&&pvExtendCache.get(extKey))||s.bestPv;
  const bestMate=Analysis.mateDisplayState(g.bestEval||s.bestEval,bestPvRaw,
    !!(bestPvRaw&&bestPvRaw.length&&pvEndsInWin(i,bestPvRaw)));
  const bestPvShown=bestMate.pv;
  const bestPvNote=bestMate.state==='line-incomplete'?
    ' …（続きは再生で最後まで調べる）':
    bestMate.state==='bound-shorter-than-line'?' …（'+bestMate.note+'）':'';
  const actualPvRaw=[m].concat(g.after.search.bestPv||[]);
  const actualPvCached=(typeof pvExtendCache!=='undefined'&&
    pvExtendCache.get(i+'|'+(g.actualEval&&g.actualEval.plies)+'|'+
      actualPvRaw.map(p=>p.x+','+p.y).join(';')))||actualPvRaw;
  const actualMate=Analysis.mateDisplayState(g.actualEval,actualPvCached,
    !!(actualPvCached.length&&pvEndsInWin(i,actualPvCached)));
  const actualPvShown=actualMate.pv;
  const bestEvalShown=bestMate.eval;
  const actualEvalShown=actualMate.eval;
  const expl=Explain.explainMove({rule:state.rule,moves:state.moves.slice(0,i),
    moveIndex:i,actualMove:m,bestMove:s.bestMove,bestEval:bestEvalShown,
    actualEval:actualEvalShown,grade:g.grade,loss:g.loss,reason:g.reason,
    provisional:g.provisional,candidates:candForExplain,bestPv:bestPvShown,
    opponentReply:g.after.search.bestMove,
    opponentPv:actualMate.state==='bound-shorter-than-line'?[]:g.after.search.bestPv,
    depth:s.depth,budget:g.before.budget});
  const header=(i+1)+'手目 '+(i%2===0?'黒':'白')+' '+Rules.coordName(m.x,m.y)+'：'+g.grade+
      (g.provisional?'（暫定）':'')+(g.reason?'　'+g.reason:'');
  let lines;
  if(anaLevel==='beginner'){
    lines=[header,'解説（初心者向け）'].concat(expl.beginner);
  } else {
    lines=[header,
    '最善手：'+(s.bestMove?Rules.coordName(s.bestMove.x,s.bestMove.y):'?')+
      '　評価値（着手側視点）：最善 '+evalText(bestEvalShown)+'／実際 '+evalText(actualEvalShown)+
      '　差 '+(g.loss==null?'?':g.loss),
    candidateLine(g.before,i),
    '最善手の読み筋：'+(bestPvShown?bestPvShown.map(p=>Rules.coordName(p.x,p.y)).join(' '):'')+bestPvNote,
    '実際の着手への相手の最善応手：'+(g.after.search.bestMove?
      Rules.coordName(g.after.search.bestMove.x,g.after.search.bestMove.y):'（対局終了）'),
    '解説（上級者向け）'].concat(expl.advanced);
  }
  det.textContent=lines.join('\n');
  const rb=document.createElement('div');
  const b1=document.createElement('button'); b1.textContent='最善手の読み筋を再生';
  b1.onclick=async()=>{ const pv=await maybeExtendPv(i,bestPvRaw||[],bestEvalShown);
    renderAnalysis(); startReplay(i,pv); };
  const b2=document.createElement('button'); b2.textContent='実際の着手の後の読み筋を再生';
  b2.onclick=async()=>{ const pv=await maybeExtendPv(i,actualPvCached,actualEvalShown);
    renderAnalysis(); startReplay(i,pv); };
  rb.appendChild(b1); rb.appendChild(b2);
  if(typeof Learning!=='undefined'){
    if(Learning.isMistakeGrade(g.grade)){
      const b3=document.createElement('button'); b3.textContent='この局面から打ち直す';
      b3.onclick=()=>startPracticeFromMove(i); rb.appendChild(b3);
    }
    const b4=document.createElement('button'); b4.textContent='この局面を保存';
    b4.onclick=()=>keepPageScroll(()=>savePositionAt(i)); rb.appendChild(b4);
    const b5=document.createElement('button'); b5.textContent='最善手を当てる';
    b5.onclick=()=>startQuiz([{rule:state.rule,moves:state.moves.slice(0,i),
      actualMove:m,bestMove:s.bestMove,bestEval:s.bestEval,
      candidates:s.candidates,grade:g.grade,
      label:'この対局 '+(i+1)+'手目の前（'+g.grade+'）'}]);
    rb.appendChild(b5);
  }
  det.appendChild(rb);
}

// 5.4: engine PV is truncated; when a mate within N is claimed, extend the
// line by searching each following position until the win, so replay shows
// the whole line. Extension searches use a small budget (mate positions
// stop early); progress is shown in the analysis progress line.
const pvExtendCache=new Map();
function pvEndsInWin(base,pv){
  const moves=state.moves.slice(0,base).concat(pv);
  if(!moves.length) return false;
  const last=moves[moves.length-1];
  const board=Rules.boardFromMoves(moves.slice(0,-1));
  const color=(moves.length-1)%2===0?Rules.BLACK:Rules.WHITE;
  return Rules.evaluateMove(board,last.x,last.y,color,state.rule).win;
}
async function maybeExtendPv(base,pv,evalObj){
  if(!evalObj||(evalObj.kind!=='mate'&&evalObj.kind!=='mated')) return pv;
  const mate=Analysis.mateDisplayState(evalObj,pv,
    !!(pv&&pv.length&&pvEndsInWin(base,pv)));
  if(mate.state==='consistent') return pv;
  const key=base+'|'+evalObj.plies+'|'+pv.map(m=>m.x+','+m.y).join(';');
  if(pvExtendCache.has(key)) return pvExtendCache.get(key);
  if(analyzing||pending||!workerReady) return pv;
  analyzing=true;
  const extStart=Date.now(), deadline=extStart+extDeadlineMs;
  let extTimedOut=false;
  try{
    const runExtend=(startPv,reconstruct)=>Analysis.extendPv({
      pv:startPv, matePlies:evalObj.plies, mateKind:evalObj.kind,
      reconstruct:!!reconstruct,
      isWin:p=>pvEndsInWin(base,p),
      searchBest:async cur=>{
        $('anaProgress').textContent=(reconstruct?
          '最速の読み筋を調べ直している（':'読み筋の続きを調べている（')+
          cur.length+'手目まで、'+
          Math.round((Date.now()-extStart)/1000)+'秒）…';
        const moves=state.moves.slice(0,base).concat(cur);
        const winnerMover=(evalObj.kind==='mate')===(cur.length%2===0);
        const r=await extensionCandidates(moves,evalObj.plies-cur.length,
          winnerMover,null,null,deadline,null,{reconstruct:!!reconstruct});
        if(r&&r.timeout){ extTimedOut=true; return null; }
        return r;
      }});
    let extended=mate.state==='bound-shorter-than-line'?
      await runExtend([],true):await runExtend(pv);
    // Reconstruction exhausted/timeout returns no winning line:
    // fall back to the known longer line, shown honestly as not
    // fastest, instead of replaying a partial line.
    if(!pvEndsInWin(base,extended)&&pvEndsInWin(base,pv)) extended=pv;
    if(pvEndsInWin(base,extended)&&extended.length>evalObj.plies&&
       pvEndsInWin(base,pv)&&pv.length<extended.length) extended=pv;
    // Cache only a line that reaches five within the bound; caching
    // a failed reconstruction would block every later retry even
    // after more computation has been recorded.
    if(!extTimedOut&&pvEndsInWin(base,extended)&&
       extended.length<=evalObj.plies) pvExtendCache.set(key,extended);
    $('anaProgress').textContent=pvEndsInWin(base,extended)?
      (extended.length>evalObj.plies?
        '最速の読み筋は再構成できなかった（勝ちは'+evalObj.plies+
          '手以内。再生する勝ち筋は'+extended.length+'手で最速ではない）。':
        '読み筋を最後まで調べた（'+extended.length+'手）。'):
      extTimedOut?
        '読み筋は'+extended.length+'手まで（続き調べは'+
          Math.round((Date.now()-extStart)/1000)+'秒で打ち切り）。':
        '読み筋は'+extended.length+'手まで（続きを調べ切れなかった）。';
    return extended;
  } finally { analyzing=false; }
}
function startReplay(base,moves){
  if(!moves.length) return;
  replay=BoardView.startReplay(base,moves); // first PV move shown at once
  $('replayCtl').style.display=''; updateReplay(); scrollBoardIntoView();
}
function updateReplay(){
  $('replayInfo').textContent='読み筋 '+replay.idx+'/'+replay.moves.length+'手'+
    (replay.idx>0?'（'+Rules.coordName(replay.moves[replay.idx-1].x,replay.moves[replay.idx-1].y)+'）':'');
  draw();
}
$('replayFwd').onclick=()=>{ if(replay&&replay.idx<replay.moves.length){replay.idx++;updateReplay();} };
$('replayBack').onclick=()=>{ if(replay&&replay.idx>0){replay.idx--;updateReplay();} };
$('replayExit').onclick=()=>{ replay=null; $('replayCtl').style.display='none'; viewUpTo=(anaSelected!=null?anaSelected+1:null); render(); };
async function runWholeAnalysis(){
  if(analyzing||pending) return;
  if(!workerReady){ $('anaProgress').textContent='エンジン再読み込み中。準備ができたら自動で再開する…';
    const iv=setInterval(()=>{ if(workerReady){clearInterval(iv);runWholeAnalysis();} },300); return; }
  analyzing=true; anaStopFlag=false;
  const budget=anaBudgetValue(); // fixed for this run even if edited midway
  $('anaStop').style.display=''; $('anaResume').style.display='none';
  const startPos=state.opening==='taraguchi'?Math.min(6,state.moves.length):0;
  // Grading N moves needs N+1 positions (before each move, plus the
  // position after the last move). Show both counts so the total is
  // not mistaken for the number of moves (20 moves = 21 positions).
  const totalMoves=Math.max(0,state.moves.length-startPos);
  const total=totalMoves+1; let done=0,reused=0;
  const openingNote=startPos>0?'（公式開局の'+startPos+'手は除く）':'';
  for(let i=startPos;i<state.moves.length+1;i++){
    if(anaStopFlag||pageHidden()) break; // hidden: stop, resume button stays
    if(anaCache.has(anaKey(i,budget))){ done++; reused++; continue; }
    $('anaProgress').textContent='分析中：'+Math.max(0,Math.min(totalMoves,done-1))+
      '手分完了／全'+totalMoves+'手'+openingNote+
      '（局面は完了 '+done+'／全'+total+
      (reused?'、保存済みの再利用 '+reused+'局面':'')+'）…';
    const entry=await analyzePosition(i,budget);
    if(!entry) break; // interrupted: this position is not counted
    done++; renderAnalysis();
  }
  analyzing=false; $('anaStop').style.display='none';
  const remaining=total-done;
  const doneMoves=Math.max(0,Math.min(totalMoves,done-1));
  $('anaProgress').textContent=remaining>0?
    '分析を中断した。完了 '+doneMoves+'手分／全'+totalMoves+'手'+openingNote+
      '（局面は完了 '+done+'／全'+total+
      (reused?'、保存済みの再利用 '+reused+'局面':'')+'）。':
    '分析が完了した（'+totalMoves+'手分'+openingNote+
      '、局面は'+total+'局面'+
      (reused?'、うち保存済みの再利用 '+reused+'局面':'')+'）。';
  $('anaResume').style.display=remaining>0?'':'none';
  renderAnalysis(); if(typeof renderSummary==='function')renderSummary(); maybeAI(); maybeRealtime();
}
$('anaLevel').onchange=()=>{ anaLevel=$('anaLevel').value;
  try{ localStorage.setItem('gomoku-ana-level',anaLevel); }catch(e){}
  renderAnalysis(); };
$('anaAll').onclick=runWholeAnalysis;
$('anaClear').onclick=()=>{ clearAnaCache();
  $('anaProgress').textContent='保存した分析結果を消去した。'; renderAnalysis(); };
// 3.9/3.10: accumulated records note + clear (back to bundled +
// aggregated records). The count is the number the engine actually
// loaded, so it matches what is in use; no strength claim is made.
// Size note: there is no hard cap any more. Only when the saved
// file passes 128MB does the worker prune by raising the kept-depth
// bar (labels always kept); the aggregated set alone was 38.5MB at
// 12,590 of 35,769 positions, and past the limit load time, merge
// memory and iPhone Safari quota eviction become the risk (iPhone
// unmeasured; see app-worker.js).
function renderDbNote(){ const el=$('dbNote'); if(!el) return;
  const parts=[];
  if(dbInfo&&dbInfo.source==='bundled') parts.push('同梱の序盤記録');
  if(dbInfo&&dbInfo.aggregated) parts.push(dbInfo.mergedMode==='labels-only'?
    '集約分（確定した勝敗の記録だけ）':'集約分');
  if(dbInfo&&dbInfo.source==='saved') parts.push('このブラウザで貯めた分');
  el.textContent=dbInfo&&dbInfo.ok?
    '過去の解析記録：'+dbInfo.records.toLocaleString()+'件'+
    (parts.length?'（'+parts.join('と')+'を含む）':'')+
    '。対局・分析・先読みなど全ての探索結果を貯めて、次から深く読むのに使う。'+
    (dbInfo.merging?'集約分を後ろで読み込んでいる。対局はそのまま続けられる。':''):
    '過去の解析記録：読み込めなかったため、記録なしで動いている。'; }
if($('dbClear')) $('dbClear').onclick=()=>{
  // Delete the accumulation and the merged version together, so the
  // worker reseeds from the bundled records and merges the current
  // aggregated chunks once more.
  dbBytes=null; dbVersion=null; dbMeta=null;
  idbDelete('db'); idbDelete('dbVersion'); idbDelete('dbMeta');
  try{ worker.postMessage({type:'resetDB'}); }catch(e){}
  const el=$('dbNote'); if(el) el.textContent='貯めた解析記録を消去した。同梱と集約の記録に戻る。'; };
$('anaResume').onclick=runWholeAnalysis;
$('anaStop').onclick=()=>{
  if(!pending||pending.kind!=='analyze') return;
  anaStopFlag=true;
  const p=pending; pending=null;
  worker.terminate(); startWorker();
  p.resolve({interrupted:true,lines:[]});
};
$('anaPosition').onclick=async()=>{
  if(analyzing||pending||!workerReady) return;
  const budget=anaBudgetValue();
  const i=anaSelected==null?state.moves.length:anaSelected;
  if(Game.isOpeningMove(state,i)){
    $('anaProgress').textContent='公式開局の手は分析の対象外。'; return; }
  analyzing=true; $('anaStop').style.display='';
  $('anaProgress').textContent='分析中（'+fmtBudget(budget)+'局面）…';
  // need before/after for grading a move; for current position just before
  await analyzePosition(i,budget);
  if(i<state.moves.length&&!anaStopFlag) await analyzePosition(i+1,budget);
  if(!anaStopFlag) await researchCandidates(i,budget);
  analyzing=false; $('anaStop').style.display='none';
  $('anaProgress').textContent=anaStopFlag?'分析を中断した。':'分析が完了した。'; anaStopFlag=false;
  renderAnalysis(); maybeAI(); maybeRealtime();
};


// ---- 7.1 Learning: practice, quiz, saved positions, weakness ----
let quiz=null; // {problems,idx,answered,tap,result,explLines,preparing}
let savedPositions=[], learnGames=[], quizScore={total:0,correct:0,exact:0};
let lastRecordSig='';
function loadLearning(){
  if(typeof Learning==='undefined') return;
  try{ savedPositions=Learning.deserializeSaved(localStorage.getItem('gomoku-saved-positions')); }catch(e){}
  try{ learnGames=Learning.deserializeGames(localStorage.getItem('gomoku-learn-games')); }catch(e){}
  try{ const sc=JSON.parse(localStorage.getItem('gomoku-quiz-score'));
    if(sc&&sc.total!=null) quizScore=sc; }catch(e){}
}
function persistSaved(){ try{ localStorage.setItem('gomoku-saved-positions',
  Learning.serializeSaved(savedPositions)); }catch(e){} }
function persistGames(){ try{ localStorage.setItem('gomoku-learn-games',
  Learning.serializeGames(learnGames)); }catch(e){} }
function persistScore(){ try{ localStorage.setItem('gomoku-quiz-score',
  JSON.stringify(quizScore)); }catch(e){} }
function isHumanMove(i){
  if(state.mode==='aivai') return false; // no human moves to aggregate
  if(state.mode!=='ai') return true;
  const player=i%2===0?state.blackPlayer:state.whitePlayer;
  return player==='A';
}
// Store this game's analysis (at the set budget) for weakness aggregation.
function recordAnalysedGame(){
  if(typeof Learning==='undefined'||!state||state.practice) return;
  const graded=[];
  for(let i=0;i<state.moves.length;i++){
    const g=moveGrade(i,anaBudgetValue());
    if(g) graded.push([i,g]);
  }
  if(!graded.length) return;
  const sig=state.rule+'|'+state.moves.map(m=>m.x+','+m.y).join(';')+'|'+
    graded.map(([i,g])=>i+':'+g.grade).join(',');
  if(sig===lastRecordSig) return;
  lastRecordSig=sig;
  const entries=graded.map(([i,g])=>({i,grade:g.grade,loss:g.loss,
    isHuman:isHumanMove(i),actualMove:state.moves[i],
    bestMove:g.before.search.bestMove,bestEval:g.before.search.bestEval,
    actualEval:g.actualEval,
    type:Learning.isMistakeGrade(g.grade)?Learning.classifyMistake({
      rule:state.rule,moves:state.moves.slice(0,i),moveIndex:i,
      actualMove:state.moves[i],bestMove:g.before.search.bestMove,
      bestEval:g.before.search.bestEval,actualEval:g.actualEval,
      grade:g.grade,reason:g.reason}):null}));
  learnGames=Learning.upsertGame(learnGames,{date:new Date().toISOString(),
    rule:state.rule,moves:state.moves.map(m=>({x:m.x,y:m.y})),entries});
  persistGames();
}
function preserveOriginal(){
  if(state.practice) return; // already practising; keep the first original
  try{ localStorage.setItem('gomoku-practice-original',JSON.stringify(state)); }catch(e){}
}
function hasOriginal(){
  try{ return !!localStorage.getItem('gomoku-practice-original'); }catch(e){ return false; }
}
function startPracticeFromMove(i){
  if(pending||analyzing) return;
  aivaiAuto=false; aivaiStep=false;
  preserveOriginal();
  state=Learning.makePracticeState(state,i);
  quiz=null; viewUpTo=null; replay=null; anaSelected=null;
  $('replayCtl').style.display='none';
  statusMsg=(i+1)+'手目の前の局面から打ち直し。あなたは'+(i%2===0?'黒':'白')+
    '。元の対局は「元の対局に戻る」で戻せる';
  save(); render(); maybeAI();
}
function startPracticeFromSaved(pos){
  if(pending||analyzing) return;
  aivaiAuto=false; aivaiStep=false;
  preserveOriginal();
  state=Learning.makePracticeFromPosition(pos);
  quiz=null; viewUpTo=null; replay=null; anaSelected=null;
  $('replayCtl').style.display='none';
  $('rule').value=state.rule; $('mode').value='ai'; $('side').value=state.humanSide;
  statusMsg='保存した局面から打ち直し。あなたは'+(state.moves.length%2===0?'黒':'白')+
    '。元の対局は「元の対局に戻る」で戻せる';
  save(); render(); maybeAI();
}
function restoreOriginal(){
  let orig=null;
  try{ orig=JSON.parse(localStorage.getItem('gomoku-practice-original')); }catch(e){}
  if(!orig||!orig.moves){ statusMsg='戻せる元の対局がない'; render(); return; }
  try{ localStorage.removeItem('gomoku-practice-original'); }catch(e){}
  state=orig; aivaiAuto=false; aivaiStep=false;
  quiz=null; viewUpTo=null; replay=null; anaSelected=null;
  $('replayCtl').style.display='none';
  $('rule').value=state.rule; $('opening').value=state.opening;
  $('mode').value=state.mode; $('side').value=state.humanSide;
  statusMsg='元の対局に戻った';
  save(); render(); maybeAI();
}
function savePositionAt(prefix){
  const entry=anaCache.get(anaKey(prefix,anaBudgetValue()));
  const g=prefix<state.moves.length?
    moveGrade(prefix,anaBudgetValue()):null;
  const memo=($('learnMemo')&&$('learnMemo').value||'').trim();
  const label=memo||(prefix<state.moves.length?
    (prefix+1)+'手目の前'+(g?'（'+g.grade+'）':''):
    '現在の局面（'+prefix+'手まで）');
  savedPositions.push(Learning.makeSavedPosition({
    id:Date.now()+'-'+Math.floor(Math.random()*1e6),
    date:new Date().toISOString(),label,rule:state.rule,
    moves:state.moves.slice(0,prefix),
    bestMove:entry?entry.search.bestMove:null,
    bestEval:entry?entry.search.bestEval:null,
    candidates:entry?entry.search.candidates:null,
    actualMove:state.moves[prefix]||null,grade:g?g.grade:null}));
  savedPositions=savedPositions.slice(-Learning.SAVED_MAX);
  persistSaved();
  if($('learnMemo')) $('learnMemo').value='';
  statusMsg='局面を保存した：'+label;
  render();
}
function startQuiz(problems){
  if(pending||analyzing) return;
  aivaiAuto=false; aivaiStep=false;
  const list=(problems||[]).filter(p=>p&&p.moves&&p.moves.length<225);
  if(!list.length){ statusMsg='練習問題がない。分析した悪手や保存した局面から作る'; render(); return; }
  quiz={problems:list,idx:0,answered:false,tap:null,result:null,explLines:[],preparing:false};
  viewUpTo=null; replay=null; $('replayCtl').style.display='none';
  statusMsg='最善手を当てる練習を始めた';
  render(); prepareQuiz();
}
async function prepareQuiz(){
  if(!quiz) return;
  const p=quiz.problems[quiz.idx];
  if(p.bestMove||!workerReady) { render(); return; }
  quiz.preparing=true; render();
  analyzing=true;
  const budget=anaBudgetValue();
  const out=await analyzeMovesMateRefining(p.moves,budget,'analyze',p.rule);
  analyzing=false;
  if(!quiz) return;
  quiz.preparing=false;
  if(out){
    const search=out.search;
    p.bestMove=search.bestMove; p.bestEval=search.bestEval;
    p.candidates=search.candidates;
    if(p.savedId){ const sp=savedPositions.find(q=>q.id===p.savedId);
      if(sp){ sp.bestMove=p.bestMove; sp.bestEval=p.bestEval;
        sp.candidates=p.candidates; persistSaved(); } }
  }
  render();
}
async function answerQuiz(x,y){
  if(!quiz||quiz.answered||quiz.preparing||analyzing) return;
  const p=quiz.problems[quiz.idx];
  const board=Rules.boardFromMoves(p.moves);
  const color=p.moves.length%2===0?Rules.BLACK:Rules.WHITE;
  const ev=Rules.evaluateMove(board,x,y,color,p.rule);
  if(!ev.legal){
    statusMsg=ev.forbidden?('禁手（'+ev.reason+'）で置けない'):ev.reason;
    render(); return;
  }
  if(!p.bestMove){ statusMsg='最善手を調べている。少し待つ'; render(); return; }
  const tap={x,y};
  let tapEval=null;
  const cand=(p.candidates||[]).find(c=>c.move.x===x&&c.move.y===y);
  if(cand) tapEval=cand.eval;
  if(!tapEval&&!(p.bestMove.x===x&&p.bestMove.y===y)){
    if(!workerReady){ statusMsg='エンジン再読み込み中。準備ができてから答える'; render(); return; }
    analyzing=true; statusMsg='答えを調べている…'; render();
    const budget=anaBudgetValue();
    const out=await analyzeMovesMateRefining(p.moves.concat([tap]),budget,'analyze',p.rule);
    analyzing=false;
    if(!quiz) return;
    if(!out){ statusMsg='調べるのを中断した。もう一度選ぶ'; render(); return; }
    tapEval=Analysis.negate(out.search.bestEval);
  }
  const result=Learning.judgeAnswer({tap,bestMove:p.bestMove,
    bestEval:p.bestEval,tapEval});
  quiz.answered=true; quiz.tap=tap; quiz.result=result;
  quizScore=Learning.updateScore(quizScore,result); persistScore();
  const expl=Explain.explainMove({rule:p.rule,moves:p.moves,
    moveIndex:p.moves.length,actualMove:tap,bestMove:p.bestMove,
    bestEval:p.bestEval,actualEval:tapEval,grade:result.grade,
    loss:result.loss,reason:result.reason,candidates:p.candidates});
  quiz.explLines=expl.beginner;
  statusMsg=result.exact?'正解。最善手と一致した':
    result.correct?'正解。最善手とほぼ同じ評価の手':'不正解。最善手は青い輪の場所';
  render();
}
function quizProblemsFromAll(){
  const out=[];
  for(let i=0;i<state.moves.length;i++){
    if(!isHumanMove(i)) continue;
    const g=moveGrade(i,anaBudgetValue());
    if(g&&Learning.isMistakeGrade(g.grade))
      out.push({rule:state.rule,moves:state.moves.slice(0,i),
        actualMove:state.moves[i],bestMove:g.before.search.bestMove,
        bestEval:g.before.search.bestEval,candidates:g.before.search.candidates,
        grade:g.grade,label:'この対局 '+(i+1)+'手目の前（'+g.grade+'）'});
  }
  for(const sp of savedPositions)
    out.push({rule:sp.rule,moves:sp.moves,actualMove:sp.actualMove,
      bestMove:sp.bestMove,bestEval:sp.bestEval,candidates:sp.candidates,
      grade:sp.grade,savedId:sp.id,label:'保存した局面：'+sp.label});
  return out;
}
function renderLearning(){
  const box=$('learnWeak'); if(!box||typeof Learning==='undefined') return;
  // weakness summary (actual analysed data only, sample size stated)
  const agg=Learning.aggregateWeakness(learnGames);
  const lines=[];
  if(!agg.moveCount){
    lines.push('弱点の集計：分析した自分の手がまだない。「最初から」で分析すると、ここに集計が出る。');
  } else {
    const gc=agg.gradeCounts;
    lines.push('弱点の集計（分析済み'+agg.gameCount+'対局、自分の手'+agg.moveCount+'手）');
    lines.push('最善手'+(gc['最善手']||0)+'、好手'+(gc['好手']||0)+'、普通'+(gc['普通']||0)+
      '、疑問手'+(gc['疑問手']||0)+'、悪手'+(gc['悪手']||0)+'、敗着'+(gc['敗着']||0)+
      (agg.avgLoss!=null?'。最善手との差の平均 '+agg.avgLoss:''));
    const ph=['序盤','中盤','終盤'].filter(k=>agg.phaseMoves[k])
      .map(k=>k+'は'+agg.phaseMoves[k]+'手中'+(agg.phaseMistakes[k]||0)+'手が疑問手以下');
    if(ph.length) lines.push(ph.join('、')+'（序盤は10手目まで、中盤は30手目まで）');
    const types=Object.entries(agg.typeCounts).sort((a,b)=>b[1]-a[1]);
    if(types.length)
      lines.push('疑問手以下の内訳：'+types.map(([t,c])=>t+' '+c+'手').join('、'));
    if(agg.topType&&agg.mistakeCount>=3)
      lines.push('いちばん多いのは「'+agg.topType.type+'」（'+agg.topType.count+
        '手）。「苦手な型の練習」でこの型の問題を解ける。');
    else if(agg.mistakeCount)
      lines.push('疑問手以下はまだ'+agg.mistakeCount+'手で、型の結論を出すには少ない。');
    if(agg.recent.length>1)
      lines.push('最近の対局との比較：'+agg.recent.map(r=>
        (r.date||'').slice(0,10)+' '+r.moves+'手、疑問手以下'+r.mistakes+'手'+
        (r.avgLoss!=null?'、差の平均'+r.avgLoss:'')).join('／'));
  }
  box.textContent=lines.join('\n');
  const sc=$('learnScore');
  if(sc) sc.textContent='最善手を当てる練習の成績：'+quizScore.total+'問中'+
    quizScore.correct+'問正解（最善手と一致 '+quizScore.exact+'問）';
  const qi=$('quizInfo');
  if(qi){
    if(!quiz) qi.textContent='';
    else{
      const p=quiz.problems[quiz.idx];
      const ql=['練習 '+(quiz.idx+1)+'／'+quiz.problems.length+'問：'+(p.label||'')+
        '。'+(p.moves.length%2===0?'黒':'白')+'の手番'];
      if(quiz.preparing) ql.push('最善手を調べている…');
      else if(!quiz.answered) ql.push('最善と思う場所を盤で選ぶ。');
      else{
        ql.push('あなたの答え '+Rules.coordName(quiz.tap.x,quiz.tap.y)+'：'+
          quiz.result.grade+(quiz.result.correct?'（正解）':'（不正解）')+
          '。最善手は'+Rules.coordName(p.bestMove.x,p.bestMove.y)+'（青い輪）');
        ql.push(...quiz.explLines);
      }
      qi.textContent=ql.join('\n');
    }
  }
  const qn=$('quizNext'),qe=$('quizEnd');
  if(qn) qn.style.display=quiz&&quiz.answered&&quiz.idx+1<quiz.problems.length?'':'none';
  if(qe) qe.style.display=quiz?'':'none';
  const rb=$('restoreOriginal');
  if(rb) rb.style.display=hasOriginal()?'':'none';
  const list=$('savedList');
  if(list){
    list.innerHTML='';
    if(!savedPositions.length){
      const d=document.createElement('div');
      d.textContent='保存した局面はまだない。';
      list.appendChild(d);
    }
    savedPositions.slice().reverse().forEach(sp=>{
      const row=document.createElement('div'); row.className='savedRow';
      const t=document.createElement('span');
      t.textContent=sp.label+'（'+(sp.rule==='renju'?'連珠':'禁手なし')+'、'+
        sp.moves.length+'手まで、次は'+(sp.moves.length%2===0?'黒':'白')+'）';
      row.appendChild(t);
      const b1=document.createElement('button'); b1.textContent='開いて打ち直す';
      b1.onclick=()=>startPracticeFromSaved(sp); row.appendChild(b1);
      const b2=document.createElement('button'); b2.textContent='練習';
      b2.onclick=()=>startQuiz([{rule:sp.rule,moves:sp.moves,
        actualMove:sp.actualMove,bestMove:sp.bestMove,bestEval:sp.bestEval,
        candidates:sp.candidates,grade:sp.grade,savedId:sp.id,
        label:'保存した局面：'+sp.label}]); row.appendChild(b2);
      const b3=document.createElement('button'); b3.textContent='削除';
      b3.onclick=()=>keepPageScroll(()=>{ savedPositions=savedPositions.filter(q=>q.id!==sp.id);
        persistSaved(); render(); }); row.appendChild(b3);
      list.appendChild(row);
    });
  }
}
if($('learnSave')) $('learnSave').onclick=()=>{
  savePositionAt(anaSelected!=null?anaSelected:state.moves.length); };
if($('learnQuiz')) $('learnQuiz').onclick=()=>startQuiz(quizProblemsFromAll());
if($('learnWeakQuiz')) $('learnWeakQuiz').onclick=()=>{
  const agg=Learning.aggregateWeakness(learnGames);
  if(!agg.topType){ statusMsg='苦手な型の集計がまだない。先に対局を分析する'; render(); return; }
  startQuiz(Learning.problemsOfType(learnGames,agg.topType.type)); };
if($('quizNext')) $('quizNext').onclick=()=>{
  if(!quiz||quiz.idx+1>=quiz.problems.length) return;
  quiz.idx++; quiz.answered=false; quiz.tap=null; quiz.result=null; quiz.explLines=[];
  statusMsg=''; render(); prepareQuiz(); };
if($('quizEnd')) $('quizEnd').onclick=()=>{
  quiz=null; statusMsg='練習を終えた'; render(); };
if($('restoreOriginal')) $('restoreOriginal').onclick=restoreOriginal;
if($('savedExport')) $('savedExport').onclick=()=>{
  $('kifuText').value=JSON.stringify(savedPositions,null,1);
  $('kifuText').select();
  statusMsg='保存した局面を下の欄に書き出した'; render(); };
if($('savedImport')) $('savedImport').onclick=()=>{
  const list=Learning.deserializeSaved($('kifuText').value);
  if(!list.length){ statusMsg='読み込める保存局面がない'; render(); return; }
  const ids=new Set(savedPositions.map(p=>p.id));
  let added=0;
  for(const p of list) if(!ids.has(p.id)){ savedPositions.push(p); added++; }
  savedPositions=savedPositions.slice(-Learning.SAVED_MAX);
  persistSaved();
  statusMsg='保存した局面を'+added+'件読み込んだ'; render(); };


// ---- 7.4 局面作り / 4.6 ヒント / 5.10 対局のまとめ ----
let editor=null; // {blacks,whites,tool,side,rule,pv,pvBlack}
let hintPv=null,hintPvBlack=true;
function editorLists(){return {blacks:editor.blacks,whites:editor.whites,
 side:$('editorSide')?$('editorSide').value:editor.side,
 rule:$('editorRule')?$('editorRule').value:editor.rule};}
function renderEditor(){
 const info=$('editorInfo');if(!info)return;
 const tg=$('editorToggle');
 if(tg){tg.setAttribute('aria-pressed',String(!!editor));
  tg.textContent=editor?'局面作りを終える':'局面作りに入る';}
 for(const[id,tool]of[['toolBlack','black'],['toolWhite','white'],['toolErase','erase']]){
  const b=$(id);if(b)b.setAttribute('aria-pressed',String(!!editor&&editor.tool===tool));}
 if(!editor){info.textContent='';renderEditorList();return;}
 const o=editorLists(),v=Features.validatePosition(o);
 const lines=['局面作り中：黒'+v.counts.black+'・白'+v.counts.white+'・'+
  (o.side==='black'?'黒':'白')+'の手番。盤を押すと'+
  (editor.tool==='erase'?'石を消す':(editor.tool==='black'?'黒':'白')+'を置く')+'。'];
 if(v.winner)lines.push((v.winner==='black'?'黒':'白')+'の五連ができている。');
 v.errors.forEach(e=>lines.push('直す点：'+e));
 v.warnings.forEach(w=>lines.push('注意：'+w));
 if(editor.result)lines.push(editor.result);
 info.textContent=lines.join('\n');renderEditorList();
}
function editorSaved(){try{return JSON.parse(localStorage.getItem('gomoku-editor-positions'))||[];}catch(e){return[];}}
function renderEditorList(){
 const list=$('editorList');if(!list)return;list.innerHTML='';
 editorSaved().slice().reverse().forEach((p,ri)=>{
  const row=document.createElement('div');row.className='savedRow';
  const t=document.createElement('span');
  t.textContent='保存した局面作り：黒'+p.blacks.length+'・白'+p.whites.length+'・'+
   (p.side==='black'?'黒':'白')+'の手番（'+(p.rule==='renju'?'連珠':'禁手なし')+'）';
  row.appendChild(t);
  const b=document.createElement('button');b.textContent='開く';
  b.onclick=()=>{editor={blacks:p.blacks,whites:p.whites,tool:'black',side:p.side,rule:p.rule,pv:null};
   if($('editorSide'))$('editorSide').value=p.side;
   if($('editorRule'))$('editorRule').value=p.rule;render();};
  row.appendChild(b);
  const d=document.createElement('button');d.textContent='削除';
  d.onclick=()=>{const all=editorSaved();all.splice(all.length-1-ri,1);
   try{localStorage.setItem('gomoku-editor-positions',JSON.stringify(all));}catch(e){}
   renderEditor();};
  row.appendChild(d);list.appendChild(row);});
}
function editorClick(x,y){
 const k=p=>p.x===x&&p.y===y;
 editor.blacks=editor.blacks.filter(p=>!k(p));
 editor.whites=editor.whites.filter(p=>!k(p));
 if(editor.tool==='black')editor.blacks.push({x,y});
 if(editor.tool==='white')editor.whites.push({x,y});
 editor.pv=null;editor.result='';draw();renderEditor();
}
if($('editorToggle'))$('editorToggle').onclick=()=>{
 if(editor){editor=null;statusMsg='局面作りを終えた';}
 else{editor={blacks:[],whites:[],tool:'black',
   side:$('editorSide')?$('editorSide').value:'black',
   rule:$('editorRule')?$('editorRule').value:state.rule,pv:null,result:''};
  if($('editorRule'))$('editorRule').value=editor.rule;
  statusMsg='局面作り中。盤を押して石を置く';}
 render();};
for(const[id,tool]of[['toolBlack','black'],['toolWhite','white'],['toolErase','erase']])
 if($(id))$(id).onclick=()=>{if(!editor)$('editorToggle').onclick();
  if(editor)editor.tool=tool;renderEditor();};
if($('editorClear'))$('editorClear').onclick=()=>{if(editor){editor.blacks=[];editor.whites=[];editor.pv=null;editor.result='';draw();renderEditor();}};
if($('editorFromGame'))$('editorFromGame').onclick=()=>{
 const blacks=[],whites=[];
 state.moves.forEach((m,i)=>(i%2===0?blacks:whites).push({x:m.x,y:m.y}));
 editor={blacks,whites,tool:'black',side:state.moves.length%2===0?'black':'white',
  rule:state.rule,pv:null,result:''};
 if($('editorSide'))$('editorSide').value=editor.side;
 if($('editorRule'))$('editorRule').value=editor.rule;render();};
if($('editorSave'))$('editorSave').onclick=()=>{if(!editor)return;
 const all=editorSaved();all.push(editorLists());
 try{localStorage.setItem('gomoku-editor-positions',JSON.stringify(all.slice(-100)));}catch(e){}
 statusMsg='局面作りを保存した';renderEditor();renderStatus();};
if($('editorExport'))$('editorExport').onclick=()=>{if(!editor)return;
 $('kifuText').value=Features.formatPosition(editorLists());$('kifuText').select();
 statusMsg='局面作りを下の欄に書き出した';renderEditor();renderStatus();};
if($('editorImport'))$('editorImport').onclick=()=>{
 const p=Features.parsePosition($('kifuText').value);
 if(!p){statusMsg='読み込める局面作りがない（black: / white: の形）';render();return;}
 editor={blacks:p.blacks,whites:p.whites,tool:'black',side:p.side,rule:p.rule,pv:null,result:'読み込んだ。'};
 if($('editorSide'))$('editorSide').value=p.side;
 if($('editorRule'))$('editorRule').value=p.rule;render();};
// Direct stones search for nonstandard counts; standard positions go
// through the usual moves path so position records are reused.
function engineAnalyzeStones(o,budget){
 return new Promise(resolve=>{
  const own=o.side==='black'?o.blacks:o.whites;
  const opp=o.side==='black'?o.whites:o.blacks;
  const id=++searchSeq;pending={id,resolve,kind:'analyze'};
  worker.postMessage({type:'analyze',id,rule:o.rule==='renju'?4:0,nodes:budget,
   own:own.map(p=>[p.x,p.y]),opp:opp.map(p=>[p.x,p.y])});});
}
if($('editorAnalyze'))$('editorAnalyze').onclick=async()=>{
 if(!editor||pending||analyzing||!workerReady)return;
 const o=editorLists(),v=Features.validatePosition(o);
 if(!v.ok){editor.result='分析できない：'+v.errors.join('、');renderEditor();return;}
 if(v.winner){editor.result='すでに五連ができている。';renderEditor();return;}
 const budget=anaBudgetValue();editor.result='分析中（'+fmtBudget(budget)+'局面）…';renderEditor();
 let search=null;
 const moves=Features.stonesToMoves(o.blacks,o.whites);
 if(moves&&(moves.length%2===0)===(o.side==='black')){
  const cached=cachedSearchResult(moves,0);
  if(cached&&Reuse.isMate(cached.search.bestEval))search=cached.search;
  else{const out=await analyzeMovesMateRefining(moves,budget,'analyze',o.rule,null);
   search=out&&out.search;}
 }else{
  const r=await engineAnalyzeStones(o,budget);
  search=r.interrupted?null:Analysis.parseSearch(r.lines||[]);
  if(search&&moves)cacheSearchResult(moves,search,budget);
 }
 if(!search||!search.bestMove){editor.result='分析できなかった。';renderEditor();return;}
 editor.pv=search.bestPv||[search.bestMove];editor.pvBlack=o.side==='black';
 const cand=(search.candidates||[]).map(c=>Rules.coordName(c.move.x,c.move.y)+' '+evalText(c.eval)).join('、');
 editor.result='評価 '+(o.side==='black'?'黒':'白')+'の手番 '+evalText(search.bestEval)+
  '、最善手 '+Rules.coordName(search.bestMove.x,search.bestMove.y)+
  '、読み筋 '+editor.pv.map(p=>Rules.coordName(p.x,p.y)).join(' ')+
  (cand?'\n他の候補（評価は目安）：'+cand:'');
 draw();renderEditor();};
if($('editorStart'))$('editorStart').onclick=()=>{
 if(!editor)return;const o=editorLists(),v=Features.validatePosition(o);
 const moves=Features.stonesToMoves(o.blacks,o.whites);
 if(!v.ok||!moves||(moves.length%2===0)!==(o.side==='black')){
  editor.result='このまま対局は始められない。石の数と手番を通常の形にする。';renderEditor();return;}
 const mode=$('mode').value==='aivai'?'hh':$('mode').value;
 const humanBlack=o.side==='black';
 state={rule:o.rule,mode,opening:'free',
  humanSide:mode==='ai'?(humanBlack?'black':'white'):$('side').value,
  moves,phase:v.winner?'finished':'play',
  proposer:humanBlack?'A':'B',chooser:humanBlack?'B':'A',
  blackPlayer:mode==='ai'?(humanBlack?'A':'B'):'A',
  whitePlayer:mode==='ai'?(humanBlack?'B':'A'):'B',
  swapResolvedAt:moves.length,winner:v.winner?(v.winner==='black'?Rules.BLACK:Rules.WHITE):null,
  winReason:v.winner?'五連':null,openingMoves:0,tara:null,hints:[]};
 editor=null;viewUpTo=null;replay=null;anaSelected=null;quiz=null;
 $('rule').value=o.rule;$('opening').value='free';
 statusMsg='作った局面から対局を始めた';save();render();maybeAI();};
// 4.6 hint: best move + PV + explanation, stone is not placed.
if($('hintBtn'))$('hintBtn').onclick=async()=>{
 if(pending&&pending.kind==='ponder') cancelPonder();
 const info=$('hintInfo');
 if(!state||state.mode!=='ai'||state.phase!=='play'||pending||analyzing||!workerReady||
    Game.actorToPlace(state)!=='A'){
  if(info)info.textContent='ヒントはAI対戦で自分の手番のときに使える。';return;}
 const budget=anaBudgetValue(),i=state.moves.length;
 if(info)info.textContent='ヒントを調べている（'+fmtBudget(budget)+'局面）…';
 let entry=anaCache.get(anaKey(i,budget));
 if(!entry){const cached=cachedSearchResult(state.moves,0);
  if(cached&&Reuse.isMate(cached.search.bestEval))
   entry={search:cached.search,budget};
  else entry=await analyzePosition(i,budget);}
 if(!entry||!entry.search.bestMove){if(info)info.textContent='ヒントを調べられなかった。';return;}
 const s=entry.search;
 state.hints=state.hints||[];if(!state.hints.includes(i))state.hints.push(i);save();
 // Same display rule as realtime: a line longer than the proven
 // mate bound is not shown.
 hintPv=Analysis.mateDisplayState(s.bestEval,s.bestPv||[s.bestMove],
   !!((s.bestPv||[]).length&&pvEndsInWin(i,s.bestPv))).pv;
 hintPvBlack=i%2===0;
 const expl=Explain.explainMove({rule:state.rule,moves:state.moves.slice(),
  moveIndex:i,actualMove:s.bestMove,bestMove:s.bestMove,bestEval:s.bestEval,
  actualEval:s.bestEval,grade:'最善手',candidates:s.candidates,bestPv:hintPv,
  depth:s.depth,budget});
 const lines=(anaLevel==='beginner'?expl.beginner:expl.advanced);
 if(info)info.textContent='ヒント：最善手 '+Rules.coordName(s.bestMove.x,s.bestMove.y)+
  '、評価 '+evalText(s.bestEval)+'、読み筋 '+
  (hintPv.length?hintPv.map(p=>Rules.coordName(p.x,p.y)).join(' '):
   '最速の読み筋はまだ調べられていない')+
  '（解析局面数 '+fmtBudget(budget)+'。石は置かれていない。ヒント使用は棋譜に残る）'+
  (lines&&lines.length?'\n'+lines.join('\n'):'');
 draw();renderAnalysis();};
// 5.10 summary from analysed grades; links jump to positions / practice.
function renderSummary(){
 const box=$('summaryBox'),links=$('summaryLinks');if(!box)return;
 const budget=anaBudgetValue(),entries=[];
 for(let i=0;i<state.moves.length;i++){
  const g=moveGrade(i,budget);if(!g)continue;
  const ev=g.before.search.bestEval;
  const sc=Analysis.score(ev);
  entries.push({i,grade:g.grade,loss:g.loss,reason:g.reason,
   evalBlack:sc==null?null:(i%2===0?sc:-sc),
   hint:!!(state.hints&&state.hints.includes(i)),
   type:Learning.isMistakeGrade(g.grade)?Learning.classifyMistake({
    rule:state.rule,moves:state.moves.slice(0,i),moveIndex:i,
    actualMove:state.moves[i],bestMove:g.before.search.bestMove,
    bestEval:g.bestEval,actualEval:g.actualEval,grade:g.grade,reason:g.reason}):null});
 }
 if(!entries.length){box.textContent='まだ分析がない。「最初から」で分析してからまとめを作る。';
  if(links)links.innerHTML='';drawEvalGraph([]);return;}
 const s=Features.summarize(entries);
 const distLine=c=>['最善手','好手','普通','疑問手','悪手','敗着']
  .map(g=>g+' '+s.dist[c][g]).join('、');
 const moveName=i=>(i+1)+'手目 '+(i%2===0?'黒':'白')+' '+Rules.coordName(state.moves[i].x,state.moves[i].y);
 const lines=['分析済み '+entries.length+'手／全'+state.moves.length+'手'+
   (s.hintCount?'、ヒント使用 '+s.hintCount+'回':''),
  '黒：'+distLine('black'),'白：'+distLine('white')];
 if(s.turning.length)lines.push('流れが変わった手：'+s.turning.map(e=>
  moveName(e.i)+'（'+e.grade+(e.loss!=null?'、差 '+Math.round(e.loss):'')+'）').join('、'));
 if(s.mateMissed.length)lines.push('必勝を逃した手：'+s.mateMissed.map(e=>moveName(e.i)).join('、'));
 if(s.weakness.length)lines.push('間違いの型：'+s.weakness.map(w=>w.type+' '+w.count+'回').join('、'));
 lines.push('評価の移り変わり（黒から見た値）：'+s.evalSeries.map(e=>
  (e.i+1)+'手目 '+(e.evalBlack==null?'?':Math.round(e.evalBlack))).join('、'));
 box.textContent=lines.join('\n');
 drawEvalGraph(s.evalSeries);
 if(links){links.innerHTML='';
  s.worst.slice(0,3).forEach(e=>{
   const b=document.createElement('button');
   b.textContent=moveName(e.i)+'を見る';
   b.onclick=()=>{anaSelected=e.i;viewUpTo=e.i+1;replay=null;
    $('replayCtl').style.display='none';render();scrollBoardIntoView();};
   links.appendChild(b);
   const p=document.createElement('button');
   p.textContent=moveName(e.i)+'から打ち直す';
   p.onclick=()=>startPracticeFromMove(e.i);links.appendChild(p);});}
}
function drawEvalGraph(series){
 const cv=$('evalGraph');if(!cv||!cv.getContext)return;
 const ctx=cv.getContext('2d'),W=cv.width,H=cv.height;
 ctx.clearRect(0,0,W,H);ctx.strokeStyle='#b6ab9b';ctx.lineWidth=2;
 ctx.beginPath();ctx.moveTo(0,H/2);ctx.lineTo(W,H/2);ctx.stroke();
 const pts=(series||[]).filter(e=>e.evalBlack!=null);if(!pts.length)return;
 const maxI=Math.max(1,...pts.map(e=>e.i));
 ctx.strokeStyle='#45403a';ctx.lineWidth=3;ctx.beginPath();
 pts.forEach((e,k)=>{const x=10+(W-20)*(e.i/maxI);
  const v=Math.max(-1500,Math.min(1500,e.evalBlack));
  const y=H/2-(v/1500)*(H/2-8);
  if(k===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);});
 ctx.stroke();
}
if($('summaryBtn'))$('summaryBtn').onclick=renderSummary;

// restore autosave or start default
(function(){
  let restored=false;
  try{ const s=JSON.parse(localStorage.getItem('gomoku-state'));
    if(s&&s.moves&&s.phase){ state=s; restored=true;
      $('rule').value=state.rule;$('opening').value=state.opening;$('mode').value=state.mode;$('side').value=state.humanSide; }
  }catch(e){}
  if(!restored) state=Game.newGame({rule:'freestyle',opening:'free',mode:'ai',humanSide:'black'});
  $('anaLevel').value=anaLevel;
  try{ const pb=+localStorage.getItem('gomoku-play-budget');
    if(isFinite(pb)&&pb>=1000) $('playBudget').value=pb; }catch(e){}
  try{ const ob=+localStorage.getItem('gomoku-opening-budget');
    if(isFinite(ob)&&ob>=1000) $('openingBudget').value=ob; }catch(e){}
  try{ const bb=+localStorage.getItem('gomoku-black-budget');
    if(isFinite(bb)&&bb>=1000) $('blackBudget').value=bb; }catch(e){}
  try{ const wb=+localStorage.getItem('gomoku-white-budget');
    if(isFinite(wb)&&wb>=1000) $('whiteBudget').value=wb; }catch(e){}
  aivaiAuto=false; aivaiStep=false; // restored aivai game stays paused
  try{ rtOn=localStorage.getItem('gomoku-rt-on')==='1';
    const rb=localStorage.getItem('gomoku-rt-budget');
    if(rb==='unlimited'){ if($('rtUnlimited')) $('rtUnlimited').checked=true; }
    else if(rb&&isFinite(+rb)&&+rb>=1000&&$('rtBudget')) $('rtBudget').value=rb;
    const rd=localStorage.getItem('gomoku-rt-display');
    if(rd&&$('rtDisplay')&&Realtime.DISPLAY_MODES.includes(rd))
      $('rtDisplay').value=rd; }catch(e){}
  try{ ponderOn=localStorage.getItem('gomoku-ponder')==='1';
    if($('ponderToggle')) $('ponderToggle').checked=ponderOn; }catch(e){}
  loadAnaCache(); loadLearning();
  loadReuseStore(); startWorker(); render();
})();


// 9.2 gimmick: budget +/- flip tiles around number inputs (plain DOM, guarded
// so simulated-DOM tests without createElement/insertBefore are unaffected).
(function(){
  try{
    if(typeof document==='undefined'||!document.createElement||!document.querySelectorAll) return;
    document.querySelectorAll('input[type=number]').forEach(function(inp){
      if(!inp.parentNode||!inp.parentNode.insertBefore) return;
      var wrap=document.createElement('span'); wrap.className='stepper';
      var minus=document.createElement('button'); minus.type='button';
      minus.className='stepBtn minus'; minus.innerHTML='<span class="glyph">−</span>';
      minus.setAttribute('aria-label','減らす');
      var plus=document.createElement('button'); plus.type='button';
      plus.className='stepBtn plus'; plus.innerHTML='<span class="glyph">＋</span>';
      plus.setAttribute('aria-label','増やす');
      inp.parentNode.insertBefore(wrap,inp);
      wrap.appendChild(minus); wrap.appendChild(inp); wrap.appendChild(plus);
      function step(dir,btn){
        var st=parseInt(inp.step,10)||10000;
        var v=(parseInt(inp.value,10)||0)+dir*st;
        var mn=parseInt(inp.min,10); if(isFinite(mn)&&v<mn) v=mn;
        inp.value=String(v);
        btn.classList.remove('flip'); void btn.offsetWidth; btn.classList.add('flip');
        inp.classList.remove('numFlip'); void inp.offsetWidth; inp.classList.add('numFlip');
        inp.dispatchEvent(new Event('change',{bubbles:true}));
      }
      minus.onclick=function(){step(-1,minus);};
      plus.onclick=function(){step(1,plus);};
    });
  }catch(e){}
})();
