'use strict';
const fs = require('fs');
const path = require('path');
const Core = require('../core');
const png = require('./png');

const SRC = process.env.LONGSHOT_TEST_DIR || 'D:/Downloads/test';
const W = 480;

function load(dir, f) {
  const img = png.read(path.join(dir, f));
  const h = Math.max(1, Math.round(img.height * W / img.width));
  const small = png.resize(img, W, h);
  return { width: W, height: h, data: Core.toGray(small.data, W, h) };
}

function rowStats(a, b, y) {
  let d = 0, close = 0, n = 0;
  const A = a.data, B = b.data, W = a.width;
  for (let x = 0; x < W; x += 2) {
    const v = Math.abs(A[y * W + x] - B[y * W + x]);
    d += v; if (v < 8) close++; n++;
  }
  return { mean: d / n, close: close / n };
}

const ROOT = SRC;
for (const g of fs.readdirSync(ROOT)) {
  const dir = path.join(ROOT, g);
  if (!fs.statSync(dir).isDirectory()) continue;
  const files = fs.readdirSync(dir).filter(f => /\.png$/i.test(f)).sort();
  const imgs = files.map(f => load(dir, f));
  const H = imgs[0].height;
  // 对每一行，统计所有相邻对里「接近静止」的比例
  const band = 420;
  const topRows = [], botRows = [];
  for (let y = 0; y < band; y++) {
    let stat = 0, tot = 0;
    for (let i = 1; i < imgs.length; i++) {
      const s = rowStats(imgs[i - 1], imgs[i], y);
      if (s.mean < 6 || s.close > 0.55) stat++;
      tot++;
    }
    topRows.push(stat / tot);
  }
  for (let k = 0; k < band; k++) {
    let stat = 0, tot = 0;
    for (let i = 1; i < imgs.length; i++) {
      const y = H - 1 - k;
      const s = rowStats(imgs[i - 1], imgs[i], y);
      if (s.mean < 6 || s.close > 0.55) stat++;
      tot++;
    }
    botRows.push(stat / tot);
  }
  // 找「从边缘往里」连续 >=60% 静止的边界（允许少量噪声行）
  function edgeLen(arr, ratio) {
    let n = 0, miss = 0;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] >= ratio) { n = i + 1; miss = 0; }
      else { miss++; if (miss > 3) break; }
    }
    return n;
  }
  const summary = {};
  for (const r of [0.5, 0.6, 0.75, 0.9]) summary[r] = [edgeLen(topRows, r), edgeLen(botRows, r)];
  // 打印可读的稳定带（压缩）
  function runs(arr, ratio) {
    const out = [];
    let start = -1;
    for (let i = 0; i <= arr.length; i++) {
      const ok = i < arr.length && arr[i] >= ratio;
      if (ok && start < 0) start = i;
      if (!ok && start >= 0) { out.push([start, i - 1]); start = -1; }
    }
    return out.filter(r => r[1] - r[0] >= 2).map(r => `${r[0]}-${r[1]}`).join(' ');
  }
  console.log(`\n[${g}] H=${H}`);
  console.log('  top runs@0.6 :', runs(topRows, 0.6) || '(none)');
  console.log('  bot runs@0.6 :', runs(botRows, 0.6) || '(none)');
  console.log('  top runs@0.9 :', runs(topRows, 0.9) || '(none)');
  console.log('  bot runs@0.9 :', runs(botRows, 0.9) || '(none)');
  console.log('  edgeLen(top/bot) @ratio:', JSON.stringify(summary));
}
