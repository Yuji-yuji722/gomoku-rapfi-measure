// Rapfi WASM worker for play and analysis. GPL-3.0-or-later.
importScripts('rapfi-single-simd128.js');
let mod=null, lines=[], curId=null, ttReady=false, queued=[], dbEnabled=false;
let searchSeqCount=0; // searches run; merge re-snapshots while it grows
let lastProgressAt=0, pendingProgress={}, curPvIdx=-1;
// TT dump/load via FS_createDevice char device (FS.readFile not
// exported by the glue; verified in Node: 500k search dump 2.2MB,
// load restores). Searches queue until load decision arrives.
async function init(){
  const t0=performance.now();
  mod=await Rapfi({noExitRuntime:true, locateFile:p=>p,
    onReceiveStdout:s=>{lines.push(s);
      // Battery (measured 2026-12-21): the engine emits ~800 INFO
      // lines/s; posting each one woke the main thread ~800x/s.
      // Progress display updates at most every 100ms anyway, so
      // post at that rate, keeping the latest line of each kind.
      // Only the best-line block (PV 0) is forwarded. Candidate
      // blocks (PV 1+) carry their own EVAL/BESTLINE: forwarding
      // them under throttling dropped the "INFO PV 1" header while
      // a later "INFO EVAL -M8" from that candidate was posted, so
      // the app adopted a worse candidate's mate bound as the
      // position's bound (photo position 2026-12-24: true bound
      // -M24 via j7, candidates j4/j9 -M8; display stuck at -M8
      // and reconstruction within 8 plies could never succeed).
      const pvHead=/^INFO PV (\d+)$/.exec(s);
      if(pvHead) curPvIdx=+pvHead[1];
      else if(s==='INFO PV DONE') curPvIdx=-1;
      else if(curPvIdx===0&&
          /^INFO (BESTLINE|DEPTH|EVAL|TOTALNODES) /.test(s)){
        const now=performance.now();
        if(now-lastProgressAt>=100){ lastProgressAt=now; pendingProgress={};
          postMessage({type:'progress',id:curId,line:s}); }
        else pendingProgress[s.split(' ')[1]]=s;
      }},
    onReceiveStderr:s=>postMessage({type:'stderr',line:s}),
    print:()=>{}, printErr:s=>postMessage({type:'stderr',line:s})});
  postMessage({type:'ready',initMs:Math.round(performance.now()-t0)});
}
init().catch(e=>postMessage({type:'error',message:String(e&&e.message||e)}));
// 3.9/3.10: past-computation database. One file holds the bundled
// opening records, the aggregated records published as chunks
// (records-manifest.json + records-000.db ..., raw YixinDB, depth>=15
// plus determined labels), and everything this browser has searched
// since (play at any budget, opening, analysis, realtime, hint,
// pondering, editor): the engine writes records during every search
// and queries them in the first 6 plies, skipping already-computed
// parts to read deeper. The set budget still counts newly searched
// nodes only. A missing or broken file never stops play: the search
// simply runs without records. A failed manifest/chunk fetch or merge
// likewise keeps the records already at hand; only a broken saved
// file itself reseeds from the bundled records.
//
// Size is managed by the depth bar, not a hard cap (the old 16MB cap
// is gone). The file may grow as aggregated chunks accumulate; only
// when it passes DB_SOFT_LIMIT_BYTES do we prune, raising the
// kept-depth bar a step at a time (determined labels are always
// kept, even if they alone pass the limit). The limit is 128MB: the
// aggregated set alone was already 38.5MB at 12,590 of 35,769
// positions (2026-12-31), so the old 32MB figure pruned the merged
// 1,065,768 records down to 379,486 -- throwing away most of what
// aggregation exists to keep. The finished set is of order 100MB.
// Past the limit, engine load time and merge memory grow with the
// file, and iPhone Safari may evict the whole IndexedDB store under
// quota pressure (the same reason posCache is capped in app.js);
// eviction only reseeds and re-merges, it does not stop play.
// iPhone load time/memory is unmeasured, so revisit this number
// after a real-device check. Same note sits by renderDbNote in app.js.
const DB_SOFT_LIMIT_BYTES=128*1024*1024;
// Compatibility epochs of this build (db-version-design.md). Records
// computed under another eval_epoch must not cut the search (their
// values/depths use an old scale); determined labels (w/l/d) may
// still be merged while label_epoch matches, because a proof does
// not depend on the evaluation scale. Bump eval_epoch when weights
// or search change the value scale, label_epoch only when a fix
// makes old proofs themselves doubtful. Provenance (engine/weights
// in the manifest) is recorded but never used for this judgement.
const CURRENT_EVAL_EPOCH=1;
const CURRENT_LABEL_EPOCH=1;
// Magnitude of VALUE_MATE_FROM_DATABASE in Rapfi (types.h): a label
// carried across epochs keeps only its direction, at this value.
const LABEL_MATE_VALUE=29500;
function recScore(rec){
  // Same choice rule as db-prototype/merge_db.py score(): determined
  // label first, then depth with exact-bound bias +4 (mirrors
  // Rapfi's overwrite_exact_bias default).
  if(!rec||rec.length<5) return [-1,-1];
  const label=String.fromCharCode(rec[0]);
  const v=new DataView(rec.buffer,rec.byteOffset,rec.byteLength)
    .getInt16(3,true);
  const depth=v>>2, bound=v&3;
  return [('wld'.includes(label)?1:0), depth+(bound===3?4:0)];
}
function scoreBetter(a,b){ return a[0]>b[0]||(a[0]===b[0]&&a[1]>b[1]); }
function keyToString(key){
  let s='';
  for(let i=0;i<key.length;i+=8192)
    s+=String.fromCharCode.apply(null,key.subarray(i,i+8192));
  return s;
}
const META_KEY='\0\0\0';
function parseRawDB(buf){
  // Raw YixinDB: u32 count, then (u16 keyLen, key, u16 recLen, rec).
  // Returns a Map keyString -> rec, metadata record dropped, or null
  // if the walk does not end exactly at EOF. Duplicate keys keep the
  // better record.
  try{
    if(!buf||buf.length<4) return null;
    const dv=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);
    const n=dv.getUint32(0,true);
    if(n>4000000) return null;
    let off=4; const map=new Map();
    for(let i=0;i<n;i++){
      const klen=dv.getUint16(off,true); off+=2;
      const key=buf.subarray(off,off+klen); off+=klen;
      const rlen=dv.getUint16(off,true); off+=2;
      const rec=buf.subarray(off,off+rlen); off+=rlen;
      if(off>buf.length) return null;
      const ks=keyToString(key);
      if(ks===META_KEY) continue;
      const old=map.get(ks);
      if(!old||scoreBetter(recScore(rec),recScore(old))) map.set(ks,rec);
    }
    return off===buf.length?map:null;
  }catch(e){ return null; }
}
function serializeRawDB(map){
  const metaRec=new Uint8Array(5+15);
  metaRec.set([0x63,0x68,0x61,0x72,0x73,0x65,0x74,0x3d,0x22,0x55,0x54,
    0x46,0x2d,0x38,0x22],5); // charset="UTF-8"
  let size=4+2+3+2+metaRec.length;
  for(const [ks,rec] of map) size+=4+ks.length+rec.length;
  const out=new Uint8Array(size); const dv=new DataView(out.buffer);
  dv.setUint32(0,map.size+1,true); let o=4;
  const put=(ks,rec)=>{
    dv.setUint16(o,ks.length,true); o+=2;
    for(let i=0;i<ks.length;i++) out[o+i]=ks.charCodeAt(i);
    o+=ks.length;
    dv.setUint16(o,rec.length,true); o+=2;
    out.set(rec,o); o+=rec.length;
  };
  put(META_KEY,metaRec);
  for(const ks of [...map.keys()].sort()) put(ks,map.get(ks));
  return out;
}
function isDeterminedLabel(rec){
  return !!rec&&rec.length>=5&&'wld'.includes(String.fromCharCode(rec[0]));
}
function normalizeLabelRecord(rec){
  // A determined label from another eval epoch: keep the direction
  // only. The mate distance and depth are old-scale values, so the
  // value becomes the fixed database-mate magnitude (sign as stored:
  // 'w' records store a negative mate value, 'l' a positive one,
  // matching the bundled file) and the depth becomes 0 with the
  // label's bound (upper for 'w', lower for 'l', exact for 'd').
  // Label cuts do not depend on depth, so this loses no proof.
  // Any text part is dropped with the old provenance.
  const label=String.fromCharCode(rec[0]);
  const out=new Uint8Array(5); out[0]=rec[0];
  const value=label==='w'?-LABEL_MATE_VALUE:
    label==='l'?LABEL_MATE_VALUE:0;
  const bound=label==='w'?1:label==='l'?2:3;
  const dv=new DataView(out.buffer);
  dv.setInt16(1,value,true); dv.setInt16(3,bound,true);
  return out;
}
function filterRecordMap(map,{keepPlain,keepLabels,normalizeLabels}){
  const out=new Map();
  for(const [ks,rec] of map){
    if(isDeterminedLabel(rec)){
      if(keepLabels) out.set(ks,normalizeLabels?
        normalizeLabelRecord(rec):rec);
    }else if(keepPlain) out.set(ks,rec);
  }
  return out;
}
function mergeRecordMaps(base,chunkMaps,modes){
  // Fold chunk records into the user's accumulation. Nothing is
  // removed: a chunk record replaces an existing one only when it is
  // strictly better (label, then depth+exact bias); ties keep the
  // record already here, so the user's own records survive.
  // modes[i] is the epoch judgement for chunk i: 'full' merges
  // everything, 'labels-only' merges determined labels only
  // (normalised, see above), 'none' merges nothing (the labels
  // themselves are from another label_epoch).
  chunkMaps.forEach((chunk,i)=>{
    const mode=modes?modes[i]:'full';
    if(mode==='none') return;
    for(const [ks,rec0] of chunk){
      if(mode==='labels-only'&&!isDeterminedLabel(rec0)) continue;
      const rec=mode==='labels-only'?normalizeLabelRecord(rec0):rec0;
      const old=base.get(ks);
      // Copy the record bytes: a subarray would keep the whole
      // chunk buffer (about 2MB each) alive in the accumulated map.
      if(!old||scoreBetter(recScore(rec),recScore(old)))
        base.set(ks,rec.slice());
    }
  });
  return base;
}
function pruneDB(buf,limit){
  const cap=limit||DB_SOFT_LIMIT_BYTES;
  if(buf.length<=cap) return buf;
  const map=parseRawDB(buf);
  if(!map) return null;
  // Over the soft limit only: raise the depth bar until it fits.
  // Determined labels stay at every bar; if even the deepest bar
  // does not fit, that result is kept as is (no hard cap).
  for(const minDepth of [15,16,17,18,20,22,24,27,30,33,36,39,42,45]){
    const keep=new Map();
    for(const [ks,rec] of map){
      if(rec.length<5) continue;
      const label=String.fromCharCode(rec[0]);
      const depth=new DataView(rec.buffer,rec.byteOffset,rec.byteLength)
        .getInt16(3,true)>>2;
      if('wld'.includes(label)||depth>=minDepth) keep.set(ks,rec);
    }
    const out=serializeRawDB(keep);
    if(out.length<=cap||minDepth===45) return out;
  }
  return null;
}
// Yielding variants for the background merge. The merge runs in the
// same worker as searches, and a search message cannot be handled
// while a long synchronous parse/merge/serialise runs: measured
// 2027-01-02, the final phase alone blocked the worker for about
// 5.8s in the dev VM (base parse + merge + serialise + engine load),
// during which realtime analysis showed 分析中 with no move at all.
// These variants hand the worker back every few thousand records so
// a queued search runs between slices. Results are identical.
const yieldWorker=()=>new Promise(r=>setTimeout(r,0));
async function parseRawDBAsync(buf){
  try{
    if(!buf||buf.length<4) return null;
    const dv=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);
    const n=dv.getUint32(0,true);
    if(n>4000000) return null;
    let off=4; const map=new Map();
    for(let i=0;i<n;i++){
      const klen=dv.getUint16(off,true); off+=2;
      const key=buf.subarray(off,off+klen); off+=klen;
      const rlen=dv.getUint16(off,true); off+=2;
      const rec=buf.subarray(off,off+rlen); off+=rlen;
      if(off>buf.length) return null;
      const ks=keyToString(key);
      if(ks!==META_KEY){
        const old=map.get(ks);
        if(!old||scoreBetter(recScore(rec),recScore(old)))
          map.set(ks,rec.slice());
      }
      if(i%8192===8191) await yieldWorker();
    }
    return off===buf.length?map:null;
  }catch(e){ return null; }
}
async function mergeRecordMapsAsync(base,chunk,mode){
  if(mode==='none') return base;
  let i=0;
  for(const [ks,rec0] of chunk){
    if(mode!=='labels-only'||isDeterminedLabel(rec0)){
      const rec=mode==='labels-only'?normalizeLabelRecord(rec0):rec0;
      const old=base.get(ks);
      if(!old||scoreBetter(recScore(rec),recScore(old)))
        base.set(ks,rec.slice());
    }
    if(++i%8192===0) await yieldWorker();
  }
  return base;
}
async function serializeRawDBAsync(map){
  const metaRec=new Uint8Array(5+15);
  metaRec.set([0x63,0x68,0x61,0x72,0x73,0x65,0x74,0x3d,0x22,0x55,0x54,
    0x46,0x2d,0x38,0x22],5);
  let size=4+2+3+2+metaRec.length, i=0;
  for(const [ks,rec] of map){
    size+=4+ks.length+rec.length;
    if(++i%16384===0) await yieldWorker();
  }
  const out=new Uint8Array(size); const dv=new DataView(out.buffer);
  dv.setUint32(0,map.size+1,true); let o=4;
  const put=(ks,rec)=>{
    dv.setUint16(o,ks.length,true); o+=2;
    for(let j=0;j<ks.length;j++) out[o+j]=ks.charCodeAt(j);
    o+=ks.length;
    dv.setUint16(o,rec.length,true); o+=2;
    out.set(rec,o); o+=rec.length;
  };
  put(META_KEY,metaRec);
  const keys=[...map.keys()].sort();
  for(let k=0;k<keys.length;k++){
    put(keys[k],map.get(keys[k]));
    if(k%8192===8191) await yieldWorker();
  }
  return out;
}
async function pruneDBAsync(buf,limit){
  const cap=limit||DB_SOFT_LIMIT_BYTES;
  if(buf.length<=cap) return buf;
  const map=await parseRawDBAsync(buf);
  if(!map) return null;
  for(const minDepth of [15,16,17,18,20,22,24,27,30,33,36,39,42,45]){
    const keep=new Map(); let i=0;
    for(const [ks,rec] of map){
      if(rec.length>=5){
        const label=String.fromCharCode(rec[0]);
        const depth=new DataView(rec.buffer,rec.byteOffset,rec.byteLength)
          .getInt16(3,true)>>2;
        if('wld'.includes(label)||depth>=minDepth) keep.set(ks,rec);
      }
      if(++i%16384===0) await yieldWorker();
    }
    const out=await serializeRawDBAsync(keep);
    if(out.length<=cap||minDepth===45) return out;
  }
  return null;
}
function walkRawDB(buf){
  // Walk-only check (no Map built): the record walk must end
  // exactly at EOF. Returns the header count, or -1 when broken.
  try{
    if(!buf||buf.length<4) return -1;
    const dv=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);
    const n=dv.getUint32(0,true);
    if(n>4000000) return -1;
    let off=4;
    for(let i=0;i<n;i++){
      const klen=dv.getUint16(off,true); off+=2+klen;
      const rlen=dv.getUint16(off,true); off+=2+rlen;
      if(off>buf.length) return -1;
    }
    return off===buf.length?n:-1;
  }catch(e){ return -1; }
}
function validDB(buf){
  // A garbage file made the engine spend 174s "loading" 0 records
  // (measured 2026-12-30), so never hand it an unchecked file.
  if(!buf||buf.length<8) return false;
  if(buf[0]===0x04&&buf[1]===0x22&&buf[2]===0x4d&&buf[3]===0x18)
    return true; // LZ4 frame (the bundled file)
  return walkRawDB(buf)>=0;
}
function isRawDB(buf){
  // Aggregated chunks and the user's saved file are raw format; only
  // the bundled seed is LZ4. A chunk that is not raw is not used.
  return !!buf&&buf.length>=8&&
    !(buf[0]===0x04&&buf[1]===0x22&&buf[2]===0x4d&&buf[3]===0x18)&&
    walkRawDB(buf)>=0;
}
function isLZ4Frame(buf){
  return !!buf&&buf.length>=4&&buf[0]===0x04&&buf[1]===0x22&&
    buf[2]===0x4d&&buf[3]===0x18;
}
function decompressLZ4Frame(buf){
  // Minimal LZ4 frame decoder for the bundled seed. The engine
  // opens the LZ4 file but YXSAVEDATABASE writes nothing while the
  // records are unchanged (not dirty), so the seed cannot be turned
  // into raw records through the engine before the first search;
  // merging chunks into it (first load, after clear) needs the raw
  // bytes here. Shipping the seed raw instead would grow it from
  // 1,190,489 to 2,899,517 bytes for every first load. Returns the
  // decompressed bytes, or null on any format violation; callers
  // then keep the records already open, exactly as before.
  // Blocks may reference the previous 64KB (the bundled frame does
  // not set block independence), so decode into one growing buffer.
  try{
    if(!isLZ4Frame(buf)||buf.length<7) return null;
    const flg=buf[4], bd=buf[5];
    if((flg>>6)!==1||(flg&0x02)) return null; // version, reserved bit
    const blockChecksum=!!(flg&0x10), hasContentSize=!!(flg&0x08);
    const contentChecksum=!!(flg&0x04), hasDictId=!!(flg&0x01);
    const maxBlock=[0,0,0,0,65536,262144,1048576,4194304][(bd>>4)&7];
    if(!maxBlock||(bd&0x8f)) return null;
    let off=6, contentSize=-1;
    if(hasContentSize){
      if(off+8>buf.length) return null;
      const dv=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);
      const lo=dv.getUint32(off,true), hi=dv.getUint32(off+4,true);
      if(hi) return null; // far past any record file we accept
      contentSize=lo; off+=8;
      if(contentSize>256*1024*1024) return null;
    }
    if(hasDictId) off+=4;
    off+=1; // header checksum byte (structure is validated below)
    let out=new Uint8Array(contentSize>0?contentSize:65536);
    let outLen=0;
    const ensure=n=>{
      if(outLen+n<=out.length) return true;
      if(outLen+n>256*1024*1024) return false;
      let cap=out.length;
      while(cap<outLen+n) cap*=2;
      const next=new Uint8Array(cap); next.set(out.subarray(0,outLen));
      out=next; return true;
    };
    for(;;){
      if(off+4>buf.length) return null;
      const dv=new DataView(buf.buffer,buf.byteOffset,buf.byteLength);
      const sizeField=dv.getUint32(off,true); off+=4;
      if(sizeField===0) break; // end mark
      const uncompressed=!!(sizeField&0x80000000);
      const blockSize=sizeField&0x7fffffff;
      if(blockSize>maxBlock||off+blockSize>buf.length) return null;
      const blockEnd=off+blockSize;
      const blockStartLen=outLen;
      if(uncompressed){
        if(!ensure(blockSize)) return null;
        out.set(buf.subarray(off,blockEnd),outLen); outLen+=blockSize;
        off=blockEnd;
      }else{
        while(off<blockEnd){
          const token=buf[off++];
          let litLen=token>>4;
          if(litLen===15){
            let b; do{ if(off>=blockEnd) return null;
              b=buf[off++]; litLen+=b; }while(b===255);
          }
          if(off+litLen>blockEnd||!ensure(litLen)) return null;
          out.set(buf.subarray(off,off+litLen),outLen);
          outLen+=litLen; off+=litLen;
          if(off===blockEnd) break; // last sequence: literals only
          if(off+2>blockEnd) return null;
          const offset=buf[off]|(buf[off+1]<<8); off+=2;
          if(offset===0||offset>outLen) return null;
          let matchLen=token&15;
          if(matchLen===15){
            let b; do{ if(off>=blockEnd) return null;
              b=buf[off++]; matchLen+=b; }while(b===255);
          }
          matchLen+=4;
          if(!ensure(matchLen)) return null;
          if(offset>=matchLen){
            out.set(out.subarray(outLen-offset,outLen-offset+matchLen),
              outLen);
            outLen+=matchLen;
          }else{ // overlapping match repeats the last bytes
            let from=outLen-offset;
            for(let i=0;i<matchLen;i++) out[outLen++]=out[from++];
          }
        }
        if(off!==blockEnd) return null;
      }
      if(outLen-blockStartLen>maxBlock) return null;
      if(blockChecksum){ off+=4; if(off>buf.length) return null; }
    }
    if(contentChecksum) off+=4;
    if(off!==buf.length) return null;
    if(contentSize>=0&&outLen!==contentSize) return null;
    return out.slice(0,outLen);
  }catch(e){ return null; }
}
function rawDBBytes(buf){
  // Raw bytes for a record file in either form, validated by the
  // record walk; null when neither form checks out.
  if(!buf) return null;
  if(isLZ4Frame(buf)){
    const raw=decompressLZ4Frame(buf);
    return raw&&walkRawDB(raw)>=0?raw:null;
  }
  return isRawDB(buf)?buf:null;
}
function openDB(bytes){
  // Hand one file to the engine; returns the record count it loaded
  // (0 when it loaded nothing). Caller owns dbEnabled.
  try{mod.sendCommand('INFO usedatabase 0');}catch(e){}
  try{mod.FS_unlink('/rapfi.db');}catch(e){}
  mod.FS_createDataFile('/','rapfi.db',bytes,true,true);
  lines=[]; mod.sendCommand('START 15');
  mod.sendCommand('INFO usedatabase 1');
  mod.sendCommand('INFO database_readonly 0');
  const m=/Loaded Yixin database \((\d+) records\)/.exec(lines.join('\n'));
  return m?+m[1]:0;
}
function dumpRawDB(){
  // The engine's own save is raw format once a search has changed
  // the records; while unchanged it writes nothing and the file
  // stays as opened (LZ4 for the bundled seed), so convert through
  // rawDBBytes either way.
  try{
    lines=[]; mod.sendCommand('YXSAVEDATABASE');
    return rawDBBytes(mod.FS.readFile('/rapfi.db'));
  }catch(e){ return null; }
}
function epochField(v,fallback){
  // Absent epoch (manifests from before epoch fields existed) means
  // the current epoch: the old behaviour, merge everything. A
  // present but malformed epoch invalidates the manifest instead of
  // guessing which records are safe to cut with.
  if(v===undefined) return fallback;
  return Number.isInteger(v)&&v>0?v:null;
}
function provenanceField(v){
  // engine/weights provenance: recorded beside the accumulation,
  // never used for compatibility. Absent is fine (null); a malformed
  // shape invalidates the manifest rather than storing nonsense.
  if(v===undefined) return null;
  if(!v||typeof v!=='object'||Array.isArray(v)) return undefined;
  for(const k of ['name','version','commit','patches'])
    if(v[k]!==undefined&&typeof v[k]!=='string') return undefined;
  if(v.sha256!==undefined&&
     (typeof v.sha256!=='string'||!/^[0-9a-f]{64}$/i.test(v.sha256)))
    return undefined;
  return v;
}
function validateManifest(m){
  if(!m||typeof m!=='object') return null;
  if(typeof m.version!=='string'&&typeof m.version!=='number') return null;
  const version=String(m.version);
  if(!version||!Array.isArray(m.chunks)) return null;
  const evalEpoch=epochField(m.eval_epoch,CURRENT_EVAL_EPOCH);
  const labelEpoch=epochField(m.label_epoch,CURRENT_LABEL_EPOCH);
  const engine=provenanceField(m.engine);
  const weights=provenanceField(m.weights);
  if(evalEpoch===null||labelEpoch===null||
     engine===undefined||weights===undefined) return null;
  const chunks=[];
  for(const c of m.chunks){
    if(!c||typeof c.file!=='string'||!/^records-\d+\.db$/.test(c.file))
      return null;
    if(!Number.isInteger(c.records)||c.records<0) return null;
    if(!Number.isInteger(c.bytes)||c.bytes<=0) return null;
    if(typeof c.sha256!=='string'||!/^[0-9a-f]{64}$/i.test(c.sha256))
      return null;
    // A chunk may override the manifest epochs/provenance (one chunk
    // never mixes epochs); absent fields inherit the manifest's.
    const ce=epochField(c.eval_epoch,evalEpoch);
    const cl=epochField(c.label_epoch,labelEpoch);
    const cEngine=c.engine===undefined?engine:provenanceField(c.engine);
    const cWeights=c.weights===undefined?weights:
      provenanceField(c.weights);
    if(ce===null||cl===null||cEngine===undefined||cWeights===undefined)
      return null;
    chunks.push({file:c.file,records:c.records,bytes:c.bytes,
      sha256:c.sha256,eval_epoch:ce,label_epoch:cl,
      engine:cEngine,weights:cWeights});
  }
  // Optional delta: only the records new or better than the
  // previous published version, for a browser that already merged
  // that version in full. A malformed delta is ignored (the full
  // chunks are read instead), never a reason to drop the manifest.
  let delta=null;
  if(m.delta&&typeof m.delta==='object'&&
     (typeof m.delta.from_version==='string'||
      typeof m.delta.from_version==='number')&&
     String(m.delta.from_version)&&
     String(m.delta.from_version)!==version&&
     Array.isArray(m.delta.chunks)&&m.delta.chunks.length){
    const dchunks=[];
    let ok=true;
    for(const c of m.delta.chunks){
      if(!c||typeof c.file!=='string'||
         !/^records-delta-\d+\.db$/.test(c.file)||
         !Number.isInteger(c.records)||c.records<0||
         !Number.isInteger(c.bytes)||c.bytes<=0||
         typeof c.sha256!=='string'||
         !/^[0-9a-f]{64}$/i.test(c.sha256)){ ok=false; break; }
      dchunks.push({file:c.file,records:c.records,bytes:c.bytes,
        sha256:c.sha256,eval_epoch:evalEpoch,label_epoch:labelEpoch,
        engine,weights});
    }
    if(ok) delta={from_version:String(m.delta.from_version),
      chunks:dchunks};
  }
  return {version,chunks,delta,engine,weights,
    eval_epoch:evalEpoch,label_epoch:labelEpoch};
}
function chunkMergeMode(chunk){
  if(chunk.label_epoch!==CURRENT_LABEL_EPOCH) return 'none';
  if(chunk.eval_epoch!==CURRENT_EVAL_EPOCH) return 'labels-only';
  return 'full';
}
function manifestMergeMode(manifest){
  // Overall mode recorded beside the accumulation: 'labels-only'
  // whenever any chunk could not be merged in full, so that the
  // same version is merged again in full once this build's epochs
  // catch up with the manifest's.
  return manifest.chunks.every(c=>chunkMergeMode(c)==='full')?
    'full':'labels-only';
}
async function fetchWithTimeout(url,opts,ms){
  // A stalled fetch must never hold up play (2027-01-02 photo:
  // realtime analysis stuck at 分析中 with no move shown while the
  // manifest fetch had not returned; searches queue behind setup).
  if(typeof AbortController==='undefined') return fetch(url,opts);
  const ctl=new AbortController();
  const timer=setTimeout(()=>ctl.abort(),ms);
  try{ return await fetch(url,{...(opts||{}),signal:ctl.signal}); }
  finally{ clearTimeout(timer); }
}
async function fetchManifest(){
  try{
    // The manifest decides whether chunks are read at all, so never
    // take it from cache: no-store plus a cache-busting query (a CDN
    // may ignore the request directive).
    const r=await fetchWithTimeout('records-manifest.json?t='+Date.now(),
      {cache:'no-store'},10000);
    if(!r.ok) return null;
    return validateManifest(await r.json());
  }catch(e){ return null; }
}
async function sha256Hex(buf){
  const digest=await crypto.subtle.digest('SHA-256',buf);
  return [...new Uint8Array(digest)]
    .map(b=>b.toString(16).padStart(2,'0')).join('');
}
async function fetchChunkBuffer(manifest,c){
  // Chunk file names are reused across versions, so key the URL
  // by version; the sha256 check catches anything stale anyway.
  const r=await fetchWithTimeout(c.file+'?v='+
    encodeURIComponent(manifest.version),{cache:'no-store'},60000);
  if(!r.ok) throw new Error('chunk fetch '+c.file);
  const buf=new Uint8Array(await r.arrayBuffer());
  if(buf.length!==c.bytes) throw new Error('chunk bytes '+c.file);
  if(await sha256Hex(buf)!==c.sha256.toLowerCase())
    throw new Error('chunk sha256 '+c.file);
  return buf;
}
async function parseChunk(c,buf){
  // Every chunk must match the manifest (bytes, sha256, record
  // count) and pass the raw-format walk; any failure aborts the
  // whole merge and the current records stay in use.
  if(!isRawDB(buf)) throw new Error('chunk format '+c.file);
  const map=await parseRawDBAsync(buf);
  if(!map||map.size!==c.records) throw new Error('chunk records '+c.file);
  return map;
}
function normalizeSavedMeta(savedMeta,savedVersion){
  // The side record kept in IndexedDB beside the accumulation file:
  // which manifest version was merged, in which mode, the epochs the
  // accumulation itself belongs to, and the provenance of the merged
  // chunks. A bare saved version (from before side records existed)
  // is a full merge under the current epochs: everything saved so
  // far was computed by this engine/weights generation.
  const meta=savedMeta&&typeof savedMeta==='object'?savedMeta:null;
  const version=meta&&'merged_version' in meta?
    (meta.merged_version!=null?String(meta.merged_version):null):
    savedVersion!=null?String(savedVersion):null;
  const epoch=(v,fallback)=>Number.isInteger(v)&&v>0?v:fallback;
  return {
    merged_version:version,
    merged_mode:meta&&meta.merged_mode==='labels-only'?
      'labels-only':'full',
    eval_epoch:epoch(meta&&meta.eval_epoch,CURRENT_EVAL_EPOCH),
    label_epoch:epoch(meta&&meta.label_epoch,CURRENT_LABEL_EPOCH),
    engine:meta&&meta.engine!==undefined?meta.engine:null,
    weights:meta&&meta.weights!==undefined?meta.weights:null,
    hasSideRecord:!!meta,
  };
}
function makeSideRecord(version,mode,manifest,saved){
  // eval_epoch/label_epoch describe the accumulation file itself
  // (current, once any conversion/merge here has run);
  // merged_*_epoch and engine/weights describe the chunks that were
  // merged in, so a later build can tell what is already inside.
  return {
    merged_version:version,
    merged_mode:mode,
    eval_epoch:CURRENT_EVAL_EPOCH,
    label_epoch:CURRENT_LABEL_EPOCH,
    merged_eval_epoch:manifest?manifest.eval_epoch:null,
    merged_label_epoch:manifest?manifest.label_epoch:null,
    engine:manifest?manifest.engine:(saved?saved.engine:null),
    weights:manifest?manifest.weights:(saved?saved.weights:null),
  };
}
let dbSetupPromise=null;
function flushQueued(){
  if(!ttReady||dbSetupPromise) return;
  const q=queued; queued=[]; q.forEach(runSearch);
}
function startSetupDB(userBytes,savedVersion,savedMeta){
  // Searches queue behind setup (the loadTT wait): the records at
  // hand are opened first. Aggregated chunks merge in the
  // background afterwards (see mergeChunksInBackground), so a large
  // chunk set never blocks the first move.
  const p=setupDB(userBytes,savedVersion,savedMeta).catch(()=>{});
  dbSetupPromise=p;
  p.then(()=>{ if(dbSetupPromise===p) dbSetupPromise=null; flushQueued(); });
  return p;
}
let dbMergePromise=null, dbGeneration=0;
function postDbLoaded(state,saveBytes,saveMeta,mergeError,merging){
  const msg={type:'dbLoaded',ok:dbEnabled,source:state.source,
    records:state.records,aggregated:state.aggregated,
    mergedMode:state.mergedMode,
    fileBytes:state.bytes?state.bytes.length:0,merging:!!merging};
  if(mergeError) msg.mergeError=mergeError; // diagnosis only, not shown
  const transfer=[];
  if(saveBytes){ msg.saveBytes=saveBytes.buffer; transfer.push(saveBytes.buffer); }
  if(saveMeta){ msg.meta=saveMeta; msg.version=saveMeta.merged_version; }
  postMessage(msg,transfer);
}
async function mergeChunksInBackground(gen,state,manifest,mode,saved,chunkList){
  // Read the chunks one at a time (the next fetch starts while the
  // current chunk is parsed and folded in), so memory holds one
  // chunk map plus the accumulated records, not every chunk map.
  // Searches run meanwhile on the records already open; their new
  // records are picked up by dumping the engine file at the end,
  // so nothing searched during the merge is lost. A reset bumps
  // the generation and this merge abandons its result.
  const chunks=chunkList||manifest.chunks;
  const modes=chunks.map(chunkMergeMode);
  const accum=new Map();
  let effective=0;
  let nextFetch=chunks.length?
    fetchChunkBuffer(manifest,chunks[0]):null;
  for(let i=0;i<chunks.length;i++){
    const buf=await nextFetch;
    nextFetch=i+1<chunks.length?
      fetchChunkBuffer(manifest,chunks[i+1]):null;
    if(gen!==dbGeneration) return;
    const map=await parseChunk(chunks[i],buf);
    effective+=modes[i]==='full'?map.size:
      modes[i]==='labels-only'?
        [...map.values()].filter(isDeterminedLabel).length:0;
    await mergeRecordMapsAsync(accum,map,modes[i]);
    // Yield so a queued search message is not starved by parsing.
    await new Promise(r=>setTimeout(r,0));
    if(gen!==dbGeneration) return;
  }
  if(effective===0){
    // Nothing this build may merge; remember the version and mode
    // so the chunks are not re-read every start, and a later build
    // whose epochs catch up merges them in full.
    state.mergedMode=mode;
    const saveMeta=makeSideRecord(manifest.version,mode,manifest,saved);
    let saveBytes=null;
    if(state.source==='bundled'&&state.bytes){
      // On a first load there is no saved file yet for the side
      // record to sit beside; save the records now open (bundled
      // plus anything searched meanwhile) raw, or every start
      // would reseed and re-read these chunks.
      const raw=dbEnabled?dumpRawDB():rawDBBytes(state.bytes);
      if(raw) saveBytes=raw.slice();
    }
    postDbLoaded(state,saveBytes,saveMeta,null,false);
    return;
  }
  // Final phase, in yielding slices. Searches run between slices
  // and write new records into the engine file, so the base is
  // re-dumped and the phase repeated while searches keep landing
  // (bounded: after three rounds the swap proceeds; the records
  // from the last round's slices remain in the transposition table
  // and the app's position records, only this file misses them).
  let merged=null;
  for(let attempt=0;attempt<3;attempt++){
    const seqAtDump=searchSeqCount;
    let baseMap=null;
    if(dbEnabled){
      const raw=dumpRawDB();
      if(raw) baseMap=await parseRawDBAsync(raw);
    }
    if(!baseMap&&state.bytes){
      const rawBase=rawDBBytes(state.bytes);
      if(rawBase) baseMap=await parseRawDBAsync(rawBase);
    }
    if(gen!==dbGeneration) return;
    if(!baseMap&&dbEnabled) throw new Error('base records unreadable');
    if(!baseMap){ baseMap=new Map(); state.source='aggregated'; }
    await mergeRecordMapsAsync(baseMap,accum,'full');
    if(gen!==dbGeneration) return;
    merged=await pruneDBAsync(await serializeRawDBAsync(baseMap));
    if(!merged) throw new Error('merge prune failed');
    if(gen!==dbGeneration) return;
    if(searchSeqCount===seqAtDump) break;
  }
  let mergedRecords=0;
  try{ mergedRecords=openDB(merged); }catch(e){ mergedRecords=0; }
  if(mergedRecords>0){
    state.records=mergedRecords; dbEnabled=true;
    state.aggregated=true; state.mergedMode=mode; state.bytes=merged;
    postDbLoaded(state,merged.slice(),
      makeSideRecord(manifest.version,mode,manifest,saved),null,false);
  }else{
    // Merged file would not open: restore what was open before.
    state.records=0; dbEnabled=false;
    if(state.bytes&&validDB(state.bytes)){
      try{ state.records=openDB(state.bytes); }catch(e){ state.records=0; }
      dbEnabled=state.records>0;
    }
    if(!dbEnabled){
      try{mod.sendCommand('INFO usedatabase 0');}catch(e){}
      try{mod.FS_unlink('/rapfi.db');}catch(e){}
    }
    postDbLoaded(state,null,null,'merged file would not open',false);
  }
}
async function fetchBundled(){
  try{ const r=await fetchWithTimeout('rapfi-records.db?v=1',null,30000);
    if(r.ok) return new Uint8Array(await r.arrayBuffer());
  }catch(e){}
  return null;
}
async function setupDB(userBytes,savedVersion,savedMeta){
  dbEnabled=false;
  let bytes=userBytes&&(userBytes.length||userBytes.byteLength)?
    new Uint8Array(userBytes):null;
  if(bytes&&!validDB(bytes)) bytes=null; // broken saved file: reseed
  let source=bytes?'saved':'bundled';
  if(!bytes) bytes=await fetchBundled();
  const saved=normalizeSavedMeta(savedMeta,savedVersion);
  // A reseeded bundled file contains no aggregated records yet, even
  // if a version was saved before the saved file broke; only a saved
  // accumulation can already hold the merged version.
  let mergedVersion=source==='saved'?saved.merged_version:null;
  let mergedMode=source==='saved'?saved.merged_mode:'full';
  let records=0, aggregated=!!mergedVersion;
  let saveBytes=null, saveMeta=null, mergeError=null;
  let conversionFailed=false;
  // Epoch conversion of a saved accumulation from another generation
  // (first start after an engine/weights update): plain records of
  // another eval_epoch must not cut this build's search, and labels
  // of another label_epoch must not be trusted as proofs. What may
  // stay, stays (labels normalised when their epoch differs); the
  // converted file replaces the accumulation. If conversion itself
  // fails, play without records and leave the saved file untouched
  // for a retry next start, rather than cutting with old values.
  if(source==='saved'&&bytes&&
     (saved.eval_epoch!==CURRENT_EVAL_EPOCH||
      saved.label_epoch!==CURRENT_LABEL_EPOCH)){
    const raw=rawDBBytes(bytes);
    const map=raw?parseRawDB(raw):null;
    if(!map){
      conversionFailed=true;
      mergeError='epoch conversion failed';
    }else{
      const keepPlain=saved.eval_epoch===CURRENT_EVAL_EPOCH;
      const converted=filterRecordMap(map,{
        keepPlain,
        keepLabels:saved.label_epoch===CURRENT_LABEL_EPOCH,
        normalizeLabels:!keepPlain,
      });
      if(converted.size===0){
        // Nothing usable is left: reseed from the bundled records
        // (this build's generation) and merge the chunks afresh.
        bytes=await fetchBundled();
        source='bundled'; mergedVersion=null; mergedMode='full';
        aggregated=false;
        const rawBundled=bytes?rawDBBytes(bytes):null;
        if(rawBundled){
          saveBytes=rawBundled.slice();
          saveMeta=makeSideRecord(null,'full',null,saved);
        }
      }else{
        bytes=serializeRawDB(converted);
        saveBytes=bytes.slice();
        // The plain part of any earlier merge is gone; a manifest of
        // the same version that this build can merge in full must
        // be merged again, which 'labels-only' records.
        mergedMode='labels-only';
        saveMeta=makeSideRecord(mergedVersion,mergedMode,null,saved);
      }
    }
  }
  if(!conversionFailed&&bytes&&validDB(bytes)){
    try{ records=openDB(bytes); }catch(e){ records=0; }
    dbEnabled=records>0;
    if(!dbEnabled){ // broken file: drop it, play on without records
      try{mod.sendCommand('INFO usedatabase 0');}catch(e){}
      try{mod.FS_unlink('/rapfi.db');}catch(e){}
    }
  }
  // Aggregated chunks: read them only when the manifest version
  // differs from the saved one (or the saved merge was labels-only
  // and this build can now merge that version in full), merge once
  // into the accumulation, and hand the result back for IndexedDB
  // together with the side record, so the same version is never
  // merged twice in full. Chunks of another eval_epoch contribute
  // determined labels only; chunks of another label_epoch
  // contribute nothing. The merge runs in the background: the
  // records opened above are usable at once, and any failure
  // leaves them exactly as they are.
  // The manifest check itself is background work too: searches
  // queue behind setup, so awaiting the network here held the
  // first move (and the realtime display) hostage to a slow or
  // stalled fetch (2027-01-02 photo). Report the records at hand
  // first, then check the manifest.
  const state={source,records,aggregated,mergedMode,bytes};
  postDbLoaded(state,saveBytes,saveMeta,mergeError,false);
  if(conversionFailed) return;
  const gen=++dbGeneration;
  dbMergePromise=(async()=>{
    const manifest=await fetchManifest();
    if(!manifest||gen!==dbGeneration) return;
    const mode=manifestMergeMode(manifest);
    const needMerge=manifest.version!==mergedVersion||
      (mergedMode==='labels-only'&&mode==='full');
    if(!needMerge){
      // Already merged: refresh the side record when it is missing
      // (bare version from before) or its provenance is stale.
      if(!saved.hasSideRecord||saveMeta||
         JSON.stringify(saved.engine)!==JSON.stringify(manifest.engine)||
         JSON.stringify(saved.weights)!==JSON.stringify(manifest.weights))
        postDbLoaded(state,null,
          makeSideRecord(mergedVersion,mergedMode,manifest,saved),
          null,false);
      return;
    }
    // Already merged the previous version in full: the delta
    // (new or better records only) is enough, and much smaller
    // than the whole set. Anything else reads the full chunks.
    const chunkList=source==='saved'&&mergedMode==='full'&&
      manifest.delta&&
      manifest.delta.from_version===mergedVersion?
      manifest.delta.chunks:null;
    postDbLoaded(state,null,null,null,true); // merging flag for the note
    await mergeChunksInBackground(gen,state,manifest,mode,saved,chunkList);
  })().catch(e=>{
    if(gen!==dbGeneration) return;
    // Keep the current records; retry next startup. The count may
    // have grown by searches meanwhile, so only clear the merging
    // flag with the state at hand.
    postDbLoaded(state,null,null,String(e&&e.message||e),false);
  }).then(()=>{ if(gen===dbGeneration) dbMergePromise=null; });
}
async function dumpDB(){
  if(!dbEnabled){ postMessage({type:'dbDump',bytes:null}); return; }
  try{
    const raw=dumpRawDB();
    const buf=raw&&await pruneDBAsync(raw);
    if(!buf){ postMessage({type:'dbDump',bytes:null}); return; }
    const out=buf.slice();
    postMessage({type:'dbDump',bytes:out.buffer},[out.buffer]);
  }catch(e){ postMessage({type:'dbDump',bytes:null}); }
}
function resetDB(){
  // Back to bundled + aggregated: the caller has already deleted the
  // saved accumulation and its version, so setup reseeds and merges
  // the current chunks once more. A merge still running from before
  // the reset is abandoned by the generation bump.
  dbGeneration++;
  startSetupDB(null,null,null);
}
function loadTT(bytes,dbBytes,dbVersion,dbMeta){
  let ok=false;
  if(bytes&&(bytes.length||bytes.byteLength)){
    try{ let idx=0; const buf=new Uint8Array(bytes);
      try{mod.FS_unlink('/dev/ttload');}catch(e){}
      mod.FS_createDevice('/dev','ttload',()=>idx<buf.length?buf[idx++]:null,()=>{});
      lines=[]; mod.sendCommand('YXHASHLOAD /dev/ttload');
      ok=lines.some(l=>l.includes('loaded successfully'));
    }catch(e){}
  }
  startSetupDB(dbBytes,dbVersion,dbMeta).then(()=>{
    ttReady=true;
    postMessage({type:'ttLoaded',ok});
    flushQueued();
  });
}
function dumpTT(){
  try{ const captured=[];
    try{mod.FS_unlink('/dev/ttdump');}catch(e){}
    mod.FS_createDevice('/dev','ttdump',()=>null,c=>{captured.push(c&255);});
    lines=[]; mod.sendCommand('YXHASHDUMP /dev/ttdump');
    const buf=new Uint8Array(captured);
    postMessage({type:'ttDump',bytes:buf.buffer},[buf.buffer]);
  }catch(e){ postMessage({type:'ttDump',bytes:null}); }
}
function dumpAll(){
  if(dbSetupPromise){ dbSetupPromise.then(dumpAll); return; }
  dumpTT(); dumpDB();
}
function runSearch(d){
  searchSeqCount++;
  lines=[]; curId=d.id; curPvIdx=-1; pendingProgress={}; lastProgressAt=0;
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
  for(const k in pendingProgress)
    postMessage({type:'progress',id:d.id,line:pendingProgress[k]});
  pendingProgress={};
  const move=lines.filter(l=>/^\d+,\d+$/.test(l)).pop()||'';
  const evalLine=lines.filter(l=>l.startsWith('INFO EVAL')).pop()||'';
  let dbHits=0,dbCuts=0;
  if(dbEnabled){ const keep=lines; lines=[]; send('YXDBSTATS');
    const m=/DBSTATS hits=(\d+) cuts=(\d+)/.exec(lines.join('\n'));
    if(m){ dbHits=+m[1]; dbCuts=+m[2]; } lines=keep; }
  postMessage({type:'result',id:d.id,wallMs:Math.round(performance.now()-t0),move,evalLine,lines,dbHits,dbCuts});
}
onmessage=ev=>{
  const d=ev.data; if(!mod) return;
  if(d.type==='loadTT'){ loadTT(d.bytes,d.dbBytes,d.dbVersion,d.dbMeta); return; }
  if(d.type==='dumpTT'){ if(ttReady) dumpAll(); return; }
  if(d.type==='resetDB'){ if(ttReady) resetDB(); return; }
  if(d.type!=='search'&&d.type!=='analyze') return;
  if(!ttReady||dbSetupPromise){ queued=[d]; return; }
  runSearch(d);
};
