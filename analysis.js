// Move analysis logic: parse Rapfi output, grade moves. GPL-3.0-or-later.
// Eval convention (Rapfi): positive = side to move is better.
// "+M<n>" = proven mate for side to move in n plies; "-M<n>" = proven mated in n plies.
// Non-mate eval is clamped to +-6000; winrate = 1/(1+exp(-eval/200)) is only a
// transform of eval, NOT a measured winning probability.
(function (root) {
  'use strict';
  function parseEvalToken(tok){
    if(tok==null) return null;
    tok=String(tok).trim();
    let m=/^\+M(\d+)$/.exec(tok); if(m) return {kind:'mate',plies:+m[1],text:tok};
    m=/^-M(\d+)$/.exec(tok); if(m) return {kind:'mated',plies:+m[1],text:tok};
    m=/^[+-]?\d+$/.exec(tok); if(m) return {kind:'eval',value:parseInt(tok,10),text:tok};
    return null;
  }
  // numeric score for loss computation; mate scores sit above the eval clamp
  function score(ev){
    if(!ev) return null;
    if(ev.kind==='mate') return 10000-ev.plies;
    if(ev.kind==='mated') return -10000+ev.plies;
    return Math.max(-6000,Math.min(6000,ev.value));
  }
  function negate(ev){ // same position from the other side, one ply later
    if(!ev) return null;
    if(ev.kind==='mate') return {kind:'mated',plies:ev.plies+1,text:'-M'+(ev.plies+1)};
    if(ev.kind==='mated') return {kind:'mate',plies:ev.plies+1,text:'+M'+(ev.plies+1)}; // verified: +M5 before move, -M4 for opponent after
    return {kind:'eval',value:-ev.value,text:String(-ev.value)};
  }
  function statusOf(ev){ // proven mate / proven loss / estimate / undetermined
    if(!ev) return 'undetermined';
    if(ev.kind==='mate') return 'proven-win';
    if(ev.kind==='mated') return 'proven-loss';
    return 'estimate';
  }
  const coord=s=>{ const m=/^(\d+),(\d+)$/.exec(s||''); return m?{x:+m[1],y:+m[2]}:null; };
  // Parse one YXNBEST search output (array of lines).
  function parseSearch(lines){
    const blocks=[]; let cur=null, finalMove=null, finalEval=null, totalNodes=null;
    for(const line of lines){
      let m=/^INFO PV (\d+)$/.exec(line);
      if(m){ cur={idx:+m[1]}; continue; }
      if(cur){
        m=/^INFO NUMPV (\d+)/.exec(line); if(m) cur.numPv=+m[1];
        m=/^INFO DEPTH (\d+)/.exec(line); if(m) cur.depth=+m[1];
        m=/^INFO TOTALNODES (\d+)/.exec(line); if(m) cur.totalNodes=+m[1];
        m=/^INFO EVAL (\S+)/.exec(line); if(m) cur.eval=parseEvalToken(m[1]);
        m=/^INFO BESTLINE (.+)$/.exec(line);
        if(m) cur.pv=m[1].trim().split(/\s+/).map(coord).filter(Boolean);
        if(line==='INFO PV DONE'){ if(cur.pv&&cur.pv.length) blocks.push(cur); cur=null; }
        continue;
      }
      m=/^MESSAGE Speed .*Eval (\S+) \| Node (\S+)/.exec(line);
      if(m){ finalEval=parseEvalToken(m[1]); }
      if(/^\d+,\d+$/.exec(line)) finalMove=coord(line);
    }
    // last complete PV set: scan backwards collecting distinct idx until idx repeats
    const seen=new Set(), candBlocks=[];
    for(let i=blocks.length-1;i>=0;i--){
      const b=blocks[i];
      if(seen.has(b.idx)) break;
      seen.add(b.idx); candBlocks.unshift(b);
      if(b.idx===0) break;
    }
    let candidates=candBlocks.map(b=>({move:b.pv[0],eval:b.eval,pv:b.pv,depth:b.depth}));
    // de-duplicate by move, keep first (best-ranked) occurrence
    const seenMove=new Set();
    candidates=candidates.filter(c=>{ const k=c.move.x+','+c.move.y;
      if(seenMove.has(k)) return false; seenMove.add(k); return true; });
    candidates.sort((a,b)=>score(b.eval)-score(a.eval));
    const bestMove=finalMove||(candidates[0]&&candidates[0].move)||null;
    const bestEval=finalEval||(candidates[0]&&candidates[0].eval)||null;
    let bestPv=null;
    const match=candidates.find(c=>bestMove&&c.move.x===bestMove.x&&c.move.y===bestMove.y);
    if(match) bestPv=match.pv;
    else if(bestMove) bestPv=[bestMove];
    if(bestMove&&!match)
      candidates.unshift({move:bestMove,eval:bestEval,pv:bestPv,depth:null});
    const lastBlock=blocks[blocks.length-1];
    totalNodes=lastBlock?lastBlock.totalNodes:null;
    return {bestMove,bestEval,bestPv,candidates,
      depth:candBlocks.length?Math.max(...candBlocks.map(b=>b.depth||0)):null,
      totalNodes};
  }
  // Grade boundaries on loss = score(bestEval)-score(actualEval), mover perspective.
  // Eval scale: Rapfi valueToWinRate uses ScalingFactor (default 200, eval.cpp)
  // as a logistic transform of eval; it is not a measured win probability.
  // Boundaries are loss thresholds on that eval scale, checked on tactical positions.
  const BOUNDARIES=[ // [maxLoss, grade]
    [40,'好手'],[120,'普通'],[300,'疑問手'],[700,'悪手'],[Infinity,'敗着']];
  function gradeMove(o){
    // o: {actualMove,bestMove,bestEval,actualEval,nodesUsed,nodeBudget}
    const {actualMove,bestMove,bestEval,actualEval}=o;
    const isBestMove=actualMove&&bestMove&&actualMove.x===bestMove.x&&actualMove.y===bestMove.y;
    if(!bestEval||!actualEval){
      if(isBestMove) return {grade:'最善手',loss:0,reason:'エンジンの最善手と一致（評価値なし）',provisional:false,status:statusOf(actualEval),bestStatus:statusOf(bestEval)};
      return {grade:'未確定',loss:null,status:'undetermined',provisional:true};
    }
    const loss=score(bestEval)-score(actualEval);
    const isBest=actualMove&&bestMove&&actualMove.x===bestMove.x&&actualMove.y===bestMove.y;
    let grade, reason='';
    if(isBest){ grade='最善手'; }
    else if(bestEval.kind==='mate'&&actualEval.kind==='mate'){
      const delay=actualEval.plies-bestEval.plies;
      grade=delay<=2?'好手':delay<=10?'普通':'疑問手';
      reason='必勝は維持（'+delay+'手遅れ）';
    } else if(bestEval.kind==='mate'&&actualEval.kind!=='mate'){
      grade=(actualEval.kind==='eval'&&actualEval.value>=300)?'悪手':'敗着';
      reason='証明された必勝を逃した';
    } else if(bestEval.kind==='eval'&&actualEval.kind==='mated'){
      grade=(bestEval.kind==='eval'&&bestEval.value<=-700)?'悪手':'敗着';
      reason='証明された敗勢に入った';
    } else if(bestEval.kind==='mated'&&actualEval.kind==='mated'){
      const sooner=bestEval.plies-actualEval.plies;
      grade=sooner>10?'疑問手':'普通';
      reason='もともと証明された敗勢';
    } else {
      grade=BOUNDARIES.find(([max])=>loss<=max)[1];
      if(loss<=0) grade='好手'; // search variance: not the engine's best move
    }
    const provisional = !!(o.nodeBudget&&o.nodesUsed!=null&&
      o.nodesUsed<o.nodeBudget*0.5&&bestEval.kind==='eval'&&actualEval.kind==='eval');
    return {grade,loss,reason,provisional,
      status:statusOf(actualEval),bestStatus:statusOf(bestEval)};
  }
  function positionKey(rule,moves,prefixLen,budget){
    return rule+'|'+budget+'|'+moves.slice(0,prefixLen).map(m=>m.x+','+m.y).join(';');
  }
  const api={parseEvalToken,score,negate,statusOf,parseSearch,gradeMove,positionKey,BOUNDARIES};
  if(typeof module!=='undefined'&&module.exports) module.exports=api; else root.Analysis=api;
})(typeof window!=='undefined'?window:this);
