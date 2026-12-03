/**
 * 接图 v12
 *
 * 核心算法在 core.js（无 DOM 依赖，node 可测），规格见 ALGORITHM.md。
 *
 * 1) 衔接检测：全区间重叠扫描（ov 3%~90%·H，直接比较「A 底部 ov 行」与「B 顶部 ov 行」，
 *    窗口同时夹在 A、B 两侧内容区内）→ basin 精搜 → 分块评分给 consensus
 *    → 轨迹消歧。排序分数完全由扫描决定，分块分数只作置信度参考。
 *
 * 2) 底栏裁剪：零位移判据（固定 chrome 在相邻帧同位置重合，逐行差 <6）。
 *    中间图的底栏必须裁（否则接缝处多出一段固定 UI 把内容切断）；
 *    最后一张保留自身底栏（长图末尾挂着输入框才像真实截图）。
 *
 * 3) 布局方向：下盖上（重叠区保留 B，默认）/ 上盖下（保留 A），见 ALGORITHM.md §4.6。
 *
 * 4) 手动覆盖与恢复：
 *    - 每条接缝可单独编辑重叠量与方向，编辑后标记 authored；
 *    - 「恢复算法值」把该条退回算法结果；
 *    - 顶部「撤销」回退最近一次手动改动（多级）；
 *    - 顶部「重置」清空全部截图与设置。
 *
 * 5) 输出：宽度可到原图分辨率，JPEG 质量最高 0.95 或 PNG 无损。
 *    画布尺寸不再硬编码 4096，而是运行时探测设备真实上限（canvasOk），
 *    取「设备能承受的最大分辨率」，尽量不牺牲清晰度。
 *
 * 6) 保存：优先 navigator.share 走系统分享面板存相册，不可用时回落下载。
 */

const $ = id => document.getElementById(id);
const els = {
  pick: $('pickBtn'), file: $('fileInput'), pickCard: $('pickCard'),
  orderCard: $('orderCard'), list: $('list'), orderAside: $('orderAside'),
  detectCard: $('detectCard'), pairList: $('pairList'), seamAside: $('seamAside'),
  structInfo: $('structInfo'),
  autoBtn: $('autoBtn'), orderBtn: $('orderBtn'),
  seamEditor: $('seamEditor'), seamPreviewTitle: $('seamPreviewTitle'),
  seamMode: $('seamMode'), seamPreviewCanvas: $('seamPreviewCanvas'),
  ovRange: $('ovRange'), ovMinus: $('ovMinus'), ovPlus: $('ovPlus'), ovVal: $('ovVal'),
  dirUnder: $('dirUnder'), dirOver: $('dirOver'), restoreSeam: $('restoreSeam'),
  cbMinus: $('cbMinus'), cbPlus: $('cbPlus'), cbVal: $('cbVal'),
  limitCard: $('limitCard'),
  widthSel: $('widthSel'), formatSel: $('formatSel'),
  qualitySel: $('qualitySel'), sizeSel: $('sizeSel'), gap: $('gapInput'),
  gen: $('genBtn'), progress: $('progress'), bar: $('bar'), ptxt: $('progressTxt'),
  resultCard: $('resultCard'), resultImg: $('resultImg'),
  resultMeta: $('resultMeta'), resultAside: $('resultAside'),
  resultWarn: $('resultWarn'), save: $('saveBtn'),
  resultThumb: $('resultThumb'), viewer: $('viewer'), viewerImg: $('viewerImg'),
  viewerInfo: $('viewerInfo'), viewerClose: $('viewerClose'),
  viewerBody: $('viewerBody'), toast: $('toast'),
  undo: $('undoBtn'), reset: $('resetBtn'),
};

const PREVIEW_W = 720;       // 预览/拼接用的缩略图宽度
// 检测用缩略图宽度。检测的代价是 O(图高 × 重叠量)，跟宽度线性相关，
// 而准确性几乎与宽度无关（360/480/540/720/900 实测都是 4/4）。
// 480 比 720 快 2.4 倍，且灰度数据只占 (480/720)² = 44% 内存。
const DETECT_W = 480;
const MAX_UI_BAND = 0.30;    // 底栏最多占图高比例
const CHROME_ROW_DIFF = 6;   // 零位移行差低于此值视为固定 chrome

let items = [];
let seq = 0;
let sessionProfile = null;   // 会话级结构分类（顶带/底带/类型）
let lastUrl = null;
let lastBlob = null;
let lastInfo = '';           // 结果长图在预览浮层里显示的尺寸/体积说明
let selectedSeam = 1;
let history = [];            // 手动改动的快照栈（撤销用）
let canvasScaleCache = {};   // 画布上限探测缓存

/* ================= 小工具 ================= */
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => els.toast.classList.remove('show'), 1800);
}
function esc(s) {
  return String(s).replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function setp(p, t) {
  els.bar.style.width = p + '%';
  els.ptxt.textContent = t;
}

/* ================= 历史（撤销） ================= */
function snapshot() {
  return items.map(it => ({
    overlap: it.offs.overlap, cutBottom: it.offs.cutBottom,
    dir: it.offs.dir, authored: it.authored,
  }));
}
function pushHistory() {
  const s = snapshot();
  // 拖动滑块时 pointerdown + 多次 input 会连着推，重复快照没有意义
  const last = history[history.length - 1];
  if (last && JSON.stringify(last) === JSON.stringify(s)) return;
  history.push(s);
  if (history.length > 60) history.shift();
  els.undo.disabled = false;
}
function undo() {
  const s = history.pop();
  if (!s || s.length !== items.length) { els.undo.disabled = !history.length; return; }
  items.forEach((it, i) => {
    it.offs.overlap = s[i].overlap;
    it.offs.cutBottom = s[i].cutBottom;
    it.offs.dir = s[i].dir;
    it.authored = s[i].authored;
  });
  renderPairs(false);
  els.undo.disabled = !history.length;
  toast(t('undo_done'));
}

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

/* ================= 添加 ================= */
els.pick.onclick = () => els.file.click();
els.file.onchange = async e => {
  const files = [...(e.target.files || [])].filter(f => f.type.startsWith('image/'));
  if (!files.length) return;
  els.pick.disabled = true;
  els.pick.textContent = t('reading', { n: 0, total: files.length });
  let done = 0;
  for (const f of files) {
    const url = URL.createObjectURL(f);
    try {
      const bmp = await createImageBitmap(f);
      const iw = bmp.width, ih = bmp.height;
      const tw = PREVIEW_W, th = Math.max(1, Math.round(ih * tw / iw));
      const c = document.createElement('canvas');
      c.width = tw; c.height = th;
      c.getContext('2d', { alpha: false }).drawImage(bmp, 0, 0, tw, th);
      // 检测用灰度：直接缩到 DETECT_W（预览用的 PREVIEW_W 灰度不再需要，
      // 检测已独立到 480 宽）。加载时算一次就存下来，后续重测/拖拽排序
      // 都复用，不再反复 getImageData（旧实现每次重算）。
      const dh = Math.max(1, Math.round(ih * DETECT_W / iw));
      const dg = document.createElement('canvas');
      dg.width = DETECT_W; dg.height = dh;
      const dctx = dg.getContext('2d', { willReadFrequently: true });
      dctx.drawImage(bmp, 0, 0, DETECT_W, dh);
      const dgray = Core.toGray(dctx.getImageData(0, 0, DETECT_W, dh).data, DETECT_W, dh);
      bmp.close();
      items.push({
        id: ++seq, file: f, url, w: iw, h: ih, thumb: c, grayCanvas: dg,
        gray: { width: DETECT_W, height: dh, data: dgray },
        offs: { overlap: 0, cutBottom: 0, cutTop: null, dir: 'over', seamShift: 0 },
        algo: null, valid: true, score: null, lowConfidence: false, authored: false,
      });
    } catch (err) {
      console.warn('decode failed', f.name, err);
      URL.revokeObjectURL(url);
      toast(t('read_fail', { name: f.name }));
    }
    done++;
    els.pick.textContent = t('reading', { n: done, total: files.length });
  }
  els.pick.disabled = false;
  els.pick.textContent = t('add_screenshots');
  e.target.value = '';
  history = [];
  els.undo.disabled = true;
  if (!items.length) return;

  const reordered = autoSort();
  showSections();
  renderList();
  await detectAll(true);
  renderPairs(reordered);
  if (selectedSeam >= items.length) selectedSeam = Math.max(1, items.length - 1);
  toast(t('added', { n: files.length }));
};

function showSections() {
  const has = items.length > 0;
  els.orderCard.hidden = !has;
  els.detectCard.hidden = items.length < 2;
  els.limitCard.hidden = !has;
  els.gen.disabled = items.length < 2;
  els.orderAside.textContent = has ? t('n_images', { n: items.length }) : '';
}

/* ================= 顺序列表 ================= */
function renderList() {
  els.list.innerHTML = '';
  items.forEach((it, i) => {
    const row = document.createElement('div');
    row.className = 'item';
    const img = document.createElement('img');
    img.className = 'thumb'; img.src = it.url; img.alt = '';
    img.onclick = () => {
      if (Date.now() < suppressPreviewUntil) return;  // 刚拖拽完的一次点击不当作预览
      Viewer.open(it.url, `${it.w} × ${it.h}`, it.file.name);
    };
    const info = document.createElement('div');
    info.className = 'info';
    // 注意：这里的变量不能叫 t —— 会遮蔽 i18n 的全局 window.t，
    // 初始化表达式里调 t('locale') 直接抛 TDZ ReferenceError，renderList 整段中断。
    const timeStr = it.file.lastModified
      ? new Date(it.file.lastModified).toLocaleTimeString(t('locale'), { hour12: false }) : '';
    info.innerHTML = `<div class="name">${i + 1}. ${esc(it.file.name)}</div>
      <div class="dim">${it.w} × ${it.h}${timeStr ? ' · ' + timeStr : ''}</div>`;
    const ctrl = document.createElement('div');
    ctrl.className = 'ctrl';
    ctrl.append(
      mkBtn('↑', i === 0, () => move(i, -1)),
      mkBtn('↓', i === items.length - 1, () => move(i, 1)),
      Object.assign(mkBtn('✕', false, () => removeAt(i)), { className: 'del' })
    );
    row.append(img, info, ctrl);
    els.list.appendChild(row);
  });
  showSections();
}
function mkBtn(t, d, fn) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = t; b.disabled = d; b.onclick = fn;
  return b;
}
function move(i, d) {
  const j = i + d;
  if (j < 0 || j >= items.length) return;
  [items[i], items[j]] = [items[j], items[i]];
  history = [];
  els.undo.disabled = true;
  renderList();
  detectAll(true).then(() => renderPairs(false));
}

/* ================= 长按拖拽排序（手机操作习惯） =================
   长按卡片进入拖拽，其它卡片让位；松手后写回顺序并重新检测衔接。
   长按判定放在手指静止 260ms 之后，提前滑动即取消，不影响正常滚动列表。 */
const DRAG_HOLD = 260;   // 长按多久进入拖拽
const DRAG_SLOP = 8;     // 起拖前允许的手指抖动
let drag = null;
let suppressPreviewUntil = 0;   // 拖拽松手后短暂屏蔽缩略图点击，避免误开预览

function moveTo(from, to) {
  const [it] = items.splice(from, 1);
  items.splice(to, 0, it);
  history = [];
  els.undo.disabled = true;
  renderList();
  detectAll(true).then(() => renderPairs(false));
}

function cancelDrag() {
  if (!drag) return;
  clearTimeout(drag.timer);
  if (drag.rows) {
    drag.rows.forEach(r => {
      r.classList.remove('dragging');
      r.style.transform = '';
    });
  }
  els.list.classList.remove('dragging-list');
  drag = null;
}

function finishDrag(apply) {
  if (!drag) return;
  clearTimeout(drag.timer);
  const from = drag.index;
  const to = drag.active ? drag.target : from;
  const active = drag.active;
  if (active) suppressPreviewUntil = Date.now() + 400;
  if (drag.rows) {
    drag.rows.forEach(r => { r.classList.remove('dragging'); r.style.transform = ''; });
  }
  els.list.classList.remove('dragging-list');
  drag = null;
  if (active && apply && to !== from) moveTo(from, to);
}

els.list.addEventListener('touchstart', e => {
  if (drag || e.touches.length !== 1) return;
  const row = e.target.closest('.item');
  if (!row || e.target.closest('.ctrl')) return;   // 行内按钮不触发拖拽
  const t = e.touches[0];
  drag = {
    row, index: [...els.list.children].indexOf(row),
    startX: t.clientX, startY: t.clientY,
    active: false, target: null, rows: null,
    timer: setTimeout(() => {
      if (!drag || drag.active) return;
      drag.active = true;
      const rows = [...els.list.children];
      const rects = rows.map(r => r.getBoundingClientRect());
      drag.rows = rows;
      drag.rects = rects;
      drag.h = rects[drag.index].height;
      drag.gap = rows.length > 1 ? Math.max(0, rects[1].top - rects[0].bottom) : 0;
      drag.target = drag.index;
      els.list.classList.add('dragging-list');
      rows[drag.index].classList.add('dragging');
      if (navigator.vibrate) navigator.vibrate(8);
    }, DRAG_HOLD),
  };
}, { passive: true });

els.list.addEventListener('touchmove', e => {
  if (!drag) return;
  const t = e.touches[0];
  const dy = t.clientY - drag.startY;
  const dx = t.clientX - drag.startX;
  if (!drag.active) {
    if (Math.abs(dy) > DRAG_SLOP || Math.abs(dx) > DRAG_SLOP) cancelDrag();
    return;
  }
  if (e.touches.length > 1) { cancelDrag(); return; }
  e.preventDefault();                       // 拖拽期间锁住页面滚动
  drag.row.style.transform = `translateY(${dy}px)`;
  // 以被拖行中心为准，数出它越过了几行，得到目标插入位置
  const center = drag.rects[drag.index].top + dy + drag.h / 2;
  let target = 0;
  drag.rects.forEach((r, i) => {
    if (i !== drag.index && center > r.top + r.height / 2) target++;
  });
  drag.target = target;
  const shift = drag.h + drag.gap;
  drag.rows.forEach((r, i) => {
    if (i === drag.index) return;
    let ty = 0;
    if (drag.index < target && i > drag.index && i <= target) ty = -shift;
    else if (drag.index > target && i >= target && i < drag.index) ty = shift;
    r.style.transform = ty ? `translateY(${ty}px)` : '';
  });
}, { passive: false });

els.list.addEventListener('touchend', () => finishDrag(true), { passive: true });
els.list.addEventListener('touchcancel', () => finishDrag(false), { passive: true });
function removeAt(i) {
  const [it] = items.splice(i, 1);
  if (it) URL.revokeObjectURL(it.url);
  history = [];
  els.undo.disabled = true;
  if (!items.length) {
    sessionProfile = null;
    els.orderCard.hidden = els.detectCard.hidden = els.limitCard.hidden = true;
    els.resultCard.hidden = true;
    els.gen.disabled = els.save.disabled = true;
    els.seamEditor.hidden = true;
    // 必须重渲染：items 已经空了，但列表 DOM 里还留着刚被删掉的那一项。
    els.pairList.innerHTML = '';
    renderList();
    return;
  }
  if (selectedSeam >= items.length) selectedSeam = Math.max(1, items.length - 1);
  renderList();
  detectAll(true).then(() => renderPairs(false));
}

/* ================= 检测 ================= */
/**
 * 检测一对图的重叠量，返回**预览缩略图行**（PREVIEW_W 宽度下的行）。
 *
 * 检测是在 DETECT_W(480) 宽的小图上做的，Core.detectOverlap 返回的重叠量
 * 是那个坐标系下的行数；offsets 体系（thumb.height / cutBottom / layout）
 * 全部以 PREVIEW_W 的行数为单位，所以必须换算回去，否则重叠量会小 1/3，
 * 拼出来就是断的。
 */
function detectOverlap(a, b, recent) {
  // 轨迹先验也在同一坐标系里，先换算到检测坐标系
  const sc = a.gray.height / a.thumb.height;
  const prior = (recent || []).map(v => v * sc);
  const r = Core.detectOverlap(a.gray, b.gray, {}, { recent: prior });
  const ov = r.ok ? Math.round(r.overlap / sc) : 0;
  return { ov, bestDiff: r.ok ? r.score : (r.score || Infinity), detail: r };
}

/**
 * 检测底部固定 UI 高度（缩略图行）。
 *
 * 底栏是固定 chrome：滚动时不动，相邻两帧在底栏区**零位移**重合。
 * 判据：同一行 y 的灰度差 < 6，从图底往上走到第一行不匹配为止。
 *
 * 旧实现逐行在 B 里搜最佳位移，有两个坑：
 *  1) `by += 2` 从偶数起步，永远测不到奇数行 → 235 行真值只测出 203 行；
 *  2) 半透明毛玻璃让"最佳匹配"漂移，位移容差又宽，边界不稳。
 * 零位移判据没有这两个问题：真机 5 帧实测全部 235±1。
 *
 * 检测不到固定底栏时必须返回 0，不能退回一个凭空的「经验下限」：
 * QQ 空间/微博这类信息流的底部是广告条 + 「说点什么吧」输入框，
 * 两者都随内容滚动，从底部往上第一行就对不上。此时凭空裁掉 13%
 * 是无依据的猜测 —— 早先靠 layout 的 over 分支恰好覆盖才没露馅，
 * 但用户手动切到「上盖下」就会吃掉一截内容。
 */
function detectOcclusion(a, b) {
  // 直接吃加载时缓存的灰度（Uint8Array），不再每次 getImageData
  const A = a.gray.data, B = b.gray.data;
  const W = a.gray.width, BH = b.gray.height, H = a.gray.height;
  if (W !== b.gray.width || H !== BH) return 0;
  const maxBand = Math.round(H * MAX_UI_BAND);
  const STEP = 4;
  let top = H;
  for (let k = 0; k < maxBand; k++) {
    // 按图底对齐：A 的第 H-1-k 行对 B 的第 BH-1-k 行
    const ya = H - 1 - k, yb = BH - 1 - k;
    let d = 0, n = 0;
    for (let x = 0; x < W; x += STEP) {
      d += Math.abs(A[ya * W + x] - B[yb * W + x]);
      n++;
    }
    if (n && d / n < CHROME_ROW_DIFF) top = ya;
    else break;
  }
  // cutBottom 的对外单位是「预览缩略图行」（PREVIEW_W 宽度下的行），
  // 而这里的 H 是检测图（DETECT_W）的高度，必须换算回去。
  const rows = Math.max(0, H - top);
  return Math.max(0, Math.round(rows * a.thumb.height / H));
}

/**
 * 全量检测。force=true 时连手动改过的接缝也重算（点「重新检测」）。
 */
async function detectAll(force) {
  items.forEach(it => {
    if (!it.offs) it.offs = { overlap: 0, cutBottom: 0, cutTop: null, dir: 'over', seamShift: 0 };
    if (it.offs.dir === undefined) it.offs.dir = 'over';
  });
  if (items.length) items[0].offs.overlap = 0;
  // 强制重测 = 回到算法值：先把所有手动标记清掉，再整体重算
  if (force) items.forEach(it => { it.authored = false; });

  const recent = [];
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1], cur = items[i];
    if (force || !cur.authored) {
      const r = detectOverlap(prev, cur, recent);
      cur.offs.overlap = r.ov;
      cur.score = r.bestDiff;
      cur.valid = r.ov > 0;
      cur.detail = r.detail;
      cur.lowConfidence = !!(r.detail && r.detail.lowConfidence);
      cur.offs.dir = 'over';
    } else {
      cur.valid = cur.offs.overlap > 0;
    }
    if (cur.valid && cur.offs.overlap > 0 && cur.offs.overlap < cur.thumb.height * 0.8) {
      recent.push(cur.offs.overlap);
      if (recent.length > 5) recent.shift();
    }
    await new Promise(res => setTimeout(res, 0));
  }

  // 底栏：每张都测（中间图要裁、最后一张保留，是否裁由 layout 决定）
  for (let i = 0; i < items.length; i++) {
    const ref = i > 0 ? items[i - 1] : items[i + 1];
    items[i].offs.cutBottom = ref ? detectOcclusion(items[i], ref) : 0;
  }

  // 会话级结构分类 + 接缝复核。
  // 一组截图来自同一个 App 的同一个页面，顶带（状态栏+header）和底带
  // （输入框 dock/操作栏）是会话常量；逐对检测只负责给重叠量。
  // 分类结果同时用于接缝复核（只比内容区里真正能对上的行）。
  sessionProfile = null;
  if (items.length >= 2) {
    const grays = items.map(it => it.gray);
    const detH = grays[0].height;
    const rawDet = items.slice(1).map(it => it.offs.overlap * detH / it.thumb.height);
    const profile = Core.chromeProfile(grays, rawDet, {});
    const refined = Core.refineSeams(grays, rawDet, profile, {});
    sessionProfile = profile;
    for (let i = 1; i < items.length; i++) {
      const cur = items[i];
      const rec = refined.seams[i - 1];
      if (!cur.authored && rec) {
        const ovThumb = Math.max(0, Math.round(refined.overlaps[i - 1] * cur.thumb.height / detH));
        cur.offs.overlap = ovThumb;
        cur.valid = ovThumb > 0;
        cur.noOverlap = !!rec.noOverlap;
        cur.verify = rec;
        // 复核通过（接缝处纹理对得上）或明确判定无重叠 → 不再标黄
        if (rec.noOverlap) cur.lowConfidence = false;
        else if (rec.sharp || (rec.med != null && isFinite(rec.med) && rec.med <= Core.DEFAULTS.seamSnapGate)) {
          cur.lowConfidence = false;
        }
      }
    }
    // 顶带 / 底带统一用会话分类（手动 cutTop 优先）
    items.forEach(it => {
      it.offs.topChrome = Math.round(profile.topRatio * it.thumb.height);
      const er = Core.entryRow(it.gray, profile.topRows, {});
      if (er != null) it.offs.entryTop = Math.round(er * it.thumb.height / detH);
      if (profile.bottomRows > 0) {
        it.offs.cutBottom = Math.round(profile.bottomRatio * it.thumb.height);
      }
    });
  }

  // 存一份算法快照，供「恢复算法值」用。
  // 手动改过的接缝不覆盖快照，否则快照会被污染成「改后的值」。
  items.forEach(it => {
    if (it.authored && it.algo) {
      // 只刷新始终由算法决定的底栏高度，overlap/dir 保留原始快照
      it.algo.cutBottom = it.offs.cutBottom;
      return;
    }
    it.algo = {
      overlap: it.offs.overlap, cutBottom: it.offs.cutBottom,
      dir: it.offs.dir, seamShift: it.offs.seamShift || 0,
    };
  });
}

/* ================= 接缝列表 ================= */
/** 显示会话级结构分类（顶带/底带），让用户知道算法按哪种页面结构处理 */
function renderStructure() {
  if (!els.structInfo) return;
  if (!items.length) { els.structInfo.textContent = ''; return; }
  if (!sessionProfile || items.length < 2) {
    els.structInfo.textContent = t('structure_none');
    return;
  }
  const th = items[0].thumb.height;
  els.structInfo.textContent = t('structure_info', {
    top: Math.round(sessionProfile.topRatio * th),
    topKind: t(sessionProfile.topKind === 'header' ? 'kind_header' : 'kind_status'),
    bottom: Math.round(sessionProfile.bottomRatio * th),
    bottomKind: t(sessionProfile.bottomKind === 'dock' ? 'kind_dock' : 'kind_none'),
  });
}

function seamChanged(it) {
  if (!it.algo) return false;
  return it.authored && (it.offs.overlap !== it.algo.overlap
    || it.offs.dir !== it.algo.dir
    || it.offs.cutBottom !== it.algo.cutBottom);
}

function renderPairs(reordered) {
  els.pairList.innerHTML = '';
  renderStructure();
  if (selectedSeam >= items.length) selectedSeam = Math.max(1, items.length - 1);

  if (reordered) {
    const tip = document.createElement('div');
    tip.className = 'seam-sub';
    tip.style.margin = '2px 0 6px';
    tip.textContent = t('sorted');
    els.pairList.appendChild(tip);
  }

  let changedCount = 0;
  for (let i = 1; i < items.length; i++) {
    const it = items[i];
    const th = it.thumb.height;
    const o = it.offs;
    const pct = (o.overlap / th * 100).toFixed(1);
    const changed = seamChanged(it);
    if (changed) changedCount++;

    const seam = document.createElement('div');
    seam.className = 'seam' + (selectedSeam === i ? ' selected' : '');
    seam.dataset.index = String(i);

    const main = document.createElement('div');
    main.className = 'seam-main';
    const badge = it.noOverlap
      ? '<span class="badge ok">' + t('badge_joined') + '</span>'
      : (it.lowConfidence || !it.valid)
        ? '<span class="badge">' + t('badge_pending') + '</span>'
        : (changed ? '<span class="badge">' + t('badge_adjusted') + '</span>' : '<span class="badge ok">' + t('badge_detected') + '</span>');
    const dirLabel = o.dir === 'over' ? t('dir_over') : t('dir_under');
    main.innerHTML = `<div class="seam-title">${t('seam_index', { a: i, b: i + 1 })}${badge}</div>
      <div class="seam-sub">${t('seam_sub', { px: o.overlap, pct, dir: dirLabel })}</div>`;

    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'seam-restore' + (changed ? ' changed' : '');
    restore.textContent = '↺';
    restore.title = t('restore_algo');
    restore.disabled = !changed;
    restore.onclick = e => { e.stopPropagation(); restoreSeam(i); };

    seam.append(main, restore);
    seam.onclick = () => selectSeam(i);
    els.pairList.appendChild(seam);
  }

  els.seamAside.textContent = changedCount
    ? t('seam_count_adjusted', { n: items.length - 1, m: changedCount })
    : t('seam_count', { n: items.length - 1 });

  updateEditor();
}

/** 选中接缝 → 打开编辑器 */
function selectSeam(i) {
  if (i < 1 || i >= items.length) return;
  selectedSeam = i;
  els.pairList.querySelectorAll('.seam').forEach(el => {
    el.classList.toggle('selected', Number(el.dataset.index) === i);
  });
  updateEditor();
}

function updateEditor() {
  const i = selectedSeam;
  if (i < 1 || i >= items.length) { els.seamEditor.hidden = true; return; }
  els.seamEditor.hidden = false;
  const it = items[i], th = it.thumb.height, o = it.offs;
  const changed = seamChanged(it);

  els.seamPreviewTitle.textContent = t('seam_index', { a: i, b: i + 1 });
  els.seamMode.textContent = changed ? t('manual') : t('algo_value');
  els.seamMode.style.color = changed ? 'var(--warn)' : 'var(--sub)';

  els.ovRange.max = String(th - 1);
  els.ovRange.value = String(o.overlap);
  els.ovVal.textContent = `${o.overlap}px · ${(o.overlap / th * 100).toFixed(1)}%`;
  els.dirUnder.classList.toggle('on', o.dir !== 'over');
  els.dirOver.classList.toggle('on', o.dir === 'over');
  els.restoreSeam.disabled = !changed;
  els.cbVal.textContent = `${Math.round(items[i - 1].offs.cutBottom || 0)}px`;
  drawSeamPreview(els.seamPreviewCanvas, items[i - 1], it);
}

/** 编辑重叠量（pushHistory 由调用方控制，拖动时只推一次） */
function setOverlap(i, v, record) {
  const it = items[i];
  const th = it.thumb.height;
  const nv = Math.max(0, Math.min(th - 1, Math.round(v)));
  if (nv === it.offs.overlap) return;
  if (record) pushHistory();
  it.offs.overlap = nv;
  it.authored = true;
  it.valid = nv > 0;
  if (Number(els.ovRange.value) !== nv) els.ovRange.value = String(nv);
  els.ovVal.textContent = `${nv}px · ${(nv / th * 100).toFixed(1)}%`;
  drawSeamPreview(els.seamPreviewCanvas, items[i - 1], it);
  markChanged(i);
}

/** 只更新这一条接缝的角标，不整表重绘（拖动时不掉帧） */
function markChanged(i) {
  const it = items[i];
  const seam = els.pairList.querySelector(`.seam[data-index="${i}"]`);
  if (!seam) return;
  const changed = seamChanged(it);
  const badge = seam.querySelector('.badge');
  if (badge) {
    const joined = it.noOverlap && !changed;
    const ok = joined || (!it.lowConfidence && it.valid && !changed);
    badge.className = 'badge' + (ok ? ' ok' : '');
    badge.textContent = joined ? t('badge_joined')
      : (it.lowConfidence || !it.valid) ? t('badge_pending')
      : (changed ? t('badge_adjusted') : t('badge_detected'));
  }
  const sub = seam.querySelector('.seam-sub');
  if (sub) {
    const th = it.thumb.height;
    sub.textContent = t('seam_sub', { px: it.offs.overlap, pct: (it.offs.overlap / th * 100).toFixed(1), dir: (it.offs.dir === 'over' ? t('dir_over') : t('dir_under')) });
  }
  const r = seam.querySelector('.seam-restore');
  if (r) { r.disabled = !changed; r.classList.toggle('changed', changed); }
  els.seamMode.textContent = changed ? t('manual') : t('algo_value');
  els.seamMode.style.color = changed ? 'var(--warn)' : 'var(--sub)';
  els.restoreSeam.disabled = !changed;
}

function setDir(i, dir) {
  const it = items[i];
  if (it.offs.dir === dir) return;
  pushHistory();
  it.offs.dir = dir;
  it.authored = true;
  els.dirUnder.classList.toggle('on', dir !== 'over');
  els.dirOver.classList.toggle('on', dir === 'over');
  drawSeamPreview(els.seamPreviewCanvas, items[i - 1], it);
  markChanged(i);
}

function restoreSeam(i) {
  const it = items[i];
  if (!it.algo) return;
  pushHistory();
  it.offs.overlap = it.algo.overlap;
  it.offs.dir = it.algo.dir;
  it.authored = false;
  it.valid = it.offs.overlap > 0;
  // 底栏是全局参数（一次调所有中间图），恢复时也一起恢复
  items.forEach(x => {
    if (!x.algo) return;
    x.offs.cutBottom = x.algo.cutBottom;
  });
  renderPairs(false);
  toast(t('restored'));
}

// 滑块：每次开始拖动推一次历史快照，拖动过程只更新画面
els.ovRange.addEventListener('pointerdown', () => pushHistory());
els.ovRange.addEventListener('keydown', () => pushHistory());
els.ovRange.oninput = () => setOverlap(selectedSeam, parseInt(els.ovRange.value, 10) || 0, false);
els.dirUnder.onclick = () => setDir(selectedSeam, 'under');

/** 调整上图底栏高度（统一作用于所有中间图，最后一张保留） */
function setCutBottom(delta) {
  pushHistory();
  const i = Math.max(0, selectedSeam - 1);
  const it = items[i];
  const th = it.thumb.height;
  const v = Math.max(0, Math.min(Math.round(th * MAX_UI_BAND),
    Math.round(it.offs.cutBottom || 0) + delta));
  // 只有最后一张的底栏要保留，其余每张（含第一张，它是第 1 条接缝的上图）都要裁
  items.forEach((x, k) => {
    if (k !== items.length - 1) {
      x.offs.cutBottom = Math.round(v * (x.thumb.height / th));
      x.authored = true;
    }
  });
  els.cbVal.textContent = `${v}px`;
  drawSeamPreview(els.seamPreviewCanvas, items[selectedSeam - 1], items[selectedSeam]);
  toast(t('bottom_bar', { px: v }));
}
els.cbMinus.onclick = () => setCutBottom(-4);
els.cbPlus.onclick = () => setCutBottom(4);
els.dirOver.onclick = () => setDir(selectedSeam, 'over');
els.restoreSeam.onclick = () => restoreSeam(selectedSeam);

/** 步进按钮：单击 ±1px，按住连续加减（长按只推一次历史） */
[['ovMinus', -1], ['ovPlus', 1]].forEach(([id, delta]) => {
  const b = els[id];
  let timer = null, rep = null, byPointer = false;
  const step = () => setOverlap(selectedSeam, items[selectedSeam].offs.overlap + delta, false);
  const stop = () => { clearTimeout(timer); clearInterval(rep); timer = rep = null; };
  b.addEventListener('pointerdown', e => {
    e.preventDefault();
    byPointer = true;
    pushHistory();
    step();
    timer = setTimeout(() => { rep = setInterval(step, 60); }, 380);
  });
  b.addEventListener('pointerup', stop);
  b.addEventListener('pointerleave', stop);
  b.addEventListener('pointercancel', stop);
  // 键盘/程序触发只有 click，没有 pointerdown
  b.addEventListener('click', () => {
    if (byPointer) { byPointer = false; return; }
    pushHistory();
    step();
  });
});

/**
 * 接缝预览：显示最终输出中接缝上下各 200 行，
 * 上半蓝框、下半绿框、中间橙色高亮拼接线。
 */
const SEAM_PREVIEW_H = 200;
function drawSeamPreview(canvas, a, b) {
  const W = PREVIEW_W;
  const o = b.offs;
  const ov = o.overlap;
  const th = a.thumb.height;
  const Btop = Math.round(Core.DEFAULTS.contentTopRatio * th);
  const Bbot = Math.max(0, Math.round(a.offs.cutBottom || 0));
  const d = th - ov;
  let aFrom, aTo, bFrom, bTo;
  if (o.dir === 'over') {
    // 与 Core.layout 的 over 分支保持一致：上图底栏要从 A 的终点和 B 的起点同时扣掉
    aTo = Math.min(th, d + Btop - Bbot);
    aFrom = Math.max(0, aTo - SEAM_PREVIEW_H);
    bFrom = Math.max(0, Btop - Bbot);
    bTo = Math.min(b.thumb.height, bFrom + SEAM_PREVIEW_H);
  } else {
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
  cx.lineWidth = 3;
  cx.strokeStyle = '#0a84ff';
  cx.strokeRect(1.5, 1.5, W - 3, aH - 3);
  cx.strokeStyle = '#30d158';
  cx.strokeRect(1.5, aH + 1.5, W - 3, bH - 3);
  cx.strokeStyle = '#ff9f0a';
  cx.lineWidth = 4;
  cx.beginPath(); cx.moveTo(0, aH); cx.lineTo(W, aH); cx.stroke();
}

els.autoBtn.onclick = async () => {
  els.autoBtn.textContent = t('detecting');
  els.autoBtn.disabled = true;
  await new Promise(r => setTimeout(r, 20));
  await detectAll(true);
  renderPairs(false);
  els.autoBtn.textContent = t('redetect');
  els.autoBtn.disabled = false;
  toast(t('redetected'));
};

els.orderBtn.onclick = () => {
  autoSort();
  history = [];
  els.undo.disabled = true;
  renderList();
  detectAll(true).then(() => renderPairs(true));
};

els.undo.onclick = undo;

/* ================= 重置 ================= */
els.reset.onclick = () => {
  items.forEach(it => URL.revokeObjectURL(it.url));
  items = [];
  sessionProfile = null;
  history = [];
  selectedSeam = 1;
  if (lastUrl) URL.revokeObjectURL(lastUrl);
  lastUrl = null; lastBlob = null;
  els.undo.disabled = true;
  els.list.innerHTML = '';
  els.pairList.innerHTML = '';
  els.seamEditor.hidden = true;
  els.orderCard.hidden = els.detectCard.hidden = els.limitCard.hidden = true;
  els.resultCard.hidden = true;
  els.gen.disabled = els.save.disabled = true;
  els.progress.style.display = 'none';
  els.widthSel.value = '1206';
  els.formatSel.value = 'jpeg';
  els.qualitySel.value = '0.95';
  els.sizeSel.value = '0';
  els.gap.value = '0';
  els.autoBtn.textContent = t('redetect');
  toast(t('reset_done'));
};

/* ================= 布局 ================= */
function layout(W, gapPx, dims, offsets) {
  const scaled = dims.map(d => Object.assign({}, d, {
    h: Math.max(2, Math.round(d.h * W / d.w)),
    th: d.th || Math.max(2, Math.round(d.h * PREVIEW_W / d.w)),
  }));
  const L = Core.layout(scaled, offsets, gapPx, {});
  const rows = L.rows.map((r, i) => ({
    y: r.y, drawH: r.drawH, cropTop: r.srcY,
    cropBottom: Math.max(0, scaled[i].h - r.srcY - r.srcH),
    srcRatio: dims[i].h / scaled[i].h,
  }));
  return { W, H: Math.max(1, L.height), rows };
}

/* ================= 画布上限探测 ================= */
/**
 * 探测设备能创建多大画布。
 *
 * 旧版硬编码 IOS_MAX_EDGE=4096，7 张图（1206×~10000）会被压到 4096 高、
 * 宽度跟着缩到 ~470，文字自然糊。真实上限因设备/系统而异
 * （iPhone 常见 16.7M 像素，桌面浏览器更高），所以这里实测：
 * 建一个同尺寸画布，画一个像素再读回来，读不到就是超限。
 */
function canvasOk(w, h) {
  if (w < 1 || h < 1 || !isFinite(w) || !isFinite(h)) return false;
  const key = `${w}x${h}`;
  if (key in canvasScaleCache) return canvasScaleCache[key];
  let ok = false;
  try {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    if (g && c.width === w && c.height === h) {
      g.fillStyle = '#fff'; g.fillRect(0, 0, 2, 2);
      g.fillStyle = '#000'; g.fillRect(w - 1, h - 1, 1, 1);
      const d = g.getImageData(w - 1, h - 1, 1, 1).data;
      ok = d[3] === 255 && d[0] === 0;
    }
  } catch (e) { ok = false; }
  canvasScaleCache[key] = ok;
  return ok;
}

/** 在不超过设备上限的前提下，找最大可用缩放（≤1） */
function fitScale(W, H) {
  if (canvasOk(W, H)) return 1;
  let s = 1;
  for (let k = 0; k < 24 && s > 0.15; k++) {
    s *= 0.85;
    if (canvasOk(Math.max(1, Math.round(W * s)), Math.max(1, Math.round(H * s)))) return s;
  }
  return 0.15;
}

/* ================= 生成 ================= */
els.gen.onclick = async () => {
  if (items.length < 2) return;
  const gap = Math.max(0, parseInt(els.gap.value, 10) || 0);
  const targetW = parseInt(els.widthSel.value, 10) || 1206;
  const format = els.formatSel.value === 'png' ? 'png' : 'jpeg';
  const quality = parseFloat(els.qualitySel.value) || 0.95;
  const maxMB = parseFloat(els.sizeSel.value) || 0;

  els.progress.style.display = 'block';
  els.resultCard.hidden = true;
  els.gen.disabled = true;
  setp(2, t('preparing'));

  try {
    const dims = items.map(it => ({ w: it.w, h: it.h, th: it.thumb.height }));
    const offs = items.map(it => it.offs || {});

    const render = async (w, q, fmt) => {
      const full = layout(w, gap, dims, offs);
      const s = fitScale(full.W, full.H);
      const cw = Math.max(1, Math.round(full.W * s));
      const ch = Math.max(1, Math.round(full.H * s));

      setp(6, t('canvas_size', { w: cw, h: ch }));
      const canvas = document.createElement('canvas');
      canvas.width = cw; canvas.height = ch;
      const cx = canvas.getContext('2d', { alpha: false });
      cx.fillStyle = '#fff'; cx.fillRect(0, 0, cw, ch);

      for (let i = 0; i < items.length; i++) {
        setp(8 + Math.round(i / items.length * 78), t('processing', { n: i + 1, total: items.length }));
        const bmp = await createImageBitmap(items[i].file);
        const r = full.rows[i];
        const sy = r.cropTop * r.srcRatio;
        const sh = Math.max(1, bmp.height - sy - r.cropBottom * r.srcRatio);
        cx.drawImage(bmp, 0, sy, bmp.width, sh, 0, r.y * s, cw, r.drawH * s);
        bmp.close();
        await new Promise(res => setTimeout(res, 0));
      }

      setp(90, t('encoding'));
      const blob = await new Promise(res => {
        if (fmt === 'png') canvas.toBlob(res, 'image/png');
        else canvas.toBlob(res, 'image/jpeg', q);
      });
      if (!blob) throw new Error(t('encode_fail'));
      return { blob, w: cw, h: ch, fullW: full.W, fullH: full.H, scale: s };
    };

    let out = await render(targetW, quality, format);

    if (maxMB > 0) {
      const limit = maxMB * 1048576;
      let q = quality, w = targetW;
      while (out.blob.size > limit && format === 'jpeg' && q > 0.5) {
        q = Math.max(0.5, q - 0.1);
        setp(93, t('shrinking_quality', { mb: (out.blob.size / 1048576).toFixed(1), q: q.toFixed(2) }));
        out = await render(w, q, format);
      }
      while (out.blob.size > limit && w > 480) {
        w = Math.round(w * 0.85);
        setp(93, t('shrinking_width', { w }));
        out = await render(w, q, format);
      }
    }

    if (lastUrl) URL.revokeObjectURL(lastUrl);
    lastUrl = URL.createObjectURL(out.blob);
    lastBlob = out.blob;
    els.resultImg.src = lastUrl;

    const mb = (out.blob.size / 1048576).toFixed(2);
    els.resultMeta.textContent = `${out.w} × ${out.h} px · ${mb} MB · ${format.toUpperCase()}`;
    lastInfo = `${out.w} × ${out.h} · ${mb} MB`;
    els.resultAside.textContent = `${format.toUpperCase()} · ${mb}MB`;

    // 缩放过就如实告诉用户，别让人以为是自己选错了
    if (out.scale < 0.999) {
      els.resultWarn.hidden = false;
      els.resultWarn.textContent =
        t('canvas_cap', { w: out.w, target: targetW })
        + t('canvas_cap_tip');
    } else {
      els.resultWarn.hidden = true;
    }

    els.resultCard.hidden = false;
    els.save.disabled = false;
    setp(100, t('done'));
    setTimeout(() => { els.progress.style.display = 'none'; }, 700);
    els.resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    console.error(err);
    els.ptxt.textContent = t('failed', { msg: (err.message || err) });
    toast(t('gen_fail'));
  } finally {
    els.gen.disabled = false;
  }
};

/* ================= 预览组件（结果长图 / 单张截图共用） =================
   默认是带边距的浮层卡片，不再占满全屏；打开用 Viewer.open(src, info, alt)。
   双指缩放只缩放图片本身（1~4 倍），不缩放网页；退出后恢复 1 倍。
   退出：单击预览图或遮罩、点「完成」、Esc、左右边缘向内滑。 */
const Viewer = (() => {
  const SWIPE_EDGE = 24;   // 起手点距离屏幕边缘多少像素内才算边缘滑动
  const SWIPE_DIST = 70;   // 向内滑动多少像素触发退出
  const MAX_ZOOM = 4;      // 图片最多放大到 4 倍
  let vTouch = null;
  let zoom = 1;            // 当前图片缩放倍率（只作用于 <img>）
  let pinch = null;        // 双指缩放的起手状态

  function resetZoom() {
    zoom = 1;
    pinch = null;
    els.viewerImg.style.width = '';
    els.viewerBody.scrollLeft = 0;
  }
  function dist(a, b) {
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  }
  function mid(a, b) {
    return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
  }

  function open(src, info, alt) {
    if (!src) return;
    resetZoom();
    els.viewerImg.src = src;
    els.viewerImg.alt = alt || '';
    els.viewerInfo.textContent = info || '';
    els.viewer.hidden = false;
    els.viewerBody.scrollTop = 0;
    document.body.style.overflow = 'hidden';
  }
  function close() {
    clearTimeout(tapTimer);
    if (els.viewer.hidden) return;
    els.viewer.hidden = true;
    document.body.style.overflow = '';
    resetZoom();
  }

  els.viewerClose.onclick = close;
  // 点遮罩（浮层空白）关闭
  els.viewer.addEventListener('click', e => { if (e.target === els.viewer) close(); });

  // 预览图：单击关闭（延迟 280ms），双击放大 / 还原
  let tapTimer = null;
  const TAP_DELAY = 280;
  function closeSoon() {
    clearTimeout(tapTimer);
    tapTimer = setTimeout(() => { tapTimer = null; close(); }, TAP_DELAY);
  }
  function zoomAt(x, y) {
    const body = els.viewerBody;
    const rect = body.getBoundingClientRect();
    const next = zoom > 1.02 ? 1 : 2;          // 双击在 1x 与 2x 之间切换
    const ratio = next / zoom;
    const px = x - rect.left;
    const py = y - rect.top;
    const cx = body.scrollLeft + px;
    const cy = body.scrollTop + py;
    els.viewerImg.style.width = next > 1 ? (body.clientWidth * next) + 'px' : '';
    void body.scrollWidth;
    if (next > 1) {
      body.scrollLeft = cx * ratio - px;
      body.scrollTop = cy * ratio - py;
    } else {
      body.scrollLeft = 0;
      body.scrollTop = 0;
    }
    zoom = next;
  }
  els.viewerBody.addEventListener('click', e => {
    if (tapTimer) {                            // 第二击：取消关闭并切换缩放
      clearTimeout(tapTimer);
      tapTimer = null;
      zoomAt(e.clientX, e.clientY);
      return;
    }
    closeSoon();
  });

  // 预览打开时拦掉浏览器自身的双指缩放，缩放交给图片自己处理
  const blockGesture = e => { if (!els.viewer.hidden) e.preventDefault(); };
  document.addEventListener('gesturestart', blockGesture, { passive: false });
  document.addEventListener('gesturechange', blockGesture, { passive: false });

  els.viewer.addEventListener('touchstart', e => {
    if (e.touches.length === 2) {
      vTouch = null;
      const m = mid(e.touches[0], e.touches[1]);
      pinch = {
        scale: zoom, d: dist(e.touches[0], e.touches[1]), mid: m,
        rect: els.viewerBody.getBoundingClientRect(),
        left: els.viewerBody.scrollLeft, top: els.viewerBody.scrollTop,
        base: els.viewerBody.clientWidth || 1,
      };
      return;
    }
    if (e.touches.length !== 1) { vTouch = null; return; }
    const touch = e.touches[0];
    const edge = touch.clientX <= SWIPE_EDGE ? 1
      : touch.clientX >= window.innerWidth - SWIPE_EDGE ? -1 : 0;
    vTouch = { x: touch.clientX, y: touch.clientY, edge, fired: false };
  }, { passive: true });

  els.viewer.addEventListener('touchmove', e => {
    // 双指：只缩放图片，并阻止浏览器缩放网页
    if (e.touches.length === 2) {
      e.preventDefault();
      vTouch = null;
      if (!pinch) return;
      const a = e.touches[0], b = e.touches[1];
      let next = pinch.scale * (dist(a, b) / pinch.d);
      next = Math.min(MAX_ZOOM, Math.max(1, next));
      const ratio = next / pinch.scale;
      if (Math.abs(ratio - 1) < 0.003) return;
      const body = els.viewerBody;
      els.viewerImg.style.width = (pinch.base * next) + 'px';
      void body.scrollWidth;                      // 强制重排后再定位滚动点
      const m = mid(a, b);
      const startX = pinch.mid.x - pinch.rect.left;
      const startY = pinch.mid.y - pinch.rect.top;
      const curX = m.x - pinch.rect.left;
      const curY = m.y - pinch.rect.top;
      body.scrollLeft = (pinch.left + startX) * ratio - curX;
      body.scrollTop = (pinch.top + startY) * ratio - curY;
      zoom = next;
      return;
    }
    if (!vTouch || vTouch.fired) return;
    if (zoom > 1.02) return;                      // 放大状态下交给原生滑动，不触发边缘退出
    if (!vTouch.edge) return;
    const touch = e.touches[0];
    const dx = touch.clientX - vTouch.x;
    const dy = touch.clientY - vTouch.y;
    const inward = vTouch.edge === 1 ? dx : -dx;
    if (inward >= SWIPE_DIST && Math.abs(dy) < 50) {
      vTouch.fired = true;
      close();
    }
  }, { passive: false });

  els.viewer.addEventListener('touchend', e => {
    if (pinch && e.touches.length < 2) {
      pinch = null;
      if (zoom <= 1.02) resetZoom();              // 缩回原尺寸时彻底复位
    }
    if (!e.touches.length) vTouch = null;
  }, { passive: true });
  els.viewer.addEventListener('touchcancel', () => {
    pinch = null;
    zoom <= 1.02 ? resetZoom() : null;
    vTouch = null;
  }, { passive: true });

  return { open, close };
})();

function openViewer() {
  if (!lastUrl) return;
  Viewer.open(lastUrl, lastInfo, t('viewer_alt'));
}
els.resultThumb.onclick = openViewer;
els.resultThumb.onkeydown = e => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openViewer(); }
};
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') Viewer.close();
});

/** 文件名：源文件名（首张）+ 时间戳，避免重复 */
function makeFileName() {
  const base = (items[0]?.file?.name || 'screenshot')
    .replace(/\.[^.]+$/, '')
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .slice(0, 40);
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
    + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const ext = (lastBlob && lastBlob.type === 'image/png') ? 'png' : 'jpg';
  return `${base}_${t('file_n_images', { n: items.length })}_${ts}.${ext}`;
}

/* ================= 保存到相册 ================= */
/**
 * 保存图片。目标是「进相册」而不是「进文件」。
 *
 * 浏览器没有直接写相册的 API，按优先级试：
 *  1) Web Share（iOS Safari 15+ / Android Chrome）：navigator.share({files})
 *     弹系统分享面板，选「存储图像」即入相册。唯一真正一步到相册的路径。
 *  2) 兜底：下载。桌面浏览器或分享不可用时只能落到「文件/下载」。
 * 所以按钮文案要如实反映结果，不要承诺做不到的事。
 */
async function saveToAlbum() {
  if (!lastBlob) return;
  const name = makeFileName();
  const type = lastBlob.type || 'image/jpeg';
  const file = new File([lastBlob], name, { type });

  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      els.save.textContent = t('saved');
      setTimeout(() => { els.save.textContent = t('save_album'); }, 1600);
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }

  const a = document.createElement('a');
  a.href = lastUrl;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  els.save.textContent = t('downloaded');
  setTimeout(() => { els.save.textContent = t('save_album'); }, 1600);
}
els.save.onclick = saveToAlbum;

if ('serviceWorker' in navigator)
  window.addEventListener('load', () =>
    navigator.serviceWorker.register('./sw.js').catch(() => {}));
