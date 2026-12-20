// Game state machine. GPL-3.0-or-later.
(function (root) {
  'use strict';
  const Rules = (typeof module!=='undefined'&&module.exports) ? require('./rules.js') : root.Rules;
  // players: 'A' (human / player1), 'B' (AI / player2)
  function newGame(opts){
    const swap2 = opts.rule==='renju' && opts.opening==='swap2';
    const tara = opts.rule==='renju' && opts.opening==='taraguchi';
    const proposer = opts.humanSide==='black' ? 'A' : 'B'; // swap2: black side = proposer; taraguchi: provisional first
    const black = opts.humanSide==='black'?'A':'B', white = black==='A'?'B':'A';
    return { rule:opts.rule, mode:opts.mode, opening:tara?'taraguchi':(swap2?'swap2':'free'),
      humanSide:opts.humanSide,
      moves:[], phase: tara?'taraPlace':(swap2?'swap3':'play'), proposer, chooser: proposer==='A'?'B':'A',
      blackPlayer: swap2?null:black,
      whitePlayer: swap2?null:white,
      swapResolvedAt: swap2?null:(tara?null:0), winner:null, winReason:null,
      openingMoves: tara?6:0,
      tara: tara?{decider:null,placer:black,decisions:{},tenOption:false,
        candidates:[],chosen:null,declarer:null}:null };
  }
  // Taraguchi-10: allowed Chebyshev radius from centre for move n (1-based).
  // Move 6 and 10-option candidates may be anywhere (radius 99).
  function taraRadius(n){ return [0,0,1,2,3,4,99][n]; }
  function isOpeningMove(s,i){ return s.opening==='taraguchi' && i<6; }
  const otherPlayer = a => a==='A'?'B':'A';
  // Two 10-option candidates are symmetric if a rotation/reflection about the
  // centre maps the existing stones (with colours) onto themselves and one
  // candidate onto the other.
  function candidatesSymmetric(moves,c1,c2){
    const stone=new Map(moves.map((m,i)=>[m.x+','+m.y,i%2]));
    const transforms=[[1,0,0,1],[1,0,0,-1],[-1,0,0,1],[-1,0,0,-1],
      [0,1,1,0],[0,1,-1,0],[0,-1,1,0],[0,-1,-1,0]];
    for(const [a,b,c,d] of transforms){
      const map=p=>{ const dx=p.x-7,dy=p.y-7;
        return {x:7+a*dx+b*dy, y:7+c*dx+d*dy}; };
      const q=map(c1); if(q.x!==c2.x||q.y!==c2.y) continue;
      let ok=true;
      for(const m of moves){ const r=map(m);
        if(stone.get(r.x+','+r.y)!==stone.get(m.x+','+m.y)){ ok=false; break; } }
      if(ok) return true;
    }
    return false;
  }
  const turnColor = s => s.moves.length%2===0 ? Rules.BLACK : Rules.WHITE;
  function actorToPlace(s){
    if(s.phase==='swap3') return s.proposer;
    if(s.phase==='swapAdd2') return s.chooser;
    if(s.phase==='taraPlace') return s.tara.placer;
    if(s.phase==='taraCandidates') return s.tara.declarer;
    if(s.phase==='taraChoose') return s.whitePlayer;
    if(s.phase==='play') return turnColor(s)===Rules.BLACK ? s.blackPlayer : s.whitePlayer;
    return null;
  }
  function actorToChoose(s){
    if(s.phase==='swapChoice1') return s.chooser;
    if(s.phase==='swapChoice2') return s.proposer;
    if(s.phase==='taraDecide') return s.tara.decider;
    if(s.phase==='taraChoose') return s.whitePlayer;
    return null;
  }
  function applyMove(s,x,y){
    if(s.phase==='taraCandidates') return applyCandidate(s,x,y);
    if(s.phase==='taraChoose'){
      // white picks one of the 10 candidates as black 5
      if(!s.tara.candidates.some(c=>c.x===x&&c.y===y))
        return {ok:false,reason:'候補の中から選ぶ'};
      s.tara.chosen={x,y}; s.moves.push({x,y});
      s.phase='taraPlace'; s.tara.placer=s.whitePlayer; s.tara.decider=null;
      return {ok:true,win:false};
    }
    if(!actorToPlace(s)) return {ok:false,reason:'いまは着手できない'};
    if(s.phase==='taraPlace'){
      const n=s.moves.length+1, r=taraRadius(n);
      if(Math.max(Math.abs(x-7),Math.abs(y-7))>r)
        return {ok:false,reason:n===1?'黒1は天元（中央）に置く':
          '置ける範囲は中央'+(2*r+1)+'×'+(2*r+1)};
    }
    const board=Rules.boardFromMoves(s.moves), color=turnColor(s);
    const ev=Rules.evaluateMove(board,x,y,color,s.rule);
    if(!ev.legal) return {ok:false,reason:ev.forbidden?('禁手（'+ev.reason+'）'):ev.reason,forbidden:ev.forbidden};
    const placer=s.phase==='taraPlace'?s.tara.placer:null;
    s.moves.push({x,y});
    if(s.phase==='taraPlace'){
      if(s.moves.length===6){ s.phase='play'; s.swapResolvedAt=6;
        s.tara.placer=null; s.tara.decider=null; }
      else { s.phase='taraDecide'; s.tara.decider=otherPlayer(placer);
        s.tara.placer=null; }
      return {ok:true,win:false};
    }
    if(s.phase==='swap3'&&s.moves.length===3) s.phase='swapChoice1';
    else if(s.phase==='swapAdd2'&&s.moves.length===5) s.phase='swapChoice2';
    else if(s.phase==='play'){
      if(ev.win){ s.phase='finished'; s.winner=color; s.winReason=color===Rules.BLACK?'黒の五連':'白の五連'; }
      else if(s.moves.length===Rules.N*Rules.N){ s.phase='finished'; s.winner=0; s.winReason='引き分け'; }
    }
    return {ok:true,win:ev.win};
  }
  // 10-option: declarer marks 10 candidate points for black 5.
  // Clicking a marked point again removes it (before 10 are complete).
  function applyCandidate(s,x,y){
    if(s.phase!=='taraCandidates') return {ok:false,reason:'いまは候補を示せない'};
    const idx=s.tara.candidates.findIndex(c=>c.x===x&&c.y===y);
    if(idx>=0){ s.tara.candidates.splice(idx,1); return {ok:true,removed:true}; }
    if(s.tara.candidates.length>=10) return {ok:false,reason:'候補は10か所まで'};
    const board=Rules.boardFromMoves(s.moves);
    const ev=Rules.evaluateMove(board,x,y,Rules.BLACK,s.rule);
    if(!ev.legal) return {ok:false,reason:ev.forbidden?('禁手（'+ev.reason+'）は候補にできない'):ev.reason,forbidden:ev.forbidden};
    if(s.tara.candidates.some(c=>candidatesSymmetric(s.moves,c,{x,y})))
      return {ok:false,reason:'対称になる候補同士は認められない'};
    s.tara.candidates.push({x,y});
    if(s.tara.candidates.length===10) s.phase='taraChoose';
    return {ok:true,win:false};
  }
  // choice: 'black'|'white'|'add2' (swap2), or taraguchi 'place'|'swap'|'ten'.
  function applyChoice(s,choice){
    if(s.phase==='taraDecide'){
      const decider=s.tara.decider, n=s.moves.length+1;
      if(choice==='ten'){
        if(n!==5) return {ok:false,reason:'10題オプションは黒5の判断でのみ宣言できる'};
        s.tara.decisions[n]='ten'; s.tara.tenOption=true;
        s.tara.declarer=decider; s.tara.candidates=[]; s.tara.chosen=null;
        s.phase='taraCandidates'; return {ok:true};
      }
      if(choice==='swap'){
        s.tara.decisions[n]='swap';
        const bp=s.blackPlayer; s.blackPlayer=s.whitePlayer; s.whitePlayer=bp;
        s.tara.placer=otherPlayer(decider); s.phase='taraPlace';
        return {ok:true};
      }
      if(choice==='place'){
        s.tara.decisions[n]='place';
        s.tara.placer=decider; s.phase='taraPlace';
        return {ok:true};
      }
      return {ok:false,reason:'不正な選択'};
    }
    const actor=actorToChoose(s); if(!actor) return {ok:false,reason:'いまは選択できない'};
    if(choice==='add2'){
      if(s.phase!=='swapChoice1') return {ok:false,reason:'追加の2手は置けない'};
      s.phase='swapAdd2'; return {ok:true};
    }
    if(choice!=='black'&&choice!=='white') return {ok:false,reason:'不正な選択'};
    const other=actor==='A'?'B':'A';
    s.blackPlayer = choice==='black'?actor:other;
    s.whitePlayer = choice==='white'?actor:other;
    s.swapResolvedAt=s.moves.length; s.phase='play';
    return {ok:true};
  }
  function undo(s){
    if(s.phase!=='play'&&s.phase!=='finished') return {ok:false,reason:'開局手順中は待ったできない'};
    if(s.moves.length-(s.swapResolvedAt||0) < 1) return {ok:false,reason:'戻せる手がない'};
    let remove=0;
    if(s.mode==='ai'){ // remove until it is the human's (A) turn again, at least 1 ply
      do { s.moves.pop(); remove++; }
      while(s.moves.length>(s.swapResolvedAt||0) && actorToPlace({...s,phase:'play'})!=='A');
    } else { s.moves.pop(); remove=1; }
    s.phase='play'; s.winner=null; s.winReason=null;
    return {ok:true,removed:remove};
  }
  function resign(s,actor){
    if(s.phase==='finished') return {ok:false};
    if(s.phase==='play'){
      const loserColor = actor===s.blackPlayer?Rules.BLACK:Rules.WHITE;
      s.winner = loserColor===Rules.BLACK?Rules.WHITE:Rules.BLACK;
    } else { // during opening: taraguchi already has colours; swap2 uses tentative assignment
      if(s.opening==='swap2'){ s.blackPlayer=s.proposer; s.whitePlayer=s.chooser; }
      const loserColor = actor===s.blackPlayer?Rules.BLACK:Rules.WHITE;
      s.winner = loserColor===Rules.BLACK?Rules.WHITE:Rules.BLACK;
    }
    s.phase='finished'; s.winReason='投了'; return {ok:true};
  }
  function formatKifu(s){
    const head=['# gomoku-renju kifu v1','# rule: '+s.rule,'# opening: '+s.opening,
      '# mode: '+s.mode,'# humanSide: '+s.humanSide,
      '# blackPlayer: '+(s.blackPlayer||''),'# whitePlayer: '+(s.whitePlayer||'')];
    if(s.opening==='taraguchi'&&s.tara){
      const dec=Object.keys(s.tara.decisions).sort()
        .map(n=>n+':'+s.tara.decisions[n]).join(',');
      head.push('# taraDecisions: '+dec);
      head.push('# taraCandidates: '+s.tara.candidates
        .map(c=>Rules.coordName(c.x,c.y)).join(','));
      head.push('# taraChosen: '+(s.tara.chosen?
        Rules.coordName(s.tara.chosen.x,s.tara.chosen.y):''));
    }
    const lines=s.moves.map((m,i)=>(i+1)+' '+(i%2===0?'黒':'白')+' '+Rules.coordName(m.x,m.y));
    return head.concat(lines).join('\n')+'\n';
  }
  function parseKifu(text){
    const meta={}; const coords=[];
    for(const raw of text.split(/\r?\n/)){
      const line=raw.trim(); if(!line) continue;
      if(line.startsWith('#')){ const m=/^#\s*(\w+):\s*(\S*)$/.exec(line); if(m) meta[m[1]]=m[2]; continue; }
      const parts=line.split(/\s+/); const c=Rules.parseCoord(parts[parts.length-1]);
      if(!c) return {ok:false,reason:'読めない行がある: '+line};
      coords.push(c);
    }
    const s=newGame({rule:meta.rule==='renju'?'renju':'freestyle', mode:meta.mode==='hh'?'hh':'ai',
      opening:meta.opening==='swap2'?'swap2':(meta.opening==='taraguchi'?'taraguchi':'free'),
      humanSide:meta.humanSide==='white'?'white':'black'});
    const taraDec={};
    if(meta.taraDecisions) for(const part of meta.taraDecisions.split(','))
      { const m=/^(\d+):(\w+)$/.exec(part); if(m) taraDec[m[1]]=m[2]; }
    const taraCands=(meta.taraCandidates||'').split(',').filter(Boolean)
      .map(c=>Rules.parseCoord(c)).filter(Boolean);
    const applyTaraMeta=()=>{
      if(s.phase==='taraDecide'){
        const n=s.moves.length+1;
        applyChoice(s,taraDec[n]||'place');
      }
      if(s.phase==='taraCandidates'){
        for(const c of taraCands){ const r=applyCandidate(s,c.x,c.y);
          if(!r.ok) return r; }
      }
      return {ok:true};
    };
    // Replay: for swap2, resolve colour choice from metadata before replaying past opening
    for(let i=0;i<coords.length;i++){
      if(s.opening==='taraguchi'&&s.phase!=='play'&&s.phase!=='finished'){
        const r=applyTaraMeta();
        if(!r.ok) return {ok:false,reason:'開局の記録が不正: '+r.reason};
      }
      if(s.phase==='swapChoice1'||s.phase==='swapChoice2'){
        // decide add2 vs choice by remaining opening stones / metadata
        if(s.phase==='swapChoice1'&&coords.length>3&&meta.blackPlayer){
          // if blackPlayer is proposer/chooser and total opening was 3, choice was made;
          // ambiguous with add2: use swapResolvedAt metadata if present
        }
        if(s.phase==='swapChoice1'&&(meta.swapResolvedAt==='5'||!meta.blackPlayer)){ applyChoice(s,'add2'); }
        else {
          const actor=actorToChoose(s);
          const choice = meta.blackPlayer===actor?'black':'white';
          applyChoice(s,choice);
        }
      }
      const r=applyMove(s,coords[i].x,coords[i].y);
      if(!r.ok) return {ok:false,reason:(i+1)+'手目が不正: '+r.reason};
    }
    if(s.phase==='swapChoice1'||s.phase==='swapChoice2'){
      if(meta.blackPlayer){ const actor=actorToChoose(s); applyChoice(s, meta.blackPlayer===actor?'black':'white'); }
    }
    if(s.opening==='taraguchi'&&(s.phase==='taraDecide'||s.phase==='taraCandidates')){
      // kifu may end mid-opening: restore decision / partial candidates
      if(s.phase==='taraDecide'&&taraDec[s.moves.length+1]){
        const r=applyTaraMeta();
        if(!r.ok) return {ok:false,reason:'開局の記録が不正: '+r.reason};
      } else if(s.phase==='taraCandidates'){
        for(const c of taraCands){ const r=applyCandidate(s,c.x,c.y);
          if(!r.ok) return {ok:false,reason:'開局の記録が不正: '+r.reason}; }
      }
    }
    return {ok:true,state:s};
  }
  // include swapResolvedAt in export for exact round-trip
  const _format=formatKifu;
  formatKifu=function(s){ return _format(s).replace('# blackPlayer:', '# swapResolvedAt: '+(s.swapResolvedAt==null?'':s.swapResolvedAt)+'\n# blackPlayer:'); };
  const api={newGame,turnColor,actorToPlace,actorToChoose,applyMove,applyChoice,
    applyCandidate,candidatesSymmetric,taraRadius,isOpeningMove,undo,resign,formatKifu,parseKifu};
  if(typeof module!=='undefined'&&module.exports) module.exports=api; else root.Game=api;
})(typeof window!=='undefined'?window:this);
