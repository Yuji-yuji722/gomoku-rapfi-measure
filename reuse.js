// 3.8 Reuse of past computation: symmetry-canonical position
// records. Direction corrected by the user 2026-12-29: do not
// play a provisional best move from a past result alone; use the
// computation history (the persistent transposition table) to
// skip the already-computed part and search deeper from the
// start. Time is not essential, so a non-mate record never plays
// instantly: the full set budget is searched on top of the
// history. The budget means nodes newly searched at this
// position; the history makes the result effectively deeper.
// Only a proven mate plays instantly (searching deeper cannot
// change the outcome).
// GPL-3.0-or-later.
(function (root) {
  'use strict';
  // The 8 symmetries of the square board (rotations/reflections).
  // A position and its rotated/reflected copies are the same
  // position: the record is stored once, in canonical orientation,
  // and moves are mapped back to the actual orientation on use.
  const TRANSFORMS=[
    (x,y)=>[x,y],        (x,y)=>[14-y,x],
    (x,y)=>[14-x,14-y],  (x,y)=>[y,14-x],
    (x,y)=>[14-x,y],     (x,y)=>[x,14-y],
    (x,y)=>[y,x],        (x,y)=>[14-y,14-x]];
  // Inverse transform indices: applying TRANSFORMS[INVERSE[t]]
  // undoes TRANSFORMS[t]. (Rotations 1<->3; the rest are involutions.)
  const INVERSE=[0,3,2,1,4,5,6,7];
  function transformMove(m,t){
    const [x,y]=TRANSFORMS[t](m.x,m.y); return {x,y};
  }
  // Canonical form of a position given as a move list (black first,
  // alternating). Returns {key, transform} where transform maps the
  // actual orientation to the canonical one. The key depends only
  // on the stone sets, not on the order they were played in, so the
  // same position reached by a different move order also hits.
  function canonical(rule,moves){
    const black=[],white=[];
    moves.forEach((m,i)=>(i%2===0?black:white).push(m));
    let best=null,bestT=0;
    for(let t=0;t<8;t++){
      const enc=stones=>stones.map(m=>{const q=transformMove(m,t);
        return q.x+','+q.y;}).sort().join(';');
      const s='B:'+enc(black)+'|W:'+enc(white);
      if(best===null||s<best){ best=s; bestT=t; }
    }
    return {key:rule+'|'+best,transform:bestT};
  }
  function mapSearch(search,t){
    if(!search) return search;
    const mv=m=>m?transformMove(m,t):m;
    const pv=p=>(p||[]).map(mv);
    return Object.assign({},search,{
      bestMove:mv(search.bestMove),bestPv:pv(search.bestPv),
      candidates:(search.candidates||[]).map(c=>
        Object.assign({},c,{move:mv(c.move),pv:pv(c.pv)}))});
  }
  // Search result in actual orientation -> canonical orientation.
  function toCanonical(search,transform){ return mapSearch(search,transform); }
  // Stored canonical search -> actual orientation.
  function fromCanonical(search,transform){
    return mapSearch(search,INVERSE[transform]);
  }
  function isMate(ev){ return !!ev&&(ev.kind==='mate'||ev.kind==='mated'); }
  // Decide how a record serves a play move at the given budget.
  // Returns one of:
  //  {action:'instant', mate:true}  proven mate: play it, search 0
  //  {action:'search', nodes, history, recordBudget}
  //      search the full budget; history=true when the record is
  //      the user's own computation in this board orientation, so
  //      the live transposition table holds that work and the new
  //      search skips it and goes deeper (measured 2026-12-29:
  //      warm 2M history + 2M new reached depth 20, vs depth 18
  //      cold 2M and depth 20 cold 5M). A bundled record has no
  //      matching table here, so it is not history: its best move
  //      is never played as-is, the position is searched fresh.
  function decide(record,budget){
    if(!record||!record.search||!record.search.bestMove)
      return {action:'search',nodes:budget,history:false,recordBudget:0};
    const ev=record.search.bestEval;
    if(isMate(ev)) return {action:'instant',mate:true,
      recordBudget:record.budget||0};
    const history=(record.historyBudget||0)>0&&!!record.historyMatch;
    return {action:'search',nodes:budget,history,
      recordBudget:history?(record.historyBudget||0):0};
  }
  // Record value for eviction: proven mates first (they end games
  // instantly and are hardest to recompute), then larger budgets.
  // Insertion order breaks ties (older evicted first).
  function recordValue(entry){
    const ev=entry&&entry.search&&entry.search.bestEval;
    return (isMate(ev)?1e12:0)+(entry&&entry.budget||0);
  }
  // Prune a Map of records to at most `limit`, evicting the least
  // valuable. Prunes down to `target` so it does not run on every
  // insert once full. Returns the number evicted.
  function prune(map,limit,target){
    if(map.size<=limit) return 0;
    const goal=target==null?limit:target;
    const entries=[...map.entries()].map(([k,v],i)=>({k,v,i,
      value:recordValue(v)}));
    entries.sort((a,b)=>a.value-b.value||a.i-b.i);
    let n=0;
    for(const e of entries){
      if(map.size<=goal) break;
      map.delete(e.k); n++;
    }
    return n;
  }
  // Merge a record into the map, keeping the better one: a mate
  // record beats a non-mate, a tighter mate beats a looser one,
  // otherwise the larger budget wins. Returns true if stored.
  function mergeRecord(map,key,entry){
    const old=map.get(key);
    if(old){
      const oe=old.search&&old.search.bestEval;
      const ne=entry.search&&entry.search.bestEval;
      // History (own computation in a known orientation, held in
      // the transposition table) is tracked separately from the
      // record's search: a deep bundled record must not block a
      // shallower own search from registering its history, and
      // vice versa. Keep whichever history is larger.
      const hist=(entry.historyBudget||0)>=(old.historyBudget||0)?
        {histT:entry.histT,historyBudget:entry.historyBudget||0}:
        {histT:old.histT,historyBudget:old.historyBudget||0};
      const keep=()=>{ map.set(key,Object.assign({},old,hist));
        return true; };
      if(isMate(oe)&&!isMate(ne)) return keep();
      if(isMate(oe)&&isMate(ne)){
        if(oe.kind==='mate'&&ne.kind!=='mate') return keep();
        if(oe.kind===ne.kind){
          // Winning: fewer plies is tighter. Losing: more plies
          // (slowest loss) is better for the side to move.
          if(oe.kind==='mate'&&ne.plies>=oe.plies) return keep();
          if(oe.kind==='mated'&&ne.plies<=oe.plies) return keep();
        }
      }
      if(!isMate(ne)&&(old.budget||0)>=(entry.budget||0)) return keep();
      map.set(key,Object.assign({},entry,hist));
      return true;
    }
    map.set(key,entry);
    return true;
  }
  const api={TRANSFORMS,INVERSE,transformMove,canonical,mapSearch,
    toCanonical,fromCanonical,isMate,decide,
    recordValue,prune,mergeRecord};
  if(typeof module!=='undefined'&&module.exports) module.exports=api;
  else root.Reuse=api;
})(typeof self!=='undefined'?self:this);
