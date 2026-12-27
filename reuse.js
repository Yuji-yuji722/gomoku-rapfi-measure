// 3.8 Reuse of past computation: symmetry-canonical position
// records and instant play from a sufficient record. Saved nodes
// are not reinvested beyond the set budget (user decision
// 2026-12-27: the set node count is the upper bound; saving
// search simply plays sooner).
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
  //  {action:'instant', saved}  play the record's move, search 0
  //  {action:'topup', nodes, saved}  search only the shortfall
  //  {action:'search', nodes}  record missing/insufficient: full
  // A proven mate (either side: winning move, or the slowest loss)
  // is instant at any budget: searching again cannot change the
  // outcome, only waste the time. A non-mate record computed at
  // >= budget is at least as strong as the search it replaces.
  // A partial user record tops up by the shortfall: the engine's
  // transposition table persists, so the top-up search continues
  // from the earlier work instead of starting cold. A partial
  // bundled record has no matching table here, so topping it up
  // could play weaker than a fresh full-budget search; it is only
  // used instantly (when sufficient) and otherwise ignored.
  function decide(record,budget){
    if(!record||!record.search||!record.search.bestMove)
      return {action:'search',nodes:budget,saved:0};
    const ev=record.search.bestEval;
    if(isMate(ev)) return {action:'instant',saved:budget,mate:true};
    const rb=record.budget||0;
    if(rb>=budget) return {action:'instant',saved:budget,mate:false};
    if(rb>0&&record.source!=='bundled')
      return {action:'topup',nodes:budget-rb,saved:rb,mate:false};
    return {action:'search',nodes:budget,saved:0};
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
      if(isMate(oe)&&!isMate(ne)) return false;
      if(isMate(oe)&&isMate(ne)){
        if(oe.kind==='mate'&&ne.kind!=='mate') return false;
        if(oe.kind===ne.kind){
          // Winning: fewer plies is tighter. Losing: more plies
          // (slowest loss) is better for the side to move.
          if(oe.kind==='mate'&&ne.plies>=oe.plies) return false;
          if(oe.kind==='mated'&&ne.plies<=oe.plies) return false;
        }
      }
      if(!isMate(ne)&&(old.budget||0)>=(entry.budget||0)) return false;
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
