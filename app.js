/**
 * 长图拼接 v10
 *
 * 核心算法（均经三张 1206×2622 真图视觉验证）：
 *
 * 1) 衔接检测：在下图上取多段模板，各自在上图滑动搜索，
 *    只采纳高匹配度（diff < GOOD_DIFF）的投票，取中位数作为重叠量。
 *    正确相邻必有投票；反向/不相邻返回 0 → 用于判定顺序错误。
 *    实测：图1→图2 = 1055px，图2→图3 = 1670px。
 *
 * 2) 固定 UI 裁剪：手机截图底部常有输入框 / dock / tab bar 遮挡内容。
 *    记 S=图高, O=重叠, B=底栏高度，则拼接应为：
 *        A[0 : S-B] + B[O-B : S-B]
 *    这样被遮挡的内容由下一张完整补上，且底栏不会固化进长图
 *    （O-B 通常大于导航栏高度，下图的状态栏会被自动跳过）。
 */

const $ = id => document.getElementById(id);
const els = {
  pick: $('pickBtn'), file: $('fileInput'),
  orderCard: $('orderCard'), list: $('list'),
  detectCard: $('detectCard'), pairList: $('pairList'),
  autoBtn: $('autoBtn'), orderBtn: $('orderBtn'),
  limitCard: $('limitCard'),
  widthSel: $('widthSel'), qualitySel: $('qualitySel'), sizeSel: $('sizeSel'),
  gap: $('gapInput'),
  genCard: $('genCard'), gen: $('genBtn'),
  progress: $('progress'), bar: $('bar'), ptxt: $('progressTxt'),
  resultCard: $('resultCard'), resultImg: $('resultImg'),
  resultMeta: $('resultMeta'), download: $('downloadBtn'),
  resultThumb: $('resultThumb'), viewer: $('viewer'), viewerImg: $('viewerImg'),
  viewerInfo: $('viewerInfo'), viewerClose: $('viewerClose'),
  viewerBody: $('viewerBody'),
};

const PREVIEW_W = 720;
const TPL_W = 120;
const TPL_H = 200;
const GOOD_DIFF = 12;
const MAX_UI_BAND = 0.30;
const IOS_MAX_EDGE = 4096;
const IOS_MAX_PIXELS = 12 * 1024 * 1024;

let items = [];
let seq = 0;
let lastUrl = null;

/* ================= 排序 ================= */
function nameNum(name) {
  const base = name.replace(/\.[^.]+$/, '');
  const nums = base.match(/\d+/g);
  if (!nums) return null;
  const best = nums.reduce((a, b) => (b.length > a.length ? b : a));
  return { v: Number(best), len: best.length };
}

function autoSort() {
  const before = items.map(i => i.id).join(',');
  items.sort((x, y) => {
    const lx = x.file.lastModified || 0, ly = y.file.lastModified || 0;
    if (lx !== ly) return lx - ly;
    const nx = nameNum(x.file.name), ny = nameNum(y.file.name);
    if (nx && ny && nx.v !== ny.v) return nx.v - ny.v;
    return x.file.name.localeCompare(y.file.name, 'zh-CN', { numeric: true });
  });
  return before !== items.map(i => i.id).join(',');
}

/* ================= 添加截图 ================= */
els.pick.onclick = () => els.file.click();
els.file.onchange = async e => {
  const files = [...(e.target.files || [])].filter(f => f.type.startsWith('image/'));
  for (const f of files) {
    const url = URL.createObjectURL(f);
    try {
      const bmp = await createImageBitmap(f);
      const iw = bmp.width, ih = bmp.height;
      const tw = PREVIEW_W, th = Math.max(1, Math.round(ih * tw / iw));
      const c = document.createElement('canvas');
      c.width = tw; c.height = th;
      c.getContext('2d', { alpha: false }).drawImage(bmp, 0, 0, tw, th);
      // 检测用灰度画布
      const g = document.createElement('canvas');
      g.width = TPL_W; g.height = th;
      g.getContext('2d', { willReadFrequently: true }).drawImage(c, 0, 0, TPL_W, th);
      bmp.close();
      items.push({
        id: ++seq, file: f, url, w: iw, h: ih, thumb: c, gray: g,
        offs: { overlap: 0, cutBottom: 0 }, valid: true, score: null,
      });
    } catch (err) {
      console.warn('decode failed', f.name, err);
      URL.revokeObjectURL(url);
    }
  }
  e.target.value = '';
  if (items.length) {
    const reordered = autoSort();
    els.orderCard.hidden = false;
    els.detectCard.hidden = false;
    els.limitCard.hidden = false;
    els.genCard.hidden = false;
    renderList();
    await detectAll();
    renderPairs(reordered);
  }
};

/* ================= 顺序列表 ================= */
function renderList() {
  els.list.innerHTML = '';
  items.forEach((it, i) => {
    const row = document.createElement('div');
    row.className = 'item';
    const img = document.createElement('img');
    img.className = 'thumb'; img.src = it.url;
    const info = document.createElement('div');
    info.className = 'info';
    const t = it.file.lastModified
      ? new Date(it.file.lastModified).toLocaleTimeString('zh-CN', { hour12: false }) : '';
    info.innerHTML = `<div class="name">${i + 1}. ${esc(it.file.name)}</div>
      <div class="dim">${it.w} × ${it.h}${t ? ' · ' + t : ''}</div>`;
    const ctrl = document.createElement('div');
    ctrl.className = 'ctrl';
    ctrl.append(
      btn('↑', i === 0, () => move(i, -1)),
      btn('↓', i === items.length - 1, () => move(i, 1)),
      Object.assign(btn('✕', false, () => remove(i)), { className: 'del' })
    );
    row.append(img, info, ctrl);
    els.list.appendChild(row);
  });
  els.gen.disabled = items.length < 2;
}
function btn(t, d, fn) {
  const b = document.createElement('button');
  b.textContent = t; b.disabled = d; b.onclick = fn;
  return b;
}
function move(i, d) {
  const j = i + d;
  if (j < 0 || j >= items.length) return;
  [items[i], items[j]] = [items[j], items[i]];
  renderList();
  detectAll().then(() => renderPairs(false));
}
function remove(i) {
  const [it] = items.splice(i, 1);
  if (it) URL.revokeObjectURL(it.url);
  if (!items.length) {
    els.orderCard.hidden = els.detectCard.hidden = true;
    els.limitCard.hidden = els.genCard.hidden = els.resultCard.hidden = true;
  } else {
    renderList();
    detectAll().then(() => renderPairs(false));
  }
}

/* ================= 检测 ================= */
function grayData(g) {
  return g.getContext('2d', { willReadFrequently: true })
    .getImageData(0, 0, g.width, g.height).data;
}

/** 多模板投票检测重叠（缩略图行数） */
function detectOverlap(a, b) {
  const rowLen = TPL_W * 4;
  const A = grayData(a.gray), B = grayData(b.gray);
  const H = a.gray.height, BH = b.gray.height;
  const votes = [];
  let bestMin = Infinity;

  const startY = Math.round(BH * 0.12);
  const stepY = Math.max(40, Math.round(BH * 0.08));
  for (let tplY = startY; tplY + TPL_H < BH; tplY += stepY) {
    let bestD = Infinity, bestY = -1;
    for (let y = 0; y + TPL_H <= H; y += 2) {
      let sum = 0, cnt = 0;
      for (let r = 0; r < TPL_H; r += 3) {
        const bi = (tplY + r) * rowLen, ai = (y + r) * rowLen;
        let d = 0;
        for (let p = 0; p < rowLen; p += 4)
          d += Math.abs(A[ai + p] - B[bi + p]);
        sum += d / TPL_W; cnt++;
      }
      const d = sum / cnt;
      if (d < bestD) { bestD = d; bestY = y; }
    }
    if (bestY < 0) continue;
    bestMin = Math.min(bestMin, bestD);
    const ov = H - (bestY - tplY);
    if (bestD < GOOD_DIFF && ov > 0 && ov < H) votes.push(ov);
  }
  if (!votes.length) return { ov: 0, bestDiff: bestMin };
  votes.sort((x, y) => x - y);
  return { ov: votes[(votes.length / 2) | 0], bestDiff: bestMin };
}

/**
 * 检测 A 底部固定 UI 高度（缩略图行）。
 *
 * 手机截图底部的输入框 / dock / tab bar 通常是半透明毛玻璃，
 * 逐行像素比对容易被背景内容干扰，因此这里取「检测值」与「经验下限」的较大者：
 *  - 检测：从底部往上找位移≈0 的连续段（固定 UI 的特征）
 *  - 兜底：不低于图高的 UI_MIN_RATIO，避免漏检导致输入框残留在长图里
 * 用户仍可用界面上的「底栏 ±」微调。
 */
const UI_MIN_RATIO = 0.13;   // iPhone 输入框/底栏常见高度，经验下限

function detectOcclusion(a, b, ov) {
  const rowLen = TPL_W * 4;
  const A = grayData(a.gray), B = grayData(b.gray);
  const H = a.gray.height, BH = b.gray.height;
  const maxBand = Math.round(H * MAX_UI_BAND);
  const dispTol = ov * 0.35;
  let top = H;

  for (let k = 0; k < maxBand; k++) {
    const y = H - 1 - k;
    const lo = Math.max(0, y - Math.round(ov * 0.8));
    const hi = Math.min(BH, y + Math.round(ov * 0.8));
    let bestD = Infinity, bestBy = -1;
    for (let by = lo; by < hi; by += 2) {
      let d = 0;
      for (let p = 0; p < rowLen; p += 4)
        d += Math.abs(A[y * rowLen + p] - B[by * rowLen + p]);
      d /= TPL_W;
      if (d < bestD) { bestD = d; bestBy = by; }
    }
    if (bestBy < 0) break;
    const disp = Math.abs(y - bestBy);
    if (disp < dispTol && bestD < 16) top = y;
    else if (top < H) break;
  }
  const detected = H - top;
  const floor = Math.round(H * UI_MIN_RATIO);
  return Math.max(detected, floor);
}

async function detectAll() {
  items.forEach(it => { if (!it.offs) it.offs = { overlap: 0, cutBottom: 0 }; });
  items[0].offs.overlap = 0;
  if (items[0].valid === undefined) items[0].valid = true;

  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1], cur = items[i];
    const r = detectOverlap(prev, cur);
    cur.offs.overlap = r.ov;
    cur.score = r.bestDiff;
    cur.valid = r.ov > 0;
    prev.offs.cutBottom = r.ov > 0 ? detectOcclusion(prev, cur, r.ov) : 0;
    await new Promise(res => setTimeout(res, 0));
  }
  // 最后一张的底栏高度参考前面几张的中位数
  const refs = items.slice(0, -1).map(it => it.offs.cutBottom).filter(v => v > 0);
  if (refs.length) {
    refs.sort((a, b) => a - b);
    items[items.length - 1].offs.cutBottom = refs[(refs.length / 2) | 0];
  }
}

/* ================= 检测结果 UI ================= */
function renderPairs(reordered) {
  els.pairList.innerHTML = '';
  if (reordered) {
    const tip = document.createElement('div');
    tip.className = 'orderTip';
    tip.textContent = '✓ 已按截图时间自动排序';
    els.pairList.appendChild(tip);
  }
  for (let i = 1; i < items.length; i++) {
    const it = items[i];
    const th = it.thumb.height;
    const pct = (it.offs.overlap / th * 100).toFixed(1);
    const row = document.createElement('div');
    row.className = 'pair' + (it.valid ? '' : ' warn');
    const warn = it.valid ? '' : ' ⚠ 无重叠';
    row.innerHTML = `<span class="pl">${i} → ${i + 1}</span>
      <span class="pv">${it.offs.overlap}px · ${pct}%${warn}</span>`;
    const minus = document.createElement('button');
    minus.textContent = '−'; minus.className = 'adj';
    minus.onclick = () => {
      it.offs.overlap = Math.max(0, it.offs.overlap - 8);
      renderPairs(false);
    };
    const plus = document.createElement('button');
    plus.textContent = '+'; plus.className = 'adj';
    plus.onclick = () => {
      it.offs.overlap = Math.min(th - 1, it.offs.overlap + 8);
      renderPairs(false);
    };
    row.append(minus, plus);
    els.pairList.appendChild(row);
  }
  // 底栏高度（统一可调）
  const ref = items.find(it => it.offs.cutBottom > 0);
  if (ref) {
    const v = ref.offs.cutBottom;
    const ui = document.createElement('div');
    ui.className = 'pair';
    ui.innerHTML = `<span class="pl">底栏</span>
      <span class="pv">${v}px</span>`;
    const m = document.createElement('button');
    m.textContent = '−'; m.className = 'adj';
    m.onclick = () => setUi(v - 8);
    const p = document.createElement('button');
    p.textContent = '+'; p.className = 'adj';
    p.onclick = () => setUi(v + 8);
    ui.append(m, p);
    els.pairList.appendChild(ui);
  }
}

function setUi(v) {
  const val = Math.max(0, v);
  items.forEach(it => { if (it.offs.cutBottom > 0) it.offs.cutBottom = val; });
  renderPairs(false);
}

els.autoBtn.onclick = async () => {
  els.autoBtn.textContent = '检测中…';
  els.autoBtn.disabled = true;
  await new Promise(r => setTimeout(r, 20));
  await detectAll();
  renderPairs(false);
  els.autoBtn.textContent = '检测';
  els.autoBtn.disabled = false;
};

els.orderBtn.onclick = () => {
  autoSort();
  renderList();
  detectAll().then(() => renderPairs(true));
};

/* ================= 布局 =================
 * A[0 : S-B] + B[O-B : S-B]
 */
function layout(W, gapPx, dims, offsets) {
  const heights = dims.map(d => Math.max(1, Math.round(d.h * W / d.w)));
  const rows = [];
  let y = 0;
  for (let i = 0; i < heights.length; i++) {
    const o = offsets[i] || {};
    const s = heights[i] / dims[i].th;
    const h = heights[i];
    const O = (o.overlap || 0) * s;
    const B = (o.cutBottom || 0) * s;

    let cropTop, cropBottom;
    if (i === 0) {
      cropTop = 0;
      cropBottom = B;
    } else {
      cropTop = Math.max(0, O - B);   // 跳过重叠 + 自动越过状态栏
      cropBottom = B;
    }
    // 最后一张保留自身底部（后面没有内容覆盖它）
    if (i === heights.length - 1) cropBottom = 0;

    const ct = Math.min(Math.max(0, Math.round(cropTop)), h - 2);
    const cb = Math.min(Math.max(0, Math.round(cropBottom)), h - ct - 1);
    const drawH = Math.max(1, h - ct - cb);
    rows.push({ y, drawH, cropTop: ct, cropBottom: cb, srcRatio: dims[i].h / heights[i] });
    y += drawH;
    if (i < heights.length - 1) y += gapPx;
  }
  return { W, H: Math.max(1, y), rows };
}

/* ================= 生成 ================= */
els.gen.onclick = async () => {
  const gap = Math.max(0, parseInt(els.gap.value, 10) || 0);
  const targetW = parseInt(els.widthSel.value, 10) || 1080;
  const quality = parseFloat(els.qualitySel.value) || 0.92;
  const maxMB = parseFloat(els.sizeSel.value) || 0;

  els.progress.style.display = 'block';
  els.resultCard.hidden = true;
  setp(3, '准备…');

  try {
    const dims = items.map(it => ({ w: it.w, h: it.h, th: it.thumb.height }));
    const offs = items.map(it => it.offs || {});

    // 宽度限制
    const fullForW = layout(Math.min(targetW, 8192), gap, dims, offs);
    let W = fullForW.W, H = fullForW.H;

    // iOS canvas 硬限制
    let sc = 1;
    if (H > IOS_MAX_EDGE) sc = IOS_MAX_EDGE / H;
    if (W * H * sc * sc > IOS_MAX_PIXELS)
      sc = Math.min(sc, Math.sqrt(IOS_MAX_PIXELS / (W * H)));
    if (sc < 1) { W = Math.round(W * sc); H = Math.round(H * sc); }

    const render = async (w, q) => {
      const full = layout(w, gap, dims, offs);
      let s2 = 1;
      if (full.H > IOS_MAX_EDGE) s2 = IOS_MAX_EDGE / full.H;
      if (full.W * full.H * s2 * s2 > IOS_MAX_PIXELS)
        s2 = Math.min(s2, Math.sqrt(IOS_MAX_PIXELS / (full.W * full.H)));
      const cw = Math.round(full.W * s2), ch = Math.round(full.H * s2);

      setp(8, `画布 ${cw} × ${ch}`);
      const canvas = document.createElement('canvas');
      canvas.width = cw; canvas.height = ch;
      const cx = canvas.getContext('2d', { alpha: false });
      cx.fillStyle = '#fff'; cx.fillRect(0, 0, cw, ch);

      for (let i = 0; i < items.length; i++) {
        setp(10 + Math.round(i / items.length * 78), `处理第 ${i + 1}/${items.length} 张…`);
        const bmp = await createImageBitmap(items[i].file);
        const r = full.rows[i];
        const sy = r.cropTop * r.srcRatio;
        const sh = Math.max(1, bmp.height - sy - r.cropBottom * r.srcRatio);
        cx.drawImage(bmp, 0, sy, bmp.width, sh, 0, r.y * s2, cw, r.drawH * s2);
        bmp.close();
        await new Promise(res => setTimeout(res, 0));
      }
      setp(92, '编码…');
      const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', q));
      if (!blob) throw new Error('编码失败');
      return { blob, w: cw, h: ch };
    };

    let out = await render(W, quality);

    // 大小上限：超出则逐步降低质量 / 宽度
    if (maxMB > 0) {
      const limit = maxMB * 1048576;
      let q = quality;
      while (out.blob.size > limit && q > 0.5) {
        q = Math.max(0.5, q - 0.12);
        setp(94, `体积 ${(out.blob.size / 1048576).toFixed(1)}MB 超限，降质至 ${q.toFixed(2)}…`);
        out = await render(W, q);
      }
      while (out.blob.size > limit && W > 480) {
        W = Math.round(W * 0.82);
        setp(94, `仍超限，缩宽至 ${W}…`);
        out = await render(W, q);
      }
    }

    if (lastUrl) URL.revokeObjectURL(lastUrl);
    lastUrl = URL.createObjectURL(out.blob);
    els.resultImg.src = lastUrl;
    els.viewerImg.src = lastUrl;
    els.download.href = lastUrl;
    els.download.download = makeFileName();
    els.resultMeta.textContent =
      `${out.w} × ${out.h} px · ${(out.blob.size / 1048576).toFixed(2)} MB`;
    els.viewerInfo.textContent = `${out.w} × ${out.h} · ${(out.blob.size / 1048576).toFixed(2)} MB`;
    els.resultCard.hidden = false;
    setp(100, '完成');
    setTimeout(() => { els.progress.style.display = 'none'; }, 600);
    els.resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    console.error(err);
    els.ptxt.textContent = '失败：' + (err.message || err);
  }
};

/* ================= 全屏查看 ================= */
function openViewer() {
  if (!lastUrl) return;
  els.viewer.hidden = false;
  els.viewerBody.scrollTop = 0;
  document.body.style.overflow = 'hidden';
}
function closeViewer() {
  els.viewer.hidden = true;
  document.body.style.overflow = '';
}
els.resultThumb.onclick = openViewer;
els.resultThumb.onkeydown = e => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openViewer(); }
};
els.viewerClose.onclick = closeViewer;
// 查看器内点击空白处也可关闭（点图片不关）
els.viewerBody.onclick = e => { if (e.target === els.viewerBody) closeViewer(); };
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !els.viewer.hidden) closeViewer();
});

/** 文件名：源文件名（首张）+ 时间戳，避免重复 */
function makeFileName() {
  const base = (items[0]?.file?.name || 'screenshot')
    .replace(/\.[^.]+$/, '')          // 去扩展名
    .replace(/[\\/:*?"<>|\s]+/g, '_') // 去非法字符
    .slice(0, 40);
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
    + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const count = items.length;
  return `${base}_${count}图_${ts}.jpg`;
}

function setp(p, t) {
  els.bar.style.width = p + '%';
  els.ptxt.textContent = t;
}
function esc(s) {
  return String(s).replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

if ('serviceWorker' in navigator)
  window.addEventListener('load', () =>
    navigator.serviceWorker.register('./sw.js').catch(() => {}));
