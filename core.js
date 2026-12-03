/**
 * 长截图拼接核心算法（无 DOM 依赖，可在浏览器与 Node 中运行）
 *
 * 核心流程：
 *   1) toGray: RGBA -> 灰度
 *   2) scanOverlap: 全区间重叠扫描（A 底部 ov 行 vs B 顶部 ov 行），L1 灰度差
 *   3) scoreRegion: 分块灰度 + 梯度评分（21×9 网格），提供 consensus / median
 *   4) detectChrome: 逐行零位移比对，测出固定顶栏/底栏的边界
 *   5) detectOverlap: 三级级联（窄窗口 L1 → 宽窗口 L1 + ZNCC 复核 → 宽窗口 ZNCC）
 *      + 轨迹先验 + 联合门槛 -> overlap / lowConfidence
 *   6) layout: 上盖下 / 下盖上 两种方向的纯坐标计算
 */

(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Core = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULTS = {
    contentTopRatio: 0.15,   // 忽略顶部 15%（状态栏），long-shot-rs 经验
    contentBottomRatio: 0.85,// 忽略底部 15%（底栏区）
    coarseStep: 4,           // 纵向粗搜步长
    sampleRow: 4,            // 块内采样：每 4 行
    sampleCol: 8,            // 每 8 列
    goodDiff: 12,            // 平均灰度差阈值（越小越好）
    acceptDiff: 20,          // 放弃阈值
    trendRise: 3,            // 连续 2 次上升超过此值则停
    blockDiff: 14,
    minConsensus: 85,
    leadMin: 2.0,
    gridCols: 21,
    gridRows: 9,
    maxOverlapRatio: 0.80,
    trajWindow: 5,
    trajStable: 8,
    trajRadius: 48,
    maxCandidates: 8,
    candidateGapRatio: 0.02, // 候选去重：重叠量相差 < 2% 图高视为同一候选
    scanMinOverlapRatio: 0.03,// 全区间扫描：最小重叠占图高比例
    scanMaxOverlapRatio: 0.90,// 最大重叠占图高比例
    scanStep: 4,              // 粗搜步长
    scanRefineRadius: 6,      // 精搜半径
    scanMinRowsRatio: 0.06,   // 比较窗口最少占内容区高度的比例（窗口太短会被白区骗）

    // 两级扫描：窄窗口（安全）失败后，用宽窗口重试。
    // 宽窗口能把可检测的最小重叠从 ~35% 图高降到 ~13%，但单独使用会引入
    // 静默假阳性（低纹理/重复内容），所以必须「先窄后宽」且宽窗口用 median 兜底。
    retryWide: true,
    retryTopRatio: 0.06,      // 宽窗口上边界（页头一般只占 10~13%）
    retryBottomRatio: 1.0,    // 宽窗口下边界（不假设存在固定底栏）
    retryMedianGate: 6,       // 宽窗口结果的中位数门槛（实测真匹配 1.2~7.4，错误匹配 >24）

    // 候选排序：把截尾均值 score 和中位数 median 混起来排。
    // score 会被重叠区里的视频帧/轮播/广告变化拉高（30% 块变了，裁 10% 极值根本挡不住），
    // median 由稳定的多数块决定，才是「这块到底对不对得上」的稳健信号。
    // 权重 0.6/0.4：score 仍是主判据，median 只用来把「大部分对得上但被少数块拉高」的
    // 候选往前挪，不会把分数明显更差但 median 略低的候选抬上来。
    rankMedianWeight: 0.4,

    // 第三级：块级 ZNCC（零均值归一化互相关）。
    // 前两级用的是灰度 L1 差，对亮度/对比度整体漂移敏感 —— 两张图如果来自
    // 不同亮度（深色模式 vs 浅色、HDR 截图、不同机型），同一处内容的灰度值
    // 整体不同，L1 会给出很大的差，而它们的「形状」完全一致。
    // ZNCC 对每块先减均值再除以标准差，天然免疫线性亮度变换（实测 ±35% 漂移下 4/4，
    // 而 L1 在相邻图不同倍率时掉到 3/4）。
    // 只有前两级都没把握时才走这里，所以正常路径零开销。
    retryZncc: true,
    znccAccept: 55,           // 块成本上限（(1-z)*85，0=完全一致）
    znccMedianGate: 40,       // 中位数门槛
    znccMinVar: 4,            // 块方差低于此值视为平坦块，不参与 ZNCC

    // 自动 chrome 探测：固定顶栏/底栏在滚动时不动，相邻两帧在那一带零位移重合。
    // 把它测出来，检测窗口就能贴着真实内容区走，而不是用 0.15/0.85 这种
    // 「按机型猜」的固定比例。实测 8 张文章页截图：固定用 0.15/0.85 只对 3/7，
    // 用实测 chrome 驱动窗口 7/7 一次命中（全部 stage1）。
    // 测不到（两侧都是 0）时退回原来的固定比例，不影响纯信息流截图。
    autoChrome: true,
    chromeRowDiff: 6,         // 零位移比对的逐行平均灰度差阈值
    chromeMaxRatio: 0.30,     // 单侧 chrome 最多占图高比例
    chromeMinContentRatio: 0.45, // 探测出的内容区至少要有这么高，否则不可信

    // 平坦块不算证据：深色主题/纯色背景里大片像素完全相同，
    // 任意两个重叠量在那一片上灰度差都是 0，会造出 median=0、score≈3 的
    // 「完美匹配」假峰。实测 8 张深色文章页截图，非相邻对里有 38 个这样的
    // 静默假阳性（全部是 ov=122 这类整块纯黑区的错位）。
    // 块方差低于此值的块不参与打分与 consensus —— 它既不能证明对得上，
    // 也不能证明对不上，只能弃权。
    flatMinVar: 6,
    minScoredBlocks: 6         // 有效块少于这个数就无法判断，直接判不匹配
  };

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  /** RGBA -> 灰度（Uint8Array，长度 = width*height） */
  function toGray(rgba, width, height) {
    var out = new Uint8Array(width * height);
    for (var i = 0, p = 0; i < out.length; i++, p += 4) {
      out[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
    }
    return out;
  }

  /** 两块对齐区域的平均灰度差（采样），越小越好 */
  function regionDiff(a, b, W, ax, ay, bx, by, w, h, o) {
    if (w <= 0 || h <= 0) return Infinity;
    var sum = 0, n = 0;
    var rs = o.sampleRow, cs = o.sampleCol;
    for (var y = 0; y < h; y += rs) {
      var ai = (ay + y) * W + ax;
      var bi = (by + y) * W + bx;
      for (var x = 0; x < w; x += cs) {
        sum += Math.abs(a[ai + x] - b[bi + x]);
        n++;
      }
    }
    return n ? sum / n : Infinity;
  }

  /** 分块灰度 + 梯度评分；score 为截尾均值，consensus 为匹配块百分比 */
  function scoreRegion(a, b, W, aTop, bTop, h, o) {
    if (h < 2) return { score: Infinity, consensus: 0, blocks: 0 };
    var cols = o.gridCols, rows = o.gridRows;
    var bw = Math.max(1, Math.floor(W / cols));
    var bh = Math.max(1, Math.floor(h / rows));
    var scores = [], matching = 0, comparable = 0, flat = 0;
    var minVar = o.flatMinVar;

    for (var r = 0; r < rows; r++) {
      var y = r * bh;
      if (y + bh > h) break;
      for (var c = 0; c < cols; c++) {
        var x = c * bw;
        if (x + bw > W) break;
        var gd = 0, ed = 0, n = 0;
        var sa = 0, sa2 = 0;
        for (var yy = y; yy < y + bh; yy += 2) {
          var ai = (aTop + yy) * W, bi = (bTop + yy) * W;
          for (var xx = x; xx < x + bw; xx += 2) {
            var av = a[ai + xx], bv = b[bi + xx];
            gd += Math.abs(av - bv);
            var xn = Math.min(xx + 1, W - 1);
            ed += Math.abs((av - a[ai + xn]) - (bv - b[bi + xn]));
            sa += av; sa2 += av * av;
            n++;
          }
        }
        if (!n) continue;
        // 平坦块（纯色背景、大片留白）弃权：它对不上也不说明问题，
        // 对得上更是必然（两边都是同一个常数），不能当作匹配证据。
        var meanA = sa / n;
        if (sa2 / n - meanA * meanA < minVar) { flat++; continue; }
        var bs = 0.7 * (gd / n) + 0.3 * (ed / n);
        scores.push(bs);
        comparable++;
        if (bs < o.blockDiff) matching++;
      }
    }
    if (!scores.length || comparable < o.minScoredBlocks) {
      return { score: Infinity, consensus: 0, blocks: comparable, median: Infinity, flat: flat };
    }
    scores.sort(function (x, y) { return x - y; });
    var cut = Math.max(1, Math.floor(scores.length * 0.1));
    var trimmed = scores.slice(cut, scores.length - cut);
    var sum = 0;
    for (var i = 0; i < trimmed.length; i++) sum += trimmed[i];
    // 中位数与截尾均值并列返回：截尾均值只丢掉 10% 的极端块，
    // 挡不住「重叠区里有 30% 的画面在两帧之间变了」（视频、动图、轮播广告）。
    // 中位数由多数稳定块决定，是内容局部变化时唯一可靠的信号。
    return {
      score: sum / Math.max(1, trimmed.length),
      median: scores[Math.floor(scores.length / 2)],
      consensus: 100 * matching / comparable,
      blocks: comparable,
      flat: flat
    };
  }

  function median(values) {
    var v = values.slice().sort(function (x, y) { return x - y; });
    return v[(v.length / 2) | 0];
  }
  function stddev(values, mean) {
    if (values.length < 2) return 0;
    var s = 0;
    for (var i = 0; i < values.length; i++) s += (values[i] - mean) * (values[i] - mean);
    return Math.sqrt(s / values.length);
  }

  /**
   * 探测固定 chrome（顶栏/底栏）在 A 坐标系里的边界。
   *
   * 判据：滚动截图里顶栏/底栏是固定的，同一行 y 在 A、B 两帧上**零位移**重合，
   * 灰度差接近 0；而内容区同一行在下一帧已经滚走了，差得很多。
   * 从图的最上/最下逐行往里走，遇到第一行不匹配就停。
   *
   * 返回 { top, bottom, bottomRows }：top = 顶部固定行数，
   * bottom = H - 底部固定行数（绝对行号）。
   * 两侧都没测到（top=0 且 bottom=H）说明这张图没有固定 chrome
   * （例如 QQ 空间信息流：底部的广告条和「说点什么吧」输入框都随内容滚动）。
   */
  function detectChrome(a, b, opts) {
    var o = {};
    for (var k in DEFAULTS) o[k] = DEFAULTS[k];
    if (opts) for (var k2 in opts) o[k2] = opts[k2];

    var W = a.width, H = a.height;
    if (W !== b.width || H !== b.height || !a.data || !b.data) {
      return { top: 0, bottom: H, bottomRows: 0 };
    }

    var A = a.data, B = b.data;
    var thr = o.chromeRowDiff;
    var maxBand = Math.max(1, Math.round(H * o.chromeMaxRatio));
    var colStep = 4;

    function rowDiff(y) {
      var d = 0, n = 0;
      for (var x = 0; x < W; x += colStep) { d += Math.abs(A[y * W + x] - B[y * W + x]); n++; }
      return n ? d / n : Infinity;
    }

    var top = 0;
    for (var i = 0; i < maxBand; i++) {
      if (rowDiff(i) < thr) top = i + 1; else break;
    }
    var bot = 0;
    for (var j = 0; j < maxBand; j++) {
      if (rowDiff(H - 1 - j) < thr) bot = j + 1; else break;
    }
    return { top: top, bottom: H - bot, bottomRows: bot };
  }

  function failure(reason, extra) {
    var r = { ok: false, overlap: 0, reason: reason, lowConfidence: true };
    if (extra) for (var k in extra) r[k] = extra[k];
    return r;
  }

  /**
   * 全区间重叠扫描：遍历 ov，直接比较「A 底部 ov 行」与「B 顶部 ov 行」。
   * 这是重叠的定义式判据，比锚点小块更可靠（锚点容易落在重复/低纹理区产生假阳性）。
   * 返回按分数升序的若干候选 { overlap, score }。
   */
  function scanOverlap(a, b, W, H, o, top, bottom) {
    var minOv = Math.max(8, Math.round(H * o.scanMinOverlapRatio));
    var maxOv = Math.min(H - 8, Math.round(H * o.scanMaxOverlapRatio));
    var coarse = [];
    var step = o.scanStep;
    // 比较「A 底部 ov 行」与「B 顶部 ov 行」，只取内容区 [top, bottom)。
    //
    // 窗口必须同时落在 A、B 两边的内容区内：B 行 y ∈ [top, bottom)，
    // 且 A 行 (H-ov+y) 也必须 ∈ [top, bottom)，于是
    //   y ∈ [top, min(ov, bottom, bottom-(H-ov)))
    // 旧实现漏掉了 `bottom-(H-ov)` 这一项：ov 小时 A 端窗口会整体滑进底栏
    // （输入框/快捷表情栏），那里是均匀白区，平均灰度差≈0，于是小 ov 成为假峰。
    // 真机 5 张淘宝聊天截图实测：真值 ov≈775 被误判成 247，选中的窗口只有 12 行
    // 且全部落在白色输入框里。加上该项后 4 条接缝全部命中真值（775/749/879/639）。
    var minRows = Math.max(16, Math.round((bottom - top) * o.scanMinRowsRatio));
    for (var ov = minOv; ov <= maxOv; ov += step) {
      var aTop = H - ov;
      var lo = top, hi = Math.min(ov, bottom, bottom - aTop);
      if (hi - lo < minRows) continue;
      var d = regionDiff(a, b, W, 0, aTop + lo, 0, lo, W, hi - lo, o);
      coarse.push({ ov: ov, score: d });
    }
    coarse.sort(function (x, y) { return x.score - y.score; });

    var basins = [];
    for (var i = 0; i < coarse.length && basins.length < o.maxCandidates; i++) {
      var c = coarse[i];
      var dup = false;
      for (var j = 0; j < basins.length; j++) {
        if (Math.abs(basins[j].ov - c.ov) <= step * 2) { dup = true; break; }
      }
      if (!dup) basins.push(c);
    }
    var refined = [];
    for (var k = 0; k < basins.length; k++) {
      var center = basins[k].ov;
      var best = { ov: center, score: basins[k].score };
      for (var dd = -o.scanRefineRadius; dd <= o.scanRefineRadius; dd++) {
        var ov2 = center + dd;
        if (ov2 < minOv || ov2 > maxOv) continue;
        var aTop2 = H - ov2;
        var lo2 = top, hi2 = Math.min(ov2, bottom, bottom - aTop2);
        if (hi2 - lo2 < minRows) continue;
        var d2 = regionDiff(a, b, W, 0, aTop2 + lo2, 0, lo2, W, hi2 - lo2, o);
        if (d2 < best.score) best = { ov: ov2, score: d2 };
      }
      refined.push(best);
    }
    refined.sort(function (x, y) { return x.score - y.score; });
    return refined;
  }

  /**
   * 块级 ZNCC 扫描：对每个候选重叠量，按 21×9 网格逐块算零均值归一化互相关，
   * 用块成本的中位数作为该候选的分数。
   *
   * 为什么用中位数：视频/轮播/广告在两次截图之间会变，这些块的相关性会崩掉，
   * 但它们只占少数；中位数由稳定的多数块决定，不会被少数块带偏。
   *
   * 成本定义 cost = (1 - z) * 85：z=1（完全一致）→ 0，z=0（不相关）→ 85，
   * 与 L1 灰度差的量纲大致对齐，便于复用同一套阈值直觉。
   */
  function znccRegion(a, b, W, aTop, bTop, h, o) {
    if (h < 2) return { cost: Infinity, median: Infinity, consensus: 0, blocks: 0 };
    var cols = o.gridCols, rows = o.gridRows;
    var bw = Math.max(1, Math.floor(W / cols));
    var bh = Math.max(1, Math.floor(h / rows));
    // 块太小的时候，块内采样点可能全落在同一个纹理单元里，方差为 0，
    // ZNCC 会退化成「两个常数相等 → cost 0」的假完美匹配。
    // 实测：300 行高的图、重叠 37 行时窗口只有 19 行，bh=2，能骗出 cost=0。
    // 低于 4×4 的块没有统计意义，直接判定该重叠量不可评。
    if (bw < 4 || bh < 4) return { cost: Infinity, median: Infinity, consensus: 0, blocks: 0 };
    var costs = [], matching = 0, comparable = 0;
    var minVar = o.znccMinVar;

    for (var r = 0; r < rows; r++) {
      var y = r * bh;
      if (y + bh > h) break;
      for (var c = 0; c < cols; c++) {
        var x = c * bw;
        if (x + bw > W) break;
        var sa = 0, sb = 0, n = 0;
        for (var yy = y; yy < y + bh; yy += 2) {
          var ai = (aTop + yy) * W, bi = (bTop + yy) * W;
          for (var xx = x; xx < x + bw; xx += 2) {
            sa += a[ai + xx]; sb += b[bi + xx]; n++;
          }
        }
        if (n < 8) continue;
        var ma = sa / n, mb = sb / n;
        var va = 0, vb = 0, cov = 0;
        for (var y2 = y; y2 < y + bh; y2 += 2) {
          var ai2 = (aTop + y2) * W, bi2 = (bTop + y2) * W;
          for (var x2 = x; x2 < x + bw; x2 += 2) {
            var da = a[ai2 + x2] - ma, db = b[bi2 + x2] - mb;
            va += da * da; vb += db * db; cov += da * db;
          }
        }
        va /= n; vb /= n; cov /= n;
        comparable++;
        var cost;
        if (va < minVar && vb < minVar) {
          // 两边都是平坦块：内容一致就算命中，否则算不匹配
          cost = Math.abs(ma - mb) < 8 ? 0 : 85;
        } else if (va < minVar || vb < minVar) {
          cost = 85; // 一边有纹理一边没有，必然不是同一处
        } else {
          var z = cov / Math.sqrt(va * vb);
          if (z > 1) z = 1; else if (z < -1) z = -1;
          cost = (1 - z) * 85;
        }
        costs.push(cost);
        if (cost < o.znccAccept) matching++;
      }
    }
    if (!costs.length) return { cost: Infinity, median: Infinity, consensus: 0, blocks: 0 };
    costs.sort(function (x, y) { return x - y; });
    return {
      cost: costs[Math.floor(costs.length / 2)],
      median: costs[Math.floor(costs.length / 2)],
      consensus: comparable ? (matching / comparable) * 100 : 0,
      blocks: comparable
    };
  }

  /**
   * ZNCC 版全区间扫描：与 scanOverlap 同样的窗口约束与粗搜/精搜流程，
   * 只是度量换成块级 ZNCC 中位数。
   */
  function scanOverlapZncc(a, b, W, H, o, top, bottom) {
    var minOv = Math.max(8, Math.round(H * o.scanMinOverlapRatio));
    var maxOv = Math.min(H - 8, Math.round(H * o.scanMaxOverlapRatio));
    var step = o.scanStep;
    var minRows = Math.max(16, Math.round((bottom - top) * o.scanMinRowsRatio));
    var coarse = [];
    function scoreAt(ov) {
      var aTop = H - ov;
      var lo = top, hi = Math.min(ov, bottom, bottom - aTop);
      if (hi - lo < minRows) return Infinity;
      return znccRegion(a, b, W, aTop + lo, lo, hi - lo, o).cost;
    }
    for (var ov = minOv; ov <= maxOv; ov += step) {
      var d = scoreAt(ov);
      if (d < Infinity) coarse.push({ ov: ov, score: d });
    }
    coarse.sort(function (x, y) { return x.score - y.score; });
    var basins = [];
    for (var i = 0; i < coarse.length && basins.length < o.maxCandidates; i++) {
      var cc = coarse[i], dup = false;
      for (var j = 0; j < basins.length; j++) {
        if (Math.abs(basins[j].ov - cc.ov) <= step * 2) { dup = true; break; }
      }
      if (!dup) basins.push(cc);
    }
    var refined = [];
    for (var k = 0; k < basins.length; k++) {
      var center = basins[k].ov;
      var best = { ov: center, score: basins[k].score };
      for (var dd = -o.scanRefineRadius; dd <= o.scanRefineRadius; dd++) {
        var ov2 = center + dd;
        if (ov2 < minOv || ov2 > maxOv) continue;
        var d2 = scoreAt(ov2);
        if (d2 < best.score) best = { ov: ov2, score: d2 };
      }
      refined.push(best);
    }
    refined.sort(function (x, y) { return x.score - y.score; });
    return refined;
  }

  /**
   * 单次检测（窄/宽窗口都走这里）。
   * a/b: { width, height, data: Uint8Array(width*height) }
   * state: { recent: number[] }（可选，最近已确认的 overlap）
   */
  function detectOnce(a, b, o, state, metric) {
    var W = a.width, H = a.height;
    if (W !== b.width || H !== b.height || !a.data || !b.data || a.data.length !== W * H || b.data.length !== W * H) {
      return failure('size_mismatch');
    }
    var top = Math.round(o.contentTopRatio * H);
    var bottom = Math.round(o.contentBottomRatio * H);

    // 主判据：全区间重叠扫描（A 底部 ov 行 vs B 顶部 ov 行）
    var useZncc = metric === 'zncc';
    var scan = useZncc
      ? scanOverlapZncc(a.data, b.data, W, H, o, top, bottom)
      : scanOverlap(a.data, b.data, W, H, o, top, bottom);
    var scanReject = useZncc ? o.znccMedianGate : o.acceptDiff * 2;
    if (!scan.length || scan[0].score > scanReject) {
      return failure('no_match', { score: scan.length ? scan[0].score : Infinity });
    }

    // 用 scoreRegion 精算各候选（分块灰度+梯度，给出 consensus）
    var inset = Math.min(top, Math.max(2, Math.floor(H * 0.02)));
    var seen = [];
    var candidates = [];
    function addCandidate(ov, prior, coarseScore) {
      if (ov <= 0 || ov >= H) return;
      var gap = o.candidateGapRatio * H;
      for (var i = 0; i < seen.length; i++) if (Math.abs(seen[i] - ov) < gap) return;
      seen.push(ov);
      var aTop = Math.max(0, H - ov + inset);
      var bTop = inset;
      var hh = Math.max(2, Math.min(ov - 2 * inset, H - aTop));
      // 排序键统一由全区间扫描给出（扫描是重叠的定义式判据）；
      // scoreRegion 只在 L1 度量下提供 consensus 作为置信度参考。
      // ZNCC 度量下 consensus 也来自 ZNCC 块，语义一致。
      var s = useZncc
        ? znccRegion(a.data, b.data, W, aTop, bTop, hh, o)
        : scoreRegion(a.data, b.data, W, aTop, bTop, hh, o);
      s.score = coarseScore != null ? coarseScore : s.score;
      candidates.push({ overlap: ov, score: s.score, consensus: s.consensus, median: s.median, prior: !!prior });
    }
    for (var si = 0; si < scan.length && candidates.length < o.maxCandidates; si++) {
      addCandidate(scan[si].ov, false, scan[si].score);
    }
    // 轨迹先验：期望附近补充候选，但不覆盖视觉证据
    if (state && state.recent && state.recent.length >= 2) {
      var expected = median(state.recent);
      var sd = stddev(state.recent, expected);
      if (sd < o.trajStable) {
        for (var t = -o.trajRadius; t <= o.trajRadius; t += o.coarseStep) {
          var eov = Math.round(expected + t);
          var escore = Infinity;
          for (var q = 0; q < scan.length; q++) {
            if (Math.abs(scan[q].ov - eov) < o.coarseStep * 2) { escore = scan[q].score; break; }
          }
          if (escore < o.goodDiff * 2) addCandidate(eov, true, escore);
        }
      }
    }

    // 排序键：score 与 median 的加权。median 缺失（Infinity）时退化为纯 score。
    var mw = o.rankMedianWeight;
    function rankOf(c) {
      var m = (c.median != null && isFinite(c.median)) ? c.median : c.score;
      return c.score * (1 - mw) + m * mw;
    }
    candidates.sort(function (x, y) { return rankOf(x) - rankOf(y); });
    var best = candidates[0] || { overlap: scan[0].ov, score: scan[0].score, consensus: 0 };

    // 轨迹消歧：连续滚动步长相近时，若轨迹窗口内存在视觉分数接近最优的候选，
    // 优先选它（重复内容会产生多个并列视觉峰，轨迹是可靠的先验）。
    if (state && state.recent && state.recent.length >= 1) {
      var exp2 = median(state.recent);
      var sd2 = stddev(state.recent, exp2);
      if (sd2 <= o.trajStable) {
        for (var ti = 0; ti < candidates.length; ti++) {
          var c = candidates[ti];
          if (Math.abs(c.overlap - exp2) <= o.trajRadius &&
              c.score - best.score < Math.max(3, o.leadMin * 2)) {
            best = c;
            break;
          }
        }
      }
    }
    var second = candidates[1] || { score: Infinity };
    var lead = second.score - best.score;
    var effectiveLeadMin = best.score < o.goodDiff / 3 ? o.leadMin / 4 : o.leadMin;
    // 三个门槛任一「极强」即可放行：
    //  - consensus 高：绝大多数分块都对得上（理想情况）
    //  - 或者 score 极低且 lead 极大：真机截图经过 JPEG 有损压缩后，
    //    分块共识率会被压缩噪声压到 60~80，但分数和领先幅度依然毫无歧义，
    //    此时再要求 consensus>=85 会给出假警报，让「待确认」变成噪音。
    //  - 或者 median 低：重叠区里含视频/轮播等会变的画面时，截尾均值 score
    //    会被这些块拉高，而中位数仍由稳定的多数块决定（实测真匹配 median
    //    1.2~7.4，错误匹配 24.8~126.5，有 3 倍以上间隔）。
    // 阈值在 ZNCC 度量下要换算：cost 的量纲是 (1-z)*85，
    // 对应到「好/尚可」大约是 25 / 40（L1 的 goodDiff=12 大约等价于 z≈0.86）。
    var goodTh = useZncc ? 25 : o.goodDiff;
    var strongTh = useZncc ? 8 : o.goodDiff / 3;
    var strongScore = best.score < strongTh;
    var strongLead = lead >= (useZncc ? 6 : o.leadMin * 4);
    var cleanMedian = best.median != null && best.median < goodTh;
    var visualOk = (best.score < goodTh &&
      (best.consensus >= o.minConsensus || (strongScore && strongLead))) || cleanMedian;
    var lowConfidence = !(visualOk && lead >= effectiveLeadMin);

    return {
      ok: true,
      overlap: Math.round(best.overlap),
      rawOverlap: Math.round(best.overlap),
      score: best.score,
      median: best.median,
      consensus: best.consensus,
      lead: lead,
      lowConfidence: lowConfidence,
      scanTop: scan.slice(0, 3).map(function (x) {
        return { ov: x.ov, score: Math.round(x.score * 10) / 10 };
      }),
      candidates: candidates.length,
      stage: 1,
      message: lowConfidence ? '低置信度，建议手动核对重叠量' : ''
    };
  }

  /**
   * 单点 ZNCC 复核：给定重叠量，算这一处的块级 ZNCC 中位数是否够好。
   * 用于在采信一个「看起来分数不错」的候选之前做最后确认。
   */
  function verifyZncc(a, b, o, ov) {
    var W = a.width, H = a.height;
    if (W !== b.width || H !== b.height || !a.data || !b.data) return false;
    var top = Math.round(o.contentTopRatio * H);
    var bottom = Math.round(o.contentBottomRatio * H);
    var inset = Math.min(top, Math.max(2, Math.floor(H * 0.02)));
    var aTop = Math.max(0, H - ov + inset);
    var bTop = inset;
    var hh = Math.max(2, Math.min(ov - 2 * inset, H - aTop));
    if (hh < 8) return false;
    var r = znccRegion(a.data, b.data, W, aTop, bTop, hh, o);
    return isFinite(r.cost) && r.cost < o.znccAccept;
  }

  /**
   * 主检测函数：两级扫描。
   *
   * 为什么要两级：scanOverlap 的比较窗口是 [top, min(ov, bottom, bottom-(H-ov)))，
   * 非空要求 ov > top + (H - bottom)。默认 top=0.15H / bottom=0.85H 时，
   * 可检测的最小重叠是 0.30H，实测要 0.35H 才稳定 —— 也就是说
   * 「只滚了一点点」的两张截图根本测不出来，而且失败时会静默给出错误坐标
   * （layout 的 over 分支按固定 Btop 排布，错 ov 会直接吃掉一截内容）。
   *
   * 放宽到 top=0.06H / bottom=1.0H 可把下限降到 ~0.13H，但宽窗口单独使用
   * 会让低纹理/重复内容的图对产生 low=false 的静默假阳性。所以：
   *   stage 1：窄窗口，置信度足够就直接返回（绝大多数情况到这里就结束）
   *   stage 2：窄窗口低置信/失败时才用宽窗口，并要求 median < retryMedianGate
   * 都不满足则强制 lowConfidence，让 UI 提示用户手动核对，而不是静默出错。
   */
  function detectOverlap(a, b, opts, state) {
    var o = {};
    for (var k in DEFAULTS) o[k] = DEFAULTS[k];
    if (opts) for (var k2 in opts) o[k2] = opts[k2];

    // 先探固定 chrome，把 stage1 的窗口贴到真实内容区上。
    // 两侧各算各的：只测到顶栏就只收紧顶边，测到底栏才放开底边，
    // 免得「测到一点点边」就把窗口整个放开到图底（那正是假阳性的来源）。
    var chrome = null;
    var o1 = o;
    if (o.autoChrome) {
      var c = detectChrome(a, b, o);
      var H1 = a.height;
      if ((c.bottom - c.top) / H1 >= o.chromeMinContentRatio) {
        o1 = {};
        for (var kc in o) o1[kc] = o[kc];
        if (c.top > 0) o1.contentTopRatio = c.top / H1;
        if (c.bottom < H1) o1.contentBottomRatio = c.bottom / H1;
        chrome = c;
      }
    }

    // 重叠区必须真的落在内容区里。
    // 若算出的 ov 整段都在固定 chrome 带内，那「匹配」只是两条作者栏、
    // 两条标题栏互相看对眼，正文区毫无对应关系 —— 这是典型的静默假阳性。
    // 实测 8 张深色文章页截图：21 个静默假阳全部 contentRows < 0
    // （-14 ~ -142），而 7 条真实接缝最小 55 行，判别间隔 69 行，零误杀。
    var gate = function (r) {
      if (!chrome) return true;
      var rows = (chrome.bottom - a.height + r.overlap) - chrome.top;
      r.contentRows = rows;
      return rows > 0;
    };

    var r1 = detectOnce(a, b, o1, state);
    if (chrome) r1.chrome = chrome;
    if (r1.ok && !r1.lowConfidence && gate(r1)) return r1;
    if (!o.retryWide) return r1;

    var o2 = {};
    for (var k3 in o) o2[k3] = o[k3];
    o2.contentTopRatio = o.retryTopRatio;
    o2.contentBottomRatio = o.retryBottomRatio;

    var r2 = detectOnce(a, b, o2, state);
    // 宽窗口必须再过一道 ZNCC 复核才能采信。
    // 原因：宽窗口把下边界放到图底，平坦区（空白、纯色、广告白底）会形成
    // 「整段都一样」的伪峰，L1 分数和中位数都很低，看起来完全可信。
    // 实测两张图整体亮度不同时（A×0.75 / B×1.30），宽窗口会把真值 803
    // 报成 182 且 low=false —— 静默给错坐标是最坏的结果。
    // ZNCC 复核只要一次 region 计算，代价很小，但能把这类伪峰挡掉
    // （真值处 cost≈13，伪峰处 cost=85，判别力极强）。
    if (r2.ok && !r2.lowConfidence &&
        r2.median != null && r2.median < o.retryMedianGate &&
        (o.retryZncc ? verifyZncc(a, b, o2, r2.overlap) : true) && gate(r2)) {
      r2.stage = 2;
      r2.retried = true;
      return r2;
    }

    // 第三级：块级 ZNCC。前两级都是灰度 L1 差，遇到「两张图整体亮度/对比度不同」
    // 会同时失效（同一处内容，灰度值整体不同 → L1 差很大，但形状完全一致）。
    // ZNCC 先减均值再归一化，对线性亮度变换免疫。
    var r3 = null;
    if (o.retryZncc) {
      var o3 = {};
      for (var k4 in o2) o3[k4] = o2[k4];
      r3 = detectOnce(a, b, o3, state, 'zncc');
      if (r3.ok && !r3.lowConfidence &&
          r3.median != null && r3.median < o.znccMedianGate && gate(r3)) {
        r3.stage = 3;
        r3.retried = true;
        r3.metric = 'zncc';
        return r3;
      }
    }

    // 三级都没把握：返回「更可信」的那个，但强制标低置信。
    var cands = [r1, r2, r3].filter(function (x) { return x && x.ok && gate(x); });
    var pick = cands.length
      ? cands.reduce(function (m, x) { return x.score < m.score ? x : m; })
      : r1;
    if (!pick.ok || !gate(pick)) {
      // 全失败，保留窄窗口的失败原因（更保守，避免把「无重叠」误报成尺寸问题）
      var f = r1.ok ? failure('no_match') : r1;
      if (chrome) f.chrome = chrome;
      f.retried = true;
      return f;
    }
    pick.lowConfidence = true;
    pick.retried = true;
    pick.message = '多级扫描均未达到置信要求，建议手动核对重叠量';
    return pick;
  }

  /**
   * 布局：给定每张图的缩放高度与接缝参数，计算源区间与目标位置。
   * dims: [{ h: scaledHeight, th: thumbHeight }]
   * offsets: [{ overlap, cutBottom, cutTop, dir, seamShift }]（thumbnail 行单位）
   * dir: 'under' = 上盖下（重叠区用 A），'over' = 下盖上（重叠区用 B）
   */
  function layout(dims, offsets, gap, opts) {
    var o = {};
    for (var k in DEFAULTS) o[k] = DEFAULTS[k];
    if (opts) for (var k2 in opts) o[k2] = opts[k2];
    var n = dims.length;
    var H = [], scale = [], Bbot = [], Btop = [], start = [], end = [];

    for (var i = 0; i < n; i++) {
      H[i] = Math.max(2, dims[i].h);
      scale[i] = H[i] / (dims[i].th || H[i]);
      var off = offsets[i] || {};
      // 只有「后面还有图覆盖它」的底栏才裁。最后一张的底栏要保留：
      // 长图末尾挂着输入框/表情栏才像一张真实的截图，裁掉反而像被切过。
      Bbot[i] = (i === n - 1) ? 0 : Math.max(0, (off.cutBottom || 0) * scale[i]);
      Btop[i] = Math.max(0, (off.cutTop != null ? off.cutTop : o.contentTopRatio * (dims[i].th || 0)) * scale[i]);
      start[i] = 0;
      end[i] = H[i] - Bbot[i];
    }

    for (var j = 1; j < n; j++) {
      var off2 = offsets[j] || {};
      var ov = clamp((off2.overlap || 0) * scale[j], 0, H[j - 1] - 1);
      var d = H[j - 1] - ov;
      var seam = (off2.seamShift || 0) * scale[j];
      if (off2.dir === 'over') {
        // 下盖上：重叠区用 B。B 从 Btop 开始画，A 画到 d+Btop 为止。
        // Bbot[j-1] 是「上图自己的底栏」，它落在重叠区里，必须从 A 的绘制终点
        // 和 B 的绘制起点同时扣掉，否则调「上图底栏」这个参数在下盖上完全没效果
        // （早先 Bbot 只在 under 分支被用到，用户以为调了、其实没生效）。
        end[j - 1] = clamp(d + Btop[j] + seam - Bbot[j - 1], 1, H[j - 1]);
        start[j] = clamp(Btop[j] + seam - Bbot[j - 1], 0, H[j] - 1);
      } else {
        // 上盖下：A 画到自己的内容底（裁掉底栏），B 从「A 最后一行的下一行」接上。
        // A 最后一行是 H-Bbot[j-1]-1，对应 B 的第 ov-Bbot[j-1]-1 行，
        // 所以 B 必须从 ov-Bbot[j-1] 开始，而不是 ov（会重复）或 ov-Bbot[j]（B 底栏通常与 A 无关）。
        end[j - 1] = clamp(H[j - 1] - Bbot[j - 1] + seam, 1, H[j - 1]);
        start[j] = clamp(ov - Bbot[j - 1] + seam, 0, H[j] - 1);
      }
      end[j] = H[j] - Bbot[j];
    }

    var rows = [], y = 0;
    for (var m = 0; m < n; m++) {
      var s = clamp(start[m], 0, H[m] - 1);
      var e = clamp(Math.max(s + 1, end[m]), s + 1, H[m]);
      var drawH = e - s;
      rows.push({ y: y, srcY: s, srcH: drawH, drawH: drawH, scale: scale[m] });
      y += drawH;
      if (m < n - 1) y += gap || 0;
    }
    return { width: dims[0] ? dims[0].w || 0 : 0, height: Math.max(1, Math.round(y)), rows: rows };
  }

  return {
    DEFAULTS: DEFAULTS,
    toGray: toGray,
    regionDiff: regionDiff,
    scoreRegion: scoreRegion,
    znccRegion: znccRegion,
    detectChrome: detectChrome,
    detectOverlap: detectOverlap,
    layout: layout,
    median: median
  };
});
