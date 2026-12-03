'use strict';
const fs = require('fs');
const path = require('path');
const png = require('./png');

const SRC = process.env.LONGSHOT_TEST_DIR || 'D:/Downloads/test';
const groups = fs.readdirSync(SRC).filter(g => fs.statSync(path.join(SRC, g)).isDirectory());
const CW = 600;               // 每张裁切显示宽
const CH = 230;               // 显示高（对应源图约 460 行）
const LBL = 26;
const cols = 2;
const rows = Math.ceil(groups.length / cols);
const sheet = { width: cols * CW + (cols - 1) * 10, height: rows * (CH + LBL) + (rows - 1) * 10, data: Buffer.alloc(0) };
sheet.data = Buffer.alloc(sheet.width * sheet.height * 4);
sheet.data.fill(30);
for (let i = 0; i < sheet.data.length; i += 4) sheet.data[i + 3] = 255;

groups.forEach((g, idx) => {
  const dir = path.join(SRC, g);
  const f = fs.readdirSync(dir).filter(x => /\.png$/i.test(x)).sort()[0];
  const img = png.read(path.join(dir, f));
  const cropH = Math.round(CH * img.width / CW);
  const top = png.crop(img, 0, 0, img.width, Math.min(img.height, cropH));
  const small = png.resize(top, CW, CH);
  const col = idx % cols, row = (idx / cols) | 0;
  const x0 = col * (CW + 10), y0 = row * (CH + LBL + 10) + LBL;
  for (let y = 0; y < CH; y++) small.data.copy(sheet.data, ((y0 + y) * sheet.width + x0) * 4, y * CW * 4, (y + 1) * CW * 4);
  // 标签：用 5x7 点阵画组名会太复杂，这里用序号块区分（红块数量=序号）
  for (let b = 0; b <= idx; b++) {
    const bx = x0 + 6 + b * 14;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 10; x++) {
      const o = ((y0 - 16 + y) * sheet.width + bx + x) * 4;
      sheet.data[o] = 255; sheet.data[o + 1] = 60; sheet.data[o + 2] = 60;
    }
  }
});
png.write(path.join(__dirname, 'out', 'tops.png'), sheet);
console.log('tops.png', sheet.width + 'x' + sheet.height, groups.map((g, i) => (i + 1) + '=' + g).join(' '));
