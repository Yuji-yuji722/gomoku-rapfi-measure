// Measurement harness worker: Rapfi WASM (single-thread, SIMD128)
importScripts('rapfi-single-simd128.js');
let mod = null;
let lines = [];
async function init() {
  const t0 = performance.now();
  mod = await Rapfi({
    noExitRuntime: true,
    locateFile: (path) => path,
    onReceiveStdout: (s) => {
      lines.push(s);
      if (s.startsWith('INFO BESTLINE') || s.startsWith('MESSAGE Speed'))
        postMessage({ type: 'progress', line: s });
    },
    onReceiveStderr: (s) => postMessage({ type: 'stderr', line: s }),
    onExit: (c) => postMessage({ type: 'exit', code: c }),
    print: () => {}, printErr: (s) => postMessage({ type: 'stderr', line: s })
  });
  postMessage({ type: 'ready', initMs: Math.round(performance.now() - t0) });
}
init().catch(e => postMessage({ type: 'error', message: String(e && e.message || e) }));

onmessage = (ev) => {
  const d = ev.data;
  if (d.type !== 'run' || !mod) return;
  lines = [];
  const send = (c) => mod.sendCommand(c);
  send('START 15');
  send('INFO rule ' + d.rule);
  send('INFO thread_num 1');
  send('INFO show_detail 2');
  send('INFO max_node ' + d.nodes);
  const board = ['BOARD']
    .concat(d.own.map(p => p[0] + ',' + p[1] + ',1'))
    .concat(d.opp.map(p => p[0] + ',' + p[1] + ',2'))
    .concat(['DONE']).join('\n');
  const t0 = performance.now();
  send(board); // blocks until search finishes; progress lines are posted meanwhile
  const wallMs = Math.round(performance.now() - t0);
  const speed = lines.filter(l => l.includes('Speed')).pop() || '';
  const move = lines[lines.length - 1] || '';
  const evalLine = lines.filter(l => l.startsWith('INFO EVAL')).pop() || '';
  const depthLine = lines.filter(l => l.startsWith('INFO DEPTH')).pop() || '';
  postMessage({ type: 'result', id: d.id, wallMs, move, speed, evalLine, depthLine,
                memMB: (performance.memory ? Math.round(performance.memory.usedJSHeapSize/1048576) : null) });
};
