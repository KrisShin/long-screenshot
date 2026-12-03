/**
 * 长截图拼接核心算法（无 DOM 依赖，可在浏览器与 Node 中运行）
 *
 * 规格见 ALGORITHM.md v11.1。核心流程：
 *   1) toGray: RGBA -> 灰度
 *   2) findAnchor: A 内容区底部取小块，在 B 内容区滑窗找最佳命中（含缩小重试）
 *   3) expandRegion: 以命中点为锚同步扩张，求最大高相似区（阈值 + 趋势）
 *   4) scoreRegion: 分块灰度 + 梯度评分（21×9 网格）
 *   5) detectOverlap: 候选 + 轨迹先验 + 联合门槛 -> overlap / lowConfidence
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
    anchorWidthRatio: 1 / 3,
    anchorHeightRatio: 0.20, // 模板取图高 20%，long-shot-rs 经验
    minAnchorW: 40,
    minAnchorH: 40,
    shrinkFactor: 0.7,
    maxRounds: 4,
    coarseStep: 4,           // 纵向粗搜步长
    fineRadius: 8,           // 精搜半径
    horizontalOffsets: [4, -4, 8, -8, 12, -12],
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
    scanMinRowsRatio: 0.06    // 比较窗口最少占内容区高度的比例（窗口太短会被白区骗）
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

  /** 在 B 内容区搜索 A 底部锚点小块；含 4 轮缩小重试与横向偏移搜索 */
  function findAnchor(a, b, W, H, o, contentTop, contentBottom) {
    var w = Math.max(o.minAnchorW, Math.round(W * o.anchorWidthRatio));
    var h = Math.max(o.minAnchorH, Math.round(H * o.anchorHeightRatio));
    var allHits = [];
    var best = null;

    for (var round = 0; round < o.maxRounds; round++) {
      var a0 = contentBottom - h;
      if (a0 < contentTop) break;
      var maxBy = contentBottom - h;
      var coarse = { diff: Infinity, by: -1 };

      for (var by = contentTop; by <= maxBy; by += o.coarseStep) {
        var d = regionDiff(a, b, W, 0, a0, 0, by, w, h, o);
        if (d < coarse.diff) coarse = { diff: d, by: by };
        if (d <= o.acceptDiff) allHits.push({ by: by, bx: 0, diff: d, a0: a0, w: w, h: h });
      }
      if (coarse.by < 0) break;

      var bestBy = coarse.by, bestDiff = coarse.diff, bestBx = 0;
      var lo = Math.max(contentTop, coarse.by - o.fineRadius);
      var hi = Math.min(maxBy, coarse.by + o.fineRadius);
      for (var by2 = lo; by2 <= hi; by2++) {
        var d2 = regionDiff(a, b, W, 0, a0, 0, by2, w, h, o);
        if (d2 < bestDiff) { bestDiff = d2; bestBy = by2; }
      }
      // 横向偏移：仅在差距明显时搜索，控制性能
      if (bestDiff > o.goodDiff * 1.5) {
        for (var k = 0; k < o.horizontalOffsets.length; k++) {
          var bx = o.horizontalOffsets[k];
          if (bx > W - w || bx < 0) continue;
          var d3 = regionDiff(a, b, W, 0, a0, bx, bestBy, w, h, o);
          if (d3 < bestDiff) { bestDiff = d3; bestBx = bx; }
        }
      }

      var cand = {
        ok: bestDiff <= o.acceptDiff, a0: a0, by: bestBy, bx: bestBx,
        w: w, h: h, diff: bestDiff, round: round
      };
      if (!best || cand.diff < best.diff) best = cand;
      if (cand.ok) break;

      w = Math.max(o.minAnchorW, Math.round(w * o.shrinkFactor));
      h = Math.max(o.minAnchorH, Math.round(h * o.shrinkFactor));
    }

    // 收集多个低差异命中作为候选（按 by 去重，取最优 8 个）
    var hits = [];
    allHits.sort(function (x, y) { return x.diff - y.diff; });
    for (var i = 0; i < allHits.length && hits.length < o.maxCandidates; i++) {
      var hit = allHits[i];
      var duplicate = false;
      for (var j = 0; j < hits.length; j++) {
        if (Math.abs(hits[j].by - hit.by) < o.coarseStep * 2) { duplicate = true; break; }
      }
      if (!duplicate) hits.push(hit);
    }
    if (best) best.hits = hits;
    return best || { ok: false, hits: hits };
  }

  /** 同步向上扩张，返回 diff 最小处的扩张量（阈值 + 趋势停止） */
  function expandRegion(a, b, W, aTop, bTop, h, maxUp, o) {
    var best = { e: 0, diff: regionDiff(a, b, W, 0, aTop, 0, bTop, W, h, o) };
    var prev = best.diff;
    var riseCount = 0;
    for (var e = o.coarseStep; e <= maxUp; e += o.coarseStep) {
      var diff = regionDiff(a, b, W, 0, aTop - e, 0, bTop - e, W, h + e, o);
      var rise = diff - prev;
      if (diff < best.diff) best = { e: e, diff: diff };
      if (diff > o.goodDiff) break;
      if (rise > o.trendRise) {
        if (++riseCount >= 2) break;
      } else {
        riseCount = 0;
      }
      prev = diff;
    }
    return best;
  }

  /** 分块灰度 + 梯度评分；score 为截尾均值，consensus 为匹配块百分比 */
  function scoreRegion(a, b, W, aTop, bTop, h, o) {
    if (h < 2) return { score: Infinity, consensus: 0, blocks: 0 };
    var cols = o.gridCols, rows = o.gridRows;
    var bw = Math.max(1, Math.floor(W / cols));
    var bh = Math.max(1, Math.floor(h / rows));
    var scores = [], matching = 0, comparable = 0;

    for (var r = 0; r < rows; r++) {
      var y = r * bh;
      if (y + bh > h) break;
      for (var c = 0; c < cols; c++) {
        var x = c * bw;
        if (x + bw > W) break;
        var gd = 0, ed = 0, n = 0;
        for (var yy = y; yy < y + bh; yy += 2) {
          var ai = (aTop + yy) * W, bi = (bTop + yy) * W;
          for (var xx = x; xx < x + bw; xx += 2) {
            var av = a[ai + xx], bv = b[bi + xx];
            gd += Math.abs(av - bv);
            var xn = Math.min(xx + 1, W - 1);
            ed += Math.abs((av - a[ai + xn]) - (bv - b[bi + xn]));
            n++;
          }
        }
        if (!n) continue;
        var bs = 0.7 * (gd / n) + 0.3 * (ed / n);
        scores.push(bs);
        comparable++;
        if (bs < o.blockDiff) matching++;
      }
    }
    if (!scores.length) return { score: Infinity, consensus: 0, blocks: 0, median: Infinity };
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
      blocks: comparable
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
   * 主检测函数。
   * a/b: { width, height, gray: Uint8Array(width*height) }
   * state: { recent: number[] }（可选，最近已确认的 overlap）
   */
  function detectOverlap(a, b, opts, state) {
    var o = {};
    for (var k in DEFAULTS) o[k] = DEFAULTS[k];
    if (opts) for (var k2 in opts) o[k2] = opts[k2];

    var W = a.width, H = a.height;
    if (W !== b.width || H !== b.height || !a.data || !b.data || a.data.length !== W * H || b.data.length !== W * H) {
      return failure('size_mismatch');
    }
    var top = Math.round(o.contentTopRatio * H);
    var bottom = Math.round(o.contentBottomRatio * H);

    // 主判据：全区间重叠扫描（A 底部 ov 行 vs B 顶部 ov 行）
    var scan = scanOverlap(a.data, b.data, W, H, o, top, bottom);
    if (!scan.length || scan[0].score > o.acceptDiff * 2) {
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
      var s = scoreRegion(a.data, b.data, W, aTop, bTop, hh, o);
      // 分数完全由全区间扫描决定（扫描是重叠的定义式判据）；
      // scoreRegion 只提供 consensus / median 作为置信度参考，不参与排序。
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

    candidates.sort(function (x, y) { return x.score - y.score; });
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
    var strongScore = best.score < o.goodDiff / 3;
    var strongLead = lead >= o.leadMin * 4;
    var cleanMedian = best.median != null && best.median < o.goodDiff;
    var visualOk = (best.score < o.goodDiff &&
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
      message: lowConfidence ? '低置信度，建议手动核对重叠量' : ''
    };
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
        end[j - 1] = clamp(d + Btop[j] + seam, 1, H[j - 1]);
        start[j] = clamp(Btop[j] + seam, 0, H[j] - 1);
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
    findAnchor: findAnchor,
    expandRegion: expandRegion,
    scoreRegion: scoreRegion,
    detectOverlap: detectOverlap,
    layout: layout,
    median: median
  };
});
