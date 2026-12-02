(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const SVGNS = 'http://www.w3.org/2000/svg';

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'style') el.style.cssText = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  const ICONS = {
    plus: '<path d="M50 38v24M38 50h24" fill="none" stroke="#fff" stroke-width="4.4" stroke-linecap="round"/>',
    album: '<rect x="41" y="25" width="18" height="4.5" rx="2.2" fill="#fff"/><rect x="35" y="31.5" width="30" height="4.8" rx="2.4" fill="#fff"/><rect x="30.5" y="40.5" width="39" height="31" rx="8" fill="none" stroke="#fff" stroke-width="4.6"/>',
    back: '<path d="M58 36L44 50l14 14M44 50h20" fill="none" stroke="#fff" stroke-width="4.4" stroke-linecap="round" stroke-linejoin="round"/>'
  };
  function icon(name) {
    const s = document.createElementNS(SVGNS, 'svg');
    s.setAttribute('viewBox', '0 0 100 100');
    s.setAttribute('aria-hidden', 'true');
    s.innerHTML = ICONS[name];
    return s;
  }


  // ---------- state ----------
  const cfg = window.FIRSTPHOTO_CONFIG || {};
  let sb = null, me = null, canWrite = false, authFailed = false;
  let loaded = false, fetching = false, sig = '';
  let memories = new Map(), mine = null, dataVer = 0;
  let screen = 'home', lastKey = '';
  let expandedId = null, confirmDel = false;
  const photoCache = new Set();
  let draft = null, draftKey = null, busy = false;
  let toastTimer = null, loadTimer = null, resizeTimer = null, lastW = 0;

  // ---------- helpers ----------
  const SAFE_IMG = /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/;
  const safeSrc = (s) => typeof s === 'string' && s.length < 260000 && SAFE_IMG.test(s);
  const clampDim = (n, d) => { n = Number(n); return n >= 1 && n <= 4000 ? n : d; };
  const photoUrl = (id, kind, v) => sb.storage.from('photos').getPublicUrl(id + '/' + kind + '.jpg').data.publicUrl + '?v=' + v;
  function normalize(r) {
    if (!r || typeof r.story !== 'string' || typeof r.user_id !== 'string') return null;
    const u = Date.parse(r.updated_at) || 0;
    return {
      thumb: photoUrl(r.user_id, 'thumb', u), w: clampDim(r.w, 4), h: clampDim(r.h, 5),
      when: String(r.when_text || '').slice(0, 20), story: r.story.slice(0, 600), keywords: String(r.keywords || '').slice(0, 60),
      createdAt: Date.parse(r.created_at) || 0, updatedAt: u
    };
  }
  const dataUrlToBlob = (u) => { const b = atob(u.split(',')[1]), a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return new Blob([a], { type: 'image/jpeg' }); };
  const whenText = (m) => m.when || '날짜 모름';
  const getMem = (id) => id === me ? mine : memories.get(id);
  const hasAccess = () => !!mine;

  function list() {
    const arr = [];
    memories.forEach((m, id) => { if (id !== me) arr.push([id, m]); });
    if (me && mine) arr.push([me, mine]);
    return arr.sort((a, b) => a[1].createdAt - b[1].createdAt || (a[0] < b[0] ? -1 : 1));
  }
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3600);
  }
  function setNote(text) { const n = $('#note'); n.hidden = !text; n.textContent = text || ''; }

  function dbMsg(e) {
    const m = String((e && e.message) || '');
    if (/payload too large|exceeded the maximum/i.test(m)) return '사진 용량이 너무 커요. 다른 사진으로 시도해 주세요.';
    if (/row-level security|not authorized|permission/i.test(m)) return '권한이 없어요. 새로고침한 뒤 다시 시도해 주세요.';
    return '저장하지 못했어요. 잠시 뒤에 다시 시도해 주세요.';
  }
  function loadFull(id) {
    const m = getMem(id);
    if (!m || photoCache.has(id) || !sb) return;
    const url = photoUrl(id, 'full', m.updatedAt), im = new Image();
    im.onload = () => {
      photoCache.add(id);
      document.querySelectorAll('img[data-full]').forEach(img => { if (img.dataset.full === id) img.src = url; });
    };
    im.src = url;
  }


  // ---------- navigation ----------
  function resolve(next) {
    if (!loaded) return next;
    if (next === 'gallery' && !hasAccess()) return 'home';
    if (next === 'upload' && !canWrite) return hasAccess() ? 'gallery' : 'home';
    return next;
  }
  function go(next) {
    next = resolve(next);
    expandedId = null; confirmDel = false;
    screen = next;
    if (next === 'gallery') fetchAll();
    const want = next === 'home' ? '' : next;
    if (location.hash.slice(1) !== want) location.hash = want;
    render();
    window.scrollTo(0, 0);
  }
  function onHash() {
    const t = location.hash.slice(1);
    const next = resolve(t === 'gallery' || t === 'upload' ? t : 'home');
    if (next !== screen) { screen = next; expandedId = null; confirmDel = false; render(); window.scrollTo(0, 0); }
  }
  function screenKey() {
    const k = [screen, loaded, canWrite, !!me, hasAccess()];
    if (screen === 'gallery') k.push(dataVer, expandedId, confirmDel);
    else if (screen === 'upload') k.push(mine ? mine.updatedAt : 0);
    return k.join('|');
  }
  function render() {
    $('#stage').replaceChildren();
    lastKey = screenKey();
    if (screen === 'upload') renderUpload();
    else if (screen === 'gallery') renderGallery();
    else renderHome();
    if (screen === 'gallery') { const x = $('#xrow'); if (x) x.scrollIntoView({ block: 'nearest' }); }
  }
  function refresh() {
    if (loaded) { const r = resolve(screen); if (r !== screen) { go(r); return; } }
    if (screenKey() !== lastKey && !(busy && screen === 'upload')) render();
  }

  // ---------- home ----------
  function renderHome() {
    const state = !loaded ? 'wait' : hasAccess() ? 'on' : 'off';
    let hit = null;
    if (state === 'on') hit = h('button', { class: 'hit', type: 'button', 'aria-label': '갤러리 보기', onclick: () => go('gallery') });
    else if (state === 'off') hit = h('button', { class: 'hit', type: 'button', 'aria-label': '내 첫 사진 올리기', onclick: () => go('upload') });
    $('#stage').append(h('section', { class: `board home ${state}`, 'aria-label': '처음 화면' },
      h('img', { class: 'homeimg', src: state === 'on' ? 'img/home-2.jpg' : 'img/home-1.jpg', alt: 'FirstPhotO', width: 1132, height: 2394, decoding: 'async' }),
      hit));
  }

  // ---------- photo processing ----------
  function loadImg(file) {
    return new Promise((res, rej) => {
      const u = URL.createObjectURL(file), i = new Image();
      i.onload = () => { URL.revokeObjectURL(u); res(i); };
      i.onerror = () => { URL.revokeObjectURL(u); rej(new Error('이 사진 형식은 읽을 수 없어요. JPG나 PNG 사진으로 시도해 주세요.')); };
      i.src = u;
    });
  }
  function encode(src, maxSide, qs, limit) {
    const sw = src.naturalWidth || src.width, sh = src.naturalHeight || src.height;
    let side = maxSide;
    for (let round = 0; round < 4; round++) {
      const k = Math.min(1, side / Math.max(sw, sh));
      const w = Math.max(1, Math.round(sw * k)), hh = Math.max(1, Math.round(sh * k));
      const c = document.createElement('canvas');
      c.width = w; c.height = hh;
      const x = c.getContext('2d');
      x.fillStyle = '#fff'; x.fillRect(0, 0, w, hh);
      x.drawImage(src, 0, 0, w, hh);
      for (const q of qs) {
        const url = c.toDataURL('image/jpeg', q);
        if (url.length <= limit && safeSrc(url)) return { url, w, h: hh };
      }
      side = Math.round(side * 0.8);
    }
    throw new Error('사진을 충분히 줄이지 못했어요. 다른 사진으로 시도해 주세요.');
  }
  async function processFile(file) {
    if (!/^image\//.test(file.type) && !/\.(jpe?g|png|gif|webp|heic|heif|avif)$/i.test(file.name)) throw new Error('사진 파일을 골라 주세요.');
    let src;
    try { src = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch { src = await loadImg(file); }
    try {
      const full = encode(src, 1100, [0.8, 0.7, 0.6, 0.5], 190000);
      const thumb = encode(src, 480, [0.7, 0.6, 0.5], 60000);
      return { full: full.url, thumb: thumb.url, w: thumb.w, h: thumb.h };
    } finally { if (src.close) src.close(); }
  }

  // ---------- 촬영 날짜 (사진 속 EXIF에서 읽기) ----------
  async function exifDate(file) {
    try {
      const buf = await file.slice(0, 1 << 20).arrayBuffer();
      const u8 = new Uint8Array(buf);
      let t = -1;
      for (let i = 0; i + 10 < u8.length; i++) {
        if (u8[i] === 0x45 && u8[i + 1] === 0x78 && u8[i + 2] === 0x69 && u8[i + 3] === 0x66 && u8[i + 4] === 0 && u8[i + 5] === 0 &&
            ((u8[i + 6] === 0x49 && u8[i + 7] === 0x49) || (u8[i + 6] === 0x4d && u8[i + 7] === 0x4d))) { t = i + 6; break; }
      }
      if (t < 0) return null;
      const dv = new DataView(buf, t), le = dv.getUint16(0) === 0x4949;
      const u16 = (o) => dv.getUint16(o, le), u32 = (o) => dv.getUint32(o, le);
      const ascii = (o, n) => { let r = ''; for (let k = 0; k < n && dv.getUint8(o + k); k++) r += String.fromCharCode(dv.getUint8(o + k)); return r; };
      const readIfd = (off) => {
        const out = {};
        if (off < 8 || off + 2 > dv.byteLength) return out;
        const n = u16(off);
        for (let k = 0; k < n && off + 2 + k * 12 + 12 <= dv.byteLength; k++) {
          const e = off + 2 + k * 12, tag = u16(e), type = u16(e + 2), cnt = u32(e + 4);
          if (type === 2) { const vo = cnt > 4 ? u32(e + 8) : e + 8; if (vo + cnt <= dv.byteLength) out[tag] = ascii(vo, cnt); }
          else if (type === 4) out[tag] = u32(e + 8);
        }
        return out;
      };
      const ifd0 = readIfd(u32(4));
      const sub = typeof ifd0[0x8769] === 'number' ? readIfd(ifd0[0x8769]) : {};
      const raw = sub[0x9003] || sub[0x9004] || ifd0[0x0132] || '';
      const m = /^(\d{4}):(\d{2}):(\d{2})/.exec(raw);
      if (!m) return null;
      const y = +m[1], mo = +m[2], d = +m[3];
      if (y < 1970 || y > new Date().getFullYear() + 1 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
      return y + '년 ' + mo + '월 ' + d + '일';
    } catch { return null; }
  }

  // ---------- upload (also used for editing) ----------
  const setErr = (t) => { const e = $('#form-err'); if (e) e.textContent = t || ''; };
  function setBusy() {
    const b = $('#upl');
    if (!b) return;
    b.disabled = busy;
    b.firstChild.textContent = busy ? '…' : (mine ? 'SAVE' : 'UPLOAD');
  }
  function fillDrop() {
    const c = $('#dropc');
    if (!c) return;
    const src = draft.photo ? draft.photo.full : mine ? mine.thumb : null;
    c.replaceChildren();
    const old = $('#drop img'); if (old) old.remove();
    if (src) $('#drop').append(h('img', { src, alt: '고른 사진 미리보기' }));
    else c.append(icon('plus'));
  }
  const autosize = (ta) => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; };
  function renderUpload() {
    const root = $('#stage');
    if (!loaded) { root.append(h('section', { class: 'board up', 'aria-label': '불러오는 중' }, h('div', { class: 'stack' }, h('div', { class: 'bigdrop' })))); return; }
    const k = String(mine ? mine.updatedAt : 0);
    if (draftKey !== k) { draft = { photo: null, when: mine ? mine.when : '', story: mine ? mine.story : '', kw: mine ? mine.keywords : '' }; draftKey = k; }

    const fileIn = h('input', { id: 'file', class: 'sr', type: 'file', accept: 'image/*', 'aria-label': '갤러리에서 사진 고르기', onchange: onFile });
    const drop = h('label', { class: 'bigdrop', id: 'drop' }, fileIn, h('span', { class: 'dropc', id: 'dropc' }));
    const whenIn = h('input', { id: 'when', class: 'in', type: 'text', maxlength: 20, autocomplete: 'off', placeholder: '예: 2014년 8월', value: draft.when, oninput: (e) => { draft.when = e.target.value; } });
    const storyIn = h('textarea', { id: 'story', class: 'in', maxlength: 600, rows: 3, placeholder: '어떤 사진인지, 그때 어떤 기분이었는지 적어주세요.', oninput: (e) => { draft.story = e.target.value; autosize(e.target); } });
    storyIn.value = draft.story;
    const kwIn = h('input', { id: 'kw', class: 'in', type: 'text', maxlength: 60, autocomplete: 'off', placeholder: '쉼표로 나눠 적어요. 예: 여름, 할머니', value: draft.kw, oninput: (e) => { draft.kw = e.target.value; } });
    const box = (label, id, field) => h('div', { class: 'box' }, h('label', { for: id, text: label }), field);
    const upl = h('button', { class: 'upl', id: 'upl', type: 'submit' }, h('span', { text: mine ? 'SAVE' : 'UPLOAD' }));

    root.append(h('section', { class: 'board up', 'aria-label': mine ? '내 사진 수정' : '사진 올리기' },
      h('div', { class: 'stack' }, drop,
        h('form', { class: 'col rows', novalidate: true, onsubmit: save },
          box('날짜', 'when', whenIn), h('div', { class: 'tile' }),
          h('div', { class: 'tile' }), box('이야기와 감정', 'story', storyIn),
          box('키워드', 'kw', kwIn), h('div', { class: 'tile' }),
          h('button', { class: 'back', type: 'button', 'aria-label': mine ? '갤러리로 돌아가기' : '처음 화면으로 돌아가기', onclick: () => go(mine ? 'gallery' : 'home') }, icon('back')),
          h('div', { class: 'tile err', id: 'form-err', role: 'alert' }),
          upl))));
    fillDrop();
    autosize(storyIn);
    setBusy();
  }
  async function onFile(ev) {
    const f = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!f) return;
    setErr('');
    try {
      const [photo, taken] = await Promise.all([processFile(f), exifDate(f)]);
      draft.photo = photo;
      if (taken && (!draft.when.trim() || draft.when === draft.autoWhen)) {
        draft.when = taken; draft.autoWhen = taken;
        const wi = $('#when'); if (wi) wi.value = taken;
      }
    }
    catch (e) { setErr(e && e.message ? e.message : '사진을 읽지 못했어요. 다른 사진으로 시도해 주세요.'); }
    fillDrop();
  }
  async function save(ev) {
    ev.preventDefault();
    if (busy) return;
    const prev = mine;
    const when = draft.when.trim().slice(0, 20), story = draft.story.trim(), kw = draft.kw.trim().slice(0, 60);
    if (!draft.photo && !prev) { setErr('먼저 사진을 골라 주세요.'); return; }
    if (story.length < 2) { setErr('이야기를 적어 주세요.'); return; }
    setErr('');
    busy = true; setBusy();
    try {
      const now = Date.now();
      const w = draft.photo ? draft.photo.w : prev.w, hh = draft.photo ? draft.photo.h : prev.h;
      if (draft.photo) {
        const up = async (kind, url) => {
          const { error } = await sb.storage.from('photos').upload(me + '/' + kind + '.jpg', dataUrlToBlob(url), { upsert: true, contentType: 'image/jpeg', cacheControl: '3600' });
          if (error) throw error;
        };
        await up('full', draft.photo.full);
        await up('thumb', draft.photo.thumb);
      }
      const { error } = await sb.from('memories').upsert({ user_id: me, w, h: hh, when_text: when, story, keywords: kw, updated_at: new Date(now).toISOString() }, { onConflict: 'user_id' });
      if (error) throw error;
      photoCache.delete(me);
      mine = { thumb: photoUrl(me, 'thumb', now), w, h: hh, when, story, keywords: kw, createdAt: prev ? (prev.createdAt || now) : now, updatedAt: now };
      dataVer++; sig = ''; busy = false;
      toast(prev ? '수정했어요.' : '올렸어요.');
      go(prev ? 'gallery' : 'home');
      fetchAll();
    } catch (e) {
      busy = false; setBusy();
      setErr(dbMsg(e));
    }
  }
  async function removeMine() {
    if (busy) return;
    busy = true;
    try {
      const r = await sb.from('memories').delete().eq('user_id', me);
      if (r.error) throw r.error;
      await sb.storage.from('photos').remove([me + '/thumb.jpg', me + '/full.jpg']);
      photoCache.delete(me);
      mine = null; dataVer++; sig = ''; draftKey = null; busy = false;
      toast('내 사진을 내렸어요.');
      go('home');
      fetchAll();
    } catch (e) {
      busy = false; confirmDel = false;
      toast(dbMsg(e));
      render();
    }
  }


  // ---------- gallery ----------
  function expand(id) {
    expandedId = expandedId === id ? null : id;
    confirmDel = false;
    render();
    if (expandedId) loadFull(expandedId);
  }
  function photoTile(id, m) {
    return h('button', { class: 'tile photo', type: 'button', 'aria-label': `${whenText(m)}의 사진 열기`, onclick: () => expand(id) },
      h('img', { src: m.thumb, alt: '', loading: 'lazy', decoding: 'async' }));
  }
  function expandedBlock(id, m) {
    const own = id === me;
    const kws = m.keywords.split(/[,\s#]+/).filter(Boolean).slice(0, 8);
    const acts = own ? (confirmDel
      ? h('div', { class: 'xact' }, h('p', { class: 'xq', text: '정말 내릴까요?' }),
          h('button', { class: 'xbtn', type: 'button', text: '내리기', onclick: removeMine }),
          h('button', { class: 'xbtn', type: 'button', text: '취소', onclick: () => { confirmDel = false; render(); } }))
      : h('div', { class: 'xact' },
          h('button', { class: 'xbtn', type: 'button', text: '수정', onclick: () => go('upload') }),
          h('button', { class: 'xbtn', type: 'button', text: '내리기', onclick: () => { confirmDel = true; render(); } }))) : null;
    return h('div', { class: 'xrow', id: 'xrow' },
      h('button', { class: 'xphoto', type: 'button', 'aria-label': '사진 닫기', onclick: () => expand(id) },
        h('img', { src: photoCache.has(id) ? photoUrl(id, 'full', m.updatedAt) : m.thumb, alt: '올라온 첫 사진', 'data-full': id })),
      h('div', { class: 'xtext', onclick: (e) => { if (!e.target.closest('button')) expand(id); } },
        h('p', { class: 'xd', text: whenText(m) }),
        h('p', { class: 'xs', text: m.story }),
        kws.length ? h('p', { class: 'xk', text: kws.map(x => '#' + x).join(' ') }) : null,
        acts));
  }
  function renderGallery() {
    const arr = list(), n = arr.length;
    let selIdx = expandedId ? arr.findIndex(([id]) => id === expandedId) : -1;
    if (selIdx < 0) expandedId = null;
    const rest = arr.filter(([id]) => id !== expandedId);
    const pos = selIdx >= 0 ? Math.floor(selIdx / 3) * 3 : -1;
    const flow = [];
    for (let i = 0; i <= rest.length; i++) {
      if (i === pos) flow.push(expandedBlock(arr[selIdx][0], arr[selIdx][1]));
      if (i < rest.length) flow.push(photoTile(rest[i][0], rest[i][1]));
    }
    const boardW = Math.min(window.innerWidth - 32, 640);
    const g = boardW * 0.014, tile = (boardW - 2 * g) / 3;
    const rowsFill = Math.ceil(window.innerHeight / (tile + g));
    const totalRows = Math.max(Math.ceil(n / 3) + 2, rowsFill);
    for (let i = 0; i < totalRows * 3 - n; i++) flow.push(h('div', { class: 'tile' }));
    lastW = window.innerWidth;
    $('#stage').append(h('section', { class: 'board gal', 'aria-label': '갤러리' },
      h('div', { class: 'exitbar' }, h('button', { class: 'exit-btn', type: 'button', text: '나가기', onclick: () => go('home') })),
      h('div', { class: 'col' + (expandedId ? ' dim' : '') }, flow),
      h('div', { class: 'fade' }),
      h('button', { class: 'logo-btn', type: 'button', 'aria-label': 'FirstPhotO, 처음 화면으로', onclick: () => go('home') },
        h('img', { src: 'img/logo2.png', alt: '', width: 1131, height: 492 }))));
  }

  // ---------- data (Supabase) ----------
  async function fetchAll() {
    if (!sb || fetching) return;
    fetching = true;
    try {
      const { data, error } = await sb.from('memories')
        .select('user_id,w,h,when_text,story,keywords,created_at,updated_at')
        .order('created_at', { ascending: true }).limit(1000);
      if (error) throw error;
      if (busy) return;
      clearTimeout(loadTimer);
      const next = new Map(); let own = null;
      for (const r of data) { const m = normalize(r); if (!m) continue; if (r.user_id === me) own = m; else next.set(r.user_id, m); }
      const s = data.map(r => r.user_id + r.updated_at).join();
      loaded = true;
      if (!authFailed) setNote('');
      if (s !== sig) { sig = s; memories = next; mine = own; dataVer++; }
      refresh();
    } catch (e) {
      clearTimeout(loadTimer);
      loaded = true;
      setNote('데이터를 불러오지 못했어요. 잠시 뒤에 다시 열어 주세요.');
      refresh();
    } finally { fetching = false; }
  }
  // ---------- 첫 방문 안내 팝업 ----------
  function showWelcome() {
    let seen = false;
    try { seen = localStorage.getItem('fp-welcome') === '1'; } catch (e) { /* 저장소를 못 쓰면 매번 보여 줘요 */ }
    if (seen) return;
    const prevFocus = document.activeElement;
    const close = () => {
      try { localStorage.setItem('fp-welcome', '1'); } catch (e) { /* 무시 */ }
      document.removeEventListener('keydown', onKey, true);
      back.remove();
      if (prevFocus && prevFocus.focus) prevFocus.focus();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close();
      if (e.key === 'Tab') { e.preventDefault(); ok.focus(); }
    };
    const ok = h('button', { class: 'welcome-ok', type: 'button', text: '확인', onclick: close });
    const back = h('div', { class: 'welcome-back' },
      h('div', { class: 'welcome', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'welcome-t' },
        h('h2', { id: 'welcome-t', text: 'FirstPhotO' }),
        h('p', { text: 'FirstPhotO는 핸드폰 갤러리 속 최초의 사진들을 수집하는 사이트입니다.' }),
        h('p', { text: '다른 사람들의 사진을 보기 위해서는 사진을 업로드 해주셔야 합니다.' }),
        ok));
    document.body.append(back);
    document.addEventListener('keydown', onKey, true);
    ok.focus();
  }
  async function init() {
    showWelcome();
    const t = location.hash.slice(1);
    screen = (t === 'gallery' || t === 'upload') ? t : 'home';
    addEventListener('hashchange', onHash);
    document.addEventListener('click', (e) => {
      if (!expandedId || screen !== 'gallery') return;
      if (e.target.closest('.xrow, .photo, .logo-btn, .exit-btn')) return;
      expandedId = null; confirmDel = false; render();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && expandedId) { expandedId = null; confirmDel = false; render(); } });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && screen === 'gallery') fetchAll(); });
    addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => { if (screen === 'gallery' && window.innerWidth !== lastW) render(); }, 200);
    });
    render();

    if (!window.supabase) {
      loaded = true; setNote('연결 도구(Supabase 라이브러리)를 불러오지 못했어요. 인터넷 연결이나 광고 차단 설정을 확인해 주세요.'); refresh(); return;
    }
    if (!cfg.url || !cfg.key || /여기에/.test(cfg.url + cfg.key)) {
      loaded = true; setNote('config.js에 Supabase 주소와 공개용 키를 넣어 주세요.'); refresh(); return;
    }
    sb = window.supabase.createClient(cfg.url, cfg.key);
    loadTimer = setTimeout(() => setNote('저장소에 아직 연결하지 못했어요. 네트워크를 확인해 주세요.'), 10000);
    try {
      let { data: { session } } = await sb.auth.getSession();
      if (!session) {
        const r = await sb.auth.signInAnonymously();
        if (r.error) throw r.error;
        session = r.data.session;
      }
      me = session.user.id; canWrite = true;
    } catch (e) {
      me = null; canWrite = false; authFailed = true;
      setNote('로그인하지 못했어요. Supabase에서 Anonymous sign-ins를 켰는지 확인해 주세요.');
    }
    await fetchAll();
  }
  init();
})();
