'use strict';
/**
 * 离线评测台：复现 app.js 的加载 → 检测 → 布局 → 输出全流程。
 * 用法：node bench/run.js [组名过滤] [--out=dir]
 */
const fs = require('fs');
const path = require('path');
const Core = require('../core');
const png = require('./png');

const SRC = process.env.LONGSHOT_TEST_DIR || 'D:/Downloads/test';
const PREVIEW_W = 720;
const DETECT_W = 480;
const MAX_UI_BAND = 0.30;
const CHROME_ROW_DIFF = 6;
const OUT_W = 1206;

function loadGroup(dir) {
  const files = fs.readdirSync(dir).filter(f => /\.png$/i.test(f)).sort();
  return files.map(f => {
    const img = png.read(path.join(dir, f));
    const tw = PREVIEW_W, th = Math.max(1, Math.round(img.height * tw / img.width));
    const thumb = png.resize(img, tw, th);
    const dh = Math.max(1, Math.round(img.height * DETECT_W / img.width));
    const dg = png.resize(img, DETECT_W, dh);
    const dgray = Core.toGray(dg.data, DETECT_W, dh);
    return {
      file: f, img, thumb, thumbH: th,
      gray: { width: DETECT_W, height: dh, data: dgray },
      offs: { overlap: 0, cutBottom: 0, cutTop: null, dir: 'over', seamShift: 0 },
      detail: null, lowConfidence: false,
    };
  });
}

function detectOverlap(a, b, recent) {
  const sc = a.gray.height / a.thumbH;
  const prior = (recent || []).map(v => v * sc);
  const r = Core.detectOverlap(a.gray, b.gray, {}, { recent: prior });
  const ov = r.ok ? Math.round(r.overlap / sc) : 0;
  return { ov, bestDiff: r.ok ? r.score : (r.score || Infinity), detail: r };
}

function seamDropsRows(ov, thumbH) {
  if (!ov || ov <= 0) return false;
  const btop = Math.round(Core.DEFAULTS.contentTopRatio * thumbH);
  return ov < btop;
}

function detectOcclusion(a, b) {
  const A = a.gray.data, B = b.gray.data;
  const W = a.gray.width, BH = b.gray.height, H = a.gray.height;
  if (W !== b.gray.width || H !== BH) return 0;
  const maxBand = Math.round(H * MAX_UI_BAND);
  const STEP = 4;
  let top = H;
  for (let k = 0; k < maxBand; k++) {
    const ya = H - 1 - k, yb = BH - 1 - k;
    let d = 0, n = 0;
    for (let x = 0; x < W; x += STEP) { d += Math.abs(A[ya * W + x] - B[yb * W + x]); n++; }
    if (n && d / n < CHROME_ROW_DIFF) top = ya; else break;
  }
  const rows = Math.max(0, H - top);
  return Math.max(0, Math.round(rows * a.thumbH / H));
}

function detectAll(items) {
  if (items.length) items[0].offs.overlap = 0;
  const recent = [];
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1], cur = items[i];
    const r = detectOverlap(prev, cur, recent);
    cur.offs.overlap = r.ov;
    cur.detail = r.detail;
    cur.lowConfidence = !!(r.detail && r.detail.lowConfidence) ||
      seamDropsRows(cur.offs.overlap, cur.thumbH);
    cur.offs.dir = 'over';
    if (cur.offs.overlap > 0 && cur.offs.overlap < cur.thumbH * 0.8) {
      recent.push(cur.offs.overlap);
      if (recent.length > 5) recent.shift();
    }
  }
  for (let i = 0; i < items.length; i++) {
    const ref = i > 0 ? items[i - 1] : items[i + 1];
    items[i].offs.cutBottom = ref ? detectOcclusion(items[i], ref) : 0;
  }
  return applyProfile(items);
}

/** 会话级结构分类 + 接缝复核（与 app.js detectAll 的第二阶段一致） */
function applyProfile(items) {
  if (items.length < 2) return null;
  const detH = items[0].gray.height;
  const raw = items.slice(1).map(it => it.offs.overlap * detH / it.thumbH);
  const profile = Core.chromeProfile(items.map(it => it.gray), raw, {});
  const refined = Core.refineSeams(items.map(it => it.gray), raw, profile, {});
  for (let i = 1; i < items.length; i++) {
    const it = items[i];
    const rec = refined.seams[i - 1];
    it.offs.overlap = Math.max(0, Math.round(refined.overlaps[i - 1] * it.thumbH / detH));
    it.verify = rec;
    it.noOverlap = !!rec.noOverlap;
    if (rec.noOverlap) it.lowConfidence = false;
    else if (rec.sharp || (rec.med != null && isFinite(rec.med) && rec.med <= Core.DEFAULTS.seamSnapGate)) it.lowConfidence = false;
  }
  for (const it of items) {
    it.offs.topChrome = Math.round(profile.topRatio * it.thumbH);
    const er = Core.entryRow(it.gray, profile.topRows, {});
    if (er != null) it.offs.entryTop = Math.round(er * it.thumbH / detH);
    if (profile.bottomRows > 0) it.offs.cutBottom = Math.round(profile.bottomRatio * it.thumbH);
  }
  return profile;
}

function render(items) {
  const dims = items.map(it => ({ w: it.img.width, h: it.img.height, th: it.thumbH }));
  const scaled = dims.map(d => Object.assign({}, d, {
    h: Math.max(2, Math.round(d.h * OUT_W / d.w)),
    th: d.th,
  }));
  const L = Core.layout(scaled, items.map(it => it.offs), 0, {});
  const out = { width: OUT_W, height: L.height, data: Buffer.alloc(OUT_W * L.height * 4) };
  out.data.fill(255);
  for (let i = 0; i < items.length; i++) {
    const r = L.rows[i];
    const it = items[i];
    // layout 的坐标是亚像素（scale 非整数）；浏览器 canvas 会自动处理，
    // 这里做原始字节拷贝必须取整，否则行偏移错位（曾导致整图通道错乱）。
    const srcY = Math.round(r.srcY); // 1:1 竖排，因为 OUT_W = 源宽
    const srcH = Math.max(1, Math.min(it.img.height - srcY, Math.round(r.srcH)));
    const y0 = Math.round(r.y);
    for (let yy = 0; yy < srcH; yy++) {
      it.img.data.copy(out.data, ((y0 + yy) * OUT_W) * 4, ((srcY + yy) * it.img.width) * 4,
        ((srcY + yy) * it.img.width + OUT_W) * 4);
    }
  }
  return { out, L };
}

function main() {
  const arg = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : null;
  const outArg = process.argv.find(a => a.startsWith('--out='));
  const OUT = outArg ? outArg.slice(6) : path.join(__dirname, 'out', 'baseline');
  fs.mkdirSync(OUT, { recursive: true });

  const report = [];
  for (const g of fs.readdirSync(SRC)) {
    const dir = path.join(SRC, g);
    if (!fs.statSync(dir).isDirectory()) continue;
    if (arg && !g.includes(arg)) continue;
    const t0 = Date.now();
    const items = loadGroup(dir);
    const profile = detectAll(items);
    const { out, L } = render(items);
    const file = path.join(OUT, `result-${g}.png`);
    png.write(file, out);

    // 接缝检查条：接缝上下各 pad 行，接缝处插 3 行红标记（不遮内容）
    const pad = 200, MARK = 3;
    const parts = [];
    for (let i = 1; i < items.length; i++) {
      const y = Math.round(L.rows[i].y);
      parts.push({ a: Math.max(0, y - pad), seam: y, b: Math.min(L.height, y + pad) });
    }
    const sw = OUT_W;
    const sh = parts.reduce((s, x) => s + (x.seam - x.a) + MARK + (x.b - x.seam) + 8, 0);
    const sheet = { width: sw, height: sh, data: Buffer.alloc(sw * sh * 4) };
    sheet.data.fill(40);
    let yy = 0;
    for (const p of parts) {
      for (let y = p.a; y < p.seam; y++, yy++) out.data.copy(sheet.data, yy * sw * 4, y * sw * 4, (y + 1) * sw * 4);
      for (let m = 0; m < MARK; m++, yy++) {
        for (let x = 0; x < sw; x++) { const o = (yy * sw + x) * 4; sheet.data[o] = 255; sheet.data[o + 1] = 40; sheet.data[o + 2] = 40; sheet.data[o + 3] = 255; }
      }
      for (let y = p.seam; y < p.b; y++, yy++) out.data.copy(sheet.data, yy * sw * 4, y * sw * 4, (y + 1) * sw * 4);
      yy += 8;
    }
    png.write(path.join(OUT, `seams-${g}.png`), sheet);

    const seams = items.slice(1).map((it, i) => ({
      seam: i + 1, a: items[i].file, b: it.file,
      overlap: it.offs.overlap, pct: +(it.offs.overlap / it.thumbH * 100).toFixed(1),
      cutBottomPrev: items[i].offs.cutBottom, cutBottomSelf: it.offs.cutBottom,
      topChrome: it.offs.topChrome,
      score: it.detail && isFinite(it.detail.score) ? +it.detail.score.toFixed(2) : null,
      median: it.detail && isFinite(it.detail.median) ? +it.detail.median.toFixed(2) : null,
      consensus: it.detail ? Math.round(it.detail.consensus) : null,
      stage: it.detail ? it.detail.stage : null,
      low: !!it.lowConfidence,
      noOverlap: !!it.noOverlap,
      verify: it.verify ? {
        raw: it.verify.raw, ov: it.verify.overlap, med: it.verify.med, n: it.verify.n,
        pass: +(it.verify.pass * 100).toFixed(0), snapped: it.verify.verified,
        neighbor: it.verify.neighbor, sharp: !!it.verify.sharp,
      } : null,
      reason: it.detail && it.detail.reason ? it.detail.reason : '',
    }));
    const row = { group: g, n: items.length, outH: out.height, ms: Date.now() - t0, profile, seams };
    report.push(row);
    console.log(`\n[${g}] ${items.length} 张 -> ${out.width}x${out.height}  ${Date.now() - t0}ms  结构=${profile ? profile.type : '-'} 顶带=${profile ? profile.topRows : '-'}(${profile ? profile.topKind : '-'}) 底带=${profile ? profile.bottomRows : '-'}(${profile ? profile.bottomKind : '-'})`);
    for (const s of seams) {
      const v = s.verify ? ` raw=${s.verify.raw} med=${s.verify.med == null ? '-' : s.verify.med.toFixed(1)} n=${s.verify.n}${s.verify.snapped ? ' SNAP' : ''}${s.verify.sharp ? ' SHARP' : ''}` : '';
      console.log(`  ${s.a}->${s.b} ov=${s.overlap}(${s.pct}%)${s.noOverlap ? ' NO-OVERLAP' : ''} cutA=${s.cutBottomPrev} cutB=${s.cutBottomSelf} top=${s.topChrome} score=${s.score} med=${s.median} cons=${s.consensus} stage=${s.stage}${s.low ? ' LOW' : ''}${v}`);
    }
  }
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
}

if (require.main === module) main();

module.exports = { loadGroup, detectAll, applyProfile, render, detectOcclusion, detectOverlap };
