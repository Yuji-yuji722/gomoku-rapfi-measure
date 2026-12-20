// 5.9 real-time analysis (human vs human): pure helpers. GPL-3.0-or-later.
// Overlay stones are the PV moves not yet played: translucent stones with
// numbers, colours alternating from the side to move. They are drawn on
// the canvas only, so tapping passes through to place a real stone.
(function (root) {
  'use strict';
  const PV_CAP = 12; // stones drawn on the board (text shows the same range)
  const UNLIMITED_NODES = 1000000000; // 制限なし: effectively no node cap
  // Budget select value -> node cap. 'unlimited' keeps searching until the
  // position changes, pause, or toggle off.
  function budgetNodes(v) {
    if (v === 'unlimited') return UNLIMITED_NODES;
    const n = Math.floor(+v);
    return (isFinite(n) && n >= 1000) ? n : 500000;
  }
  function isUnlimited(v) { return v === 'unlimited'; }
  // Identity of one analysis target; a result is shown only while the
  // current position still has this key (stale results are dropped).
  function positionKey(rule, moves, budgetValue) {
    return rule + '|' + budgetValue + '|' +
      moves.map(m => m.x + ',' + m.y).join(';');
  }
  // pv: [{x,y}...] from the side to move; movesLen: stones already played.
  // Returns [{x,y,number,black}] capped at PV_CAP, skipping points that
  // are already occupied or repeated (defensive; engine PV is legal).
  function overlayStones(pv, moves, cap) {
    const occupied = new Set((moves || []).map(m => m.x + ',' + m.y));
    const out = [];
    for (const m of pv || []) {
      if (out.length >= (cap || PV_CAP)) break;
      const k = m.x + ',' + m.y;
      if (occupied.has(k)) continue;
      occupied.add(k);
      out.push({ x: m.x, y: m.y, number: out.length + 1,
        black: ((moves ? moves.length : 0) + out.length) % 2 === 0 });
    }
    return out;
  }
  // Scope: human vs human, normal play phase, latest position, no quiz /
  // replay / kifu-history view. Other modes keep their own AI thinking.
  function shouldRun(o) {
    return !!(o && o.on && o.mode === 'hh' && o.phase === 'play' &&
      !o.quiz && !o.replay && o.viewUpTo == null);
  }
  const api = { PV_CAP, UNLIMITED_NODES, budgetNodes, isUnlimited,
    positionKey, overlayStones, shouldRun };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Realtime = api;
})(typeof window !== 'undefined' ? window : this);
