/* NeoWarp for HarmonyOS —— 发起协作 / 加入协作 弹窗（参考 NeoWarp for Android 的 __nwEmbedPop）
 *
 * 在编辑器页面上以居中浮窗（iframe 加载上游 collaboration.html）呈现协作界面：
 * - 不再把协作压成整页子窗口，避免「点协作只看到编辑器 / 返回层级混乱」；
 * - iframe 内的 harmony-bridge 自动进入嵌入模式，把 invoke 请求经 postMessage
 * 交给本页代发，原生协作事件（host-started / joined / member-* / chat / ...）
 * 由本页转发进 iframe，上游 collaboration.js 零改动运行；
 * - 主页入口通过编辑器 URL 查询参数 nwcollab=host|join 触发这里的弹窗。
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
  var lastMode = 'host';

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
      hide: function () { hideDialog(false); }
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

  /* 隐藏弹窗：默认只收起聊天浮层，不销毁 iframe、不清原生协作状态，
 这样关闭后协作继续运行；再次打开时原聊天页原样恢复。
 仅 resetState=true（例如显式重置）才卸载 iframe 与本地状态。 */
  function hideDialog (resetState) {
    if (!layer) return;
    layer.classList.remove('show');
    if (!resetState && typeof queryCollabRunning === 'function') {
      // 收起聊天后立即刷新「协作中」按钮（会话仍在后台运行）
      setTimeout(queryCollabRunning, 60);
    }
    if (resetState) {
      currentMode = '';
      if (frame) {
        try { frame.src = 'about:blank'; } catch (_e) { /* 忽略 */ }
        delete frame.dataset.nwCollabLoaded;
      }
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
    lastMode = nextMode;
    layer.classList.add('show');
    // 协作进行中收起后再打开：复用同一个 iframe，聊天页与会话状态原样保留；
    // 若上一次会话已结束/退出（收到 left / collaboration-ended），则重新加载干净的设置页，
    // 避免残留「协作已结束」弹窗或被禁用的退出按钮。
    if (frame && frame.dataset.nwCollabLoaded && frame.dataset.nwSessionEnded === '1') {
      delete frame.dataset.nwSessionEnded;
      try { frame.src = 'about:blank'; } catch (_e) { /* 忽略 */ }
      delete frame.dataset.nwCollabLoaded;
    }
    if (frame && !frame.dataset.nwCollabLoaded) {
      try {
        frame.src = resolveCollabUrl(nextMode);
        frame.dataset.nwCollabLoaded = '1';
      } catch (_e) { /* 忽略 */ }
    }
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
      hideDialog(false);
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
        if (ev === 'left' || ev === 'collaboration-ended') {
          if (frame) frame.dataset.nwSessionEnded = '1';
          if (ev === 'left' && data && data.reason === 'left' && layer && layer.classList.contains('show')) {
            // 用户主动退出时 iframe 会自行 closeWindow；非嵌入窗口场景仅收起不残留弹窗
            setTimeout(function () { if (frame) frame.dataset.nwSessionEnded = '1'; }, 300);
          }
        }
        forwardToFrame('collab', ev, data);
      });
    });
    NW.rpc.on('desktop', 'theme', function (data) {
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
    ep.openCollaborationChat = function () {
      showDialog(currentMode || lastMode);
      return Promise.resolve(true);
    };
    global.__nwOpenCollabDialog = function (mode) {
      showDialog(mode || currentMode || lastMode);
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

  /* ================= 「协作中」工具栏恢复按钮 =================
 协作聊天浮层收起后会话仍在后台运行。在编辑器顶部菜单栏左侧、
 Settings 按钮左侧放置「协作中」按钮（仅有活跃会话时显示），
 点击即可恢复聊天浮层，不重启会话。 */
  var activeBtn = null;
  var activeBtnTimer = null;

  function setActiveBtnVisible (visible) {
    if (!activeBtn) return;
    var v = visible === true;
    // 同时设置 hidden 属性与内联 display：CSS 的 !important 规则不会把它误显示
    activeBtn.hidden = !v;
    activeBtn.style.display = v ? 'inline-flex' : 'none';
  }

  function injectActiveBtnStyle () {
    if (document.getElementById('nw-collab-active-btn-style')) return;
    var st = document.createElement('style');
    st.id = 'nw-collab-active-btn-style';
    st.textContent = [
      '.nw-collab-active-btn{display:inline-flex;align-items:center;gap:6px !important;',
      'height:26px !important;margin-right:4px !important;padding:0 10px !important;border-radius:6px !important;',
      'border:1px solid rgba(0,122,255,0.28) !important;background:rgba(0,122,255,0.08) !important;',
      'color:#007aff !important;font-size:12.5px !important;font-weight:500 !important;line-height:1 !important;',
      'cursor:pointer !important;user-select:none !important;-webkit-user-select:none !important;white-space:nowrap !important;',
      'font-family:inherit !important;vertical-align:middle !important;flex:0 0 auto !important;}',
      '.nw-collab-active-btn[hidden]{display:none !important;}',
      '.nw-collab-active-btn:hover{background:rgba(0,122,255,0.15) !important;}',
      '.nw-collab-active-btn:active{transform:scale(0.97) !important;}',
      '.nw-collab-active-btn i{display:block !important;width:6px !important;height:6px !important;border-radius:50% !important;',
      'background:#30d158 !important;box-shadow:0 0 0 2px rgba(48,209,88,0.18) !important;flex:0 0 6px !important;}'
    ].join('');
    (document.head || document.documentElement).appendChild(st);
  }

  function findSettingsMenuItem () {
    // 顶部菜单栏 Settings 项：内部含 settings-menu_dropdown-label
    var labels = document.querySelectorAll('span[class*="settings-menu_dropdown-label"]');
    for (var i = 0; i < labels.length; i++) {
      var node = labels[i];
      while (node && node !== document.body) {
        if (node.tagName === 'DIV' && node.className &&
            String(node.className).indexOf('menu-bar_menu-bar-item') >= 0) {
          return node;
        }
        node = node.parentElement;
      }
    }
    return null;
  }

  function mountActiveBtn () {
    if (!activeBtn) {
      injectActiveBtnStyle();
      activeBtn = document.createElement('div');
      activeBtn.className = 'nw-collab-active-btn';
      activeBtn.setAttribute('role', 'button');
      activeBtn.setAttribute('title', '协作进行中：点击显示聊天');
      setActiveBtnVisible(false);
      var dot = document.createElement('i');
      activeBtn.appendChild(dot);
      activeBtn.appendChild(document.createTextNode('协作中'));
      activeBtn.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        // 恢复聊天前再确认一次会话仍在运行；已结束则收起按钮，不弹出陈旧浮层
        queryCollabRunning(function (running) {
          if (running) showDialog(lastMode);
        });
      });
    }
    if (!activeBtn.isConnected) {
      var settingsItem = findSettingsMenuItem();
      if (settingsItem && settingsItem.parentElement) {
        // 放在 Settings 左侧
        settingsItem.parentElement.insertBefore(activeBtn, settingsItem);
      } else {
        var fileGroup = document.querySelector('div[class*="menu-bar_file-group"]');
        if (fileGroup) fileGroup.insertBefore(activeBtn, fileGroup.firstChild);
      }
    }
  }

  function queryCollabRunning (done) {
    if (!global.NWHarmony || typeof global.NWHarmony.invoke !== 'function') {
      if (typeof done === 'function') done(false);
      return;
    }
    try {
      Promise.resolve(global.NWHarmony.invoke('collab', 'isRunning', {})).then(function (res) {
        if (typeof res === 'string') {
          try { res = JSON.parse(res); } catch (_e) { res = null; }
        }
        var running = !!(res && (res.running === true || res.data === true));
        if (running && res && (res.role === 'host' || res.role === 'participant')) {
          lastMode = res.role === 'host' ? 'host' : 'join';
        }
        setActiveBtnVisible(running);
        if (typeof done === 'function') done(running);
      }, function () {
        // 桥未就绪时不盲目显示按钮，未确认运行前一律保持隐藏
        setActiveBtnVisible(false);
        if (typeof done === 'function') done(false);
      });
    } catch (_e) {
      setActiveBtnVisible(false);
      if (typeof done === 'function') done(false);
    }
  }

  /* ================= NeoWarp AI 恢复按钮 =================
 退出 AI 返回编辑器后，AI 页面在后台保持（会话与任务不中断）。
 仅在 AI 有任务运行时显示「AI」按钮（AI 页上报运行状态，
 原生缓存并广播）；无任务的后台保活不再亮按钮，点击恢复原 AI 窗口。 */
  var aiBtn = null;

  function setAiBtnVisible (visible) {
    if (!aiBtn) return;
    var v = visible === true;
    aiBtn.hidden = !v;
    aiBtn.style.display = v ? 'inline-flex' : 'none';
  }

  function injectAiBtnStyle () {
    if (document.getElementById('nw-ai-resume-btn-style')) return;
    var st = document.createElement('style');
    st.id = 'nw-ai-resume-btn-style';
    st.textContent = [
      '.nw-ai-resume-btn{display:inline-flex;align-items:center;gap:6px !important;',
      'height:26px !important;margin-right:4px !important;padding:0 10px !important;border-radius:6px !important;',
      'border:1px solid rgba(0,122,255,0.28) !important;background:rgba(0,122,255,0.08) !important;',
      'color:#007aff !important;font-size:12.5px !important;font-weight:500 !important;line-height:1 !important;',
      'cursor:pointer !important;user-select:none !important;-webkit-user-select:none !important;white-space:nowrap !important;',
      'font-family:inherit !important;vertical-align:middle !important;flex:0 0 auto !important;}',
      '.nw-ai-resume-btn[hidden]{display:none !important;}',
      '.nw-ai-resume-btn:hover{background:rgba(0,122,255,0.15) !important;}',
      '.nw-ai-resume-btn:active{transform:scale(0.97) !important;}'
    ].join('');
    (document.head || document.documentElement).appendChild(st);
  }

  function mountAiBtn () {
    if (!aiBtn) {
      injectAiBtnStyle();
      aiBtn = document.createElement('div');
      aiBtn.className = 'nw-ai-resume-btn';
      aiBtn.setAttribute('role', 'button');
      aiBtn.setAttribute('title', '重新打开 NeoWarp AI');
      setAiBtnVisible(false);
      aiBtn.appendChild(document.createTextNode('AI'));
      aiBtn.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        if (!global.NWHarmony || typeof global.NWHarmony.invoke !== 'function') return;
        setAiBtnVisible(false);
        global.NWHarmony.invoke('window', 'open', {
          key: 'ai-assistant', title: 'NeoWarp AI',
          url: 'ai/ai-assistant.html', width: 480, height: 820
        }).catch(function () { queryAiAlive(); });
      });
    }
    if (!aiBtn.isConnected) {
      var anchor = (activeBtn && activeBtn.isConnected) ? activeBtn : null;
      var settingsItem = findSettingsMenuItem();
      if (anchor && anchor.parentElement) {
        anchor.parentElement.insertBefore(aiBtn, anchor);
      } else if (settingsItem && settingsItem.parentElement) {
        settingsItem.parentElement.insertBefore(aiBtn, settingsItem);
      } else {
        var fileGroup = document.querySelector('div[class*="menu-bar_file-group"]');
        if (fileGroup) fileGroup.insertBefore(aiBtn, fileGroup.firstChild);
      }
    }
  }

  function queryAiAlive () {
    if (!global.NWHarmony || typeof global.NWHarmony.invoke !== 'function') {
      setAiBtnVisible(false);
      return;
    }
    try {
      Promise.resolve(global.NWHarmony.invoke('window', 'aiAlive', {})).then(function (res) {
        if (typeof res === 'string') {
          try { res = JSON.parse(res); } catch (_e) { res = null; }
        }
        var alive = !!(res && res.alive === true);
        /* 只有 AI 任务运行中才显示按钮；纯后台保活（无任务）不显示 */
        var taskRunning = !!(res && res.taskRunning === true);
        var foreground = !!(NW.window && typeof NW.window.has === 'function' && NW.window.has('ai-assistant'));
        setAiBtnVisible(alive && !foreground && taskRunning);
      }, function () { setAiBtnVisible(false); });
    } catch (_e) { setAiBtnVisible(false); }
  }

  function installActiveButton () {
    mountActiveBtn();
    mountAiBtn();
    queryCollabRunning();
    queryAiAlive();
    // AI 任务运行状态广播：任务开始/结束即时显隐，无需等 2s 轮询
    if (global.NWHarmony && typeof global.NWHarmony.onAiTaskRunning !== 'undefined') {
      global.NWHarmony.onAiTaskRunning = function (running) {
        if (running === true) {
          setTimeout(queryAiAlive, 50);
          return;
        }
        // 任务结束：不在 AI 前台时立即收起按钮（前台判断由下一轮 queryAiAlive 兜底）
        var fg = !!(NW.window && typeof NW.window.has === 'function' && NW.window.has('ai-assistant'));
        if (!fg) setAiBtnVisible(false);
      };
    }
    // 原生窗口显隐广播到达时立即同步「AI」按钮，无需等下一次轮询
    if (global.NWHarmony && typeof global.NWHarmony.onWindowState === 'function') {
      var origOnWindowState = global.NWHarmony.onWindowState;
      global.NWHarmony.onWindowState = function (key, exists) {
        if (typeof origOnWindowState === 'function') origOnWindowState(key, exists);
        if (key === 'ai-assistant') setTimeout(queryAiAlive, 40);
      };
    }
    if (activeBtnTimer) clearInterval(activeBtnTimer);
    activeBtnTimer = setInterval(function () {
      // 编辑器 React 重渲染会重建菜单栏，定期确保按钮在位并同步状态
      if (activeBtn && !activeBtn.isConnected) mountActiveBtn();
      if (aiBtn && !aiBtn.isConnected) mountAiBtn();
      queryCollabRunning();
      queryAiAlive();
    }, 2000);
    if (global.MutationObserver) {
      try {
        var mo = new MutationObserver(function () {
          if (activeBtn && !activeBtn.isConnected) mountActiveBtn();
          if (aiBtn && !aiBtn.isConnected) mountAiBtn();
        });
        whenBodyReady(function () {
          if (document.body) mo.observe(document.body, { childList: true, subtree: true });
        });
      } catch (_e) { /* 忽略 */ }
    }
    if (NW.rpc && typeof NW.rpc.on === 'function') {
      // 会话结束立即隐藏；会话开始立即查询（不必等下一轮 2s 轮询）
      ['left', 'collaboration-ended', 'host-ended'].forEach(function (ev) {
        NW.rpc.on('collab', ev, function () {
          setActiveBtnVisible(false);
          setTimeout(queryCollabRunning, 120);
        });
      });
      ['host-started', 'joined'].forEach(function (ev) {
        NW.rpc.on('collab', ev, function () {
          setTimeout(queryCollabRunning, 80);
        });
      });
    }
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
    installActiveButton();
    var autoMode = consumeQueryMode();
    if (autoMode) {
      showDialog(autoMode);
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
