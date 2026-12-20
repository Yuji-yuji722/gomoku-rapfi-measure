// Play UI. GPL-3.0-or-later.
'use strict';
const $=id=>document.getElementById(id);
const AI_NODES=2000000, CHOICE_NODES=100000; // play: 2M nodes; swap2 colour choice: 100k
let state=null, worker=null, workerReady=false, searchSeq=0, pending=null, lastBest=null, thinkTimer=null, thinkStart=0;
let statusMsg='';
let thinkInfo=null, lastSearch=null; // {depth,eval,nodes,pv} / last AI search summary

function startWorker(){
  workerReady=false; worker=new Worker('app-worker.js');
  worker.onmessage=ev=>{ const d=ev.data;
    if(d.type==='ready'){ workerReady=true; render(); maybeAI(); }
    else if(d.type==='progress'&&pending&&pending.kind==='play'){
      thinkInfo=thinkInfo||{};
      let m=/INFO BESTLINE\s+(.+)$/.exec(d.line);
      if(m){ const pv=m[1].trim().split(/\s+/).map(s=>{const q=/(\d+),(\d+)/.exec(s);return q?{x:+q[1],y:+q[2]}:null;}).filter(Boolean);
        if(pv.length){ lastBest=pv[0]; thinkInfo.pv=pv; } }
      m=/INFO DEPTH (\d+)/.exec(d.line); if(m) thinkInfo.depth=+m[1];
      m=/INFO EVAL (\S+)/.exec(d.line); if(m) thinkInfo.eval=m[1];
      m=/INFO TOTALNODES (\d+)/.exec(d.line); if(m) thinkInfo.nodes=+m[1];
    }
    else if(d.type==='result'&&pending&&d.id===pending.id){ const p=pending; pending=null; stopThinkUI(); p.resolve(d); }
    else if(d.type==='error'){ statusMsg='エンジンエラー: '+d.message; render(); }
  };
  worker.onerror=e=>{ statusMsg='Workerエラー: '+e.message; render(); };
}
function engineSearch(nodes){
  return new Promise(resolve=>{
    const color=Game.turnColor(state);
    const own=[],opp=[];
    state.moves.forEach((m,i)=>{ ((i%2===0?Rules.BLACK:Rules.WHITE)===color?own:opp).push([m.x,m.y]); });
    lastBest=null; thinkInfo=null; pending={id:++searchSeq,resolve,kind:'play'};
    startThinkUI();
    worker.postMessage({type:'search',id:pending.id,rule:state.rule==='renju'?4:0,nodes,own,opp});
  });
}
function startThinkUI(){ thinkStart=Date.now(); $('interrupt').style.visibility='visible';
  clearInterval(thinkTimer); thinkTimer=setInterval(renderStatus,500); renderStatus(); }
function stopThinkUI(){ $('interrupt').style.visibility='hidden'; clearInterval(thinkTimer); }
$('interrupt').onclick=()=>{
  if(!pending) return;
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

async function maybeAI(){
  if(!state||state.mode!=='ai'||!workerReady||pending||analyzing) return;
  const place=Game.actorToPlace(state), choose=Game.actorToChoose(state);
  if(place==='B'){
    const nodes=(state.phase==='play')?AI_NODES:CHOICE_NODES;
    const r=await engineSearch(nodes);
    const m=/(\d+),(\d+)/.exec(r.move||'');
    const mv=m?{x:+m[1],y:+m[2]}:firstLegal();
    if(mv){ const idx=state.moves.length; const res=Game.applyMove(state,mv.x,mv.y);
      let placed=res.ok?mv:null;
      if(!res.ok){ const f=firstLegal(); if(f&&Game.applyMove(state,f.x,f.y).ok) placed=f; }
      if(placed){
        const msg=(r.lines||[]).filter(l=>l.startsWith('MESSAGE Speed')).pop()||'';
        const nm=/Node (\d+)K/.exec(msg);
        lastSearch={move:Rules.coordName(placed.x,placed.y),budget:nodes,
          nodes:r.nodes!=null?r.nodes:(nm?+nm[1]*1000:null),wallMs:r.wallMs,
          eval:parseEval(r.evalLine),provisional:!!r.interrupted};
        if(r.interrupted){ state.provisional=(state.provisional||[]).concat([idx]);
          statusMsg='AIは考えを中断し、暫定手 '+lastSearch.move+' を指した（探索完了前の手）'; }
        else if(state.phase==='play') statusMsg='';
      } }
    save(); render(); maybeAI();
  } else if(choose==='B'){
    // Evaluate position for side to move (white). Choose colour by eval; add2 if balanced (choice1).
    const r=await engineSearch(CHOICE_NODES);
    const ev=parseEval(r.evalLine); // positive = white (side to move) is better
    let choice;
    if(state.phase==='swapChoice1'&&Math.abs(ev)<=150) choice='add2';
    else choice=ev>0?'white':'black';
    statusMsg='AIの選択: '+(choice==='add2'?'2手追加する':choice==='white'?'白を取る':'黒を取る');
    Game.applyChoice(state,choice); save(); render(); maybeAI();
  }
}
function actorName(a){
  if(state.mode==='ai') return a==='A'?'あなた':'AI';
  return a==='A'?'先手側':'後手側';
}
function statusText(){
  if(!workerReady&&state.mode==='ai') return 'エンジン読み込み中…（初回は約40MBの読み込みがある）';
  if(pending){ let s='AI考え中… '+Math.round((Date.now()-thinkStart)/1000)+'秒';
    if(thinkInfo){ const p=[];
      if(thinkInfo.depth!=null) p.push('深さ'+thinkInfo.depth);
      if(thinkInfo.eval!=null){ const mm=/^([+-])M(\d+)$/.exec(thinkInfo.eval);
        p.push(mm?'評価'+thinkInfo.eval+'（'+mm[2]+'手以内に必ず'+(mm[1]==='+'?'勝てる':'負ける')+'）':'評価'+thinkInfo.eval); }
      if(thinkInfo.nodes!=null) p.push(thinkInfo.nodes.toLocaleString()+'局面');
      if(thinkInfo.pv) p.push('読み筋 '+thinkInfo.pv.slice(0,8).map(m=>Rules.coordName(m.x,m.y)).join(' '));
      if(p.length) s+='（'+p.join('、')+'）'; }
    return s; }
  if(state.phase==='finished')
    return '対局終了：'+(state.winner===0?'引き分け':(state.winner===Rules.BLACK?'黒':'白')+'の勝ち')+'（'+state.winReason+'）';
  if(state.phase==='swap3') return actorName(state.proposer)+'が開局の3手（黒・白・黒）を置いている（'+(state.moves.length+1)+'手目）';
  if(state.phase==='swapChoice1') return actorName(state.chooser)+'の選択：黒を取る／白を取る／2手追加する';
  if(state.phase==='swapAdd2') return actorName(state.chooser)+'が追加の2手（白・黒）を置いている';
  if(state.phase==='swapChoice2') return actorName(state.proposer)+'の選択：黒を取る／白を取る';
  const c=Game.turnColor(state);
  return (c===Rules.BLACK?'黒':'白')+'の手番（'+actorName(Game.actorToPlace(state))+'）';
}
function renderStatus(){ $('status').textContent=(statusMsg?statusMsg+'　':'')+statusText(); }
function draw(){
  const cv=$('board'), size=Math.min(window.innerWidth*0.96,560,window.innerWidth<900?window.innerHeight*0.58:560), dpr=window.devicePixelRatio||1;
  cv.style.width=size+'px'; cv.style.height=size+'px'; cv.width=size*dpr; cv.height=size*dpr;
  const ctx=cv.getContext('2d'); ctx.scale(dpr,dpr);
  const geo=BoardView.geometry(size), pad=geo.pad, step=geo.step;
  ctx.fillStyle='#dcb35c'; ctx.fillRect(0,0,size,size);
  ctx.strokeStyle='#333'; ctx.lineWidth=1;
  for(let i=0;i<15;i++){ ctx.beginPath();ctx.moveTo(pad+i*step,pad);ctx.lineTo(pad+i*step,pad+14*step);ctx.stroke();
    ctx.beginPath();ctx.moveTo(pad,pad+i*step);ctx.lineTo(pad+14*step,pad+i*step);ctx.stroke(); }
  ctx.fillStyle='#333'; ctx.font=geo.font+'px sans-serif'; ctx.textAlign='center';
  for(let i=0;i<15;i++){ ctx.fillText('abcdefghijklmno'[i],pad+i*step,geo.letterY);
    ctx.fillText(String(15-i),geo.numX,pad+i*step+step*0.15); }
  [3,7,11].forEach(x=>[3,7,11].forEach(y=>{ctx.beginPath();ctx.arc(pad+x*step,pad+y*step,step*0.09,0,7);ctx.fill();}));
  // forbidden points (renju, black to move or opening black stone)
  if(!replay&&viewUpTo==null&&state.rule==='renju'&&state.phase!=='finished'&&Game.turnColor(state)===Rules.BLACK){
    const board=Rules.boardFromMoves(state.moves);
    ctx.strokeStyle='#c00'; ctx.lineWidth=2;
    for(const p of Rules.forbiddenPoints(board)){
      const cx=pad+p.x*step, cy=pad+p.y*step, r=step*0.28;
      ctx.beginPath();ctx.moveTo(cx-r,cy-r);ctx.lineTo(cx+r,cy+r);ctx.moveTo(cx+r,cy-r);ctx.lineTo(cx-r,cy+r);ctx.stroke();
    }
  }
  const drawMoves=BoardView.displayedMoves(state.moves,viewUpTo,replay);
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
  cv._pad=pad; cv._step=step; cv._size=size;
}
function render(){
  if(!state) return;
  draw(); renderStatus();
  const ls=$('lastSearch'); if(ls) ls.textContent=lastSearch?
    '直近のAI探索：'+lastSearch.move+'、予算'+lastSearch.budget.toLocaleString()+'局面'+
    (lastSearch.nodes!=null?'、実探索'+lastSearch.nodes.toLocaleString()+'局面':'')+
    (lastSearch.wallMs!=null?'、'+(lastSearch.wallMs/1000).toFixed(1)+'秒':'')+
    (lastSearch.provisional?'、暫定手（中断）':'、探索完了'):'';
  const choose=Game.actorToChoose(state);
  const showChoice=choose&&(state.mode==='hh'||choose==='A');
  $('choice').style.display=showChoice?'':'none';
  $('choiceAdd2').style.display=state.phase==='swapChoice1'?'':'none';
  renderAnalysis();
}
function save(){ try{ localStorage.setItem('gomoku-state',JSON.stringify(state)); }catch(e){} }
function newGameFromUI(){
  state=Game.newGame({rule:$('rule').value,opening:$('opening').value,mode:$('mode').value,humanSide:$('side').value});
  viewUpTo=null; replay=null; anaSelected=null; $('replayCtl').style.display='none';
  statusMsg=''; save(); render(); maybeAI();
}
$('new').onclick=newGameFromUI;
$('rematch').onclick=newGameFromUI;
$('undo').onclick=()=>{ if(pending) return; viewUpTo=null; replay=null; $('replayCtl').style.display='none'; const r=Game.undo(state); if(state.provisional) state.provisional=state.provisional.filter(i=>i<state.moves.length);
  statusMsg=r.ok?'':r.reason; save(); render(); };
$('resign').onclick=()=>{ if(state.phase==='finished')return;
  const actor=state.mode==='ai'?'A':(Game.actorToPlace(state)||Game.actorToChoose(state));
  Game.resign(state,actor); save(); render(); };
document.querySelectorAll('#choice button').forEach(b=>b.onclick=()=>{
  const r=Game.applyChoice(state,b.dataset.choice);
  statusMsg=r.ok?'':r.reason; save(); render(); maybeAI(); });
$('export').onclick=()=>{ $('kifuText').value=Game.formatKifu(state); $('kifuText').select(); };
$('import').onclick=()=>{ const r=Game.parseKifu($('kifuText').value);
  if(!r.ok){ statusMsg='読み込み失敗：'+r.reason; render(); return; }
  state=r.state; viewUpTo=null; replay=null; anaSelected=null; $('replayCtl').style.display='none'; $('rule').value=state.rule; $('opening').value=state.opening;
  $('mode').value=state.mode; $('side').value=state.humanSide;
  statusMsg='棋譜を読み込んだ'; save(); render(); maybeAI(); };
$('board').addEventListener('click',ev=>{
  if(pending||analyzing||replay||!state) return;
  if(viewUpTo!=null&&viewUpTo<state.moves.length){ statusMsg='棋譜の途中を表示中。最新局面に戻るには「最新局面」ボタンを押す'; render(); return; }
  const actor=Game.actorToPlace(state); if(!actor) return;
  if(state.mode==='ai'&&actor!=='A') return;
  const cv=$('board'), rect=cv.getBoundingClientRect();
  const px=(ev.clientX-rect.left)*(cv._size/rect.width), py=(ev.clientY-rect.top)*(cv._size/rect.height);
  const x=Math.round((px-cv._pad)/cv._step), y=Math.round((py-cv._pad)/cv._step);
  if(x<0||x>14||y<0||y>14) return;
  if(Math.abs(px-(cv._pad+x*cv._step))>cv._step*0.5||Math.abs(py-(cv._pad+y*cv._step))>cv._step*0.5) return;
  const r=Game.applyMove(state,x,y);
  statusMsg=r.ok?'':r.reason; save(); render(); if(r.ok) maybeAI();
});
window.addEventListener('resize',draw);
$('viewLatest').onclick=()=>{ viewUpTo=null; replay=null; $('replayCtl').style.display='none'; render(); scrollBoardIntoView(); };
// ---- Move analysis (Phase 5) ----
let analyzing=false, anaStopFlag=false, replay=null, anaSelected=null;
let viewUpTo=null; // 5.4: board shows position after this many moves (null=latest)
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
function saveAnaCache(){ try{ localStorage.setItem(ANA_STORE_KEY,
  Analysis.serializeCache(anaCache)); }catch(e){} }
function loadAnaCache(){ try{ anaCache=Analysis.deserializeCache(
  localStorage.getItem(ANA_STORE_KEY)); }catch(e){ anaCache=new Map(); } }
function clearAnaCache(){ anaCache=new Map();
  try{ localStorage.removeItem(ANA_STORE_KEY); }catch(e){} }
const WHOLE_BUDGET=500000;
function anaKey(prefixLen,budget){ return Analysis.positionKey(state.rule,state.moves,prefixLen,budget); }
function engineAnalyze(prefixLen,budget){ return engineAnalyzeMoves(state.moves.slice(0,prefixLen),budget); }
function engineAnalyzeMoves(moves,budget){
  return new Promise(resolve=>{
    const prefixLen=moves.length;
    const color=prefixLen%2===0?Rules.BLACK:Rules.WHITE;
    const own=[],opp=[];
    moves.forEach((m,i)=>{
      ((i%2===0?Rules.BLACK:Rules.WHITE)===color?own:opp).push([m.x,m.y]); });
    pending={id:++searchSeq,resolve,kind:'analyze'};
    worker.postMessage({type:'analyze',id:pending.id,rule:state.rule==='renju'?4:0,
      nodes:budget,own,opp});
  });
}
async function analyzePosition(prefixLen,budget){
  const key=anaKey(prefixLen,budget);
  if(anaCache.has(key)) return anaCache.get(key);
  const r=await engineAnalyze(prefixLen,budget);
  if(r.interrupted) return null;
  const entry={search:Analysis.parseSearch(r.lines||[]),wallMs:r.wallMs,budget};
  anaCache.set(key,entry); saveAnaCache();
  return entry;
}
// grade for move index i (0-based), using searches before/after at given budget
function moveGrade(i,budget){
  const before=anaCache.get(anaKey(i,budget));
  const after=anaCache.get(anaKey(i+1,budget));
  if(!before||!after) return null;
  const actualEval=Analysis.negate(after.search.bestEval);
  const g=Analysis.gradeMove({actualMove:state.moves[i],bestMove:before.search.bestMove,
    bestEval:before.search.bestEval,actualEval,
    nodesUsed:before.search.totalNodes,nodeBudget:budget});
  return {...g,before,after,actualEval};
}
function evalText(ev){ return Analysis.evalText(ev); }

// 5.5: candidate display. MultiPV evals mix depths -> label as 目安 with depth.
// After single-position analysis, top candidates are re-searched at equal
// budget each, so their evals are same-condition comparisons.
function candidateLine(entry){
  const s=entry.search;
  const fmt=c=>Rules.coordName(c.move.x,c.move.y)+' '+evalText(c.eval)+
    (c.depth!=null?'（深さ'+c.depth+'）':'');
  if(entry.researched&&entry.researched.results.length){
    const merged=Analysis.mergeResearched(s.candidates,entry.researched.results);
    return '他の候補（再探索：各'+(entry.researched.perBudget/10000)+
      '万局面）：'+merged.map(fmt).join('、');
  }
  return '他の候補（評価は目安。候補ごとに探索の深さが異なる）：'+
    s.candidates.map(fmt).join('、');
}
async function researchCandidates(prefixLen,budget){
  const entry=anaCache.get(anaKey(prefixLen,budget));
  if(!entry) return;
  const perBudget=Math.min(budget,2000000); // equal budget per candidate, capped
  const targets=entry.search.candidates.slice(0,5).map(c=>c.move);
  if(prefixLen<state.moves.length){ const am=state.moves[prefixLen];
    if(!targets.some(m=>m.x===am.x&&m.y===am.y)) targets.push(am); }
  const results=[];
  for(let k=0;k<targets.length;k++){
    if(anaStopFlag) break;
    $('anaProgress').textContent='他の候補を再探索中：'+(k+1)+'／'+targets.length+
      '手（各'+(perBudget/10000)+'万局面）…';
    const moves=state.moves.slice(0,prefixLen).concat([targets[k]]);
    const r=await engineAnalyzeMoves(moves,perBudget);
    if(r.interrupted) break;
    const search=Analysis.parseSearch(r.lines||[]);
    results.push({move:targets[k],eval:Analysis.negate(search.bestEval),
      depth:search.depth,pv:[targets[k]].concat(search.bestPv||[])});
  }
  if(results.length){ entry.researched={perBudget,results}; saveAnaCache(); }
}
function renderAnalysis(){
  const list=$('anaList'); if(!list||!state) return;
  if(replay&&replay.base>state.moves.length){ replay=null; $('replayCtl').style.display='none'; }
  if(anaSelected!=null&&anaSelected>=state.moves.length) anaSelected=null;
  list.innerHTML='';
  state.moves.forEach((m,i)=>{
    const g=moveGrade(i,WHOLE_BUDGET);
    const b=document.createElement('button');
    b.textContent=(i+1)+' '+(i%2===0?'黒':'白')+' '+Rules.coordName(m.x,m.y)+(g?' '+g.grade:'');
    const gradeClass={'最善手':'g-best','好手':'g-good','普通':'g-normal','疑問手':'g-dubious','悪手':'g-bad','敗着':'g-blunder'}[g&&g.grade];
    b.className='moveBtn'+(gradeClass?' '+gradeClass:'')+(anaSelected===i?' selected':'');
    b.onclick=()=>{ anaSelected=i; viewUpTo=i+1; replay=null; $('replayCtl').style.display='none'; render(); scrollBoardIntoView(); };
    list.appendChild(b);
  });
  const det=$('anaDetail');
  if(anaSelected==null||anaSelected>=state.moves.length){ det.textContent=''; return; }
  const i=anaSelected, m=state.moves[i];
  const g=moveGrade(i,WHOLE_BUDGET)||moveGrade(i,+$('anaBudget').value);
  if(!g){ det.textContent=(i+1)+'手目 '+(i%2===0?'黒':'白')+' '+Rules.coordName(m.x,m.y)+
    '：未分析。「最初から」または「この手のみ」を実行する。'; return; }
  const s=g.before.search;
  // 6.1 explanation: rule-based, from engine result + board patterns only
  const candForExplain=(g.before.researched&&g.before.researched.results.length)?
    Analysis.mergeResearched(s.candidates,g.before.researched.results):s.candidates;
  const expl=Explain.explainMove({rule:state.rule,moves:state.moves.slice(0,i),
    moveIndex:i,actualMove:m,bestMove:s.bestMove,bestEval:s.bestEval,
    actualEval:g.actualEval,grade:g.grade,loss:g.loss,reason:g.reason,
    provisional:g.provisional,candidates:candForExplain,bestPv:s.bestPv,
    opponentReply:g.after.search.bestMove,opponentPv:g.after.search.bestPv,
    depth:s.depth,budget:g.before.budget});
  const header=(i+1)+'手目 '+(i%2===0?'黒':'白')+' '+Rules.coordName(m.x,m.y)+'：'+g.grade+
      (g.provisional?'（暫定）':'')+(g.reason?'　'+g.reason:'');
  let lines;
  if(anaLevel==='beginner'){
    lines=[header,'解説（初心者向け）'].concat(expl.beginner);
  } else {
    lines=[header,
    '最善手：'+(s.bestMove?Rules.coordName(s.bestMove.x,s.bestMove.y):'?')+
      '　評価値（着手側視点）：最善 '+evalText(s.bestEval)+'／実際 '+evalText(g.actualEval)+
      '　差 '+(g.loss==null?'?':g.loss),
    candidateLine(g.before),
    '最善手の読み筋：'+(s.bestPv?s.bestPv.map(p=>Rules.coordName(p.x,p.y)).join(' '):''),
    '実際の着手への相手の最善応手：'+(g.after.search.bestMove?
      Rules.coordName(g.after.search.bestMove.x,g.after.search.bestMove.y):'（対局終了）'),
    '解説（上級者向け）'].concat(expl.advanced);
  }
  det.textContent=lines.join('\n');
  const rb=document.createElement('div');
  const b1=document.createElement('button'); b1.textContent='最善手の読み筋を再生';
  b1.onclick=async()=>{ const pv=await maybeExtendPv(i,s.bestPv||[],s.bestEval);
    startReplay(i,pv); };
  const b2=document.createElement('button'); b2.textContent='実際の着手の後の読み筋を再生';
  b2.onclick=async()=>{ const pv=await maybeExtendPv(i,[m].concat(g.after.search.bestPv||[]),g.actualEval);
    startReplay(i,pv); };
  rb.appendChild(b1); rb.appendChild(b2); det.appendChild(rb);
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
  if(pvEndsInWin(base,pv)) return pv;
  const key=base+'|'+pv.map(m=>m.x+','+m.y).join(';');
  if(pvExtendCache.has(key)) return pvExtendCache.get(key);
  if(analyzing||pending||!workerReady) return pv;
  analyzing=true;
  try{
    const extended=await Analysis.extendPv({
      pv, maxPlies:Math.max(evalObj.plies+2,pv.length+30),
      isWin:p=>pvEndsInWin(base,p),
      searchBest:async cur=>{
        $('anaProgress').textContent='読み筋の続きを調べている（'+cur.length+'手目まで）…';
        const moves=state.moves.slice(0,base).concat(cur);
        const r=await engineAnalyzeMoves(moves,100000);
        if(r.interrupted) return null;
        return Analysis.parseSearch(r.lines||[]).bestMove;
      }});
    pvExtendCache.set(key,extended);
    $('anaProgress').textContent=pvEndsInWin(base,extended)?
      '読み筋を最後まで調べた（'+extended.length+'手）。':
      '読み筋の続きを調べ切れなかった（'+extended.length+'手まで）。';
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
  $('anaStop').style.display=''; $('anaResume').style.display='none';
  const total=state.moves.length+1; let done=0;
  for(let i=0;i<total;i++){
    if(anaStopFlag) break;
    if(anaCache.has(anaKey(i,WHOLE_BUDGET))){ done++; continue; }
    $('anaProgress').textContent='分析中：'+(i+1)+'局面目／全'+total+'局面（完了 '+done+'）';
    const entry=await analyzePosition(i,WHOLE_BUDGET);
    if(!entry) break; // interrupted
    done++; renderAnalysis();
  }
  analyzing=false; $('anaStop').style.display='none';
  const remaining=state.moves.length+1-done;
  $('anaProgress').textContent=remaining>0?
    '分析を中断した。完了 '+done+'局面、未完了 '+remaining+'局面。':
    '分析が完了した（'+done+'局面）。';
  $('anaResume').style.display=remaining>0?'':'none';
  renderAnalysis(); maybeAI();
}
$('anaLevel').onchange=()=>{ anaLevel=$('anaLevel').value;
  try{ localStorage.setItem('gomoku-ana-level',anaLevel); }catch(e){}
  renderAnalysis(); };
$('anaAll').onclick=runWholeAnalysis;
$('anaClear').onclick=()=>{ clearAnaCache();
  $('anaProgress').textContent='保存した分析結果を消去した。'; renderAnalysis(); };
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
  const budget=+$('anaBudget').value;
  const i=anaSelected==null?state.moves.length:anaSelected;
  analyzing=true; $('anaStop').style.display='';
  $('anaProgress').textContent='分析中（'+(budget/10000)+'万局面）…';
  // need before/after for grading a move; for current position just before
  await analyzePosition(i,budget);
  if(i<state.moves.length&&!anaStopFlag) await analyzePosition(i+1,budget);
  if(!anaStopFlag) await researchCandidates(i,budget);
  analyzing=false; $('anaStop').style.display='none';
  $('anaProgress').textContent=anaStopFlag?'分析を中断した。':'分析が完了した。'; anaStopFlag=false;
  renderAnalysis(); maybeAI();
};

// restore autosave or start default
(function(){
  let restored=false;
  try{ const s=JSON.parse(localStorage.getItem('gomoku-state'));
    if(s&&s.moves&&s.phase){ state=s; restored=true;
      $('rule').value=state.rule;$('opening').value=state.opening;$('mode').value=state.mode;$('side').value=state.humanSide; }
  }catch(e){}
  if(!restored) state=Game.newGame({rule:'freestyle',opening:'free',mode:'ai',humanSide:'black'});
  $('anaLevel').value=anaLevel;
  loadAnaCache();
  startWorker(); render();
})();

