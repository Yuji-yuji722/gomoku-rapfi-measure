// 7.4 position editor / 4.6 hint / 5.10 summary: pure logic. GPL-3.0-or-later.
(function(root){
'use strict';
const Rules=(typeof module!=='undefined'&&module.exports)?require('./rules.js'):root.Rules;
const key=p=>p.x+','+p.y;
function boardOf(blacks,whites){const b=Rules.emptyBoard();
 (blacks||[]).forEach(p=>{if(p.x>=0&&p.x<15&&p.y>=0&&p.y<15)b[p.y][p.x]=Rules.BLACK;});
 (whites||[]).forEach(p=>{if(p.x>=0&&p.x<15&&p.y>=0&&p.y<15)b[p.y][p.x]=Rules.WHITE;});return b;}
function hasRun(b,color,min){const dirs=[[1,0],[0,1],[1,1],[1,-1]];
 for(let y=0;y<15;y++)for(let x=0;x<15;x++){if(b[y][x]!==color)continue;
  for(const[dx,dy]of dirs){let n=0,cx=x,cy=y;
   while(cx>=0&&cx<15&&cy>=0&&cy<15&&b[cy][cx]===color){n++;cx+=dx;cy+=dy;}
   if(n>=min)return true;}}return false;}
function validatePosition(o){
 const blacks=o.blacks||[],whites=o.whites||[],side=o.side||'black',rule=o.rule||'freestyle';
 const errors=[],warnings=[],seen=new Set();
 for(const p of blacks.concat(whites)){
  if(!(p.x>=0&&p.x<15&&p.y>=0&&p.y<15))errors.push('盤の外の石がある');
  if(seen.has(key(p)))errors.push('同じ場所に石が重なっている');seen.add(key(p));}
 const b=boardOf(blacks,whites);
 const blackFive=hasRun(b,Rules.BLACK,rule==='renju'?5:5);
 const blackOver=rule==='renju'&&hasRun(b,Rules.BLACK,6);
 const whiteFive=hasRun(b,Rules.WHITE,5);
 let winner=null;
 if(blackFive&&whiteFive)errors.push('黒と白の両方に五連がある');
 else if(blackOver)warnings.push('黒に長連（6つ以上）がある。連珠では禁手');
 else if(blackFive)winner='black';else if(whiteFive)winner='white';
 const diff=blacks.length-whites.length;
 const standard=(diff===0&&side==='black')||(diff===1&&side==='white');
 if(!standard)warnings.push('石の数と手番が通常の対局と合わない（黒'+blacks.length+'・白'+whites.length+'・'+(side==='black'?'黒':'白')+'の手番）。分析はできるが、このまま対局は始められない');
 if(rule==='renju'&&!winner){
  // A black stone whose removal leaves a forbidden point suggests the
  // shape could only arise by a forbidden move (order is unknown).
  let forb=false;
  for(const p of blacks){const bb=boardOf(blacks.filter(q=>key(q)!==key(p)),whites);
   if(Rules.forbiddenInfo(bb,p.x,p.y).forbidden){forb=true;break;}}
  if(forb)warnings.push('禁手の形を含む可能性がある（置いた順が分からないため断定はしない）');
 }
 return {ok:errors.length===0,errors,warnings,winner,standard,
  counts:{black:blacks.length,white:whites.length}};
}
function stonesToMoves(blacks,whites){
 const diff=blacks.length-whites.length;
 if(diff!==0&&diff!==1)return null;
 const moves=[];for(let i=0;i<blacks.length;i++){moves.push({x:blacks[i].x,y:blacks[i].y});
  if(i<whites.length)moves.push({x:whites[i].x,y:whites[i].y});}return moves;
}
function formatPosition(o){
 const names=list=>(list||[]).map(p=>Rules.coordName(p.x,p.y)).join(' ');
 return ['# gomoku position v1','# rule: '+(o.rule||'freestyle'),
  '# side: '+(o.side||'black'),'black: '+names(o.blacks),'white: '+names(o.whites)].join('\n')+'\n';
}
function parsePosition(text){
 if(!text)return null;let rule='freestyle',side='black',blacks=null,whites=null;
 for(const line of String(text).split(/\r?\n/)){
  let m=/rule:\s*(renju|freestyle)/.exec(line);if(m)rule=m[1];
  m=/side:\s*(black|white)/.exec(line);if(m)side=m[1];
  m=/^\s*black:\s*(.*)$/i.exec(line);
  if(m)blacks=m[1].trim()?m[1].trim().split(/[\s,]+/).map(Rules.parseCoord):[];
  m=/^\s*white:\s*(.*)$/i.exec(line);
  if(m)whites=m[1].trim()?m[1].trim().split(/[\s,]+/).map(Rules.parseCoord):[];
 }
 if(!blacks||!whites||blacks.includes(null)||whites.includes(null))return null;
 return {rule,side,blacks,whites};
}
// entries: {i,grade,loss,reason,type,evalBlack,hint,bestEval,actualEval}
function summarize(entries){
 const grades=['最善手','好手','普通','疑問手','悪手','敗着','未確定'];
 const dist={black:{},white:{}};grades.forEach(g=>{dist.black[g]=0;dist.white[g]=0;});
 const types={};let hintCount=0;
 for(const e of entries){const c=e.i%2===0?'black':'white';
  if(dist[c][e.grade]!=null)dist[c][e.grade]++;
  if(e.hint)hintCount++;
  if(e.type&&['疑問手','悪手','敗着'].includes(e.grade))types[e.type]=(types[e.type]||0)+1;}
 const byLoss=(entries||[]).filter(e=>e.loss!=null).slice().sort((a,b)=>b.loss-a.loss);
 const turning=byLoss.filter(e=>e.loss>=300||e.grade==='敗着').slice(0,5);
 const mateMissed=(entries||[]).filter(e=>e.reason&&e.reason.includes('必勝を逃した'));
 const weakness=Object.entries(types).sort((a,b)=>b[1]-a[1])
  .map(([type,count])=>({type,count}));
 return {dist,turning,worst:byLoss.slice(0,5),mateMissed,weakness,hintCount,
  evalSeries:(entries||[]).map(e=>({i:e.i,evalBlack:e.evalBlack}))};
}
const api={validatePosition,stonesToMoves,formatPosition,parsePosition,summarize,hasRun,boardOf};
if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.Features=api;
})(typeof window!=='undefined'?window:this);
