// Game state machine. GPL-3.0-or-later.
(function (root) {
  'use strict';
  const Rules = (typeof module!=='undefined'&&module.exports) ? require('./rules.js') : root.Rules;
  // players: 'A' (human / player1), 'B' (AI / player2)
  function newGame(opts){
    const swap2 = opts.rule==='renju' && opts.opening==='swap2';
    const proposer = opts.humanSide==='black' ? 'A' : 'B'; // swap2: black side = proposer
    return { rule:opts.rule, mode:opts.mode, opening:swap2?'swap2':'free', humanSide:opts.humanSide,
      moves:[], phase: swap2?'swap3':'play', proposer, chooser: proposer==='A'?'B':'A',
      blackPlayer: swap2?null:(opts.humanSide==='black'?'A':'B'),
      whitePlayer: swap2?null:(opts.humanSide==='black'?'B':'A'),
      swapResolvedAt: swap2?null:0, winner:null, winReason:null };
  }
  const turnColor = s => s.moves.length%2===0 ? Rules.BLACK : Rules.WHITE;
  function actorToPlace(s){
    if(s.phase==='swap3') return s.proposer;
    if(s.phase==='swapAdd2') return s.chooser;
    if(s.phase==='play') return turnColor(s)===Rules.BLACK ? s.blackPlayer : s.whitePlayer;
    return null;
  }
  function actorToChoose(s){
    if(s.phase==='swapChoice1') return s.chooser;
    if(s.phase==='swapChoice2') return s.proposer;
    return null;
  }
  function applyMove(s,x,y){
    if(!actorToPlace(s)) return {ok:false,reason:'いまは置けません'};
    const board=Rules.boardFromMoves(s.moves), color=turnColor(s);
    const ev=Rules.evaluateMove(board,x,y,color,s.rule);
    if(!ev.legal) return {ok:false,reason:ev.forbidden?('ここは黒が置いてはいけない場所です（'+({'三三':'あと1手で4つ並ぶ形が2つ同時にできます','四四':'あと1手で5つ並ぶ形が2つ同時にできます','長連':'6つ以上並んでしまいます'}[ev.reason]||ev.reason)+'）'):ev.reason,forbidden:ev.forbidden};
    s.moves.push({x,y});
    if(s.phase==='swap3'&&s.moves.length===3) s.phase='swapChoice1';
    else if(s.phase==='swapAdd2'&&s.moves.length===5) s.phase='swapChoice2';
    else if(s.phase==='play'){
      if(ev.win){ s.phase='finished'; s.winner=color; s.winReason=(color===Rules.BLACK?'黒':'白')+'が5つ並べました'; }
      else if(s.moves.length===Rules.N*Rules.N){ s.phase='finished'; s.winner=0; s.winReason='引き分け'; }
    }
    return {ok:true,win:ev.win};
  }
  // choice: 'black'|'white'|'add2' (add2 only in swapChoice1). Chooser takes that colour.
  function applyChoice(s,choice){
    const actor=actorToChoose(s); if(!actor) return {ok:false,reason:'いまは選択できません'};
    if(choice==='add2'){
      if(s.phase!=='swapChoice1') return {ok:false,reason:'追加の2手は置けません'};
      s.phase='swapAdd2'; return {ok:true};
    }
    if(choice!=='black'&&choice!=='white') return {ok:false,reason:'その選択はできません'};
    const other=actor==='A'?'B':'A';
    s.blackPlayer = choice==='black'?actor:other;
    s.whitePlayer = choice==='white'?actor:other;
    s.swapResolvedAt=s.moves.length; s.phase='play';
    return {ok:true};
  }
  function undo(s){
    if(s.phase!=='play'&&s.phase!=='finished') return {ok:false,reason:'始め方の途中は待ったできません'};
    if(s.moves.length-(s.swapResolvedAt||0) < 1) return {ok:false,reason:'戻せる手がありません'};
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
    } else { // during swap2, resigning side loses; record by player via winner colour of other after tentative assignment
      s.blackPlayer=s.proposer; s.whitePlayer=s.chooser;
      const loserColor = actor===s.blackPlayer?Rules.BLACK:Rules.WHITE;
      s.winner = loserColor===Rules.BLACK?Rules.WHITE:Rules.BLACK;
    }
    s.phase='finished'; s.winReason='負けを認めました'; return {ok:true};
  }
  function formatKifu(s){
    const head=['# gomoku-renju kifu v1','# rule: '+s.rule,'# opening: '+s.opening,
      '# mode: '+s.mode,'# humanSide: '+s.humanSide,
      '# blackPlayer: '+(s.blackPlayer||''),'# whitePlayer: '+(s.whitePlayer||'')];
    const lines=s.moves.map((m,i)=>(i+1)+' '+(i%2===0?'黒':'白')+' '+Rules.coordName(m.x,m.y));
    return head.concat(lines).join('\n')+'\n';
  }
  function parseKifu(text){
    const meta={}; const coords=[];
    for(const raw of text.split(/\r?\n/)){
      const line=raw.trim(); if(!line) continue;
      if(line.startsWith('#')){ const m=/^#\s*(\w+):\s*(\S*)$/.exec(line); if(m) meta[m[1]]=m[2]; continue; }
      const parts=line.split(/\s+/); const c=Rules.parseCoord(parts[parts.length-1]);
      if(!c) return {ok:false,reason:'読み取れない行があります：'+line};
      coords.push(c);
    }
    const s=newGame({rule:meta.rule==='renju'?'renju':'freestyle', mode:meta.mode==='hh'?'hh':'ai',
      opening:meta.opening==='swap2'?'swap2':'free', humanSide:meta.humanSide==='white'?'white':'black'});
    // Replay: for swap2, resolve colour choice from metadata before replaying past opening
    for(let i=0;i<coords.length;i++){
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
      if(!r.ok) return {ok:false,reason:(i+1)+'手目がルールに合いません：'+r.reason};
    }
    if(s.phase==='swapChoice1'||s.phase==='swapChoice2'){
      if(meta.blackPlayer){ const actor=actorToChoose(s); applyChoice(s, meta.blackPlayer===actor?'black':'white'); }
    }
    return {ok:true,state:s};
  }
  // include swapResolvedAt in export for exact round-trip
  const _format=formatKifu;
  formatKifu=function(s){ return _format(s).replace('# blackPlayer:', '# swapResolvedAt: '+(s.swapResolvedAt==null?'':s.swapResolvedAt)+'\n# blackPlayer:'); };
  const api={newGame,turnColor,actorToPlace,actorToChoose,applyMove,applyChoice,undo,resign,formatKifu,parseKifu};
  if(typeof module!=='undefined'&&module.exports) module.exports=api; else root.Game=api;
})(typeof window!=='undefined'?window:this);
