// Gate scanner. Reads QR codes with the phone's camera and checks them with the website.
// Without internet it checks against the guest list saved on this phone, and sends the scans when the connection is back.
(() => {
  const root = document.querySelector('[data-gate]');
  if (!root) return;
  const event = +root.dataset.event, KEY = `cats-gate-${event}-`, $ = (s) => root.querySelector(s);
  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter((k) => k !== null && k !== undefined)); return n; };
  const ICON = { ok: 'M5 12.5l4.5 4.5L19 7.5', bad: 'M6 6l12 12M18 6 6 18' };
  const svg = (d) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'i'); s.setAttribute('aria-hidden', 'true'); p.setAttribute('d', d); s.append(p); return s; };
  const time = (iso) => new Date(iso).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' });
  const newId = () => crypto.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2);

  // ---------- what this phone remembers ----------
  const load = (k, d) => { try { return JSON.parse(localStorage.getItem(KEY + k)) ?? d; } catch { return d; } };
  const keep = (k, v) => { try { localStorage.setItem(KEY + k, JSON.stringify(v)); } catch { /* full or blocked: scanning still works online */ } };
  let saved = load('list', null), queue = load('queue', []), guests = new Map();
  const [VALID, USED, GONE] = [0, 1, 2];
  function index() { guests = new Map((saved?.tickets || []).map((t) => [t[0], { type: t[1], name: t[2], ref: t[3], status: t[4], at: t[5] }])); for (const s of queue) { const g = guests.get(s.hash); if (g && g.status === VALID) Object.assign(g, { status: USED, at: s.at }); } }
  index();
  async function hash(code) {
    const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('cats:' + code));
    return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 20);
  }

  // ---------- talking to the website ----------
  let online = navigator.onLine;
  function setOnline(v) {
    online = v;
    $('[data-offline]').hidden = v && !queue.length;
    $('[data-queue]').textContent = queue.length ? `${queue.length} ${queue.length === 1 ? 'scan' : 'scans'} waiting to be sent.` : '';
  }
  async function call(url, body, ms = 4000) {
    let res;
    try { res = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { 'X-Requested-With': 'fetch', ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { method: 'POST', body: JSON.stringify({ event, ...body }) } : {}) }); }
    catch { setOnline(false); throw new Error('offline'); }
    const data = await res.json().catch(() => null);
    if (res.status === 401) { location.assign('/admin/login?next=/admin/checkin'); throw new Error('logged out'); }
    if (res.status >= 500 || !data) { setOnline(false); throw new Error('offline'); }
    setOnline(true);
    if (!res.ok) throw Object.assign(new Error(data.error), { shown: true });
    if (data.issued !== undefined) { $('[data-used]').textContent = data.used + queue.length; $('[data-issued]').textContent = data.issued; }
    return data;
  }
  async function refresh() {
    try { saved = await call(`/admin/gate/data?event=${event}`, null, 15000); keep('list', saved); index(); } catch { /* keep the last list */ }
  }
  let syncing = false;
  async function sync() {
    if (syncing || !queue.length) return;
    syncing = true;
    try {
      const batch = queue.slice(0, 200), r = await call('/admin/gate/sync', { scans: batch.map(({ code, scan, at }) => ({ code, scan, at })) }, 20000);
      const sent = new Set(batch.map((s) => s.scan)), wrong = r.done.filter((d) => !d.ok);
      queue = queue.filter((s) => !sent.has(s.scan)); keep('queue', queue); setOnline(true);
      if (wrong.length) show({ ok: false, title: `${wrong.length} offline ${wrong.length === 1 ? 'scan' : 'scans'} had a problem`, text: wrong.slice(0, 3).map((w) => `${w.name || 'Unknown ticket'}: ${w.title.toLowerCase()}`).join('. ') + '. This is in the activity log.' });
      refresh();
    } catch { /* still offline */ } finally { syncing = false; }
  }

  // ---------- one guest ----------
  const codeFrom = (s) => { const m = /(?:\/t\/|[?&]code=)([A-Za-z0-9]{10})/.exec(s); return (m ? m[1] : s.replace(/[\s-]/g, '')).toUpperCase(); };
  async function check(text) {
    const code = codeFrom(text), scan = newId(), at = new Date().toISOString();
    if (online) {
      try { const r = await call('/admin/gate/admit', { code, scan, at }); return show(r, r.ticket); }
      catch (e) { if (e.shown) return show({ ok: false, title: 'Try again', text: e.message }); if (e.message !== 'offline') return; }
    }
    // No connection: use the list saved on this phone.
    const h = await hash(code), g = guests.get(h);
    if (!g) return show({ ok: false, title: 'Not on this phone’s list', text: saved ? `It may have been sold after ${time(saved.at)}, when this phone last updated. Ask the ticket booth.` : 'This phone has no guest list yet. It needs internet once before it can work offline.' });
    if (g.status === GONE) return show({ ok: false, title: 'Ticket was cancelled', text: 'Send the guest to the ticket booth.' }, g);
    if (g.status === USED) return show({ ok: false, why: 'used', title: 'Already used', text: g.at ? `Came in at ${time(g.at)}.` : 'Someone already came in with this ticket.' }, g);
    Object.assign(g, { status: USED, at });
    queue.push({ code, scan, at, hash: h }); keep('queue', queue); setOnline(false);
    $('[data-used]').textContent = +$('[data-used]').textContent + 1;
    show({ ok: true, title: 'Let them in', offline: scan }, g);
  }

  // ---------- result: impossible to miss, even in a noisy dark entrance ----------
  let sound, hold = false, last = '', lastAt = 0;
  function beep(ok) {
    try {
      const t = sound.currentTime;
      for (const [f, a, b] of ok ? [[880, 0, 0.09], [1320, 0.1, 0.22]] : [[220, 0, 0.35]]) {
        const o = sound.createOscillator(), g = sound.createGain();
        o.type = ok ? 'sine' : 'square'; o.frequency.value = f; g.gain.value = ok ? 0.25 : 0.12; o.connect(g).connect(sound.destination); o.start(t + a); o.stop(t + b);
      }
    } catch { /* no sound */ }
    navigator.vibrate?.(ok ? 60 : [120, 60, 120]);
  }
  const box = $('[data-result]');
  function show(r, t) {
    beep(r.ok);
    hold = !r.ok;                                                    // a red result waits for a tap, a green one doesn't slow the line
    const next = el('button', { type: 'button', className: 'btn block next', textContent: 'Next guest', onclick: () => { hold = false; lastAt = Date.now(); box.replaceChildren(); } });
    box.replaceChildren(el('div', { className: `result ${r.ok ? 'ok' : 'bad'}` }, el('span', { className: 'big' }, svg(ICON[r.ok ? 'ok' : 'bad'])), el('b', { textContent: r.title }),
      t ? el('p', {}, t.type, el('br'), t.name) : null, r.text ? el('p', { textContent: r.text }) : null, r.ok ? null : next));
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    if (r.ok && t) remember(t, r);
  }
  function remember(t, r) {
    const list = $('[data-recent] ul'), undo = el('button', { type: 'button', className: 'btn small ghost', textContent: 'Undo' });
    const row = el('li', {}, el('span', {}, el('b', { textContent: t.name }), el('small', { textContent: `${t.type}, ${time(new Date())}` })), el('span', { className: 'end' }, undo));
    undo.onclick = async () => {
      undo.disabled = true;
      if (r.offline && queue.some((s) => s.scan === r.offline)) { queue = queue.filter((s) => s.scan !== r.offline); keep('queue', queue); t.status = VALID; setOnline(online); $('[data-used]').textContent = +$('[data-used]').textContent - 1; undo.replaceWith('Undone'); return; }
      try { await call('/admin/gate/undo', { ticket: t.id }); undo.replaceWith('Undone'); box.replaceChildren(); } catch (e) { undo.disabled = false; undo.textContent = e.shown ? e.message : 'No connection'; }
    };
    if (!t.id && !r.offline) undo.remove();
    list.prepend(row); while (list.children.length > 5) list.lastChild.remove();
    $('[data-recent]').hidden = false;
  }

  // ---------- camera ----------
  const video = $('video'), finder = $('[data-finder]'), note = $('[data-camera-note]'), torch = $('[data-torch]');
  let reader;
  const canvas = document.createElement('canvas'), pen = canvas.getContext('2d', { willReadFrequently: true });
  async function read() {
    if (reader) { const f = await reader.detect(video); return f[0]?.rawValue; }
    const side = Math.min(video.videoWidth, video.videoHeight), size = Math.min(520, side);       // the middle square is where the code is
    if (!size) return null;
    canvas.width = canvas.height = size;
    pen.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, size, size);
    return window.jsQR?.(pen.getImageData(0, 0, size, size).data, size, size, { inversionAttempts: 'dontInvert' })?.data;
  }
  async function loop() {
    try {
      if (!hold && video.readyState >= 2 && !document.hidden) {
        const text = await read();
        // Guests often keep their phone up after the green screen. The same code counts again only after it was out of view for 4 seconds.
        if (text && text === last && Date.now() - lastAt < 4000) lastAt = Date.now();
        else if (text) { last = text; await check(text); lastAt = Date.now(); }
      }
    } catch { /* a bad frame: try the next one */ }
    setTimeout(loop, 110);
  }
  const awake = () => { if (!document.hidden && video.srcObject) navigator.wakeLock?.request('screen').catch(() => {}); };
  $('[data-start]').onclick = async () => {
    note.hidden = true;
    try { sound ||= new (window.AudioContext || window.webkitAudioContext)(); sound.resume?.(); } catch { /* no sound */ }
    if (!navigator.mediaDevices?.getUserMedia) { note.textContent = 'This browser can’t use the camera here. Open the site’s https address, or type the codes below.'; note.hidden = false; return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
      video.srcObject = stream; await video.play(); finder.classList.add('on');
      const track = stream.getVideoTracks()[0];
      if (track.getCapabilities?.().torch) { torch.hidden = false; let lit = false; torch.onclick = () => { lit = !lit; track.applyConstraints({ advanced: [{ torch: lit }] }).catch(() => {}); torch.classList.toggle('on', lit); }; }
      if ('BarcodeDetector' in window) try { if ((await BarcodeDetector.getSupportedFormats()).includes('qr_code')) reader = new BarcodeDetector({ formats: ['qr_code'] }); } catch { /* use jsQR */ }
      awake(); loop();
    } catch (e) {
      note.textContent = e.name === 'NotAllowedError' ? 'The camera is blocked. Allow it in your browser’s settings for this site, or type the codes below.' : 'The camera could not start. Close other apps that use it, or type the codes below.';
      note.hidden = false;
    }
  };
  document.addEventListener('visibilitychange', () => { awake(); if (!document.hidden) { sync(); refresh(); } });

  // ---------- typing a code, looking up a guest ----------
  $('[data-code-form]').addEventListener('submit', (e) => { e.preventDefault(); const i = $('#c'); if (i.value.trim()) check(i.value); i.value = ''; i.blur(); });
  $('[data-search]').addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = $('[data-found]');
    try {
      const { tickets } = await call(`/admin/gate/search?event=${event}&q=${encodeURIComponent($('#gs').value)}`);
      if (!tickets.length) return out.replaceChildren(el('p', { className: 'sub', textContent: 'No guest found.' }));
      out.replaceChildren(el('p', { className: 'sub', textContent: 'Check an ID before letting them in.' }), el('ul', { className: 'rows' }, ...tickets.map((t) => el('li', {}, el('span', {}, el('b', { textContent: t.name }), el('small', { textContent: `${t.type}, ${t.ref}` })),
        el('span', { className: 'end' }, t.status === 'used' ? `Came in ${t.at}` : el('button', { type: 'button', className: 'btn small', textContent: 'Let in', onclick: async (ev) => { ev.target.disabled = true; try { const r = await call('/admin/gate/admit', { ticket: t.id, scan: newId() }); ev.target.replaceWith(r.ok ? 'Let in' : r.title); show(r, r.ticket); } catch (x) { ev.target.disabled = false; show({ ok: false, title: 'Try again', text: x.shown ? x.message : 'No connection.' }); } } }))))));
    } catch (x) { out.replaceChildren(el('p', { className: 'sub', textContent: x.shown ? x.message : 'Looking up guests needs internet.' })); }
  });

  // ---------- start ----------
  window.addEventListener('online', () => { setOnline(true); sync(); refresh(); });
  window.addEventListener('offline', () => setOnline(false));
  setOnline(online); sync(); refresh();
  setInterval(() => { if (queue.length || !online) { if (navigator.onLine) (queue.length ? sync() : refresh()); } }, 10000);
  setInterval(() => { if (online && !document.hidden) refresh(); }, 45000);
  // Lets this page open again without internet.
  navigator.serviceWorker?.register('/gate-sw.js', { scope: '/admin/checkin' }).catch(() => {});
})();
