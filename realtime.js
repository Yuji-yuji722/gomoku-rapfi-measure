// 5.9 real-time analysis (human vs human): pure helpers. GPL-3.0-or-later.
// Overlay stones are the PV moves not yet played: translucent stones with
// numbers, colours alternating from the side to move. They are drawn on
// the canvas only, so tapping passes through to place a real stone.
(function (root) {
  'use strict';
  const PV_CAP = 12; // legacy default cap when no display mode is given
  // 5.9 display modes: 'off' (no PV shown), 'next' (first move only),
  // 'max' (whole PV, no cap). Analysis itself runs in every mode.
  const DISPLAY_MODES = ['off', 'next', 'max'];
  function normalizeDisplayMode(v) {
    return DISPLAY_MODES.includes(v) ? v : 'max';
  }
  function displayCap(mode) {
    mode = normalizeDisplayMode(mode);
    return mode === 'off' ? 0 : mode === 'next' ? 1 : Infinity;
  }
  function visiblePv(pv, mode) {
    return (pv || []).slice(0, displayCap(mode));
  }
  // Mate claimed but PV does not reach the win: engine PV is truncated
  // (and the old 12-stone cap cut it further), so it must be extended.
  function matePvIncomplete(evalObj, pv, endsInWin) {
    if (!evalObj || (evalObj.kind !== 'mate' && evalObj.kind !== 'mated'))
      return false;
    if (endsInWin) return false;
    return true;
  }
  function isPrefix(short, long) {
    if (!short || !long || short.length > long.length) return false;
    return short.every((m, i) => m.x === long[i].x && m.y === long[i].y);
  }
  const UNLIMITED_NODES = 1000000000; // 制限なし: effectively no node cap
  // Budget select value -> node cap. 'unlimited' keeps searching until the
  // position changes, pause, or toggle off.
  function budgetNodes(v) {
    if (v === 'unlimited') return UNLIMITED_NODES;
    const n = Math.floor(+v);
    return (isFinite(n) && n >= 1000) ? n : 500000;
  }
  function isUnlimited(v) { return v === 'unlimited'; }
  // Shortest possible mate: side to move wins on its next move (1 ply);
  // a mated side to move loses on the opponent's move (2 plies).
  function mateLowerBound(evalObj) {
    if (!evalObj) return null;
    if (evalObj.kind === 'mate') return 1;
    if (evalObj.kind === 'mated') return 2;
    return null;
  }
  function isMinimalMate(evalObj, pvLength) {
    const lo = mateLowerBound(evalObj);
    if (lo == null) return false;
    return Math.min(evalObj.plies, pvLength == null ? Infinity : pvLength) <= lo;
  }
  // After a mate is found, keep looking for a faster one until the
  // budget is spent (finite), pause/move (caller), or the mate is
  // already minimal. Search depth alone is not a proven lower bound
  // (extensions/pruning), so it never stops the hunt by itself.
  function shouldRefineMate(o) {
    if (!o || !o.evalObj || mateLowerBound(o.evalObj) == null) return false;
    if (isMinimalMate(o.evalObj, o.pvLength)) return false;
    if (o.unlimited) return true;
    return (o.spent || 0) < (o.budget || 0);
  }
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
    (pv || []).forEach((m, i) => {
      if (i >= (cap == null ? PV_CAP : cap)) return;
      const k = m.x + ',' + m.y;
      if (occupied.has(k)) return; // number stays i+1: board = text PV
      occupied.add(k);
      out.push({ x: m.x, y: m.y, number: i + 1,
        black: ((moves ? moves.length : 0) + i) % 2 === 0 });
    });
    return out;
  }
  // Scope: human vs human, normal play phase, latest position, no quiz /
  // replay / kifu-history view. Other modes keep their own AI thinking.
  function shouldRun(o) {
    return !!(o && o.on && o.mode === 'hh' && o.phase === 'play' &&
      !o.quiz && !o.replay && o.viewUpTo == null);
  }
  // Latency (2026-12-21): the worker search is synchronous and cannot
  // be interrupted by message, so a move queues behind the running
  // slice. Slices must therefore be time-bounded, not doubling to
  // tens of millions of nodes: first slice small (fast first result),
  // then sized from the measured node rate to about TARGET_MS each,
  // so queue delay after a move is at most one short slice.
  const FIRST_SLICE_NODES = 20000;
  const SLICE_TARGET_MS = 400;
  const SLICE_MIN_NODES = 10000;
  const SLICE_MAX_NODES = 4000000;
  function nextSliceNodes(prevSlice, nodesDone, wallMs) {
    if (!nodesDone || !wallMs || wallMs <= 0)
      return Math.min(SLICE_MAX_NODES, (prevSlice || FIRST_SLICE_NODES) * 2);
    const rate = nodesDone / wallMs; // nodes per ms on this device
    const sized = Math.round(rate * SLICE_TARGET_MS);
    return Math.max(SLICE_MIN_NODES, Math.min(SLICE_MAX_NODES, sized));
  }
  // Immediate display after a move: if the played move follows the
  // previous PV (or a known candidate), the rest of that line is
  // already known -- show it at once instead of a blank 分析中.
  // Eval flips side and a mate bound drops by the ply just played.
  function stepEval(ev) {
    if (!ev) return null;
    if (ev.kind === 'mate')
      return { kind: 'mated', plies: Math.max(0, ev.plies - 1),
        text: '-M' + Math.max(0, ev.plies - 1) };
    if (ev.kind === 'mated')
      return { kind: 'mate', plies: Math.max(0, ev.plies - 1),
        text: '+M' + Math.max(0, ev.plies - 1) };
    return { kind: 'eval', value: -ev.value, text: String(-ev.value) };
  }
  function seedFromPrevious(prev, played) {
    if (!prev || !played) return null;
    if (prev.pv && prev.pv.length &&
        prev.pv[0].x === played.x && prev.pv[0].y === played.y)
      return { pv: prev.pv.slice(1), eval: stepEval(prev.eval),
        depth: prev.depth != null ? prev.depth : null };
    for (const c of prev.candidates || []) {
      if (c.move && c.move.x === played.x && c.move.y === played.y &&
          c.pv && c.pv.length)
        return { pv: c.pv.slice(1), eval: stepEval(c.eval),
          depth: prev.depth != null ? prev.depth : null };
    }
    return null;
  }
  // Chunked search restarts depth/nodes each slice (video 2026-12-21:
  // depth 10,14,16,18,1... and PV flickering). Display state must be
  // monotonic per position: depth = max reached, nodes = cumulative,
  // PV/eval replaced only by a result at >= shown depth (or first).
  function mergeProgress(cur, prog) {
    const depth = Math.max(cur.depth || 0, prog.depth || 0) || null;
    const nodes = Math.max(cur.nodes || 0,
      (cur.spentNodes || 0) + (prog.chunkNodes || 0)) || null;
    const better = !cur.pv || !cur.pv.length || !cur.eval ||
      (prog.depth || 0) >= (cur.depth || 0);
    return { depth, nodes,
      pv: better && prog.pv && prog.pv.length ? prog.pv : cur.pv,
      eval: better && prog.eval ? prog.eval : cur.eval,
      replaced: !!(better && prog.pv && prog.pv.length) };
  }
  const api = { mergeProgress, PV_CAP, DISPLAY_MODES, normalizeDisplayMode, displayCap,
    visiblePv, matePvIncomplete, isPrefix,
    UNLIMITED_NODES, budgetNodes, isUnlimited,
    positionKey, overlayStones, shouldRun, mateLowerBound, isMinimalMate,
    shouldRefineMate, FIRST_SLICE_NODES, SLICE_TARGET_MS,
    nextSliceNodes, stepEval, seedFromPrevious };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Realtime = api;
})(typeof window !== 'undefined' ? window : this);
