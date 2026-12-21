// 6.1 Rule-based move explanation. GPL-3.0-or-later.
// Explanation only describes engine results (best move, eval, PV, grade)
// and board patterns. It never decides the best move or win/loss.
(function (root) {
  'use strict';
  const Rules = (typeof module!=='undefined'&&module.exports) ? require('./rules.js') : root.Rules;
  const Analysis = (typeof module!=='undefined'&&module.exports) ? require('./analysis.js') : root.Analysis;
  const N=Rules.N, EMPTY=Rules.EMPTY, BLACK=Rules.BLACK, WHITE=Rules.WHITE;
  const DIRS=[[1,0],[0,1],[1,1],[1,-1]];
  const inB=(x,y)=>x>=0&&x<N&&y>=0&&y<N;
  const key=(x,y)=>x+','+y;
  const same=(a,b)=>!!a&&!!b&&a.x===b.x&&a.y===b.y;
  const coord=m=>m?Rules.coordName(m.x,m.y):'?';
  const oppOf=c=>c===BLACK?WHITE:BLACK;

  function runInfo(b,x,y,dx,dy,color){
    let lo=0,hi=0;
    while(inB(x-dx*(lo+1),y-dy*(lo+1))&&b[y-dy*(lo+1)][x-dx*(lo+1)]===color) lo++;
    while(inB(x+dx*(hi+1),y+dy*(hi+1))&&b[y+dy*(hi+1)][x+dx*(hi+1)]===color) hi++;
    return {lo,hi,run:lo+hi+1,
      loEnd:{x:x-dx*(lo+1),y:y-dy*(lo+1)},hiEnd:{x:x+dx*(hi+1),y:y+dy*(hi+1)}};
  }
  function isFiveRun(run,color,rule){
    if(rule==='renju'&&color===BLACK) return run===5;
    return run>=5;
  }
  // Empty points on this line whose placement makes five in a run that
  // includes the candidate at (x,y). Board already has candidate placed.
  function fiveCompletions(b,x,y,dx,dy,color,rule){
    const pts=[];
    for(let t=-4;t<=4;t++){ if(t===0) continue;
      const px=x+dx*t, py=y+dy*t;
      if(!inB(px,py)||b[py][px]!==EMPTY) continue;
      b[py][px]=color;
      const r=runInfo(b,px,py,dx,dy,color);
      // candidate offset from p is -t; it must lie inside the run
      if(isFiveRun(r.run,color,rule)&&-t>=-r.lo&&-t<=r.hi) pts.push({x:px,y:py});
      b[py][px]=EMPTY;
    }
    return pts;
  }
  function isOpenFour(b,x,y,dx,dy,color,rule){
    const r=runInfo(b,x,y,dx,dy,color);
    if(r.run!==4) return false;
    if(!inB(r.loEnd.x,r.loEnd.y)||b[r.loEnd.y][r.loEnd.x]!==EMPTY) return false;
    if(!inB(r.hiEnd.x,r.hiEnd.y)||b[r.hiEnd.y][r.hiEnd.x]!==EMPTY) return false;
    if(rule==='renju'&&color===BLACK){
      // an end completion must make exactly five, not an overline
      const bx=r.loEnd.x-dx, by=r.loEnd.y-dy, ax=r.hiEnd.x+dx, ay=r.hiEnd.y+dy;
      if(inB(bx,by)&&b[by][bx]===BLACK) return false;
      if(inB(ax,ay)&&b[ay][ax]===BLACK) return false;
    }
    return true;
  }
  // Classify one direction for a stone already placed at (x,y).
  function classifyDir(b,x,y,dx,dy,color,rule){
    const r=runInfo(b,x,y,dx,dy,color);
    if(isFiveRun(r.run,color,rule)) return {cat:'five',run:r.run};
    if(rule==='renju'&&color===BLACK&&r.run>=6) return {cat:'overline',run:r.run};
    const completions=fiveCompletions(b,x,y,dx,dy,color,rule);
    if(completions.length){
      return {cat:isOpenFour(b,x,y,dx,dy,color,rule)?'openFour':'four',
        run:r.run,completions};
    }
    // three: an extension point that makes an open four (openThree)
    // or a four (three). The extension must involve the candidate.
    let openExt=null, fourExt=null;
    for(let t=-4;t<=4;t++){ if(t===0) continue;
      const px=x+dx*t, py=y+dy*t;
      if(!inB(px,py)||b[py][px]!==EMPTY) continue;
      // a forbidden extension point is not a real three for black in renju
      if(rule==='renju'&&color===BLACK&&Rules.forbiddenInfo(b,px,py).forbidden) continue;
      b[py][px]=color;
      const rp=runInfo(b,x,y,dx,dy,color);
      const involves=t>=-rp.lo&&t<=rp.hi;
      if(involves&&isOpenFour(b,x,y,dx,dy,color,rule)) openExt=openExt||{x:px,y:py};
      else if(!fourExt){
        // a 5-window containing candidate, extension, 4 own stones, 1 empty
        for(let s=-4;s<=0&&!fourExt;s++){
          if(s>0||s+4<0||s>t||s+4<t) continue;
          let own=0,empty=0,ok=true;
          for(let k=0;k<5;k++){ const cx=x+dx*(s+k),cy=y+dy*(s+k);
            if(!inB(cx,cy)){ok=false;break;}
            if(b[cy][cx]===color)own++; else if(b[cy][cx]===EMPTY)empty++;
            else {ok=false;break;} }
          if(ok&&own===4&&empty===1) fourExt={x:px,y:py};
        }
      }
      b[py][px]=EMPTY;
      if(openExt&&fourExt) break;
    }
    if(openExt) return {cat:'openThree',run:r.run,extensions:[openExt]};
    if(fourExt) return {cat:'three',run:r.run,extensions:[fourExt]};
    if(r.run===3) return {cat:'blockedThree',run:3};
    if(r.run===2) return {cat:'two',run:2};
    return {cat:'none',run:r.run};
  }

  // Pattern created by playing (x,y) on boardBefore. Does not mutate it.
  function patternAt(boardBefore,x,y,color,rule){
    if(!inB(x,y)||boardBefore[y][x]!==EMPTY) return null;
    const b=boardBefore.map(row=>row.slice());
    b[y][x]=color;
    const dirs=DIRS.map(([dx,dy])=>classifyDir(b,x,y,dx,dy,color,rule));
    const count=cat=>dirs.filter(d=>d.cat===cat).length;
    const p={move:{x,y},color,dirs,
      five:count('five'),overline:count('overline'),
      openFour:count('openFour'),four:count('four'),
      openThree:count('openThree'),three:count('three'),
      blockedThree:count('blockedThree'),two:count('two'),
      completions:[],extensions:[]};
    for(const d of dirs){
      if(d.completions) p.completions.push(...d.completions);
      if(d.extensions) p.extensions.push(...d.extensions);
    }
    p.fourTotal=p.openFour+p.four;
    p.threeTotal=p.openThree+p.three;
    p.fourThree=p.fourTotal>=1&&p.threeTotal>=1;
    p.doubleFour=p.fourTotal>=2;
    p.doubleThree=p.threeTotal>=2;
    p.score=(p.five?100:0)+(p.openFour?50:0)+(p.four?30:0)+
      (p.fourThree?25:0)+(p.doubleFour?25:0)+
      (p.openThree?18:0)+(p.doubleThree?20:0)+(p.three?9:0)+(p.two?2:0);
    return p;
  }

  // Legal moves for `color` that create five / four / open three.
  function threatPoints(board,color,rule){
    const five=[],four=[],openThree=[];
    for(let y=0;y<N;y++)for(let x=0;x<N;x++){
      if(board[y][x]!==EMPTY) continue;
      let near=false;
      for(let dy=-2;dy<=2&&!near;dy++)for(let dx=-2;dx<=2;dx++)
        if(inB(x+dx,y+dy)&&board[y+dy][x+dx]!==EMPTY) near=true;
      if(!near) continue;
      if(!Rules.evaluateMove(board,x,y,color,rule).legal) continue;
      const p=patternAt(board,x,y,color,rule);
      if(p.five) five.push({x,y});
      else if(p.fourTotal) four.push({x,y});
      else if(p.openThree) openThree.push({x,y});
    }
    return {five,four,openThree};
  }

  function patternPhrase(p){
    if(!p) return '目立った形は作っていない';
    const parts=[];
    if(p.five) parts.push('五連を完成させた');
    if(p.overline) parts.push('長連の形');
    if(p.fourThree) parts.push('四と三が同時にできる形（四三）を作った');
    else if(p.doubleFour) parts.push('四が2つ同時にできる形を作った');
    else if(p.openFour) parts.push('両端の空いた四を作った');
    else if(p.four) parts.push('四を作った');
    if(!p.fourThree){
      if(p.doubleThree) parts.push('三が2つ同時にできる形を作った');
      else if(p.openThree) parts.push('次に両端の空いた四にできる三を作った');
      else if(p.three&&!p.fourTotal) parts.push('三を作った');
    }
    if(!parts.length&&p.blockedThree) parts.push('三だが両端が止まっている');
    if(!parts.length&&p.two) parts.push('二を伸ばした');
    if(!parts.length) parts.push('目立った形は作っていない');
    return parts.join('。') ;
  }
  function patternCounts(p){
    if(!p) return '';
    const bits=[];
    if(p.five)bits.push('五連'+p.five);
    if(p.openFour)bits.push('両端の空いた四'+p.openFour);
    if(p.four)bits.push('四'+p.four);
    if(p.openThree)bits.push('次に両端の空いた四にできる三'+p.openThree);
    if(p.three)bits.push('三'+p.three);
    if(p.two)bits.push('二'+p.two);
    return bits.length?bits.join('、'):'目立った形なし';
  }

  function evalText(ev){ return Analysis?Analysis.evalText(ev):'未確定'; }
  function pvText(pv){ return (pv||[]).map(coord).join(' '); }

  // o: {rule,moves(before this move),moveIndex,actualMove,bestMove,bestEval,
  //     actualEval,grade,loss,reason,provisional,candidates,bestPv,
  //     opponentReply,opponentPv,depth,budget}
  function pvEndsInWin(moves,pv,rule){
    if(!pv||!pv.length) return false;
    const all=moves.concat(pv), last=all[all.length-1];
    const board=Rules.boardFromMoves(all.slice(0,-1));
    const color=(all.length-1)%2===0?BLACK:WHITE;
    return Rules.evaluateMove(board,last.x,last.y,color,rule).win;
  }
  function explainMove(o){
    const moves=o.moves||[], i=o.moveIndex!=null?o.moveIndex:moves.length;
    // Mate number is an upper bound; if a shown PV reaches five sooner,
    // the number in the explanation must agree with that PV.
    let bestMateNote='';
    if(Analysis&&Analysis.mateDisplayState){
      // Same single source as every other renderer: a bound
      // shorter than the known line withholds that line here too.
      const actualPv=o.actualMove?[o.actualMove].concat(o.opponentPv||[]):null;
      const bm=Analysis.mateDisplayState(o.bestEval,o.bestPv,
        pvEndsInWin(moves,o.bestPv,o.rule));
      const am=Analysis.mateDisplayState(o.actualEval,actualPv,
        pvEndsInWin(moves,actualPv,o.rule));
      if(bm.state==='bound-shorter-than-line') bestMateNote=bm.note;
      o={...o,bestEval:bm.eval,bestPv:bm.pv,actualEval:am.eval,
        opponentPv:am.state==='bound-shorter-than-line'?[]:o.opponentPv,
        candidates:(o.candidates||[]).map(c=>({...c,
          eval:Analysis.mateDisplayState(c.eval,c.pv,
            pvEndsInWin(moves,c.pv,o.rule)).eval}))};
    }
    const color=i%2===0?BLACK:WHITE, opp=oppOf(color);
    const board=Rules.boardFromMoves(moves);
    const actual=o.actualMove, best=o.bestMove;
    const actualPat=actual?patternAt(board,actual.x,actual.y,color,o.rule):null;
    const bestPat=best&&!same(best,actual)?patternAt(board,best.x,best.y,color,o.rule):actualPat;
    const threats=threatPoints(board,opp,o.rule);
    const inList=(list,m)=>!!m&&list.some(p=>same(p,m));
    const actualBlocksFive=inList(threats.five,actual);
    const bestBlocksFive=inList(threats.five,best);
    const actualBlocksFour=inList(threats.four,actual);
    const bestBlocksFour=inList(threats.four,best);
    const actualBlocksThree=inList(threats.openThree,actual);
    const bestBlocksThree=inList(threats.openThree,best);

    // opponent reply pattern, on the board after the actual move
    let replyPat=null;
    if(o.opponentReply&&actual&&!(actualPat&&actualPat.five)){
      const after=board.map(r=>r.slice()); after[actual.y][actual.x]=color;
      replyPat=patternAt(after,o.opponentReply.x,o.opponentReply.y,opp,o.rule);
    }
    // renju: a strong-looking point black may not play
    let forbiddenNote=null;
    if(o.rule==='renju'&&color===BLACK){
      for(const fp of Rules.forbiddenPoints(board)){
        const p=patternAt(board,fp.x,fp.y,BLACK,o.rule);
        if(p&&(p.score>=25||p.overline)){
          forbiddenNote='黒の'+coord(fp)+'は禁手（'+fp.reason+'）で置けない';
          break;
        }
      }
    }

    const isBest=same(actual,best);
    const bestMate=o.bestEval&&o.bestEval.kind==='mate';
    const actualMate=o.actualEval&&o.actualEval.kind==='mate';
    const actualMated=o.actualEval&&o.actualEval.kind==='mated';

    // ---- beginner: short, plain, no eval numbers ----
    const beginner=[];
    let head=coord(actual)+'は'+(o.grade||'未確定')+'。'+patternPhrase(actualPat)+'。';
    if(actualBlocksFive&&threats.five.length===1) head+='相手の四を止めた手でもある。';
    else if(actualBlocksFour&&!(actualPat&&actualPat.fourTotal))
      head+='相手が四にできる場所を止めた手でもある。';
    beginner.push(head);
    if(bestMate&&!actualMate&&!isBest)
      beginner.push('必勝を逃した。最善手'+coord(best)+'なら'+o.bestEval.plies+'手以内に必ず勝てる。');
    else if(actualMate)
      beginner.push('この手の後は'+o.actualEval.plies+'手以内に必ず勝てる。');
    if(actualMated)
      beginner.push('この手の後は'+o.actualEval.plies+'手以内に必ず負ける。');
    if(threats.five.length&&!actualBlocksFive&&!(actualPat&&actualPat.five))
      beginner.push('相手の四を止めていない。次に五連を許す。');
    else if(threats.five.length>=2&&actualBlocksFive)
      beginner.push('相手の四は両端から五連にできる形で、片方を止めても止まらない。');
    else if(!isBest&&bestBlocksFour&&!actualBlocksFour&&
        !(actualPat&&actualPat.fourTotal)&&!bestMate)
      beginner.push('最善手'+coord(best)+'は相手が四にできる場所を止める手。この手は止めていない。');
    else if(!isBest&&bestBlocksThree&&!actualBlocksThree&&
        threats.openThree.length<=2&&!(actualPat&&actualPat.fourTotal)&&!bestMate)
      beginner.push('最善手'+coord(best)+'は相手の三の伸びを止める手。この手は止めていない。');
    if(!isBest&&bestPat&&actualPat&&bestPat.score>=actualPat.score+18&&!bestMate)
      beginner.push('最善手'+coord(best)+'なら、'+patternPhrase(bestPat)+'。');
    else if(isBest&&o.grade==='最善手')
      beginner.push('AIの最善手と一致した。');
    else if(!isBest&&o.loss!=null&&o.loss<=40)
      beginner.push('最善手'+coord(best)+'とほぼ同じ評価の手。');
    if(o.opponentReply&&replyPat){
      let s='相手の最善応手は'+coord(o.opponentReply)+'で、'+patternPhrase(replyPat)+'。';
      if(same(o.opponentReply,best)&&bestPat&&bestPat.score>=18&&!isBest)
        s='相手の最善応手は'+coord(o.opponentReply)+'で、狙いの場所を止められた。';
      else if(actualPat&&inList(actualPat.completions,o.opponentReply))
        s='相手の最善応手は'+coord(o.opponentReply)+'で、四を止められる。';
      else if(actualPat&&actualPat.openThree&&inList(actualPat.extensions,o.opponentReply))
        s='相手の最善応手は'+coord(o.opponentReply)+'で、三の伸びを止められる。';
      beginner.push(s);
    }
    if(forbiddenNote) beginner.push(forbiddenNote+'。');
    if(o.provisional) beginner.push('評価は暫定。');

    // ---- advanced: eval, depth, candidates, PV, pattern detail ----
    const advanced=[];
    advanced.push(coord(actual)+'：'+(o.grade||'未確定')+
      (o.provisional?'（暫定）':'')+
      '。最善手'+coord(best)+'の評価 '+evalText(o.bestEval)+
      '、実際の評価 '+evalText(o.actualEval)+
      ((o.bestEval&&o.bestEval.kind!=='eval')||(o.actualEval&&o.actualEval.kind!=='eval')
        ?'、差は必勝・敗勢の有無で判定'
        :'、差 '+(o.loss==null?'未確定':o.loss))+
      (o.depth!=null?'、深さ'+o.depth:'')+
      (o.budget?'、解析局面数'+(o.budget/10000)+'万':'')+'。');
    if(o.reason&&o.reason!=='必勝を逃した'&&o.reason!=='敗勢に入った'&&
       o.reason.indexOf('相手の勝ちが読み切れるようになった')<0)
      advanced.push(o.reason+'。');
    else if(isBest) advanced.push('最善手と一致。');
    else if(o.loss!=null&&!bestMate&&!actualMate&&!actualMated)
      advanced.push(o.loss<=40?'最善手とほぼ同じ評価。':
        o.loss<=120?'最善手より少し損をした。':
        o.loss<=300?'最善手よりはっきり損をした。':
        o.loss<=700?'最善手より大きく損をした。':'最善手との差が非常に大きい。');
    advanced.push('実際の手の形：'+patternCounts(actualPat)+'。');
    if(!isBest) advanced.push('最善手の形：'+patternCounts(bestPat)+'。');
    if(threats.five.length)
      advanced.push('着手前に相手の四があり、五連になる場所は'+
        threats.five.map(coord).join('、')+'。'+
        (actualBlocksFive?'この手で止めた。':'この手は止めていない。'));
    else if(threats.four.length&&(actualBlocksFour||bestBlocksFour))
      advanced.push('着手前に相手が四にできる場所は'+
        threats.four.slice(0,4).map(coord).join('、')+'。'+
        (actualBlocksFour?'この手で止めた。':
          bestBlocksFour?'最善手はここを止める。この手は止めていない。':''));
    if(bestMate&&!actualMate)
      advanced.push('必勝を逃した。最善手なら'+o.bestEval.plies+'手以内に必ず勝てる。');
    if(actualMate) advanced.push('この手の後は'+o.actualEval.plies+'手以内に必ず勝てる。');
    if(actualMated) advanced.push('この手の後は'+o.actualEval.plies+'手以内に必ず負ける。');
    if(o.candidates&&o.candidates.length)
      advanced.push('他の候補：'+o.candidates.map(c=>coord(c.move)+' '+
        evalText(c.eval)+(c.depth!=null?'（深さ'+c.depth+'）':'')).join('、')+'。');
    if(o.bestPv&&o.bestPv.length)
      advanced.push('最善手の読み筋：'+pvText(o.bestPv)+'。');
    if(bestMateNote) advanced.push('最善手の'+bestMateNote+'。');
    if(o.opponentReply)
      advanced.push('実際の着手への相手の最善応手：'+coord(o.opponentReply)+
        (same(o.opponentReply,best)&&bestPat&&bestPat.score>=18&&!isBest
          ?'（狙いの場所を止められた）'
          :replyPat?'（'+patternCounts(replyPat)+'）':'')+'。');
    if(o.opponentPv&&o.opponentPv.length)
      advanced.push('実際の着手の後の読み筋：'+coord(actual)+' '+pvText(o.opponentPv)+'。');
    if(forbiddenNote) advanced.push(forbiddenNote+'。');
    return {beginner,advanced,actualPat,bestPat,replyPat,threats};
  }

  const api={patternAt,threatPoints,patternPhrase,patternCounts,explainMove};
  if(typeof module!=='undefined'&&module.exports) module.exports=api; else root.Explain=api;
})(typeof window!=='undefined'?window:this);
