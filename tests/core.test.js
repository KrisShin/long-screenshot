/**
 * core.js 回归测试：node --test tests/core.test.js
 * 覆盖 ALGORITHM.md §6 验收标准的核心算法部分。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../core.js');

function makeFrame(W, H, fill) {
  const gray = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) gray[y * W + x] = fill(x, y);
  }
  return { width: W, height: H, data: gray };
}

/** 合成一对滚动截图：文档由 rowPattern(y) 决定，A 拍 [0,H)，B 拍 [d,d+H) */
function makePair(W, H, d, rowPattern, chrome) {
  chrome = chrome || { top: 0, bottom: 0 };
  const a = makeFrame(W, H, (x, y) => {
    if (y < chrome.top || y >= H - chrome.bottom) return 0;
    return rowPattern(x, y);
  });
  const b = makeFrame(W, H, (x, y) => {
    if (y < chrome.top || y >= H - chrome.bottom) return 0;
    return rowPattern(x, y + d);
  });
  return { a, b };
}

/** 非周期性纹理：每 6×6 像素一个伪随机灰度块（模拟文字/图片的局部纹理） */
function hash2(a, b) {
  let h = (a * 374761393 + b * 668265263) | 0;
  h = (h ^ (h >> 13)) * 1274126177 | 0;
  return ((h ^ (h >> 16)) >>> 0) % 256;
}
function texture(x, y) {
  return hash2(Math.floor(x / 6), Math.floor(y / 6));
}

function pattern(x, y) {
  // 有结构的确定性图案（模拟真实截图：色带 + 文字块 + 低频渐变），
  // 逐像素伪随机图案不符合真实截图特征，会让基于块的匹配失效。
  var band = Math.floor(y / 40) % 3;
  var text = (Math.floor(x / 12) + Math.floor(y / 8)) % 4;
  return 60 + band * 25 + text * 12 + (y % 5) * 2;
}

test('toGray 转换长度与亮度', () => {
  const rgba = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255]);
  const g = C.toGray(rgba, 2, 1);
  assert.equal(g.length, 2);
  assert.equal(g[0], 255);
  assert.equal(g[1], 0);
});

test('正确重叠检测：无 chrome，d=60 → o=H-60', () => {
  const W = 180, H = 300, d = 60;
  const { a, b } = makePair(W, H, d, pattern);
  const r = C.detectOverlap(a, b);
  assert.equal(r.ok, true, `应命中，实际 ${r.reason}`);
  assert.ok(Math.abs(r.overlap - (H - d)) <= 8, `o=${r.overlap}, 期望≈${H - d}`);
  assert.ok(r.score < C.DEFAULTS.goodDiff, `score=${r.score}`);
});

test('正确重叠检测：带顶/底 chrome（各 15%）', () => {
  const W = 180, H = 300, d = 60;
  const chrome = { top: Math.round(H * 0.15), bottom: Math.round(H * 0.15) };
  const { a, b } = makePair(W, H, d, pattern, chrome);
  const r = C.detectOverlap(a, b);
  assert.equal(r.ok, true, `应命中，实际 ${r.reason}`);
  assert.ok(Math.abs(r.overlap - (H - d)) <= 10, `o=${r.overlap}, 期望≈${H - d}`);
});

test('多候选命中：取最优，不重复', () => {
  const W = 180, H = 300, d = 60;
  const { a, b } = makePair(W, H, d, pattern);
  const r = C.detectOverlap(a, b);
  assert.ok(r.candidates >= 1);
  assert.equal(r.lowConfidence, false, `lowConfidence 应为 false, score=${r.score}, consensus=${r.consensus}`);
});

test('不相邻图片：纯随机噪声不产生高置信匹配', () => {
  const W = 180, H = 300;
  const a = makeFrame(W, H, (x, y) => (x * 31 + y * 17) % 256);
  const b = makeFrame(W, H, (x, y) => (x * 79 + y * 13 + 97) % 256);
  const r = C.detectOverlap(a, b);
  assert.equal(r.ok, false);
  assert.ok(r.reason === 'no_match' || r.reason === 'bad_geometry');
});

test('轨迹先验：稳定历史使候选偏向期望值', () => {
  const W = 180, H = 300, d = 60;
  const { a, b } = makePair(W, H, d, pattern);
  const state = { recent: [240, 242, 239, 241] };
  const r = C.detectOverlap(a, b, {}, state);
  assert.equal(r.ok, true);
  assert.ok(Math.abs(r.overlap - 240) <= 16, `o=${r.overlap}`);
});

test('layout 上盖下：A 底栏被裁，最后一张保留自身底栏', () => {
  const dims = [{ h: 100, th: 100, w: 50 }, { h: 100, th: 100, w: 50 }];
  const offs = [{ cutBottom: 10 }, { overlap: 40, cutBottom: 10, dir: 'under' }];
  const L = C.layout(dims, offs, 0);
  assert.equal(L.height, 160); // 200 - 40 + 0：A 裁 10，B 不裁
  // A 画到 90；A 最后一行(89)对应 B 的第 89-(100-40)=29 行，B 从 30 接上到 100
  assert.deepEqual(L.rows.map(r => [r.srcY, r.drawH]), [[0, 90], [30, 70]]);
});

test('layout 下盖上：A 底栏被裁掉，B 的起点随之左移，接缝不重复不丢行', () => {
  const dims = [{ h: 100, th: 100, w: 50 }, { h: 100, th: 100, w: 50 }];
  const offs = [{ cutBottom: 10 }, { overlap: 40, cutBottom: 10, dir: 'over' }];
  const L = C.layout(dims, offs, 0);
  assert.equal(L.height, 160); // 200 - 40 + 0：B 保留自身底栏
  // d=60, Btop=15, A 底栏 10 → A 到 65，B 从 65-60=5 画到 100。
  // 恒等式 start[j] === end[j-1] - d 必须成立，否则接缝处会重复或断裂。
  assert.deepEqual(L.rows.map(r => [r.srcY, r.drawH]), [[0, 65], [5, 95]]);
});

test('layout 下盖上：cutBottom 真的生效（早先只在 under 分支起作用）', () => {
  const dims = [{ h: 100, th: 100, w: 50 }, { h: 100, th: 100, w: 50 }];
  const mk = cut => C.layout(dims, [{ cutBottom: cut }, { overlap: 40, cutBottom: 10, dir: 'over' }], 0);
  const a = mk(0), b = mk(20);
  assert.notDeepEqual(a.rows, b.rows, 'cutBottom 变化必须改变下盖上的排布');
  assert.equal(b.rows[0].drawH, 55); // 60 + 15 - 20
  assert.equal(b.rows[1].srcY, -5 < 0 ? 0 : -5); // 被 clamp 到 0
});

test('layout 单张图不裁底栏（没有拼接时裁了会丢内容）', () => {
  const dims = [{ h: 100, th: 100, w: 50 }];
  const offs = [{ cutBottom: 10 }];
  const L = C.layout(dims, offs, 0);
  assert.equal(L.height, 100);
  assert.deepEqual(L.rows.map(r => [r.srcY, r.drawH]), [[0, 100]]);
});

test('layout 间隙 gap 被计入总高度', () => {
  const dims = [{ h: 100, th: 100, w: 50 }, { h: 100, th: 100, w: 50 }];
  const offs = [{ cutBottom: 10 }, { overlap: 40, cutBottom: 10, dir: 'under' }];
  const L = C.layout(dims, offs, 12);
  assert.equal(L.height, 172);
});

/* ---------- 三级级联 / ZNCC / 亮度漂移 ---------- */

test('znccRegion：完全相同区域 cost≈0，完全不同区域 cost 高', () => {
  const W = 210, H = 270;
  const a = makeFrame(W, H, pattern);
  const same = C.znccRegion(a.data, a.data, W, 0, 0, H, C.DEFAULTS);
  assert.ok(same.cost < 5, `cost=${same.cost}`);
  const other = makeFrame(W, H, (x, y) => pattern(y, x));
  const diff = C.znccRegion(a.data, other.data, W, 0, 0, H, C.DEFAULTS);
  assert.ok(diff.cost > same.cost, `不同区域 cost=${diff.cost} 应大于相同区域`);
});

test('znccRegion：整体亮度缩放不影响 cost（L1 会崩，ZNCC 不会）', () => {
  const W = 210, H = 270;
  const a = makeFrame(W, H, pattern);
  // 线性亮度变换：v -> 0.7*v + 30，均值/方差都变，形状不变
  const b = makeFrame(W, H, (x, y) => Math.round(0.7 * pattern(x, y) + 30));
  const r = C.znccRegion(a.data, b.data, W, 0, 0, H, C.DEFAULTS);
  assert.ok(r.cost < 5, `线性亮度变换后 cost=${r.cost}，应仍接近 0`);
});

test('亮度漂移下仍能检出正确重叠（走 ZNCC 级）', () => {
  const W = 180, H = 300, d = 60;
  const { a, b } = makePair(W, H, d, pattern);
  // 让 B 整体变亮：L1 度量会失效
  const bb = { width: W, height: H, data: b.data.map(v => Math.min(255, Math.round(v * 1.25 + 20))) };
  const r = C.detectOverlap(a, bb);
  assert.equal(r.ok, true, `应命中，实际 ${r.reason}`);
  assert.ok(Math.abs(r.overlap - (H - d)) <= 8, `o=${r.overlap}, 期望≈${H - d}`);
});

test('小重叠（<35% 图高）：靠宽窗口 + ZNCC 复核仍能检出', () => {
  const W = 180, H = 300, d = 230; // 重叠仅 70 行 ≈ 23%
  // 用非周期性纹理：pattern() 的色带周期是 120 行，d=230 时真假峰会混淆，
  // 那是测试素材本身的缺陷，不是算法问题。
  const { a, b } = makePair(W, H, d, texture);
  const r = C.detectOverlap(a, b);
  assert.equal(r.ok, true, `应命中，实际 ${r.reason}`);
  assert.ok(Math.abs(r.overlap - (H - d)) <= 8, `o=${r.overlap}, 期望≈${H - d}`);
  assert.equal(r.lowConfidence, false, '宽窗口 + ZNCC 复核通过后应视为可信');
});

test('三级都失败时强制 lowConfidence，绝不静默给错坐标', () => {
  const W = 180, H = 300;
  // 两张毫无关系的图：任何重叠量都不该被当作可信
  const a = makeFrame(W, H, (x, y) => (x * 7 + y * 13) % 256);
  const b = makeFrame(W, H, (x, y) => (x * 31 + y * 17 + 90) % 256);
  const r = C.detectOverlap(a, b);
  if (r.ok) assert.equal(r.lowConfidence, true, '无关系图对必须标低置信');
  else assert.equal(r.ok, false);
});

test('detectChrome：顶栏与底栏都固定时，两侧都被探到', () => {
  const W = 240, H = 600, d = 150;
  const pair = makePair(W, H, d, texture, { top: 40, bottom: 60 });
  const c = C.detectChrome(pair.a, pair.b);
  // chrome 行差为 0，内容行差不为 0 —— 允许 ±2 行的抗锯齿容差
  assert.ok(Math.abs(c.top - 40) <= 2, `top=${c.top} 期望≈40`);
  assert.ok(Math.abs((H - c.bottom) - 60) <= 2, `bottom 余量=${H - c.bottom} 期望≈60`);
});

test('detectChrome：只有顶栏固定时，底边不放开（不能凭空吃到底）', () => {
  const W = 240, H = 600, d = 150;
  const pair = makePair(W, H, d, texture, { top: 40, bottom: 0 });
  const c = C.detectChrome(pair.a, pair.b);
  assert.ok(Math.abs(c.top - 40) <= 2, `top=${c.top} 期望≈40`);
  assert.equal(c.bottom, H, '没测到底栏就该保持图底，否则假阳性会涌进来');
});

test('scoreRegion：纯色平坦块弃权，不会被当成完美匹配', () => {
  const W = 200, H = 400;
  const flat = makeFrame(W, H, () => 25);       // 深色主题背景：整片同色
  const r = C.scoreRegion(flat.data, flat.data, W, 0, 0, 200, C.DEFAULTS);
  assert.equal(r.blocks, 0, '全是平坦块，有效块应为 0');
  assert.equal(r.score, Infinity, '没有证据就不能给低分（低分=看起来很像）');
  assert.ok(r.flat > 0);
});

test('平坦区不会造出假匹配：两段不同内容的纯色页判不匹配', () => {
  const W = 200, H = 400;
  const a = makeFrame(W, H, (x, y) => (y < 200 ? 25 : texture(x, y)));
  const b = makeFrame(W, H, (x, y) => (y < 200 ? texture(x, y) : 25));
  const r = C.detectOverlap(a, b, {}, {});
  assert.equal(r.ok, false, '只靠纯色区对上的重叠不能采信');
});

test('重叠完全落在固定 chrome 带内时判不匹配（作者栏互相看对眼）', () => {
  // 两张图各有 60 行固定顶栏，内容完全不同；重叠量落在顶栏范围内
  const W = 240, H = 600;
  const a = makeFrame(W, H, (x, y) => (y < 60 ? 200 : texture(x, y + 1000)));
  const b = makeFrame(W, H, (x, y) => (y < 60 ? 200 : texture(x, y + 5000)));
  const r = C.detectOverlap(a, b, {}, {});
  assert.equal(r.ok, false, '重叠区全是固定顶栏，内容区毫无对应，不能算匹配');
});
