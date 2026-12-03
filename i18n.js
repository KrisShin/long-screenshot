/**
 * i18n.js — 接图 / Stitch 手写双语字典（方案 B，零构建、零依赖）。
 *
 * 语言检测：location.pathname 以 /en 前缀开头 → 英文，否则中文（默认）。
 * 渐进增强：HTML 里保留中文为默认内容，无 JS 时仍是可用中文界面；
 *          本脚本在 DOMContentLoaded 时把带 data-i18n 的节点替换为当前语言文案。
 *
 * 用法：
 *   t('key')                          → 取当前语言文案
 *   t('key', { n: 3 })                → 文案中的 {n} 占位符替换
 *   <el data-i18n="key">              → 替换 textContent
 *   <el data-i18n="key" data-i18n-attr="alt"> → 替换指定属性
 *   <el data-i18n="key" data-i18n-html>       → 替换 innerHTML（文案含 <b>/<br>）
 */
(function () {
  'use strict';

  var zh = {
    app_name: '接图',
    undo: '撤销',
    reset: '重置',
    add_screenshots: '＋ 添加截图',
    order: '顺序',
    drag_hint: '长按卡片可拖动排序',
    seams: '衔接',
    redetect: '重新检测',
    resort: '按时间重排',
    seam: '接缝',
    decrease_overlap: '减少重叠',
    increase_overlap: '增加重叠',
    dir_under: '上盖下',
    dir_over: '下盖上',
    restore_algo: '恢复算法值',
    upper_bottom_bar: '上图底栏（输入框/工具栏）',
    decrease_bottom_bar: '减少底栏',
    increase_bottom_bar: '增加底栏',
    output: '输出',
    width: '清晰度',
    width_hint: '按设备上限自动',
    res_1600: '超清 1600',
    res_1440: '高清 1440',
    res_1206: '原图 1206',
    res_720: '720（省流）',
    format: '格式',
    format_hint: 'PNG 无损但体积大',
    fmt_png: 'PNG（无损）',
    quality: 'JPEG 质量',
    quality_hint: 'PNG 时忽略',
    q_high: '极高 0.95',
    q_med: '高 0.92',
    q_low: '中 0.85',
    q_min: '低 0.75',
    size_limit: '大小上限',
    size_hint: '超出自动降质 / 缩宽',
    unlimited: '不限',
    gap: '间距',
    gap_hint: '两图之间的白边（px）',
    result: '结果',
    result_alt: '拼接结果',
    tap_to_zoom: '点击看大图',
    save_hint: '点「保存到相册」后选「存储图像」即可存进照片 App；也可以长按大图直接存。',
    processing_default: '处理中…',
    save_album: '保存到相册',
    generate: '生成长图',
    close_viewer: '完成',
    viewer_alt: '长图预览',
    usage_tip: '<b>用法：</b>添加截图 → 自动按时间排序 → 自动检测衔接 → 生成长图。<br>哪条接缝看着不对，点它单独调；调坏了点「恢复算法值」或上方「撤销」，想重来点「重置」。',
    lang_switch: 'English',
    manual_link: '使用说明',
    footer_nav_home: '首页',
    footer_nav_intro: '打开介绍页',
    footer_nav_github: 'GitHub 开源',
    footer_nav_lang: '英文',
    footer_col_current: '当前产品',
    footer_current_name: '接图 · TopUtils',
    footer_col_main: 'TopUtils 主站',
    footer_main_name: 'TopUtils（TOP工具）',
    footer_col_products: 'TopUtils 产品',
    footer_prod_pulse_name: '闪聚魔盒 · TopUtils',
    footer_col_channels: '官方渠道',
    footer_channel_authors: '作者主页',
    footer_channel_repos: '仓库主页',
    footer_channel_kris: 'Kris（作者）',
    footer_channel_stitch: '接图 GitHub',
    footer_channel_toputils: 'TopUtils 官网',
    footer_rights: '保留所有权利',
    footer_built: '静态站点 · 不接入第三方追踪',
    footer_more: '更多信息',
    undo_done: '已撤销',
    reading: '读取中… {n}/{total}',
    read_fail: '无法读取 {name}',
    added: '已添加 {n} 张',
    n_images: '{n} 张',
    file_n_images: '{n}图',
    locale: 'zh-CN',
    sorted: '✓ 已按截图时间排序',
    badge_pending: '待确认',
    badge_adjusted: '已调整',
    badge_detected: '已检测',
    badge_joined: '无重叠·直连',
    structure_info: '结构：顶带 {top}px（{topKind}）· 底带 {bottom}px（{bottomKind}）',
    structure_none: '结构：单张图，无需分类',
    kind_status: '仅状态栏',
    kind_header: '状态栏+标题栏',
    kind_dock: '固定底栏',
    kind_none: '无',
    seam_index: '第 {a} → {b} 张',
    seam_sub: '重叠 {px}px · {pct}% · {dir}',
    manual: '已手动调整',
    algo_value: '算法值',
    seam_count: '{n} 条接缝',
    seam_count_adjusted: '{n} 条接缝 · {m} 条已调整',
    restored: '已恢复算法值',
    bottom_bar: '底栏 {px}px',
    detecting: '检测中…',
    redetected: '已按算法重新检测',
    reset_done: '已重置',
    preparing: '准备…',
    canvas_size: '画布 {w} × {h}',
    processing: '处理第 {n}/{total} 张…',
    encoding: '编码…',
    encode_fail: '编码失败',
    shrinking_quality: '体积 {mb}MB 超限，降质至 {q}…',
    shrinking_width: '仍超限，缩宽至 {w}…',
    canvas_cap: '受本机画布上限限制，实际按 {w}px 宽输出（目标 {target}px）。',
    canvas_cap_tip: '想更清楚可以分两段拼。',
    done: '完成',
    failed: '失败：{msg}',
    gen_fail: '生成失败',
    saved: '已保存',
    downloaded: '已下载'
  };

  var en = {
    app_name: 'Stitch',
    undo: 'Undo',
    reset: 'Reset',
    add_screenshots: '＋ Add screenshots',
    order: 'Order',
    drag_hint: 'Press and hold a card to reorder',
    seams: 'Seams',
    redetect: 'Re-detect',
    resort: 'Sort by time',
    seam: 'Seam',
    decrease_overlap: 'Decrease overlap',
    increase_overlap: 'Increase overlap',
    dir_under: 'Upper covers lower',
    dir_over: 'Lower covers upper',
    restore_algo: 'Restore computed value',
    upper_bottom_bar: "Upper image's bottom bar (input/toolbar)",
    decrease_bottom_bar: 'Decrease bottom bar',
    increase_bottom_bar: 'Increase bottom bar',
    output: 'Output',
    width: 'Width',
    width_hint: 'Auto, up to device limit',
    res_1600: 'Ultra HD 1600',
    res_1440: 'High 1440',
    res_1206: 'Original 1206',
    res_720: '720 (data saver)',
    format: 'Format',
    format_hint: 'PNG is lossless but larger',
    fmt_png: 'PNG (lossless)',
    quality: 'JPEG quality',
    quality_hint: 'Ignored for PNG',
    q_high: 'Very high 0.95',
    q_med: 'High 0.92',
    q_low: 'Medium 0.85',
    q_min: 'Low 0.75',
    size_limit: 'Size limit',
    size_hint: 'Over limit: lower quality / shrink width',
    unlimited: 'No limit',
    gap: 'Gap',
    gap_hint: 'White space between images (px)',
    result: 'Result',
    result_alt: 'Stitched result',
    tap_to_zoom: 'Tap to enlarge',
    save_hint: 'Tap “Save to Photos”, then choose “Save Image” to store it in the Photos app — or long-press the result to save it directly.',
    processing_default: 'Processing…',
    save_album: 'Save to Photos',
    generate: 'Stitch long image',
    close_viewer: 'Done',
    viewer_alt: 'Long image preview',
    usage_tip: '<b>How to use:</b> Add screenshots → auto-sorted by time → seams detected → stitch.<br>If a seam looks wrong, tap it to adjust; tap “Restore computed value” or “Undo” above, or “Reset” to start over.',
    lang_switch: '中文',
    manual_link: 'User guide',
    footer_nav_home: 'Home',
    footer_nav_intro: 'About this tool',
    footer_nav_github: 'GitHub · open source',
    footer_nav_lang: '中文',
    footer_col_current: 'Current product',
    footer_current_name: 'Stitch · TopUtils',
    footer_col_main: 'TopUtils site',
    footer_main_name: 'TopUtils',
    footer_col_products: 'TopUtils products',
    footer_prod_pulse_name: 'PulseRoom · TopUtils',
    footer_col_channels: 'Official channels',
    footer_channel_authors: 'Author pages',
    footer_channel_repos: 'Repositories',
    footer_channel_kris: 'Kris (author)',
    footer_channel_stitch: 'Stitch GitHub',
    footer_channel_toputils: 'TopUtils site',
    footer_rights: 'All rights reserved',
    footer_built: 'Static site · no third-party tracking',
    footer_more: 'More info',
    undo_done: 'Undone',
    reading: 'Reading… {n}/{total}',
    read_fail: "Couldn't read {name}",
    added: 'Added {n} images',
    n_images: '{n} images',
    file_n_images: '{n}img',
    locale: 'en-US',
    sorted: '✓ Sorted by capture time',
    badge_pending: 'Review',
    badge_adjusted: 'Adjusted',
    badge_detected: 'Detected',
    badge_joined: 'No overlap',
    structure_info: 'Structure: top band {top}px ({topKind}) · bottom band {bottom}px ({bottomKind})',
    structure_none: 'Structure: single image',
    kind_status: 'status bar only',
    kind_header: 'status bar + header',
    kind_dock: 'fixed dock',
    kind_none: 'none',
    seam_index: 'Image {a} → {b}',
    seam_sub: 'Overlap {px}px · {pct}% · {dir}',
    manual: 'Manually adjusted',
    algo_value: 'Computed',
    seam_count: '{n} seams',
    seam_count_adjusted: '{n} seams · {m} adjusted',
    restored: 'Restored computed value',
    bottom_bar: 'Bottom bar {px}px',
    detecting: 'Detecting…',
    redetected: 'Re-detected',
    reset_done: 'Reset',
    preparing: 'Preparing…',
    canvas_size: 'Canvas {w} × {h}',
    processing: 'Processing image {n}/{total}…',
    encoding: 'Encoding…',
    encode_fail: 'Encoding failed',
    shrinking_quality: 'Size {mb}MB over limit, lowering quality to {q}…',
    shrinking_width: 'Still over limit, shrinking width to {w}…',
    canvas_cap: "Limited by this device's canvas — output at {w}px wide (target {target}px).",
    canvas_cap_tip: 'For sharper results, stitch in two batches.',
    done: 'Done',
    failed: 'Failed: {msg}',
    gen_fail: 'Generation failed',
    saved: 'Saved',
    downloaded: 'Downloaded'
  };

  var lang = 'zh';
  try {
    var seg = (location.pathname || '').replace(/\/+$/, '').split('/')[1];
    if (seg === 'en') lang = 'en';
  } catch (e) { lang = 'zh'; }

  function t(key, params) {
    var v = (lang === 'en' && en[key] != null) ? en[key] : (zh[key] != null ? zh[key] : key);
    if (params) {
      v = v.replace(/\{(\w+)\}/g, function (_, k) {
        return params[k] != null ? String(params[k]) : '';
      });
    }
    return v;
  }

  function apply() {
    document.documentElement.setAttribute('lang', lang === 'en' ? 'en' : 'zh-CN');
    var nodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var key = el.getAttribute('data-i18n');
      var val = t(key);
      if (val === key) continue;
      if (el.hasAttribute('data-i18n-attr')) {
        el.setAttribute(el.getAttribute('data-i18n-attr'), val);
      } else if (el.hasAttribute('data-i18n-html')) {
        el.innerHTML = val;
      } else {
        el.textContent = val;
      }
    }
  }

  window.t = t;
  window.__i18nLang = lang;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', apply);
  } else {
    apply();
  }
})();
