# Rapfi WASM measurement page (Phase 3)

Static measurement harness for the Gomoku/Renju engine Rapfi running in the browser.
It runs fixed positions at 100k / 500k / 2M node budgets and reports time, move, eval and depth.
First load downloads about 40 MB of network weights. No data is sent to a server; computation is local.

## Licences
- Rapfi engine (WASM/JS): GNU GPL v3 or later. See LICENSE.
  Corresponding source: https://github.com/dotb1ue/rapfi at commit 1387d11312190ec66665d361ff07a7c70221b78a
  plus the modifications in patches/rapfi-modifications.patch.
- Network weights (in .data): CC0, from https://github.com/dotb1ue/rapfi-networks at commit 7eeb19b.
- Measurement page (index.html, worker.js): GPL-3.0-or-later.

## Build
See BUILD.md.

Bundled libraries (cpptoml, lz4, cxxopts, simde) are part of the upstream Rapfi
source tree at the pinned commit; their licence texts are in that tree under
Rapfi/external/. The complete corresponding source is the pinned upstream
commit plus patches/rapfi-modifications.patch, buildable via BUILD.md.

## Play app
index.html is the Gomoku/Renju play and analysis app (human vs AI /
human vs human, freestyle / Renju, free opening / swap2 / Taraguchi-10
official opening, move analysis, explanations, learning features, kifu
import/export). App code (index.html, app.js, analysis.js, explain.js,
learning.js, realtime.js, reuse.js, bundled-records.js, boardview.js, rules.js, game.js, app-worker.js) is
GPL-3.0-or-later. The Phase 3 measurement page is measure.html
(with worker.js).
