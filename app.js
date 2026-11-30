/**
 * 长图拼接 v11.1
 *
 * 核心算法已抽到 core.js（无 DOM 依赖，node 可测），规格见 ALGORITHM.md。
 *
 * 1) 衔接检测：锚点小块匹配（A 底部往上取小块 → B 内容区滑窗搜索 →
 *    失败逐轮 ×0.7 缩小重试）→ 同步扩张求最大高相似区 → 分块灰度+梯度评分
 *    → top-8 候选 + 轨迹先验 + score/consensus/lead 联合门槛。
 *    低置信度保留候选并标黄，由用户手动决定，不硬给 0。
 *
 * 2) 布局方向：下盖上（重叠区保留 B，默认；可避开上图底部浮动按钮）/ 上盖下（保留 A），
 *    精确坐标见 ALGORITHM.md §4.6；底栏裁剪沿用 detectOcclusion。
 *
 * 3) 手动覆盖：每条接缝可拖动重叠比例滑块、切换方向，
 *    局部预览框实时合成接缝效果。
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
  seamPreviewWrap: $('seamPreviewWrap'), seamPreviewTitle: $('seamPreviewTitle'),
  seamPreviewCanvas: $('seamPreviewCanvas'),
  resultCard: $('resultCard'), resultImg: $('resultImg'),
  resultMeta: $('resultMeta'), download: $('downloadBtn'),
  resultThumb: $('resultThumb'), viewer: $('viewer'), viewerImg: $('viewerImg'),
  viewerInfo: $('viewerInfo'), viewerClose: $('viewerClose'),
  viewerBody: $('viewerBody'),
};

const PREVIEW_W = 720;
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
      // 检测用灰度画布：全宽（core 算法需要横向分块），转成 Uint8Array 灰度
      const g = document.createElement('canvas');
      g.width = PREVIEW_W; g.height = th;
      const gctx = g.getContext('2d', { willReadFrequently: true });
      gctx.drawImage(c, 0, 0, PREVIEW_W, th);
      const gray = Core.toGray(gctx.getImageData(0, 0, PREVIEW_W, th).data, PREVIEW_W, th);
      bmp.close();
      items.push({
        id: ++seq, file: f, url, w: iw, h: ih, thumb: c, grayCanvas: g,
        gray: { width: PREVIEW_W, height: th, data: gray },
        offs: { overlap: 0, cutBottom: 0, cutTop: null, dir: 'over', seamShift: 0 },
        valid: true, score: null, lowConfidence: false, authored: false,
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

/** 多模板投票检测重叠（缩略图行数）—— 已由 core.js 锚点算法替代 */
function detectOverlap(a, b, recent) {
  const r = Core.detectOverlap(a.gray, b.gray, {}, { recent: recent || [] });
  return {
    ov: r.ok ? r.overlap : 0,
    bestDiff: r.ok ? r.score : (r.score || Infinity),
    detail: r,
  };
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
  const rowLen = PREVIEW_W * 4;
  const A = grayData(a.grayCanvas), B = grayData(b.grayCanvas);
  const H = a.grayCanvas.height, BH = b.grayCanvas.height;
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
      d /= PREVIEW_W;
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
  items.forEach(it => {
    if (!it.offs) it.offs = { overlap: 0, cutBottom: 0, cutTop: null, dir: 'over', seamShift: 0 };
    if (it.offs.dir === undefined) it.offs.dir = 'over';
  });
  items[0].offs.overlap = 0;
  if (items[0].valid === undefined) items[0].valid = true;

  const recent = [];
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1], cur = items[i];
    // 用户已手动覆盖的接缝保留，不重新检测
    if (!cur.authored) {
      const r = detectOverlap(prev, cur, recent);
      cur.offs.overlap = r.ov;
      cur.score = r.bestDiff;
      cur.valid = r.ov > 0;
      cur.detail = r.detail;
      cur.lowConfidence = !!(r.detail && r.detail.lowConfidence);
    } else {
      cur.valid = cur.offs.overlap > 0;
    }
    // 轨迹先验：最近 5 条接缝。即使单条低置信，只要重叠量合理就入账，
    // 用于后续接缝消歧（重复内容场景下视觉分数可能并列）。
    if (cur.valid && cur.offs.overlap > 0 && cur.offs.overlap < cur.thumb.height * 0.8) {
      recent.push(cur.offs.overlap);
      if (recent.length > 5) recent.shift();
    }
    prev.offs.cutBottom = cur.offs.overlap > 0
      ? detectOcclusion(prev, cur, cur.offs.overlap) : 0;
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
const SEAM_PREVIEW_H = 200; // 接缝上下各 200 行（缩略图尺度）
let selectedSeam = 1;       // 当前选中的接缝（items 下标）

function renderPairs(reordered) {
  els.pairList.innerHTML = '';
  if (reordered) {
    const tip = document.createElement('div');
    tip.className = 'orderTip';
    tip.textContent = '✓ 已按截图时间自动排序';
    els.pairList.appendChild(tip);
  }
  if (selectedSeam >= items.length) selectedSeam = Math.max(1, items.length - 1);

  for (let i = 1; i < items.length; i++) {
    const it = items[i];
    const th = it.thumb.height;
    const o = it.offs;
    const pct = (o.overlap / th * 100).toFixed(1);
    const seam = document.createElement('div');
    seam.className = 'seam' + (selectedSeam === i ? ' selected' : '');
    seam.dataset.index = String(i);

    const head = document.createElement('div');
    head.className = 'seam-head';
    const title = document.createElement('div');
    title.className = 'seam-title';
    const badge = (it.lowConfidence || !it.valid)
      ? '<span class="badge">待确认</span>'
      : '<span class="badge ok">已检测</span>';
    title.innerHTML = `${i} → ${i + 1}${badge}`;
    const dirWrap = document.createElement('div');
    dirWrap.className = 'btn-row';
    dirWrap.style.flex = 'none';
    const bUnder = document.createElement('button');
    bUnder.className = 'dir-btn' + (o.dir !== 'over' ? ' on' : '');
    bUnder.textContent = '上盖下';
    const bOver = document.createElement('button');
    bOver.className = 'dir-btn' + (o.dir === 'over' ? ' on' : '');
    bOver.textContent = '下盖上';
    bUnder.onclick = e => { e.stopPropagation(); selectSeam(i); setDir(it, 'under'); };
    bOver.onclick = e => { e.stopPropagation(); selectSeam(i); setDir(it, 'over'); };
    dirWrap.append(bUnder, bOver);
    head.append(title, dirWrap);

    const row = document.createElement('div');
    row.className = 'seam-row';
    const label = document.createElement('label');
    label.textContent = '重叠';
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = String(th - 1);
    slider.step = '1';
    slider.value = String(o.overlap);
    const val = document.createElement('span');
    val.className = 'seam-val';
    val.textContent = `${o.overlap}px · ${pct}%`;
    slider.oninput = () => {
      o.overlap = parseInt(slider.value, 10) || 0;
      it.authored = true;
      it.valid = o.overlap > 0;
      val.textContent = `${o.overlap}px · ${(o.overlap / th * 100).toFixed(1)}%`;
      selectSeam(i);
    };
    row.append(label, slider, val);

    seam.append(head, row);
    seam.onclick = () => selectSeam(i);
    els.pairList.appendChild(seam);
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
  updateSeamPreview();
}

/** 选中某条接缝：只更新共享预览，不重绘整表 */
function selectSeam(i) {
  if (i < 1 || i >= items.length) return;
  selectedSeam = i;
  els.pairList.querySelectorAll('.seam').forEach(el => {
    el.classList.toggle('selected', Number(el.dataset.index) === i);
  });
  updateSeamPreview();
}

function setDir(it, dir) {
  it.offs.dir = dir;
  // 更新方向按钮状态
  const seam = els.pairList.querySelector(`.seam[data-index="${items.indexOf(it)}"]`);
  if (seam) {
    const bs = seam.querySelectorAll('.dir-btn');
    if (bs.length >= 2) {
      bs[0].classList.toggle('on', dir !== 'over');
      bs[1].classList.toggle('on', dir === 'over');
    }
  }
  updateSeamPreview();
}

function updateSeamPreview() {
  if (items.length < 2 || selectedSeam < 1 || selectedSeam >= items.length) {
    els.seamPreviewWrap.hidden = true;
    return;
  }
  els.seamPreviewWrap.hidden = false;
  const a = items[selectedSeam - 1], b = items[selectedSeam];
  els.seamPreviewTitle.textContent = `接缝 ${selectedSeam} → ${selectedSeam + 1}　·　${b.offs.dir === 'over' ? '下盖上（重叠区用下图）' : '上盖下（重叠区用上图）'}`;
  drawSeamPreview(els.seamPreviewCanvas, a, b);
}

/**
 * 共享接缝预览：显示最终输出中接缝上下各 200px，
 * 上半蓝色边框、下半绿色边框、中间橙色高亮拼接线。
 */
function drawSeamPreview(canvas, a, b) {
  const W = PREVIEW_W;
  const o = b.offs;
  const ov = o.overlap;
  const th = a.thumb.height;
  const Btop = Math.round(Core.DEFAULTS.contentTopRatio * th);
  const Bbot = Math.max(1, Math.round((a.offs.cutBottom || 0)));
  const d = th - ov;
  let aFrom, aTo, bFrom, bTo;
  if (o.dir === 'over') {
    // 下盖上：A 到 d+Btop，B 从 Btop 开始
    aTo = Math.min(th, d + Btop);
    aFrom = Math.max(0, aTo - SEAM_PREVIEW_H);
    bFrom = Math.max(0, Btop);
    bTo = Math.min(b.thumb.height, bFrom + SEAM_PREVIEW_H);
  } else {
    // 上盖下：A 到 th-Bbot，B 从 ov-Bbot 开始
    aTo = Math.min(th, th - Bbot);
    aFrom = Math.max(0, aTo - SEAM_PREVIEW_H);
    bFrom = Math.max(0, ov - Bbot);
    bTo = Math.min(b.thumb.height, bFrom + SEAM_PREVIEW_H);
  }
  const aH = Math.max(1, aTo - aFrom), bH = Math.max(1, bTo - bFrom);
  canvas.width = W;
  canvas.height = aH + bH;
  const cx = canvas.getContext('2d', { alpha: false });
  cx.fillStyle = '#fff'; cx.fillRect(0, 0, W, canvas.height);
  cx.drawImage(a.thumb, 0, aFrom, a.thumb.width, aH, 0, 0, W, aH);
  cx.drawImage(b.thumb, 0, bFrom, b.thumb.width, bH, 0, aH, W, bH);
  // 上半蓝框 / 下半绿框 / 拼接线橙色高亮
  cx.lineWidth = 3;
  cx.strokeStyle = '#0a84ff';
  cx.strokeRect(1.5, 1.5, W - 3, aH - 3);
  cx.strokeStyle = '#30d158';
  cx.strokeRect(1.5, aH + 1.5, W - 3, bH - 3);
  cx.strokeStyle = '#ff9f0a';
  cx.lineWidth = 4;
  cx.beginPath(); cx.moveTo(0, aH); cx.lineTo(W, aH); cx.stroke();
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
 * 交给 core.js：支持上盖下 / 下盖上，精确坐标见 ALGORITHM.md §4.6
 */
function layout(W, gapPx, dims, offsets) {
  const scaled = dims.map(d => Object.assign({}, d, {
    h: Math.max(2, Math.round(d.h * W / d.w)),
    th: d.th || Math.max(2, Math.round(d.h * PREVIEW_W / d.w)),
  }));
  const L = Core.layout(scaled, offsets, gapPx, {});
  const rows = L.rows.map((r, i) => ({
    y: r.y, drawH: r.drawH,
    cropTop: r.srcY,
    cropBottom: Math.max(0, scaled[i].h - r.srcY - r.srcH),
    // srcY 是缩放后坐标系，需还原为原图像素行：原图高 / 缩放后高
    srcRatio: dims[i].h / scaled[i].h,
  }));
  return { W, H: Math.max(1, L.height), rows };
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
