// Board display state (5.4). GPL-3.0-or-later.
// Which stones the board shows:
//  - replay: moves before the selected move + PV moves shown so far
//  - viewUpTo: position right after that many kifu moves (kifu button click)
//  - otherwise: the latest position
'use strict';
const BoardView = (() => {
  function displayedMoves(moves, viewUpTo, replay) {
    if (replay) return moves.slice(0, replay.base)
      .concat(replay.moves.slice(0, replay.idx));
    if (viewUpTo != null) return moves.slice(0, Math.max(0, Math.min(viewUpTo, moves.length)));
    return moves.slice();
  }
  // Replay starts with the first PV move already on the board.
  function startReplay(base, moves) {
    return { base, moves, idx: moves.length ? 1 : 0 };
  }
  // Board geometry: padding wide enough that two-digit row numbers
  // (10-15) and column letters fit fully inside the board frame.
  function geometry(size) {
    const pad = size * 0.068;
    const step = (size - 2 * pad) / 14;
    const font = step * 0.40;
    return {
      pad, step, font,
      // centre x of the row-number labels (left of the grid)
      numX: pad - step * 0.58,
      // baseline y of the column letters (above the grid)
      letterY: pad - step * 0.35,
    };
  }
  return { displayedMoves, startReplay, geometry };
})();
if (typeof module !== 'undefined') module.exports = BoardView;
