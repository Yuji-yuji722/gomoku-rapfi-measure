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
  // Node budget vs displayed nodes (2026-12-21): the engine does search
  // to the budget, but it stops mid-MultiPV-set when the budget hits.
  // E.g. budget 2,000,000: depth 19 PV0 finished at 1,506,309 nodes,
  // PV1..4 were still running when 2,000,000 was reached, so no further
  // INFO block was printed and the last complete block showed only
  // 1,506,309. The true total is in the final MESSAGE line
  // ("Node 2000K", truncated to K by Rapfi nodesText). Taking
  // totalNodes from the last block therefore under-reports and looks
  // like the search stopped early. Use the maximum of every
  // TOTALNODES seen and the MESSAGE node count.
  function parseSearch(lines){
    const blocks=[]; let cur=null, finalMove=null, finalEval=null, totalNodes=null;
    const noteNodes=n=>{ if(n!=null&&isFinite(n))
      totalNodes=totalNodes==null?n:Math.max(totalNodes,n); };
    for(const line of lines){
      let m=/^INFO PV (\d+)$/.exec(line);
      if(m){ cur={idx:+m[1]}; continue; }
      if(cur){
        m=/^INFO NUMPV (\d+)/.exec(line); if(m) cur.numPv=+m[1];
        m=/^INFO DEPTH (\d+)/.exec(line); if(m) cur.depth=+m[1];
        m=/^INFO TOTALNODES (\d+)/.exec(line);
        if(m){ cur.totalNodes=+m[1]; noteNodes(cur.totalNodes); }
        m=/^INFO EVAL (\S+)/.exec(line); if(m) cur.eval=parseEvalToken(m[1]);
        m=/^INFO BESTLINE (.+)$/.exec(line);
        if(m) cur.pv=m[1].trim().split(/\s+/).map(coord).filter(Boolean);
        if(line==='INFO PV DONE'){ if(cur.pv&&cur.pv.length) blocks.push(cur); cur=null; }
        continue;
      }
      m=/^MESSAGE Speed .*Eval (\S+) \| Node (\d+(?:\.\d+)?)([KM]?)/.exec(line);
      if(m){ finalEval=parseEvalToken(m[1]);
        noteNodes(Math.round(parseFloat(m[2])*
          (m[3]==='M'?1000000:m[3]==='K'?1000:1))); }
      if(/^\d+,\d+$/.exec(line)) finalMove=coord(line);
    }
    // Candidate blocks: the last MultiPV set may be partial (budget hit
    // mid-set, e.g. only PV0 of the deepest depth). Then keep the
    // previous complete set for the other candidates and replace its
    // PV0 with the newest deepest block, instead of losing candidates.
    const sets=[]; let set=null;
    for(const b of blocks){
      if(b.idx===0||!set){ set=[]; sets.push(set); }
      if(!set.some(x=>x.idx===b.idx)) set.push(b);
    }
    let candBlocks=sets.length?sets[sets.length-1]:[];
    const want=candBlocks.length&&candBlocks[0].numPv?candBlocks[0].numPv:null;
    if(want&&candBlocks.length<want&&sets.length>1){
      const prev=sets[sets.length-2];
      const byIdx=new Map(prev.map(b=>[b.idx,b]));
      for(const b of candBlocks) byIdx.set(b.idx,b);
      candBlocks=[...byIdx.values()].sort((a,b)=>a.idx-b.idx);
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
    return {bestMove,bestEval,bestPv,candidates,
      depth:candBlocks.length?Math.max(...candBlocks.map(b=>b.depth||0)):null,
      totalNodes};
  }
  // Grade boundaries on loss = score(bestEval)-score(actualEval), mover perspective.
  // Eval scale: Rapfi valueToWinRate uses ScalingFactor (default 200, eval.cpp)
  // as a logistic transform of eval; it is not a measured win probability.
  // Boundaries are loss thresholds on that eval scale, checked on tactical positions.
  // 敗着 definition (user, 2026-12-20): only a move after which the
  // opponent's win becomes proven (actualEval is mated) when it was not
  // proven before the move (bestEval is not mated). A large eval loss
  // without a proven opponent win is 悪手, however large.
  const BOUNDARIES=[ // [maxLoss, grade]
    [40,'好手'],[120,'普通'],[300,'疑問手'],[Infinity,'悪手']];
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
    } else if(actualEval.kind==='mated'&&bestEval.kind!=='mated'){
      // opponent's win was not proven before, is proven after: 敗着.
      // Includes throwing away own proven mate into a proven loss.
      grade='敗着';
      reason=bestEval.kind==='mate'?'必勝を逃して、相手の勝ちが読み切れるようになった'
        :'相手の勝ちが読み切れるようになった';
    } else if(bestEval.kind==='mate'&&actualEval.kind!=='mate'){
      grade='悪手'; // missed own mate, but no proven opponent win
      reason='必勝を逃した';
    } else if(bestEval.kind==='mated'&&actualEval.kind==='mated'){
      const sooner=bestEval.plies-actualEval.plies;
      grade=sooner>10?'疑問手':'普通';
      reason='もともと敗勢';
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
  // Engine identity for saved analysis: bump when engine/network changes so
  // stale results from a different engine are never restored.
  // -3: saved analysis before this may hold mate bounds leaked from
  // candidate progress lines (2026-12-24); discard and recompute.
  const ENGINE_VERSION='rapfi-1387d11-mix9svq-3';
  // 5.6: mate distance is an upper bound ("within n plies"), not exact.
  // Evidence (2026-12-21): Rapfi types.h encodes mate_in(ply)=VALUE_MATE-ply
  // and iohelper prints +M(VALUE_MATE-value); the search returns the first
  // proven bound it finds, not the shortest mate. On the reported position
  // (1.h8 h7 2.i9 i8 3.g7 f6, black to move) native Rapfi at depth 18
  // returned +M51 with a 19-move PV; more search gave +M49, and extending
  // the PV move by move reached five in 31. So +M49 was a true upper bound
  // but stale next to the shown 31-move line: an app display bug.
  // tightenMate: once a shown PV actually reaches five in N moves, the
  // displayed mate number must not exceed N.
  function tightenMate(ev,pv,endsInWin){
    if(!ev||(ev.kind!=='mate'&&ev.kind!=='mated')) return ev;
    if(!endsInWin||!pv||!pv.length) return ev;
    // The proven bound and the shown line are both upper bounds on the
    // mate; display the smaller. A longer shown PV is a non-fastest
    // line, not evidence the mate takes that long (2026-12-21:
    // -M26 then +M31 after one ply is impossible; bound must carry).
    const plies=Math.min(ev.plies,pv.length);
    return {kind:ev.kind,plies,
      text:(ev.kind==='mate'?'+M':'-M')+plies};
  }
  // Mate bound carried across consecutive positions of one game line.
  // prev: {moves, winnerBlack, bound, pvFirst} = mate proven within
  // `bound` plies at prev.moves. After the losing side moves, the
  // bound drops by 1 whatever they play. After the winning side
  // moves, it drops by 1 only if they followed the proven PV first
  // move; a deviation may throw the mate away, so the carry resets.
  // Undo / branch / import (moves not an extension of prev.moves)
  // also reset. Returns the bound at `moves`, or null.
  function mateWinnerBlack(ev,movesLen){
    if(!ev||(ev.kind!=='mate'&&ev.kind!=='mated')) return null;
    const moverBlack=movesLen%2===0;
    return ev.kind==='mate'?moverBlack:!moverBlack;
  }
  function carryMateBound(prev,moves){
    if(!prev||!moves||moves.length<prev.moves.length) return null;
    for(let i=0;i<prev.moves.length;i++)
      if(moves[i].x!==prev.moves[i].x||moves[i].y!==prev.moves[i].y)
        return null; // branch / import / different game
    let bound=prev.bound;
    for(let ply=prev.moves.length;ply<moves.length;ply++){
      const moverBlack=ply%2===0;
      if(moverBlack===prev.winnerBlack){
        const first=ply===prev.moves.length?prev.pvFirst:null;
        if(!first||moves[ply].x!==first.x||moves[ply].y!==first.y)
          return null; // winner deviated: mate no longer proven
      }
      bound--;
      if(bound<0) return null;
    }
    return bound;
  }
  function capMateEval(ev,bound){
    if(!ev||(ev.kind!=='mate'&&ev.kind!=='mated')||bound==null) return ev;
    const plies=Math.min(ev.plies,bound);
    return {kind:ev.kind,plies,text:(ev.kind==='mate'?'+M':'-M')+plies};
  }
  // Displayed mate eval: min(engine bound, carried bound, PV length
  // when it reaches five). A carried bound also proves the mate
  // before the new search does, so it supplies the eval then.
  function effectiveMateEval(ev,movesLen,carry,pv,endsInWin){
    let out=tightenMate(ev,pv,endsInWin);
    if(!carry||carry.bound==null) return out;
    const winnerBlack=carry.winnerBlack;
    if(!out||(out.kind!=='mate'&&out.kind!=='mated')){
      const moverBlack=movesLen%2===0;
      const kind=winnerBlack===moverBlack?'mate':'mated';
      out={kind,plies:carry.bound,
        text:(kind==='mate'?'+M':'-M')+carry.bound};
      return tightenMate(out,pv,endsInWin);
    }
    if(mateWinnerBlack(out,movesLen)!==winnerBlack) return out;
    return capMateEval(out,carry.bound);
  }
  // Single source of truth for every mate display (2026-12-21,
  // screenshot -M30 with a 36-move PV/board and note "36手").
  // Root cause: the proven bound and the shown line were separate
  // pieces of state updated by different searches (extension built
  // a 36-move line under an older bound; mate refinement later
  // shortened the bound to 30; render combined them as one line).
  // Every renderer must take {eval,pv,note} from here, never pair
  // a bound with a PV itself. Invariant: if the displayed PV
  // reaches five, displayed mate plies == PV length. If the bound
  // is shorter than the known winning line, that line is NOT the
  // bound's line: it is withheld from pv (kept as knownLine) and
  // the note says so, until reconstruction finds a line within
  // the bound. A truncated PV is a prefix only (state incomplete).
  function mateDisplayState(ev,pv,endsInWin){
    pv=(pv||[]).slice();
    if(!ev||(ev.kind!=='mate'&&ev.kind!=='mated'))
      return {state:'none',eval:ev||null,pv,bound:null,
        lineLength:null,knownLine:null,note:''};
    const bound=ev.plies;
    if(endsInWin&&pv.length&&pv.length<=bound){
      const shown={kind:ev.kind,plies:pv.length,
        text:(ev.kind==='mate'?'+M':'-M')+pv.length};
      return {state:'consistent',eval:shown,pv,bound:pv.length,
        lineLength:pv.length,knownLine:pv,
        note:'読み筋を最後まで調べた（'+pv.length+'手）'};
    }
    // A line longer than the proven bound is never shown, whether or
    // not it reaches five: during extension/reconstruction the trial
    // line grows past the bound (video 2027-01-02: +M20 with 34
    // numbered stones covering the board) and repainting it ply by
    // ply makes the board jump around. Withhold it until a line
    // within the bound is found.
    if(pv.length>bound){
      return {state:'bound-shorter-than-line',eval:ev,pv:[],
        bound,lineLength:pv.length,knownLine:pv,
        note:endsInWin?
          '最速の読み筋を調べ直している（手元の勝ち筋は'+
            pv.length+'手で最速ではない）':
          '最速の読み筋を調べ直している（手元の読み筋は'+
            pv.length+'手で、詰み手数より長い）'};
    }
    return {state:'line-incomplete',eval:ev,pv,bound,
      lineLength:pv.length||null,knownLine:pv.length?pv:null,
      note:pv.length?'読み筋は'+pv.length+'手まで（続きを調べている）':''};
  }
  function mateDisplayInvariant(st,endsInWin){
    if(!st||!st.eval||(st.eval.kind!=='mate'&&st.eval.kind!=='mated'))
      return true;
    if(st.state==='consistent')
      return endsInWin&&st.pv.length===st.eval.plies;
    if(st.state==='bound-shorter-than-line')
      return st.pv.length===0&&st.bound<st.lineLength&&
        st.eval.plies===st.bound;
    return st.state==='line-incomplete'&&!endsInWin;
  }
  function evalText(ev){
    if(!ev) return '未確定';
    if(ev.kind==='mate') return '+M'+ev.plies+'（'+ev.plies+'手以内に必ず勝てる）';
    if(ev.kind==='mated') return '-M'+ev.plies+'（'+ev.plies+'手以内に必ず負ける）';
    return (ev.value>0?'+':'')+ev.value+'（推定）';
  }
  // 5.5: merge equal-budget re-search results over MultiPV candidates.
  // researched: [{move,eval,depth,pv}] with eval from mover perspective.
  // Returns candidates sorted by re-searched eval where available.
  function mergeResearched(candidates,researched){
    const byKey=new Map((researched||[]).map(r=>[r.move.x+','+r.move.y,r]));
    const merged=candidates.map(c=>{
      const r=byKey.get(c.move.x+','+c.move.y);
      return r?{move:c.move,eval:r.eval,depth:r.depth,pv:r.pv||c.pv,researched:true}
              :{...c,researched:false};
    });
    // researched moves not in candidate list (e.g. actual move) are appended
    for(const r of researched||[])
      if(!merged.some(c=>c.move.x===r.move.x&&c.move.y===r.move.y))
        merged.push({move:r.move,eval:r.eval,depth:r.depth,pv:r.pv,researched:true});
    merged.sort((a,b)=>(score(b.eval)??-Infinity)-(score(a.eval)??-Infinity));
    return merged;
  }
  // 5.7: serialize analysis cache (Map key->entry) with version + caps.
  // Oldest entries (Map insertion order) are evicted first.
  const CACHE_MAX_ENTRIES=200, CACHE_MAX_CHARS=1500000;
  function serializeCache(cache,version){
    let entries=[...cache.entries()];
    if(entries.length>CACHE_MAX_ENTRIES) entries=entries.slice(-CACHE_MAX_ENTRIES);
    let s=JSON.stringify({version:version||ENGINE_VERSION,entries});
    while(s.length>CACHE_MAX_CHARS&&entries.length>1){
      entries=entries.slice(Math.ceil(entries.length/4));
      s=JSON.stringify({version:version||ENGINE_VERSION,entries});
    }
    return s;
  }
  function deserializeCache(json,version){
    try{
      const d=JSON.parse(json);
      if(!d||d.version!==(version||ENGINE_VERSION)||!Array.isArray(d.entries))
        return new Map();
      return new Map(d.entries.filter(e=>Array.isArray(e)&&e.length===2&&
        typeof e[0]==='string'&&e[1]&&e[1].search));
    }catch(e){ return new Map(); }
  }
  // Extension candidates: MultiPV entries, eval from mover side.
  // Fundamental redesign (2026-12-21, +M17 PV stopped at 15): the mate
  // number is an upper bound for SOME line, not for the shown prefix,
  // so any bound-based rejection can abandon a proven mate (exact
  // position traced with native Rapfi: at PV15 the defender candidates
  // were -M6 with only 2 plies left under +M17, and the true line
  // reaches five at 21). Never reject a mate candidate for its bound:
  // prefer bounds within the remaining plies, then fastest win /
  // slowest loss. Dead ends are handled by backtracking in extendPv,
  // not by giving up.
  function sortedExtensionCandidates(candidates,remaining,winnerMover){
    const mate=(candidates||[]).filter(c=>c&&c.move&&c.eval&&
      c.eval.kind===(winnerMover?'mate':'mated'));
    mate.sort((a,b)=>{
      const aw=a.eval.plies<=remaining?0:1, bw=b.eval.plies<=remaining?0:1;
      if(aw!==bw) return aw-bw;
      return winnerMover?a.eval.plies-b.eval.plies:b.eval.plies-a.eval.plies;
    });
    const seen=new Set();
    return mate.filter(c=>{const k=c.move.x+','+c.move.y;
      if(seen.has(k)) return false; seen.add(k); return true;});
  }
  function chooseExtensionCandidate(candidates,remaining,winnerMover){
    return sortedExtensionCandidates(candidates,remaining,winnerMover)[0]||null;
  }
  // Trim moves after the five completion (first winning prefix wins).
  function trimToWin(pv,isWin){
    pv=(pv||[]).slice();
    for(let n=1;n<=pv.length;n++) if(isWin(pv.slice(0,n))) return pv.slice(0,n);
    return pv;
  }
  // Extend a truncated mate PV to the five completion.
  // searchBest(pv) -> {candidates:[{move,eval,pv}]} | move | null.
  // At each ply the engine's mate candidates are tried in order,
  // appending each candidate's own PV; if a later ply has no mate
  // candidate (dead end), backtrack to the previous ply and try its
  // next candidate. Only interruption (null), exhausting every
  // alternative, or the board-size cap stops the extension.
  // Reconstruction mode (o.reconstruct, 2026-12-23): the bound
  // o.matePlies was proven for THIS position and a longer winning
  // line is already known, so the goal is a line within the bound.
  // Passing the bound without five is a dead end: backtrack and try
  // another candidate at an earlier ply. (Normal extension must NOT
  // do this: its bound may belong to another line, and rejecting by
  // bound abandoned proven mates, traced 2026-12-21.) If every
  // alternative is exhausted -- e.g. the bound itself was wrong --
  // no winning line is returned and the caller shows the known
  // longer line honestly. Candidate bounds are loose, so candidates
  // claiming more than the remaining plies are still tried (after
  // fitting ones); only the actual line length is capped.
  async function extendPv(o){
    const reconstruct=!!o.reconstruct&&o.matePlies!=null;
    const max=reconstruct?Math.min(o.maxPlies||225,o.matePlies)
      :(o.maxPlies||225);
    let pv=trimToWin(o.pv||[],o.isWin);
    if(o.isWin(pv)) return pv;
    const frames=[]; // {before, candidates, idx}
    const dead=new Set();
    const sig=p=>p.map(m=>m.x+','+m.y).join(';');
    const occupied=(p,m)=>p.some(q=>q.x===m.x&&q.y===m.y);
    function appendCandidate(before,cand){
      // Append only the candidate move, then re-search: appending the
      // candidate's whole PV can produce a much longer line than the
      // mate bound (traced: +M21 position reached five only at 33).
      let line=[cand.move];
      const out=before.slice();
      for(const m of line){
        if(out.length>=max||occupied(out,m)) break;
        out.push(m);
        if(o.isWin(out)) break;
      }
      return out.length>before.length?out:null;
    }
    function backtrack(){
      while(frames.length){
        const f=frames[frames.length-1];
        f.idx++;
        while(f.idx<f.candidates.length){
          const next=appendCandidate(f.before,f.candidates[f.idx]);
          if(next&&!dead.has(sig(next))){ pv=next; return true; }
          f.idx++;
        }
        dead.add(sig(f.before));
        frames.pop();
      }
      return false;
    }
    for(let iter=0;iter<600;iter++){
      if(o.isWin(pv)&&(!reconstruct||pv.length<=max))
        return trimToWin(pv,o.isWin);
      if(pv.length>=max){ dead.add(sig(pv));
        if(!backtrack()) break; continue; }
      if(reconstruct){
        // Five can only be completed on the winner's move: with the
        // defender to move, at least 2 plies must remain.
        const winnerMover=(o.mateKind==='mate')===(pv.length%2===0);
        if(max-pv.length<(winnerMover?1:2)){ dead.add(sig(pv));
          if(!backtrack()) break; continue; }
      }
      const r=await o.searchBest(pv.slice());
      if(!r) break; // interrupted (pause / move / toggle)
      let cands;
      if(r.candidates){
        const winnerMover=(o.mateKind==='mate')===(pv.length%2===0);
        cands=sortedExtensionCandidates(r.candidates,
          (o.matePlies||max)-pv.length,winnerMover);
      }else if(r.x!=null){
        cands=[{move:r,pv:[r]}];
      }else break;
      cands=cands.filter(c=>!occupied(pv,c.move));
      if(!cands.length){ dead.add(sig(pv)); if(!backtrack()) break; continue; }
      const frame={before:pv.slice(),candidates:cands,idx:0};
      frames.push(frame);
      let next=null;
      while(frame.idx<cands.length&&
            !(next=appendCandidate(frame.before,cands[frame.idx]))&&
            ++frame.idx<cands.length){}
      if(!next||dead.has(sig(next))){ if(!backtrack()) break; continue; }
      pv=next;
    }
    return trimToWin(pv,o.isWin);
  }
  const api={parseEvalToken,score,negate,statusOf,parseSearch,gradeMove,positionKey,extendPv,tightenMate,mateDisplayState,mateDisplayInvariant,mateWinnerBlack,carryMateBound,capMateEval,effectiveMateEval,chooseExtensionCandidate,sortedExtensionCandidates,trimToWin,
    BOUNDARIES,ENGINE_VERSION,evalText,mergeResearched,serializeCache,deserializeCache,
    CACHE_MAX_ENTRIES,CACHE_MAX_CHARS};
  if(typeof module!=='undefined'&&module.exports) module.exports=api; else root.Analysis=api;
})(typeof window!=='undefined'?window:this);
