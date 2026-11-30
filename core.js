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
    candidateGapRatio: 0.02  // 候选去重：重叠量相差 < 2% 图高视为同一候选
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
    if (!scores.length) return { score: Infinity, consensus: 0, blocks: 0 };
    scores.sort(function (x, y) { return x - y; });
    var cut = Math.max(1, Math.floor(scores.length * 0.1));
    var trimmed = scores.slice(cut, scores.length - cut);
    var sum = 0;
    for (var i = 0; i < trimmed.length; i++) sum += trimmed[i];
    return {
      score: sum / Math.max(1, trimmed.length),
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
    var anchor = findAnchor(a.data, b.data, W, H, o, top, bottom);
    if (!anchor.ok) return failure('no_match', { score: anchor.diff, rounds: anchor.round });

    // 向下滚动：A 行 a0 的内容在 B 中位于 a0 - d，故 d = a0 - by
    var d = anchor.a0 - anchor.by;
    var rawOverlap = H - d;
    if (d <= 0 || rawOverlap <= 0 || rawOverlap >= H) {
      return failure('bad_geometry', { d: d, rawOverlap: rawOverlap, a0: anchor.a0, by: anchor.by });
    }

    // 扩张求最大高相似区（只提高置信度，不改变 d）
    var maxUp = Math.max(0, anchor.a0 - top);
    var maxByH = Math.max(0, Math.round(o.maxOverlapRatio * H) - rawOverlap);
    var expand = expandRegion(a.data, b.data, W, anchor.a0, anchor.by, anchor.h,
      Math.min(maxUp, maxByH), o);

    // 候选：锚点搜索命中 + 轨迹先验
    var inset = Math.min(top, Math.floor(rawOverlap * 0.3));
    var seen = [];
    var candidates = [];
    function addCandidate(ov, prior) {
      if (ov <= 0 || ov >= H) return;
      var gap = o.candidateGapRatio * H;
      for (var i = 0; i < seen.length; i++) if (Math.abs(seen[i] - ov) < gap) return;
      seen.push(ov);
      // A 行 y 对应 B 行 y - d（向下滚动）。重叠区 A 顶部 = H - ov，B 顶部 = 0。
      // 上下各留 inset 行避开 chrome/边界，对齐采样。
      var aTop = Math.max(0, H - ov + inset);
      var bTop = inset;
      var hh = Math.max(2, Math.min(ov - 2 * inset, H - aTop));
      var s = scoreRegion(a.data, b.data, W, aTop, bTop, hh, o);
      candidates.push({ overlap: ov, score: s.score, consensus: s.consensus, prior: !!prior });
    }
    addCandidate(rawOverlap, false);
    var hits = anchor.hits || [];
    for (var i = 0; i < hits.length && candidates.length < o.maxCandidates; i++) {
      var hit = hits[i];
      addCandidate(H - (hit.a0 - hit.by), false);
    }
    if (state && state.recent && state.recent.length >= 3) {
      var expected = median(state.recent);
      var sd = stddev(state.recent, expected);
      if (sd < o.trajStable) {
        for (var t = -o.trajRadius; t <= o.trajRadius; t += o.coarseStep) {
          addCandidate(Math.round(expected + t), true);
        }
      }
    }

    candidates.sort(function (x, y) { return x.score - y.score; });
    var best = candidates[0];
    var second = candidates[1] || { score: Infinity };
    var lead = second.score - best.score;
    // 当最优分数已经极低（远优于阈值）时，次优同样接近是正常现象，
    // 此时放宽 lead 要求；分数接近阈值时才严格要求领先幅度。
    var effectiveLeadMin = best.score < o.goodDiff / 3 ? o.leadMin / 4 : o.leadMin;
    var lowConfidence = !(best.score < o.goodDiff &&
      best.consensus >= o.minConsensus && lead >= effectiveLeadMin);

    return {
      ok: true,
      overlap: Math.round(best.overlap),
      rawOverlap: Math.round(rawOverlap),
      score: best.score,
      consensus: best.consensus,
      lead: lead,
      lowConfidence: lowConfidence,
      expandE: expand.e,
      expandDiff: expand.diff,
      anchor: { a0: anchor.a0, by: anchor.by, bx: anchor.bx, diff: anchor.diff, round: anchor.round },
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
        end[j - 1] = clamp(H[j - 1] - Bbot[j - 1] + seam, 1, H[j - 1]);
        start[j] = clamp(ov - Bbot[j] + seam, 0, H[j] - 1);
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
