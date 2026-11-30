/* Element-level review harness for the prototype pages.
 *
 * Load with one line before </body>:
 *   <script src="/review/harness.js"></script>
 *
 * "Оценивать" (or the e key) turns on review mode. A click opens a small dialog
 * exactly at the click point: like, dislike and a comment. Nothing on the page
 * is highlighted, outlined or badged — the dialog is the only UI the harness
 * adds on top of the page, apart from the bottom bar.
 *
 * "Отправить фидбек" POSTs every rating of this origin to
 * prototypes/review/server.py, which appends a JSON line to feedback.jsonl;
 * when the server is down the same payload goes to the clipboard instead.
 * Ratings persist in localStorage; element identity prefers data-el (stable
 * across rewrites), falling back to a CSS path plus a text snapshot.
 */
(() => {
  'use strict';
  const script = document.currentScript;
  if (!script || !script.src) return;
  const SCRIPT_URL = new URL(script.src).href;
  const CSS_URL = new URL('harness.css', script.src).href;
  const STORE_KEY = 'code-graph-review-v1';
  const PAGE = location.pathname || '/';

  const state = load();
  const drafts = new Map();
  let mode = state.mode === true;
  let dialogTarget = null;
  let dialogPoint = { x: 0, y: 0 };
  let dialog = null;
  let bar = null;
  let countNode = null;
  let statusNode = null;
  let modeBtn = null;

  /* ---------- storage ---------- */

  function load() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
      return {
        mode: raw.mode === true,
        pages: raw.pages && typeof raw.pages === 'object' ? raw.pages : {},
        meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : {},
      };
    } catch {
      return { mode: false, pages: {}, meta: {} };
    }
  }

  function persist() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(state));
    } catch {
      /* private mode or quota: keep the session working, only persistence is lost */
    }
  }

  function entriesOf(path) {
    return state.pages[path] || (state.pages[path] = {});
  }

  /* ---------- element identity ---------- */

  function cssPath(el) {
    const parts = [];
    let node = el;
    let guard = 0;
    while (node && node.nodeType === 1 && node !== document.documentElement && guard++ < 40) {
      let part = node.tagName.toLowerCase();
      if (node.id) {
        parts.unshift('#' + (window.CSS && CSS.escape ? CSS.escape(node.id) : node.id));
        break;
      }
      const parent = node.parentElement;
      if (parent) {
        const sameTag = [...parent.children].filter((child) => child.tagName === node.tagName);
        if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ') || 'html';
  }

  function describe(el) {
    const attr = el.getAttribute('data-el') || '';
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    return { el: attr, selector: cssPath(el), tag: el.tagName.toLowerCase(), text };
  }

  function keyOf(desc) {
    return desc.el ? 'el:' + desc.el : 'sel:' + desc.selector;
  }

  /* ---------- targeting ---------- */

  function blockOf(target) {
    let el = target instanceof Element ? target : null;
    let guard = 0;
    while (el && guard++ < 8) {
      if (el === document.body || el === document.documentElement) return null;
      const display = getComputedStyle(el).display;
      if (display !== 'inline') return el;
      el = el.parentElement;
    }
    return null;
  }

  // Prefer the nearest ancestor that carries data-el: those ids survive rewrites,
  // while a CSS path breaks as soon as the markup moves.
  function pick(target) {
    const el = blockOf(target);
    if (!el) return null;
    if (el.hasAttribute('data-el')) return el;
    let node = el.parentElement;
    let hops = 0;
    while (node && node !== document.body && hops++ < 3) {
      if (node.hasAttribute('data-el')) return node;
      node = node.parentElement;
    }
    return el;
  }

  /* ---------- versions ---------- */

  function pageVersion() {
    const clone = document.body.cloneNode(true);
    for (const node of clone.querySelectorAll('.rev-bar, .rev-toast, .rev-pop')) node.remove();
    return clone.childElementCount + ':' + clone.innerHTML.length;
  }

  // A regenerated page is a new round: ratings belong to the build they were
  // given on, so a different build starts clean. Plain reloads keep them.
  function currentBuild() {
    const meta = document.querySelector('meta[name="review-build"]');
    return meta && meta.content ? meta.content : pageVersion();
  }

  function syncVersion() {
    const version = currentBuild();
    const stored = state.meta[PAGE]?.version;
    if (stored && stored !== version) {
      delete state.pages[PAGE];
      toast('страница пересобрана — оценки сброшены');
    }
    state.meta[PAGE] = { title: document.title, version };
    persist();
  }

  // Drop ratings whose data-el no longer exists on the page: they came from an
  // older version of the page and would otherwise be re-sent on every submit.
  function pruneStale() {
    const page = state.pages[PAGE];
    if (!page) return;
    let dropped = 0;
    for (const [key, entry] of Object.entries(page)) {
      const id = entry.desc?.el;
      if (!id) continue;
      const found = [...document.querySelectorAll('[data-el]')].some((node) => node.getAttribute('data-el') === id);
      if (!found) {
        delete page[key];
        dropped += 1;
      }
    }
    if (dropped) persist();
  }

  /* ---------- ratings ---------- */

  function entryFor(desc) {
    return entriesOf(PAGE)[keyOf(desc)] || null;
  }

  function applyRating(desc, rating) {
    const page = entriesOf(PAGE);
    const key = keyOf(desc);
    const current = page[key];
    if (rating && current && current.rating === rating) rating = null; // second click clears
    if (!rating) {
      delete page[key];
    } else {
      page[key] = { rating, note: drafts.has(key) ? drafts.get(key) : current?.note || '', desc, at: new Date().toISOString() };
    }
    state.meta[PAGE] = { title: document.title, version: currentBuild() };
    persist();
    refreshDialog();
    updateCount();
    toast(rating ? (rating === 'like' ? 'нравится' : 'не нравится') : 'оценка снята');
  }

  function saveNote() {
    if (!dialog || !dialogTarget || !dialogTarget.isConnected) return;
    const desc = describe(dialogTarget);
    const key = keyOf(desc);
    const value = dialog.querySelector('[data-note]').value;
    drafts.set(key, value);
    const entry = entriesOf(PAGE)[key];
    if (entry) {
      entry.note = value;
      persist();
    }
  }

  function totalRated() {
    let total = 0;
    for (const entries of Object.values(state.pages)) total += Object.keys(entries).length;
    return total;
  }

  function updateCount() {
    if (countNode) countNode.textContent = 'оценено: ' + totalRated();
  }

  /* ---------- dialog ---------- */

  function buildDialog() {
    dialog = document.createElement('div');
    dialog.className = 'rev-pop';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-label', 'Оценка элемента');
    dialog.hidden = true;
    dialog.innerHTML = `
      <div class="rev-pop-head">
        <span class="rev-pop-label" data-label></span>
        <button class="rev-pop-close" data-act="close" title="Закрыть (Esc)">×</button>
      </div>
      <div class="rev-pop-actions">
        <button class="rev-btn like" data-act="like">+ Нравится</button>
        <button class="rev-btn dislike" data-act="dislike">− Не нравится</button>
        <button class="rev-pop-clear" data-act="clear" hidden>убрать</button>
      </div>
      <textarea class="rev-note" data-note rows="2" placeholder="что не так (по желанию)"></textarea>`;
    document.body.append(dialog);
    dialog.querySelector('[data-act="close"]').addEventListener('click', () => closeDialog());
    dialog.querySelector('[data-act="like"]').addEventListener('click', () => {
      if (dialogTarget) applyRating(describe(dialogTarget), 'like');
    });
    dialog.querySelector('[data-act="dislike"]').addEventListener('click', () => {
      if (dialogTarget) applyRating(describe(dialogTarget), 'dislike');
    });
    dialog.querySelector('[data-act="clear"]').addEventListener('click', () => {
      if (dialogTarget) applyRating(describe(dialogTarget), null);
    });
    dialog.querySelector('[data-note]').addEventListener('input', saveNote);
  }

  function openDialog(el, x, y) {
    dialogTarget = el;
    dialogPoint = { x, y };
    if (!dialog) buildDialog();
    dialog.hidden = false;
    refreshDialog();
  }

  function closeDialog() {
    if (dialog) dialog.hidden = true;
    dialogTarget = null;
  }

  function refreshDialog() {
    if (!dialog || !dialogTarget || !dialogTarget.isConnected) return;
    const desc = describe(dialogTarget);
    const entry = entryFor(desc);
    const label = dialog.querySelector('[data-label]');
    label.textContent = '';
    const tag = document.createElement('b');
    tag.textContent = desc.tag;
    label.append(tag, document.createTextNode(' · ' + (desc.text ? desc.text.slice(0, 70) : desc.selector)));
    label.title = desc.selector;
    dialog.querySelector('[data-act="like"]').setAttribute('aria-pressed', String(entry?.rating === 'like'));
    dialog.querySelector('[data-act="dislike"]').setAttribute('aria-pressed', String(entry?.rating === 'dislike'));
    dialog.querySelector('[data-act="clear"]').hidden = !entry;
    const note = dialog.querySelector('[data-note]');
    if (document.activeElement !== note) note.value = entry?.note ?? drafts.get(keyOf(desc)) ?? '';
    positionDialog();
  }

  // The dialog sits exactly at the click point, clamped so it never leaves the
  // viewport. It does not follow the page: coordinates are the user's ask.
  function positionDialog() {
    if (!dialog || dialog.hidden) return;
    const width = dialog.offsetWidth;
    const height = dialog.offsetHeight;
    const x = Math.min(Math.max(dialogPoint.x + 8, 8), Math.max(8, window.innerWidth - width - 8));
    const y = Math.min(Math.max(dialogPoint.y + 8, 8), Math.max(8, window.innerHeight - height - 8));
    dialog.style.left = Math.round(x) + 'px';
    dialog.style.top = Math.round(y) + 'px';
  }

  /* ---------- submission ---------- */

  function collect() {
    const ratings = [];
    for (const [path, entries] of Object.entries(state.pages)) {
      const meta = state.meta[path] || {};
      for (const entry of Object.values(entries)) {
        ratings.push({
          page: path,
          title: meta.title || '',
          version: meta.version || '',
          el: entry.desc?.el || '',
          selector: entry.desc?.selector || '',
          tag: entry.desc?.tag || '',
          text: entry.desc?.text || '',
          rating: entry.rating,
          note: entry.note || '',
          at: entry.at || '',
        });
      }
    }
    return ratings;
  }

  function toast(message) {
    const node = document.createElement('div');
    node.className = 'rev-toast';
    node.textContent = message;
    document.body.append(node);
    setTimeout(() => node.remove(), 1900);
  }

  function copyJSON(payload) {
    const text = JSON.stringify(payload, null, 2);
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(
        () => toast('JSON в буфере обмена — вставь в чат'),
        () => legacyCopy(text),
      );
      return;
    }
    legacyCopy(text);
  }

  function legacyCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    try {
      document.execCommand('copy');
      toast('JSON в буфере обмена — вставь в чат');
    } catch {
      toast('копирование недоступно');
    }
    area.remove();
  }

  async function submit() {
    saveNote();
    const ratings = collect();
    const payload = {
      page: location.href,
      path: PAGE,
      title: document.title,
      version: currentBuild(),
      sentAt: new Date().toISOString(),
      ratings,
    };
    statusNode.className = 'rev-status';
    statusNode.textContent = ratings.length ? 'отправка…' : 'нечего отправлять';
    if (!ratings.length) return;
    try {
      const response = await fetch('/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      statusNode.className = 'rev-status ok';
      statusNode.textContent = 'отправлено · ' + (data.count ?? ratings.length);
      toast('фидбек отправлен');
    } catch {
      statusNode.className = 'rev-status err';
      statusNode.textContent = 'сервер недоступен · JSON скопирован';
      copyJSON(payload);
    }
  }

  /* ---------- regeneration ---------- */

  // Optional: <meta name="review-autoreload" content="1"> reloads the page when
  // the served page or the harness itself changes, so a rewrite shows up without
  // a manual F5. Ratings live in localStorage and survive the reload.
  function autoReload() {
    const meta = document.querySelector('meta[name="review-autoreload"]');
    if (!meta || meta.content !== '1') return;
    let stamp = null;
    let lastTyping = 0;
    document.addEventListener('input', () => {
      lastTyping = Date.now();
    }, true);
    const modified = async (url) => {
      const response = await fetch(url, { method: 'HEAD', cache: 'no-store' });
      return response.ok ? response.headers.get('last-modified') || '' : '';
    };
    setInterval(async () => {
      try {
        const next = (await modified(location.pathname)) + '|' + (await modified(SCRIPT_URL));
        if (!next) return;
        if (stamp === null) {
          stamp = next;
          return;
        }
        if (next === stamp) return;
        const active = document.activeElement;
        const typing = active && active.matches('input, textarea, select, [contenteditable="true"]');
        if (typing && Date.now() - lastTyping < 4000) return;
        location.reload();
      } catch {
        /* server gone: keep polling quietly */
      }
    }, 2500);
  }

  /* ---------- wiring ---------- */

  function isTyping(event) {
    const target = event.target;
    return target instanceof Element && !!target.closest('input, textarea, select, [contenteditable="true"]');
  }

  function setMode(on) {
    mode = on;
    state.mode = on;
    persist();
    document.body.classList.toggle('rev-mode', on);
    if (modeBtn) modeBtn.setAttribute('aria-pressed', String(on));
    if (!on) closeDialog();
  }

  function syncOffset() {
    const cx = document.querySelector('.cx-review');
    document.documentElement.style.setProperty('--rev-offset', (cx ? cx.offsetHeight : 0) + 'px');
    // Keep the bottom of the page reachable instead of hiding it under the bar.
    const reserved = bar ? bar.offsetHeight : 0;
    document.body.style.paddingBottom = reserved ? reserved + 'px' : '';
  }

  function wire() {
    document.addEventListener('click', (event) => {
      if (!mode) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('.rev-bar, .rev-pop')) return;
      event.preventDefault();
      event.stopPropagation();
      const el = pick(target);
      if (el) openDialog(el, event.clientX, event.clientY);
    }, true);

    window.addEventListener('keydown', (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'e' && !isTyping(event)) {
        event.preventDefault();
        setMode(!mode);
        return;
      }
      if (!mode) return;
      if (key === 'escape') {
        event.preventDefault();
        closeDialog();
        return;
      }
      if (isTyping(event) || !dialogTarget) return;
      if (key === 'l' || key === 'd' || key === 'u') {
        event.preventDefault();
        event.stopPropagation();
        const desc = describe(dialogTarget);
        if (key === 'u') applyRating(desc, null);
        else applyRating(desc, key === 'l' ? 'like' : 'dislike');
      }
    }, true);

    window.addEventListener('resize', () => {
      syncOffset();
      positionDialog();
    });
  }

  function mount() {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_URL;
    link.addEventListener('load', () => syncOffset());
    document.head.append(link);

    bar = document.createElement('div');
    bar.className = 'rev-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Обратная связь по элементам');
    bar.innerHTML = `
      <button class="rev-btn" data-act="mode" aria-pressed="false" title="Клик по элементу открывает оценку (клавиша e)">Оценивать</button>
      <button class="rev-btn" data-act="send">Отправить фидбек</button>
      <span class="rev-count" data-count>оценено: 0</span>
      <span class="rev-status" data-status></span>`;
    document.body.append(bar);

    modeBtn = bar.querySelector('[data-act="mode"]');
    countNode = bar.querySelector('[data-count]');
    statusNode = bar.querySelector('[data-status]');
    modeBtn.addEventListener('click', () => setMode(!mode));
    bar.querySelector('[data-act="send"]').addEventListener('click', submit);

    wire();
    autoReload();
    syncVersion();
    pruneStale();
    syncOffset();
    if ('ResizeObserver' in window) new ResizeObserver(() => syncOffset()).observe(bar);
    setMode(mode);
    updateCount();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
})();
