// 7.1 Learning features: practice from mistakes, best-move quiz,
// saved positions, weakness aggregation. GPL-3.0-or-later.
// Everything here is derived from actual engine analysis results and
// board patterns; it never invents evaluations or conclusions.
(function (root) {
  'use strict';
  const Rules = (typeof module!=='undefined'&&module.exports) ? require('./rules.js') : root.Rules;
  const Analysis = (typeof module!=='undefined'&&module.exports) ? require('./analysis.js') : root.Analysis;
  const Explain = (typeof module!=='undefined'&&module.exports) ? require('./explain.js') : root.Explain;

  const MISTAKE_GRADES=['疑問手','悪手','敗着'];
  const isMistakeGrade=g=>MISTAKE_GRADES.includes(g);
  // Grade under the current definition (敗着 only when the opponent's win
  // became proven). Recompute from stored evals when available; legacy
  // entries recorded before 2026-12-20 have no actualEval, so a stored
  // 敗着 there cannot be confirmed under the new definition and counts
  // as 悪手 until the game is analysed again.
  function effectiveGrade(e){
    if(e.bestEval&&e.actualEval)
      return Analysis.gradeMove({actualMove:e.actualMove,bestMove:e.bestMove,
        bestEval:e.bestEval,actualEval:e.actualEval}).grade;
    if(e.grade==='敗着'&&!e.actualEval) return '悪手';
    return e.grade;
  }
  const same=(a,b)=>!!a&&!!b&&a.x===b.x&&a.y===b.y;

  // Phase by move number (1-based). Taraguchi opening moves are excluded
  // from analysis before this is ever called.
  function phaseOf(moveIndex){ // 0-based
    const n=moveIndex+1;
    return n<=10?'序盤':n<=30?'中盤':'終盤';
  }

  // Classify why a move was a mistake, from engine result + patterns.
  // o: {rule,moves(before),moveIndex,actualMove,bestMove,bestEval,actualEval,grade,reason}
  function classifyMistake(o){
    if(o.bestEval&&o.bestEval.kind==='mate'&&
       !(o.actualEval&&o.actualEval.kind==='mate')) return '必勝を逃した';
    const ex=Explain.explainMove({rule:o.rule,moves:o.moves,moveIndex:o.moveIndex,
      actualMove:o.actualMove,bestMove:o.bestMove,bestEval:o.bestEval,
      actualEval:o.actualEval,grade:o.grade,reason:o.reason});
    const t=ex.threats, actual=o.actualMove, best=o.bestMove;
    const inList=(list,m)=>!!m&&list.some(p=>same(p,m));
    const actualMakesFive=ex.actualPat&&ex.actualPat.five;
    if(t.five.length&&!inList(t.five,actual)&&!actualMakesFive)
      return '相手の四を止めなかった';
    if(inList(t.four,best)&&!inList(t.four,actual)&&
       !(ex.actualPat&&ex.actualPat.fourTotal))
      return '相手の四作りを止めなかった';
    if(inList(t.openThree,best)&&!inList(t.openThree,actual)&&
       !(ex.actualPat&&ex.actualPat.fourTotal))
      return '相手の三の伸びを止めなかった';
    if(o.actualEval&&o.actualEval.kind==='mated'&&
       !(o.bestEval&&o.bestEval.kind==='mated')) return '敗勢に入った';
    if(ex.bestPat&&ex.actualPat&&ex.bestPat.score>=ex.actualPat.score+18)
      return '自分の強い形を作り損ねた';
    if(o.rule==='renju'&&o.moveIndex%2===0){
      const board=Rules.boardFromMoves(o.moves);
      if(Rules.forbiddenPoints(board).length) return '禁手が絡む局面';
    }
    return 'その他';
  }

  // Practice game state: position before move i, human plays that colour
  // against the AI. Original state is preserved by the caller.
  function makePracticeState(state,i){
    const humanBlack=i%2===0;
    const s=JSON.parse(JSON.stringify(state));
    s.moves=state.moves.slice(0,i);
    s.mode='ai';
    s.humanSide=humanBlack?'black':'white';
    s.blackPlayer=humanBlack?'A':'B';
    s.whitePlayer=humanBlack?'B':'A';
    s.phase='play'; s.winner=null; s.winReason=null;
    s.swapResolvedAt=i; // undo cannot go before the practice start
    if(s.provisional) s.provisional=s.provisional.filter(k=>k<i);
    s.practice={fromMove:i+1};
    return s;
  }
  // Practice from an arbitrary saved position; human is the side to move.
  function makePracticeFromPosition(pos){
    const i=pos.moves.length, humanBlack=i%2===0;
    return {rule:pos.rule,mode:'ai',opening:'free',
      humanSide:humanBlack?'black':'white',
      moves:pos.moves.map(m=>({x:m.x,y:m.y})),phase:'play',
      proposer:humanBlack?'A':'B',chooser:humanBlack?'B':'A',
      blackPlayer:humanBlack?'A':'B',whitePlayer:humanBlack?'B':'A',
      swapResolvedAt:i,winner:null,winReason:null,openingMoves:0,tara:null,
      practice:{fromSaved:pos.id||null,label:pos.label||''}};
  }

  function makeSavedPosition(o){
    // o: {id,date,label,rule,moves,bestMove,bestEval,candidates,actualMove,grade}
    return {id:o.id,date:o.date,label:o.label||'',rule:o.rule,
      moves:o.moves.map(m=>({x:m.x,y:m.y})),
      bestMove:o.bestMove||null,bestEval:o.bestEval||null,
      candidates:o.candidates||null,
      actualMove:o.actualMove||null,grade:o.grade||null};
  }
  const SAVED_MAX=100, GAMES_MAX=30;
  function serializeSaved(list){ return JSON.stringify((list||[]).slice(-SAVED_MAX)); }
  function deserializeSaved(json){
    try{ const d=JSON.parse(json);
      if(!Array.isArray(d)) return [];
      return d.filter(p=>p&&Array.isArray(p.moves)&&
        (p.rule==='renju'||p.rule==='freestyle')).slice(-SAVED_MAX);
    }catch(e){ return []; }
  }
  function serializeGames(list){ return JSON.stringify((list||[]).slice(-GAMES_MAX)); }
  function deserializeGames(json){
    try{ const d=JSON.parse(json);
      if(!Array.isArray(d)) return [];
      return d.filter(g=>g&&Array.isArray(g.moves)&&Array.isArray(g.entries))
        .slice(-GAMES_MAX);
    }catch(e){ return []; }
  }
  // Insert/replace a game record (same rule+moves = same game).
  function upsertGame(list,rec){
    const key=g=>g.rule+'|'+g.moves.map(m=>m.x+','+m.y).join(';');
    const out=(list||[]).filter(g=>key(g)!==key(rec));
    out.push(rec);
    return out.slice(-GAMES_MAX);
  }

  // Weakness aggregation over stored analysed games. Only the user's own
  // moves (entry.isHuman) count. Sample sizes are returned so the UI can
  // state them; no conclusion is drawn from an empty sample.
  function aggregateWeakness(games){
    const gradeCounts={},typeCounts={},phaseMoves={},phaseMistakes={};
    let moveCount=0,mistakeCount=0,lossSum=0,lossCount=0;
    const recent=[];
    for(const g of games||[]){
      let gMistakes=0,gMoves=0,gLoss=0,gLossN=0;
      for(const e of g.entries){
        if(!e.isHuman) continue;
        gMoves++; moveCount++;
        const grade=effectiveGrade(e);
        gradeCounts[grade]=(gradeCounts[grade]||0)+1;
        const ph=phaseOf(e.i);
        phaseMoves[ph]=(phaseMoves[ph]||0)+1;
        if(e.loss!=null&&isFinite(e.loss)){ lossSum+=Math.max(0,e.loss); lossCount++;
          gLoss+=Math.max(0,e.loss); gLossN++; }
        if(isMistakeGrade(grade)){
          gMistakes++; mistakeCount++;
          phaseMistakes[ph]=(phaseMistakes[ph]||0)+1;
          if(e.type) typeCounts[e.type]=(typeCounts[e.type]||0)+1;
        }
      }
      if(gMoves) recent.push({date:g.date,rule:g.rule,moves:g.moves.length,
        analysed:gMoves,mistakes:gMistakes,
        avgLoss:gLossN?Math.round(gLoss/gLossN):null});
    }
    const topType=Object.entries(typeCounts).sort((a,b)=>b[1]-a[1])[0]||null;
    return {gameCount:(games||[]).length,moveCount,mistakeCount,
      gradeCounts,typeCounts,phaseMoves,phaseMistakes,
      avgLoss:lossCount?Math.round(lossSum/lossCount):null,
      topType:topType?{type:topType[0],count:topType[1]}:null,
      recent:recent.slice(-5).reverse()};
  }

  // Quiz problems of one mistake type, from stored games.
  function problemsOfType(games,type){
    const out=[];
    for(const g of games||[]) for(const e of g.entries){
      const grade=effectiveGrade(e);
      if(!e.isHuman||!isMistakeGrade(grade)) continue;
      if(type&&e.type!==type) continue;
      out.push({rule:g.rule,moves:g.moves.slice(0,e.i),
        actualMove:e.actualMove||g.moves[e.i],bestMove:e.bestMove||null,
        bestEval:e.bestEval||null,candidates:null,grade,
        label:'過去の対局 '+(e.i+1)+'手目の前（'+grade+'）'});
    }
    return out;
  }

  // Judge a quiz answer. tapEval is the evaluation of the tapped move from
  // the mover's perspective (stored candidate or fresh re-search).
  function judgeAnswer(o){
    // o: {tap,bestMove,bestEval,tapEval}
    if(same(o.tap,o.bestMove))
      return {correct:true,exact:true,grade:'最善手',loss:0};
    if(!o.tapEval||!o.bestEval)
      return {correct:false,exact:false,grade:'未確定',loss:null};
    const g=Analysis.gradeMove({actualMove:o.tap,bestMove:o.bestMove,
      bestEval:o.bestEval,actualEval:o.tapEval});
    return {correct:g.grade==='好手'||g.grade==='最善手',exact:false,
      grade:g.grade,loss:g.loss,reason:g.reason};
  }
  function updateScore(score,result){
    const s={total:(score&&score.total)||0,correct:(score&&score.correct)||0,
      exact:(score&&score.exact)||0};
    s.total++; if(result.correct)s.correct++; if(result.exact)s.exact++;
    return s;
  }

  const api={MISTAKE_GRADES,isMistakeGrade,effectiveGrade,phaseOf,classifyMistake,
    makePracticeState,makePracticeFromPosition,makeSavedPosition,
    serializeSaved,deserializeSaved,serializeGames,deserializeGames,upsertGame,
    aggregateWeakness,problemsOfType,judgeAnswer,updateScore,SAVED_MAX,GAMES_MAX};
  if(typeof module!=='undefined'&&module.exports) module.exports=api; else root.Learning=api;
})(typeof window!=='undefined'?window:this);
