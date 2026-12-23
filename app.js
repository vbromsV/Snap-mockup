/* Snap Mockup – all logik för appen.
   Allt ritas på en <canvas> i full upplösning, och samma ritfunktion
   används när bilden sparas. */
(() => {
  'use strict';

  // ---------- Grundinställningar ----------
  // Pixel 9a: 1080 × 2424 pixlar (20:9)
  const FORMATS = {
    pixel:   { w: 1080, h: 2424, topInset: 118, bottomInset: 48 },
    classic: { w: 1080, h: 1920, topInset: 90,  bottomInset: 30 },
  };
  const FONT = '-apple-system, BlinkMacSystemFont, "Helvetica Neue", Helvetica, Arial, sans-serif';
  const STORE_KEY = 'snapmockup.v1';
  const WORK_KEY = 'snapmockup.work';
  const MAX_SIDE = 4096; // största bildstorlek som används (pixlar)

  const $ = (s) => document.querySelector(s);
  const canvas = $('#canvas');
  const ctx = canvas.getContext('2d');
  const frame = $('#frame');
  const stage = $('#stage');
  const hint = $('#hint');
  const trash = $('#trash');

  // Delar upp text i hela tecken, så att emoji aldrig klyvs på mitten
  const segmenter = window.Intl && Intl.Segmenter ? new Intl.Segmenter('sv') : null;
  const letters = (t) => (segmenter ? Array.from(segmenter.segment(t), (x) => x.segment) : Array.from(t));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const buzz = () => { try { if (navigator.vibrate) navigator.vibrate(12); } catch (_) {} };

  const BAR_HINT = 'Skriv din text här'; // visas i tomma textrader men följer aldrig med i sparad bild
  let uid = 1;
  const newBar = (text = '', y = 0.62) => ({ id: uid++, text, y });

  const defaults = () => ({
    format: 'pixel',
    bars: [newBar('', 0.62)],
    stickers: [],
    textSize: 46,
    pen: { color: '#ff3b30', size: 18 },
    sender: { name: 'Alex', time: '2 min', color: '#f7c948', avatar: null },
    ui: {
      status: true, clock: '14:32', battery: 78,
      top: true, bottom: true,
      placeholder: 'Skicka ett chattmeddelande',
    },
  });

  let state = defaults();
  let tab = 'image';
  let menuOpen = true;
  let selectedBarId = null;
  let selectedStickerId = null;

  let img = null;            // uppladdad bild
  let imgT = null;           // { x, y, s, r } – mittpunkt, skala, rotation (radianer)
  let avatarImg = null;
  let strokes = [];          // ritade streck: { color, size, pts: [[x, y], …] } med x och y som andel av bilden

  // ---------- Spara/läsa inställningar lokalt ----------
  // Bara inställningar sparas (profil, format, textstorlek, penna). Bild, ritning, textrader
  // och stickers börjar om från noll när appen stängs.
  let persistTimer = null;
  let resetting = false;
  function persistNow() {
    clearTimeout(persistTimer);
    persistTimer = null;
    if (resetting) return;
    try {
      const { bars, stickers, ...settings } = state;
      localStorage.setItem(STORE_KEY, JSON.stringify(settings));
    } catch (e) { /* t.ex. privat läge – ignorera */ }
  }
  function persist() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persistNow, 300);
  }
  const persistPending = () => { if (persistTimer) persistNow(); };
  window.addEventListener('pagehide', () => {
    persistPending();
    // Delas en bild till appen medan den är öppen laddas sidan om. Då ska texter och stickers
    // följa med. Det här minnet töms av telefonen när appen stängs.
    try {
      if (!resetting) sessionStorage.setItem(WORK_KEY, JSON.stringify({ bars: state.bars, stickers: state.stickers }));
    } catch (e) { /* ignorera */ }
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) persistPending(); });
  function restore() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return;
      const s = JSON.parse(raw);
      const d = defaults();
      state = {
        ...d, ...s,
        sender: { ...d.sender, ...(s.sender || {}) },
        ui: { ...d.ui, ...(s.ui || {}) },
        pen: { ...d.pen, ...(s.pen || {}) },
        // äldre versioner sparade även textrader och stickers, de ska inte tas med
        bars: d.bars,
        stickers: [],
      };
      if (!FORMATS[state.format]) state.format = 'pixel';
      loadAvatar();
    } catch (e) { /* trasig data – kör med standardvärden */ }
  }
  // Texter och stickers följer bara med när en bild delas till appen medan den är öppen
  function restoreWork() {
    try {
      const w = JSON.parse(sessionStorage.getItem(WORK_KEY) || 'null');
      sessionStorage.removeItem(WORK_KEY);
      if (!w || !/[?&]shared=1/.test(location.search)) return;
      state.bars = w.bars.map((b) => ({ id: uid++, text: String(b.text || ''), y: +b.y || 0.5 }));
      state.stickers = w.stickers.map(cleanSticker).filter(Boolean);
    } catch (e) { /* ignorera */ }
  }
  function loadAvatar() {
    const src = state.sender.avatar;
    if (!src) { avatarImg = null; drawAvatarPreview(); requestDraw(); return; }
    const a = new Image();
    a.onload = () => {
      if (state.sender.avatar !== src) return; // hann bytas
      avatarImg = a; drawAvatarPreview(); requestDraw();
    };
    a.src = src;
  }

  // ---------- Ångra & gör om ----------
  // Före varje ändring sparas en ögonblicksbild. Snabba ändringar i samma fält blir ett enda steg.
  const HISTORY_MAX = 60;
  let undoStack = [], redoStack = [];
  let lastKey = null, lastKeyTime = 0;
  const bitmaps = new Set(); // inlästa bilder som tar minne

  const snapshot = () => ({
    img, imgT: imgT && { ...imgT }, strokes: strokes.slice(),
    format: state.format, textSize: state.textSize,
    bars: state.bars.map(({ id, text, y }) => ({ id, text, y })),
    stickers: state.stickers.map((st) => ({ ...st })),
    sender: { ...state.sender }, ui: { ...state.ui },
  });
  const plain = (h) => JSON.stringify([h.imgT, h.format, h.textSize, h.bars, h.stickers, h.ui, h.sender],
    (k, v) => (k[0] === '_' || k === 'avatar' ? undefined : v));
  const sameSnap = (a, b) => a.img === b.img && a.sender.avatar === b.sender.avatar &&
    a.strokes.length === b.strokes.length && a.strokes.every((x, i) => x === b.strokes[i]) && plain(a) === plain(b);

  function pushUndo(snap) {
    const top = undoStack[undoStack.length - 1];
    if (!top || !sameSnap(top, snap)) undoStack.push(snap);
    if (undoStack.length > HISTORY_MAX) undoStack.shift();
    redoStack = [];
    historyChanged();
  }
  // Anropas precis innan något ändras
  function checkpoint(key = null) {
    const now = Date.now();
    const again = key && key === lastKey && now - lastKeyTime < 1500;
    lastKey = key; lastKeyTime = now;
    if (!again) pushUndo(snapshot());
  }
  function historyChanged() {
    $('#undoBtn').disabled = !undoStack.length;
    $('#redoBtn').disabled = !redoStack.length;
    // släpp bilder som inte längre går att ångra tillbaka till
    const used = new Set([img, ...undoStack.map((h) => h.img), ...redoStack.map((h) => h.img)]);
    bitmaps.forEach((b) => { if (!used.has(b)) { bitmaps.delete(b); if (b.close) b.close(); } });
  }
  function stepHistory(from, to) {
    blurField();
    const now = snapshot();
    let h = from.pop();
    while (h && sameSnap(h, now)) h = from.pop(); // hoppa över steg utan skillnad
    lastKey = null;
    if (h) {
      to.push(now);
      const avatarChanged = h.sender.avatar !== state.sender.avatar;
      img = h.img;
      imgT = h.imgT && { ...h.imgT };
      strokes = h.strokes.slice();
      inkDirty = true;
      state.format = h.format;
      state.textSize = h.textSize;
      state.bars = h.bars.map((b) => ({ ...b }));
      state.stickers = h.stickers.map((st) => ({ ...st }));
      state.sender = { ...h.sender };
      state.ui = { ...h.ui };
      if (!state.bars.some((b) => b.id === selectedBarId)) selectedBarId = null;
      if (!selectedSticker()) selectedStickerId = null;
      setupCanvasSize();
      syncFields();
      renderBarList();
      renderStickerPanel();
      if (avatarChanged) loadAvatar(); else drawAvatarPreview();
      persist();
      requestDraw();
    }
    historyChanged();
  }
  $('#undoBtn').addEventListener('click', () => stepHistory(undoStack, redoStack));
  $('#redoBtn').addEventListener('click', () => stepHistory(redoStack, undoStack));

  // Stänger tangentbordet, så att nästa bokstav inte hamnar i fel fält
  function blurField() {
    const el = document.activeElement;
    if (el && /^(TEXTAREA|INPUT)$/.test(el.tagName)) el.blur();
  }

  // ---------- Storlek ----------
  const F = () => FORMATS[state.format];

  function setupCanvasSize() {
    const { w, h } = F();
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    layoutFrame();
  }

  function layoutFrame() {
    const { w, h } = F();
    const sw = stage.clientWidth - 24;
    const sh = stage.clientHeight - 12;
    if (sw <= 0 || sh <= 0) return;
    const scale = Math.min(sw / w, sh / h);
    frame.style.width = Math.floor(w * scale) + 'px';
    frame.style.height = Math.floor(h * scale) + 'px';
    showPenDot();
  }

  // ---------- Rita ----------
  let drawQueued = false;
  function requestDraw() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(() => { drawQueued = false; render(ctx, false); });
  }

  function render(c, forExport) {
    const { w: W, h: H } = F();
    const u = W / 1080; // grundenhet så att allt skalar med bredden
    c.save();
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.fillStyle = '#000';
    c.fillRect(0, 0, W, H);

    // Bild
    if (img && imgT) {
      c.save();
      c.translate(imgT.x, imgT.y);
      c.rotate(imgT.r);
      c.scale(imgT.s, imgT.s);
      c.imageSmoothingQuality = 'high';
      c.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
      c.restore();
    } else if (!forExport) {
      c.fillStyle = '#1a1a1e';
      c.fillRect(0, 0, W, H);
      c.fillStyle = '#8b8b95';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.font = `600 ${56 * u}px ${FONT}`;
      c.fillText('Tryck här för att', W / 2, H / 2 - 40 * u);
      c.fillText('välja en bild', W / 2, H / 2 + 40 * u);
    }

    // Ritade streck
    drawInk(c, W, H, u);

    // Textrader
    drawBars(c, W, H, u, forExport);

    // Stickers (emoji och fri text)
    drawStickers(c, W, H, u, forExport);

    // Gränssnitt (ovanpå)
    const topY = F().topInset * u;
    if (state.ui.top) drawTopShade(c, W, u, topY); // under klockan, annars blir den grå
    if (state.ui.status) drawStatusBar(c, W, u);
    if (state.ui.top) drawHeader(c, W, H, u, topY);
    if (state.ui.bottom) drawFooter(c, W, H, u);

    if (!forExport) drawGuides(c, W, H, u);
    c.restore();
  }

  // ---------- Ritpennan ----------
  // Färdiga streck ligger i ett eget lager, så att allt är snabbt även med många streck
  const ink = document.createElement('canvas');
  let inkDirty = true;
  let liveStroke = null; // strecket som ritas just nu

  function drawStroke(c, st, W, H, u) {
    const p = st.pts;
    c.strokeStyle = c.fillStyle = st.color;
    c.lineWidth = st.size * u;
    c.lineCap = c.lineJoin = 'round';
    c.beginPath();
    if (p.length === 1) {
      c.arc(p[0][0] * W, p[0][1] * H, st.size * u / 2, 0, Math.PI * 2);
      c.fill();
      return;
    }
    c.moveTo(p[0][0] * W, p[0][1] * H);
    for (let i = 1; i < p.length - 1; i++) {
      // mjuk kurva genom mittpunkterna
      c.quadraticCurveTo(p[i][0] * W, p[i][1] * H, (p[i][0] + p[i + 1][0]) / 2 * W, (p[i][1] + p[i + 1][1]) / 2 * H);
    }
    c.lineTo(p[p.length - 1][0] * W, p[p.length - 1][1] * H);
    c.stroke();
  }

  function drawInk(c, W, H, u) {
    if (strokes.length) {
      if (inkDirty || ink.width !== W || ink.height !== H) {
        ink.width = W; ink.height = H; // tömmer också lagret
        const ic = ink.getContext('2d');
        strokes.forEach((st) => drawStroke(ic, st, W, H, u));
        inkDirty = false;
      }
      c.drawImage(ink, 0, 0);
    }
    if (liveStroke) { c.save(); drawStroke(c, liveStroke, W, H, u); c.restore(); }
  }

  // Hjälplinjer medan något flyttas eller roteras: { x, y, r: { x, y } }
  let guides = null;
  function drawGuides(c, W, H, u) {
    if (!guides) return;
    c.save();
    c.strokeStyle = 'rgba(255,252,0,0.95)';
    c.lineWidth = 4 * u;
    const line = (x1, y1, x2, y2) => { c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke(); };
    if (guides.x) line(W / 2, 0, W / 2, H);
    if (guides.y) line(0, H / 2, W, H / 2);
    if (guides.r) { c.setLineDash([18 * u, 14 * u]); line(0, guides.r.y, W, guides.r.y); }
    c.restore();
  }

  function wrapLines(c, text, maxW) {
    const out = [];
    const paragraphs = String(text).split('\n');
    for (const p of paragraphs) {
      const words = p.split(/ +/);
      let line = '';
      for (const word of words) {
        const test = line ? line + ' ' + word : word;
        if (c.measureText(test).width <= maxW || !line) {
          // ett enda väldigt långt ord – bryt på tecken
          if (!line && c.measureText(word).width > maxW) {
            let chunk = '';
            for (const ch of letters(word)) {
              if (c.measureText(chunk + ch).width > maxW && chunk) { out.push(chunk); chunk = ch; }
              else chunk += ch;
            }
            line = chunk;
          } else line = test;
        } else {
          out.push(line);
          line = word;
        }
      }
      out.push(line);
    }
    return out;
  }

  function drawBars(c, W, H, u, forExport) {
    const size = state.textSize * u;
    const lh = size * 1.28;
    const padY = size * 0.42;
    c.font = `500 ${size}px ${FONT}`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    for (const bar of state.bars) {
      const empty = !bar.text.trim();
      if (empty && forExport) continue;
      const text = empty ? BAR_HINT : bar.text;
      const lines = wrapLines(c, text, W - 80 * u);
      const bh = lines.length * lh + padY * 2;
      const cy = bar.y * H;
      const top = cy - bh / 2;
      bar._box = { top, bottom: top + bh };

      c.fillStyle = 'rgba(0,0,0,0.58)';
      c.fillRect(0, top, W, bh);
      c.fillStyle = empty ? 'rgba(255,255,255,0.5)' : '#fff';
      lines.forEach((ln, i) => {
        c.fillText(ln, W / 2, top + padY + lh * i + lh / 2 + size * 0.03);
      });

      if (!forExport && tab === 'text' && bar.id === selectedBarId) {
        c.save();
        c.strokeStyle = 'rgba(255,252,0,0.9)';
        c.lineWidth = 4 * u;
        c.setLineDash([16 * u, 12 * u]);
        c.strokeRect(2 * u, top + 2 * u, W - 4 * u, bh - 4 * u);
        c.restore();
      }
    }
  }

  // ---------- Stickers ----------
  // Typsnitt som finns inbakade i appen (mappen fonts/)
  const STICKER_FONTS = [
    { id: 'sans',     label: 'Klassisk', family: FONT,                  weight: 800, style: 'normal' },
    { id: 'anton',    label: 'Rubrik',   family: '"Anton"',             weight: 400, style: 'normal', file: 'anton' },
    { id: 'bebas',    label: 'Smal',     family: '"Bebas Neue"',        weight: 400, style: 'normal', file: 'bebasneue' },
    { id: 'pacifico', label: 'Retro',    family: '"Pacifico"',          weight: 400, style: 'normal', file: 'pacifico' },
    { id: 'marker',   label: 'Tusch',    family: '"Permanent Marker"',  weight: 400, style: 'normal', file: 'permanentmarker' },
    { id: 'caveat',   label: 'Handskrift', family: '"Caveat"',          weight: 700, style: 'normal', file: 'caveat' },
    { id: 'playfair', label: 'Elegant',  family: '"Playfair Display"',  weight: 700, style: 'italic', file: 'playfairdisplay' },
    { id: 'courier',  label: 'Skrivmaskin', family: '"Courier Prime"',  weight: 700, style: 'normal', file: 'courierprime' },
  ];
  const STICKER_STYLES = [
    { id: 'plain',   label: 'Vanlig' },
    { id: 'outline', label: 'Kontur' },
    { id: 'label',   label: 'Etikett' },
  ];
  const EMOJI_FONT = '"Noto Color Emoji", "Apple Color Emoji", "Segoe UI Emoji", sans-serif';
  const fontById = (id) => STICKER_FONTS.find((f) => f.id === id) || STICKER_FONTS[0];

  // Ladda typsnitten och rita om när de är klara
  if (window.FontFace && document.fonts) {
    STICKER_FONTS.filter((f) => f.file).forEach((f) => {
      const face = new FontFace(f.family.replace(/"/g, ''), `url(fonts/${f.file}.woff2)`, { weight: String(f.weight), style: f.style });
      face.load().then((ff) => { document.fonts.add(ff); requestDraw(); }).catch(() => {});
    });
  }

  function cleanSticker(o) {
    if (!o || (o.kind !== 'emoji' && o.kind !== 'text')) return null;
    return {
      id: uid++,
      kind: o.kind,
      text: String(o.text || ''),
      x: isFinite(o.x) ? +o.x : 0.5,
      y: isFinite(o.y) ? +o.y : 0.5,
      s: isFinite(o.s) && o.s > 0 ? +o.s : 1,
      r: isFinite(o.r) ? +o.r : 0,
      font: fontById(o.font).id,
      color: /^#[0-9a-f]{6}$/i.test(o.color || '') ? o.color : '#ffffff',
      style: STICKER_STYLES.some((x) => x.id === o.style) ? o.style : 'outline',
    };
  }

  function stickerFont(st, u) {
    if (st.kind === 'emoji') return { css: `${150 * u}px ${EMOJI_FONT}`, size: 150 * u };
    const f = fontById(st.font);
    const size = 96 * u;
    return { css: `${f.style} ${f.weight} ${size}px ${f.family}`, size };
  }

  // Ritar en sticker i sitt eget koordinatsystem (mitt i 0,0) och sparar dess storlek
  function drawOneSticker(c, st, u) {
    const { css, size } = stickerFont(st, u);
    c.font = css;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    const lines = (st.text || ' ').split('\n');
    const lh = size * (st.kind === 'emoji' ? 1.1 : 1.18);
    const w = Math.max(...lines.map((l) => c.measureText(l || ' ').width), size * 0.4);
    const h = lines.length * lh;
    let bw = w, bh = h;

    if (st.kind === 'text' && st.style === 'label') {
      const px = size * 0.38, py = size * 0.16;
      bw = w + px * 2; bh = h + py * 2;
      c.fillStyle = st.color;
      roundRect(c, -bw / 2, -bh / 2, bw, bh, size * 0.3);
      c.fill();
    }

    lines.forEach((ln, i) => {
      const y = -h / 2 + lh * i + lh / 2 + size * 0.04;
      if (st.kind === 'emoji') {
        c.fillText(ln, 0, y);
        return;
      }
      if (st.style === 'outline') {
        c.lineJoin = 'round';
        c.lineWidth = size * 0.14;
        c.strokeStyle = readableOn(st.color) === '#111' ? 'rgba(0,0,0,0.9)' : 'rgba(255,255,255,0.95)';
        c.strokeText(ln, 0, y);
        c.fillStyle = st.color;
        c.fillText(ln, 0, y);
      } else if (st.style === 'label') {
        c.fillStyle = readableOn(st.color);
        c.fillText(ln, 0, y);
      } else {
        c.save();
        c.shadowColor = 'rgba(0,0,0,0.45)';
        c.shadowBlur = size * 0.08;
        c.shadowOffsetY = size * 0.02;
        c.fillStyle = st.color;
        c.fillText(ln, 0, y);
        c.restore();
      }
    });
    st._w = bw;
    st._h = bh;
  }

  function drawStickers(c, W, H, u, forExport) {
    for (const st of state.stickers) {
      if (!st.text.trim() && forExport) continue;
      c.save();
      if (st === trashing) c.globalAlpha = 0.45;
      c.translate(st.x * W, st.y * H);
      c.rotate(st.r);
      c.scale(st.s, st.s);
      drawOneSticker(c, st, u);
      if (!forExport && tab === 'stickers' && st.id === selectedStickerId) {
        const pad = 16 * u;
        const bw = Math.max(st._w, 60 * u) + pad * 2, bh = Math.max(st._h, 60 * u) + pad * 2;
        c.lineWidth = 4 * u / st.s;
        c.setLineDash([16 * u / st.s, 12 * u / st.s]);
        c.strokeStyle = 'rgba(255,252,0,0.95)';
        c.strokeRect(-bw / 2, -bh / 2, bw, bh);
      }
      c.restore();
    }
  }

  // Vilken sticker ligger under punkten p? (överst först)
  function stickerAt(p) {
    const { w: W, h: H } = F();
    const u = W / 1080;
    for (let i = state.stickers.length - 1; i >= 0; i--) {
      const st = state.stickers[i];
      const dx = p.x - st.x * W, dy = p.y - st.y * H;
      const cos = Math.cos(-st.r), sin = Math.sin(-st.r);
      const lx = (dx * cos - dy * sin) / st.s;
      const ly = (dx * sin + dy * cos) / st.s;
      const pad = 45 * u / st.s;
      const hw = Math.max(st._w || 0, 60 * u) / 2 + pad;
      const hh = Math.max(st._h || 0, 60 * u) / 2 + pad;
      if (Math.abs(lx) <= hw && Math.abs(ly) <= hh) return st;
    }
    return null;
  }

  const selectedSticker = () => state.stickers.find((x) => x.id === selectedStickerId) || null;

  // Statusfält i Android-stil: klocka till vänster, wifi, mobilnät och batteri till höger.
  function drawStatusBar(c, W, u) {
    const inset = F().topInset * u;
    const cy = inset * 0.5;
    c.save();
    c.fillStyle = '#fff';
    c.strokeStyle = '#fff';
    c.shadowColor = 'rgba(0,0,0,0.3)';
    c.shadowBlur = 5 * u;
    c.textBaseline = 'middle';
    c.textAlign = 'left';
    c.font = `500 ${40 * u}px "Roboto", "Google Sans", ${FONT}`;
    c.fillText(state.ui.clock || '', 64 * u, cy + 1 * u);

    let x = W - 56 * u;
    // Batteri (liggande, rundat) med procent till vänster
    const bw = 52 * u, bh = 27 * u;
    const bx = x - bw, by = cy - bh / 2;
    const pct = Math.max(1, Math.min(100, +state.ui.battery || 0)) / 100;
    c.shadowBlur = 0;
    c.globalAlpha = 0.4;
    roundRect(c, bx, by, bw, bh, 8 * u); c.fill();
    roundRect(c, bx + bw + 2 * u, cy - 6 * u, 4 * u, 12 * u, 2 * u); c.fill();
    c.globalAlpha = 1;
    c.save();
    roundRect(c, bx, by, bw, bh, 8 * u); c.clip();
    c.fillStyle = pct <= 0.15 ? '#ff5449' : '#fff';
    c.fillRect(bx, by, bw * pct, bh);
    c.restore();
    c.font = `500 ${33 * u}px "Roboto", "Google Sans", ${FONT}`;
    c.textAlign = 'right';
    c.shadowBlur = 5 * u;
    c.fillText(Math.round(pct * 100) + '%', bx - 12 * u, cy + 1 * u);
    x = bx - 12 * u - c.measureText('100%').width - 20 * u;
    c.shadowBlur = 0;

    // Mobilnät: fylld triangel
    const ss = 34 * u;
    c.beginPath();
    c.moveTo(x, cy - ss / 2);
    c.lineTo(x, cy + ss / 2);
    c.lineTo(x - ss, cy + ss / 2);
    c.closePath();
    c.fill();
    x -= ss + 18 * u;

    // Wifi: fylld solfjäder
    const wr = 34 * u;
    const wx = x - wr * 0.75, wy = cy + ss / 2;
    c.beginPath();
    c.moveTo(wx, wy);
    c.arc(wx, wy, wr, -Math.PI * 0.77, -Math.PI * 0.23);
    c.closePath();
    c.fill();
    c.restore();
  }

  // Svag mörk toning överst så att vit text syns på ljusa bilder
  function drawTopShade(c, W, u, topY) {
    const y0 = topY + 10 * u;
    const g = c.createLinearGradient(0, 0, 0, y0 + 220 * u);
    g.addColorStop(0, 'rgba(0,0,0,0.38)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = g;
    c.fillRect(0, 0, W, y0 + 220 * u);
  }

  function drawHeader(c, W, H, u, topY) {
    const y0 = topY + 10 * u;
    const d = 104 * u;
    const ax = 36 * u, ay = y0;
    drawAvatar(c, ax, ay, d);

    c.save();
    c.fillStyle = '#fff';
    c.shadowColor = 'rgba(0,0,0,0.45)';
    c.shadowBlur = 8 * u;
    c.textAlign = 'left';
    c.textBaseline = 'alphabetic';
    const tx = ax + d + 26 * u;
    c.font = `700 ${44 * u}px ${FONT}`;
    const maxW = W - tx - 140 * u;
    c.fillText(ellipsis(c, state.sender.name || '', maxW), tx, ay + d * 0.47);
    c.font = `500 ${33 * u}px ${FONT}`;
    c.globalAlpha = 0.9;
    c.fillText(ellipsis(c, state.sender.time || '', maxW), tx, ay + d * 0.47 + 46 * u);
    c.globalAlpha = 1;

    // tre prickar uppe till höger
    const dx = W - 70 * u, dy = ay + d / 2;
    for (let i = -1; i <= 1; i++) {
      c.beginPath();
      c.arc(dx + i * 20 * u, dy, 6.5 * u, 0, Math.PI * 2);
      c.fill();
    }
    c.restore();
  }

  function drawAvatar(c, x, y, d) {
    c.save();
    c.beginPath();
    c.arc(x + d / 2, y + d / 2, d / 2, 0, Math.PI * 2);
    c.closePath();
    c.fillStyle = state.sender.color || '#f7c948';
    c.fill();
    c.clip();
    if (avatarImg) {
      const s = Math.max(d / avatarImg.naturalWidth, d / avatarImg.naturalHeight);
      const iw = avatarImg.naturalWidth * s, ih = avatarImg.naturalHeight * s;
      c.drawImage(avatarImg, x + (d - iw) / 2, y + (d - ih) / 2, iw, ih);
    } else {
      const initial = (letters((state.sender.name || '').trim())[0] || '?').toUpperCase();
      c.fillStyle = readableOn(state.sender.color);
      c.font = `700 ${d * 0.46}px ${FONT}`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(initial, x + d / 2, y + d / 2 + d * 0.03);
    }
    c.restore();
  }

  function drawFooter(c, W, H, u) {
    const f = F();
    const rowH = 108 * u;
    const y = H - f.bottomInset * u - rowH - 20 * u;

    const g = c.createLinearGradient(0, y - 160 * u, 0, H);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(0,0,0,0.35)');
    c.fillStyle = g;
    c.fillRect(0, y - 160 * u, W, H - (y - 160 * u));

    c.save();
    // Kameraknapp
    const cx = 36 * u + rowH / 2, cy = y + rowH / 2;
    c.fillStyle = 'rgba(40,40,44,0.55)';
    c.beginPath(); c.arc(cx, cy, rowH / 2, 0, Math.PI * 2); c.fill();
    drawCameraIcon(c, cx, cy, 30 * u);

    // Textfält
    const px = 36 * u + rowH + 18 * u;
    const pw = W - px - 36 * u;
    c.fillStyle = 'rgba(40,40,44,0.55)';
    roundRect(c, px, y, pw, rowH, rowH / 2); c.fill();
    c.fillStyle = 'rgba(255,255,255,0.85)';
    c.font = `500 ${36 * u}px ${FONT}`;
    c.textAlign = 'left';
    c.textBaseline = 'middle';
    c.fillText(ellipsis(c, state.ui.placeholder || '', pw - 200 * u), px + 40 * u, cy + 1 * u);

    // Ikoner i textfältet (smiley + klistermärke)
    drawSmiley(c, px + pw - 130 * u, cy, 24 * u);
    drawSticker(c, px + pw - 60 * u, cy, 24 * u);
    c.restore();
  }

  function drawCameraIcon(c, x, y, s) {
    c.save();
    c.strokeStyle = '#fff';
    c.lineWidth = s * 0.16;
    c.lineJoin = 'round';
    const w = s * 2, h = s * 1.5;
    roundRect(c, x - w / 2, y - h / 2 + s * 0.12, w, h, s * 0.3); c.stroke();
    c.beginPath(); c.moveTo(x - s * 0.4, y - h / 2 + s * 0.12); c.lineTo(x - s * 0.25, y - h / 2 - s * 0.15);
    c.lineTo(x + s * 0.25, y - h / 2 - s * 0.15); c.lineTo(x + s * 0.4, y - h / 2 + s * 0.12); c.stroke();
    c.beginPath(); c.arc(x, y + s * 0.15, s * 0.42, 0, Math.PI * 2); c.stroke();
    c.restore();
  }

  function drawSmiley(c, x, y, r) {
    c.save();
    c.strokeStyle = '#fff';
    c.fillStyle = '#fff';
    c.lineWidth = r * 0.16;
    c.lineCap = 'round';
    c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.stroke();
    c.beginPath(); c.arc(x - r * 0.35, y - r * 0.25, r * 0.12, 0, Math.PI * 2); c.fill();
    c.beginPath(); c.arc(x + r * 0.35, y - r * 0.25, r * 0.12, 0, Math.PI * 2); c.fill();
    c.beginPath(); c.arc(x, y + r * 0.05, r * 0.5, Math.PI * 0.15, Math.PI * 0.85); c.stroke();
    c.restore();
  }

  function drawSticker(c, x, y, r) {
    c.save();
    c.strokeStyle = '#fff';
    c.lineWidth = r * 0.16;
    c.lineJoin = 'round';
    const s = r;
    c.beginPath();
    c.moveTo(x - s, y - s + s * 0.3);
    c.quadraticCurveTo(x - s, y - s, x - s + s * 0.3, y - s);
    c.lineTo(x + s - s * 0.3, y - s);
    c.quadraticCurveTo(x + s, y - s, x + s, y - s + s * 0.3);
    c.lineTo(x + s, y + s * 0.15);
    c.lineTo(x + s * 0.15, y + s);
    c.lineTo(x - s + s * 0.3, y + s);
    c.quadraticCurveTo(x - s, y + s, x - s, y + s - s * 0.3);
    c.closePath();
    c.stroke();
    c.beginPath();
    c.moveTo(x + s, y + s * 0.15);
    c.lineTo(x + s * 0.3, y + s * 0.15);
    c.quadraticCurveTo(x + s * 0.15, y + s * 0.15, x + s * 0.15, y + s * 0.3);
    c.lineTo(x + s * 0.15, y + s);
    c.stroke();
    c.restore();
  }

  function roundRect(c, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  function ellipsis(c, text, maxW) {
    if (c.measureText(text).width <= maxW) return text;
    const t = letters(text);
    while (t.length > 1 && c.measureText(t.join('') + '…').width > maxW) t.pop();
    return t.join('') + '…';
  }

  function readableOn(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return '#111';
    const n = parseInt(m[1], 16);
    const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? '#111' : '#fff';
  }

  // ---------- Bild: placering ----------
  function fitImage(mode) {
    if (!img) return;
    const { w: W, h: H } = F();
    const iw = img.naturalWidth, ih = img.naturalHeight;
    // ta hänsyn till nuvarande rotation om den är 90/270 grader
    const r = imgT ? imgT.r : 0;
    const cos = Math.abs(Math.cos(r)), sin = Math.abs(Math.sin(r));
    const bw = iw * cos + ih * sin, bh = iw * sin + ih * cos;
    const s = mode === 'contain' ? Math.min(W / bw, H / bh) : Math.max(W / bw, H / bh);
    imgT = { x: W / 2, y: H / 2, s, r };
    requestDraw();
  }

  function loadImageFile(file, cb) {
    if (!file) return;
    if (file.type && !file.type.startsWith('image/')) {
      alert('Filen verkar inte vara en bild. Välj en JPG, PNG eller HEIC.');
      return;
    }
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = async () => {
      // Mobilfoton kan vara enorma (50 MP). Chrome på Android kan rita så stora
      // bilder fel, så vi skalar ner bilden till max 4096 px innan den används.
      let out = im;
      const w0 = im.naturalWidth, h0 = im.naturalHeight;
      const ratio = w0 / h0;
      const k = Math.min(1, MAX_SIDE / Math.max(w0, h0));
      const tw = Math.max(1, Math.round(w0 * k)), th = Math.max(1, Math.round(h0 * k));
      const ok = (b) => b && Math.abs(b.width / b.height - ratio) < 0.01;
      if (window.createImageBitmap) {
        try {
          const opts = (w, h) => ({ imageOrientation: 'from-image', resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
          let bmp = await createImageBitmap(file, opts(tw, th));
          if (!ok(bmp)) { bmp.close(); bmp = await createImageBitmap(file, opts(th, tw)); }
          if (ok(bmp)) out = bmp; else bmp.close();
        } catch (e) { /* använd originalbilden */ }
      }
      if (out === im && k < 1) {
        // reserv: skala ner med en vanlig canvas
        try {
          const cv = document.createElement('canvas');
          cv.width = tw; cv.height = th;
          cv.getContext('2d').drawImage(im, 0, 0, tw, th);
          out = cv;
        } catch (e) { /* använd originalbilden */ }
      }
      if (out !== im) { out.naturalWidth = out.width; out.naturalHeight = out.height; }
      URL.revokeObjectURL(url);
      cb(out);
    };
    im.onerror = () => { URL.revokeObjectURL(url); alert('Kunde inte läsa bilden. Prova en annan bild (JPG eller PNG).'); };
    im.src = url;
  }

  // ---------- Pekgester ----------
  // Ett finger börjar flytta först när det rört sig en bit. Innan dess kan det vara ett tryck,
  // eller första fingret i ett nyp, och då ska inget annat hinna markeras eller flyttas.
  const DRAG_START = 7;   // skärmpixlar
  const SNAP = 6;         // skärmpixlar från mitten
  const SNAP_ANGLE = 4 * Math.PI / 180;
  const TRASH = { x: 0.5, y: 0.92, r: 38 }; // samma läge som #trash i style.css

  const pointers = new Map();
  let gesture = null;
  let tapCandidate = null;
  let before = null;      // ögonblicksbild från när första fingret sattes ner, för Ångra
  let trashing = null;    // sticker som hålls över papperskorgen

  function toCanvas(e) {
    const rect = canvas.getBoundingClientRect();
    const { w: W, h: H } = F();
    return {
      x: (e.clientX - rect.left) * (W / rect.width),
      y: (e.clientY - rect.top) * (H / rect.height),
      cx: e.clientX, cy: e.clientY,
    };
  }
  const pxToCanvas = () => F().w / (canvas.getBoundingClientRect().width || 1);

  function barAt(p) {
    // sök uppifrån (sist ritad = överst)
    for (let i = state.bars.length - 1; i >= 0; i--) {
      const b = state.bars[i];
      if (b._box && p.y >= b._box.top - 20 && p.y <= b._box.bottom + 20) return b;
    }
    return null;
  }

  const nearCenter = (v, size) => Math.abs(v - size / 2) <= SNAP * pxToCanvas();
  const nearStraight = (r) => { const q = Math.PI / 2; return Math.abs(r - Math.round(r / q) * q) <= SNAP_ANGLE; };
  const straight = (r) => { const q = Math.PI / 2; return nearStraight(r) ? Math.round(r / q) * q : r; };

  // Visar hjälplinjer och vibrerar till när något precis har fastnat
  function setSnap(now) {
    const was = gesture.snap;
    if (was && ((now.x && !was.x) || (now.y && !was.y) || (now.r && !was.r))) buzz();
    gesture.snap = now;
    guides = now;
  }

  function twoFingers([a, b]) {
    return {
      m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      d: Math.hypot(b.x - a.x, b.y - a.y) || 1,
      a: Math.atan2(b.y - a.y, b.x - a.x),
    };
  }

  // continued = ett finger är kvar efter ett nyp
  function beginGesture(continued = false) {
    const pts = [...pointers.values()];
    const prev = gesture;
    gesture = null;
    guides = null;
    if (!pts.length) return;
    const { w: W, h: H } = F();
    const one = pts.length === 1;

    if (tab === 'image' && img && imgT) {
      gesture = one
        ? { type: 'pan', p0: pts[0], t0: { ...imgT }, live: continued }
        : { type: 'pinch', t0: { ...imgT }, f0: twoFingers(pts), live: true };
    } else if (tab === 'stickers') {
      if (one) {
        const hit = continued ? null : stickerAt(pts[0]);
        // inget under fingret? flytta den valda stickern ändå
        const st = hit || selectedSticker();
        if (st) gesture = { type: 'st-pan', st, hit: !!hit, p0: pts[0], x0: st.x * W, y0: st.y * H, live: continued, t: Date.now(), selBefore: selectedStickerId };
      } else {
        // Hann första fingret börja dra i en annan sticker innan andra fingret kom ner? Backa det.
        if (prev && prev.type === 'st-pan' && prev.live && prev.selBefore && prev.selBefore !== prev.st.id && Date.now() - prev.t < 350) {
          prev.st.x = prev.x0 / W; prev.st.y = prev.y0 / H;
          selectSticker(prev.selBefore);
        }
        const f0 = twoFingers(pts);
        // två fingrar gäller alltid den valda stickern (annars den som ligger under fingrarna)
        const st = selectedSticker() || stickerAt(f0.m) || stickerAt(pts[0]) || stickerAt(pts[1]);
        if (st) {
          if (st.id !== selectedStickerId) selectSticker(st.id);
          gesture = { type: 'st-pinch', st, f0, t0: { x: st.x * W, y: st.y * H, s: st.s, r: st.r }, live: true };
        }
      }
    } else if (tab === 'text' && one) {
      const bar = (continued ? null : barAt(pts[0])) || state.bars.find((b) => b.id === selectedBarId);
      if (bar) gesture = { type: 'bar', bar, p0: pts[0], y0: bar.y, live: false };
    }
  }

  // Fingret har rört sig så långt att det är en dragning
  function startDrag(p) {
    gesture.live = true;
    gesture.p0 = p; // räkna härifrån, så att inget hoppar till
    if (gesture.type === 'st-pan' && gesture.st.id !== selectedStickerId) {
      blurField();
      selectSticker(gesture.st.id);
    } else if (gesture.type === 'bar' && gesture.bar.id !== selectedBarId) {
      blurField();
      selectedBarId = gesture.bar.id;
      renderBarList();
    }
  }

  function updateGesture() {
    if (!gesture) return;
    const pts = [...pointers.values()];
    const p = pts[0];
    const { w: W, h: H } = F();
    const g = gesture;
    if (!g.live) {
      if (Math.hypot(p.cx - g.p0.cx, p.cy - g.p0.cy) < DRAG_START) return;
      startDrag(p);
    }
    g.moved = true;

    if (g.type === 'pan') {
      const x = g.t0.x + (p.x - g.p0.x), y = g.t0.y + (p.y - g.p0.y);
      const sx = nearCenter(x, W), sy = nearCenter(y, H);
      if (!g.snap) g.snap = { x: nearCenter(g.t0.x, W), y: nearCenter(g.t0.y, H) };
      setSnap({ x: sx, y: sy });
      imgT.x = sx ? W / 2 : x;
      imgT.y = sy ? H / 2 : y;
    } else if (g.type === 'pinch' && pts.length >= 2) {
      const f = twoFingers(pts);
      const t0 = g.t0;
      const k = f.d / g.f0.d;
      const r = straight(t0.r + f.a - g.f0.a);
      const da = r - t0.r;
      // punkten under fingrarna ska följa med fingrarna
      const vx = t0.x - g.f0.m.x, vy = t0.y - g.f0.m.y;
      const cos = Math.cos(da), sin = Math.sin(da);
      imgT.x = f.m.x + k * (vx * cos - vy * sin);
      imgT.y = f.m.y + k * (vx * sin + vy * cos);
      imgT.s = Math.max(0.01, t0.s * k);
      imgT.r = r;
      if (!g.snap) g.snap = { r: nearStraight(t0.r) };
      setSnap({ r: nearStraight(r) ? { x: W / 2, y: H / 2 } : null });
    } else if (g.type === 'st-pan') {
      const x = g.x0 + p.x - g.p0.x, y = g.y0 + p.y - g.p0.y;
      const sx = nearCenter(x, W), sy = nearCenter(y, H);
      if (!g.snap) g.snap = { x: nearCenter(g.x0, W), y: nearCenter(g.y0, H) };
      setSnap({ x: sx, y: sy });
      g.st.x = sx ? 0.5 : clamp(x / W, -0.2, 1.2);
      g.st.y = sy ? 0.5 : clamp(y / H, -0.2, 1.2);
      // Papperskorgen: fingret bestämmer om det håller i stickern, annars stickerns mitt
      const q = g.hit ? p : { x: g.st.x * W, y: g.st.y * H };
      const over = Math.hypot(q.x - TRASH.x * W, q.y - TRASH.y * H) <= TRASH.r * pxToCanvas();
      if (over && !trashing) buzz();
      trashing = over ? g.st : null;
      trash.classList.add('show');
      trash.classList.toggle('over', over);
    } else if (g.type === 'st-pinch' && pts.length >= 2) {
      const f = twoFingers(pts);
      const t0 = g.t0;
      // Stickern växer och roterar kring sin egen mitt och följer med när fingrarna flyttas,
      // så det spelar ingen roll var på skärmen man nyper.
      g.st.x = clamp((t0.x + f.m.x - g.f0.m.x) / W, -0.2, 1.2);
      g.st.y = clamp((t0.y + f.m.y - g.f0.m.y) / H, -0.2, 1.2);
      g.st.s = clamp(t0.s * f.d / g.f0.d, 0.15, 12);
      g.st.r = straight(t0.r + f.a - g.f0.a);
      if (!g.snap) g.snap = { r: nearStraight(t0.r) };
      setSnap({ r: nearStraight(g.st.r) ? { x: g.st.x * W, y: g.st.y * H } : null });
    } else if (g.type === 'bar') {
      g.bar.y = clamp(g.y0 + (p.y - g.p0.y) / H, 0.03, 0.97);
    }
    requestDraw();
  }

  function hideTrash() {
    trashing = null;
    trash.classList.remove('show', 'over');
  }
  function cancelGesture() {
    pointers.clear();
    gesture = null;
    guides = null;
    liveStroke = null;
    before = null;
    hideTrash();
  }

  // ---------- Rita med fingret ----------
  function penDown(e, p) {
    if (pointers.size > 1) {
      // Ett andra finger direkt efter det första: det var ett nyp, inte ett streck
      if (liveStroke && Date.now() - liveStroke.t < 250) { liveStroke = null; requestDraw(); }
      return;
    }
    const { w: W, h: H } = F();
    liveStroke = { color: state.pen.color, size: state.pen.size, pts: [[p.x / W, p.y / H]], pid: e.pointerId, t: Date.now() };
    requestDraw();
  }
  function penMove(e) {
    if (!liveStroke || liveStroke.pid !== e.pointerId) return;
    const { w: W, h: H } = F();
    const steps = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    (steps.length ? steps : [e]).forEach((ev) => {
      const p = toCanvas(ev);
      const last = liveStroke.pts[liveStroke.pts.length - 1];
      if (Math.hypot(p.x - last[0] * W, p.y - last[1] * H) >= 3) liveStroke.pts.push([p.x / W, p.y / H]);
    });
    requestDraw();
  }
  function penUp(e) {
    if (!liveStroke || liveStroke.pid !== e.pointerId) return;
    const { color, size, pts } = liveStroke;
    liveStroke = null;
    if (pts.some(([x, y]) => x >= 0 && x <= 1 && y >= 0 && y <= 1)) {
      checkpoint();
      strokes.push({ color, size, pts });
      inkDirty = true;
    }
    requestDraw();
  }

  // Gester fungerar i alla redigeringsflikar, även när menyn är nere.
  const gesturesActive = () => menuOpen || tab === 'stickers' || tab === 'text' || tab === 'image' || tab === 'draw';

  // Lyssna på hela ytan runt bilden, så att fingrarna får mer plats
  stage.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const p = toCanvas(e);
    if (pointers.size === 0) tapCandidate = { cx: p.cx, cy: p.cy, p };
    else tapCandidate = null;
    if (!gesturesActive()) return;
    try { stage.setPointerCapture(e.pointerId); } catch (_) {}
    if (pointers.size === 0) before = snapshot();
    pointers.set(e.pointerId, p);
    if (tab === 'draw') { penDown(e, p); return; }
    if (pointers.size > 1) hideTrash();
    if (gesture && gesture.moved) before.moved = true;
    beginGesture();
  });

  stage.addEventListener('pointermove', (e) => {
    const p = toCanvas(e);
    if (tapCandidate && Math.hypot(p.cx - tapCandidate.cx, p.cy - tapCandidate.cy) > DRAG_START) tapCandidate = null;
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, p);
    if (tab === 'draw') penMove(e); else updateGesture();
  });

  function endPointer(e) {
    if (pointers.delete(e.pointerId)) {
      if (tab === 'draw') penUp(e);
      else {
        if (gesture && gesture.moved && before) before.moved = true;
        const drop = e.type === 'pointerup' && trashing;
        const continued = !!gesture && gesture.type.endsWith('pinch');
        hideTrash();
        beginGesture(continued); // fortsätt smidigt med kvarvarande finger
        if (!pointers.size && before && before.moved) {
          delete before.moved;
          lastKey = null;
          pushUndo(before);
          if (drop) { removeSticker(drop); showHint('Borttagen · ångra med ↶'); }
          persist();
        }
        requestDraw();
      }
    }
    if (e.type === 'pointerup' && tapCandidate && pointers.size === 0) handleTap(tapCandidate.p);
    if (pointers.size === 0) { tapCandidate = null; before = null; }
  }
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);

  function handleTap(p) {
    if (tab === 'stickers') {
      const st = stickerAt(p);
      if (!st) {
        // tom yta: avmarkera (eller öppna menyn om inget var markerat)
        if (selectedStickerId) { blurField(); selectSticker(null); }
        else if (!menuOpen) setMenu(true);
        return;
      }
      if (st.id !== selectedStickerId) {
        blurField();
        selectSticker(st.id);
        $('.panels').scrollTop = 0;
        return;
      }
      // tryck på en redan vald text-sticker: redigera texten
      if (st.kind === 'text') {
        if (!menuOpen) setMenu(true);
        const ta = $('#stText');
        if (ta) { ta.focus(); ta.select(); }
      }
      return;
    }
    if (tab === 'text') {
      const bar = barAt(p);
      if (!bar) {
        if (selectedBarId) { selectedBarId = null; renderBarList(); requestDraw(); }
        else if (!menuOpen) setMenu(true);
        return;
      }
      const wasSelected = bar.id === selectedBarId;
      selectedBarId = bar.id;
      renderBarList();
      requestDraw();
      if (menuOpen || wasSelected) {
        if (!menuOpen) setMenu(true);
        const ta = document.querySelector(`.bar-item[data-id="${bar.id}"] textarea`);
        if (ta) { ta.focus(); ta.scrollIntoView({ block: 'nearest' }); }
      }
      return;
    }
    if (tab === 'draw') return;
    if (!img && tab === 'image') { $('#imageInput').click(); return; }
    if (!menuOpen) setMenu(true);
  }

  // Mushjul på dator: zooma (håll Shift för att rotera)
  canvas.addEventListener('wheel', (e) => {
    if (tab !== 'image' || !img || !imgT) return;
    e.preventDefault();
    checkpoint('wheel');
    const p = toCanvas(e);
    if (e.shiftKey) {
      const da = (e.deltaY || e.deltaX) * 0.003;
      const vx = imgT.x - p.x, vy = imgT.y - p.y;
      const cos = Math.cos(da), sin = Math.sin(da);
      imgT.x = p.x + vx * cos - vy * sin;
      imgT.y = p.y + vx * sin + vy * cos;
      imgT.r += da;
    } else {
      const k = Math.exp(-e.deltaY * 0.0015);
      imgT.x = p.x + (imgT.x - p.x) * k;
      imgT.y = p.y + (imgT.y - p.y) * k;
      imgT.s *= k;
    }
    requestDraw();
  }, { passive: false });

  // Förhindra att Safari zoomar hela sidan vid nyp
  document.addEventListener('gesturestart', (e) => e.preventDefault());

  // ---------- Tips-bubbla ----------
  let hintTimer = null;
  function showHint(text) {
    hint.textContent = text;
    hint.classList.add('show');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => hint.classList.remove('show'), 2600);
  }

  // ---------- Meny & flikar ----------
  function setTab(t) {
    tab = t;
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
    document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.dataset.panel === t));
    if (t === 'image' && img) showHint('1 finger: flytta · 2 fingrar: zooma & rotera');
    if (t === 'text') showHint('Dra textraderna upp eller ner');
    if (t === 'stickers' && state.stickers.length) showHint('1 finger: flytta · 2 fingrar: storlek & rotera');
    if (t === 'draw') showHint('Rita med ett finger');
    $('.panels').scrollTop = 0;
    document.querySelectorAll('.panel.active textarea').forEach(autoGrow);
    requestDraw();
    requestAnimationFrame(layoutFrame);
  }
  document.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => setTab(b.dataset.tab)));

  function setMenu(open) {
    menuOpen = open;
    $('#sheet').classList.toggle('open', open);
    $('#toggleLabel').textContent = open ? 'Dölj meny' : 'Visa meny';
    cancelGesture();
    requestAnimationFrame(layoutFrame);
    requestDraw();
  }
  $('#toggleMenu').addEventListener('click', () => {
    setMenu(!menuOpen);
    if (!menuOpen && tab === 'stickers' && selectedStickerId) showHint('Dra för att flytta · nyp för storlek & rotation · släpp på 🗑️ för att ta bort');
    else if (!menuOpen && tab === 'text' && selectedBarId) showHint('Dra för att flytta textraden');
    else if (!menuOpen && tab === 'draw') showHint('Rita med ett finger');
    else if (!menuOpen && tab === 'image' && img) showHint('1 finger: flytta · 2 fingrar: flytta, zooma & rotera');
  });

  // ---------- Bild-fliken ----------
  let imageJob = 0;
  function setMainImage(file) {
    const job = ++imageJob;
    loadImageFile(file, (im) => {
      if (job !== imageJob) { if (im.close) im.close(); return; } // en nyare bild har valts
      // spara minne: det går att ångra till förra bilden, men inte längre bak än så
      const older = undoStack.findLastIndex((h) => h.img && h.img !== img);
      undoStack = undoStack.slice(older + 1);
      checkpoint();
      bitmaps.add(im);
      img = im;
      imgT = null;
      fitImage('cover');
      historyChanged();
      setTab('image');
    });
  }
  ['#imageInput'].forEach((sel) => {
    $(sel).addEventListener('change', (e) => {
      setMainImage(e.target.files && e.target.files[0]);
      e.target.value = '';
    });
  });

  // Bild som delats till appen från en annan app (Android: Dela → Snap Mockup)
  async function receiveSharedImage() {
    if (!/[?&]shared=1/.test(location.search) || !('caches' in window)) return;
    try {
      const c = await caches.open('snapmockup-shared');
      const res = await c.match('shared-image');
      if (res) {
        setMainImage(await res.blob());
        await c.delete('shared-image');
      }
    } catch (err) { /* ignorera */ }
    history.replaceState(null, '', location.pathname);
  }

  window.addEventListener('paste', (e) => {
    const t = e.target;
    if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT')) return;
    const f = [...(e.clipboardData ? e.clipboardData.files : [])].find((x) => x.type.startsWith('image/'));
    if (f) { e.preventDefault(); setMainImage(f); }
  });

  $('#fitCover').addEventListener('click', () => { if (img) { checkpoint(); fitImage('cover'); } });
  $('#fitContain').addEventListener('click', () => { if (img) { checkpoint(); fitImage('contain'); } });
  const rotateBy = (deg) => {
    if (!imgT) return;
    checkpoint();
    imgT.r += deg * Math.PI / 180;
    requestDraw();
  };
  $('#rotLeft').addEventListener('click', () => rotateBy(-90));
  $('#rotRight').addEventListener('click', () => rotateBy(90));
  $('#straighten').addEventListener('click', () => {
    if (!imgT) return;
    checkpoint();
    const q = Math.PI / 2;
    imgT.r = Math.round(imgT.r / q) * q;
    requestDraw();
  });
  $('#formatSelect').addEventListener('change', (e) => {
    checkpoint();
    const { w: oW, h: oH } = F();
    state.format = e.target.value;
    const { w: W, h: H } = F();
    if (imgT) { imgT.x *= W / oW; imgT.y *= H / oH; imgT.s *= W / oW; }
    setupCanvasSize();
    persist();
    requestDraw();
  });

  // ---------- Text-fliken ----------
  function renderBarList() {
    const list = $('#barList');
    // behåll fokus om användaren skriver
    const active = document.activeElement;
    const activeId = active && active.closest && active.closest('.bar-item') ? +active.closest('.bar-item').dataset.id : null;
    const existing = new Map([...list.children].map(el => [+el.dataset.id, el]));
    const ids = new Set(state.bars.map(b => b.id));
    existing.forEach((el, id) => { if (!ids.has(id)) el.remove(); });

    state.bars.forEach((bar, i) => {
      let el = existing.get(bar.id);
      if (!el) {
        el = document.createElement('div');
        el.className = 'bar-item';
        el.dataset.id = bar.id;
        const ta = document.createElement('textarea');
        ta.rows = 1;
        ta.placeholder = BAR_HINT;
        ta.addEventListener('input', () => {
          const b = state.bars.find((x) => x.id === bar.id);
          if (!b) return;
          checkpoint('bar' + b.id);
          b.text = ta.value;
          autoGrow(ta);
          persist();
          requestDraw();
        });
        ta.addEventListener('focus', () => {
          selectedBarId = bar.id;
          list.querySelectorAll('.bar-item').forEach(x => x.classList.toggle('selected', +x.dataset.id === bar.id));
          requestDraw();
        });
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'btn icon danger';
        del.textContent = '🗑️';
        del.title = 'Ta bort textrad';
        del.addEventListener('click', () => {
          checkpoint();
          state.bars = state.bars.filter(b => b.id !== bar.id);
          if (selectedBarId === bar.id) selectedBarId = null;
          renderBarList();
          persist();
          requestDraw();
        });
        el.append(ta, del);
      }
      const ta = el.querySelector('textarea');
      if (ta.value !== bar.text && bar.id !== activeId) ta.value = bar.text;
      el.classList.toggle('selected', bar.id === selectedBarId);
      list.appendChild(el); // rätt ordning
      autoGrow(ta);
    });
  }

  function autoGrow(ta) {
    if (!ta.offsetParent) return; // syns inte just nu, mäts när fliken öppnas
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight + 2, 160) + 'px';
  }

  $('#addBar').addEventListener('click', () => {
    // placera nya raden där det finns plats
    const used = state.bars.map(b => b.y);
    const candidates = [0.62, 0.45, 0.75, 0.3, 0.85, 0.2];
    const y = candidates.find(c => used.every(u => Math.abs(u - c) > 0.08)) ?? 0.5;
    const bar = newBar('', y);
    checkpoint();
    state.bars.push(bar);
    selectedBarId = bar.id;
    renderBarList();
    persist();
    requestDraw();
    const ta = document.querySelector(`.bar-item[data-id="${bar.id}"] textarea`);
    if (ta) ta.focus();
  });

  $('#textSize').addEventListener('input', (e) => {
    checkpoint('textSize');
    state.textSize = +e.target.value;
    persist();
    requestDraw();
  });

  // ---------- Stickers-fliken ----------
  const EMOJIS = ('😂 🤣 😭 😍 🥰 😘 😎 🤩 😳 🥺 😱 🤯 😡 🤬 😴 🤤 ' +
    '🙄 😏 🤔 🫠 😬 🤡 💀 👻 👀 🙈 🙏 👍 👎 👏 🙌 💪 ' +
    '✌️ 🤞 🫶 ❤️ 🧡 💛 💚 💙 💜 🖤 💔 💯 🔥 ✨ ⭐ 🌟 ' +
    '💥 💫 🎉 🎂 🍕 🍔 🍟 🍦 🍻 ☕ 🐶 🐱 🦄 🌈 ☀️ 🌙 ' +
    '❄️ 🌸 🌹 ⚽ 🎮 🎵 📸 💸 🚗 ✈️ 🏖️ 🏠 ‼️ ❓ ✅ ❌').split(' ').filter(Boolean);
  const COLORS = ['#ffffff', '#000000', '#fffc00', '#ff9500', '#ff3b30', '#ff2d92', '#af52de', '#0a84ff', '#32d7ff', '#34c759'];

  function selectSticker(id) {
    selectedStickerId = id;
    renderStickerPanel();
    requestDraw();
  }

  function addSticker(props) {
    checkpoint();
    const n = state.stickers.length;
    const st = cleanSticker({
      x: 0.5 + ((n % 3) - 1) * 0.12, y: 0.42 + ((n % 4) - 1.5) * 0.06,
      s: 1, r: 0, font: 'sans', color: '#ffffff', style: 'outline', ...props,
    });
    state.stickers.push(st);
    if (tab !== 'stickers') setTab('stickers');
    selectSticker(st.id);
    persist();
    return st;
  }

  function renderStickerPanel() {
    const st = selectedSticker();
    const ed = $('#stEditor');
    ed.hidden = !st;
    if (!st) return;
    const isText = st.kind === 'text';
    $('#stTextOnly').hidden = !isText;
    const ta = $('#stText');
    ta.hidden = !isText;
    $('#stEmoji').hidden = isText;
    $('#stEmoji').textContent = isText ? '' : st.text;
    if (!isText) return;
    // skriv inte över medan man skriver i samma sticker, men byt alltid när en annan väljs
    if (document.activeElement !== ta || ta.dataset.id !== String(st.id)) ta.value = st.text;
    ta.dataset.id = st.id;
    autoGrow(ta);
    document.querySelectorAll('#stFonts .chip').forEach((b) => b.classList.toggle('active', b.dataset.id === st.font));
    document.querySelectorAll('#stStyles .chip').forEach((b) => b.classList.toggle('active', b.dataset.id === st.style));
    document.querySelectorAll('#stColors .swatch').forEach((b) => b.classList.toggle('active', b.dataset.color.toLowerCase() === st.color.toLowerCase()));
    $('#stColorCustom').value = st.color;
  }

  function changeSelected(fn, key) {
    const st = selectedSticker();
    if (!st) return;
    checkpoint(key && key + st.id);
    fn(st);
    persist();
    renderStickerPanel();
    requestDraw();
  }

  // Bygg knapparna en gång
  (function buildStickerUI() {
    const grid = $('#emojiGrid');
    EMOJIS.forEach((e) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = e;
      b.addEventListener('click', () => addSticker({ kind: 'emoji', text: e }));
      grid.appendChild(b);
    });

    const fonts = $('#stFonts');
    STICKER_FONTS.forEach((f) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.dataset.id = f.id;
      b.textContent = f.label;
      b.style.fontFamily = f.family;
      b.style.fontWeight = f.weight;
      b.style.fontStyle = f.style;
      b.addEventListener('click', () => changeSelected((st) => { st.font = f.id; }));
      fonts.appendChild(b);
    });

    const styles = $('#stStyles');
    STICKER_STYLES.forEach((x) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.dataset.id = x.id;
      b.textContent = x.label;
      b.addEventListener('click', () => changeSelected((st) => { st.style = x.id; }));
      styles.appendChild(b);
    });

    colorRow($('#stColors'), 'stColorCustom', (col) => changeSelected((st) => { st.color = col; }, 'color'));
  })();

  // Rad med färgprickar och en egen färgväljare sist
  function colorRow(box, customId, pick) {
    COLORS.forEach((col) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'swatch';
      b.dataset.color = col;
      b.style.background = col;
      b.setAttribute('aria-label', 'Färg ' + col);
      b.addEventListener('click', () => pick(col));
      box.appendChild(b);
    });
    const custom = document.createElement('input');
    custom.type = 'color';
    custom.id = customId;
    custom.setAttribute('aria-label', 'Egen färg');
    custom.addEventListener('input', () => pick(custom.value));
    box.appendChild(custom);
  }

  $('#addTextSticker').addEventListener('click', () => {
    addSticker({ kind: 'text', text: 'Text' });
    const ta = $('#stText');
    ta.focus();
    ta.select();
  });
  $('#stText').addEventListener('input', (e) => {
    const st = selectedSticker();
    if (!st) return;
    checkpoint('sticker' + st.id);
    st.text = e.target.value;
    autoGrow(e.target);
    persist();
    requestDraw();
  });
  $('#emojiAdd').addEventListener('click', () => {
    const v = $('#emojiInput').value.trim();
    if (!v) return;
    addSticker({ kind: 'emoji', text: v });
    $('#emojiInput').value = '';
  });
  $('#emojiInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#emojiAdd').click(); });
  $('#stDup').addEventListener('click', () => {
    const st = selectedSticker();
    if (st) addSticker({ ...st, x: st.x + 0.05, y: st.y + 0.04 });
  });
  $('#stFront').addEventListener('click', () => {
    const st = selectedSticker();
    if (!st) return;
    checkpoint();
    state.stickers = state.stickers.filter((x) => x !== st).concat(st);
    persist();
    requestDraw();
  });
  $('#stDel').addEventListener('click', () => {
    const st = selectedSticker();
    if (!st) return;
    checkpoint();
    removeSticker(st);
  });
  function removeSticker(st) {
    state.stickers = state.stickers.filter((x) => x !== st);
    persist();
    if (selectedStickerId === st.id) selectSticker(null);
    requestDraw();
  }

  // ---------- Rita-fliken ----------
  function showPenDot() {
    const { color, size } = state.pen;
    const px = Math.max(2, size / 1080 * frame.clientWidth) + 'px'; // samma tjocklek som i förhandsvisningen
    Object.assign($('#penDot').style, { width: px, height: px, background: color });
    document.querySelectorAll('#penColors .swatch').forEach((b) => b.classList.toggle('active', b.dataset.color === color));
  }
  colorRow($('#penColors'), 'penColorCustom', (col) => { state.pen.color = col; persist(); showPenDot(); });
  $('#penSize').addEventListener('input', (e) => { state.pen.size = +e.target.value; persist(); showPenDot(); });
  $('#clearDrawing').addEventListener('click', () => {
    if (!strokes.length) return;
    checkpoint();
    strokes = [];
    inkDirty = true;
    requestDraw();
  });

  // ---------- Avsändare-fliken ----------
  const FIELDS = [
    ['#senderName', 'sender', 'name'], ['#senderTime', 'sender', 'time'], ['#avatarColor', 'sender', 'color'],
    ['#clock', 'ui', 'clock'], ['#battery', 'ui', 'battery'], ['#placeholder', 'ui', 'placeholder'],
    ['#showStatus', 'ui', 'status'], ['#showTop', 'ui', 'top'], ['#showBottom', 'ui', 'bottom'],
  ];
  FIELDS.forEach(([sel, group, key]) => {
    const el = $(sel);
    const prop = el.type === 'checkbox' ? 'checked' : 'value';
    el.addEventListener('input', () => {
      checkpoint(sel);
      state[group][key] = el[prop];
      persist();
      requestDraw();
      drawAvatarPreview();
    });
  });
  // Fyller i alla fält från det som gäller just nu (vid start och efter Ångra)
  function syncFields() {
    FIELDS.forEach(([sel, group, key]) => {
      const el = $(sel);
      el[el.type === 'checkbox' ? 'checked' : 'value'] = state[group][key];
    });
    $('#formatSelect').value = state.format;
    $('#textSize').value = state.textSize;
    $('#penSize').value = state.pen.size;
    $('#penColorCustom').value = state.pen.color;
    showPenDot();
  }

  function drawAvatarPreview() {
    const c = $('#avatarPreview').getContext('2d');
    c.clearRect(0, 0, 120, 120);
    drawAvatar(c, 0, 0, 120);
  }

  $('#avatarInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    loadImageFile(file, (im) => {
      // skala ner så den får plats att sparas lokalt
      const size = 256;
      const cv = document.createElement('canvas');
      cv.width = cv.height = size;
      const c = cv.getContext('2d');
      const s = Math.max(size / im.naturalWidth, size / im.naturalHeight);
      const w = im.naturalWidth * s, h = im.naturalHeight * s;
      c.drawImage(im, (size - w) / 2, (size - h) / 2, w, h);
      if (im.close) im.close();
      checkpoint();
      state.sender.avatar = cv.toDataURL('image/jpeg', 0.88);
      loadAvatar();
      persist();
    });
    e.target.value = '';
  });
  $('#avatarClear').addEventListener('click', () => {
    if (!state.sender.avatar) return;
    checkpoint();
    state.sender.avatar = null;
    loadAvatar();
    persist();
  });

  // ---------- Spara-fliken ----------
  function exportBlob() {
    return new Promise((resolve) => {
      const { w, h } = F();
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      render(cv.getContext('2d'), true);
      cv.toBlob((b) => resolve(b), 'image/png');
    });
  }
  const fileName = () => {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `snap-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.png`;
  };

  // I Android-appen (APK) finns en brygga till telefonen
  const native = window.SnapAndroid || null;
  if (native) document.documentElement.classList.add('native');

  function exportBase64() {
    const { w, h } = F();
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    render(cv.getContext('2d'), true);
    return cv.toDataURL('image/png').split(',')[1];
  }

  // Tar emot en bild som delats till Android-appen
  window.snapLoadImageUrl = (url) => {
    fetch(url).then((r) => r.blob()).then((b) => setMainImage(b)).catch(() => {});
  };

  async function download() {
    if (native) { native.saveImage(exportBase64()); return; }
    const blob = await exportBlob();
    if (!blob) return alert('Kunde inte skapa bilden.');
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName();
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  $('#downloadBtn').addEventListener('click', download);
  $('#shareBtn').addEventListener('click', async () => {
    if (native) { native.shareImage(exportBase64()); return; }
    const blob = await exportBlob();
    if (!blob) return alert('Kunde inte skapa bilden.');
    const file = new File([blob], fileName(), { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file] }); }
      catch (err) { if (err && err.name !== 'AbortError') download(); }
    } else {
      download();
    }
  });

  $('#resetAll').addEventListener('click', () => {
    if (!confirm('Vill du rensa allt och börja om?')) return;
    resetting = true; // så att inget sparas igen när sidan laddas om
    try { localStorage.removeItem(STORE_KEY); } catch (_) {}
    location.reload();
  });

  // ---------- Start ----------
  restore();
  restoreWork();
  persist(); // rensar bort texter och stickers som äldre versioner sparat

  $('#version').textContent = self.APP_VERSION;
  syncFields();

  renderBarList();
  renderStickerPanel();
  drawAvatarPreview();
  setupCanvasSize();
  receiveSharedImage();
  requestDraw();

  new ResizeObserver(() => layoutFrame()).observe(stage);
  window.addEventListener('resize', layoutFrame);

  // När tangentbordet är uppe göms flikarna (se style.css)
  const typing = () => {
    const el = document.activeElement;
    document.body.classList.toggle('typing', !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /text|number/.test(el.type))));
  };
  document.addEventListener('focusin', typing);
  document.addEventListener('focusout', () => setTimeout(typing));

  // ---------- Offline & ny version ----------
  async function setupUpdates() {
    const sw = navigator.serviceWorker;
    const reg = await sw.register('sw.js', { updateViaCache: 'none' });
    const askVersion = (worker) => new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = (e) => resolve(e.data);
      setTimeout(() => resolve(null), 2000);
      worker.postMessage('version', [ch.port2]);
    });
    async function offer() {
      const worker = reg.waiting;
      if (!worker) return;
      // sidan är redan den nya versionen: byt i det tysta
      if (await askVersion(worker) === self.APP_VERSION) { worker.postMessage('activate'); return; }
      $('#updateText').textContent = 'Ny version finns. Spara din bild först om du håller på med en.';
      $('#updateBar').hidden = false;
    }
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      if (worker) worker.addEventListener('statechange', () => { if (worker.state === 'installed') offer(); });
    });
    $('#updateNow').addEventListener('click', () => {
      sw.addEventListener('controllerchange', () => location.reload(), { once: true });
      if (reg.waiting) reg.waiting.postMessage('activate'); else location.reload();
    });
    $('#updateLater').addEventListener('click', () => { $('#updateBar').hidden = true; });
    // titta efter ny version varje gång appen tas fram
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    offer();
  }
  if (!native && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    setupUpdates().catch(() => {});
  }
})();
