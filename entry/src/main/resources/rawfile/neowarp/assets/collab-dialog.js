/* NeoWarp for HarmonyOS —— 发起协作 / 加入协作 弹窗（参考 NeoWarp for Android 的 __nwEmbedPop）
 *
 * 在编辑器页面上以居中浮窗（iframe 加载上游 collaboration.html）呈现协作界面：
 *  - 不再把协作压成整页子窗口，避免「点协作只看到编辑器 / 返回层级混乱」；
 *  - iframe 内的 harmony-bridge 自动进入嵌入模式，把 invoke 请求经 postMessage
 *    交给本页代发，原生协作事件（host-started / joined / member-* / chat / ...）
 *    由本页转发进 iframe，上游 collaboration.js 零改动运行；
 *  - 主页入口通过编辑器 URL 查询参数 nwcollab=host|join 触发这里的弹窗。
 */
(function (global) {
  'use strict';
  if (!global.document) return;
  // 只安装在顶层真实窗口内（iframe 内部不重复安装）
  if (global.parent && global.parent !== global) return;
  if (global.__nwCollabDialogInstalled) return;
  global.__nwCollabDialogInstalled = true;

  var NW = global.NW || (global.NW = {});
  var layer = null;
  var card = null;
  var titleEl = null;
  var frame = null;
  var currentMode = '';

  function resolveCollabUrl (mode) {
    var base = 'collaboration/collaboration.html';
    try {
      if (NW.util && typeof NW.util.resolveAppPath === 'function') {
        base = NW.util.resolveAppPath('collaboration/collaboration.html');
      }
    } catch (_e) { /* 保持相对路径 */ }
    var sep = base.indexOf('?') >= 0 ? '&' : '?';
    var hash = '#collab-mode=' + (mode === 'host' ? 'host' : 'join');
    return base + sep + '__nwembed=1&t=' + Date.now() + hash;
  }

  function injectStyle () {
    if (document.getElementById('nw-collab-dialog-style')) return;
    var style = document.createElement('style');
    style.id = 'nw-collab-dialog-style';
    style.textContent = [
      '.nw-collab-dialog{position:fixed !important;inset:0 !important;z-index:2147483000 !important;',
      'display:none !important;align-items:center !important;justify-content:center !important;',
      'padding:16px !important;box-sizing:border-box !important;background:rgba(0,0,0,0.38) !important;',
      '-webkit-backdrop-filter:blur(8px) !important;backdrop-filter:blur(8px) !important;}',
      '.nw-collab-dialog.show{display:flex !important;}',
      '.nw-collab-card{display:flex !important;flex-direction:column !important;overflow:hidden !important;',
      'width:min(520px, calc(100vw - 32px)) !important;height:min(700px, calc(100vh - 32px)) !important;',
      'background:#f2f2f7 !important;color:#1c1c1e !important;border-radius:22px !important;',
      'box-shadow:0 24px 64px rgba(0,0,0,0.34), 0 0 0 1px rgba(0,0,0,0.06) !important;',
      'font-family:-apple-system,BlinkMacSystemFont,"HarmonyOS Sans SC","PingFang SC",sans-serif !important;}',
      '.nw-collab-head{display:flex !important;align-items:center !important;justify-content:space-between !important;',
      'height:50px !important;flex:0 0 50px !important;padding:0 8px 0 18px !important;',
      'box-sizing:border-box !important;background:rgba(242,242,247,0.96) !important;',
      'border-bottom:1px solid rgba(60,60,67,0.13) !important;}',
      '.nw-collab-title{font-size:16px !important;font-weight:600 !important;line-height:1.2 !important;',
      'margin:0 !important;color:#1c1c1e !important;}',
      '.nw-collab-close{appearance:none !important;border:0 !important;background:transparent !important;',
      'color:#007aff !important;font-size:15px !important;font-weight:500 !important;padding:8px 12px !important;',
      'border-radius:10px !important;cursor:pointer !important;}',
      '.nw-collab-close:active{background:rgba(0,122,255,0.12) !important;}',
      '.nw-collab-frame{flex:1 1 auto !important;width:100% !important;min-height:0 !important;',
      'border:0 !important;background:#f2f2f7 !important;display:block !important;}',
      '.nw-collab-card.dark{background:#1c1c1e !important;color:#f5f5f7 !important;}',
      '.nw-collab-card.dark .nw-collab-head{background:rgba(28,28,30,0.96) !important;',
      'border-bottom-color:rgba(255,255,255,0.11) !important;}',
      '.nw-collab-card.dark .nw-collab-title{color:#f5f5f7 !important;}',
      '.nw-collab-card.dark .nw-collab-close{color:#0a84ff !important;}',
      '.nw-collab-card.dark .nw-collab-frame{background:#1c1c1e !important;}',
      '@media (max-height: 560px){.nw-collab-dialog{padding:8px !important;}',
      '.nw-collab-card{height:calc(100vh - 16px) !important;border-radius:16px !important;}}'
    ].join('');
    (document.head || document.documentElement).appendChild(style);
  }

  function resolveThemeDark () {
    try {
      var raw = global.localStorage.getItem('tw:theme');
      if (raw === 'dark') return true;
      if (raw === 'light') return false;
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.gui === 'dark') return true;
        if (parsed && parsed.gui === 'light') return false;
      }
    } catch (_e) { /* 忽略 */ }
    try {
      return !!(global.matchMedia && global.matchMedia('(prefers-color-scheme: dark)').matches);
    } catch (_e) { return false; }
  }

  function ensureLayer () {
    if (layer) return;
    // 标记父页面：iframe 内的 harmony-bridge.js 据此进入嵌入代理模式
    // （invoke 走 postMessage 交给本页代发，不直接访问原生桥）
    global.__nwEmbedHost = global.__nwEmbedHost || {
      open: function (m) { showDialog(m); },
      hide: function () { hideDialog(true); }
    };
    injectStyle();
    layer = document.createElement('div');
    layer.className = 'nw-collab-dialog';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');

    card = document.createElement('div');
    card.className = 'nw-collab-card';

    var head = document.createElement('div');
    head.className = 'nw-collab-head';
    titleEl = document.createElement('h2');
    titleEl.className = 'nw-collab-title';
    titleEl.textContent = '协作';
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'nw-collab-close';
    closeBtn.textContent = '关闭';
    closeBtn.setAttribute('aria-label', '关闭协作窗口');
    closeBtn.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      requestClose();
    });
    head.appendChild(titleEl);
    head.appendChild(closeBtn);

    frame = document.createElement('iframe');
    frame.className = 'nw-collab-frame';
    frame.setAttribute('title', '协作');
    frame.setAttribute('allow', 'clipboard-read; clipboard-write; microphone; camera');

    card.appendChild(head);
    card.appendChild(frame);
    layer.appendChild(card);
    (document.body || document.documentElement).appendChild(layer);

    // 点击遮罩不直接关闭，避免协作进行中被误触退出（使用右上角「关闭」）
    layer.addEventListener('mousedown', function (event) {
      if (event.target === layer) event.stopPropagation();
    });
  }

  function hideDialog (resetState) {
    if (!layer) return;
    layer.classList.remove('show');
    currentMode = '';
    if (frame) {
      try { frame.src = 'about:blank'; } catch (_e) { /* 忽略 */ }
    }
    if (resetState) {
      try {
        if (NW.collab && typeof NW.collab.resetLocalState === 'function') {
          NW.collab.resetLocalState();
        }
      } catch (_e) { /* 忽略 */ }
    }
  }

  function requestClose () {
    if (!layer || !layer.classList.contains('show')) return;
    if (frame && frame.contentWindow) {
      try {
        frame.contentWindow.postMessage({ __nwEmbedCloseRequest: true }, '*');
        return;
      } catch (_e) { /* 回退直接关闭 */ }
    }
    hideDialog(true);
  }

  function showDialog (mode) {
    var nextMode = mode === 'host' ? 'host' : 'join';
    ensureLayer();
    if (layer.classList.contains('show') && currentMode === nextMode) return;
    if (card) {
      card.classList.toggle('dark', resolveThemeDark());
    }
    titleEl.textContent = nextMode === 'host' ? '发起协作' : '加入协作';
    currentMode = nextMode;
    layer.classList.add('show');
    try {
      frame.src = resolveCollabUrl(nextMode);
    } catch (_e) { /* 忽略 */ }
  }

  /* ---------------- iframe <-> 父页面 桥接 ---------------- */
  global.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (frame && event.source && event.source !== frame.contentWindow) return;

    if (data.__nwEmbedInvoke) {
      var id = data.id;
      function respond (ok, value, message) {
        try {
          if (frame && frame.contentWindow) {
            frame.contentWindow.postMessage({
              __nwEmbedCb: true, id: id, ok: ok,
              data: value === undefined ? null : value,
              message: message || ''
            }, '*');
          }
        } catch (_e) { /* 忽略 */ }
      }
      try {
        if (!global.NWHarmony || typeof global.NWHarmony.invoke !== 'function') {
          respond(false, null, '原生桥不可用');
          return;
        }
        Promise.resolve(global.NWHarmony.invoke(data.ns, data.method, data.args || {})).then(
          function (result) { respond(true, result); },
          function (error) {
            var msg = (error && error.message) || String(error || '原生调用失败');
            respond(false, null, msg);
          }
        );
      } catch (e) {
        respond(false, null, (e && e.message) || String(e));
      }
      return;
    }

    if (data.__nwEmbedClose) {
      hideDialog(true);
    }
  });

  // 把原生协作事件转发进 iframe（父页面自己用 NW.rpc.on 接收原生广播）
  var FORWARD_EVENTS = [
    'host-started', 'joined', 'member-joined', 'member-left',
    'chat', 'left', 'collaboration-ended', 'permission-denied'
  ];
  function forwardToFrame (ns, name, data) {
    if (!frame || !frame.contentWindow) return;
    try {
      frame.contentWindow.postMessage({
        __nwEmbedEvt: true, ns: ns, name: name, data: data
      }, '*');
    } catch (_e) { /* 忽略 */ }
  }
  if (NW.rpc && typeof NW.rpc.on === 'function') {
    FORWARD_EVENTS.forEach(function (ev) {
      NW.rpc.on('collab', ev, function (data) {
        if (!layer || !layer.classList.contains('show')) return;
        forwardToFrame('collab', ev, data);
      });
    });
    NW.rpc.on('desktop', 'theme', function (data) {
      if (!layer || !layer.classList.contains('show')) return;
      forwardToFrame('desktop', 'theme', data);
    });
  }

  /* ---------------- 覆盖编辑器协作入口：改用页内弹窗 ---------------- */
  function patchEditorPreload () {
    var ep = global.EditorPreload;
    if (!ep) return;
    ep.openCollaborationHost = function () {
      showDialog('host');
      return Promise.resolve(true);
    };
    ep.openCollaborationJoin = function () {
      showDialog('join');
      return Promise.resolve(true);
    };
  }
  patchEditorPreload();

  global.__nwCollabDialog = {
    open: showDialog,
    hide: hideDialog,
    closeRequest: requestClose
  };

  /* ---------------- 从主页入口带来的 nwcollab=host|join 查询参数 ---------------- */
  function consumeQueryMode () {
    var search = String(global.location.search || '');
    var m = search.match(/[?&]nwcollab=(host|join)(?:&|$)/);
    if (!m) return '';
    try {
      global.history.replaceState(null, '', global.location.pathname + (global.location.hash || ''));
    } catch (_e) { /* 忽略 */ }
    return m[1];
  }

  function whenBodyReady (callback) {
    if (document.body) { callback(); return; }
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (document.body) {
        clearInterval(timer);
        callback();
      } else if (tries > 200) {
        clearInterval(timer);
      }
    }, 20);
  }

  whenBodyReady(function () {
    patchEditorPreload();
    var autoMode = consumeQueryMode();
    if (autoMode) {
      showDialog(autoMode);
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
