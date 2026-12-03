/* ============================================================
   settings.js — the handful of settings that belong to the
   player rather than to one tool.

   Pick the key once and every tool is in it. Set the drone level
   once and it is set everywhere. Progress is deliberately NOT
   here: the two curricula are different syllabi — fifteen chord
   pairs against eight charts by five ranges — and folding them
   into one number would say something false about both.

   Load this BEFORE a tool's own script.
   ============================================================ */
const Shared = (() => {
  "use strict";
  const LS = 'ear-training-shared-v1';

  /* Only genuinely player-level things. A tool's own switches — Melodic
     Ear's "show the rhythm", Relative Ear's "home chord before each play",
     and anything about where you are in a curriculum — stay with the tool. */
  const DEF = {
    key:'C',              /* always a real key: 'auto' would mean different
                             things in different tools, so it is not shared */
    tempo:86,
    singTol:'standard',
    droneVol:0.45,
    droneFifth:true,      /* Pa in the drone — the tanpura voicing */
    singHome:true,
    drone:false,
    frets:true
  };
  const NAMES = Object.keys(DEF);

  let v = null;
  function load(){
    if(v) return v;
    let raw = null;
    try{ raw = JSON.parse(localStorage.getItem(LS)); }catch(e){}
    v = Object.assign({}, DEF, raw && typeof raw === 'object' ? raw : {});
    if(!NAMES.includes('key') || typeof v.key !== 'string' || v.key === 'auto') v.key = DEF.key;
    return v;
  }
  function persist(){ try{ localStorage.setItem(LS, JSON.stringify(load())); }catch(e){} }

  const subs = [];
  function fire(k){ subs.forEach(f => { try{ f(k); }catch(e){} }); }

  /* Another tab — the other tool open beside this one — changed something.
     Re-read and let the page repaint its controls. */
  try{
    window.addEventListener('storage', e => {
      if(e.key !== LS) return;
      v = null; load(); fire(null);
    });
  }catch(e){}

  return {
    names: NAMES,
    get: k => load()[k],
    set(k, val){
      if(!NAMES.includes(k)) throw new Error('not a shared setting: ' + k);
      if(load()[k] === val) return;
      load()[k] = val; persist(); fire(k);
    },
    /* Hand a tool's own settings object the shared ones as live properties,
       so every existing `S.settings.key` read and write keeps working and
       quietly goes through here instead. */
    adopt(target){
      NAMES.forEach(k => Object.defineProperty(target, k, {
        get: () => load()[k],
        set: val => Shared.set(k, val),
        enumerable: true, configurable: true
      }));
      return target;
    },
    onChange: f => subs.push(f)
  };
})();
