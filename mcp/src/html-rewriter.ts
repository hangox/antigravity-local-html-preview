/**
 * HTML 令牌注入与多文件相对资源桥接模块
 * - 严格保留外链、data/blob URI 与 # 锚点（含 SVG url(#...)），仅对相对路径资源追加 ?token=
 * - 完整跳过 <script> 代码体与 HTML 注释，避免误改模板字符串或脚本逻辑
 * - 注入运行时桥接脚本，使动态赋值的图片、脚本、样式与 fetch/XHR 同样携带鉴权凭据
 */

/** 不应追加 token 的 URI 协议或前缀模式 */
const SKIP_URL_PATTERN = /^(?:#|\/\/|[a-zA-Z][a-zA-Z0-9+.-]*:)/;

/**
 * 为相对或同源路径 URL 追加 token 查询参数；
 * 对空串、# 锚点（含 SVG url(#id)）、http(s)://、//、data:、blob:、mailto:、tel:、javascript:、about: 严格原样返回。
 */
export function appendTokenToRelativeUrl(rawUrl: string, token: string): string {
  if (!token || typeof rawUrl !== 'string') {
    return rawUrl;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || SKIP_URL_PATTERN.test(trimmed)) {
    return rawUrl;
  }

  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const hashPart = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';

  if (!beforeHash) {
    return rawUrl;
  }

  const queryIdx = beforeHash.indexOf('?');
  const queryPart = queryIdx >= 0 ? beforeHash.slice(queryIdx + 1) : '';
  if (/(?:^|&)token=/.test(queryPart)) {
    return rawUrl;
  }

  const separator = queryIdx >= 0 ? (queryPart.length > 0 && !beforeHash.endsWith('?') && !beforeHash.endsWith('&') ? '&' : '') : '?';
  const encodedToken = encodeURIComponent(token);
  return `${beforeHash}${separator}token=${encodedToken}${hashPart}`;
}

/** 重写 CSS 文本中的 url(...) 相对路径 */
function rewriteCssUrls(cssText: string, token: string): string {
  return cssText.replace(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi,
    (full, dbl: string | undefined, sgl: string | undefined, bare: string | undefined) => {
      const quote = dbl !== undefined ? '"' : sgl !== undefined ? "'" : '';
      const raw = dbl ?? sgl ?? bare ?? '';
      const rewritten = appendTokenToRelativeUrl(raw, token);
      if (rewritten === raw) {
        return full;
      }
      return `url(${quote}${rewritten}${quote})`;
    }
  );
}

/** 仅对 HTML 标签开始部分的 src / href / poster 属性重写相对 URL */
function rewriteHtmlTagAttributes(tagSource: string, token: string): string {
  return tagSource.replace(
    /(\s(?:src|href|poster)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi,
    (full, prefix: string, dbl: string | undefined, sgl: string | undefined) => {
      const quote = dbl !== undefined ? '"' : "'";
      const raw = dbl ?? sgl ?? '';
      const rewritten = appendTokenToRelativeUrl(raw, token);
      if (rewritten === raw) {
        return full;
      }
      return `${prefix}${quote}${rewritten}${quote}`;
    }
  );
}

/** 构造注入到预览页面 <head> 的轻量运行时鉴权桥接脚本 */
function buildBridgeScript(token: string): string {
  const safeTokenJson = JSON.stringify(token);
  return `<script data-lhp-bridge="1">
(function(){
  var T = ${safeTokenJson};
  if (!T) return;
  function shouldSign(raw) {
    if (typeof raw !== 'string') return false;
    var s = raw.trim();
    if (!s || s.charAt(0) === '#') return false;
    if (/^(?:data:|blob:|mailto:|tel:|javascript:|about:)/i.test(s)) return false;
    try {
      var u = new URL(s, window.location.href);
      return u.origin === window.location.origin;
    } catch (e) {
      return false;
    }
  }
  function signUrl(raw) {
    if (!shouldSign(raw)) return raw;
    try {
      var s = raw.trim();
      var u = new URL(s, window.location.href);
      if (!u.searchParams.has('token')) {
        u.searchParams.set('token', T);
      }
      return u.pathname + u.search + u.hash;
    } catch (e) {
      return raw;
    }
  }
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      try {
        if (typeof input === 'string' || input instanceof URL) {
          var rawUrl = String(input);
          if (shouldSign(rawUrl)) {
            var nextInit = Object.assign({}, init || {});
            var h = new Headers(nextInit.headers || {});
            h.set('X-Sidecar-Token', T);
            nextInit.headers = h;
            return origFetch(signUrl(rawUrl), nextInit);
          }
        } else if (input && typeof input === 'object' && typeof input.url === 'string') {
          if (shouldSign(input.url)) {
            var reqHeaders = new Headers(input.headers || {});
            reqHeaders.set('X-Sidecar-Token', T);
            var signedReq = new Request(signUrl(input.url), {
              method: input.method,
              headers: reqHeaders,
              body: input.body,
              mode: input.mode,
              credentials: input.credentials,
              cache: input.cache,
              redirect: input.redirect,
              referrer: input.referrer,
              integrity: input.integrity
            });
            return origFetch(signedReq, init);
          }
        }
      } catch (e) {}
      return origFetch(input, init);
    };
  }
  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url) {
      var args = Array.prototype.slice.call(arguments);
      if (typeof url === 'string' && shouldSign(url)) {
        args[1] = signUrl(url);
        this.__lhpSameOrigin = true;
      } else {
        this.__lhpSameOrigin = false;
      }
      return origOpen.apply(this, args);
    };
    XMLHttpRequest.prototype.send = function() {
      if (this.__lhpSameOrigin) {
        try { this.setRequestHeader('X-Sidecar-Token', T); } catch (e) {}
      }
      return origSend.apply(this, arguments);
    };
  }
  if (typeof Element !== 'undefined' && Element.prototype && Element.prototype.setAttribute) {
    var origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, value) {
      if (typeof name === 'string') {
        var lower = name.toLowerCase();
        if ((lower === 'src' || lower === 'href' || lower === 'poster') && typeof value === 'string') {
          return origSetAttr.call(this, name, signUrl(value));
        }
      }
      return origSetAttr.apply(this, arguments);
    };
  }
  function wrapUrlProp(Proto, prop) {
    if (!Proto) return;
    try {
      var desc = Object.getOwnPropertyDescriptor(Proto, prop);
      if (!desc || !desc.set || !desc.configurable) return;
      Object.defineProperty(Proto, prop, {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function(val) {
          return desc.set.call(this, typeof val === 'string' ? signUrl(val) : val);
        }
      });
    } catch (e) {}
  }
  wrapUrlProp(typeof HTMLImageElement !== 'undefined' && HTMLImageElement.prototype, 'src');
  wrapUrlProp(typeof HTMLScriptElement !== 'undefined' && HTMLScriptElement.prototype, 'src');
  wrapUrlProp(typeof HTMLLinkElement !== 'undefined' && HTMLLinkElement.prototype, 'href');
  wrapUrlProp(typeof HTMLSourceElement !== 'undefined' && HTMLSourceElement.prototype, 'src');
  wrapUrlProp(typeof HTMLIFrameElement !== 'undefined' && HTMLIFrameElement.prototype, 'src');
})();
</script>`;
}

/** 构造注入到预览页面 <head> 的轻量运行时窄屏抽屉布局保护脚本 */
function buildLayoutGuardScript(): string {
  return `<script data-lhp-layout-guard="1">
(function(){
  if (window.__lhpLayoutGuardInstalled) return;
  window.__lhpLayoutGuardInstalled = true;

  function getTranslateX(transformStr) {
    if (!transformStr || transformStr === 'none') return 0;
    var m2 = transformStr.match(/^matrix\\(([^)]+)\\)$/);
    if (m2) {
      var parts = m2[1].split(',');
      var tx = parseFloat(parts[4]);
      return isFinite(tx) ? tx : 0;
    }
    var m3 = transformStr.match(/^matrix3d\\(([^)]+)\\)$/);
    if (m3) {
      var parts3 = m3[1].split(',');
      var tx3 = parseFloat(parts3[12]);
      return isFinite(tx3) ? tx3 : 0;
    }
    return 0;
  }

  function findOverflowChild(el, elRect) {
    var best = null;
    var bestWidth = 0;
    var nodes = el.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i++) {
      var child = nodes[i];
      var cs = window.getComputedStyle(child);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (parseFloat(cs.opacity) <= 0.05) continue;
      var rect = child.getBoundingClientRect();
      if (rect.right > 8 && rect.width > elRect.width + 8 && rect.width > bestWidth) {
        best = { el: child, rect: rect };
        bestWidth = rect.width;
      }
    }
    return best;
  }

  function clearDrawerFix(el) {
    el.style.removeProperty('width');
    el.style.removeProperty('max-width');
    delete el.dataset.lhpDrawerFixed;
    delete el.dataset.lhpDrawerOrigWidth;
    var inners = el.querySelectorAll('[data-lhp-drawer-inner="1"]');
    for (var i = 0; i < inners.length; i++) {
      inners[i].style.removeProperty('width');
      delete inners[i].dataset.lhpDrawerInner;
    }
  }

  function syncFixedDrawers() {
    var fixedEls = document.querySelectorAll('[data-lhp-drawer-fixed="1"]');
    for (var i = 0; i < fixedEls.length; i++) {
      var el = fixedEls[i];
      var cs = window.getComputedStyle(el);
      if (cs.position !== 'fixed') {
        clearDrawerFix(el);
        continue;
      }
      var origW = parseFloat(el.dataset.lhpDrawerOrigWidth || '0');
      if (origW > 0) {
        var targetW = Math.min(origW, Math.max(220, Math.floor(window.innerWidth * 0.85)));
        el.style.width = targetW + 'px';
        el.style.maxWidth = '85vw';
      }
    }
  }

  function scanAndFixDrawers() {
    syncFixedDrawers();
    var candidates = document.querySelectorAll(
      'aside, nav, [class*="toc"], [class*="drawer"], [class*="sidebar"], [id*="toc"], [id*="drawer"], [id*="sidebar"]'
    );
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (el.dataset.lhpDrawerFixed === '1') continue;
      var cs = window.getComputedStyle(el);
      if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (getTranslateX(cs.transform) >= -4) continue;
      var elRect = el.getBoundingClientRect();
      if (elRect.left >= -1) continue;

      var overflow = findOverflowChild(el, elRect);
      if (!overflow) continue;

      var origW = Math.ceil(overflow.rect.width);
      var targetW = Math.min(origW, Math.max(220, Math.floor(window.innerWidth * 0.85)));
      el.dataset.lhpDrawerOrigWidth = String(origW);
      el.dataset.lhpDrawerFixed = '1';
      el.style.width = targetW + 'px';
      el.style.maxWidth = '85vw';

      var cur = overflow.el.parentElement;
      while (cur && cur !== el) {
        var curRect = cur.getBoundingClientRect();
        if (curRect.width < targetW - 4) {
          cur.dataset.lhpDrawerInner = '1';
          cur.style.width = '100%';
        }
        cur = cur.parentElement;
      }
    }
  }

  var rafId = 0;
  var settleTimer = 0;
  function scheduleScan() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(function() {
      rafId = 0;
      scanAndFixDrawers();
    });
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(function() {
      settleTimer = 0;
      scanAndFixDrawers();
    }, 260);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleScan);
  } else {
    scheduleScan();
  }
  window.addEventListener('load', scheduleScan);
  window.addEventListener('resize', scheduleScan);
  setTimeout(scanAndFixDrawers, 100);
  setTimeout(scanAndFixDrawers, 400);
})();
</script>`;
}

/** 构造注入到预览页面 <head> 的轻量运行时单向标注桥接脚本 */
function buildAnnotationBridgeScript(): string {
  return `<script data-lhp-annotate="1">
(function(){
  if (window.__lhpAnnotateInstalled) return;
  window.__lhpAnnotateInstalled = true;

  var OVERLAY_ATTR = 'data-lhp-annotate-layer';
  var pickMode = false;
  var pendingItems = [];
  var hoverEl = null;
  var hoverRaf = 0;
  var layoutRaf = 0;
  var selectionTimer = 0;
  var pulseTimer = 0;
  var pulseTarget = null;

  function isOwnOverlayNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return Boolean(node.closest && node.closest('[' + OVERLAY_ATTR + '="1"]'));
  }

  function ensureLayer() {
    var existing = document.querySelector('[' + OVERLAY_ATTR + '="1"]');
    if (existing) return existing;
    var root = document.documentElement || document.body;
    if (!root) return null;
    var layer = document.createElement('div');
    layer.setAttribute(OVERLAY_ATTR, '1');
    layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483640;overflow:hidden;';
    root.appendChild(layer);
    return layer;
  }

  function escapeCssIdent(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(str);
    }
    return String(str).replace(/([ !"#$%&'()*+,.\\/:;<=>?@[\\\\\\]^\\x60{|}~])/g, '\\\\$1');
  }

  function isUniqueSelector(sel) {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch (e) {
      return false;
    }
  }

  function buildCssSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    if (isOwnOverlayNode(el)) return '';
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && depth < 4) {
      if (cur === document.documentElement || cur === document.body) {
        parts.unshift(cur.tagName.toLowerCase());
        break;
      }
      if (cur.id) {
        var idSel = '#' + escapeCssIdent(cur.id);
        if (isUniqueSelector(idSel)) {
          parts.unshift(idSel);
          break;
        }
      }
      var tag = cur.tagName.toLowerCase();
      var seg = tag;
      var clsList = [];
      if (cur.classList && cur.classList.length > 0) {
        for (var i = 0; i < cur.classList.length && clsList.length < 2; i++) {
          var cls = cur.classList[i];
          if (cls && cls.indexOf('lhp-') !== 0) {
            clsList.push('.' + escapeCssIdent(cls));
          }
        }
      }
      if (clsList.length > 0) {
        seg += clsList.join('');
      }
      var parent = cur.parentElement;
      if (parent) {
        var sameTagCount = 0;
        var nthIndex = 0;
        var children = parent.children;
        for (var j = 0; j < children.length; j++) {
          if (children[j].tagName === cur.tagName) {
            sameTagCount++;
            if (children[j] === cur) {
              nthIndex = sameTagCount;
            }
          }
        }
        if (sameTagCount > 1 && nthIndex > 0) {
          seg += ':nth-of-type(' + nthIndex + ')';
        }
      }
      parts.unshift(seg);
      var candidate = parts.join(' > ');
      if (isUniqueSelector(candidate)) {
        return candidate;
      }
      cur = parent;
      depth++;
    }
    return parts.join(' > ');
  }

  function normalizeText(raw, maxLen) {
    var s = String(raw || '').replace(/\\s+/g, ' ').trim();
    if (maxLen && s.length > maxLen) {
      return s.slice(0, maxLen - 1) + '…';
    }
    return s;
  }

  function findNearestHeading(el) {
    if (!el || el.nodeType !== 1) return '';
    var headings = document.querySelectorAll('h1, h2, h3, h4');
    if (!headings || headings.length === 0) return '';
    var best = '';
    for (var i = 0; i < headings.length; i++) {
      var h = headings[i];
      if (isOwnOverlayNode(h)) continue;
      if (h === el || (h.contains && h.contains(el))) {
        var txt = normalizeText(h.innerText || h.textContent, 60);
        if (txt) best = txt;
        continue;
      }
      var pos = h.compareDocumentPosition(el);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
        var txt2 = normalizeText(h.innerText || h.textContent, 60);
        if (txt2) best = txt2;
      } else {
        break;
      }
    }
    return best;
  }

  function postToParent(type, payload) {
    if (!window.parent || window.parent === window) return;
    window.parent.postMessage({ type: type, payload: payload || {} }, '*');
  }

  function toPlainRect(rect) {
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height
    };
  }

  function renderOverlay() {
    var layer = ensureLayer();
    if (!layer) return;
    layer.innerHTML = '';

    // 1. 渲染待发送批注覆盖框与编号徽章
    for (var i = 0; i < pendingItems.length; i++) {
      var item = pendingItems[i];
      if (!item || !item.selector) continue;
      var target = null;
      try {
        target = document.querySelector(item.selector);
      } catch (e) {
        target = null;
      }
      if (!target || isOwnOverlayNode(target)) continue;
      var rect = target.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) continue;

      var box = document.createElement('div');
      box.style.cssText =
        'position:fixed;pointer-events:none;border-radius:4px;' +
        'border:1.5px solid rgba(217,119,6,0.88);' +
        'background:rgba(245,158,11,0.10);' +
        'box-sizing:border-box;';
      box.style.left = rect.left + 'px';
      box.style.top = rect.top + 'px';
      box.style.width = Math.max(8, rect.width) + 'px';
      box.style.height = Math.max(8, rect.height) + 'px';

      var badge = document.createElement('button');
      badge.type = 'button';
      badge.textContent = '#' + String(item.index || i + 1);
      badge.title = normalizeText(item.comment || item.quote || '查看批注', 80);
      badge.style.cssText =
        'position:absolute;top:-10px;right:-6px;pointer-events:auto;cursor:pointer;' +
        'border:1px solid #b45309;background:#f59e0b;color:#ffffff;' +
        'font:700 10px/14px -apple-system,BlinkMacSystemFont,sans-serif;' +
        'padding:0 5px;border-radius:999px;box-shadow:0 1px 4px rgba(0,0,0,0.22);';
      (function(capturedId) {
        badge.addEventListener('click', function(ev) {
          ev.preventDefault();
          ev.stopPropagation();
          postToParent('lhp:focus-annotation', { id: capturedId });
        });
      })(item.id);

      box.appendChild(badge);
      layer.appendChild(box);
    }

    // 2. 渲染定位脉冲高亮框
    if (pulseTarget && document.contains(pulseTarget)) {
      var pr = pulseTarget.getBoundingClientRect();
      if (pr.width > 0 || pr.height > 0) {
        var pulseBox = document.createElement('div');
        pulseBox.style.cssText =
          'position:fixed;pointer-events:none;border-radius:6px;' +
          'border:2px solid #0284c7;background:rgba(2,132,199,0.16);' +
          'box-shadow:0 0 0 4px rgba(2,132,199,0.22);box-sizing:border-box;';
        pulseBox.style.left = (pr.left - 2) + 'px';
        pulseBox.style.top = (pr.top - 2) + 'px';
        pulseBox.style.width = (Math.max(12, pr.width) + 4) + 'px';
        pulseBox.style.height = (Math.max(12, pr.height) + 4) + 'px';
        layer.appendChild(pulseBox);
      }
    }

    // 3. 渲染元素点选 hover 轮廓
    if (pickMode && hoverEl && document.contains(hoverEl) && !isOwnOverlayNode(hoverEl)) {
      var hr = hoverEl.getBoundingClientRect();
      if (hr.width > 0 || hr.height > 0) {
        var hoverBox = document.createElement('div');
        hoverBox.style.cssText =
          'position:fixed;pointer-events:none;border-radius:4px;' +
          'border:2px dashed #0284c7;background:rgba(2,132,199,0.08);box-sizing:border-box;';
        hoverBox.style.left = hr.left + 'px';
        hoverBox.style.top = hr.top + 'px';
        hoverBox.style.width = Math.max(8, hr.width) + 'px';
        hoverBox.style.height = Math.max(8, hr.height) + 'px';

        var tag = hoverEl.tagName.toLowerCase();
        var clsPart = '';
        if (hoverEl.classList && hoverEl.classList.length > 0) {
          clsPart = '.' + hoverEl.classList[0];
        }
        var label = document.createElement('div');
        label.textContent = tag + clsPart + ' · ' + Math.round(hr.width) + '×' + Math.round(hr.height);
        label.style.cssText =
          'position:absolute;left:-1px;top:-20px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' +
          'background:#0284c7;color:#ffffff;padding:1px 6px;border-radius:4px;' +
          'font:600 10px/15px ui-monospace,SFMono-Regular,Menlo,monospace;box-shadow:0 2px 6px rgba(0,0,0,0.2);';
        if (hr.top < 24) {
          label.style.top = '2px';
          label.style.left = '2px';
        }
        hoverBox.appendChild(label);
        layer.appendChild(hoverBox);
      }
    }
  }

  function scheduleRenderOverlay() {
    if (layoutRaf) return;
    layoutRaf = requestAnimationFrame(function() {
      layoutRaf = 0;
      renderOverlay();
    });
  }

  function inspectTextSelection() {
    if (pickMode) return;
    var sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      postToParent('lhp:selection-clear', {});
      return;
    }
    var text = normalizeText(sel.toString(), 400);
    if (!text) {
      postToParent('lhp:selection-clear', {});
      return;
    }
    var range = sel.getRangeAt(0);
    var rect = range.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      var clientRects = range.getClientRects ? range.getClientRects() : null;
      if (!clientRects || clientRects.length === 0) {
        postToParent('lhp:selection-clear', {});
        return;
      }
      rect = clientRects[0];
    }
    var container = range.commonAncestorContainer;
    var anchorEl = container && container.nodeType === 1 ? container : (container ? container.parentElement : null);
    if (anchorEl && isOwnOverlayNode(anchorEl)) return;
    postToParent('lhp:selection', {
      text: text,
      selector: anchorEl ? buildCssSelector(anchorEl) : '',
      heading: anchorEl ? findNearestHeading(anchorEl) : '',
      rect: toPlainRect(rect)
    });
  }

  function scheduleInspectSelection() {
    if (selectionTimer) clearTimeout(selectionTimer);
    selectionTimer = setTimeout(inspectTextSelection, 20);
  }

  function setPickMode(enabled) {
    pickMode = Boolean(enabled);
    if (!pickMode) {
      hoverEl = null;
      if (document.documentElement) {
        document.documentElement.style.removeProperty('cursor');
      }
    } else {
      if (document.documentElement) {
        document.documentElement.style.cursor = 'crosshair';
      }
      postToParent('lhp:selection-clear', {});
    }
    scheduleRenderOverlay();
  }

  document.addEventListener('mouseup', scheduleInspectSelection, true);
  document.addEventListener('keyup', scheduleInspectSelection, true);

  document.addEventListener('mousemove', function(ev) {
    if (!pickMode) return;
    var target = document.elementFromPoint(ev.clientX, ev.clientY);
    if (!target || isOwnOverlayNode(target) || target === document.documentElement) {
      target = ev.target;
    }
    if (target && isOwnOverlayNode(target)) return;
    if (target !== hoverEl) {
      hoverEl = target;
      if (!hoverRaf) {
        hoverRaf = requestAnimationFrame(function() {
          hoverRaf = 0;
          renderOverlay();
        });
      }
    }
  }, true);

  document.addEventListener('click', function(ev) {
    if (!pickMode) return;
    if (isOwnOverlayNode(ev.target)) return;
    ev.preventDefault();
    ev.stopPropagation();
    var target = ev.target && ev.target.nodeType === 1 ? ev.target : hoverEl;
    if (!target || target.nodeType !== 1 || isOwnOverlayNode(target)) return;
    var rect = target.getBoundingClientRect();
    postToParent('lhp:element-picked', {
      selector: buildCssSelector(target),
      tagName: target.tagName.toLowerCase(),
      textSummary: normalizeText(target.innerText || target.textContent, 120),
      heading: findNearestHeading(target),
      size: Math.round(rect.width) + '×' + Math.round(rect.height),
      rect: toPlainRect(rect)
    });
  }, true);

  function isEditableFocus() {
    var active = document.activeElement;
    if (!active) return false;
    var tag = active.tagName ? active.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (active.isContentEditable) return true;
    return false;
  }

  function hasNonEmptySelection() {
    var sel = window.getSelection ? window.getSelection() : null;
    return Boolean(sel && !sel.isCollapsed && normalizeText(sel.toString(), 10));
  }

  document.addEventListener('keydown', function(ev) {
    if (ev.key === 'Escape') {
      if (pickMode) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      postToParent('lhp:escape', {});
      return;
    }
    if (ev.defaultPrevented || ev.isComposing || isEditableFocus()) return;
    if (!pickMode && hasNonEmptySelection()) {
      var k = typeof ev.key === 'string' ? ev.key.toLowerCase() : '';
      if (!ev.metaKey && !ev.ctrlKey && !ev.altKey && k === 'c') {
        ev.preventDefault();
        ev.stopPropagation();
        postToParent('lhp:shortcut', { action: 'comment' });
        return;
      }
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && k === 'l') {
        ev.preventDefault();
        ev.stopPropagation();
        postToParent('lhp:shortcut', { action: 'quote' });
        return;
      }
    }
  }, true);

  window.addEventListener('scroll', scheduleRenderOverlay, true);
  window.addEventListener('resize', scheduleRenderOverlay);

  window.addEventListener('message', function(ev) {
    if (ev.source !== window.parent) return;
    var data = ev.data;
    if (!data || typeof data.type !== 'string') return;
    if (data.type === 'lhp:set-pick-mode') {
      setPickMode(Boolean(data.payload && data.payload.enabled));
    } else if (data.type === 'lhp:sync-annotations') {
      var list = data.payload && Array.isArray(data.payload.items) ? data.payload.items : [];
      pendingItems = list;
      scheduleRenderOverlay();
    } else if (data.type === 'lhp:get-scroll') {
      postToParent('lhp:scroll-state', {
        requestId: data.payload && data.payload.requestId ? data.payload.requestId : '',
        x: window.scrollX || 0,
        y: window.scrollY || 0
      });
    } else if (data.type === 'lhp:scroll-to') {
      var sx = Number(data.payload && data.payload.x) || 0;
      var sy = Number(data.payload && data.payload.y) || 0;
      try {
        window.scrollTo(sx, sy);
      } catch (e) {}
    } else if (data.type === 'lhp:highlight-annotation') {
      var sel = data.payload && data.payload.selector;
      if (!sel) return;
      var el = null;
      try {
        el = document.querySelector(sel);
      } catch (e) {
        el = null;
      }
      if (!el || isOwnOverlayNode(el)) return;
      try {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } catch (e) {}
      pulseTarget = el;
      renderOverlay();
      if (pulseTimer) clearTimeout(pulseTimer);
      pulseTimer = setTimeout(function() {
        pulseTarget = null;
        scheduleRenderOverlay();
      }, 1200);
    }
  });
})();
</script>`;
}

/** 将运行时桥接脚本注入 HTML 文档头部 */
function insertHeadScript(html: string, scriptBlock: string): string {
  const headMatch = /<head\b[^>]*>/i.exec(html);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    return `${html.slice(0, idx)}\n${scriptBlock}\n${html.slice(idx)}`;
  }

  const htmlTagMatch = /<html\b[^>]*>/i.exec(html);
  if (htmlTagMatch) {
    const idx = htmlTagMatch.index + htmlTagMatch[0].length;
    return `${html.slice(0, idx)}\n<head>${scriptBlock}</head>\n${html.slice(idx)}`;
  }

  const doctypeMatch = /<!doctype\b[^>]*>/i.exec(html);
  if (doctypeMatch) {
    const idx = doctypeMatch.index + doctypeMatch[0].length;
    return `${html.slice(0, idx)}\n${scriptBlock}\n${html.slice(idx)}`;
  }

  return `${scriptBlock}\n${html}`;
}

/**
 * 注入运行时单向标注桥接脚本；独立于 token 重写，确保无 token 时也可生效。
 */
export function injectPreviewAnnotationBridge(html: string): string {
  if (typeof html !== 'string' || !html) {
    return html;
  }
  if (html.includes('<script data-lhp-annotate="1">')) {
    return html;
  }
  return insertHeadScript(html, buildAnnotationBridgeScript());
}

/**
 * 注入运行时窄屏半露抽屉自动修复脚本；独立于 token 重写，确保无 token 时也可生效。
 */
export function injectPreviewLayoutGuard(html: string): string {
  if (typeof html !== 'string' || !html) {
    return html;
  }
  if (html.includes('data-lhp-layout-guard="1"')) {
    return html;
  }
  return insertHeadScript(html, buildLayoutGuardScript());
}

/**
 * 在 HTML 文本中重写相对路径标签属性/CSS url()，并注入运行时鉴权桥接脚本。
 * 当 token 为空时原样返回输入 HTML。
 */
export function injectPreviewTokenAndBridge(html: string, token: string): string {
  if (!token || typeof html !== 'string') {
    return html;
  }

  // 分段识别注释、<script>...</script>、<style>...</style>，避免任何脚本体内字符被误改
  const segmentRegex =
    /(<!--[\s\S]*?-->)|(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)|(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi;

  let cursor = 0;
  const parts: string[] = [];

  for (const match of html.matchAll(segmentRegex)) {
    const matchIndex = match.index ?? 0;
    if (matchIndex > cursor) {
      parts.push(rewriteHtmlTagAttributes(html.slice(cursor, matchIndex), token));
    }

    const [
      fullMatch,
      commentBlock,
      scriptOpen,
      scriptBody,
      scriptClose,
      styleOpen,
      styleBody,
      styleClose,
    ] = match;

    if (commentBlock !== undefined) {
      parts.push(commentBlock);
    } else if (scriptOpen !== undefined) {
      // 只重写 <script ...> 开始标签上的 src 属性，脚本正文完整原样保留
      parts.push(`${rewriteHtmlTagAttributes(scriptOpen, token)}${scriptBody ?? ''}${scriptClose ?? ''}`);
    } else if (styleOpen !== undefined) {
      // 重写 <style> 内的 url(...) 相对路径
      parts.push(`${styleOpen}${rewriteCssUrls(styleBody ?? '', token)}${styleClose ?? ''}`);
    } else {
      parts.push(fullMatch);
    }

    cursor = matchIndex + fullMatch.length;
  }

  if (cursor < html.length) {
    parts.push(rewriteHtmlTagAttributes(html.slice(cursor), token));
  }

  const rewrittenHtml = parts.join('');
  return insertHeadScript(rewrittenHtml, buildBridgeScript(token));
}
