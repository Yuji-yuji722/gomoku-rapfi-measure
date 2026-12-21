// Rapfi WASM worker for play and analysis. GPL-3.0-or-later.
importScripts('rapfi-single-simd128.js');
let mod=null, lines=[], curId=null;
async function init(){
  const t0=performance.now();
  mod=await Rapfi({noExitRuntime:true, locateFile:p=>p,
    onReceiveStdout:s=>{lines.push(s);
      if(/^INFO (PV|BESTLINE|DEPTH|EVAL|TOTALNODES) /.test(s)) postMessage({type:'progress',id:curId,line:s});},
    onReceiveStderr:s=>postMessage({type:'stderr',line:s}),
    print:()=>{}, printErr:s=>postMessage({type:'stderr',line:s})});
  postMessage({type:'ready',initMs:Math.round(performance.now()-t0)});
}
init().catch(e=>postMessage({type:'error',message:String(e&&e.message||e)}));
onmessage=ev=>{
  const d=ev.data; if(!mod) return;
  if(d.type!=='search'&&d.type!=='analyze') return;
  lines=[]; curId=d.id;
  const send=c=>mod.sendCommand(c);
  send('START 15'); send('INFO rule '+d.rule); send('INFO thread_num 1');
  send('INFO show_detail 2'); send('INFO max_node '+d.nodes);
  // Reset depth limits every search (options persist in the engine);
  // mate refinement raises start_depth so each chunk searches deeper
  // instead of re-proving the same mate from scratch (TT is kept).
  send('INFO max_depth '+(d.maxDepth||99));
  send('INFO start_depth '+(d.startDepth||1));
  const boardCmd=d.type==='analyze'?'YXBOARD':'BOARD';
  const board=[boardCmd].concat(d.own.map(p=>p[0]+','+p[1]+',1'))
    .concat(d.opp.map(p=>p[0]+','+p[1]+',2')).concat(['DONE']).join('\n');
  const t0=performance.now(); send(board);
  if(d.type==='analyze') send('YXNBEST 5');
  const move=lines.filter(l=>/^\d+,\d+$/.test(l)).pop()||'';
  const evalLine=lines.filter(l=>l.startsWith('INFO EVAL')).pop()||'';
  postMessage({type:'result',id:d.id,wallMs:Math.round(performance.now()-t0),move,evalLine,lines});
};
