/* ============================================================
   sing.js — the shared sing-back engine for Melodic Ear and
   Relative Ear. The pitch detector is Nail the Pitch's: the
   McLeod pitch method with its autocorrelation done by FFT, the
   earliest-peak pick that stops rich voices reading an octave
   high, parabolic interpolation, and a median tracker that
   bridges consonants.

   Octaves are folded away everywhere. A bass and a soprano
   singing the same note are judged alike: the only questions are
   which note you are on and how far off it you are.
   ============================================================ */
const Sing = (() => {
  "use strict";

  /* ---------------- detector: ported from Nail the Pitch ---------------- */
  class FFT {
    constructor(size){
      this.size = size; this.levels = Math.round(Math.log2(size));
      this.cos = new Float64Array(size / 2); this.sin = new Float64Array(size / 2);
      for(let i = 0; i < size / 2; i++){ const a = 2 * Math.PI * i / size; this.cos[i] = Math.cos(a); this.sin[i] = Math.sin(a); }
      this.rev = new Int32Array(size);
      for(let i = 0; i < size; i++){
        let v = 0, x = i;
        for(let b = 0; b < this.levels; b++){ v = (v << 1) | (x & 1); x >>= 1; }
        this.rev[i] = v;
      }
    }
    transform(re, im){
      const n = this.size;
      for(let i = 0; i < n; i++){
        const j = this.rev[i];
        if(j > i){ let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
      }
      for(let block = 2; block <= n; block *= 2){
        const half = block / 2, step = n / block;
        for(let s = 0; s < n; s += block){
          let k = 0;
          for(let i = s; i < s + half; i++){
            const j = i + half, c = this.cos[k], sn = this.sin[k];
            const tr = re[j] * c + im[j] * sn, ti = im[j] * c - re[j] * sn;
            re[j] = re[i] - tr; im[j] = im[i] - ti; re[i] += tr; im[i] += ti;
            k += step;
          }
        }
      }
    }
    inverse(re, im){
      this.transform(im, re);
      const sc = 1 / this.size;
      for(let i = 0; i < this.size; i++){ re[i] *= sc; im[i] *= sc; }
    }
  }

  const WIN = 2048;

  class PitchDetector {
    constructor(sampleRate){
      this.sampleRate = sampleRate;
      this.fftSize = WIN * 2;
      this.fft = new FFT(this.fftSize);
      this.real = new Float64Array(this.fftSize);
      this.imag = new Float64Array(this.fftSize);
      this.nsdf = new Float64Array(WIN);
      this.minFrequency = 62; this.maxFrequency = 2300;
      this.amplitudeThreshold = 0.0025; this.clarityThreshold = 0.5; this.peakRatio = 0.85;
      this.voiced = false;
    }
    estimate(samples){
      const n = WIN;
      if(samples.length < n) return {frequency:null, clarity:0, amplitude:0};
      let mean = 0;
      for(let i = 0; i < n; i++) mean += samples[i];
      mean /= n;
      let sumSquares = 0;
      for(let i = 0; i < n; i++){ const v = samples[i] - mean; this.real[i] = v; this.imag[i] = 0; sumSquares += v * v; }
      this.real.fill(0, n); this.imag.fill(0, n);
      const amplitude = Math.sqrt(sumSquares / n);
      /* hysteresis: a note already held may get quieter before it is dropped */
      const ampGate = this.voiced ? this.amplitudeThreshold * 0.5 : this.amplitudeThreshold;
      if(amplitude < ampGate){ this.voiced = false; return {frequency:null, clarity:0, amplitude}; }

      this.fft.transform(this.real, this.imag);
      for(let i = 0; i < this.fftSize; i++){
        const p = this.real[i] * this.real[i] + this.imag[i] * this.imag[i];
        this.real[i] = p; this.imag[i] = 0;
      }
      this.fft.inverse(this.real, this.imag);

      const tauMax = Math.min(n - 1, Math.floor(this.sampleRate / this.minFrequency));
      const tauMin = Math.max(2, Math.floor(this.sampleRate / this.maxFrequency));
      let m = 2 * sumSquares;
      this.nsdf[0] = 1;
      for(let tau = 1; tau <= tauMax; tau++){
        const dropped = samples[n - tau] - mean, leading = samples[tau - 1] - mean;
        m -= dropped * dropped + leading * leading;
        this.nsdf[tau] = m > 1e-12 ? (2 * this.real[tau]) / m : 0;
      }
      const peak = this.selectPeak(tauMin, tauMax);
      if(!peak){ this.voiced = false; return {frequency:null, clarity:0, amplitude}; }
      const frequency = this.sampleRate / peak.lag;
      const clarityGate = this.voiced ? this.clarityThreshold - 0.12 : this.clarityThreshold;
      if(frequency < this.minFrequency || frequency > this.maxFrequency || peak.value < clarityGate){
        this.voiced = false;
        return {frequency:null, clarity:Math.max(0, peak.value), amplitude};
      }
      this.voiced = true;
      return {frequency, clarity:Math.min(1, peak.value), amplitude};
    }
    /* Starts at lag 1, not tauMin: for a high note tauMin already lies past
       the fundamental's own peak and would report the note an octave low. */
    selectPeak(tauMin, tauMax){
      if(tauMax <= tauMin + 1 || tauMax <= 2) return null;
      let tau = 1;
      while(tau < tauMax && this.nsdf[tau] > 0) tau++;
      while(tau < tauMax && this.nsdf[tau] <= 0) tau++;
      if(tau >= tauMax) return null;
      const maxima = [];
      let highest = -Infinity, index = tau;
      while(index < tauMax){
        if(this.nsdf[index] > this.nsdf[index - 1] && this.nsdf[index] >= this.nsdf[index + 1]){
          maxima.push(index);
          if(this.nsdf[index] > highest) highest = this.nsdf[index];
          while(index < tauMax && this.nsdf[index] >= this.nsdf[index + 1]) index++;
        }
        index++;
      }
      if(!maxima.length || highest <= 0) return null;
      const threshold = highest * this.peakRatio;
      let chosen = maxima.find(t => this.nsdf[t] >= threshold);
      if(chosen === undefined) chosen = maxima[0];
      if(chosen < tauMin) return null;
      return this.interpolate(chosen, tauMax);
    }
    interpolate(index, tauMax){
      if(index <= 0 || index >= tauMax) return {lag:index, value:this.nsdf[index]};
      const l = this.nsdf[index - 1], c = this.nsdf[index], r = this.nsdf[index + 1];
      const den = 2 * c - l - r;
      if(Math.abs(den) < 1e-12) return {lag:index, value:c};
      const shift = (0.5 * (r - l)) / den;
      if(Math.abs(shift) >= 1) return {lag:index, value:c};
      return {lag:index + shift, value:c + 0.25 * (r - l) * shift};
    }
  }

  class PitchTracker {
    constructor(){ this.medianWindow = 5; this.onsetFrames = 2; this.releaseFrames = 8; this.anchorHz = 440; this.reset(); }
    reset(){ this.recent = []; this.voicedRun = 0; this.unvoicedRun = 0; this.lastCents = null; }
    process(est){
      if(est.frequency === null){
        this.unvoicedRun++;
        if(this.unvoicedRun >= this.releaseFrames){ this.voicedRun = 0; this.recent = []; this.lastCents = null; }
        const held = this.unvoicedRun < this.releaseFrames ? this.lastCents : null;
        return held === null ? null : this.toHz(held);
      }
      this.unvoicedRun = 0; this.voicedRun++;
      let measured = this.toCents(est.frequency);
      if(this.lastCents !== null){
        for(const oct of [-1200, 1200]){
          if(Math.abs(measured - this.lastCents - oct) < 60){ measured -= oct; break; }
        }
      }
      this.recent.push(measured);
      if(this.recent.length > this.medianWindow) this.recent.shift();
      const s = [...this.recent].sort((a, b) => a - b), mid = s.length >> 1;
      const sm = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
      this.lastCents = sm;
      return this.voicedRun < this.onsetFrames ? null : this.toHz(sm);
    }
    toCents(f){ return 1200 * Math.log2(f / this.anchorHz); }
    toHz(c){ return this.anchorHz * Math.pow(2, c / 1200); }
  }

  /* ---------------- the sing-back panel ---------------- */
  const TOL = {easy:40, standard:25, tight:12};
  const LOCK_MS = 450;            /* held in tune this long and the note locks */
  /* Drone work is not a test — it is dwelling. A mode may ask for a longer
     hold so you have to stay on the note long enough to feel what it does
     against home, rather than touching it and moving on. */
  const lockMs = () => (cfg && cfg.lockMs) || LOCK_MS;
  const SPAN = 5;                 /* seconds of trace on screen */
  const RANGE = 300;              /* cents above and below the target drawn */
  const DEGS = ['1','♭2','2','♭3','3','4','♯4','5','♭6','6','♭7','7'];
  const MIC = '<svg class="mic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3m5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11z"/></svg>';
  const embedded = (() => { try{ return window.self !== window.top; }catch(e){ return true; } })();

  let H = null;                   /* the host app's hooks */
  let el = null, cfg = null, setIx = 0, slots = [], cur = 0, finished = false;
  let stream = null, source = null, analyser = null, frameBuf = null, det = null;
  const trk = new PitchTracker();
  let raf = 0, listening = false, starting = false, blockedMsg = null;
  let muteUntil = 0, hold = 0, accum = [], helped = false, unvoiced = 0;
  /* sm: the sung pitch smoothed over ~120 ms, so vibrato is judged by its
     centre rather than its swing. grace: after a note locks, the voice is
     still on it for a moment — that tail belongs to the note just locked,
     not to the next one, until you breathe or move. */
  let sm = null, grace = null, graceAt = 0, lastHitIx = -2;
  let trace = [], reading = null, level = 0, lastSound = -1, lastFrame = 0;
  let colors = null, ro = null, lastRead = '';

  const $q = s => el.querySelector(s);
  const now = () => (H && H.ctx() ? H.ctx().currentTime : performance.now() / 1000);
  const fold = c => ((((c + 600) % 1200) + 1200) % 1200) - 600;
  const midiOf = f => 69 + 12 * Math.log2(f / 440);

  /* A slot normally names one note to sing. It may instead carry `pcs` — a
     set of notes any of which counts, which is what "sing any tone of this
     chord" needs. Then the note you are nearest to is the one being judged,
     and the one you lock is recorded, so the app can say afterwards which of
     the three you actually found. `used` holds tones already taken by an
     earlier slot, for sets that ask for a different one each time. */
  function slotPcs(s){ return !s ? [] : s.pcs ? s.pcs.map(p => p.pc) : [s.pc]; }
  function lockedPc(s){ return !s ? null : s.pcs ? (s.hit >= 0 && s.pcs[s.hit] ? s.pcs[s.hit].pc : null) : s.pc; }
  function nearest(m, s){
    if(!s) return null;
    if(!s.pcs) return {c:fold((m - s.pc) * 100), i:-1};
    let best = null;
    s.pcs.forEach((p, i) => {
      if(s.used && s.used.indexOf(p.pc) >= 0) return;
      const c = fold((m - p.pc) * 100);
      if(!best || Math.abs(c) < Math.abs(best.c)) best = {c, i};
    });
    return best;
  }
  const tol = () => TOL[(H && H.tol && H.tol()) || 'standard'] || 25;
  const cents = c => { const r = Math.round(c); return (r > 0 ? '+' : r < 0 ? '−' : '±') + Math.abs(r) + '¢'; };

  function readColors(){
    const cs = getComputedStyle(document.documentElement);
    const v = n => cs.getPropertyValue(n).trim();
    colors = {bg:v('--bg'), ok:v('--ok'), okw:v('--ok-wash'), near:v('--brass-soft'), far:v('--bad'), line:v('--line'),
              steel:v('--steel'), muted:v('--muted'), ink:v('--ink-2'), mono:v('--mono') || 'monospace'};
  }

  function init(hooks){
    H = hooks;
    el = document.getElementById(hooks.mount);
    readColors();
    try{ matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { readColors(); draw(); }); }catch(e){}
    new MutationObserver(() => { readColors(); draw(); })
      .observe(document.documentElement, {attributes:true, attributeFilter:['data-theme']});
  }

  /* A drone coming out of the speakers is heard by the microphone too. A
     voice is far louder than a drone set for practice, so lifting the floor
     separates them; headphones remove the question entirely. */
  function applyGate(){
    if(det) det.amplitudeThreshold = (cfg && cfg.gate) || 0.0025;
  }

  /* ---- open the panel on a set of notes to sing ---- */
  function open(c){
    cfg = c; setIx = c.set || 0; finished = false;
    applyGate();
    el.hidden = false;
    build();
    loadSet(setIx);
    if(!listening && !starting && !blockedMsg) start();
    paintMic();
  }
  function loadSet(i){
    setIx = i; finished = false;
    const s = cfg.sets[i];
    slots = s.targets.map(t => Object.assign({state:'wait', cents:null}, t));
    cur = 0; hold = 0; accum = []; helped = false; grace = null; sm = null; trace = [];
    $q('.sg-sub').textContent = s.sub || cfg.sub || '';
    el.querySelectorAll('.sg-set').forEach((b, k) => b.setAttribute('aria-pressed', String(k === i)));
    $q('.sg-done').hidden = true;
    focus();
    paintSlots(); draw();
  }
  function build(){
    const sets = cfg.sets.length > 1
      ? '<div class="sg-sets">' + cfg.sets.map((s, i) => '<button class="sg-set" data-k="' + i + '">' + s.name + '</button>').join('') + '</div>'
      : '';
    el.innerHTML =
      '<div class="sg-head"><div><span class="eyebrow">Sing it · any octave</span><strong>' + cfg.title + '</strong></div>' +
        '<button class="sg-x" data-a="close">Close ×</button></div>' +
      '<p class="sg-sub"></p>' + sets +
      '<div class="sg-slots"></div>' +
      '<div class="sg-live"><div class="sg-fig"><canvas aria-hidden="true"></canvas></div>' +
        '<div class="sg-read" aria-live="polite"><span class="sg-big">Mic off</span><span class="sg-c">—</span>' +
        '<span class="sg-deg" hidden></span><div class="sg-lvl"><i></i></div></div></div>' +
      '<p class="sg-done" hidden></p>' +
      '<div class="sg-block" hidden></div>' +
      '<div class="sg-acts">' +
        '<button class="solid" data-a="mic">' + MIC + '<span>Start singing</span></button>' +
        '<button class="ghost" data-a="hint">Play me this note</button>' +
        '<button class="ghost" data-a="skip">Skip</button>' +
        '<button class="ghost" data-a="redo">Start over</button>' +
      '</div>';
    el.querySelectorAll('[data-a]').forEach(b => b.addEventListener('click', () => act(b.dataset.a)));
    el.querySelectorAll('.sg-set').forEach(b => b.addEventListener('click', () => loadSet(+b.dataset.k)));
    if(ro) ro.disconnect();
    ro = new ResizeObserver(draw);
    ro.observe($q('.sg-fig'));
    if(blockedMsg) showBlocked(blockedMsg);
  }
  function act(a){
    if(a === 'close') close();
    else if(a === 'mic') listening ? stop() : start();
    else if(a === 'hint') hint();
    else if(a === 'skip') skip();
    else if(a === 'redo') loadSet(setIx);
  }
  function close(){
    stop();
    if(el){ el.hidden = true; el.innerHTML = ''; }
    cfg = null; slots = [];
    if(H.onFocus) H.onFocus(null);
    if(H.onClose) H.onClose();
  }

  /* ---- the microphone ---- */
  function policyBlocks(){
    const p = document.permissionsPolicy || document.featurePolicy;
    try{ return !!(p && p.allowsFeature && !p.allowsFeature('microphone')); }catch(e){ return false; }
  }
  function start(){
    if(listening || starting) return;
    const ctx = H.audio();
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || policyBlocks()){
      showBlocked(explain({name:'NotSupportedError'})); return;
    }
    starting = true; paintMic();
    /* asked for with nothing awaited first: Safari only counts the request
       as the user's own while the tap is still on the stack */
    navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false, noiseSuppression:false, autoGainControl:false}})
      .then(s => {
        stream = s;
        if(ctx.state === 'suspended') ctx.resume();
        source = ctx.createMediaStreamSource(s);
        analyser = ctx.createAnalyser(); analyser.fftSize = WIN; analyser.smoothingTimeConstant = 0;
        source.connect(analyser);
        frameBuf = new Float32Array(WIN);
        det = new PitchDetector(ctx.sampleRate); trk.reset();
        applyGate();
        listening = true; starting = false; blockedMsg = null;
        if(el && cfg) $q('.sg-block').hidden = true;
        lastFrame = performance.now(); lastSound = now();
        if(H.onListen) H.onListen(true);
        cancelAnimationFrame(raf); raf = requestAnimationFrame(frame);
        paintMic();
      })
      .catch(err => { starting = false; if(stream){ stream.getTracks().forEach(t => t.stop()); stream = null; } showBlocked(explain(err)); paintMic(); });
  }
  function stop(){
    cancelAnimationFrame(raf); raf = 0;
    if(stream){ stream.getTracks().forEach(t => t.stop()); stream = null; }
    try{ if(source) source.disconnect(); }catch(e){}
    source = null; analyser = null;
    const was = listening;
    listening = false; starting = false; reading = null; level = 0;
    if(was && H.onListen) H.onListen(false);
    if(el && cfg){ paintMic(); paintRead(); draw(); }
  }
  function explain(err){
    const n = (err && err.name) || '';
    const out = H.hosted && !location.href.startsWith(H.hosted)
      ? '<a href="' + H.hosted + '" target="_blank" rel="noopener">Open ' + H.name + ' to sing ↗</a>' : '';
    if(n === 'NotAllowedError' || n === 'PermissionDeniedError' || n === 'SecurityError' || n === 'NotSupportedError'){
      if(embedded) return '<strong>The microphone is blocked inside this viewer.</strong>' +
        'This page is running inside another page, and that page decides whether the microphone may be used — here it says no. ' +
        'Everything else works as normal. To sing, open the hosted version, where the choice is yours.' + (out ? '<br>' + out : '');
      if(n === 'NotSupportedError') return '<strong>No microphone here.</strong>A microphone needs a secure page (https).' + (out ? '<br>' + out : '');
      return '<strong>Microphone access was blocked.</strong>Your browser is holding the microphone back for this page. ' +
        'On iPhone: tap <b>aA</b> in the address bar → <b>Website Settings</b> → <b>Microphone</b> → <b>Allow</b>, then reload. ' +
        'In Chrome: tap the icon left of the address and allow the microphone.';
    }
    if(n === 'NotFoundError' || n === 'DevicesNotFoundError') return '<strong>No microphone found.</strong>This device is not offering an audio input.';
    if(n === 'NotReadableError' || n === 'TrackStartError') return '<strong>The microphone is busy.</strong>Another app or tab has it. Close that and try again.';
    return '<strong>Could not start listening.</strong>' + String((err && err.message) || err).replace(/[<>&]/g, '');
  }
  function showBlocked(html){
    blockedMsg = html;
    if(!el || !cfg) return;
    const b = $q('.sg-block'); b.innerHTML = html; b.hidden = false;
    paintMic(); paintRead();
  }

  /* ---- listening is paused while the app's own guitar is sounding, so the
     microphone never mistakes the speaker for the singer ---- */
  function muteFor(sec){ muteUntil = now() + sec; hold = 0; accum = []; sm = null; grace = null; }

  /* ---- one analysis per animation frame ---- */
  function frame(){
    if(!listening) return;
    raf = requestAnimationFrame(frame);
    const pnow = performance.now(), dt = Math.min(100, pnow - lastFrame);
    lastFrame = pnow;
    const t = now();
    analyser.getFloatTimeDomainData(frameBuf);
    if(t < muteUntil){
      trk.reset(); det.voiced = false; reading = null;
      hold = Math.max(0, hold - dt * 3);
      level *= 0.8;
      trace.push({t, c:null});
    } else {
      const est = det.estimate(frameBuf);
      const sc = Math.min(1, est.amplitude * 8);
      level = sc > level ? sc : level * 0.82 + sc * 0.18;
      if(est.amplitude >= det.amplitudeThreshold) lastSound = t;
      if(est.frequency === null){ if(++unvoiced >= 2){ grace = null; sm = null; } } else unvoiced = 0;
      const f = trk.process(est);
      const tg = slots[cur];
      /* the same note twice in a row: a breath or a consonant separates them,
         and a note simply held on counts as the repeat after a moment */
      if(grace !== null && tg && slotPcs(tg).indexOf(grace) >= 0 && pnow - graceAt > 900) grace = null;
      reading = null;
      if(f){
        const m = midiOf(f);
        if(grace !== null){
          const cg = fold((m - grace) * 100);
          if(Math.abs(cg) <= 80) reading = {m, c:cg, g:true, i:-1};
          else grace = null;
        }
        if(!reading){
          const nr = nearest(m, tg);
          reading = {m, c:nr ? nr.c : null, i:nr ? nr.i : -1};
        }
      }
      /* moving from one acceptable note to another restarts the smoothing,
         so a slide across the chord is not averaged into a phantom centre */
      if(reading && reading.i !== lastHitIx){ lastHitIx = reading.i; sm = null; }
      if(!reading || reading.g || reading.c === null) sm = null;
      else sm = sm === null ? reading.c : sm + (reading.c - sm) * Math.min(1, dt / 120);
      if(tg && !finished) advance(dt);
      trace.push({t, c:reading ? reading.c : null, g:!!(reading && reading.g)});
    }
    while(trace.length && trace[0].t < t - SPAN - 0.2) trace.shift();
    paintRead(); draw();
  }
  function advance(dt){
    if(sm !== null && Math.abs(sm) <= tol()){
      hold += dt; accum.push(sm); if(accum.length > 40) accum.shift();
    } else {
      hold = Math.max(0, hold - dt);
      if(hold === 0) accum = [];
    }
    const bar = el.querySelector('.sg-slot.cur i');
    if(bar) bar.style.width = Math.min(100, hold / lockMs() * 100) + '%';
    if(hold >= lockMs()) lock();
  }
  function lock(){
    const s = slots[cur];
    s.state = helped ? 'help' : 'ok';
    s.cents = accum.length ? accum.reduce((a, b) => a + b, 0) / accum.length : 0;
    s.hit = reading && reading.i != null ? reading.i : -1;
    next();
  }
  function skip(){
    if(finished || !slots[cur]) return;
    slots[cur].state = 'skip';
    next();
  }
  function next(){
    const prev = slots[cur];
    cur++; hold = 0; accum = []; helped = false; sm = null; lastHitIx = -2;
    grace = prev && prev.state !== 'skip' ? lockedPc(prev) : null; graceAt = performance.now();
    /* "a different one this time": tones already found are struck off the
       set the next slot will accept */
    const s = slots[cur];
    if(s && s.pcs && cfg.distinct)
      s.used = slots.slice(0, cur).map(lockedPc).filter(p => p !== null);
    if(cur >= slots.length) finish();
    focus(); paintSlots();
  }
  function focus(){ if(H.onFocus) H.onFocus(finished ? null : slots[cur] || null); }
  function hint(){
    const s = slots[cur];
    if(!s || finished) return;
    helped = true;
    /* a set of acceptable notes is demonstrated as all of them, in order */
    const sec = H.playNote(s.hintMidis || s.midi);
    muteFor((sec || 1.4) + 0.25);
  }
  function finish(){
    finished = true;
    const n = slots.length;
    const ok = slots.filter(s => s.state === 'ok').length;
    const help = slots.filter(s => s.state === 'help').length;
    const skipped = slots.filter(s => s.state === 'skip').length;
    const sung = slots.filter(s => s.cents !== null);
    const avg = sung.length ? Math.round(sung.reduce((a, s) => a + Math.abs(s.cents), 0) / sung.length) : null;
    const d = $q('.sg-done');
    let txt = ok === n ? '<b>Sung clean.</b> ' : '';
    txt += ok + ' of ' + n + ' in tune on your own';
    if(help) txt += ', ' + help + ' with the note played for you';
    if(skipped) txt += ', ' + skipped + ' skipped';
    txt += '.';
    if(avg !== null) txt += ' Average ' + avg + '¢ from dead centre.';
    const extra = cfg.sets[setIx].done || cfg.done;
    if(extra) txt += ' ' + extra;
    d.innerHTML = txt; d.hidden = false;
    if(H.onResult) H.onResult({n, ok, help, skipped, avg, kind:cfg.kind,
      hits:slots.map(s => s.pcs && s.hit >= 0 ? s.pcs[s.hit].label : null)});
  }

  /* ---- painting ---- */
  function paintMic(){
    if(!el || !cfg) return;
    const b = $q('[data-a="mic"] span');
    if(b) b.textContent = starting ? 'Starting…' : listening ? 'Stop listening' : 'Start singing';
    const hb = $q('[data-a="hint"]'), sb = $q('[data-a="skip"]');
    if(hb){
      hb.disabled = finished || !slots[cur];
      const s = slots[cur];
      hb.textContent = s && s.hintLabel ? s.hintLabel : 'Play me this note';
    }
    if(sb) sb.disabled = finished || !slots[cur];
    if(H.onMic) H.onMic(listening);
  }
  function paintSlots(){
    const box = $q('.sg-slots');
    box.innerHTML = slots.map((s, i) => {
      const st = i === cur && !finished ? 'cur' : s.state;
      const got = s.state === 'ok' || s.state === 'help';
      const found = got && s.pcs && s.hit >= 0 ? s.pcs[s.hit] : null;
      /* Blind: a found note shows a tick, never its name. Revealed: it shows
         which of the set you actually landed on. */
      const shown = got
        ? (found ? (cfg.reveal ? found.label : '✓') : (s.label === '?' ? '✓' : s.label))
        : s.label;
      const cap = got
        ? (found && cfg.reveal ? found.name + ' · ' : '') + cents(s.cents) + (s.state === 'help' ? ' · helped' : '')
        : s.state === 'skip' ? 'skipped' : (s.cap || '');
      return '<div class="sg-slot ' + st + '"><b>' + shown + '</b><span>' + cap + '</span><i></i></div>';
    }).join('');
    paintMic();
  }
  function setRead(big, cls, small, deg){
    const key = big + '|' + cls + '|' + small + '|' + deg;
    if(key === lastRead) return;
    lastRead = key;
    const b = $q('.sg-big'); b.textContent = big; b.className = 'sg-big' + (cls ? ' ' + cls : '');
    $q('.sg-c').textContent = small;
    const d = $q('.sg-deg');
    if(deg){ d.hidden = false; d.innerHTML = 'singing <b>' + deg + '</b>'; } else d.hidden = true;
  }
  function paintRead(){
    if(!el || !cfg) return;
    const lv = $q('.sg-lvl i'); if(lv) lv.style.width = Math.round(level * 100) + '%';
    if(blockedMsg && !listening) return setRead('Mic unavailable', '', 'see below', '');
    if(starting) return setRead('Starting…', '', 'allow the microphone', '');
    if(!listening) return setRead('Mic off', '', finished ? 'all done' : 'tap Start singing', '');
    const t = now();
    if(t < muteUntil) return setRead('Listening paused', '', 'while the guitar plays', '');
    if(finished) return setRead('Done', 'ok', 'Start over to sing it again', '');
    if(!reading || reading.c === null){
      const quiet = t - lastSound > 2;
      return setRead(quiet ? 'Sing' : 'Listening…', '', quiet ? 'nothing heard — check the mic' : 'hold the note steady', '');
    }
    const deg = cfg.reveal ? DEGS[((Math.round(reading.m) - cfg.tonicPc) % 12 + 12) % 12] : '';
    if(reading.g) return setRead('Locked ✓', 'ok', slots[cur] && slots[cur].pc === grace ? 'breathe, then sing it again' : 'on to the next note', deg);
    const c = sm !== null ? sm : reading.c, a = Math.abs(c), T = tol();
    if(a <= T) return setRead(cfg.onWord || 'On it', 'ok', cents(c), deg);
    if(a <= 100) return setRead(c < 0 ? 'A touch flat ↑' : 'A touch sharp ↓', 'near', cents(c), deg);
    return setRead(c < 0 ? 'Higher ↑' : 'Lower ↓', 'far', cents(c), deg);
  }
  function draw(){
    if(!el || !cfg || !colors) return;
    const cv = $q('canvas');
    if(!cv) return;
    const W = cv.clientWidth, Hh = cv.clientHeight, dpr = window.devicePixelRatio || 1;
    if(!W || !Hh) return;
    if(cv.width !== Math.round(W * dpr) || cv.height !== Math.round(Hh * dpr)){ cv.width = Math.round(W * dpr); cv.height = Math.round(Hh * dpr); }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, Hh);
    const mid = Hh / 2, sc = (mid - 10) / RANGE;
    const y = c => mid - Math.max(-RANGE, Math.min(RANGE, c)) * sc;
    const T = tol();
    /* the target band, and a line every semitone */
    g.fillStyle = colors.okw; g.fillRect(0, y(T), W, y(-T) - y(T));
    g.strokeStyle = colors.line; g.lineWidth = 1;
    [-200, -100, 100, 200].forEach(c => { g.setLineDash([3, 4]); g.beginPath(); g.moveTo(0, y(c) + .5); g.lineTo(W, y(c) + .5); g.stroke(); });
    g.setLineDash([]);
    g.strokeStyle = colors.ok; g.globalAlpha = .7; g.beginPath(); g.moveTo(0, mid + .5); g.lineTo(W, mid + .5); g.stroke(); g.globalAlpha = 1;
    /* the voice */
    const t = now();
    g.lineWidth = 2.6; g.lineCap = 'round';
    for(let i = 1; i < trace.length; i++){
      const a = trace[i - 1], b = trace[i];
      if(a.c === null || b.c === null || b.t - a.t > 0.12) continue;
      const m = Math.abs(b.c);
      g.strokeStyle = b.g ? colors.ok : m <= T ? colors.ok : m <= 100 ? colors.near : colors.far;
      g.globalAlpha = b.g ? .35 : Math.abs(b.c) > RANGE ? .45 : 1;
      g.beginPath();
      g.moveTo(W - (t - a.t) / SPAN * W, y(a.c));
      g.lineTo(W - (t - b.t) / SPAN * W, y(b.c));
      g.stroke();
    }
    g.globalAlpha = 1;
    /* labels last, each on a backing of the ground, so the trace never covers them */
    const tag = (txt, x, yy, col, align) => {
      g.textAlign = align; g.textBaseline = 'middle';
      const w = g.measureText(txt).width, x0 = align === 'right' ? x - w : x;
      g.fillStyle = colors.bg; g.globalAlpha = .85; g.fillRect(x0 - 3, yy - 7, w + 6, 14); g.globalAlpha = 1;
      g.fillStyle = col; g.fillText(txt, x, yy); g.textAlign = 'left';
    };
    g.font = '10px ' + colors.mono;
    if(W > 260){ tag('+1 semitone', 6, y(100), colors.muted, 'left'); tag('−1 semitone', 6, y(-100), colors.muted, 'left'); }
    const tg = slots[cur];
    if(tg && !finished){ g.font = '600 11px ' + colors.mono; tag('target ' + tg.label, W - 14, mid - 11, colors.ok, 'right'); }
    if(listening && reading && reading.c !== null && !reading.g){
      const m = Math.abs(reading.c);
      g.fillStyle = m <= T ? colors.ok : m <= 100 ? colors.near : colors.far;
      g.beginPath(); g.arc(W - 4, y(reading.c), 4.5, 0, Math.PI * 2); g.fill();
    }
    const msg = !listening ? (blockedMsg ? 'microphone unavailable here' : 'mic off') : t < muteUntil ? 'paused while the guitar plays' : '';
    if(msg){
      g.fillStyle = colors.muted; g.font = '11px ' + colors.mono; g.textAlign = 'center';
      g.fillText(msg, W / 2, mid + 26); g.textAlign = 'left';
    }
  }

  return {
    init, open, close, start, stop, muteFor,
    isOpen: () => !!cfg,
    kind: () => cfg && cfg.kind,
    /* the open mode asks for the tonic drone to keep sounding while you sing */
    wantsDrone: () => !!(cfg && cfg.drone),
    listening: () => listening,
    MIC
  };
})();