// Game state machine. GPL-3.0-or-later.
(function (root) {
  'use strict';
  const Rules = (typeof module!=='undefined'&&module.exports) ? require('./rules.js') : root.Rules;
  // players: 'A' (human / player1), 'B' (AI / player2).
  // mode 'aivai' (computer vs computer): A starts as black / proposer /
  // provisional first, B as white; swap decisions may exchange colours.
  function newGame(opts){
    const swap2 = opts.rule==='renju' && opts.opening==='swap2';
    const tara = opts.rule==='renju' && opts.opening==='taraguchi';
    const aivai = opts.mode==='aivai';
    const proposer = aivai ? 'A' : (opts.humanSide==='black' ? 'A' : 'B'); // swap2: black side = proposer; taraguchi: provisional first
    const black = aivai ? 'A' : (opts.humanSide==='black'?'A':'B'), white = black==='A'?'B':'A';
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
  // --- 7.2 kifu format compatibility ---
  // Import auto-detects: own v1 format (with # metadata incl. Taraguchi),
  // renju.net concatenated coordinates (h8i9j10...), plain coordinate
  // sequences (space/comma/semicolon/newline separated, optional move
  // numbers and 黒/白/B/W/●/○ markers, paired lines), SGF GM[4]
  // (;B[hh];W[ii]...), and Piskvork/Gomocup numeric coordinates
  // (x,y lines, BOARD x,y,field lines, TURN x,y). Plain formats carry no
  // rule/opening metadata: defaults (selected rule etc.) apply, opening=free.
  function normalizeText(t){
    return t.replace(/[Ａ-Ｚａ-ｚ０-９]/g,c=>String.fromCharCode(c.charCodeAt(0)-0xFEE0))
      .replace(/，/g,',').replace(/；/g,';').replace(/：/g,':').replace(/．/g,'.');
  }
  function extractMoves(text){
    const meta={}; const body=[];
    for(const raw of normalizeText(text).split(/\r?\n/)){
      const line=raw.trim(); if(!line) continue;
      if(line.startsWith('#')){ const m=/^#\s*(\w+):\s*(\S*)$/.exec(line); if(m) meta[m[1]]=m[2]; continue; }
      body.push(line);
    }
    const joined=body.join('\n');
    if(!joined.trim()) return {ok:false,reason:'棋譜が空'};
    // SGF
    if(/\(\s*;/.test(joined)||/\bGM\[\d+\]/.test(joined)){
      const gm=/\bGM\[(\d+)\]/.exec(joined);
      if(gm&&gm[1]!=='4') return {ok:false,reason:'SGFのGM['+gm[1]+']は五目並べ・連珠（GM[4]）ではない'};
      const sz=/\bSZ\[(\d+)(?::(\d+))?\]/.exec(joined);
      if(sz&&(sz[1]!=='15'||(sz[2]&&sz[2]!=='15')))
        return {ok:false,reason:'SGFの盤の大きさSZ['+sz[1]+']は15路ではない'};
      const coords=[]; const re=/;([BW])\[([a-z]{0,2})\]/g; let m;
      while((m=re.exec(joined))){
        const n=coords.length+1, want=n%2===1?'B':'W';
        if(m[1]!==want) return {ok:false,reason:n+'手目の色が合わない（SGF）'};
        if(m[2].length!==2||m[2]==='tt')
          return {ok:false,reason:n+'手目がパスまたは読めない（SGF）'};
        const x=m[2].charCodeAt(0)-97, y=m[2].charCodeAt(1)-97;
        if(x<0||x>14||y<0||y>14) return {ok:false,reason:n+'手目が盤の外（SGF）'};
        coords.push({x,y});
      }
      if(!coords.length) return {ok:false,reason:'SGFに着手が見つからない'};
      return {ok:true,meta,coords,format:'SGF'};
    }
    // Piskvork / Gomocup numeric coordinates (0-based, origin top-left)
    const numLines=body.filter(l=>/^(BOARD|DONE)$/i.test(l)||/^(TURN\s+)?\d{1,2}\s*,\s*\d{1,2}(\s*,\s*[123])?$/i.test(l));
    if(numLines.length&&numLines.length===body.length){
      const coords=[];
      for(const l of body){
        if(/^(BOARD|DONE)$/i.test(l)) continue;
        const m=/^(?:TURN\s+)?(\d{1,2})\s*,\s*(\d{1,2})(?:\s*,\s*([123]))?$/i.exec(l);
        const x=+m[1], y=+m[2], n=coords.length+1;
        if(x>14||y>14) return {ok:false,reason:n+'手目が盤の外（数値座標）'};
        coords.push({x,y});
      }
      if(!coords.length) return {ok:false,reason:'着手が見つからない'};
      return {ok:true,meta,coords,format:'数値座標'};
    }
    // Coordinate text: tokenise, allowing concatenated renju.net style.
    // Strip move numbers / colour markers, but validate colours when present.
    const coords=[]; let pendingColor=null;
    const src=joined.replace(/[()\[\]{}]/g,' ');
    const tokenRe=/(黒|白|●|○|Black|White|\bB\b|\bW\b)|([a-oA-O])(1[0-5]|[1-9])(?![0-9])|(\d+)\s*(?:手目|[.:])?/gi;
    let m, lastIndex=0, sawCoord=false;
    const junkBetween=(a,b)=>src.slice(a,b).replace(/[\s,;、・\/|_-]/g,'');
    while((m=tokenRe.exec(src))){
      const junk=junkBetween(lastIndex,m.index);
      if(junk) return {ok:false,reason:'読めない部分がある: '+junk.slice(0,20)};
      lastIndex=tokenRe.lastIndex;
      if(m[1]){ pendingColor=/黒|●|Black|^B$/i.test(m[1])?'black':'white'; continue; }
      if(m[2]){
        sawCoord=true;
        const c=Rules.parseCoord(m[2]+m[3]), n=coords.length+1;
        if(pendingColor&&pendingColor!==(n%2===1?'black':'white'))
          return {ok:false,reason:n+'手目の色が合わない'};
        pendingColor=null; coords.push(c); continue;
      }
      // bare number: move number, ignore (paired lines number pairs)
    }
    const tail=junkBetween(lastIndex,src.length);
    if(tail) return {ok:false,reason:'読めない部分がある: '+tail.slice(0,20)};
    if(!sawCoord) return {ok:false,reason:'着手が見つからない'};
    const format=meta.rule?'このアプリの形式':
      (/^[a-oA-O0-9]+$/.test(joined.replace(/\s/g,''))?'renju.net形式（連続した座標）':'座標の並び');
    return {ok:true,meta,coords,format};
  }
  function formatKifuPlain(s){
    return s.moves.map(m=>Rules.coordName(m.x,m.y)).join(' ')+'\n';
  }
  function parseKifu(text,defaults){
    defaults=defaults||{};
    const ex=extractMoves(text);
    if(!ex.ok) return ex;
    const meta=ex.meta, coords=ex.coords;
    const s=newGame({rule:meta.rule?(meta.rule==='renju'?'renju':'freestyle'):(defaults.rule==='renju'?'renju':'freestyle'),
      mode:['hh','aivai'].includes(meta.mode)?meta.mode:
        (['hh','aivai'].includes(defaults.mode)?defaults.mode:'ai'),
      opening:meta.opening==='swap2'?'swap2':(meta.opening==='taraguchi'?'taraguchi':'free'),
      humanSide:meta.humanSide?(meta.humanSide==='white'?'white':'black'):(defaults.humanSide==='white'?'white':'black')});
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
    s.hints=(meta.hints||'').split(',').filter(x=>x!=='').map(Number).filter(n=>isFinite(n)&&n>=0);
    return {ok:true,state:s,format:ex.format};
  }
  // include swapResolvedAt in export for exact round-trip
  const _format=formatKifu;
  formatKifu=function(s){ return _format(s).replace('# blackPlayer:', '# swapResolvedAt: '+(s.swapResolvedAt==null?'':s.swapResolvedAt)+'\n# hints: '+((s.hints||[]).join(','))+'\n# blackPlayer:'); };
  const api={newGame,turnColor,actorToPlace,actorToChoose,applyMove,applyChoice,
    applyCandidate,candidatesSymmetric,taraRadius,isOpeningMove,undo,resign,formatKifu,formatKifuPlain,parseKifu,extractMoves};
  if(typeof module!=='undefined'&&module.exports) module.exports=api; else root.Game=api;
})(typeof window!=='undefined'?window:this);
