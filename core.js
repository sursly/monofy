/*
 * Monospacer core: font inspection, license checks, glyph transforms, export.
 * No DOM access here, so the same file runs in the browser and in Node tests.
 *
 * Browser: loaded after opentype.js, exposes window.Monospacer.
 * Node:    const Monospacer = require('./core.js')(require('opentype.js'));
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory;
  } else {
    root.Monospacer = factory(root.opentype);
  }
}(typeof self !== 'undefined' ? self : this, function (opentype) {
  'use strict';

  const TOOL_NAME = 'Monospacer';
  const PLATFORMS = ['windows', 'macintosh', 'unicode'];

  // ---------------------------------------------------------------------------
  // Names

  /** English (or first available) value of a name-table entry, by opentype.js key. */
  function getName(font, key) {
    for (const p of PLATFORMS) {
      const t = font.names[p] && font.names[p][key];
      if (t) {
        if (t.en) return t.en;
        const first = Object.values(t)[0];
        if (first) return first;
      }
    }
    return '';
  }

  /** PostScript-safe version of a name: printable ASCII without spaces or []{}()<>/%. */
  function psSafe(s) {
    return String(s).normalize('NFKD').replace(/[^A-Za-z0-9\-]/g, '');
  }

  // ---------------------------------------------------------------------------
  // Licensing

  const OFL_RE = /\bOFL\b|Open\s+Font\s+License|openfontlicense\.org|scripts\.sil\.org\/OFL/i;

  /**
   * Classify a font's license from name IDs 13 (description) and 14 (URL).
   *   ofl     — names the SIL OFL
   *   missing — both entries empty; an OFL.txt upload is then required
   *   other   — names something else; the file is blocked
   */
  function classifyLicense(description, url) {
    const text = `${description || ''} ${url || ''}`.trim();
    if (!text) return { status: 'missing' };
    if (OFL_RE.test(text)) return { status: 'ofl' };
    return { status: 'other', text };
  }

  /**
   * Find Reserved Font Names in a copyright statement, e.g.
   *   'Copyright 2010 Foo, with Reserved Font Name "Bar".'
   *   'with Reserved Font Names "Bar" and "Baz"'
   *   'with Reserved Font Name Bar.'
   */
  function findReservedNames(text) {
    const out = new Set();
    if (!text) return [];
    const flat = String(text).replace(/\s+/g, ' ');
    const re = /Reserved\s+Font\s+Names?\b\s*:?\s*/gi;
    let m;
    while ((m = re.exec(flat))) {
      let rest = flat.slice(re.lastIndex, re.lastIndex + 240);
      // Stop at the end of the sentence, but not at a period inside quotes.
      let inQuote = false;
      for (let i = 0; i < rest.length; i++) {
        const ch = rest[i];
        if ('"“”«»‘’'.includes(ch)) inQuote = !inQuote;
        else if (ch === "'" && (inQuote || i === 0 || rest[i - 1] === ' ')) inQuote = !inQuote;
        if (!inQuote && ch === '.' && (i === rest.length - 1 || rest[i + 1] === ' ')) {
          rest = rest.slice(0, i);
          break;
        }
      }
      let names = [...rest.matchAll(/["“'‘«]([^"“”'‘’«»]{1,63})["”'’»]/g)].map((q) => q[1]);
      if (!names.length) {
        names = rest.split(/[;(]/)[0].split(/\s*,\s*|\s+and\s+/);
      }
      for (let n of names) {
        n = n.trim().replace(/[.,;:]+$/, '');
        // Skip the unfilled template placeholder "<Reserved Font Name>".
        if (n && n.length <= 63 && !/[<>]/.test(n) && !/^(is|are|refers|the)\b/i.test(n)) out.add(n);
      }
    }
    return [...out];
  }

  /** Parse an uploaded OFL.txt. Only the header before the license body is searched for RFNs. */
  function parseOFL(text) {
    const norm = String(text).replace(/\r\n?/g, '\n');
    const bodyAt = norm.search(/-{5,}\s*\n\s*SIL OPEN FONT LICENSE/i);
    const altAt = norm.search(/SIL OPEN FONT LICENSE Version/i);
    const cut = bodyAt >= 0 ? bodyAt : altAt;
    const header = cut > 0 ? norm.slice(0, cut) : norm.split('\n').slice(0, 30).join('\n');
    const isOFL = /SIL OPEN FONT LICENSE/i.test(norm) && /PERMISSION\s*&\s*CONDITIONS/i.test(norm);
    return {
      text: norm,
      header: header.trim(),
      isOFL,
      reservedNames: findReservedNames(header),
    };
  }

  // ---------------------------------------------------------------------------
  // Raw sfnt helpers (read/patch bytes opentype.js does not expose)

  function tableDirectory(view) {
    const numTables = view.getUint16(4);
    const tables = {};
    for (let i = 0; i < numTables; i++) {
      const rec = 12 + i * 16;
      const tag = String.fromCharCode(
        view.getUint8(rec), view.getUint8(rec + 1), view.getUint8(rec + 2), view.getUint8(rec + 3));
      tables[tag] = { record: rec, offset: view.getUint32(rec + 8), length: view.getUint32(rec + 4 + 8) };
    }
    return tables;
  }

  function tableChecksum(view, offset, length) {
    let sum = 0;
    const padded = (length + 3) & ~3;
    for (let i = 0; i < padded; i += 4) {
      let word = 0;
      for (let b = 0; b < 4; b++) {
        const pos = offset + i + b;
        word = (word << 8) | (i + b < length && pos < view.byteLength ? view.getUint8(pos) : 0);
      }
      sum = (sum + (word >>> 0)) >>> 0;
    }
    return sum;
  }

  /** Copy a byte range from a table of `src` into the same table of `dst`. */
  function readBytes(view, tables, tag, start, len) {
    const t = tables[tag];
    if (!t || start + len > t.length) return null;
    const out = [];
    for (let i = 0; i < len; i++) out.push(view.getUint8(t.offset + start + i));
    return out;
  }

  function writeBytes(view, tables, tag, start, bytes) {
    const t = tables[tag];
    if (!t || start + bytes.length > t.length) return false;
    bytes.forEach((b, i) => view.setUint8(t.offset + start + i, b));
    return true;
  }

  /** Recompute every table checksum and head.checkSumAdjustment. */
  function fixChecksums(view) {
    const tables = tableDirectory(view);
    const head = tables.head;
    if (head) view.setUint32(head.offset + 8, 0);
    for (const tag of Object.keys(tables)) {
      const t = tables[tag];
      view.setUint32(t.record + 4, tableChecksum(view, t.offset, t.length));
    }
    if (head) {
      const total = tableChecksum(view, 0, view.byteLength);
      view.setUint32(head.offset + 8, (0xB1B0AFBA - total) >>> 0);
    }
  }

  // ---------------------------------------------------------------------------
  // Inspection

  /** Average advance width of printable ASCII glyphs (a stand-in for "typical" width). */
  function averageWidth(font) {
    let sum = 0;
    let count = 0;
    for (let c = 0x21; c <= 0x7e; c++) {
      const g = font.charToGlyph(String.fromCharCode(c));
      if (g && g.index !== 0 && g.advanceWidth > 0) {
        sum += g.advanceWidth;
        count++;
      }
    }
    return count ? sum / count : font.unitsPerEm * 0.55;
  }

  /**
   * Parse a font file and gather what the UI needs.
   * @param {ArrayBuffer} buffer
   * @param {string} fileName
   */
  function inspect(buffer, fileName) {
    const font = opentype.parse(buffer);
    const n = (k) => getName(font, k);
    const family = n('preferredFamily') || n('fontFamily') || fileName.replace(/\.[^.]+$/, '');
    const style = n('preferredSubfamily') || n('fontSubfamily') || 'Regular';
    const copyright = n('copyright');
    const os2 = font.tables.os2 || {};
    return {
      fileName,
      buffer,
      font,
      family,
      style,
      fullName: n('fullName') || `${family} ${style}`,
      version: n('version'),
      copyright,
      licenseText: n('license'),
      licenseURL: n('licenseURL'),
      license: classifyLicense(n('license'), n('licenseURL')),
      reservedNames: findReservedNames(copyright),
      isVariable: !!font.tables.fvar,
      unitsPerEm: font.unitsPerEm,
      avgWidth: averageWidth(font),
      stems: measureStems(font),
      weightClass: os2.usWeightClass || 400,
      isItalic: !!(os2.fsSelection & 1) || (font.tables.post && font.tables.post.italicAngle < 0),
      numGlyphs: font.glyphs.length,
      outlines: font.outlinesFormat,
      hasGPOS: !!font.tables.gpos,
      hasKern: font.kerningPairs && Object.keys(font.kerningPairs).length > 0,
      hasGSUB: !!font.tables.gsub,
    };
  }

  // ---------------------------------------------------------------------------
  // Glyph transform

  function bboxOf(cmds) {
    let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
    for (const c of cmds) {
      if (c.type === 'Z') continue;
      const xs = [c.x];
      const ys = [c.y];
      if (c.type === 'Q' || c.type === 'C') { xs.push(c.x1); ys.push(c.y1); }
      if (c.type === 'C') { xs.push(c.x2); ys.push(c.y2); }
      for (const x of xs) { if (x < xMin) xMin = x; if (x > xMax) xMax = x; }
      for (const y of ys) { if (y < yMin) yMin = y; if (y > yMax) yMax = y; }
    }
    if (!isFinite(xMin)) return null;
    return { xMin, yMin, xMax, yMax };
  }

  function mapCommands(cmds, fx, round = true) {
    const r = round ? Math.round : (v) => v;
    return cmds.map((c) => {
      const o = { type: c.type };
      if (c.type !== 'Z') { o.x = r(fx(c.x)); o.y = r(c.y); }
      if (c.type === 'Q' || c.type === 'C') { o.x1 = r(fx(c.x1)); o.y1 = r(c.y1); }
      if (c.type === 'C') { o.x2 = r(fx(c.x2)); o.y2 = r(c.y2); }
      return o;
    });
  }

  // ---------------------------------------------------------------------------
  // Stem measurement and horizontal emboldening (for weight-preserving squeeze)

  /** Points of each contour, curves sampled, for scanline tests. */
  function flatten(cmds, steps = 12) {
    const contours = [];
    let cur = null;
    let px = 0, py = 0;
    for (const c of cmds) {
      if (c.type === 'M') { cur = [[c.x, c.y]]; contours.push(cur); px = c.x; py = c.y; continue; }
      if (!cur) continue;
      if (c.type === 'L') cur.push([c.x, c.y]);
      else if (c.type === 'Q') {
        for (let i = 1; i <= steps; i++) {
          const t = i / steps, u = 1 - t;
          cur.push([u * u * px + 2 * u * t * c.x1 + t * t * c.x, u * u * py + 2 * u * t * c.y1 + t * t * c.y]);
        }
      } else if (c.type === 'C') {
        for (let i = 1; i <= steps; i++) {
          const t = i / steps, u = 1 - t;
          cur.push([
            u * u * u * px + 3 * u * u * t * c.x1 + 3 * u * t * t * c.x2 + t * t * t * c.x,
            u * u * u * py + 3 * u * u * t * c.y1 + 3 * u * t * t * c.y2 + t * t * t * c.y,
          ]);
        }
      }
      if (c.type !== 'Z') { px = c.x; py = c.y; }
    }
    return contours;
  }

  /** Sorted x positions where a horizontal line at y crosses the outline. */
  function scanline(cmds, y) {
    const xs = [];
    for (const pts of flatten(cmds)) {
      for (let i = 0; i < pts.length; i++) {
        const [x0, y0] = pts[i];
        const [x1, y1] = pts[(i + 1) % pts.length];
        if ((y0 <= y && y1 > y) || (y1 <= y && y0 > y)) xs.push(x0 + ((y - y0) / (y1 - y0)) * (x1 - x0));
      }
    }
    return xs.sort((a, b) => a - b);
  }

  /** Width of the first (left) stem of a glyph, measured at height y. */
  function firstStem(font, ch, y) {
    const g = font.charToGlyph(ch);
    if (!g || g.index === 0) return 0;
    const xs = scanline(g.path.commands, y);
    return xs.length >= 2 ? xs[1] - xs[0] : 0;
  }

  /**
   * Vertical stem widths: lowercase from "n" (or "l"), uppercase from "H" (or "I").
   * Measured below the middle so crossbars and arches don't get in the way.
   */
  function measureStems(font) {
    const os2 = font.tables.os2 || {};
    const bbY = (ch) => { const g = font.charToGlyph(ch); const b = g && g.index ? bboxOf(g.path.commands) : null; return b ? b.yMax : 0; };
    const xHeight = os2.sxHeight || bbY('x') || font.unitsPerEm * 0.5;
    const capHeight = os2.sCapHeight || bbY('H') || font.unitsPerEm * 0.7;
    const lower = firstStem(font, 'n', xHeight * 0.4) || firstStem(font, 'l', xHeight * 0.4);
    const upper = firstStem(font, 'H', capHeight * 0.3) || firstStem(font, 'I', capHeight * 0.3);
    const fallback = font.unitsPerEm * 0.08;
    return { lower: lower || upper || fallback, upper: upper || lower || fallback };
  }

  /** Narrowest white gap between two ink runs, at 40% of the glyph's height (0 if none). */
  function narrowestCounter(cmds, bb) {
    const xs = scanline(cmds, bb.yMin + (bb.yMax - bb.yMin) * 0.4);
    let min = 0;
    for (let i = 2; i + 1 < xs.length; i += 2) {
      const gap = xs[i] - xs[i - 1];
      if (gap > 0 && (!min || gap < min)) min = gap;
    }
    return min;
  }

  /** Which stem width applies to a glyph: uppercase letters use the "H" stem. */
  function stemFor(stems, glyph) {
    const u = glyph && glyph.unicode;
    if (u === undefined || !stems) return stems ? stems.lower : 0;
    const ch = String.fromCodePoint(u);
    return ch !== ch.toLowerCase() && ch === ch.toUpperCase() ? stems.upper : stems.lower;
  }

  /**
   * Make an outline wider by `strength` font units on the x axis only (vertical strokes get
   * thicker, horizontal strokes don't). A port of FreeType's FT_Outline_EmboldenXY with
   * ystrength = 0: every point moves along the bisector of its two neighbouring edges.
   * The left edge stays put and the right edge moves right by `strength`.
   */
  function emboldenX(cmds, strength) {
    const out = cmds.map((c) => Object.assign({}, c));
    const contours = [];
    let cur = null;
    for (const c of out) {
      if (c.type === 'M') { cur = [[c, 'x', 'y']]; contours.push(cur); }
      else if (!cur) continue;
      else if (c.type === 'L') cur.push([c, 'x', 'y']);
      else if (c.type === 'Q') cur.push([c, 'x1', 'y1'], [c, 'x', 'y']);
      else if (c.type === 'C') cur.push([c, 'x1', 'y1'], [c, 'x2', 'y2'], [c, 'x', 'y']);
    }
    // Outline direction: clockwise outer contours ("TrueType" orientation) have negative area.
    let area = 0;
    for (const pts of contours) {
      for (let i = 0; i < pts.length; i++) {
        const [a, ax, ay] = pts[i];
        const [b, bx, by] = pts[(i + 1) % pts.length];
        area += a[ax] * b[by] - b[bx] * a[ay];
      }
    }
    const tt = area < 0;
    const xs = strength / 2;

    for (const pts of contours) {
      const n = pts.length;
      if (n < 2) continue;
      const P = pts.map(([c, kx, ky]) => ({ x: c[kx], y: c[ky] }));
      const NX = P.map((p) => p.x);
      const next = (v) => (v < n - 1 ? v + 1 : 0);
      let inX = 0, inY = 0, lIn = 0;
      let ancX = 0, ancY = 0, lAnc = 0;
      let i = n - 1, j = 0, k = -1;
      while (j !== i && i !== k) {
        let outX, outY, lOut;
        if (j !== k) {
          outX = P[j].x - P[i].x;
          outY = P[j].y - P[i].y;
          lOut = Math.hypot(outX, outY);
          if (lOut === 0) { j = next(j); continue; }
          outX /= lOut;
          outY /= lOut;
        } else {
          outX = ancX; outY = ancY; lOut = lAnc;
        }
        if (lIn !== 0) {
          if (k < 0) { k = i; ancX = inX; ancY = inY; lAnc = lIn; }
          let d = inX * outX + inY * outY;
          let sx = 0;
          if (d > -0.9375) { // skip turns sharper than ~160 degrees
            d += 1;
            sx = inY + outY;
            if (tt) sx = -sx;
            let q = outX * inY - outY * inX;
            if (tt) q = -q;
            const l = Math.min(lIn, lOut);
            sx = xs * q <= l * d ? (sx * xs) / d : (sx * l) / q;
          }
          for (; i !== j; i = next(i)) NX[i] = P[i].x + xs + sx;
        } else {
          i = j;
        }
        inX = outX; inY = outY; lIn = lOut;
        j = next(j);
      }
      pts.forEach(([c, kx], idx) => { c[kx] = NX[idx]; });
    }
    return out;
  }

  /**
   * Fit one glyph into a cell.
   * @param {Array} cmds   original path commands
   * @param {number} aw    original advance width
   * @param {number} cell  target advance width (font units)
   * @param {object} s     { squeeze: bool, keepWeight: bool, margin: 0..0.3, center: 'advance'|'ink' }
   * @param {number} stem  vertical stem width of this glyph's kind (for keepWeight)
   * @returns {{commands, advanceWidth, kind, scale}}
   *   kind: empty | mark | fit | squeezed | overflow
   */
  function fitGlyph(cmds, aw, cell, s, stem = 0) {
    const bb = bboxOf(cmds);
    if (!bb) {
      return { commands: [], advanceWidth: aw === 0 ? 0 : cell, kind: 'empty', scale: 1 };
    }
    // Zero-width glyphs are combining marks: keep them zero-width (as monospace fonts do)
    // and center the ones drawn to the left of the origin over the previous cell.
    if (aw === 0) {
      const cx = (bb.xMin + bb.xMax) / 2;
      const dx = cx < 0 ? -cell / 2 - cx : 0;
      return { commands: mapCommands(cmds, (x) => x + dx), advanceWidth: 0, kind: 'mark', scale: 1 };
    }

    const ink = bb.xMax - bb.xMin;
    const maxInk = cell * (1 - (s.margin || 0));
    const inkCenter = (x) => x + (cell - ink) / 2 - bb.xMin;

    if (s.squeeze && ink > maxInk) {
      const left = (cell - maxInk) / 2;
      // Keep stem weight: squeeze by k, then thicken sideways by what the stems lost,
      // stem * (1 - k). Total width k * ink + stem * (1 - k) must equal maxInk.
      if (s.keepWeight && stem > 0 && ink > stem && maxInk > stem) {
        let k = (maxInk - stem) / (ink - stem);
        let strength = stem * (1 - k);
        // Thickening eats into counters. Keep each counter at least half its squeezed width
        // (k * gap - strength >= k * gap / 2); heavy weights get less compensation instead.
        const gap = narrowestCounter(cmds, bb);
        if (gap > 0 && strength > 0.5 * k * gap) {
          k = maxInk / (ink + 0.5 * gap);
          strength = Math.max(0, maxInk - k * ink);
        }
        const squeezed = mapCommands(cmds, (x) => (x - bb.xMin) * k, false);
        const bold = emboldenX(squeezed, strength);
        const bb2 = bboxOf(bold);
        const dx = (cell - (bb2.xMax - bb2.xMin)) / 2 - bb2.xMin;
        return {
          commands: mapCommands(bold, (x) => x + dx),
          advanceWidth: cell,
          kind: 'squeezed',
          scale: k,
        };
      }
      const k = maxInk / ink;
      return {
        commands: mapCommands(cmds, (x) => (x - bb.xMin) * k + left),
        advanceWidth: cell,
        kind: 'squeezed',
        scale: k,
      };
    }

    let fx = s.center === 'ink' ? inkCenter : (x) => x + (cell - aw) / 2;
    let xMin = fx(bb.xMin);
    let xMax = fx(bb.xMax);
    // Advance-centering can push a lopsided glyph out of the cell even when its ink fits.
    if (s.squeeze && (xMin < 0 || xMax > cell)) {
      fx = inkCenter;
      xMin = fx(bb.xMin);
      xMax = fx(bb.xMax);
    }
    const overflow = xMin < -0.5 || xMax > cell + 0.5;
    return { commands: mapCommands(cmds, fx), advanceWidth: cell, kind: overflow ? 'overflow' : 'fit', scale: 1 };
  }

  /** Per-font cache of original commands, so the preview never re-reads lazy paths. */
  function makePreviewer(entry) {
    const cache = new Map();
    return function glyphFor(ch, cell, s) {
      const g = entry.font.charToGlyph(ch);
      let orig = cache.get(g.index);
      if (!orig) {
        orig = { cmds: g.path.commands.map((c) => Object.assign({}, c)), aw: g.advanceWidth || 0 };
        cache.set(g.index, orig);
      }
      return Object.assign({ glyph: g }, fitGlyph(orig.cmds, orig.aw, cell, s, stemFor(entry.stems, g)));
    };
  }

  /** Classify every printable ASCII glyph for the "wide / narrow" report. */
  function report(entry, cell, s) {
    const glyphFor = makePreviewer(entry);
    const squeezed = [];
    const overflow = [];
    for (let c = 0x21; c <= 0x7e; c++) {
      const ch = String.fromCharCode(c);
      const g = entry.font.charToGlyph(ch);
      if (!g || g.index === 0) continue;
      const r = glyphFor(ch, cell, s);
      if (r.kind === 'squeezed') squeezed.push({ ch, scale: r.scale });
      if (r.kind === 'overflow') overflow.push({ ch });
    }
    return { squeezed, overflow };
  }

  // ---------------------------------------------------------------------------
  // GSUB: drop ligature features (a ligature in one cell breaks the grid)

  const LIGATURE_FEATURES = new Set(['liga', 'dlig', 'clig', 'hlig']);

  function removeLigatureFeatures(gsub) {
    if (!gsub || !gsub.features) return [];
    const removed = [];
    const remap = new Map();
    const kept = [];
    gsub.features.forEach((f, i) => {
      if (LIGATURE_FEATURES.has(f.tag)) {
        removed.push(f.tag);
      } else {
        remap.set(i, kept.length);
        kept.push(f);
      }
    });
    if (!removed.length) return [];
    const fixLangSys = (ls) => {
      if (!ls) return;
      ls.featureIndexes = (ls.featureIndexes || []).filter((i) => remap.has(i)).map((i) => remap.get(i));
      if (ls.reqFeatureIndex !== undefined && ls.reqFeatureIndex !== 0xffff) {
        ls.reqFeatureIndex = remap.has(ls.reqFeatureIndex) ? remap.get(ls.reqFeatureIndex) : 0xffff;
      }
    };
    for (const sr of gsub.scripts || []) {
      fixLangSys(sr.script.defaultLangSys);
      for (const l of sr.script.langSysRecords || []) fixLangSys(l.langSys);
    }
    gsub.features = kept;
    return [...new Set(removed)];
  }

  // ---------------------------------------------------------------------------
  // Export

  /** Map a style name to a file-name-friendly suffix. */
  function styleSlug(style) {
    return psSafe(style.replace(/\s+/g, '')) || 'Regular';
  }

  /**
   * Rewrite name IDs 0, 1, 3, 4, 6, 16, 18, 21 for the derivative family.
   * Localized variants are replaced by the English value (the original names would leak otherwise).
   */
  function renameFont(font, entry, newFamily) {
    const oldFamily = entry.family;
    const oldPS = psSafe(oldFamily);
    const newPS = psSafe(newFamily) || 'Mono';
    const style = entry.style;
    const swap = (v) => (v && v.includes(oldFamily) ? v.split(oldFamily).join(newFamily) : null);

    const en = (k) => getName(font, k);
    const version = (en('version').match(/\d+(\.\d+)?/) || ['1.000'])[0];
    let ps = en('postScriptName');
    ps = ps && ps.includes(oldPS) ? ps.split(oldPS).join(newPS) : `${newPS}-${styleSlug(style)}`;
    ps = psSafe(ps).slice(0, 63);

    const values = {
      copyright: `${en('copyright')}\nMonospaced derivative ("${newFamily}") made with ${TOOL_NAME}.`.trim(),
      fontFamily: swap(en('fontFamily')) || newFamily,
      fullName: swap(en('fullName')) || `${newFamily} ${style}`,
      postScriptName: ps,
      uniqueID: `${version};${TOOL_NAME};${ps}`,
      preferredFamily: swap(en('preferredFamily')) || newFamily,
      compatibleFullName: swap(en('compatibleFullName')) || `${newFamily} ${style}`,
      wwsFamily: swap(en('wwsFamily')) || newFamily,
      preferredSubfamily: en('preferredSubfamily') || en('fontSubfamily') || style,
    };
    const alwaysSet = new Set(['copyright', 'fontFamily', 'fullName', 'postScriptName', 'uniqueID']);
    // opentype.js writes records for all three platforms and fills missing ones with its
    // own guesses (e.g. "manufacturer: full name" for ID 3), so set those keys everywhere.
    const writerFills = ['uniqueID', 'postScriptName', 'preferredFamily', 'preferredSubfamily'];

    for (const p of PLATFORMS) {
      const existed = !!font.names[p];
      const table = font.names[p] || (font.names[p] = {});
      for (const key of Object.keys(values)) {
        const set = existed ? (table[key] || alwaysSet.has(key)) : writerFills.includes(key);
        if (set) table[key] = { en: values[key] };
      }
    }
    return { postScriptName: ps, fullName: values.fullName };
  }

  /** CFF glyph names must be unique ASCII [A-Za-z0-9._], max 63 chars. */
  function glyphNameFor(g, i, used) {
    let name = g.name ? String(g.name).replace(/[^A-Za-z0-9._]/g, '').slice(0, 63) : '';
    if (i === 0) name = '.notdef';
    if (!name) {
      const u = g.unicode;
      name = u === undefined ? `glyph${i}` : u <= 0xffff ? `uni${u.toString(16).toUpperCase().padStart(4, '0')}` : `u${u.toString(16).toUpperCase()}`;
    }
    let candidate = name;
    let k = 1;
    while (used.has(candidate)) candidate = `${name}.${k++}`;
    used.add(candidate);
    return candidate;
  }

  /**
   * Build one monospaced font.
   * @param {object} entry     result of inspect()
   * @param {object} settings  { cellRatio, squeeze, margin, center, removeLigatures, newFamily }
   * @returns {{buffer: ArrayBuffer, fileName: string, notes: string[]}}
   */
  function build(entry, settings) {
    const font = opentype.parse(entry.buffer.slice(0));
    const cell = Math.round(settings.cellRatio * font.unitsPerEm);
    const notes = [];

    // 1. Read every original outline before changing anything (composites resolve from components).
    const originals = [];
    for (let i = 0; i < font.glyphs.length; i++) {
      const g = font.glyphs.get(i);
      originals.push({ cmds: g.path.commands.map((c) => Object.assign({}, c)), aw: g.advanceWidth || 0 });
    }

    // 2. Fit each glyph into the cell.
    const used = new Set();
    let squeezed = 0;
    for (let i = 0; i < font.glyphs.length; i++) {
      const g = font.glyphs.get(i);
      const r = fitGlyph(originals[i].cmds, originals[i].aw, cell, settings, stemFor(entry.stems, g));
      const path = new opentype.Path();
      path.commands = r.commands;
      g.path = path;
      g.advanceWidth = r.advanceWidth;
      const bb = bboxOf(r.commands);
      g.leftSideBearing = bb ? bb.xMin : 0;
      if (bb) Object.assign(g, bb);
      g.name = glyphNameFor(g, i, used);
      if (r.kind === 'squeezed') squeezed++;
    }
    if (squeezed) notes.push(`${squeezed} wide glyphs squeezed to fit.`);

    // 3. Tables: no kerning, no variations, no hinting-only or SVG data.
    font.kerningPairs = {};
    for (const t of ['gpos', 'gdef', 'kern', 'fvar', 'gvar', 'cvar', 'avar', 'stat', 'svg', 'gasp', 'cvt', 'fpgm', 'prep']) {
      delete font.tables[t];
    }
    if (entry.hasGPOS || entry.hasKern) notes.push('Kerning and other GPOS positioning removed.');
    if (settings.removeLigatures && font.tables.gsub) {
      const removed = removeLigatureFeatures(font.tables.gsub);
      if (removed.length) notes.push(`Ligature features removed: ${removed.join(', ')}.`);
    }
    if (font.tables.post) font.tables.post.isFixedPitch = 1;
    const os2 = font.tables.os2;
    if (os2) os2.xAvgCharWidth = cell;

    // 4. Names.
    const names = renameFont(font, entry, settings.newFamily);

    // 5. Write. GSUB is kept when opentype.js can encode it; otherwise drop it and say so.
    let buffer;
    try {
      buffer = font.toArrayBuffer();
    } catch (err) {
      if (!font.tables.gsub) throw err;
      delete font.tables.gsub;
      buffer = font.toArrayBuffer();
      notes.push(`GSUB features could not be written and were dropped (${err.message}).`);
    }

    // 6. Patch bytes opentype.js writes with defaults.
    patchOutput(buffer, entry.buffer, cell);

    const fileName = `${names.postScriptName}.otf`;
    return { buffer, fileName, cell, notes, postScriptName: names.postScriptName, fullName: names.fullName };
  }

  /** Bring over head/post/OS2 fields from the source and set the monospace flags. */
  function patchOutput(outBuffer, srcBuffer, cell) {
    const out = new DataView(outBuffer);
    const src = new DataView(srcBuffer);
    const ot = tableDirectory(out);
    const st = tableDirectory(src);

    // head: fontRevision (4..8), macStyle (44..46)
    const rev = readBytes(src, st, 'head', 4, 4);
    if (rev) writeBytes(out, ot, 'head', 4, rev);
    const macStyle = readBytes(src, st, 'head', 44, 2);
    if (macStyle) writeBytes(out, ot, 'head', 44, macStyle);

    // hhea: lineGap (8..10), caretSlopeRise/Run, caretOffset (18..24)
    const lineGap = readBytes(src, st, 'hhea', 8, 2);
    if (lineGap) writeBytes(out, ot, 'hhea', 8, lineGap);
    const caret = readBytes(src, st, 'hhea', 18, 6);
    if (caret) writeBytes(out, ot, 'hhea', 18, caret);

    // post: italicAngle, underlinePosition, underlineThickness (4..12), isFixedPitch (12..16)
    const postBits = readBytes(src, st, 'post', 4, 8);
    if (postBits) writeBytes(out, ot, 'post', 4, postBits);
    writeBytes(out, ot, 'post', 12, [0, 0, 0, 1]);

    if (ot['OS/2']) {
      // xAvgCharWidth (2..4)
      writeBytes(out, ot, 'OS/2', 2, [(cell >> 8) & 0xff, cell & 0xff]);
      // usWeightClass, usWidthClass, fsType (4..10)
      const w = readBytes(src, st, 'OS/2', 4, 6);
      if (w) writeBytes(out, ot, 'OS/2', 4, w);
      // panose (32..42): mark as monospaced
      const panose = readBytes(src, st, 'OS/2', 32, 10) || [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      if (panose[0] === 2) {
        panose[3] = 9; // Latin Text: proportion = monospaced
      } else if (panose[0] === 3) {
        panose[3] = 3; // Latin Hand Written: spacing = monospaced
      } else if (panose[0] <= 1) {
        panose[0] = 2; // "any"/"no fit" -> Latin Text, so the proportion digit means something
        panose[3] = 9;
      }
      writeBytes(out, ot, 'OS/2', 32, panose);
      // fsSelection (62..64)
      const fs = readBytes(src, st, 'OS/2', 62, 2);
      if (fs) writeBytes(out, ot, 'OS/2', 62, fs);
    }
    fixChecksums(out);
  }

  /** Text for the OFL.txt bundled in the zip when the user did not upload one. */
  function makeOFLText(entries, licenseBody) {
    const lines = [...new Set(entries.map((e) => e.copyright).filter(Boolean))];
    return [
      lines.join('\n'),
      '',
      'This Font Software is licensed under the SIL Open Font License, Version 1.1.',
      'This license is copied below, and is also available with a FAQ at:',
      'https://openfontlicense.org',
      '',
      '',
      licenseBody.trim(),
      '',
    ].join('\n');
  }

  /** Short changelog bundled next to the fonts. */
  function makeNotesText(entries, settings, results) {
    const pct = Math.round(settings.cellRatio * 1000) / 10;
    const out = [
      `${settings.newFamily}`,
      '='.repeat(settings.newFamily.length),
      '',
      `Monospaced derivative of ${[...new Set(entries.map((e) => e.family))].join(', ')}, made with ${TOOL_NAME}.`,
      'It is licensed under the SIL Open Font License 1.1 (see OFL.txt), like the original.',
      '',
      'Changes from the original:',
      `- Every glyph's advance width set to ${pct}% of the em (one shared cell for all styles).`,
      `- Glyphs centered by ${settings.center === 'ink' ? 'their outline bounding box' : 'their original advance width'}.`,
      settings.squeeze
        ? `- Glyphs wider than the cell (minus a ${Math.round(settings.margin * 100)}% margin) squeezed horizontally${settings.keepWeight ? ', then thickened sideways to keep their stem weight' : ''}.`
        : '- Wide glyphs left as drawn (they may overflow their cell).',
      '- Zero-width combining marks kept zero-width.',
      '- Kerning removed. post.isFixedPitch = 1, OS/2 PANOSE proportion = monospaced.',
      settings.removeLigatures ? '- Ligature features (liga, dlig, clig, hlig) removed.' : null,
      '- Outlines rewritten as CFF (.otf); original hinting is not kept.',
      '- Family renamed; original copyright kept in name ID 0.',
      '',
      'Files:',
      ...results.map((r) => `- ${r.fileName}${r.notes.length ? ` (${r.notes.join(' ')})` : ''}`),
      '',
    ];
    return out.filter((l) => l !== null).join('\n');
  }

  return {
    getName,
    psSafe,
    classifyLicense,
    findReservedNames,
    parseOFL,
    inspect,
    averageWidth,
    bboxOf,
    fitGlyph,
    measureStems,
    emboldenX,
    makePreviewer,
    report,
    removeLigatureFeatures,
    build,
    makeOFLText,
    makeNotesText,
    styleSlug,
  };
}));
