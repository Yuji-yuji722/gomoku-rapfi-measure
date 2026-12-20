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
  return { displayedMoves, startReplay };
})();
if (typeof module !== 'undefined') module.exports = BoardView;
