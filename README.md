<p align="center">
  <a href="https://toputils.top">
    <img src="docs/assets/toputils-mark.png" width="20" height="20" alt="TopUtils">
    <b>TopUtils · 顶尖工具</b>
  </a>
</p>

# 接图 · Stitch

把多张 iPhone 滚动截图自动拼接成一张完整长图：自动识别相邻两张的衔接、去掉重复内容和被遮挡的底栏，全程在浏览器本地完成，不上传任何图片。

**在线体验：<https://jietu.toputils.top>**

用 iPhone Safari 打开即可使用；「添加到主屏幕」可当 App 用。首次完整加载后，Service Worker 会把应用壳（页面、脚本、图标）缓存下来，之后断网也能打开——图片处理本来就在本地完成，本来就不需要网络。代码开源在 [KrisShin/long-screenshot](https://github.com/KrisShin/long-screenshot)，欢迎体验、提 Issue 或直接改。

## 特性

- **逐对检测衔接**：每对相邻截图独立计算重叠量，不依赖固定比例，滚动距离随意
- **默认下盖上**：重叠区使用下图内容，避开上图底部的浮动按钮；每条接缝可单独切换「上盖下」
- **自动裁掉固定底栏**：输入框、快捷表情栏、悬浮 dock、tab bar 等底部固定元素自动识别并裁掉，用下一张的完整内容接上
- **自动排序**：按截图时间戳 / 文件名排序；顺序错了会提示重排
- **输出可控**：宽度 720～1600、JPEG / PNG、JPEG 质量、文件大小上限（超限自动降质 / 缩宽）
- **调错可回退**：每条接缝记住算法原始值，一键「恢复算法值」；顶部还有全局撤销（最多 60 步）和重置
- **手机触屏友好**：可点元素 ≥ 44px，接缝一次只编辑一条，底部固定操作条
- **纯前端 + PWA**：无后端、无上传、无构建步骤；添加到主屏幕，首次加载完成后即可离线使用

## 使用

1. 点「添加截图」，选中多张滚动截图（会按时间自动排序）
2. 自动检测衔接；某条接缝不满意就点它，在下方预览框里看接缝上下各 200px 的合成效果，拖滑块调重叠比例、切换方向
3. 选清晰度（默认「原图 1206」，想更清楚选 1440 / 1600）、格式、大小上限
4. 点「生成长图」→ 点缩略图看大图 → 「保存到相册」（iPhone 上选「存储图像」即入照片）

调错了怎么回退：某条接缝调歪 → 点它右侧的 `↺` 或进编辑器点「恢复算法值」；整体后退 → 顶部「撤销」；全部重来 → 顶部「重置」。

## 实现方案

整个应用是**纯静态页面**：`index.html` + `assets/app.css` + `app.js` + `core.js`，没有后端、没有运行时依赖、没有构建步骤，托管在 Cloudflare Pages 上。算法核心 `core.js` 不依赖 DOM，可以直接用 Node 跑回归测试；`jsdom` 只是测试期依赖，不参与部署。

### 处理流水线

| 步骤 | 做什么 | 关键取舍 |
| --- | --- | --- |
| 读取 | `createImageBitmap` 解码，生成 720px 宽的缩略图与灰度数组 | 检测只在缩略图上做，原图只在最终渲染时解码，省内存 |
| 检测 | 逐对计算重叠量、底栏高度（见下节算法） | 全程 `setTimeout(0)` 分批让出主线程，避免卡住 UI |
| 编辑 | 重叠比例、方向、底栏高度可手动覆盖，实时局部预览 | 手动值标记 `authored`，重排/重测不会覆盖用户改动 |
| 渲染 | 按布局坐标逐张 `drawImage` 到一块画布 | 先探测设备画布上限，超限按比例整体缩小并如实提示 |
| 输出 | `toBlob` 编码 JPEG / PNG，超出大小上限自动降质 / 缩宽 | 降质与缩宽交替尝试，取能压进上限的最清晰组合 |
| 保存 | `navigator.share({files})` 走系统分享面板「存储图像」 | 分享不可用时回落下载；按钮文案如实反映结果 |

### 性能与内存

- 检测阶段用 720px 缩略图 + 稀疏采样（每 4 行 × 每 8 列），5 张图的全部接缝检测通常 < 1s
- 最终渲染时才按原图解码，逐张绘制后立刻 `bmp.close()`
- 画布上限不是硬编码：先 1:1 试画 + 读回像素校验，失败按 0.85 递减（最多 24 次），取设备真正能承受的最大分辨率

### PWA 与 iOS 适配

- `manifest.json` 声明 standalone + 图标（PNG 180/192/512）；`sw.js` 在首次加载完成后把应用壳写入 Cache Storage，离线时直接命中缓存。页面与脚本走 network-first（保证更新及时生效），其余资源 cache-first
- Service Worker 只在 HTTPS / localhost 下注册，HTTP 环境（如局域网调试）会静默跳过，此时不具备离线能力
- 顶部条用 `position:sticky` 占据文档流，内容永远不会被它盖住（早期用 fixed + JS 量高度，首帧会算错导致首屏按钮被压）
- **不使用 `viewport-fit=cover`**：iOS 26 会给开启 cover 的 Home Screen Web App 在状态栏下沿叠加一条约 32px 的 Liquid Glass 渐变模糊（scroll edge effect），网页侧无法关闭，标题正好会落在模糊带里
- 底部操作条贴屏幕底，安全距离由 `--pad-b` 控制（PWA 26px、浏览器 8px）：去掉 cover 后 `env(safe-area-inset-bottom)` 恒为 0，再全额叠加会双重留白

### 调试开关

页面自带布局诊断（各区块虚线边界 + 底部一条显示 MODE / 安全区 / 底栏高度的小字），默认关闭：

- 地址后加 `?debug=1` 临时开启（Safari 用）
- 或**连点页面标题 5 下**切换并记住（没有地址栏的 PWA 用）

## 算法

完整规格、调参与真机实测记录见 [ALGORITHM.md](ALGORITHM.md)，这里只列主干。

### 1. 衔接检测（全区间重叠扫描）

对每对相邻图 `A`（上）、`B`（下），设缩略图高 `H`、重叠量 `o`：

1. **扫描**：`o` 从 `3%·H` 到 `90%·H`、步长 4 行，直接比较「A 底部 `o` 行」与「B 顶部 `o` 行」的灰度差。比较窗口必须**同时**落在 A、B 两侧的内容区内（默认忽略上下各 15%），否则小 `o` 时窗口会滑进底部白色输入框，平均差≈0 形成假峰
2. **basin 精搜**：对分数最低的若干 `o` 在 ±6 行内细化
3. **分块评分**：把重叠区切成 21×9 网格，每块算灰度差 + 梯度差，得到 `visual_score` 与共识率 `consensus`；视觉分数只用于置信度，**排序完全由扫描分数决定**
4. **轨迹消歧**：最近 5 条接缝的重叠量通常稳定；当多个候选视觉分数并列（重复内容），优先选落在轨迹窗口（±48 行）内的
5. **失败语义**：分数不达标时保留最佳候选并标「待确认」，由用户手动决定，不静默给出可疑结果

真机实测（5 张 1206×2622 淘宝聊天截图）：4 条接缝真值 `775/749/879/639`，全部命中。

### 2. 固定底栏裁剪

底栏是固定 chrome，滚动时不动，所以相邻两帧在底栏区是**零位移重合**。判据：从图底往上逐行比较同一行 `y` 的灰度差，`< 6` 视为 chrome，遇到第一行不满足即停；再取 `13%·H` 作经验下限兜底。

- 只有**被后面内容覆盖**的底栏才裁——中间图不裁会把内容切断
- **最后一张保留自身底栏**：长图末尾挂着输入框才像一张真实截图；单张图同理不裁

### 3. 布局拼接

记图高 `S`、重叠 `O`、底栏高 `B`、B 顶栏下沿 `Btop = 15%·S`：

```
上盖下：A[0, S-B)          + B[O-B, S-B)    // 重叠区用 A 的像素
下盖上：A[0, S-O+Btop)     + B[Btop, S-B)   // 重叠区用 B 的像素（默认）
```

两条接缝的输出高度一致，均为 `2S - O - B`；`B` 段的起点要减去底栏高度，才能不重不漏地接上。

## 隐私

- 图片只在浏览器内存里处理，**没有任何上传**，也没有后端可上传到
- 没有统计、没有第三方脚本、没有 Cookie
- 部署在 Cloudflare Pages 的静态资源上，Cloudflare 的访问日志由其按自身政策处理

## 部署（Cloudflare Pages）

本项目目前部署在 Cloudflare Pages，地址 <https://jietu.toputils.top>（`*.pages.dev` 为默认域名，自定义域名在 Cloudflare 侧配置）。

自己部署一份：

1. Fork 或推送本仓库到 GitHub
2. Cloudflare Pages → 新建项目 → 连接仓库
3. 构建命令留空，输出目录填 `/`
4. 部署完成后即可访问 `<项目名>.pages.dev`

**关于免费额度**：本项目是纯静态站点，没有使用 Pages Functions / Workers。Cloudflare 免费计划对静态资源的请求数和带宽**不计量、不收费**，只限制构建次数（500 次/月）等管理维度，也就不会出现按量计费；只有当项目里加了 Functions（服务端接口）才会落进 Workers 的每天 10 万次请求额度。正常使用不会触发限制，极端流量仍受 Cloudflare 服务条款约束。

## 本地开发

没有任何依赖和构建步骤，起一个静态服务器即可（Service Worker 需要 http/https 环境才生效）：

```bash
python -m http.server 8080      # 或任意静态服务器
# 打开 http://localhost:8080
```

运行回归测试（Node 20+）：

```bash
npm install          # 只装测试用的 jsdom，页面本身零依赖
npm test             # 算法 10 项 + DOM 4 项
node --test tests/core.test.js   # 只跑算法
node --test tests/dom.test.js    # 只跑 DOM（未装 jsdom 时自动跳过）
```

`tests/dom.test.js` 用 jsdom 加载真实的 `index.html`，走一遍「选图 → 列表渲染 →
接缝渲染」的完整链路。加这一层是因为 `app.js` 是纯 DOM 脚本，算法测试完全覆盖
不到它——2026-12 就出过一次线上事故：`renderList` 里 `const t` 遮蔽了 i18n 的全局
`window.t`，抛 TDZ 错误导致列表整个不渲染，而当时 10 项算法测试全绿。

提交前建议再跑一次引用完整性检查，它会抓出「本地引用了不存在的文件」这类
只有部署到 Cloudflare Pages 才暴露的 404：

```bash
node scripts/check-refs.js
```

## 文件结构

```
index.html            中文页面结构与运行时适配（safe-area / 底栏尺寸 / 调试开关）
en/index.html         英文页面，结构与中文页一致，只有文案与 canonical 不同
assets/app.css        两页共用的全部样式（外置，避免中英双页各存一份）
assets/debug.css      调试参考线，受 ?debug=1 或连点标题控制
app.js                应用逻辑：排序、检测编排、接缝编辑、布局、渲染、保存
core.js               纯算法：全区间扫描、分块评分、候选决策、布局坐标（无 DOM 依赖）
i18n.js               中英文案表与 t() 实现（挂在 window.t 上）
ALGORITHM.md          算法规格、参数与真机实测记录
tests/core.test.js    核心算法 Node 回归测试（10 项）
tests/dom.test.js     DOM 层回归测试（jsdom，4 项）
scripts/check-refs.js 引用完整性检查，抓部署后才暴露的 404
sw.js                 Service Worker（离线缓存）
manifest.json         PWA 配置（en/manifest.json 为英文版）
_headers              Cloudflare Pages 响应头与缓存策略
_redirects            旧路径 301 到独立介绍站
functions/_middleware.js  拦截不该公开的仓库文件（测试、脚本、设计源文件）
llms.txt              站点说明（供大模型 / 生成式搜索读取的结构化摘要）
robots.txt            爬虫规则，指向 sitemap
sitemap.xml           站点地图
icon.svg              图标源文件
icon-180/192/512.png  PWA / 主屏图标（由 icon.svg 栅格化而来）
brand/                各产品线 Logo（页面实际引用的压缩版）
```

**样式为什么要外置**：`index.html` 和 `en/index.html` 曾经各内嵌一份完全相同的
313 行 `<style>`，改一处样式要同步改两个文件，漏改就会出现中英页面长得不一样。
现在统一走 `assets/app.css`，两页只保留 `<link>`。

**为什么脚本用绝对路径**：`en/index.html` 里曾写成 `src="app.js"`，在 `/en/` 下会
解析成 `/en/app.js`，而仓库里只有根目录的 `app.js`——线上英文站三个脚本全 404、
页面完全不可用，本地打开根页面却一切正常。`scripts/check-refs.js` 现在会拦住这类问题。

**为什么用 Functions 中间件而不是 `.assetsignore`**：Pages 项目默认把整个仓库当静态
目录发布，`package.json`、`README.md`、`tests/`、设计源文件都会被公开访问。
`.assetsignore` 只有 `wrangler pages deploy` 和 Workers 静态资源模式认，**Git 集成
构建完全不读它**——v0.2.1 上线后实测这些文件仍全部返回 200。所以改由
`functions/_middleware.js` 做精确路径拦截，这是 Git 集成部署下唯一能干预请求的入口。

## 版本号

页面底部显示 `v<YYMMDD>.<累计发布次数>`，例如 `v261203.5` 表示 2026-12-03 的第 5 次发布（含本次）。次数以 Git tag 为记账单位，发布前取「已有 tag 数 + 1」：

```bash
echo $(( $(git tag --list | wc -l) + 1 ))
```

发布后打对应 tag（如 `v0.2.3`），下一次发布在此基础上继续累加。

## 已知限制

- 底栏检测假设底栏在相邻帧完全不动（聊天 / 列表类 App 成立）；底栏自身有滚动或动画时会测偏，可用「底栏 ±」手动调
- 浮动遮挡元素（如页面中央的「回到顶部」按钮）目前仍可能残留在长图中
- 「保存到相册」依赖系统分享面板（iOS Safari 15+ / Android Chrome），桌面浏览器只能下载
- 画布上限因设备而异，超出会自动等比缩小并在结果区提示实际输出宽度

## License

[MIT](./LICENSE)
