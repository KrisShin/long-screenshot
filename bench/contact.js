'use strict';
const fs = require('fs');
const path = require('path');
const png = require('./png');

const ROOT = process.env.LONGSHOT_TEST_DIR || 'D:/Downloads/test';
const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });

const W = 300, GAP = 8, BG = 40;
for (const g of fs.readdirSync(ROOT)) {
  const dir = path.join(ROOT, g);
  if (!fs.statSync(dir).isDirectory()) continue;
  const files = fs.readdirSync(dir).filter(f => /\.png$/i.test(f)).sort();
  const thumbs = files.map(f => {
    const img = png.read(path.join(dir, f));
    return png.resize(img, W, Math.round(img.height * W / img.width));
  });
  const H = Math.max(...thumbs.map(t => t.height));
  const totalW = thumbs.length * W + (thumbs.length - 1) * GAP;
  const sheet = { width: totalW, height: H, data: Buffer.alloc(totalW * H * 4) };
  sheet.data.fill(BG);
  for (let i = 0; i < sheet.data.length; i += 4) sheet.data[i + 3] = 255;
  thumbs.forEach((t, i) => {
    const x0 = i * (W + GAP);
    for (let y = 0; y < t.height; y++) {
      t.data.copy(sheet.data, ((y) * totalW + x0) * 4, y * W * 4, (y + 1) * W * 4);
    }
  });
  const out = path.join(OUT, `sheet-${g}.png`);
  png.write(out, sheet);
  console.log(out, sheet.width + 'x' + sheet.height, files.join(','));
}
