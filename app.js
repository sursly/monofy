/* Monofy UI. Font logic lives in core.js (window.Monofy). */
(function () {
  'use strict';

  const M = window.Monofy;
  const $ = (id) => document.getElementById(id);

  const DEFAULT_SAMPLE = [
    'The quick brown fox jumps over the lazy dog.',
    'illicit milliwatt Wimbledon 1,234.50 (#@&%)',
    'if (x == 0) { return list[i]; } // done',
  ].join('\n');

  const state = {
    fonts: [],          // { id, entry, error, previewer }
    ofl: null,          // { fileName, text, isOFL, reservedNames, header }
    oflError: '',
    cellPct: 60,
    cellTouched: false, // user moved the slider; stop auto-defaulting
    nameTouched: false,
    styleIndex: 0,      // index into usableFonts(), or -1 for "all styles"
  };
  let nextId = 1;

  // ---------------------------------------------------------------------------
  // Files

  function isFontFile(f) { return /\.(otf|ttf)$/i.test(f.name); }
  function isLicenseFile(f) { return /\.(txt|md)$/i.test(f.name) || /^(ofl|license)/i.test(f.name); }

  async function addFiles(fileList) {
    const files = [...fileList];
    for (const file of files) {
      if (isFontFile(file)) {
        const buffer = await file.arrayBuffer();
        const item = { id: nextId++, fileName: file.name };
        try {
          item.entry = M.inspect(buffer, file.name);
          item.previewer = M.makePreviewer(item.entry);
        } catch (err) {
          item.error = `Could not read this font (${err.message}).`;
        }
        // Replace an earlier copy of the same file.
        state.fonts = state.fonts.filter((f) => f.fileName !== file.name);
        state.fonts.push(item);
      } else if (isLicenseFile(file)) {
        const text = await file.text();
        const parsed = M.parseOFL(text);
        if (parsed.isOFL) {
          state.ofl = Object.assign({ fileName: file.name }, parsed);
          state.oflError = '';
        } else {
          state.oflError = `${file.name} doesn't contain the SIL Open Font License text.`;
        }
      }
    }
    state.fonts.sort(byStyle);
    if (!state.cellTouched) state.cellPct = defaultCellPct();
    if (!state.nameTouched) $('family-name').value = defaultName();
    state.styleIndex = Math.min(Math.max(state.styleIndex, 0), Math.max(usableFonts().length - 1, 0));
    refresh();
  }

  function byStyle(a, b) {
    if (!a.entry || !b.entry) return a.entry ? -1 : b.entry ? 1 : 0;
    return (a.entry.isItalic - b.entry.isItalic) || (a.entry.weightClass - b.entry.weightClass)
      || a.fileName.localeCompare(b.fileName);
  }

  /** Status of one font: ok | needs-ofl | blocked. */
  function fontStatus(item) {
    if (item.error) return { kind: 'blocked', badge: 'Unreadable', text: item.error };
    const e = item.entry;
    if (e.isVariable) {
      return { kind: 'blocked', badge: 'Variable font', text: 'Variable fonts are not supported yet. Use static instances.' };
    }
    if (e.license.status === 'other') {
      return {
        kind: 'blocked', badge: 'Not OFL',
        text: `The font's license field names something other than the SIL OFL: “${truncate(e.license.text, 120)}”`,
      };
    }
    if (e.license.status === 'missing') {
      return state.ofl
        ? { kind: 'ok', badge: 'OFL (OFL.txt)', text: 'No license info in the font; using your OFL.txt.' }
        : { kind: 'needs-ofl', badge: 'Needs OFL.txt', text: 'The font has no license info. Add its OFL.txt to continue.' };
    }
    return { kind: 'ok', badge: 'OFL', text: '' };
  }

  function usableFonts() {
    return state.fonts.filter((f) => fontStatus(f).kind === 'ok');
  }

  function reservedNames() {
    const set = new Map();
    const add = (n) => set.set(n.toLowerCase(), n);
    if (state.ofl) state.ofl.reservedNames.forEach(add);
    for (const f of state.fonts) if (f.entry) f.entry.reservedNames.forEach(add);
    return [...set.values()];
  }

  /** Average glyph width of each usable font, as a % of its em. */
  function avgPcts() {
    return usableFonts().map((f) => (f.entry.avgWidth / f.entry.unitsPerEm) * 100);
  }

  /**
   * Slider range, based on the fonts loaded: condensed fonts (Imbue averages ~33%) need
   * much narrower cells than wide ones (Arimo ~53%), so a fixed range fits neither.
   */
  function cellRange() {
    const avgs = avgPcts();
    if (!avgs.length) return { min: 40, max: 80 };
    return {
      min: clamp(Math.floor(Math.min(...avgs) * 0.6), 10, 60),
      max: clamp(Math.ceil(Math.max(...avgs) * 1.6), 50, 120),
    };
  }

  /** Narrowest cell (% of em) where a font's n fits without squeezing, at the current margin. */
  function nFitFor(entry) {
    const g = entry.font.charToGlyph('n');
    const bb = g && g.index ? M.bboxOf(g.path.commands) : null;
    if (!bb) return 0;
    const room = 1 - Number($('margin').value) / 100;
    return Math.ceil(((bb.xMax - bb.xMin) / entry.unitsPerEm / room) * 200) / 2;
  }

  /**
   * Default cell: the fonts' average glyph width, or wider if n would be squeezed in any weight.
   * Condensed fonts (Imbue) have an n wider than their average glyph, and squeezing the most
   * common lowercase letters makes text dark and crowded. Wide fonts (Arimo) are unaffected.
   */
  function defaultCellPct() {
    const fonts = usableFonts();
    if (!fonts.length) return state.cellPct;
    const avgs = avgPcts();
    const avg = Math.round((avgs.reduce((a, b) => a + b, 0) / avgs.length) * 2) / 2;
    const nFit = $('squeeze').checked ? Math.max(...fonts.map((f) => nFitFor(f.entry))) : 0;
    return Math.max(avg, nFit);
  }

  /** "<Family> Mono", using the family most of the usable files belong to. */
  function defaultName() {
    const pool = usableFonts().length ? usableFonts() : state.fonts.filter((x) => x.entry);
    const counts = new Map();
    for (const f of pool) counts.set(f.entry.family, (counts.get(f.entry.family) || 0) + 1);
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    return best ? `${best[0]} Mono` : '';
  }

  function settings() {
    return {
      cellRatio: state.cellPct / 100,
      squeeze: $('squeeze').checked,
      weight: Number($('weight').value) / 100,
      margin: Number($('margin').value) / 100,
      center: document.querySelector('input[name=center]:checked').value,
      removeLigatures: $('ligatures').checked,
      bars: barSettings(),
      newFamily: $('family-name').value.trim().replace(/\s+/g, ' '),
    };
  }

  function barSettings() {
    const glyphs = {};
    for (const key of Object.keys(M.BAR_RECIPES)) glyphs[key] = { top: false, bottom: false };
    document.querySelectorAll('#card-bars input[data-glyph]').forEach((cb) => {
      glyphs[cb.dataset.glyph][cb.dataset.pos] = cb.checked;
    });
    return {
      on: $('bars-on').checked,
      glyphs,
      length: Number($('bar-length').value) / 100,
      flag: Number($('bar-flag').value) / 100,
      stub: Number($('bar-stub').value) / 100,
      thickness: Number($('bar-thickness').value) / 100,
    };
  }

  // ---------------------------------------------------------------------------
  // Rendering: side panel

  function refresh() {
    renderFileList();
    renderWidth();
    renderStyleSelect();
    validateExport();
    schedulePreview();
  }

  function renderFileList() {
    const list = $('file-list');
    list.textContent = '';
    for (const item of state.fonts) {
      const st = fontStatus(item);
      const li = document.createElement('li');
      const name = el('span', 'name', item.entry ? `${item.entry.family} ${item.entry.style}` : item.fileName);
      name.title = item.fileName;
      const right = el('span', '');
      right.append(el('span', `badge ${st.kind === 'ok' ? 'ok' : st.kind === 'needs-ofl' ? 'warn' : 'bad'}`, st.badge));
      const x = el('button', 'x', '×');
      x.type = 'button';
      x.title = 'Remove';
      x.addEventListener('click', () => {
        state.fonts = state.fonts.filter((f) => f !== item);
        if (!state.cellTouched) state.cellPct = defaultCellPct();
        if (!state.nameTouched) $('family-name').value = defaultName();
        state.styleIndex = 0;
        refresh();
      });
      right.append(x);
      li.append(name, right);
      const meta = [item.fileName];
      if (item.entry) meta.push(`${item.entry.numGlyphs} glyphs`);
      li.append(el('span', 'meta', meta.join(' · ') + (st.text ? ` — ${st.text}` : '')));
      list.append(li);
    }
    if (state.ofl) {
      const li = document.createElement('li');
      li.append(el('span', 'name', state.ofl.fileName));
      const right = el('span', '');
      right.append(el('span', 'badge ok', 'License'));
      const x = el('button', 'x', '×');
      x.type = 'button';
      x.title = 'Remove';
      x.addEventListener('click', () => { state.ofl = null; refresh(); });
      right.append(x);
      li.append(right);
      const rfn = state.ofl.reservedNames;
      li.append(el('span', 'meta', rfn.length
        ? `Reserved Font Name${rfn.length > 1 ? 's' : ''}: ${rfn.map((n) => `“${n}”`).join(', ')}`
        : 'No Reserved Font Name declared.'));
      list.append(li);
    }

    const msg = $('license-msg');
    msg.className = 'msg';
    const families = new Set(state.fonts.filter((f) => f.entry).map((f) => f.entry.family));
    const needsOfl = state.fonts.some((f) => fontStatus(f).kind === 'needs-ofl');
    if (state.oflError) {
      msg.classList.add('bad');
      msg.textContent = state.oflError;
    } else if (needsOfl) {
      msg.classList.add('warn');
      msg.textContent = 'Some fonts have no license info in their name table. Add the family’s OFL.txt to use them.';
    } else if (families.size > 1) {
      msg.classList.add('warn');
      msg.textContent = `These files come from different families (${[...families].join(', ')}). They will all be exported under one new name.`;
    } else if (usableFonts().length && !state.ofl) {
      msg.textContent = 'OFL.txt is optional here (the fonts say they are OFL), but add it if you have it: it is bundled as-is and may declare Reserved Font Names.';
      msg.classList.add('hint');
    } else {
      msg.textContent = '';
    }
  }

  function renderWidth() {
    const fonts = usableFonts();
    const slider = $('cell');
    const range = cellRange();
    state.cellPct = clamp(state.cellPct, range.min, range.max);
    slider.min = range.min;
    slider.max = range.max;
    slider.value = state.cellPct;
    const upms = [...new Set(fonts.map((f) => f.entry.unitsPerEm))];
    const units = upms.map((u) => `${Math.round(state.cellPct / 100 * u)} units`).join(' / ');
    $('cell-value').textContent = `${fmtPct(state.cellPct)}${units ? ` · ${units}` : ''}`;
    if (fonts.length) {
      const avg = defaultCellPct();
      const avgs = avgPcts();
      const mean = Math.round((avgs.reduce((a, b) => a + b, 0) / avgs.length) * 2) / 2;
      const which = fonts.length > 1 ? 'these fonts' : 'this font';
      $('cell-hint').textContent = avg > mean
        ? `Percent of the em. The default, ${fmtPct(avg)}, is the narrowest cell where n fits without squeezing in every weight. The average width of ${which} is ${fmtPct(mean)}.`
        : `Percent of the em. The default is the average width of ${which}, ${fmtPct(avg)}.`;
    }
    $('margin-value').textContent = `${$('margin').value}%`;
    $('margin-field').hidden = !$('squeeze').checked;
    $('weight-field').hidden = !$('squeeze').checked;
    $('weight-value').textContent = `${$('weight').value}%`;
    renderBars();
  }

  function renderBars() {
    $('bars-options').hidden = !$('bars-on').checked;
    for (const id of ['bar-length', 'bar-flag', 'bar-stub', 'bar-thickness']) {
      $(`${id}-value`).textContent = `${$(id).value}%`;
    }
    const fonts = usableFonts();
    const shown = fonts[state.styleIndex] || fonts[0];
    if (shown) {
      const bm = shown.entry.barMetrics;
      const k = Number($('bar-thickness').value) / 100;
      $('bar-thickness-hint').textContent = `Widths and lengths are a share of the cell. Thickness is measured from the crossbars of t and H in ${shown.entry.style}: ${Math.round(bm.lcBar * k)} units lowercase, ${Math.round(bm.capBar * k)} capitals.`;
    }
  }

  function renderStyleSelect() {
    const sel = $('style-select');
    const fonts = usableFonts();
    sel.textContent = '';
    fonts.forEach((f, i) => sel.append(new Option(f.entry.style, String(i))));
    if (fonts.length > 1) sel.append(new Option('All styles (first line)', '-1'));
    sel.value = String(state.styleIndex);
    sel.disabled = fonts.length < 2;
  }

  function validateExport() {
    const fonts = usableFonts();
    const s = settings();
    const nameMsg = $('name-msg');
    const exportMsg = $('export-msg');
    nameMsg.className = 'msg';
    let nameProblem = '';
    const rfns = reservedNames();
    const lower = s.newFamily.toLowerCase();
    const hit = rfns.find((r) => lower.includes(r.toLowerCase()));
    const originals = new Set(fonts.map((f) => f.entry.family.toLowerCase()));
    if (!s.newFamily) nameProblem = 'Enter a name for the new family.';
    else if (!/[A-Za-z0-9]/.test(s.newFamily)) nameProblem = 'The name needs at least one letter or digit.';
    else if (hit) nameProblem = `“${hit}” is a Reserved Font Name. The OFL doesn’t allow a modified font to use it, so pick a different name.`;
    else if (originals.has(lower)) nameProblem = 'Pick a name that differs from the original family.';

    if (nameProblem) {
      nameMsg.classList.add('bad');
      nameMsg.textContent = nameProblem;
    } else if (rfns.length) {
      nameMsg.classList.add('ok');
      nameMsg.textContent = `OK: doesn’t use the Reserved Font Name${rfns.length > 1 ? 's' : ''} ${rfns.map((n) => `“${n}”`).join(', ')}.`;
    } else if (s.newFamily) {
      nameMsg.classList.add('hint');
      nameMsg.textContent = `Files will be named ${M.psSafe(s.newFamily)}-Style.otf`;
    } else {
      nameMsg.textContent = '';
    }

    let reason = '';
    if (!fonts.length) reason = state.fonts.length ? 'No usable fonts yet. See the notes next to each file.' : '';
    else if (nameProblem) reason = '';
    else if (!state.ofl && !window.OFL_LICENSE_BODY) reason = 'Add OFL.txt to bundle the license.';
    const ready = fonts.length > 0 && !nameProblem && !reason;
    $('export').disabled = !ready;
    // The last export's result stays visible until something blocks the next export.
    if (reason || !exportMsg.dataset.sticky) {
      delete exportMsg.dataset.sticky;
      exportMsg.className = 'msg';
      exportMsg.textContent = reason;
    }
    $('export').textContent = fonts.length > 1 ? `Download ${fonts.length} fonts (.zip)` : 'Download .zip';
  }

  // ---------------------------------------------------------------------------
  // Rendering: preview canvases

  let previewQueued = false;
  function schedulePreview() {
    if (previewQueued) return;
    previewQueued = true;
    requestAnimationFrame(() => { previewQueued = false; renderPreview(); });
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function renderPreview() {
    const fonts = usableFonts();
    $('empty').hidden = fonts.length > 0;
    $('panes').hidden = fonts.length === 0;
    $('report').hidden = fonts.length === 0;
    if (!fonts.length) {
      $('empty').textContent = state.fonts.length
        ? 'None of these fonts can be used yet. See the notes next to each file.'
        : 'Add a font to see the preview.';
      return;
    }
    const s = settings();
    const size = Number($('size').value);
    const text = ($('sample').value || ' ').replace(/\t/g, '    ');
    const all = state.styleIndex === -1;
    const items = all ? fonts : [fonts[state.styleIndex] || fonts[0]];
    const lines = all ? items.map(() => text.split('\n')[0]) : text.split('\n');
    const fontForLine = (i) => (all ? items[i] : items[0]);

    const colors = {
      glyph: cssVar('--glyph'),
      grid: cssVar('--grid'),
      gridStrong: cssVar('--grid-strong'),
      squeeze: cssVar('--squeeze-fill'),
      overflow: cssVar('--overflow-fill'),
      muted: cssVar('--muted'),
    };

    drawPane($('canvas-orig'), lines, fontForLine, size, (ctx, item, line, x, y, scale) => {
      const path = item.entry.font.getPath(line, x, y, size, { kerning: true, features: { liga: true, rlig: true } });
      path.fill = colors.glyph;
      path.draw(ctx);
      return path.getBoundingBox().x2;
    });

    drawPane($('canvas-mono'), lines, fontForLine, size, (ctx, item, line, x, y, scale) => {
      const f = item.entry.font;
      const cell = Math.round(s.cellRatio * f.unitsPerEm);
      const w = cell * scale;
      const asc = f.ascender * scale;
      const desc = f.descender * scale;
      const chars = Array.from(line);
      chars.forEach((ch, col) => {
        const r = item.previewer(ch, cell, s);
        const cx = x + col * w;
        if ($('highlight').checked) {
          if (r.kind === 'squeezed' || r.kind === 'overflow') {
            ctx.fillStyle = r.kind === 'squeezed' ? colors.squeeze : colors.overflow;
            ctx.fillRect(cx, y - asc, w, asc - desc);
          }
        }
        ctx.beginPath();
        for (const c of r.commands) {
          const px = (v) => cx + v * scale;
          const py = (v) => y - v * scale;
          if (c.type === 'M') ctx.moveTo(px(c.x), py(c.y));
          else if (c.type === 'L') ctx.lineTo(px(c.x), py(c.y));
          else if (c.type === 'Q') ctx.quadraticCurveTo(px(c.x1), py(c.y1), px(c.x), py(c.y));
          else if (c.type === 'C') ctx.bezierCurveTo(px(c.x1), py(c.y1), px(c.x2), py(c.y2), px(c.x), py(c.y));
          else if (c.type === 'Z') ctx.closePath();
        }
        ctx.fillStyle = colors.glyph;
        ctx.fill();
      });
      if ($('grid').checked && chars.length) {
        ctx.strokeStyle = colors.grid;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let col = 0; col <= chars.length; col++) {
          const gx = Math.round(x + col * w) + 0.5;
          ctx.moveTo(gx, y - asc);
          ctx.lineTo(gx, y - desc);
        }
        ctx.moveTo(x, Math.round(y) + 0.5);
        ctx.lineTo(x + chars.length * w, Math.round(y) + 0.5);
        ctx.stroke();
      }
      return x + chars.length * w;
    }, colors);

    $('legend').hidden = !$('highlight').checked;
    const first = items[0].entry;
    $('orig-label').textContent = all ? 'all styles' : `${first.family} ${first.style}`;
    $('mono-label').textContent = all ? 'all styles' : `${s.newFamily || 'Mono'} ${first.style}`;
    renderReport(items[0], s);
    renderBarsReport(items[0], s);
  }

  /**
   * Draw `lines` into a canvas, one baseline per line. `drawLine` returns the right edge it used,
   * so the canvas can grow sideways (the wrapper scrolls).
   */
  function drawPane(canvas, lines, fontForLine, size, drawLine, colors) {
    const dpr = window.devicePixelRatio || 1;
    const pad = 16;
    const wrapWidth = canvas.parentElement.clientWidth;
    // Line metrics per line (styles may differ in "all styles" mode).
    const metrics = lines.map((_, i) => {
      const f = fontForLine(i).entry.font;
      const scale = size / f.unitsPerEm;
      const asc = f.ascender * scale;
      const desc = -f.descender * scale;
      return { scale, asc, desc, height: (asc + desc) * 1.15 };
    });
    const height = Math.ceil(pad * 2 + metrics.reduce((s, m) => s + m.height, 0));

    // First pass on a throwaway context to measure width.
    const measure = document.createElement('canvas').getContext('2d');
    let maxRight = wrapWidth;
    let y = pad;
    lines.forEach((line, i) => {
      const m = metrics[i];
      const right = drawLine(measure, fontForLine(i), line, pad, y + m.asc, m.scale);
      maxRight = Math.max(maxRight, Math.ceil(right + pad));
      y += m.height;
    });

    canvas.width = Math.floor(maxRight * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${maxRight}px`;
    canvas.style.height = `${height}px`;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, maxRight, height);
    y = pad;
    lines.forEach((line, i) => {
      const m = metrics[i];
      drawLine(ctx, fontForLine(i), line, pad, y + m.asc, m.scale);
      y += m.height;
    });
  }

  /** Which letters got bars, and which already had serifs, in the style shown. */
  function renderBarsReport(item, s) {
    const out = $('bars-report');
    if (!s.bars.on) { out.textContent = ''; return; }
    if (!window.paper) { out.className = 'msg bad'; out.textContent = 'paper.js did not load, so bars can’t be added. Check your connection and reload.'; return; }
    out.className = 'hint';
    const cell = Math.round(s.cellRatio * item.entry.unitsPerEm);
    const skipped = [];
    for (const key of Object.keys(M.BAR_RECIPES)) {
      const g = item.entry.font.charToGlyph(key);
      if (!g || g.index === 0) continue;
      const r = item.previewer(key, cell, s);
      if (r.bars && r.bars.skipped.length) skipped.push(`${key} (${r.bars.skipped.join(' and ')})`);
    }
    out.textContent = skipped.length
      ? `Already has a serif, left as is: ${skipped.join(', ')}.`
      : '';
  }

  function renderReport(item, s) {
    const cell = Math.round(s.cellRatio * item.entry.unitsPerEm);
    const r = M.report(item.entry, cell, s);
    const sq = $('report-squeezed');
    const ov = $('report-overflow');
    if (r.squeezed.length) {
      const min = Math.min(...r.squeezed.map((g) => g.scale));
      sq.innerHTML = '';
      sq.append(`Squeezed in ${item.entry.style} (down to ${Math.round(min * 100)}% width): `,
        el('span', 'chips', r.squeezed.map((g) => g.ch).join(' ')));
    } else {
      sq.textContent = s.squeeze ? 'No ASCII glyph needs squeezing at this width.' : '';
    }
    if (r.overflow.length) {
      ov.innerHTML = '';
      ov.append('Overflowing their cell: ', el('span', 'chips', r.overflow.map((g) => g.ch).join(' ')));
    } else {
      ov.textContent = '';
    }
  }

  // ---------------------------------------------------------------------------
  // Export

  async function exportZip() {
    const fonts = usableFonts();
    const s = settings();
    const btn = $('export');
    const msg = $('export-msg');
    const results = $('results');
    btn.disabled = true;
    msg.dataset.sticky = '1';
    msg.className = 'msg';
    results.textContent = '';
    try {
      const built = [];
      const usedNames = new Set();
      for (const [i, item] of fonts.entries()) {
        msg.textContent = `Building ${i + 1} of ${fonts.length}: ${item.entry.style}…`;
        await new Promise((r) => setTimeout(r, 20)); // let the message paint
        const r = M.build(item.entry, s);
        let name = r.fileName;
        for (let k = 2; usedNames.has(name.toLowerCase()); k++) name = r.fileName.replace(/\.otf$/, `-${k}.otf`);
        usedNames.add(name.toLowerCase());
        r.fileName = name;
        r.style = item.entry.style;
        built.push(r);
      }

      const zip = new JSZip();
      for (const r of built) zip.file(r.fileName, r.buffer);
      const entries = fonts.map((f) => f.entry);
      const oflText = state.ofl ? state.ofl.text : M.makeOFLText(entries, window.OFL_LICENSE_BODY);
      zip.file('OFL.txt', oflText);
      zip.file('FONTLOG.txt', M.makeNotesText(entries, s, built));
      const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
      const zipName = `${M.psSafe(s.newFamily) || 'Mono'}.zip`;
      download(blob, zipName);

      msg.className = 'msg ok';
      msg.textContent = `Saved ${zipName}.`;
      await showResults(built, s);
    } catch (err) {
      console.error(err);
      msg.className = 'msg bad';
      msg.textContent = `Export failed: ${err.message}`;
    } finally {
      validateExport();
    }
  }

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  /** Load each built file into the browser as a real font, as a final check that it works. */
  async function showResults(built, s) {
    const results = $('results');
    const sample = ($('sample').value.split('\n')[0] || 'Hello').slice(0, 60);
    for (const r of built) {
      const li = document.createElement('li');
      li.append(el('div', '', r.fileName));
      const sampleEl = el('div', 'sample', sample);
      li.append(sampleEl);
      if (r.notes.length) li.append(el('div', 'note', r.notes.join(' ')));
      results.append(li);
      try {
        const family = `MonofyCheck-${r.postScriptName}-${Date.now()}`;
        const face = new FontFace(family, r.buffer.slice(0));
        await face.load();
        document.fonts.add(face);
        sampleEl.style.fontFamily = `"${family}", monospace`;
      } catch (err) {
        sampleEl.textContent = `The browser could not load this file: ${err.message}`;
        sampleEl.className = 'msg bad';
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function truncate(s, n) { return s.length > n ? `${s.slice(0, n - 1)}…` : s; }
  function fmtPct(p) { return `${Number.isInteger(p) ? p : p.toFixed(1)}%`; }

  // ---------------------------------------------------------------------------
  // Wiring

  function init() {
    if (!window.opentype || !window.JSZip) {
      $('empty').textContent = 'Could not load the font libraries from the CDN. Check your connection and reload.';
      return;
    }
    $('sample').value = DEFAULT_SAMPLE;

    const drop = $('drop');
    $('file-input').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
    ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
    drop.addEventListener('drop', (e) => { e.stopPropagation(); addFiles(e.dataTransfer.files); });
    // Dropping anywhere on the page works too.
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files); });

    $('cell').addEventListener('input', (e) => {
      state.cellPct = Number(e.target.value);
      state.cellTouched = true;
      renderWidth();
      schedulePreview();
    });
    $('cell-reset').addEventListener('click', () => {
      state.cellTouched = false;
      state.cellPct = defaultCellPct();
      renderWidth();
      schedulePreview();
    });
    for (const id of ['squeeze', 'weight', 'margin', 'ligatures', 'bars-on', 'bar-length', 'bar-flag', 'bar-stub', 'bar-thickness']) {
      $(id).addEventListener('input', () => {
        // The default cell depends on the margin and on squeezing (n must fit), so follow
        // them until the user picks a width.
        if ((id === 'margin' || id === 'squeeze') && !state.cellTouched) state.cellPct = defaultCellPct();
        renderWidth();
        schedulePreview();
      });
    }
    document.querySelectorAll('input[name=center]').forEach((r) => r.addEventListener('change', schedulePreview));
    document.querySelectorAll('#card-bars input[data-glyph]').forEach((cb) => cb.addEventListener('change', schedulePreview));
    for (const id of ['sample', 'size', 'grid', 'highlight']) $(id).addEventListener('input', schedulePreview);
    $('style-select').addEventListener('change', (e) => { state.styleIndex = Number(e.target.value); renderWidth(); schedulePreview(); });
    $('family-name').addEventListener('input', () => { state.nameTouched = true; validateExport(); schedulePreview(); });
    $('export').addEventListener('click', exportZip);
    window.addEventListener('resize', schedulePreview);
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', schedulePreview);
    refresh();
  }

  // Small hook for automated tests: window.monofyApp.addFiles([File, ...])
  window.monofyApp = { addFiles, state };

  init();
}());
