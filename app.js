// Play UI. GPL-3.0-or-later.
'use strict';
const $=id=>document.getElementById(id);
const AI_NODES=500000, CHOICE_NODES=100000;
let state=null, worker=null, workerReady=false, searchSeq=0, pending=null, lastBest=null, thinkTimer=null, thinkStart=0;
let statusMsg='';

function startWorker(){
  workerReady=false; worker=new Worker('app-worker.js');
  worker.onmessage=ev=>{ const d=ev.data;
    if(d.type==='ready'){ workerReady=true; render(); maybeAI(); }
    else if(d.type==='progress'){ const m=/INFO BESTLINE\s+(\d+),(\d+)/.exec(d.line); if(m) lastBest={x:+m[1],y:+m[2]}; }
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
    lastBest=null; pending={id:++searchSeq,resolve};
    startThinkUI();
    worker.postMessage({type:'search',id:pending.id,rule:state.rule==='renju'?4:0,nodes,own,opp});
  });
}
function startThinkUI(){ thinkStart=Date.now(); $('interrupt').style.display='';
  clearInterval(thinkTimer); thinkTimer=setInterval(renderStatus,500); renderStatus(); }
function stopThinkUI(){ $('interrupt').style.display='none'; clearInterval(thinkTimer); }
$('interrupt').onclick=()=>{
  if(!pending) return;
  const p=pending; pending=null; stopThinkUI();
  worker.terminate(); startWorker(); // reload engine (cached) for next search
  const mv=lastBest||firstLegal();
  p.resolve({move:mv?mv.x+','+mv.y:'',evalLine:'',interrupted:true});
};
function firstLegal(){ const b=Rules.boardFromMoves(state.moves);
  for(let r=0;r<8;r++)for(let y=7-r;y<=7+r;y++)for(let x=7-r;x<=7+r;x++)
    if(x>=0&&x<15&&y>=0&&y<15&&Rules.evaluateMove(b,x,y,Game.turnColor(state),state.rule).legal) return {x,y};
  return null; }
function parseEval(line){ const m=/INFO EVAL\s+([+-]?M?\d+)/.exec(line||''); if(!m) return 0;
  if(m[1].includes('M')) return m[1].startsWith('-')?-100000:100000; return parseInt(m[1],10); }

async function maybeAI(){
  if(!state||state.mode!=='ai'||!workerReady||pending) return;
  const place=Game.actorToPlace(state), choose=Game.actorToChoose(state);
  if(place==='B'){
    const nodes=(state.phase==='play')?AI_NODES:CHOICE_NODES;
    const r=await engineSearch(nodes);
    const m=/(\d+),(\d+)/.exec(r.move||'');
    const mv=m?{x:+m[1],y:+m[2]}:firstLegal();
    if(mv){ const res=Game.applyMove(state,mv.x,mv.y);
      if(!res.ok){ const f=firstLegal(); if(f) Game.applyMove(state,f.x,f.y); } }
    save(); render(); maybeAI();
  } else if(choose==='B'){
    // Evaluate position for side to move (white). Choose colour by eval; add2 if balanced (choice1).
    const r=await engineSearch(CHOICE_NODES);
    const ev=parseEval(r.evalLine); // positive = white (side to move) is better
    let choice;
    if(state.phase==='swapChoice1'&&Math.abs(ev)<=150) choice='add2';
    else choice=ev>0?'white':'black';
    statusMsg='AIの選択: '+(choice==='add2'?'2手追加します':choice==='white'?'白を取ります':'黒を取ります');
    Game.applyChoice(state,choice); save(); render(); maybeAI();
  }
}
function actorName(a){
  if(state.mode==='ai') return a==='A'?'あなた':'AI';
  return a==='A'?'先手側':'後手側';
}
function statusText(){
  if(!workerReady&&state.mode==='ai') return 'エンジン読み込み中…（初回は約40MBの読み込みがあります）';
  if(pending) return 'AI思考中… '+Math.round((Date.now()-thinkStart)/1000)+'秒';
  if(state.phase==='finished')
    return '対局終了：'+(state.winner===0?'引き分け':(state.winner===Rules.BLACK?'黒':'白')+'の勝ち')+'（'+state.winReason+'）';
  if(state.phase==='swap3') return actorName(state.proposer)+'が開局の3手（黒・白・黒）を置いています（'+(state.moves.length+1)+'手目）';
  if(state.phase==='swapChoice1') return actorName(state.chooser)+'の選択です：黒を取る／白を取る／2手追加する';
  if(state.phase==='swapAdd2') return actorName(state.chooser)+'が追加の2手（白・黒）を置いています';
  if(state.phase==='swapChoice2') return actorName(state.proposer)+'の選択です：黒を取る／白を取る';
  const c=Game.turnColor(state);
  return (c===Rules.BLACK?'黒':'白')+'の手番（'+actorName(Game.actorToPlace(state))+'）';
}
function renderStatus(){ $('status').textContent=(statusMsg?statusMsg+'　':'')+statusText(); }
function draw(){
  const cv=$('board'), size=Math.min(window.innerWidth*0.96,560), dpr=window.devicePixelRatio||1;
  cv.style.width=size+'px'; cv.style.height=size+'px'; cv.width=size*dpr; cv.height=size*dpr;
  const ctx=cv.getContext('2d'); ctx.scale(dpr,dpr);
  const pad=size*0.045, step=(size-2*pad)/14;
  ctx.fillStyle='#dcb35c'; ctx.fillRect(0,0,size,size);
  ctx.strokeStyle='#333'; ctx.lineWidth=1;
  for(let i=0;i<15;i++){ ctx.beginPath();ctx.moveTo(pad+i*step,pad);ctx.lineTo(pad+i*step,pad+14*step);ctx.stroke();
    ctx.beginPath();ctx.moveTo(pad,pad+i*step);ctx.lineTo(pad+14*step,pad+i*step);ctx.stroke(); }
  ctx.fillStyle='#333'; ctx.font=(step*0.42)+'px sans-serif'; ctx.textAlign='center';
  for(let i=0;i<15;i++){ ctx.fillText('abcdefghijklmno'[i],pad+i*step,pad-4);
    ctx.fillText(String(15-i),pad-step*0.62,pad+i*step+step*0.15); }
  [3,7,11].forEach(x=>[3,7,11].forEach(y=>{ctx.beginPath();ctx.arc(pad+x*step,pad+y*step,step*0.09,0,7);ctx.fill();}));
  // forbidden points (renju, black to move or opening black stone)
  if(state.rule==='renju'&&state.phase!=='finished'&&Game.turnColor(state)===Rules.BLACK){
    const board=Rules.boardFromMoves(state.moves);
    ctx.strokeStyle='#c00'; ctx.lineWidth=2;
    for(const p of Rules.forbiddenPoints(board)){
      const cx=pad+p.x*step, cy=pad+p.y*step, r=step*0.28;
      ctx.beginPath();ctx.moveTo(cx-r,cy-r);ctx.lineTo(cx+r,cy+r);ctx.moveTo(cx+r,cy-r);ctx.lineTo(cx-r,cy+r);ctx.stroke();
    }
  }
  state.moves.forEach((m,i)=>{
    const cx=pad+m.x*step, cy=pad+m.y*step, r=step*0.46;
    const g=ctx.createRadialGradient(cx-r*0.3,cy-r*0.3,r*0.1,cx,cy,r);
    if(i%2===0){ g.addColorStop(0,'#666'); g.addColorStop(1,'#000'); }
    else { g.addColorStop(0,'#fff'); g.addColorStop(1,'#bbb'); }
    ctx.fillStyle=g; ctx.beginPath(); ctx.arc(cx,cy,r,0,7); ctx.fill();
    ctx.strokeStyle='#333'; ctx.lineWidth=1; ctx.stroke();
    if(i===state.moves.length-1){ ctx.strokeStyle='#c00'; ctx.lineWidth=2;
      ctx.beginPath(); ctx.arc(cx,cy,r*0.45,0,7); ctx.stroke(); }
  });
  cv._pad=pad; cv._step=step; cv._size=size;
}
function render(){
  if(!state) return;
  draw(); renderStatus();
  $('kifu').textContent=state.moves.map((m,i)=>(i+1)+' '+(i%2===0?'黒':'白')+' '+Rules.coordName(m.x,m.y)).join('\n')||'（まだ着手がありません）';
  const choose=Game.actorToChoose(state);
  const showChoice=choose&&(state.mode==='hh'||choose==='A');
  $('choice').style.display=showChoice?'':'none';
  $('choiceAdd2').style.display=state.phase==='swapChoice1'?'':'none';
}
function save(){ try{ localStorage.setItem('gomoku-state',JSON.stringify(state)); }catch(e){} }
function newGameFromUI(){
  state=Game.newGame({rule:$('rule').value,opening:$('opening').value,mode:$('mode').value,humanSide:$('side').value});
  statusMsg=''; save(); render(); maybeAI();
}
$('new').onclick=newGameFromUI;
$('rematch').onclick=newGameFromUI;
$('undo').onclick=()=>{ if(pending) return; const r=Game.undo(state);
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
  state=r.state; $('rule').value=state.rule; $('opening').value=state.opening;
  $('mode').value=state.mode; $('side').value=state.humanSide;
  statusMsg='棋譜を読み込みました'; save(); render(); maybeAI(); };
$('board').addEventListener('click',ev=>{
  if(pending||!state) return;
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
// restore autosave or start default
(function(){
  let restored=false;
  try{ const s=JSON.parse(localStorage.getItem('gomoku-state'));
    if(s&&s.moves&&s.phase){ state=s; restored=true;
      $('rule').value=state.rule;$('opening').value=state.opening;$('mode').value=state.mode;$('side').value=state.humanSide; }
  }catch(e){}
  if(!restored) state=Game.newGame({rule:'freestyle',opening:'free',mode:'ai',humanSide:'black'});
  startWorker(); render();
})();
