/**
 * DOM 层回归测试：在 jsdom 里加载真实的 index.html + core.js + i18n.js + app.js，
 * 走一遍「选择文件 → 列表渲染 → 接缝渲染」的完整链路。
 *
 * 存在意义：app.js 是纯 DOM 脚本，没有模块导出，核心算法测试（core.test.js）
 * 完全覆盖不到它。2026-12 曾出过一次线上事故——renderList 里 `const t = ...`
 * 遮蔽了 i18n 的全局 window.t，初始化表达式调 t('locale') 抛 TDZ ReferenceError，
 * 整段渲染中断，用户看到的是「加完图列表是空的、也没法调拼接位置」，
 * 而当时 10 项 core 测试全绿。这个测试就是为了让那类 bug 无法再溜过去。
 *
 * 依赖 jsdom（devDependency）。没装时整组测试跳过，不影响纯 core 测试。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.join(__dirname, '..');

let JSDOM = null;
try {
  ({ JSDOM } = require('jsdom'));
} catch {
  JSDOM = null;
}

/**
 * 把 index.html 里的外链脚本内联进来。
 * 必须内联：app.js 顶层用 const 声明 els，window.eval 拿不到它的词法作用域。
 */
function buildPage() {
  const html = fs.readFileSync(path.join(REPO, 'index.html'), 'utf8');
  const inline = (src) =>
    `<script>${fs.readFileSync(path.join(REPO, src.replace(/^\//, '')), 'utf8')}</script>`;
  return html
    .replace('<script src="/core.js"></script>', inline('core.js'))
    .replace('<script src="/i18n.js"></script>', inline('i18n.js'))
    .replace('<script src="/app.js"></script>', inline('app.js'));
}

/**
 * 假的 canvas 后端：真实像素来自灰度 raw（如果提供），否则填中性灰。
 * 目的是让 toGray / 重叠检测拿到确定的输入，而不是被 jsdom 的空实现卡住。
 */
function canvasStub(raws) {
  return `<script>
    window.__errs = [];
    window.addEventListener('error', e => window.__errs.push(String(e.message)));
    // raws: [{ w, h, d: base64 }]，按最近邻采样到任意目标尺寸。
    // 应用把检测图缩到 DETECT_W(480)，和预览宽度 720 不同，
    // 所以这里不能写死尺寸，必须按比例采样。
    window.__raws = ${JSON.stringify(raws || [])}.map(r => ({
      w: r.w, h: r.h, d: Uint8Array.from(atob(r.d), c => c.charCodeAt(0)),
    }));
    window.__imgIdx = -1;
    HTMLCanvasElement.prototype.getContext = function (kind) {
      if (kind !== '2d') return null;
      const self = this;
      return {
        canvas: self,
        getImageData(x, y, w, h) {
          const d = new Uint8ClampedArray(w * h * 4);
          const src = window.__raws[window.__imgIdx];
          if (src && w > 0 && h > 0) {
            const sx = src.w / w, sy = src.h / h;
            for (let yy = 0; yy < h; yy++) {
              const syi = Math.min(src.h - 1, Math.round(yy * sy));
              for (let xx = 0; xx < w; xx++) {
                const sxi = Math.min(src.w - 1, Math.round(xx * sx));
                const v = src.d[syi * src.w + sxi] ?? 128;
                const p = (yy * w + xx) * 4;
                d[p] = v; d[p + 1] = v; d[p + 2] = v; d[p + 3] = 255;
              }
            }
          } else {
            d.fill(128);
          }
          return { data: d, width: w, height: h };
        },
        putImageData() {}, drawImage() {}, fillRect() {}, strokeRect() {},
        stroke() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
        save() {}, restore() {}, translate() {}, scale() {}, setTransform() {},
        clearRect() {}, createImageData: (w, h) => ({
          data: new Uint8ClampedArray(w * h * 4), width: w, height: h,
        }),
        fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1,
        imageSmoothingEnabled: true, imageSmoothingQuality: 'high',
      };
    };
    HTMLCanvasElement.prototype.toBlob = function (cb) {
      cb(new Blob([new Uint8Array(8)], { type: 'image/png' }));
    };
    Element.prototype.scrollIntoView = function () {};
    window.createImageBitmap = async function () {
      window.__imgIdx++;
      return { width: 1206, height: 2622, close() {} };
    };
    let __u = 0;
    window.URL.createObjectURL = function () { return 'blob:fake' + (++__u); };
    window.URL.revokeObjectURL = function () {};
  </script>`;
}

async function loadApp(raws) {
  const page = buildPage().replace('<head>', '<head>' + canvasStub(raws));
  const dom = new JSDOM(page, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    url: 'https://jietu.toputils.top/',
  });
  const { window } = dom;
  await new Promise((r) => window.addEventListener('load', r, { once: true }));
  await new Promise((r) => setTimeout(r, 200));
  return dom;
}

function pickFiles(window, names) {
  const doc = window.document;
  const input = doc.getElementById('fileInput');
  const files = names.map(
    (n, i) =>
      new window.File([new Uint8Array(16)], n + '.jpg', {
        type: 'image/jpeg',
        lastModified: 1700000000000 + i * 1000,
      })
  );
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.value = '';
  return input.onchange({ target: { files, input } });
}

const skip = JSDOM ? false : '未安装 jsdom，跳过 DOM 测试（npm i 后生效）';

test('页面脚本无运行时错误', { skip }, async () => {
  const dom = await loadApp();
  assert.deepEqual(dom.window.__errs, [], '页面加载期间不应有未捕获错误');
  dom.window.close();
});

test('添加图片后列表正常渲染（回归：renderList TDZ）', { skip }, async () => {
  const dom = await loadApp();
  const { window } = dom;
  await pickFiles(window, ['01', '02', '03']);
  await new Promise((r) => setTimeout(r, 500));

  assert.deepEqual(window.__errs, [], '不应有运行时错误');

  const items = window.document.querySelectorAll('#list .item');
  assert.equal(items.length, 3, '已添加的图必须出现在列表里');

  // 每条要显示序号与尺寸，缺了说明 info 那段没跑完
  const first = items[0].textContent;
  assert.match(first, /1\./, `列表项应有序号，实际: ${first}`);
  assert.match(first, /1206\s*×\s*2622/, `列表项应有尺寸，实际: ${first}`);

  dom.window.close();
});

test('列表出现后接缝区与编辑器才可用（回归：不能调拼接位置）', { skip }, async () => {
  const dom = await loadApp();
  const { window } = dom;
  const doc = window.document;
  await pickFiles(window, ['01', '02', '03']);
  await new Promise((r) => setTimeout(r, 500));

  assert.equal(doc.getElementById('orderCard').hidden, false, '顺序卡应可见');
  assert.equal(doc.getElementById('detectCard').hidden, false, '接缝卡应可见');

  // n 张图产生 n-1 条接缝
  const seams = doc.querySelectorAll('#pairList .seam');
  assert.equal(seams.length, 2, `3 张图应有 2 条接缝，实际 ${seams.length}`);

  dom.window.close();
});

test('删除全部图片后回到初始态', { skip }, async () => {
  const dom = await loadApp();
  const { window } = dom;
  const doc = window.document;
  await pickFiles(window, ['01', '02']);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(doc.querySelectorAll('#list .item').length, 2);

  // 每次删除都会重渲染列表，旧节点失效，必须重新查询
  for (let i = 0; i < 2; i++) {
    doc.querySelector('#list .item .del').click();
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 200));

  assert.equal(doc.querySelectorAll('#list .item').length, 0, '删完后列表应为空');
  assert.deepEqual(window.__errs, [], '删除过程不应报错');

  dom.window.close();
});

test('点击缩略图用预览组件打开单图，点完成或遮罩关闭', { skip }, async () => {
  const dom = await loadApp();
  const { window } = dom;
  const doc = window.document;
  await pickFiles(window, ['01', '02']);
  await new Promise((r) => setTimeout(r, 400));

  const viewer = doc.getElementById('viewer');
  assert.equal(viewer.hidden, true, '默认不显示预览');

  const thumbs = doc.querySelectorAll('#list .item .thumb');
  thumbs[1].click();
  assert.equal(viewer.hidden, false, '点缩略图应打开预览');
  assert.equal(doc.getElementById('viewerImg').getAttribute('src'), 'blob:fake2',
    '预览应显示对应截图');

  doc.getElementById('viewerClose').click();
  assert.equal(viewer.hidden, true, '点完成应关闭预览');

  thumbs[1].click();
  assert.equal(viewer.hidden, false, '再次打开预览');
  viewer.click();                       // 点遮罩空白处
  assert.equal(viewer.hidden, true, '点遮罩应关闭预览');

  dom.window.close();
});
