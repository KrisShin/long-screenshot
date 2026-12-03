'use strict';
/** 导出某组某条接缝附近的成品图局部（全分辨率 1206 宽），接缝画红线。
 * 用法：node bench/seam-crop.js <组名> <接缝序号从1起> [上下行数] */
const path = require('path');
const png = require('./png');
const { loadGroup, detectAll, render } = require('./run');

const group = process.argv[2];
const idx = parseInt(process.argv[3], 10);
const pad = parseInt(process.argv[4], 10) || 260;
const ROOT = process.env.LONGSHOT_TEST_DIR || 'D:/Downloads/test';
const dir = path.join(ROOT, group);
const items = loadGroup(dir);
const profile = detectAll(items);
const { out, L } = render(items);
const seamY = Math.round(L.rows[idx].y);
const from = Math.max(0, seamY - pad), to = Math.min(out.height, seamY + pad);
const W = out.width, H = to - from + 4;
const sheet = { width: W, height: H, data: Buffer.alloc(W * H * 4) };
sheet.data.fill(40);
let yy = 0;
for (let y = from; y < seamY; y++, yy++) out.data.copy(sheet.data, yy * W * 4, y * W * 4, (y + 1) * W * 4);
for (let m = 0; m < 4; m++, yy++) for (let x = 0; x < W; x++) {
  const o = (yy * W + x) * 4; sheet.data[o] = 255; sheet.data[o + 1] = 40; sheet.data[o + 2] = 40; sheet.data[o + 3] = 255;
}
for (let y = seamY; y < to; y++, yy++) out.data.copy(sheet.data, yy * W * 4, y * W * 4, (y + 1) * W * 4);
const file = path.join(__dirname, 'out', `seam-${group}-${idx}.png`);
png.write(file, sheet);
const s = items[idx];
console.log(file, `${sheet.width}x${sheet.height}`, 'ov=', s.offs.overlap, 'top=', s.offs.topChrome, 'noOverlap=', !!s.noOverlap, 'profile=', profile.type);
