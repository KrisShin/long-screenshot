'use strict';
const fs = require('fs');
const path = require('path');
const png = require('./png');

const ROOT = process.env.LONGSHOT_TEST_DIR || 'D:/Downloads/test';
for (const g of fs.readdirSync(ROOT)) {
  const dir = path.join(ROOT, g);
  if (!fs.statSync(dir).isDirectory()) continue;
  const files = fs.readdirSync(dir).filter(f => /\.png$/i.test(f)).sort();
  const dims = files.map(f => {
    const img = png.read(path.join(dir, f));
    return `${f}:${img.width}x${img.height}`;
  });
  console.log(`[${g}] ${files.length} 张  ${dims.join('  ')}`);
}
