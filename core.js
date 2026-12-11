/*
 * Monospacer core: font inspection, license checks, glyph transforms, export.
 * No DOM access here, so the same file runs in the browser and in Node tests.
 *
 * Browser: loaded after opentype.js, exposes window.Monospacer.
 * Node:    const Monospacer = require('./core.js')(require('opentype.js'), paper);
 *          (paper.js is optional; without it serif bars are skipped)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory;
  } else {
    root.Monospacer = factory(root.opentype, root.paper);
  }
}(typeof self !== 'undefined' ? self : this, function (opentype, paperLib) {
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
      barMetrics: measureBarMetrics(font),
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

  /** Which stem width applies to a glyph: uppercase letters use the "H" stem. */
  function stemFor(stems, glyph) {
    const u = glyph && glyph.unicode;
    if (u === undefined || !stems) return stems ? stems.lower : 0;
    const ch = String.fromCodePoint(u);
    return ch !== ch.toLowerCase() && ch === ch.toUpperCase() ? stems.upper : stems.lower;
  }

  // ---------------------------------------------------------------------------
  // Stroke-aware weight restoration for squeezed glyphs
  //
  // Squeezing by k thins each stroke by a factor that depends on its direction: vertical
  // stems lose the most (to k), diagonals less, horizontal bars nothing. We measure every
  // stroke of the original outline once (thickness along its normal, and the white gap
  // beside it), then after squeezing move each outline point sideways so its stroke regains
  // a chosen share of what it lost. Each stroke returns toward its own thickness, so thin
  // and thick strokes keep their contrast.

  const strokeCache = new WeakMap();

  function sub(a, b) { return { x: a.x - b.x, y: a.y - b.y }; }
  function unit(v) { const l = Math.hypot(v.x, v.y); return l ? { x: v.x / l, y: v.y / l } : null; }

  /** Distance along a ray to the nearest outline edge (beyond `minDist`), or Infinity. */
  function rayHit(polys, px, py, dx, dy, minDist) {
    let best = Infinity;
    for (const pts of polys) {
      for (let i = 0; i < pts.length; i++) {
        const [ax, ay] = pts[i];
        const [bx, by] = pts[(i + 1) % pts.length];
        const ex = bx - ax, ey = by - ay;
        const den = dx * ey - dy * ex;
        if (Math.abs(den) < 1e-9) continue;
        const wx = ax - px, wy = ay - py;
        const sDist = (wx * ey - wy * ex) / den;
        const u = (wx * dy - wy * dx) / den;
        if (sDist > minDist && u >= 0 && u <= 1 && sDist < best) best = sDist;
      }
    }
    return best;
  }

  /**
   * Measure the strokes of an outline. Returns per-contour on-curve points (with the command
   * fields that hold them) and segments, each with an outward normal n, stroke thickness t
   * and white gap g, all in the original (unsqueezed) geometry.
   */
  function analyzeStrokes(cmds) {
    const cached = strokeCache.get(cmds);
    if (cached) return cached;
    const polys = flatten(cmds, 8);
    let area = 0;
    for (const pts of polys) {
      for (let i = 0; i < pts.length; i++) {
        const [ax, ay] = pts[i];
        const [bx, by] = pts[(i + 1) % pts.length];
        area += ax * by - bx * ay;
      }
    }
    // Ink lies left of the direction of travel for counter-clockwise ("PostScript") outlines.
    const outward = area >= 0 ? (t) => ({ x: t.y, y: -t.x }) : (t) => ({ x: -t.y, y: t.x });
    const probe = (pt, n) => ({
      n,
      t: rayHit(polys, pt.x, pt.y, -n.x, -n.y, 0.5),
      g: rayHit(polys, pt.x, pt.y, n.x, n.y, 0.5),
    });

    const contours = [];
    let cur = null;
    cmds.forEach((c, ci) => {
      if (c.type === 'M') {
        cur = { on: [{ x: c.x, y: c.y, refs: [ci] }], segs: [] };
        contours.push(cur);
        return;
      }
      if (!cur) return;
      if (c.type === 'Z') {
        const first = cur.on[0];
        const last = cur.on[cur.on.length - 1];
        if (cur.on.length > 1 && Math.abs(first.x - last.x) < 1e-6 && Math.abs(first.y - last.y) < 1e-6) {
          // Explicit closing point: merge it into the start point.
          first.refs.push(...last.refs);
          cur.on.pop();
          cur.segs[cur.segs.length - 1].j = 0;
        } else if (cur.on.length > 1) {
          cur.segs.push({ i: cur.on.length - 1, j: 0, type: 'L', ci: -1 });
        }
        cur = null;
        return;
      }
      const i = cur.on.length - 1;
      cur.on.push({ x: c.x, y: c.y, refs: [ci] });
      cur.segs.push({ i, j: i + 1, type: c.type, ci });
    });

    for (const ct of contours) {
      const n = ct.on.length;
      if (n < 2) { ct.skip = true; continue; }
      for (const sg of ct.segs) {
        const p0 = ct.on[sg.i], p1 = ct.on[sg.j];
        const c = sg.ci >= 0 ? cmds[sg.ci] : null;
        let mid, tan, t0, t1;
        if (sg.type === 'Q') {
          const q = { x: c.x1, y: c.y1 };
          mid = { x: 0.25 * p0.x + 0.5 * q.x + 0.25 * p1.x, y: 0.25 * p0.y + 0.5 * q.y + 0.25 * p1.y };
          tan = sub(p1, p0);
          t0 = unit(sub(q, p0)) || unit(sub(p1, p0));
          t1 = unit(sub(p1, q)) || unit(sub(p1, p0));
        } else if (sg.type === 'C') {
          const a = { x: c.x1, y: c.y1 }, b = { x: c.x2, y: c.y2 };
          mid = { x: (p0.x + 3 * a.x + 3 * b.x + p1.x) / 8, y: (p0.y + 3 * a.y + 3 * b.y + p1.y) / 8 };
          tan = { x: p1.x - p0.x + b.x - a.x, y: p1.y - p0.y + b.y - a.y };
          t0 = unit(sub(a, p0)) || unit(sub(b, p0)) || unit(sub(p1, p0));
          t1 = unit(sub(p1, b)) || unit(sub(p1, a)) || unit(sub(p1, p0));
        } else {
          mid = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
          tan = sub(p1, p0);
          t0 = t1 = unit(tan);
        }
        sg.tStart = t0;
        sg.tEnd = t1;
        const u = unit(tan);
        sg.probe = u ? probe(mid, outward(u)) : null;
      }
      // Smooth points (tangent continues through them) are probed on the spot; corners
      // borrow from their two segments.
      const segIn = new Array(n), segOut = new Array(n);
      for (const sg of ct.segs) { segOut[sg.i] = sg; segIn[sg.j] = sg; }
      ct.on.forEach((pt, idx) => {
        pt.segIn = segIn[idx];
        pt.segOut = segOut[idx];
        const a = pt.segIn && pt.segIn.tEnd, b = pt.segOut && pt.segOut.tStart;
        if (a && b && a.x * b.x + a.y * b.y > 0.9) {
          const u = unit({ x: a.x + b.x, y: a.y + b.y });
          pt.probe = u ? probe(pt, outward(u)) : null;
        }
      });
      shareStraightRuns(ct);
    }
    const result = { contours };
    strokeCache.set(cmds, result);
    return result;
  }

  /**
   * A straight edge drawn as several segments (common where a stem meets an arch, as in m)
   * gets one thickness for all of them. Otherwise each part would be thickened by a different
   * amount and the edge would bend, changing its angle.
   */
  function shareStraightRuns(ct) {
    const segs = ct.segs;
    const m = segs.length;
    const dot = (a, b) => a.x * b.x + a.y * b.y;
    const straight = (sg) => sg.probe && sg.tStart && sg.tEnd && dot(sg.tStart, sg.tEnd) > 0.995;
    const parent = segs.map((_, k) => k);
    const find = (k) => (parent[k] === k ? k : (parent[k] = find(parent[k])));
    for (let k = 0; k < m; k++) {
      const a = segs[k], b = segs[(k + 1) % m];
      if (a !== b && a.j === b.i && straight(a) && straight(b) && dot(a.tEnd, b.tStart) > 0.995) {
        parent[find(k)] = find((k + 1) % m);
      }
    }
    const best = new Map(); // root -> [length, probe]
    segs.forEach((sg, k) => {
      if (!straight(sg)) return;
      const p0 = ct.on[sg.i], p1 = ct.on[sg.j];
      const len = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      const r = find(k);
      if (!best.has(r) || best.get(r)[0] < len) best.set(r, [len, sg.probe]);
    });
    const groupOf = new Map();
    segs.forEach((sg, k) => {
      if (!straight(sg)) return;
      sg.probe = best.get(find(k))[1];
      groupOf.set(sg, find(k));
    });
    for (const pt of ct.on) {
      if (pt.segIn && pt.segOut && groupOf.has(pt.segIn) && groupOf.get(pt.segIn) === groupOf.get(pt.segOut)) {
        pt.probe = pt.segIn.probe;
      }
    }
  }

  /** Horizontal shift (and its weight) that restores `amount` of one stroke's lost thickness. */
  function strokeShift(pr, k, amount, maxT) {
    if (!pr || !isFinite(pr.t)) return { a: 0, w: 0 };
    const fx = pr.n.x / k;
    const len = Math.hypot(fx, pr.n.y);
    const f = 1 / len;          // thickness factor of this stroke after squeezing
    const nx = fx / len;        // x part of the squeezed stroke's normal
    const w = Math.abs(nx);
    if (w < 0.15) return { a: 0, w };
    const t = Math.min(pr.t, maxT);
    let p = (amount * (t - t * f)) / 2; // per side
    // Keep the white space next to this stroke at least half its squeezed width.
    if (isFinite(pr.g)) p = Math.min(p, (pr.g * f) / 4);
    return { a: (Math.sign(nx) * p) / w, w };
  }

  /** Squeeze by k around x0, then move points so strokes regain `amount` of lost weight. */
  function squeezeRestore(cmds, an, k, x0, amount, maxT) {
    const out = mapCommands(cmds, (x) => (x - x0) * k, false);
    if (amount <= 0) return out;
    const shiftOf = (pr) => strokeShift(pr, k, amount, maxT);
    for (const ct of an.contours) {
      if (ct.skip) continue;
      const shifts = ct.on.map((pt) => {
        if (pt.probe) return shiftOf(pt.probe).a;
        let sum = 0, wsum = 0;
        for (const sg of [pt.segIn, pt.segOut]) {
          if (!sg) continue;
          const r = shiftOf(sg.probe);
          sum += r.a * r.w;
          wsum += r.w;
        }
        return wsum ? sum / wsum : 0;
      });
      ct.on.forEach((pt, idx) => { for (const ci of pt.refs) out[ci].x += shifts[idx]; });
      for (const sg of ct.segs) {
        if (sg.ci < 0) continue;
        const c = out[sg.ci];
        if (sg.type === 'Q') c.x1 += (shifts[sg.i] + shifts[sg.j]) / 2;
        else if (sg.type === 'C') { c.x1 += shifts[sg.i]; c.x2 += shifts[sg.j]; }
      }
    }
    return out;
  }


  // ---------------------------------------------------------------------------
  // Serif bars for narrow letters (i, j, l, r, I, 1)
  //
  // Everything is measured from the font: where each glyph's stem is, how thick the
  // font's horizontal strokes are (t and H crossbars), and whether a serif already exists
  // at each position. Bars are drawn as rectangles in an upright copy of the glyph (italics
  // are un-slanted first), merged into the outline with paper.js, then slanted back.

  /** Which bars each letter can get. top: flag (left) or full bar; bottom: full bar or stub. */
  const BAR_RECIPES = {
    I: { top: 'full', bottom: 'full', caps: true },
    i: { top: 'flag', bottom: 'full' },
    j: { top: 'flag' },
    l: { top: 'flag', bottom: 'full' },
    r: { top: 'flag', bottom: 'stub' },
    1: { bottom: 'full', caps: true },
  };

  const DEFAULT_BARS = {
    on: true,
    glyphs: {
      I: { top: true, bottom: true },
      i: { top: true, bottom: true },
      j: { top: true, bottom: false },
      l: { top: true, bottom: true },
      r: { top: false, bottom: true },
      1: { top: false, bottom: true },
    },
    length: 0.72,    // full bars, share of the cell
    flag: 0.28,      // how far a top flag reaches left of the stem, share of the cell
    stub: 0.22,      // how far the r's short bar reaches each side of the stem
    thickness: 1,    // multiplier on the measured horizontal stroke thickness
  };

  /** Pairs of crossings -> ink runs [[a, b], ...]. */
  function runsFrom(xs) {
    const out = [];
    for (let i = 0; i + 1 < xs.length; i += 2) out.push([xs[i], xs[i + 1]]);
    return out;
  }

  function swapXY(cmds) {
    return cmds.map((c) => {
      const o = { type: c.type };
      if (c.type !== 'Z') { o.x = c.y; o.y = c.x; }
      if (c.type === 'Q' || c.type === 'C') { o.x1 = c.y1; o.y1 = c.x1; }
      if (c.type === 'C') { o.x2 = c.y2; o.y2 = c.x2; }
      return o;
    });
  }

  /** Ink runs along a vertical line at x, as [[yBottom, yTop], ...]. */
  function columnRuns(cmds, x) {
    return runsFrom(scanline(swapXY(cmds), x));
  }

  /** Move points horizontally by a function of (x, y): used to un-slant and re-slant italics. */
  function shearX(cmds, tan) {
    if (!tan) return cmds;
    return cmds.map((c) => {
      const o = Object.assign({}, c);
      if (c.type !== 'Z') o.x = c.x + c.y * tan;
      if (c.type === 'Q' || c.type === 'C') o.x1 = c.x1 + c.y1 * tan;
      if (c.type === 'C') o.x2 = c.x2 + c.y2 * tan;
      return o;
    });
  }

  /** Thickness of the font's horizontal strokes, and its slant. */
  function measureBarMetrics(font) {
    const os2 = font.tables.os2 || {};
    const outline = (ch) => { const g = font.charToGlyph(ch); return g && g.index ? g.path.commands : null; };
    const angle = (font.tables.post && font.tables.post.italicAngle) || 0;
    const declared = Math.tan((-angle * Math.PI) / 180); // > 0 for right-leaning italics
    const xHeight = os2.sxHeight || (outline('x') && bboxOf(outline('x')).yMax) || font.unitsPerEm * 0.5;
    const capHeight = os2.sCapHeight || (outline('H') && bboxOf(outline('H')).yMax) || font.unitsPerEm * 0.7;
    // The declared italic angle is often rounded (Arimo says 12°, its stems lean 11°), so
    // measure the lean of straight stems: both edges of l, n's left stem, H's left stem.
    const leans = [];
    const lean = (ch, y1, y2) => {
      const o = outline(ch);
      if (!o) return;
      const a = runsFrom(scanline(o, y1))[0];
      const b = runsFrom(scanline(o, y2))[0];
      if (!a || !b) return;
      leans.push((b[0] - a[0]) / (y2 - y1), (b[1] - a[1]) / (y2 - y1));
    };
    lean('l', xHeight * 0.2, xHeight * 0.8);
    lean('n', xHeight * 0.15, xHeight * 0.55);
    lean('H', capHeight * 0.15, capHeight * 0.4);
    leans.sort((a, b) => a - b);
    const measured = leans.length ? leans[Math.floor(leans.length / 2)] : NaN;
    // Trust the measurement when it's plausible (within ~6° of the declared angle).
    const tan = isFinite(measured) && Math.abs(measured - declared) < 0.1 ? measured : declared;
    const stems = measureStems(font);

    // Crossbar of t: vertical slice halfway between the stem and the bar's right end.
    let lcBar = 0;
    const t = outline('t');
    if (t) {
      const up = shearX(t, -tan);
      const stem = runsFrom(scanline(up, xHeight * 0.4))[0];
      const bb = bboxOf(up);
      if (stem && bb.xMax > stem[1]) {
        const runs = columnRuns(up, (stem[1] + bb.xMax) / 2);
        const bar = runs.filter(([a, b]) => b > xHeight * 0.5).pop();
        if (bar) lcBar = bar[1] - bar[0];
      }
    }
    // Crossbar of H: vertical slice through the middle.
    let capBar = 0;
    const H = outline('H');
    if (H) {
      const up = shearX(H, -tan);
      const bb = bboxOf(up);
      const runs = columnRuns(up, (bb.xMin + bb.xMax) / 2);
      const bar = runs.sort((a, b) => Math.abs((a[0] + a[1]) / 2 - capHeight / 2) - Math.abs((b[0] + b[1]) / 2 - capHeight / 2))[0];
      if (bar) capBar = bar[1] - bar[0];
    }
    const sane = (v, stem) => (v > stem * 0.2 && v < stem * 1.5 ? v : stem * 0.8);
    return {
      lcBar: sane(lcBar, stems.lower),
      capBar: sane(capBar, stems.upper),
      xHeight,
      capHeight,
      slant: tan,
    };
  }

  /** The bar recipe key for a glyph: i, í, ı and ĩ all count as "i". */
  function barKey(glyph) {
    const u = glyph && glyph.unicode;
    if (u === undefined) return null;
    if (u === 0x131) return 'i'; // dotless i
    if (u === 0x237) return 'j'; // dotless j
    const base = String.fromCodePoint(u).normalize('NFD')[0];
    return BAR_RECIPES[base] ? base : null;
  }

  let paperReady = false;
  function getPaper() {
    const p = paperLib || (typeof self !== 'undefined' ? self.paper : null);
    if (!p) return null;
    if (!paperReady) { p.setup(new p.Size(1, 1)); paperReady = true; }
    return p;
  }

  function signedArea(cmds) {
    let area = 0;
    for (const pts of flatten(cmds, 4)) {
      for (let i = 0; i < pts.length; i++) {
        const [ax, ay] = pts[i];
        const [bx, by] = pts[(i + 1) % pts.length];
        area += ax * by - bx * ay;
      }
    }
    return area;
  }

  function toPathData(cmds) {
    return cmds.map((c) => {
      if (c.type === 'M' || c.type === 'L') return `${c.type}${c.x} ${c.y}`;
      if (c.type === 'Q') return `Q${c.x1} ${c.y1} ${c.x} ${c.y}`;
      if (c.type === 'C') return `C${c.x1} ${c.y1} ${c.x2} ${c.y2} ${c.x} ${c.y}`;
      return 'Z';
    }).join('');
  }

  function fromPaper(item) {
    const out = [];
    const paths = item.children ? item.children : [item];
    for (const path of paths) {
      const segs = path.segments;
      if (!segs || segs.length < 2) continue;
      out.push({ type: 'M', x: segs[0].point.x, y: segs[0].point.y });
      const n = segs.length;
      for (let i = 1; i <= n; i++) {
        const a = segs[i - 1];
        const b = segs[i % n];
        const straight = a.handleOut.isZero() && b.handleIn.isZero();
        if (straight) {
          if (i < n) out.push({ type: 'L', x: b.point.x, y: b.point.y });
        } else {
          out.push({
            type: 'C',
            x1: a.point.x + a.handleOut.x, y1: a.point.y + a.handleOut.y,
            x2: b.point.x + b.handleIn.x, y2: b.point.y + b.handleIn.y,
            x: b.point.x, y: b.point.y,
          });
        }
      }
      out.push({ type: 'Z' });
    }
    return out;
  }

  /** Union of an outline and some rectangles [x1, y1, x2, y2], keeping the outline's direction. */
  function uniteRects(cmds, rects) {
    const paper = getPaper();
    if (!paper) return null;
    let shape = new paper.CompoundPath({ pathData: toPathData(cmds), insert: false, fillRule: 'nonzero' });
    for (const [x1, y1, x2, y2] of rects) {
      const rect = new paper.Path.Rectangle({ from: [x1, y1], to: [x2, y2], insert: false });
      const merged = shape.unite(rect, { insert: false });
      shape = merged;
    }
    let out = fromPaper(shape);
    if (Math.sign(signedArea(out)) !== Math.sign(signedArea(cmds))) {
      if (shape.children) shape.children.forEach((c) => c.reverse()); else shape.reverse();
      out = fromPaper(shape);
    }
    return out;
  }

  /**
   * Add serif bars to one fitted glyph. Returns null if the glyph doesn't get bars.
   * @param {Array} cmds  fitted commands (already in the cell)
   * @param {object} glyph  opentype.js glyph (for its Unicode value)
   * @param {number} cell
   * @param {object} bars  settings, see DEFAULT_BARS
   * @param {object} m     entry.barMetrics
   * @returns {{commands, added: string[], skipped: string[]}|null}
   */
  function addBars(cmds, glyph, cell, bars, m) {
    if (!bars || !bars.on || !m || !cmds.length) return null;
    const key = barKey(glyph);
    if (!key) return null;
    const recipe = BAR_RECIPES[key];
    const want = bars.glyphs[key] || {};
    const doTop = recipe.top && want.top;
    const doBottom = recipe.bottom && want.bottom;
    if (!doTop && !doBottom) return null;

    let up = shearX(cmds, -m.slant);
    const th = (recipe.caps ? m.capBar : m.lcBar) * (bars.thickness || 1);
    const ref = recipe.caps ? m.capHeight : m.xHeight;
    const probeY = key === 'r' || key === '1' ? ref * 0.3 : ref * 0.5;

    // Stem: first ink run at probe height, and its vertical extent.
    const stem = runsFrom(scanline(up, probeY))[0];
    if (!stem) return null;
    const [sL, sR] = stem;
    const sw = sR - sL;
    const mid = (sL + sR) / 2;
    const extent = columnRuns(up, mid).find(([a, b]) => a <= probeY && b >= probeY);
    if (!extent) return null;
    const [bottom, top] = extent;

    // Existing serifs: ink much wider than the stem just inside the stem's ends.
    const runAt = (y) => runsFrom(scanline(up, y)).find(([a, b]) => a <= mid && b >= mid);
    const footRun = runAt(bottom + th * 0.5);
    const headRun = runAt(top - th * 0.5);
    const hasFoot = footRun && footRun[1] - footRun[0] > sw * 1.5;
    const hasHead = headRun && (sL - headRun[0] > sw * 0.4 || headRun[1] - headRun[0] > sw * 1.5);

    const added = [];
    const skipped = [];
    const rects = [];
    const L = bars.length * cell;
    const edge = cell * 0.04;
    const fullBottom = doBottom && recipe.bottom === 'full' && !hasFoot;
    // The cell's center line, in upright coordinates. For italics it is the slanted axis
    // through the cell's center at half the stem height, so bars sit evenly once re-slanted.
    const cu = cell / 2 - (ref / 2) * m.slant;
    // Keep a bar inside the cell after re-slanting (its corners move by y * slant).
    const clampRect = ([x1, y1, x2, y2]) => {
      const lo = Math.min(y1 * m.slant, y2 * m.slant);
      const hi = Math.max(y1 * m.slant, y2 * m.slant);
      return [Math.max(x1, edge - lo), y1, Math.min(x2, cell - edge - hi), y2];
    };

    // With a centered bottom bar and a flag on the left, nudge the stem right so the
    // letter balances (as monospace designs do), then lay bars out on the cell.
    if (fullBottom) {
      const flagShift = doTop && recipe.top === 'flag' && !hasHead ? bars.flag * cell * 0.18 : 0;
      const dx = cu + flagShift - mid;
      up = mapCommands(up, (x) => x + dx, false);
      return finish(dx);
    }
    return finish(0);

    function finish(dx) {
      const l = sL + dx, r = sR + dx;
      if (doTop) {
        if (hasHead) skipped.push('top');
        else if (recipe.top === 'flag') {
          rects.push(clampRect([l - bars.flag * cell, top - th, r, top]));
          added.push('top');
        } else {
          rects.push(clampRect([cu - L / 2, top - th, cu + L / 2, top]));
          added.push('top');
        }
      }
      if (doBottom) {
        if (hasFoot) skipped.push('bottom');
        else if (recipe.bottom === 'full') {
          rects.push(clampRect([cu - L / 2, bottom, cu + L / 2, bottom + th]));
          added.push('bottom');
        } else {
          rects.push(clampRect([l - bars.stub * cell, bottom, r + bars.stub * cell, bottom + th]));
          added.push('bottom');
        }
      }
      if (!rects.length) return { commands: null, added, skipped };
      const merged = uniteRects(up, rects);
      if (!merged) return { commands: null, added: [], skipped, missingPaper: true };
      let out = shearX(merged, m.slant);
      let b = bboxOf(out);
      const room = cell - 2 * edge;
      if (b.xMax - b.xMin > room) {
        // Bars plus a wide accent (ĺ, ľ in italics) don't fit: squeeze the whole glyph a little.
        const k = room / (b.xMax - b.xMin);
        out = mapCommands(out, (x) => b.xMin + (x - b.xMin) * k, false);
        b = bboxOf(out);
      }
      let shift = 0;
      if (!fullBottom || b.xMax - b.xMin > cell) {
        // No bar anchors the layout (or nothing fits anyway): center the ink in the cell.
        shift = (cell - (b.xMax - b.xMin)) / 2 - b.xMin;
      } else if (b.xMin < 0) {
        shift = -b.xMin; // e.g. an accent sticking out: nudge the whole glyph back in
      } else if (b.xMax > cell) {
        shift = cell - b.xMax;
      }
      return { commands: mapCommands(out, (x) => x + shift), added, skipped };
    }
  }

  /** Upright copy of an outline (italic slant removed), cached so stroke analysis stays cached. */
  const uprightCache = new WeakMap();
  function upright(cmds, slant) {
    if (!slant) return cmds;
    const hit = uprightCache.get(cmds);
    if (hit && hit.slant === slant) return hit.cmds;
    const up = shearX(cmds, -slant);
    uprightCache.set(cmds, { slant, cmds: up });
    return up;
  }

  /**
   * Fit one glyph into a cell.
   * @param {Array} cmds   original path commands
   * @param {number} aw    original advance width
   * @param {number} cell  target advance width (font units)
   * @param {object} s     { squeeze: bool, weight: 0..1, margin: 0..0.3, center: 'advance'|'ink' }
   *                       weight = share of lost stroke thickness to restore after squeezing
   * @param {number} stem  vertical stem width of this glyph's kind (caps the restoration)
   * @param {number} slant tan of the italic angle (> 0 leans right); squeezing keeps it
   * @returns {{commands, advanceWidth, kind, scale}}
   *   kind: empty | mark | fit | squeezed | overflow
   */
  function fitGlyph(cmds, aw, cell, s, stem = 0, slant = 0) {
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
      // Italics are squeezed upright and slanted back: scaling x alone would also scale the
      // slant (an 11° italic squeezed to 65% would lean only 7°).
      const up = upright(cmds, slant);
      const ub = bboxOf(up);
      const reslant = (c) => (slant ? shearX(c, slant) : c);
      // Restore stroke weight: squeeze, then thicken each stroke by a share of what it lost.
      const amount = s.weight === undefined ? (s.keepWeight ? 1 : 0) : s.weight;
      const restore = amount > 0 && stem > 0;
      const an = restore ? analyzeStrokes(up) : null;
      const maxT = stem * 1.3;
      const shapeAt = (k) => reslant(restore
        ? squeezeRestore(up, an, k, ub.xMin, amount, maxT)
        : mapCommands(up, (x) => (x - ub.xMin) * k, false));
      const widthOf = (c) => { const b = bboxOf(c); return b.xMax - b.xMin; };
      // The final width depends on k (restoration and slant add to it), so search for the
      // k that lands on maxInk. Width is close to linear in k, so the secant method is quick.
      let k0 = maxInk / ink;
      let shape = shapeAt(k0);
      let w0 = widthOf(shape);
      let k1 = k0 * (maxInk / w0);
      for (let iter = 0; iter < 8 && Math.abs(w0 - maxInk) >= 0.5; iter++) {
        k1 = Math.min(1, Math.max(0.05, k1));
        const next = shapeAt(k1);
        const w1 = widthOf(next);
        shape = next;
        if (Math.abs(w1 - maxInk) < 0.5 || Math.abs(w1 - w0) < 1e-6) { k0 = k1; w0 = w1; break; }
        const k2 = k1 + ((maxInk - w1) * (k1 - k0)) / (w1 - w0);
        k0 = k1; w0 = w1; k1 = k2;
      }
      let b = bboxOf(shape);
      if (b.xMax - b.xMin > maxInk + 0.5) {
        // Still a little wide (e.g. the slant alone is wider than the cell): finish with a plain squeeze.
        const f = maxInk / (b.xMax - b.xMin);
        shape = mapCommands(shape, (x) => b.xMin + (x - b.xMin) * f, false);
        b = bboxOf(shape);
      }
      const dx = (cell - (b.xMax - b.xMin)) / 2 - b.xMin;
      return { commands: mapCommands(shape, (x) => x + dx), advanceWidth: cell, kind: 'squeezed', scale: k0 };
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

  /** Apply serif bars to a fitGlyph result (in place); records what happened in r.bars. */
  function withBars(r, g, cell, s, entry) {
    if (r.kind === 'empty' || r.kind === 'mark') return r;
    const b = addBars(r.commands, g, cell, s.bars, entry.barMetrics);
    if (b) {
      if (b.commands) r.commands = b.commands;
      r.bars = { added: b.added, skipped: b.skipped, missingPaper: !!b.missingPaper };
    }
    return r;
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
      const r = Object.assign({ glyph: g }, fitGlyph(orig.cmds, orig.aw, cell, s, stemFor(entry.stems, g), entry.barMetrics.slant));
      return withBars(r, g, cell, s, entry);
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
    let barred = 0;
    let noPaper = false;
    for (let i = 0; i < font.glyphs.length; i++) {
      const g = font.glyphs.get(i);
      const r = withBars(fitGlyph(originals[i].cmds, originals[i].aw, cell, settings, stemFor(entry.stems, g), entry.barMetrics.slant), g, cell, settings, entry);
      if (r.bars && r.bars.added.length) barred++;
      if (r.bars && r.bars.missingPaper) noPaper = true;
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
    if (barred) notes.push(`Serif bars added to ${barred} glyphs.`);
    if (noPaper) notes.push('Serif bars skipped: paper.js is not loaded.');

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
        ? `- Glyphs wider than the cell (minus a ${Math.round(settings.margin * 100)}% margin) squeezed horizontally${settings.weight > 0 ? `, then each stroke given back ${Math.round(settings.weight * 100)}% of the thickness it lost` : ''}.`
        : '- Wide glyphs left as drawn (they may overflow their cell).',
      settings.bars && settings.bars.on
        ? `- Flat serif bars added to narrow letters (${Object.keys(settings.bars.glyphs).filter((k) => settings.bars.glyphs[k].top || settings.bars.glyphs[k].bottom).join(', ')} and their accented forms) where the font has no serif, sized from its own stems and crossbars.`
        : null,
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
    analyzeStrokes,
    measureBarMetrics,
    addBars,
    barKey,
    BAR_RECIPES,
    DEFAULT_BARS,
    makePreviewer,
    report,
    removeLigatureFeatures,
    build,
    makeOFLText,
    makeNotesText,
    styleSlug,
  };
}));
