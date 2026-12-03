#!/usr/bin/env node
/**
 * 引用完整性检查：抓「本地引用了不存在的文件」这类在本地看不出、
 * 部署到 Cloudflare Pages 才 404 的问题。
 *
 * 起因：en/index.html 曾用相对路径 src="app.js"，在 /en/ 下解析成
 * /en/app.js，而仓库里只有根目录的 app.js——线上英文站三个脚本全 404，
 * 页面完全不可用，但本地打开根页面一切正常，谁也没发现。
 *
 * 检查项：
 *   1. HTML 里的 src/href 指向本地文件时，该文件必须存在
 *   2. HTML 里的脚本/样式引用必须能在「页面所在目录」正确解析（模拟浏览器）
 *   3. manifest.json / sw.js 里列出的资源必须存在
 */

const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const problems = [];
const checked = [];

/** 站点根 = 仓库根目录，绝对路径 /x 解析到 REPO/x */
function resolveLocal(ref, pageDir) {
  if (!ref || /^(https?:|mailto:|tel:|data:|#|javascript:)/.test(ref)) return null;
  const clean = ref.split('#')[0].split('?')[0];
  if (!clean) return null;
  if (clean.startsWith('/')) return path.join(REPO, clean.slice(1));
  return path.join(pageDir, clean);
}

function checkHtml(file) {
  const html = fs.readFileSync(file, 'utf8');
  const pageDir = path.dirname(file);
  const rel = path.relative(REPO, file);

  // 只检查 src= 和 stylesheet/icon 之类的 href，跳过普通 <a href>
  const re = /<(script|link|img)\b[^>]*\b(?:src|href)="([^"]+)"[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[1].toLowerCase();
    const ref = m[2];
    if (tag === 'link' && !/rel="(stylesheet|icon|apple-touch-icon|manifest)"/i.test(m[0])) {
      continue;
    }
    const target = resolveLocal(ref, pageDir);
    if (!target) continue;
    checked.push(`${rel} -> ${ref}`);
    if (!fs.existsSync(target)) {
      // 目录型引用（/ 或 /en/）指向 index.html
      const asIndex = path.join(target, 'index.html');
      if (!fs.existsSync(asIndex)) {
        problems.push(`${rel}: 引用了不存在的 ${ref}（解析为 ${path.relative(REPO, target)}）`);
      }
    }
  }
}

function checkManifest(file) {
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  const dir = path.dirname(file);
  const rel = path.relative(REPO, file);
  for (const icon of m.icons || []) {
    const target = resolveLocal(icon.src, dir);
    if (!target) continue;
    checked.push(`${rel} -> ${icon.src}`);
    if (!fs.existsSync(target)) {
      problems.push(`${rel}: icons 里的 ${icon.src} 不存在`);
    }
  }
}

function checkServiceWorker(file) {
  const src = fs.readFileSync(file, 'utf8');
  const block = src.match(/const ASSETS = \[([\s\S]*?)\]/);
  if (!block) return;
  const items = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const item of items) {
    const target = resolveLocal(item, REPO);
    if (!target) continue;
    checked.push(`sw.js -> ${item}`);
    const exists =
      fs.existsSync(target) || fs.existsSync(path.join(target, 'index.html'));
    if (!exists) problems.push(`sw.js: 预缓存列表里的 ${item} 不存在`);
  }
}

for (const f of ['index.html', 'en/index.html', '404.html']) {
  const p = path.join(REPO, f);
  if (fs.existsSync(p)) checkHtml(p);
}
for (const f of ['manifest.json', 'en/manifest.json']) {
  const p = path.join(REPO, f);
  if (fs.existsSync(p)) checkManifest(p);
}
checkServiceWorker(path.join(REPO, 'sw.js'));

console.log(`检查了 ${checked.length} 条本地引用`);
if (problems.length) {
  console.error('\n发现引用问题：');
  for (const p of problems) console.error('  ✖ ' + p);
  process.exit(1);
}
console.log('✓ 引用完整');
