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

test('layout 上盖下：输出高度 = 2H - o - Bbot，A 底栏被裁', () => {
  const dims = [{ h: 100, th: 100, w: 50 }, { h: 100, th: 100, w: 50 }];
  const offs = [{ cutBottom: 10 }, { overlap: 40, cutBottom: 10, dir: 'under' }];
  const L = C.layout(dims, offs, 0);
  assert.equal(L.height, 150); // 200 - 40 - 10
  // A 画到 90；A 最后一行(89)对应 B 的第 89-(100-40)=29 行，B 从 30 接上
  assert.deepEqual(L.rows.map(r => [r.srcY, r.drawH]), [[0, 90], [30, 60]]);
});

test('layout 下盖上：最后一张的底栏同样被裁，输出高度 = 2H - o - Bbot', () => {
  const dims = [{ h: 100, th: 100, w: 50 }, { h: 100, th: 100, w: 50 }];
  const offs = [{ cutBottom: 10 }, { overlap: 40, cutBottom: 10, dir: 'over' }];
  const L = C.layout(dims, offs, 0);
  assert.equal(L.height, 150); // 200 - 40 - 10（最后一张的输入框也不留）
  // d=60, Btop=15 → A 到 75，B 从 15 到 90（裁掉自身底栏）
  assert.deepEqual(L.rows.map(r => [r.srcY, r.drawH]), [[0, 75], [15, 75]]);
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
  assert.equal(L.height, 162);
});
