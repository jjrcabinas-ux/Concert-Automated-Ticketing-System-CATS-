// Small behaviours shared by every page. Forms still work without this file, just less smoothly.
(() => {
  const all = (s, r = document) => [...r.querySelectorAll(s)];
  // Opens the next page. Going to the page we are already on has to reload it, or the change would not show.
  const go = (url) => {
    const u = new URL(url, location.href);
    if (u.pathname + u.search !== location.pathname + location.search) return location.assign(u.href);
    if (u.hash) history.replaceState(null, '', u.hash);
    location.reload();
  };

  // ---------- + and - buttons ----------
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-step]');
    if (!b) return;
    const input = b.parentElement.querySelector('input');
    const v = Math.min(+input.max, Math.max(+input.min, (parseInt(input.value, 10) || 0) + +b.dataset.step));
    if (v !== +input.value) { input.value = v; input.dispatchEvent(new Event('input', { bubbles: true })); }
  });
  document.addEventListener('focusin', (e) => { if (e.target.matches('.stepper input, .pieces input')) e.target.select(); });
  document.addEventListener('focusout', (e) => {
    const i = e.target;
    if (!i.matches('.stepper input')) return;
    const v = Math.min(+i.max, Math.max(0, parseInt(i.value, 10) || 0));
    if (String(v) !== i.value) { i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); }
  });

  // ---------- forms: ask first, send once, show problems next to the button ----------
  // The key stays the same until something in the form changes, so pressing the button again after a lost connection is safe.
  window.onceKey = (form) => (form.dataset.once ||= window.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`);
  for (const type of ['input', 'change']) document.addEventListener(type, (e) => { const f = e.target.form; if (f) delete f.dataset.once; });
  document.addEventListener('submit', async (e) => {
    const form = e.target, btn = e.submitter, ask = btn?.dataset.confirm || form.dataset.confirm;
    if (e.defaultPrevented) return;
    if (ask && !window.confirm(ask)) return e.preventDefault();
    if (!form.matches('[data-ajax]') || btn?.hasAttribute('data-plain')) return;
    e.preventDefault();
    if (form.dataset.busy) return;
    const err = form.querySelector('.err'), say = (t) => { if (err) { err.textContent = t; if (t) err.scrollIntoView({ block: 'nearest' }); } else if (t) window.alert(t); };
    form.dataset.busy = '1'; btn?.setAttribute('aria-busy', 'true'); say('');
    let leaving = false;
    try {
      await form.uploading;
      const fields = new URLSearchParams(new FormData(form));
      fields.set('once', window.onceKey(form));
      const res = await fetch(btn?.hasAttribute('formaction') ? btn.formAction : form.action, { method: 'POST', body: fields, headers: { 'X-Requested-With': 'fetch', Accept: 'application/json' } });
      const data = await res.json().catch(() => ({}));
      if (data.redirect && (res.ok || res.status === 401)) { leaving = true; return go(data.redirect); }
      delete form.dataset.once;
      say(data.error || 'Something went wrong. Please try again.');
      form.dispatchEvent(new CustomEvent('problem', { detail: data.error }));
    } catch { say('No connection. Check your internet and try again.'); }
    finally { if (!leaving) { delete form.dataset.busy; btn?.removeAttribute('aria-busy'); } }
  });
  // Coming back to a page with the Back button starts afresh, so an identical second sale is a new sale.
  window.addEventListener('pageshow', () => all('form').forEach((f) => { delete f.dataset.busy; delete f.dataset.once; all('[aria-busy]', f).forEach((b) => b.removeAttribute('aria-busy')); }));

  document.addEventListener('change', (e) => {
    if (e.target.matches('[data-autosubmit]')) e.target.form.requestSubmit();
    if (e.target.matches('[data-tick-all]')) [...e.target.form.elements].forEach((c) => { if (c.type === 'checkbox') c.checked = e.target.checked; });
  });

  // ---------- pictures: made smaller on the phone before sending, to save data ----------
  async function shrink(file, max = 1600) {
    let img;
    try { img = await createImageBitmap(file); } catch { throw new Error('This picture can’t be read. Try a screenshot of it instead.'); }
    const scale = Math.min(1, max / Math.max(img.width, img.height));
    if (scale === 1 && file.size < 700e3 && /^image\/(jpeg|png|webp)$/.test(file.type)) return file;
    const c = document.createElement('canvas'), x = c.getContext('2d');
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    const blob = (type) => new Promise((r) => { if (type === 'image/jpeg') { x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); } x.drawImage(img, 0, 0, c.width, c.height); c.toBlob(r, type, 0.86); });
    if (file.type === 'image/png') { const b = await blob('image/png'); if (b && b.size < 1.5e6) return b; }
    return blob('image/jpeg');
  }
  document.addEventListener('change', (e) => {
    const box = e.target.closest?.('[data-upload]'), file = e.target.files?.[0];
    if (!box || !file) return;
    const state = box.querySelector('.state'), hidden = box.querySelector('input[type=hidden]'), form = box.closest('form');
    state.textContent = 'Adding…';
    const work = (async () => {
      try {
        const img = await shrink(file), res = await fetch(box.dataset.upload, { method: 'POST', body: img, headers: { 'Content-Type': img.type, 'X-Requested-With': 'fetch' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'The picture could not be added. Please try again.');
        hidden.value = data.id;
        const view = box.querySelector('img.now') || box.insertBefore(document.createElement('img'), box.querySelector('label'));
        view.className = 'now'; view.alt = 'The picture you added'; view.src = URL.createObjectURL(img);
        state.textContent = 'Added';
      } catch (ex) { state.textContent = ex.message === 'Failed to fetch' ? 'No connection. Try again.' : ex.message; }
    })();
    if (form) form.uploading = work;
    e.target.value = '';
  });

  // ---------- print, share ----------
  document.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-print], [data-share]');
    if (!t) return;
    if (t.hasAttribute('data-print')) return window.print();
    const link = t.dataset.share, label = t.innerHTML;
    try {
      if (navigator.share) return await navigator.share({ title: t.dataset.shareTitle, text: t.dataset.shareTitle, url: link });
      await navigator.clipboard.writeText(link);
      t.textContent = 'Link copied'; setTimeout(() => { t.innerHTML = label; }, 2000);
    } catch (ex) { if (ex.name !== 'AbortError') window.prompt('Copy this link:', link); }
  });
  window.addEventListener('beforeprint', () => all('details[data-print-open]').forEach((d) => { d.open = true; }));

  // ---------- menus close when you tap elsewhere ----------
  const menus = () => all('details.me[open], details.more[open]');
  document.addEventListener('click', (e) => menus().forEach((d) => { if (!d.contains(e.target)) d.open = false; }));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') menus().forEach((d) => { d.open = false; d.querySelector('summary').focus(); }); });

  // ---------- exact figures on charts ----------
  const tip = document.createElement('div');
  tip.className = 'tip'; tip.hidden = true;
  const showTip = (el) => {
    tip.replaceChildren(Object.assign(document.createElement('b'), { textContent: el.dataset.tip }), Object.assign(document.createElement('span'), { textContent: el.dataset.tip2 || '' }));
    if (!tip.isConnected) document.body.append(tip);
    tip.hidden = false;
    const r = el.getBoundingClientRect(), w = tip.offsetWidth;
    tip.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px';
    tip.style.top = Math.max(8, r.top - tip.offsetHeight - 6) + 'px';
  };
  for (const [on, off] of [['pointerover', 'pointerout'], ['focusin', 'focusout']]) {
    document.addEventListener(on, (e) => { const el = e.target.closest?.('[data-tip]'); if (el) showTip(el); });
    document.addEventListener(off, (e) => { if (e.target.closest?.('[data-tip]')) tip.hidden = true; });
  }

  // ---------- a waiting order refreshes by itself when it changes ----------
  const { watch, state } = document.body.dataset;
  if (watch) setInterval(async () => {
    if (document.hidden || document.activeElement?.matches('input, textarea')) return;
    try { const d = await (await fetch(watch)).json(); if (d.state && d.state.trim() !== state.trim()) location.reload(); } catch { /* try again next time */ }
  }, 12000);

  // ---------- logged out: forget the guest list this phone kept for scanning (unsent scans stay until someone logs in) ----------
  if (location.pathname === '/admin/login') try {
    Object.keys(localStorage).filter((k) => /^cats-gate-\d+-list$/.test(k)).forEach((k) => localStorage.removeItem(k));
    window.caches?.delete('cats-gate');
  } catch { /* storage is blocked: nothing was kept */ }
})();
