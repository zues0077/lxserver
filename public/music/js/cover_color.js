/**
 * 封面主色动态主题（原生 JS，无外部依赖）
 *
 * 流程：离屏 32x32 canvas 采样 -> 过滤黑边/高光/低饱和 -> 简单量化取主色
 *      -> HSL 锁定 S>=40%, L 45~60% -> 按固定明度梯度覆盖 --c-50..950
 *
 * 设计约定：
 *  - 只在成功取到主色时写入 inline style；失败（跨域/无 canvas/无有效像素）不报错、不改当前主题；
 *  - url -> 主色 HSL 缓存在模块内，同一张封面只算一次；
 *  - 手动切换主题时由 theme_manager.js 调用 resetCoverTheme() 清除覆盖。
 *
 * 本项目独立实现，不复制任何第三方项目源码。
 */
(function () {
  'use strict';

  var CACHE = Object.create(null);
  var LEVELS = [97, 93, 86, 76, 66, 52, 45, 38, 31, 24, 13]; // --c-50 .. --c-950
  var SUFFIXES = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950'];

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b);
    var d = max - min;
    var h = 0, s = 0, l = (max + min) / 2;
    if (d) {
      s = d / (1 - Math.abs(2 * l - 1));
      switch (max) {
        case r: h = ((g - b) / d) % 6; break;
        case g: h = (b - r) / d + 2; break;
        default: h = (r - g) / d + 4;
      }
      h *= 60;
      if (h < 0) h += 360;
    }
    return [h, s * 100, l * 100];
  }

  function hslToCss(h, s, l) {
    return 'hsl(' + Math.round(h) + ' ' + Math.round(clamp(s, 0, 100)) + '% ' + Math.round(clamp(l, 0, 100)) + '%)';
  }

  function loadImage(url, crossOrigin) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      if (crossOrigin) img.crossOrigin = 'anonymous';
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('cover image load failed')); };
      img.src = url;
      if (img.complete && img.naturalWidth) resolve(img);
    });
  }

  function extract(img) {
    var cv = document.createElement('canvas');
    cv.width = cv.height = 32;
    var ctx = cv.getContext && cv.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('canvas 2d unavailable');
    ctx.drawImage(img, 0, 0, 32, 32);
    var data = ctx.getImageData(0, 0, 32, 32).data; // 跨域图会抛 SecurityError
    var buckets = Object.create(null);
    var bestKey = null, bestCount = 0;
    for (var i = 0; i < data.length; i += 4) {
      var a = data[i + 3];
      if (a < 160) continue; // 跳过透明区域
      var r = data[i], g = data[i + 1], b = data[i + 2];
      var hsl = rgbToHsl(r, g, b);
      // 过滤黑边、白底、低饱和（人像/文字等噪声）
      if (hsl[2] < 18 || hsl[2] > 88 || hsl[1] < 22) continue;
      var key = (Math.floor(hsl[0] / 30) << 7) | (Math.floor(hsl[1] / 25) << 4) | Math.floor(hsl[2] / 16);
      var bucket = buckets[key];
      if (!bucket) {
        bucket = buckets[key] = { n: 0, h: 0, s: 0, l: 0 };
      }
      bucket.n++;
      bucket.h += hsl[0]; bucket.s += hsl[1]; bucket.l += hsl[2];
      if (bucket.n > bestCount) { bestCount = bucket.n; bestKey = key; }
    }
    if (bestKey === null || bestCount < 8) throw new Error('no usable cover pixels'); // 纯色/黑白封面直接回退
    var best = buckets[bestKey];
    return [
      best.h / best.n,
      clamp(best.s / best.n, 40, 100), // 锁饱和度下限
      clamp(best.l / best.n, 45, 60)   // 锁明度区间
    ];
  }

  function writeVars(hsl) {
    var root = document.documentElement;
    for (var i = 0; i < SUFFIXES.length; i++) {
      root.style.setProperty('--c-' + SUFFIXES[i], hslToCss(hsl[0], hsl[1], LEVELS[i]));
    }
  }

  function applyCoverTheme(imgOrUrl) {
    try {
      var url = typeof imgOrUrl === 'string' ? imgOrUrl :
        (imgOrUrl && (imgOrUrl.currentSrc || imgOrUrl.src));
      if (!url || url.indexOf('logo.svg') >= 0) return Promise.resolve(false);
      if (CACHE[url]) { writeVars(CACHE[url]); return Promise.resolve(true); }
      var load = typeof imgOrUrl === 'string' ? loadImage(url, true) : loadImage(url, false);
      return load.then(function (img) {
        var hsl = extract(img); // 跨域图在这里抛 SecurityError，走 catch 回退
        CACHE[url] = hsl;
        writeVars(hsl);
        return true;
      }).catch(function () { return false; }); // 跨域/加载失败静默回退，不改当前主题
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  window.applyCoverTheme = applyCoverTheme;

  window.resetCoverTheme = function () {
    var root = document.documentElement;
    SUFFIXES.forEach(function (s) { root.style.removeProperty('--c-' + s); });
  };
})();
