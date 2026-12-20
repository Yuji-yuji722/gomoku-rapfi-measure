// Gomoku/Renju rules. GPL-3.0-or-later.
(function (root) {
  'use strict';
  const N = 15, EMPTY = 0, BLACK = 1, WHITE = 2;
  const DIRS = [[1,0],[0,1],[1,1],[1,-1]];
  const inB = (x,y) => x>=0 && x<N && y>=0 && y<N;
  const emptyBoard = () => Array.from({length:N}, () => Array(N).fill(EMPTY));
  function boardFromMoves(moves){ const b=emptyBoard(); moves.forEach((m,i)=>{ b[m.y][m.x]= i%2===0?BLACK:WHITE; }); return b; }
  function runLen(b,x,y,dx,dy,color){ let n=1;
    for(const s of [1,-1]){ let cx=x+dx*s, cy=y+dy*s; while(inB(cx,cy)&&b[cy][cx]===color){n++;cx+=dx*s;cy+=dy*s;} } return n; }
  // board has candidate already placed
  // returns {count, dirs}: dirs holds indices of directions containing a four.
  // A direction that is already a four must not also be counted as a three
  // (four-three is legal; e.g. BB_B with candidate completing BB B_B is a four
  // via the gap even though extending the other end would make an open four).
  function fours(b,x,y){
    const seen=new Set(); let count=0; const dirs=new Set();
    DIRS.forEach(([dx,dy],di)=>{
      for(let start=-4; start<=0; start++){
        const cells=[]; let blacks=0, empty=null, ok=true;
        for(let k=0;k<5;k++){ const cx=x+dx*(start+k), cy=y+dy*(start+k);
          if(!inB(cx,cy)){ok=false;break;} cells.push([cx,cy]);
          if(b[cy][cx]===BLACK) blacks++; else if(b[cy][cx]===EMPTY) empty=[cx,cy]; else {ok=false;break;} }
        if(!ok||blacks!==4||!empty) continue;
        // completion must make exactly five, not overline
        const bx=cells[0][0]-dx, by=cells[0][1]-dy, ax=cells[4][0]+dx, ay=cells[4][1]+dy;
        if((inB(bx,by)&&b[by][bx]===BLACK)||(inB(ax,ay)&&b[ay][ax]===BLACK)) continue;
        const key=cells.filter(c=>b[c[1]][c[0]]===BLACK).map(c=>c.join(',')).sort().join(';');
        if(!seen.has(key)){seen.add(key);count++;dirs.add(di);}
      }
    }); return {count,dirs};
  }
  function isOpenFourAfter(b,x,y,dx,dy,px,py){ // run incl. candidate and p is exactly 4, both ends empty
    let lo=0,hi=0;
    while(inB(x+dx*(hi+1),y+dy*(hi+1))&&b[y+dy*(hi+1)][x+dx*(hi+1)]===BLACK) hi++;
    while(inB(x-dx*(lo+1),y-dy*(lo+1))&&b[y-dy*(lo+1)][x-dx*(lo+1)]===BLACK) lo++;
    if(hi+lo+1!==4) return false;
    const pk=((px-x)*dx+(py-y)*dy)/(dx*dx+dy*dy); if(pk>hi||pk<-lo) return false;
    const ex1=x+dx*(hi+1),ey1=y+dy*(hi+1),ex2=x-dx*(lo+1),ey2=y-dy*(lo+1);
    if(!(inB(ex1,ey1)&&b[ey1][ex1]===EMPTY&&inB(ex2,ey2)&&b[ey2][ex2]===EMPTY)) return false;
    // completing at either end must make exactly five, not an overline:
    // a black stone just beyond an empty end would make six.
    const bx1=x+dx*(hi+2),by1=y+dy*(hi+2),bx2=x-dx*(lo+2),by2=y-dy*(lo+2);
    if(inB(bx1,by1)&&b[by1][bx1]===BLACK) return false;
    if(inB(bx2,by2)&&b[by2][bx2]===BLACK) return false;
    return true;
  }
  function threes(b,x,y,depth,fourDirs){
    let count=0;
    DIRS.forEach(([dx,dy],di)=>{
      if(fourDirs&&fourDirs.has(di)) return; // four in this direction: not also a three
      let isThree=false;
      for(let k=-4;k<=4&&!isThree;k++){ if(k===0) continue;
        const px=x+dx*k, py=y+dy*k;
        if(!inB(px,py)||b[py][px]!==EMPTY) continue;
        b[py][px]=BLACK;
        // If p itself completes five in another direction, the game ends
        // there; Rapfi does not count this line as a three via p.
        const pMakesFive=DIRS.some(([ddx,ddy])=>runLen(b,px,py,ddx,ddy,BLACK)===5);
        const open=!pMakesFive&&isOpenFourAfter(b,x,y,dx,dy,px,py);
        // false three: the point making the open four must not itself be forbidden
        const pForbidden = open && depth<6 && forbiddenInfoPlaced(b,px,py,depth+1).forbidden;
        b[py][px]=EMPTY;
        if(open&&!pForbidden) isThree=true;
      }
      if(isThree) count++;
    }); return count;
  }
  // board has black candidate at x,y already placed
  function forbiddenInfoPlaced(b,x,y,depth){
    depth=depth||0;
    const runs=DIRS.map(([dx,dy])=>runLen(b,x,y,dx,dy,BLACK));
    if(runs.some(r=>r===5)) return {forbidden:false,reason:null}; // five takes priority
    if(runs.some(r=>r>=6)) return {forbidden:true,reason:'長連'};
    const f=fours(b,x,y);
    if(f.count>=2) return {forbidden:true,reason:'四四'};
    if(threes(b,x,y,depth,f.dirs)>=2) return {forbidden:true,reason:'三三'};
    return {forbidden:false,reason:null};
  }
  function forbiddenInfo(board,x,y){
    if(board[y][x]!==EMPTY) return {forbidden:false,reason:null};
    board[y][x]=BLACK; const r=forbiddenInfoPlaced(board,x,y,0); board[y][x]=EMPTY; return r;
  }
  function forbiddenPoints(board){
    const pts=[];
    for(let y=0;y<N;y++)for(let x=0;x<N;x++){ if(board[y][x]!==EMPTY) continue;
      let near=false;
      for(let dy=-2;dy<=2&&!near;dy++)for(let dx=-2;dx<=2;dx++)
        if(inB(x+dx,y+dy)&&board[y+dy][x+dx]===BLACK) near=true;
      if(!near) continue;
      const f=forbiddenInfo(board,x,y); if(f.forbidden) pts.push({x,y,reason:f.reason});
    } return pts;
  }
  // Evaluate a move before placing. rule: 'freestyle'|'renju'
  function evaluateMove(board,x,y,color,rule){
    if(!inB(x,y)||board[y][x]!==EMPTY) return {legal:false,win:false,forbidden:false,reason:'ここには置けません'};
    if(rule==='renju'&&color===BLACK){
      const f=forbiddenInfo(board,x,y);
      if(f.forbidden) return {legal:false,win:false,forbidden:true,reason:f.reason};
    }
    board[y][x]=color;
    const runs=DIRS.map(([dx,dy])=>runLen(board,x,y,dx,dy,color));
    board[y][x]=EMPTY;
    let win=false;
    if(rule==='freestyle') win=runs.some(r=>r>=5);
    else if(color===BLACK) win=runs.some(r=>r===5);
    else win=runs.some(r=>r>=5);
    return {legal:true,win,forbidden:false,reason:null};
  }
  const coordName=(x,y)=>'abcdefghijklmno'[x]+(N-y);
  function parseCoord(s){ const m=/^([a-o])(1[0-5]|[1-9])$/i.exec(s.trim()); if(!m) return null;
    return {x:m[1].toLowerCase().charCodeAt(0)-97, y:N-parseInt(m[2],10)}; }
  const api={N,EMPTY,BLACK,WHITE,emptyBoard,boardFromMoves,evaluateMove,forbiddenInfo,forbiddenPoints,coordName,parseCoord};
  if(typeof module!=='undefined'&&module.exports) module.exports=api; else root.Rules=api;
})(typeof window!=='undefined'?window:this);
