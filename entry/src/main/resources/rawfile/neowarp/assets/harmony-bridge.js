/* ==========================================================================
 * NeoWarp HarmonyOS 桥接层（Web 侧）
 *
 * 加载顺序：nw-core.js → shims/*.js → harmony-bridge.js（必须最后）
 *
 * 职责：
 * 1) 把 ArkTS 原生能力注册进既有 NW.host 服务总线（30-host.js），shim 零改动；
 * 2) polyfill File System Access API → ArkTS 文件桥；
 * 3) 禁用 Service Worker 与外部网络请求（离线强保证的渲染层兜底）；
 * 4) 把页内 iframe 浮层窗口 / window.open 新标签页统一替换为 OS 级真实子窗口，
 * 等价 Windows 版 src-main/windows/*.js 的独立 BrowserWindow；
 * 5) 用原生总线镜像 BroadcastChannel，保证各真实窗口之间的 RPC 联动。
 *
 * 注意：此处不新增任何界面元素，全部可见内容仍由 Web 站点渲染。
 * ========================================================================== */
(function (global) {
  'use strict';

  var NW = global.NW || (global.NW = {});
  var host = global.NWHost || NW.host;
  var rpc = NW.rpc;
  // native 对象在 invoke 中动态获取（见 getNative），此处不缓存，
  // 避免 javaScriptProxy 注入晚于脚本执行导致窗口覆盖未安装。
  var cachedTaskStats = { system: null, sprites: [] };
  var currentProfile = null;
  var OFFLINE_MESSAGE = '[NeoWarp HarmonyOS] 离线模式：网络请求已被阻止';

  /* ==========================================================================
 * 嵌入弹窗模式（协作等页内 iframe 浮窗，参考 NeoWarp for Android 的 __nwEmbedPop）
 *
 * 父页面是当前真实窗口（主页/编辑器），native bridge 只挂在顶层页面上；
 * iframe 内不再直接调用 HarmonyNative，而是把 invoke 请求 postMessage 给父页面
 * 代发，父页面把原生事件（collab.*）转发回来。collaboration.html 与 shim
 * 无需改动即可在弹窗内完整运行。
 * ========================================================================== */
  var __nwEmbedHost = null;
  try {
    if (global.parent && global.parent !== global && global.parent.__nwEmbedHost) {
      __nwEmbedHost = global.parent;
    }
  } catch (_e) { __nwEmbedHost = null; }

  if (__nwEmbedHost) {
    global.__nwEmbedded = true;
    var embedSeq = 0;
    var embedPending = Object.create(null);
    var embedInvoke = function (ns, method, args) {
      return new Promise(function (resolve, reject) {
        var id = 'nwemb-' + (++embedSeq) + '-' + Date.now();
        embedPending[id] = { resolve: resolve, reject: reject };
        try {
          __nwEmbedHost.postMessage({
            __nwEmbedInvoke: true, id: id, ns: ns, method: method, args: args || {}
          }, '*');
        } catch (e) {
          delete embedPending[id];
          reject(new Error('嵌入窗口通信失败'));
        }
      });
    };
    global.addEventListener('message', function (event) {
      var data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.__nwEmbedCb && embedPending[data.id]) {
        var entry = embedPending[data.id];
        delete embedPending[data.id];
        if (data.ok) entry.resolve(data.data === undefined ? null : data.data);
        else entry.reject(new Error(data.message || '原生调用失败'));
        return;
      }
      if (data.__nwEmbedEvt) {
        var evRpc = NW.rpc;
        if (evRpc && typeof evRpc.emit === 'function') {
          try { evRpc.emit(data.ns, data.name, data.data); } catch (_e) { /* 忽略 */ }
        }
      }
    });
    global.NWHarmony = {
      available: true,
      embedded: true,
      invoke: embedInvoke,
      close: function () {
        try { __nwEmbedHost.postMessage({ __nwEmbedClose: true }, '*'); } catch (_e) { /* 忽略 */ }
      },
      profile: function () { return null; },
      taskStats: function () { return { system: null, sprites: [] }; },
      onBusMessage: function () {},
      onWindowClosed: function () {},
      onWindowState: function () {},
      openWindow: function () { return null; },
      reportSpriteStats: function () {}
    };
    return;
  }

  /* javaScriptProxy 注入存在时序差：脚本执行时 HarmonyNative 可能尚未挂到 window。
 旧实现此刻直接 return，导致 global.open / NW.openRoute 的「真实子窗口」覆盖
 未安装，openRoute 退回 location.href 整页跳转（主页点 SOLO 变成当前页）。
 这里改为动态获取 + 延迟重试，保证窗口覆盖永远先装上。 */
  function getNative () {
    return global.HarmonyNative && typeof global.HarmonyNative.invoke === 'function'
      ? global.HarmonyNative : null;
  }

  /* ------------------------------- 调用封装 ------------------------------- */
  /* 根因修复 · 双通道返回
 华为开发者文档：javaScriptProxy 的 asyncMethodList 方法「无法获取返回值」，
 JS 侧 .then() 拿到的常是 0 而非 ArkTS return 的 JSON —— 这正是真机
 接续/协作/任务管理器「[0] 原生服务暂不可用」的根因（编辑器 CPU/RAM 走
 runJavaScript 事件推送所以正常）。
 解决：每次调用带 requestId，原生处理完用 runJavaScript 调
 window.__nwBridgeResolve(requestId, json) 把结果推回；这里按 id 配对 Promise。
 同时保留返回值为兼容路径：谁先带合法 envelope 到达谁生效，另一路忽略。 */
  var bridgeSeq = 0;
  var bridgePending = Object.create(null); // requestId -> { resolve, reject, timer, settled }

  function settleBridge (id, text, ns, method) {
    var p = bridgePending[id];
    if (!p || p.settled) return;
    var envelope;
    try { envelope = JSON.parse(text); } catch (e) {
      p.settled = true; clearTimeout(p.timer); delete bridgePending[id];
      p.reject(new Error('桥返回非法响应：' + String(text).slice(0, 120)));
      return;
    }
    // 返回值通道可能给出 0 / 空值（asyncMethodList 无返回值），忽略之，等回调通道
    if (!envelope || typeof envelope !== 'object' || envelope.ok === undefined) return;
    p.settled = true; clearTimeout(p.timer); delete bridgePending[id];
    if (!envelope.ok) {
      var code = envelope.code;
      var msg = envelope.message || ('原生服务错误（' + code + '）');
      p.reject(new Error('[' + code + '] ' + msg));
      return;
    }
    if (!envelope.data) { p.resolve(null); return; }
    try { p.resolve(JSON.parse(envelope.data)); } catch (e) { p.resolve(envelope.data); }
  }

  // 原生 runJavaScript 主通道入口（必须在脚本加载早期挂上）
  global.__nwBridgeResolve = function (id, text) {
    settleBridge(String(id), text, '', '');
  };

  function invokeRaw (nat, ns, method, payload) {
    return new Promise(function (resolve, reject) {
      var id = 'nwbr-' + (++bridgeSeq) + '-' + Date.now();
      var timer = setTimeout(function () {
        var p = bridgePending[id];
        if (p && !p.settled) {
          p.settled = true; delete bridgePending[id];
          p.reject(new Error('[bridge] 原生响应超时：' + ns + '.' + method));
        }
      }, 30000);
      bridgePending[id] = { resolve: resolve, reject: reject, timer: timer, settled: false };
      // 传四个参数（含 requestId）：原生同时兼容数组打包与独立参数两种形态
      Promise.resolve()
        .then(function () { return nat.invoke(ns, method, payload, id); })
        .then(function (text) {
          // 兼容通道：仅当返回值是合法 envelope 时才生效；0/空值忽略，等回调通道
          settleBridge(id, text, ns, method);
        }, function (rejectReason) {
          var p = bridgePending[id];
          if (!p || p.settled) return;
          p.settled = true; clearTimeout(p.timer); delete bridgePending[id];
          var detail = (rejectReason && rejectReason.message) || rejectReason;
          if (!detail || detail === 0 || String(detail).indexOf('[0] 0') >= 0) {
            detail = '原生服务暂不可用（' + ns + '.' + method + '），请稍后重试';
          }
          p.reject(new Error('[bridge] ' + detail));
        });
    });
  }

  /* 等待 native 就绪再真正调用：最多约 2 秒（100 × 20ms）。
 窗口打开等 UI 操作因此不会因注入时序丢失。 */
  function invoke (ns, method, args) {
    var payload = JSON.stringify(args || {});
    return new Promise(function (resolve, reject) {
      var tries = 0;
      function attempt () {
        var nat = getNative();
        if (nat) {
          invokeRaw(nat, ns, method, payload).then(resolve, reject);
        } else if (++tries > 100) {
          reject(new Error('HarmonyNative unavailable: ' + ns + '.' + method));
        } else {
          setTimeout(attempt, 20);
        }
      }
      attempt();
    });
  }

  /* --------------------------- NW.host 服务注册 --------------------------- */
  // 30-host.js 的 register 用 Object.assign 合并同命名空间，因此这里只覆盖
  // 需要原生能力的方法，其余（主题/设置/AI 配置等）保留网页版实现。
  if (host && typeof host.register === 'function') {
    /* 根因修复editor 服务只应由真正的编辑器窗口（gui.html，含 EditorPreload）注册。
 旧实现每个子窗口（项目分析/AI/任务管理器…）都 register('editor') 并 announce，
 导致 remoteServices['editor'] 被最后开的窗口覆盖；项目分析 rpc.call('editor',
 'getProjectCode') 被路由到没有该方法的窗口 → 立即报错 →「无法获取项目数据」。
 任务管理器改走 nativeCall 直连原生，不再依赖这里的 editor 服务。 */
    var isEditorWindow = !!(global.EditorPreload &&
      typeof global.EditorPreload.getInitialFile === 'function' &&
      typeof global.EditorPreload.setChanged === 'function');
    if (isEditorWindow) host.register('editor', {
      // 桌面版 task-manager.js:69-91 用 os.cpus() 差分算 CPU；
      // 鸿蒙版改由 ArkTS PerformanceManager 采样，字段做等价映射。
      getSystemStats: function () {
        return invoke('system', 'getStats', {}).then(function (s) {
          // 同时提供桌面版字段（ramUsedMB/ramTotalMB）与字节字段，
          // task-manager.html 读取 ramUsedMB/ramTotalMB，缺一即显示 NaN。
          if (!s) return {
            cpuPercent: 0, ramUsedMB: 0, ramTotalMB: 0,
            usedMemory: 0, totalMemory: 0, coreCount: 0, threadCount: 0
          };
          var stats = s.system || s;
          var usedMB = stats.memoryUsedMB || 0;
          var totalMB = stats.memoryTotalMB || 0;
          return {
            cpuPercent: stats.cpuPercent || 0,
            ramUsedMB: usedMB,
            ramTotalMB: totalMB,
            usedMemory: usedMB * 1024 * 1024,
            totalMemory: totalMB * 1024 * 1024,
            coreCount: stats.coreCount || 0,
            threadCount: stats.threadCount || 0
          };
        });
      },
      // 角色统计由 VM 事件推送到 ArkTS，再由 native.taskStats 事件回传缓存
      getSpriteStats: function () {
        var totalThreads = 0;
        (cachedTaskStats.sprites || []).forEach(function (s) { totalThreads += s.threads || 0; });
        return Promise.resolve({
          sprites: cachedTaskStats.sprites || [],
          totalThreads: totalThreads
        });
      }
    });

    // 命名空间与 ArkTS 白名单一一对应（ns.method），
    // 30-host.js 的分派是 service[data.m]，因此方法必须扁平注册，不能嵌对象。
    host.register('analysis', {
      begin: function () { return invoke('analysis', 'begin', {}); },
      writeChunk: function (a) { return invoke('analysis', 'writeChunk', a || {}); }
    });
    host.register('fs', {
      openProject: function () { return invoke('fs', 'openProject', {}); },
      saveProject: function (a) { return invoke('fs', 'saveProject', a || {}); },
      saveAs: function (a) { return invoke('fs', 'saveAs', a || {}); },
      listRecent: function () { return invoke('fs', 'listRecent', {}); },
      readAsset: function (a) { return invoke('fs', 'readAsset', a || {}); },
      writeAsset: function (a) { return invoke('fs', 'writeAsset', a || {}); },
      // 扩展编辑器保存后同步候选文件，供原生的接续发送立即找到（否则反复提示保存）
      cacheSendFile: function (a) { return invoke('fs', 'cacheSendFile', a || {}); }
    });
    host.register('system', {
      getStats: function () { return invoke('system', 'getStats', {}); },
      getMemoryInfo: function () { return invoke('system', 'getMemoryInfo', {}); },
      openExternal: function (a) { return invoke('system', 'openExternal', a || {}); }
    });
    host.register('theme', {
      get: function () { return invoke('theme', 'get', {}); },
      set: function (a) { return invoke('theme', 'set', a || {}); },
      /* 把主题选择应用到 HarmonyOS 应用级颜色模式，使 matchMedia 真正跟随系统 */
      applyColorMode: function (a) { return invoke('theme', 'applyColorMode', a || {}); },
      getSystemColor: function () { return invoke('theme', 'getSystemColor', {}); }
    });
    host.register('window', {
      open: function (a) { return invoke('window', 'open', a || {}); },
      close: function (a) { return invoke('window', 'close', a || {}); },
      focus: function (a) { return invoke('window', 'focus', a || {}); },
      setTitle: function (a) { return invoke('window', 'setTitle', a || {}); },
      fullscreen: function (a) { return invoke('window', 'fullscreen', a || {}); }
    });
    host.register('media', {
      enumerateDevices: function () { return invoke('media', 'enumerateDevices', {}); },
      requestPermission: function (a) { return invoke('media', 'requestPermission', a || {}); }
    });
    host.register('perf', {
      setProfile: function (a) { return invoke('perf', 'setProfile', a || {}); },
      getMetrics: function () { return invoke('perf', 'getMetrics', {}); },
      notifyVisibility: function (a) { return invoke('perf', 'notifyVisibility', a || {}); }
    });
    host.register('device', {
      getProfile: function () { return invoke('device', 'getProfile', {}); }
    });
    host.register('package', {
      html: function () { return invoke('package', 'html', {}); },
      zip: function () { return invoke('package', 'zip', {}); }
    });
    // 局域网协作（复刻桌面版内置信令服务器）—— collab-lan.js 经 NW.rpc.call 调用
    host.register('collab', {
      startHost: function (o) { return invoke('collab', 'startHost', o); },
      endHost: function () { return invoke('collab', 'endHost', {}); },
      getInfo: function () { return invoke('collab', 'getInfo', {}); },
      getMembers: function () { return invoke('collab', 'getMembers', {}); },
      getOnlineCount: function () { return invoke('collab', 'getOnlineCount', {}); },
      pushProject: function (o) { return invoke('collab', 'pushProject', o); },
      sendChat: function (o) { return invoke('collab', 'sendChat', o); },
      isRunning: function () { return invoke('collab', 'isRunning', {}); },
      getLocalIP: function () { return invoke('collab', 'getLocalIP', {}); },
      discover: function (o) { return invoke('collab', 'discover', o); },
      join: function (o) { return invoke('collab', 'join', o); },
      leave: function () { return invoke('collab', 'leave', {}); },
      sendProject: function (o) { return invoke('collab', 'sendProject', o); }
    });

    // AI 工作流文档与对话导出（同步上游 的 AI 设置页）
    host.register('ai', {
      pickWorkflowDocsDir: function () { return invoke('ai', 'pickWorkflowDocsDir', {}); },
      saveWorkflowDoc: function (o) { return invoke('ai', 'saveWorkflowDoc', o || {}); },
      exportConversationJsonl: function (o) { return invoke('ai', 'exportConversationJsonl', o || {}); },
      getWorkflowSettings: function () { return invoke('ai', 'getWorkflowSettings', {}); },
      saveWorkflowSettings: function (o) { return invoke('ai', 'saveWorkflowSettings', o || {}); },
      /* AI 模型配置：直连原生 preferences 共享存储。
 各子页面是独立 ArkWeb，localStorage 不互通，跨窗口 RPC discover 又有
 时序竞态，导致「设置里配好模型、AI 里列表为空」。改为像 theme 一样
 读同一份原生存储，彻底消除窗口隔离与时序问题。 */
      getModelConfigs: function () { return invoke('ai', 'getModelConfigs', {}); },
      saveModelConfigs: function (o) { return invoke('ai', 'saveModelConfigs', o || {}); }
    });

    /* 把 desktop 命名空间的 AI 模型配置调用改道到直连原生。
 注意：NW.host 只有 register/has/emit 等有限方法，host.ai 并不存在，
 所以必须直接调用本 IIFE 内的 invoke('ai', ...)，而不是 host.ai.*。
 这样就地覆盖 rpc.call，所有 shim（AI 助手 / 设置页 / 扩展编辑器）零改动。
 其余 desktop.* 方法保持原样走跨窗口 RPC。 */
    /* 扩散模型（生图模型）配置规范化：上游在桌面主进程 ai-model-configs.js 做；
 鸿蒙没有主进程 JS 层，这里在改道层统一规范化后再落原生存储。 */
    var IMAGE_CONFIG_FIELDS = [
      'id', 'name', 'provider', 'model', 'apiKey', 'apiFormat',
      'customEndpoint', 'customModelId', 'enabled'
    ];
    function normalizeImageEndpoint (url) {
      var u = String(url || '').trim();
      if (!u) return u;
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
      u = u.replace(/\/+$/, '');
      if (/\/images\/generations$/i.test(u)) return u;
      return u + '/images/generations';
    }
    function normalizeImageConfig (raw, index) {
      if (!raw || typeof raw !== 'object') return null;
      var cfg = {};
      IMAGE_CONFIG_FIELDS.forEach(function (field) {
        if (raw[field] !== undefined && raw[field] !== null) cfg[field] = raw[field];
      });
      if (typeof cfg.id !== 'string' || !cfg.id) cfg.id = 'imgcfg_' + Date.now() + '_' + (index || 0);
      if (typeof cfg.provider !== 'string' || !cfg.provider) cfg.provider = 'openai';
      if (typeof cfg.name !== 'string') cfg.name = '';
      if (typeof cfg.model !== 'string') cfg.model = '';
      if (typeof cfg.apiKey !== 'string') cfg.apiKey = '';
      cfg.apiFormat = 'openai';
      if (typeof cfg.customEndpoint !== 'string') cfg.customEndpoint = '';
      cfg.customEndpoint = normalizeImageEndpoint(cfg.customEndpoint);
      if (typeof cfg.customModelId !== 'string') cfg.customModelId = '';
      cfg.enabled = typeof cfg.enabled === 'boolean' ? cfg.enabled : true;
      return cfg;
    }
    if (rpc && typeof rpc.call === 'function') {
      var origRpcCall = rpc.call.bind(rpc);
      rpc.call = function (ns, method, args, timeout) {
        if (ns === 'desktop' && (method === 'getAiModelConfigs' || method === 'saveAiModelConfigs')) {
          var nativeMethod = method === 'getAiModelConfigs' ? 'getModelConfigs' : 'saveModelConfigs';
          var payload = (args && args[0]) || {};
          if (method === 'saveAiModelConfigs' && Array.isArray(payload.imageConfigs)) {
            var normalized = [];
            payload.imageConfigs.forEach(function (raw, idx) {
              var cfg = normalizeImageConfig(raw, idx);
              if (cfg) normalized.push(cfg);
            });
            payload = Object.assign({}, payload, { imageConfigs: normalized });
          }
          return invoke('ai', nativeMethod, payload).catch(function () {
            // 原生不可用时回退到原 RPC（网页版行为 / 兜底）
            return origRpcCall(ns, method, args, timeout);
          });
        }
        return origRpcCall(ns, method, args, timeout);
      };
    }

    // ArkTS 通过 NWHost.emit 推事件；包装一层让顶层页面自身也能收到（BroadcastChannel 不会自发自收）
    var originalEmit = host.emit;
    host.emit = function (ns, name, data, except) {
      originalEmit.call(host, ns, name, data, except);
      if (rpc && typeof rpc.emit === 'function') rpc.emit(ns, name, data);
    };
  }

  /* --------------------- File System Access API polyfill --------------------- */
  // ArkWeb 不提供 showOpenFilePicker / showSaveFilePicker；
  // 网页版 editor/misc/image-editor 等 shim 依赖它们，这里透明转接到 ArkTS 文件桥。
  function base64ToBytes (b64) {
    var raw = global.atob(b64);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  function bytesToBase64 (bytes) {
    var chunk = 0x8000;
    var parts = [];
    for (var i = 0; i < bytes.length; i += chunk) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
    }
    return global.btoa(parts.join(''));
  }

  function abortError () {
    var e = new Error('用户取消');
    e.name = 'AbortError';
    return e;
  }

  /* ── SOLO 工程持久化（sb3 base64 分块写应用资产目录）──
     重启后内存 sb3Cache 清空是「工程文件已失效，请重新选择工程」的根因；
     sb3 按 1MB 原始字节分块存 assets/solo/ 分片文件，最后写 meta 作为完成
     标记（半写状态不会被读取）。每块 b64 后约 1.33MB，低于桥 2MB 参数硬限。 */
  function soloPersistKey (name) {
    var clean = String(name || 'project').replace(/[\\/]/g, '_').slice(0, 80);
    return 'solo/sb3-' + encodeURIComponent(clean);
  }

  function strToB64 (text) {
    return bytesToBase64(new TextEncoder().encode(String(text)));
  }

  function b64ToStr (b64) {
    try { return new TextDecoder().decode(base64ToBytes(b64)); } catch (e) { return ''; }
  }

  // 串行互斥队列：并发持久化共享原子写的 .tmp 文件会互相覆盖，串行后绝不错位
  var soloPersistChain = Promise.resolve();

  function writeSoloPersistInternal (name, b64) {
    var key = soloPersistKey(name);
    var CHUNK = 1000000;
    var total = Math.ceil(b64.length / CHUNK);
    if (total <= 0) return Promise.resolve(false);
    var i = 0;
    var step = function () {
      if (i >= total) {
        return invoke('fs', 'writeAsset', {
          name: key + '.meta',
          data: strToB64(JSON.stringify({ parts: total, size: b64.length }))
        }).then(function () { return true; }).catch(function () { return false; });
      }
      var piece = b64.substring(i * CHUNK, i * CHUNK + CHUNK);
      return invoke('fs', 'writeAsset', { name: key + '.p' + i, data: piece }).then(function () {
        i++;
        return step();
      }).catch(function () { return false; });
    };
    return step();
  }

  function persistSoloSb3 (name, b64) {
    var run = soloPersistChain.then(function () { return writeSoloPersistInternal(name, b64); });
    soloPersistChain = run.catch(function () { return false; });
    return run.catch(function () { return false; });
  }

  function loadPersistedSoloSb3 (name) {
    var key = soloPersistKey(name);
    return invoke('fs', 'readAsset', { name: key + '.meta' }).then(function (res) {
      var meta = null;
      try { meta = JSON.parse(b64ToStr((res && res.data) || '')); } catch (e) { meta = null; }
      if (!meta || !meta.parts || meta.parts <= 0 || meta.parts > 4096 || !(meta.size > 0)) return '';
      var parts = [];
      var i = 0;
      var step = function () {
        if (i >= meta.parts) {
          var joined = parts.join('');
          // 严格校验：拼接长度必须等于 meta.size 且开头是 zip 魔数（PK）——坏分片绝不喂给 vm.loadProject
          if (joined.length !== meta.size) return '';
          try {
            var head = base64ToBytes(joined.slice(0, 64));
            if (head[0] !== 0x50 || head[1] !== 0x4B) return '';
          } catch (e) { return ''; }
          return joined;
        }
        return invoke('fs', 'readAsset', { name: key + '.p' + i }).then(function (piece) {
          parts.push((piece && piece.data) || '');
          i++;
          return step();
        }).catch(function () { return ''; });
      };
      return step();
    }).catch(function () { return ''; });
  }

  function asBytes (data) {
    if (typeof data === 'string') return Promise.resolve(new TextEncoder().encode(data));
    if (data instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(data));
    if (data && data.buffer instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength !== undefined ? data.byteLength : data.buffer.byteLength));
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      return data.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
    }
    return Promise.resolve(new Uint8Array(0));
  }

  if (!global.showOpenFilePicker) {
    global.showOpenFilePicker = function (options) {
      return invoke('fs', 'openProject', {}).then(function (result) {
        if (!result || result.cancelled) throw abortError();
        var bytes = base64ToBytes(result.data);
        var file = new File([bytes], result.name);
        return [{
          name: result.name,
          getFile: function () { return Promise.resolve(file); },
          createWritable: function () { return makeNativeWritableFromHandle(result.name, ''); }
        }];
      });
    };
  }

  /* 保存链路重写原先 makeWritable.close() 把整份 sb3 拼成一个 base64
 字符串调 fs.saveAs：① 原生 argsJson >2MB 直接拒（payload exceeds 2MB chunk limit）；
 ② 原生拿到 file://docs 授权 URI 后往 URI 后拼 .tmp 再 renameSync，SAF 越权必失败。
 现改为：另存为先用 fs.pickSaveUri 弹原生保存框拿到授权 URI（取消抛 AbortError），
 写入时按 1MB 二进制分片经桥写入原生暂存文件，close() 流式拷贝到授权 URI 并同步
 一份沙箱副本供「接续」发送。普通保存（uri=''）直接落沙箱 projects 目录。 */
  global.__nwCreateNativeWritable = function (name, uri) {
    var session = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    var offset = 0;
    var CHUNK_BYTES = 1024 * 1024; // 1MB 二进制 -> base64 ~1.4MB，安全低于 2MB 桥上限
    var ready = invoke('fs', 'saveChunkBegin', { session: session });

    function writeOneSlice(bytes, start) {
      var sub = bytes.subarray(start, Math.min(start + CHUNK_BYTES, bytes.length));
      var b64 = bytesToBase64(sub);
      var curOffset = offset;
      offset += sub.length;
      return invoke('fs', 'saveChunkWrite', { session: session, offset: curOffset, data: b64 });
    }

    return ready.then(function () {
      return {
        write: function (data) {
          return asBytes(data).then(function (bytes) {
            var p = Promise.resolve();
            for (var i = 0; i < bytes.length; i += CHUNK_BYTES) {
              p = (function (pos) {
                return p.then(function () { return writeOneSlice(bytes, pos); });
              })(i);
            }
            return p;
          });
        },
        close: function () {
          return invoke('fs', 'saveCommit', { session: session, name: name, uri: uri || '' }).then(function (r) {
            global.__NW_DIRTY = false;
            return r || { saved: true };
          });
        },
        abort: function () {
          return invoke('fs', 'saveChunkAbort', { session: session }).catch(function () {});
        }
      };
    });
  };

  function makeNativeWritableFromHandle(name, uri) {
    return global.__nwCreateNativeWritable(name, uri);
  }

  function makeWritable(name, initialBytes) {
    // 保留给兼容入口：initialBytes 不预置（可写流语义应为覆盖而非追加）
    return makeNativeWritableFromHandle(name, '');
  }

  /* 覆盖全局 showSaveFilePicker：GUI（desktop-hoc）defaultProps 直接绑定的是
 window.showSaveFilePicker 而非 EditorPreload.showSaveFilePicker，必须统一走这里。 */
  global.showSaveFilePicker = function (options) {
    var suggested = options && options.suggestedName ? String(options.suggestedName) : 'project.sb3';
    return invoke('fs', 'pickSaveUri', { name: suggested }).then(function (picked) {
      if (!picked || picked.cancelled || !picked.uri) throw abortError();
      var realName = picked.name || suggested;
      return {
        name: realName,
        uri: picked.uri,
        createWritable: function () { return makeNativeWritableFromHandle(realName, picked.uri); }
      };
    });
  };

  /* ------------------- 平板端返回条：颜色跟随当页顶部 ------------------- */
  /* 页面加载与主题切换后，把视口顶部实际渲染的背景色上报给原生，
 由原生把应用内返回条染成同一颜色，与页面视觉无缝衔接。 */
  (function installTopColorReporter () {
    /* 顶部栏取色要点（真机反馈「全黑」的修复）：
 1) 不能只在 y=2 单点取样——沉浸式下 y=2 常落在透明层/系统手势区，
 向上遍历得到的 body 往往是深色底 → 返回条全黑；
 2) 沿视口顶部多条水平线密集采样，收集所有祖先链上的实心背景色；
 3) 排除近黑/纯黑（返回条要跟随「工具栏颜色」而不是页面底色），
 优先取出现次数最多、且有一定亮度的颜色；
 4) 实在没有亮色时退回 CSS 主题变量，最后才用中性灰兜底，绝不回传纯黑。 */
    function parseRgb (text) {
      var m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)$/.exec(text || '');
      if (m && Number(m[4] === undefined ? 1 : m[4]) > 0.25) {
        return [Number(m[1]), Number(m[2]), Number(m[3])];
      }
      var hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(text || '');
      if (hex) {
        var h = hex[1];
        if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
        var r = parseInt(h.substring(0, 2), 16);
        var g = parseInt(h.substring(2, 4), 16);
        var b = parseInt(h.substring(4, 6), 16);
        if (h.length === 8 && parseInt(h.substring(6, 8), 16) < 64) return null;
        return [r, g, b];
      }
      return null;
    }
    function luminance (rgb) {
      return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
    }
    function toCss (rgb) {
      return 'rgb(' + Math.round(rgb[0]) + ', ' + Math.round(rgb[1]) + ', ' + Math.round(rgb[2]) + ')';
    }
    function collectFromNode (node, counts) {
      for (var depth = 0; node && depth < 8; depth++) {
        try {
          var rgb = parseRgb(global.getComputedStyle(node).backgroundColor);
          if (rgb) {
            var key = Math.round(rgb[0]) + ',' + Math.round(rgb[1]) + ',' + Math.round(rgb[2]);
            counts[key] = counts[key] || { rgb: rgb, n: 0 };
            counts[key].n++;
          }
        } catch (e) { /* 节点已卸载 */ }
        node = node.parentElement;
      }
    }
    /* 顶栏颜色按用户明确要求：跟随主题，深色=纯黑，浅色=纯白。
 不再做 Web 多点采样（采样会取到工具栏中间色、半透明像素或深层节点，
 导致平板返回条颜色错乱）。主题判定与 nw-core.js util.resolveTheme 一致：
 先读 tw:theme 设置 → html[data-theme] → 系统 prefers-color-scheme。 */
    function isLightTheme () {
      try {
        var raw = global.localStorage ? global.localStorage.getItem('tw:theme') : null;
        if (raw === 'light' || raw === 'dark') return raw === 'light';
        if (raw) {
          try {
            var parsed = JSON.parse(raw);
            if (parsed && (parsed.gui === 'light' || parsed.gui === 'dark')) return parsed.gui === 'light';
          } catch (e) { /* 非 JSON 忽略 */ }
        }
        if (global.document && global.document.documentElement) {
          var attr = global.document.documentElement.getAttribute('data-theme');
          if (attr === 'light') return true;
          if (attr === 'dark') return false;
        }
        if (global.matchMedia) return !global.matchMedia('(prefers-color-scheme: dark)').matches;
      } catch (e) { /* 判定失败按深色兜底 */ }
      return false;
    }
    function pickTopColor () {
      return isLightTheme() ? '#FFFFFF' : '#000000';
    }
    function windowKey () {
      var m = String(global.location.hash || '').match(/nwwin=([^&]+)/);
      return m !== null ? decodeURIComponent(m[1]) : '';
    }
    var lastReport = '';
    function reportTopColor () {
      var key = windowKey();
      if (!key) return;
      var color = pickTopColor();
      if (!color || color === lastReport) return;
      lastReport = color;
      invoke('window', 'topColor', { key: key, color: color }).catch(function () { /* 原生未就绪 */ });
    }
    function scheduleReport () {
      setTimeout(reportTopColor, 60);
      setTimeout(reportTopColor, 900);
    }
    if (global.document) {
      if (global.document.readyState === 'complete') scheduleReport();
      else global.addEventListener('load', scheduleReport);
      // 主题/暗色切换等 html 属性与 class 变化时重报
      try {
        new MutationObserver(scheduleReport).observe(global.document.documentElement, {
          attributes: true, attributeFilter: ['class', 'data-nw-ui', 'data-theme', 'style']
        });
      } catch (e) { /* 观察器不可用则仅靠 load 时机 */ }
    }
  })();

  /* ------------------- 平板端返回确认：未保存更改标记 ------------------- */
  /* 未保存状态必须来自「内容真的被改过」，不能用“点过/输入过”这类粗粒度 DOM 事件：
 Scratch 编辑器界面几乎全是 SVG，任何点击都会触发 pointerdown；图片编辑器画布
 平移/缩放同样触发 pointerdown —— 旧实现因此无论是否修改都弹保存确认框。
 现在按页面提供权威信号：
 - Scratch 编辑器：EditorPreload.setChanged（GUI 的 projectChanged 信号）；
 - 扩展编辑器 / 图片编辑器：页面内 __NW_PAGE_HAS_UNSAVED() 读取真实脏标记；
 - __NW_DIRTY 仅作为旧页面/兜底标记保留。保存成功由各自流程清除。 */
  (function installDirtyGuard () {
    if (!global.__NW_DIRTY) global.__NW_DIRTY = false;

    /* 原生退出确认读取的统一入口。 */
    global.__NW_HAS_UNSAVED = function () {
      try {
        if (typeof global.__NW_PAGE_HAS_UNSAVED === 'function') {
          return global.__NW_PAGE_HAS_UNSAVED() === true;
        }
      } catch (e) { /* 页面判定异常时回退到通用标记 */ }
      return global.__NW_DIRTY === true;
    };

    /* SOLO 任务运行状态（由 ai-assistant.html 覆盖为真实 isLoading/abortController） */
    if (typeof global.__NW_AI_TASK_RUNNING !== 'function') {
      global.__NW_AI_TASK_RUNNING = function () { return false; };
    }

    /* 退出确认的「保存并返回」：
 - 图片编辑器 / 扩展编辑器提供 __NW_PAGE_SAVE_AND_RETURN()，返回 Promise：
 真正保存落盘后 resolve(true) 才关闭窗口；取消/失败 resolve(false) 保留页面。
 - Scratch 编辑器重做：直接用 GUI 暴露的 window.vm.saveProjectSb3()
 生成 sb3 字节，经原生 fs.saveAs 落盘（DocumentViewPicker 弹出保存位置选择），
 保存成功后才 global.close() 关闭本窗口；用户取消选择器则保留页面，不丢代码。 */
    global.__NW_SAVE_AND_RETURN = function () {
      if (typeof global.__NW_PAGE_SAVE_AND_RETURN === 'function') {
        Promise.resolve()
          .then(function () { return global.__NW_PAGE_SAVE_AND_RETURN(); })
          .then(function (saved) {
            if (saved === true) {
              global.__NW_DIRTY = false;
              try { global.close && global.close(); } catch (e) { /* no-op */ }
            }
          })
          .catch(function () { /* 保存失败/取消：保留页面，绝不丢内容 */ });
        return;
      }
      var vm = global.vm;
      if (!vm || typeof vm.saveProjectSb3 !== 'function') {
        return; // 无保存能力时保留页面，避免误关丢失内容
      }
      var projectName = 'project.sb3';
      try {
        var title = String(global.document.title || '');
        if (title && title !== 'NeoWarp' && /\S/.test(title)) {
          projectName = title.split(/[\/\\]/).pop().replace(/[\\/:*?"<>|]/g, '_') || 'project.sb3';
          if (!/\.sb3$/i.test(projectName)) projectName += '.sb3';
        }
      } catch (e) { /* 用默认名 */ }

      Promise.resolve()
        .then(function () { return vm.saveProjectSb3(); })
        .then(function (blob) {
          if (blob && typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
          if (blob && blob.buffer instanceof ArrayBuffer) return blob.buffer;
          throw new Error('无法读取项目数据');
        })
        .then(function (buf) {
          var bytes = new Uint8Array(buf);
          return invoke('fs', 'pickSaveUri', { name: projectName }).then(function (picked) {
            if (!picked || picked.cancelled || !picked.uri) return { cancelled: true };
            return global.__nwCreateNativeWritable(picked.name || projectName, picked.uri).then(function (w) {
              return w.write(bytes).then(function () { return w.close(); });
            });
          });
        })
        .then(function (r) {
          if (r && r.cancelled) return; // 用户取消：保留页面
          global.__NW_DIRTY = false;
          // 保存真正落盘后才关闭窗口（带 #nwwin key 时精确关闭）
          try { global.close && global.close(); } catch (e) { /* no-op */ }
        })
        .catch(function () { /* 保存失败：保留页面，绝不丢代码 */ });
    };
  })();


  /* --------------------------- 在线状态语义修正 --------------------------- */
  /* ArkWeb 无 INTERNET 权限，navigator.onLine 可能恒为 false，导致 GUI 误判为
 "离线"并禁用本地功能、弹出离线提示。本应用所有资源均内置于 rawfile，
 本地功能与在线与否无关；统一报告在线，避免误判（issue 1/2）。 */
  try {
    if (global.navigator) {
      Object.defineProperty(global.navigator, 'onLine', {
        configurable: true,
        get: function () { return true; }
      });
    }  } catch (e) { /* 只读实现下忽略 */ }

  /* --------------------------- 离线强保证（渲染层） --------------------------- */
  // 1) Service Worker 在 file/resource 下不可用，且缓存职责已由原生拦截层承担
  if (global.navigator && global.navigator.serviceWorker) {
    try {
      Object.defineProperty(global.navigator.serviceWorker, 'register', {
        configurable: true,
        value: function () { return Promise.resolve({ scope: '.', active: null }); }
      });
    } catch (e) { /* 只读实现下忽略 */ }
  }

  // 2) 网络策略：素材/扩展域名仍由原生拦截层映射到内置 rawfile，
  // 保持项目/扩展离线可用；其余 http(s) 请求（AI 助手自定义端点如
  // api.sy1.top/v1/models、用户配置的服务等）放行到原生层真实出网。
  // 旧实现把白名单外请求一律 Promise.reject，导致 AI 助手完全不可用。
  var originalFetch = global.fetch ? global.fetch.bind(global) : null;
  global.fetch = function (input, init) {
    if (originalFetch) return originalFetch(input, init);
    return Promise.reject(new Error('fetch unavailable'));
  };

  /* ------------------------------ 事件订阅 ------------------------------ */
  if (rpc && typeof rpc.on === 'function') {
    rpc.on('device', 'profile', function (profile) {
      currentProfile = profile;
      var form = profile && profile.form;
      try {
        global.document.documentElement.setAttribute('data-nw-device-form', String(form));
        global.document.documentElement.setAttribute('data-nw-columns',
          String(profile && profile.columns ? profile.columns : (form >= 5 ? 3 : 2)));
      } catch (e) { /* 文档未就绪 */ }
      if (typeof global.CustomEvent === 'function') {
        global.dispatchEvent(new CustomEvent('neowarp:device', { detail: profile }));
      }
    });

    rpc.on('desktop', 'theme', function (payload) {
      if (payload && payload.theme) {
        try { global.localStorage.setItem('tw:theme', payload.theme); } catch (e) { /* no-op */ }
      }
      // 系统深浅色变化：刷新系统色缓存并立即重应用主题（跟随系统模式生效）
      if (payload && payload.systemTheme) {
        try { global.localStorage.setItem('tw:system-color', payload.systemTheme); } catch (e) { /* no-op */ }
        if (global.NW && typeof global.NW.applyThemeToDocument === 'function') {
          var raw = null;
          try { raw = global.localStorage.getItem('tw:theme'); } catch (e2) { /* no-op */ }
          if (!raw || raw === 'system') global.NW.applyThemeToDocument(payload.systemTheme);
        }
      }
    });

    /* 启动时用鸿蒙 API 读取系统真实深浅色写入缓存，供 resolveTheme 在
 「跟随系统」模式使用；getSystemColor 走原生 context.config.colorMode。 */
    function syncSystemColor () {
      var themeSvc = null;
      if (global.NW && global.NW.host) {
        themeSvc = global.NW.host.theme || (typeof global.NW.host.getService === 'function' ? global.NW.host.getService('theme') : null);
      }
      if (!themeSvc || typeof themeSvc.getSystemColor !== 'function') return;
      themeSvc.getSystemColor().then(function (r) {
        var theme = r && r.theme ? r.theme : null;
        if (theme !== 'light' && theme !== 'dark') return;
        try { global.localStorage.setItem('tw:system-color', theme); } catch (e) { /* no-op */ }
        var raw = null;
        try { raw = global.localStorage.getItem('tw:theme'); } catch (e2) { /* no-op */ }
        if ((!raw || raw === 'system') && global.NW && typeof global.NW.applyThemeToDocument === 'function') {
          global.NW.applyThemeToDocument(theme);
        }
      }).catch(function () { /* 原生未就绪，matchMedia 兜底 */ });
    }
    syncSystemColor();

    rpc.on('native', 'taskStats', function (stats) {
      if (!stats) return;
      cachedTaskStats = {
        system: stats.system || null,
        sprites: stats.sprites || []
      };
    });

    rpc.on('native', 'visibility', function (payload) {
      if (typeof global.CustomEvent === 'function') {
        global.dispatchEvent(new CustomEvent('neowarp:visibility', { detail: payload }));
      }
      // 后台挂起 VM 渲染循环，前台恢复（性能调度）
      if (global.NWVM && typeof global.NWVM.setVisibility === 'function') {
        global.NWVM.setVisibility(!!(payload && payload.visible));
      }
    });

    rpc.on('native', 'openUri', function (payload) {
      if (payload && payload.uri && typeof global.CustomEvent === 'function') {
        global.dispatchEvent(new CustomEvent('neowarp:openUri', { detail: payload }));
      }
    });
  }

  /* ================ 真实系统窗口（替代页内 iframe 浮层 / 新标签页） ================ */
  /* Windows 版每个功能都是独立的 BrowserWindow；HarmonyOS 上由 ArkTS
 createSubWindow 承载，窗口内仍是同一份离线页面，界面完全一致。 */
  var ROUTES = NW.routes || {};
  var winSeq = 0;
  var handles = Object.create(null);
  // 所有窗口共享的窗口存在性表（由原生广播同步，跨 ArkWeb 实例一致）
  var windowStates = Object.create(null);

  /** 任意形式的站内 URL → rawfile 相对路径。keepQuery=true 时保留查询串（用于带参数打开编辑器） */
  function toRelativeUrl (u, keepQuery) {
    var v = String(u || '');
    var m = v.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\/(.*)$/i);
    if (m) v = m[1];
    var i = v.indexOf('neowarp/');
    if (i >= 0) v = v.substring(i + 'neowarp/'.length);
    v = v.replace(/^(\.\.\/)+/, '').replace(/^\.\//, '').replace(/^\/+/, '');
    if (keepQuery) {
      return v.split('#')[0] || 'index.html';
    }
    return v.split('?')[0].split('#')[0] || 'index.html';
  }

  function routeKeyForUrl (url) {
    var rel = toRelativeUrl(url);
    var keys = Object.keys(ROUTES);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (ROUTES[k] && toRelativeUrl(ROUTES[k].url) === rel) return k;
    }
    return '';
  }

  function defaultTitle (key) {
    var r = ROUTES[key];
    return (r && r.title) || key;
  }

  /** 兼容 NWWindow.open 的对象参数与旧代码的字符串 key */
  function normalizeWindow (input) {
    var o;
    if (typeof input === 'string') {
      var route = ROUTES[input] || {};
      o = {
        key: input,
        title: route.title || input,
        url: route.url || (input + '/index.html'),
        width: route.width || 980,
        height: route.height || 700
      };
    } else {
      o = input || {};
    }
    var key = o.key || routeKeyForUrl(o.url) || ('nw-win-' + (++winSeq));
    var fallback = ROUTES[key] || {};
    return {
      key: key,
      title: o.title || defaultTitle(key),
      url: toRelativeUrl(o.url || fallback.url || 'index.html', true),
      width: o.width || fallback.width || 980,
      height: o.height || fallback.height || 700
    };
  }

  function makeHandle (o) {
    return {
      key: o.key,
      title: o.title,
      url: o.url,
      close: function () { nativeWindowApi.close(o.key); },
      focus: function () { nativeWindowApi.focus(o.key); },
      minimize: function () { /* 由系统窗口管理 */ },
      restore: function () { nativeWindowApi.focus(o.key); },
      toggleMaximize: function () { /* 由系统窗口管理 */ },
      isMinimized: function () { return false; },
      isMaximized: function () { return false; },
      setTitle: function (next) {
        o.title = next;
        invoke('window', 'setTitle', { key: o.key, title: next }).catch(function () {});
      }
    };
  }

  var nativeWindowApi = {
    /* 根因修复旧实现用本页内存表 handles[key] 做“已开则只 focus”短路：
 子页面盖住主页时，原生关闭广播可能被后台 ArkWeb 节流/丢弃，主页 handles['editor']
 残留 → 再点协作只发 focus（原生页面栈里已无此页，focus 什么都不做）→ 点不进去。
 改为每次打开都交给原生：原生按页面栈/窗口表判断是新建、更新 URL 重载还是置顶。 */
    open: function (options) {
      var o = normalizeWindow(options);
      handles[o.key] = makeHandle(o);
      windowStates[o.key] = true;
      invoke('window', 'open', {
        key: o.key, title: o.title, url: o.url,
        width: o.width, height: o.height
      }).catch(function () { delete handles[o.key]; });
      return handles[o.key];
    },
    close: function (key) {
      delete handles[key];
      delete windowStates[key];
      invoke('window', 'close', { key: key }).catch(function () {});
      return true;
    },
    focus: function (key) {
      invoke('window', 'focus', { key: key }).catch(function () {});
      return !!handles[key];
    },
    has: function (key) { return !!handles[key] || !!windowStates[key]; },
    get: function (key) { return handles[key] || null; },
    closeByFrame: function () {
      // 独立窗口没有 iframe frameWindow；关闭请求落到自己所在的真实窗口
      var key = currentWindowKey();
      if (key) nativeWindowApi.close(key);
      return !!key;
    },
    closeAll: function () {
      Object.keys(handles).forEach(function (k) { nativeWindowApi.close(k); });
    },
    count: function () { return Object.keys(handles).length; }
  };

  // 覆盖 40-window-manager.js 的页内浮层实现
  global.NWWindow = nativeWindowApi;
  NW.window = nativeWindowApi;

  /** 受信任外链白名单：交给系统浏览器打开，不加载进本离线 ArkWeb */
  function openExternal (url) {
    invoke('system', 'openExternal', { url: url }).catch(function () {});
  }
  var TRUSTED_EXTERNAL = /^https?:\/\/(github\.com|www\.github\.com|shiyuan-318\.github\.io|neowarp\.org|scratch\.mit\.edu|turbowarp\.org)($|\/)/i;

  /* 36-app-windows.js 里 newTab 路由走 window.open；这里统一转成真实子窗口。
 返回 truthy，避免其 "弹窗被拦截" 分支把当前窗口整页跳转。 */
  var originalOpen = global.open;
  global.open = function (url, target, features) {
    var raw = String(url || '');
    var external = /^https?:\/\//i.test(raw) && raw.indexOf(global.location.origin) !== 0;
    if (external) {
      if (TRUSTED_EXTERNAL.test(raw)) openExternal(raw);
      return null;   // 不进入本窗口，避免离线 ArkWeb 尝试加载外站
    }
    var rel = toRelativeUrl(raw);
    var key = routeKeyForUrl(rel);
    var route = key ? (ROUTES[key] || {}) : {};
    nativeWindowApi.open({
      key: key || ('nw-tab-' + (++winSeq)),
      title: key ? defaultTitle(key) : rel,
      url: rel,
      width: route.width || 980,
      height: route.height || 700
    });
    return {};
  };

  /* -------- 主页/编辑器所有功能入口统一走「独立 OS 子窗口」--------
 不经过 nw-core.js 的 openRoute：它先试 window.open，失败就退回
 location.href 整页跳转（这正是「点 SOLO 当前页变成 SOLO」的根因）。
 Windows 版每个功能都是独立 BrowserWindow，这里等价实现：无论任何
 情况都弹真实子窗口，绝不改变当前页。home.js 调用 NW.openRoute，
 故覆盖本方法即可拦截主页 SOLO / 编辑器 / 扩展 / 图片 / 设置等全部入口。 */
  function openRouteAsWindow (key, options) {
    var route = ROUTES[key];
    if (!route) return null;
    var merged = Object.assign({}, route, options || {});
    var rawUrl = merged.url || route.url;
    if (merged.query) {
      rawUrl += (rawUrl.indexOf('?') >= 0 ? '&' : '?') + merged.query;
    }
    var rel = toRelativeUrl(rawUrl, true);
    var keyForWin = key || routeKeyForUrl(rel) || ('nw-route-' + (++winSeq));
    var handle = nativeWindowApi.open({
      key: keyForWin,
      title: merged.title || defaultTitle(key),
      url: rel,
      width: merged.width || 980,
      height: merged.height || 700
    });
    return { key: keyForWin, newTab: true, tab: {}, window: handle };
  }
  NW.openRoute = openRouteAsWindow;
  global.NWOpenRoute = openRouteAsWindow;
  if (NW.host) {
    NW.host.register('desktop', {
      openWindow: function (k, o) { return !!openRouteAsWindow(k, o); },
      openDesktopSettings: function () { return !!openRouteAsWindow('desktop-settings'); },
      openExtensionEditor: function () { return !!openRouteAsWindow('extension-editor'); },
      openImageEditor: function () { return !!openRouteAsWindow('image-editor'); },
      openAI: function () { return !!openRouteAsWindow('ai-assistant'); },
      openEditor: function () { return !!openRouteAsWindow('editor'); },
      // AI 工作流设置（Plan/Spec/Goal 文档目录）：同一份原生 preferences 共享
      getWorkflowSettings: function () { return invoke('ai', 'getWorkflowSettings', {}); },
      saveWorkflowSettings: function (o) { return invoke('ai', 'saveWorkflowSettings', o || {}); }
    });
  }

  /** 子窗口页面从 fragment 里取自己的 key，便于 window.close() 精确关闭 */
  function currentWindowKey () {
    try {
      var m = global.location.hash.match(/nwwin=([^&]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }

  global.close = function () {
    var key = currentWindowKey();
    if (key) invoke('window', 'close', { key: key }).catch(function () {});
  };

  /* --------------- 跨窗口 RPC：把 BroadcastChannel 镜像到原生总线 --------------- */
  /* 各子窗口是独立 ArkWeb 实例，BroadcastChannel 不互通；由 ArkTS 转发，
 等价 Windows 版主进程在多个 BrowserWindow 之间代理 IPC。 */
  function installBus () {
    var rpc = NW.rpc;
    if (!rpc || typeof rpc.initChannel !== 'function') return;
    var ch = rpc.initChannel();
    if (!ch || typeof ch.postMessage !== 'function' || ch.__nwMirrored) return;
    var origPost = ch.postMessage.bind(ch);
    ch.postMessage = function (data) {
      var result = origPost(data);
      invoke('bus', 'publish', { data: JSON.stringify(data) }).catch(function () {});
      return result;
    };
    ch.__nwMirrored = true;
    // 镜像建立后主动探路一次：其它窗口会经原生总线回 announce，
    // 让依赖 rpc.isAvailable() 的 shim 不必等到首次调用才发现远端服务。
    global.setTimeout(function () {
      try { rpc.channelPost({ t: 'discover' }); } catch (e) { /* no-op */ }
    }, 0);
  }

  /** 原生转发过来的消息，重新喂回 10-rpc.js / 30-host.js 的通道监听器 */
  function onBusMessage (data) {
    var rpc = NW.rpc;
    if (!rpc || typeof rpc.initChannel !== 'function') return;
    var ch = rpc.initChannel();
    if (!ch || typeof ch.dispatchEvent !== 'function') return;
    try {
      ch.dispatchEvent(new MessageEvent('message', { data: data }));
    } catch (e) { /* 消息格式异常时忽略 */ }
  }

  /** 原生广播的窗口存在性变化，所有窗口据此保持一致 */
  function onWindowState (key, exists) {
    if (exists) {
      windowStates[key] = true;
    } else {
      delete windowStates[key];
      delete handles[key];
    }
  }

  function onWindowClosed (key) {
    onWindowState(key, false);
  }

  /* ------------------------------ 对外接口 ------------------------------ */
  global.NWHarmony = {
    available: true,
    invoke: invoke,
    profile: function () { return currentProfile; },
    taskStats: function () { return cachedTaskStats; },
    onBusMessage: onBusMessage,
    onWindowClosed: onWindowClosed,
    onWindowState: onWindowState,
    /* AI 任务运行状态广播：页面可直接覆盖此回调接收即时通知 */
    onAiTaskRunning: function () {},
    openWindow: function (key, options) { return nativeWindowApi.open(options || key); },
    // VM 侧调用：把角色统计推给 ArkTS task-manager 面板
    reportSpriteStats: function (sprites) {
      cachedTaskStats.sprites = sprites || [];
      if (typeof global.CustomEvent === 'function') {
        global.dispatchEvent(new CustomEvent('neowarp:spriteStats', { detail: sprites }));
      }
    }
  };

  installBus();
  // 通道镜像安装完成后再广播一次服务清单：nw-core / shims 加载阶段的 announce
  // 发生在镜像之前，只能到达本 WebView 内部的 BroadcastChannel，其它窗口收不到。
  if (host && typeof host.announce === 'function') {
    try { host.announce(); } catch (e) { /* no-op */ }
  }

  /* -------- AI 模型配置：覆盖各 Preload 方法，直连原生共享 preferences --------
 AI 助手 / 设置页 / 扩展编辑器是独立 ArkWeb 子窗口，localStorage 不互通，
 且 RPC discover 有 ~250ms 时序竞态（isAvailable() 此刻为 false 会直接
 返回空 fallback），导致「设置里配好模型，AI 里列表为空」。
 这里在 shim 之后加载，直接把这些方法替换为读同一份原生存储（同 theme）。 */
  (function patchAiModelConfigs () {
    // NW.host 没有 ai 属性（register 只写入闭包 services），必须直接调用本 IIFE 的 invoke。
    var EMPTY = { configs: [], activeId: null, initialized: true };

    function nativeGet () { return invoke('ai', 'getModelConfigs', {}); }
    function nativeSave (payload) { return invoke('ai', 'saveModelConfigs', payload || {}); }

    function attach (objName, getKey, saveKey) {
      var obj = global[objName];
      if (!obj) return;
      if (getKey && typeof obj[getKey] === 'function') {
        obj[getKey] = function () {
          return nativeGet().then(function (result) {
            // 迁移兼容：原生共享存储为空但本窗口 localStorage 有历史配置时，
            // 上移到原生（否则老用户升级后仍看到空列表）
            var configs = (result && result.configs) || [];
            if (!configs.length && NW.storage && typeof NW.storage.getAiModelConfigs === 'function') {
              try {
                var localData = NW.storage.getAiModelConfigs();
                if (localData && (localData.configs || []).length) {
                  return nativeSave(localData).then(function (saved) {
                    return saved && saved.configs && saved.configs.length ? saved : result;
                  }).catch(function () { return result; });
                }
              } catch (_e) { /* 忽略，走原生结果 */ }
            }
            return result;
          }).catch(function () { return EMPTY; });
        };
      }
      if (saveKey && typeof obj[saveKey] === 'function') {
        obj[saveKey] = function (payload) {
          return nativeSave(payload).then(function (result) {
            // 本窗口 listener 同步刷新
            try {
              if (NW.storage && typeof NW.storage.emitAiConfigsChanged === 'function') {
                NW.storage.emitAiConfigsChanged(result);
              }
            } catch (_e) { /* no-op */ }
            // 广播给其它窗口，让 AI 助手的设置变更监听实时刷新（host.emit 已包装为同时走 bus）
            try {
              if (host && typeof host.emit === 'function') host.emit('desktop', 'aiModelConfigs', result);
            } catch (_e) { /* 广播失败不影响保存本身 */ }
            return result;
          }).catch(function () { return EMPTY; });
        };
      }
    }
    attach('AIAssistantPreload', 'getModelConfigs', 'saveModelConfigs');
    attach('DesktopSettingsPreload', 'getAiModelConfigs', 'saveAiModelConfigs');
    attach('ExtensionEditorPreload', 'getAiModelConfigs', 'saveAiModelConfigs');
    attach('ImageEditorPreload', 'getAiModelConfigs', 'saveAiModelConfigs');
    // ai-panel.js 的弹出式扩展编辑器通道
    attach('ExtensionEditorPreload', 'popoutGetAiModelConfigs', 'popoutSaveAiModelConfigs');
  })();

  /* 主页 GitHub 等外链是 <a href target="_blank">，不会走 window.open。
 ArkWeb 无 INTERNET 权限，直接点击会失败；这里拦截受信任外链，
 交给系统浏览器打开（等价于桌面版 shell.openExternal）。 */
  if (global.document && global.document.addEventListener) {
    global.document.addEventListener('click', function (event) {
      var node = event.target;
      // 向上找最近的 <a>
      while (node && node.tagName && String(node.tagName).toLowerCase() !== 'a') {
        node = node.parentNode;
      }
      if (!node || !node.href) return;
      var href = String(node.href);
      if (!TRUSTED_EXTERNAL.test(href)) return;
      if (event.preventDefault) event.preventDefault();
      openExternal(href);
    }, true);
  }

  // 通知 ArkTS：Web 运行时已就绪，可以开始推送设备形态与采样数据
  if (global.document && global.document.readyState !== 'loading') {
    invoke('perf', 'notifyVisibility', { visible: true }).catch(function () { /* no-op */ });
  } else {
    global.addEventListener('DOMContentLoaded', function () {
      invoke('perf', 'notifyVisibility', { visible: true }).catch(function () { /* no-op */ });
    });
  }

  /* ==========================================================================
 * 多设备协同「接续」（协议 v1）
 *
 * 三端融合：本机既可作服务器（桌面能力：展示二维码收/发文件），
 * 也可作扫码客户端（对标 NeoWarp for Android：扫码上传/下载）。
 * 原生实现见 ets/handoff/*；协议见《handoff-protocol.md》。
 * ========================================================================== */

  (function installHandoff () {
    global.NWHandoff = {
      available: true,
      startServer: function (mode, filePath) {
        return invoke('handoff', 'startSession', { mode: mode, filePath: filePath || '' });
      },
      stopServer: function () { return invoke('handoff', 'stopSession', {}); },
      restart: function () { return invoke('handoff', 'restartSession', {}); },
      info: function () { return invoke('handoff', 'info', {}); },
      scanSend: function (filePath, fileName, kind) {
        return invoke('handoff', 'scanAndSend',
          { filePath: filePath || '', fileName: fileName || '', kind: kind || 'scratch' });
      },
      scanReceive: function () { return invoke('handoff', 'scanAndReceive', {}); },
      /* 编辑器「更多 → 接续」：以最近保存的项目开 send 会话并弹接续窗口 */
      editorSend: function () { return invoke('handoff', 'editorSend', {}); },
      /* 编辑器「接续」统一入口：交给原生弹方向选择并执行。
 根因此前 Web 弹窗在 Scratch 编辑器被遮挡（点了没反应），且
 'handoff.editorSend' 漏加进原生桥白名单，导致发送从未真正执行。
 原生 editorHandoff 一次性完成：弹三按钮 → 发送到电脑(扫码上传) /
 发送到手机(出二维码) → 打开接续窗口。返回 {success,cancelled,mode,error}。 */
      chooseAndSend: function () {
        return invoke('handoff', 'editorHandoff', {}).then(function (r) {
          return {
            success: !!(r && r.success),
            cancelled: !!(r && r.cancelled),
            mode: r && r.mode,
            error: r && r.error
          };
        }).catch(function (e) { return { success: false, error: e && e.message }; });
      },
      cancelClient: function (cancelled) {
        return invoke('handoff', 'cancelClient', { cancelled: !!cancelled });
      },
      listReceived: function () { return invoke('handoff', 'listReceived', {}); },
      /* 从「接收历史」点击文件：在对应编辑器打开 */
      openReceived: function (name, kind) {
        return invoke('handoff', 'openReceived', { name: name || '', kind: kind || '' });
      },
      listSendCandidates: function () { return invoke('handoff', 'listSendCandidates', {}); },
      /* 原生状态事件入口：转发为 CustomEvent，页面用 document 监听 */
      _onStatus: function (event) {
        if (typeof global.dispatchEvent === 'function') {
          global.dispatchEvent(new CustomEvent('nw-handoff-status', { detail: event }));
        }
      }
    };

    /* 编辑器页面：接收完成自动加载（原生拦截器注入 __NW_HANDOFF_OPEN，
 此处 fetch 沙箱文件写入 pending DB，gui 启动时经 getInitialFile 载入）。

 修复大文件打开成新项目98.6MB 的 sb3 fetch + 写入 IndexedDB 很慢，
 GUI 的 index.js 往往先跑起来调 getInitialFile()->takePendingFile()，
 此时 pending DB 还是空的，于是新建了空项目。这里把整个 fetch+put 过程
 作为 Promise 暴露到 global.__NW_HANDOFF_READY，takePendingFile() 会先
 等它完成再读取，确保大文件写入完毕后 GUI 才拿到内容。 */
    function autoOpenHandoffFile () {
      var pending = global.__NW_HANDOFF_OPEN;
      if (!pending || !pending.name) return Promise.resolve(false);
      if (!NW.storage || typeof NW.storage.putPendingFile !== 'function') return Promise.resolve(false);
      // 页面本身在 https://neowarp.local/gui/gui.html，origin 根即 rawfile/neowarp/
      // .npnp 也照常写入 pending DB：编辑器 getFile 返回 isEncrypted，
      // 由 GUI 弹出密码框并调用 EditorPreload.decryptNpnpFile 解密后再加载。
      var url = '/handoff-files/' + encodeURIComponent(pending.name);
      return fetch(url).then(function (r) {
        if (!r.ok) throw new Error('handoff 文件读取失败（' + r.status + '）');
        return r.arrayBuffer();
      }).then(function (buf) {
        return NW.storage.putPendingFile({
          buffer: new Uint8Array(buf),
          name: pending.name,
          viewOnly: /\.viewsb3$/i.test(pending.name)
        }).then(function () { return true; });
      }).catch(function (e) {
        if (NW.util && NW.util.toast) NW.util.toast('自动打开接续文件失败：' + (e && e.message));
        return false;
      });
    }
    try {
      var path = global.location && global.location.pathname || '';
      if (path.indexOf('/gui/gui.html') >= 0 || path.indexOf('/gui/') >= 0) {
        // 暴露"接续文件已写入 pending DB"的完成信号，供 takePendingFile 等待，
        // 避免 GUI 抢在大文件写入完成前读取到空值而新建项目。
        global.__NW_HANDOFF_READY = autoOpenHandoffFile();
        // 窄工具栏高度（data-toolbar-height）切换后重算舞台尺寸：
        // CSS 高度变化不触发 window.resize，scratch-gui 的舞台布局会保持旧尺寸
        // 造成画面错位/黑边。属性变化时补发一次 resize 让 GUI 重排。
        try {
          var resizeDebounce = null;
          new MutationObserver(function () {
            if (resizeDebounce !== null) clearTimeout(resizeDebounce);
            resizeDebounce = setTimeout(function () {
              resizeDebounce = null;
              global.dispatchEvent(new Event('resize'));
            }, 80);
          }).observe(global.document.documentElement, {
            attributes: true, attributeFilter: ['data-toolbar-height']
          });
        } catch (e2) { /* 观察器不可用时依赖手动切换页面 */ }
      }
    } catch (e) { /* 非页面环境跳过 */ }
  })();

  /* ==========================================================================
 * 鸿蒙专属：碰一碰快速分享 / 隔空传送（Share Kit）
 *
 * 仅鸿蒙 HAP 提供。与接续（handoff）、手机预览完全独立：这里只把当前
 * projects 目录的 sb3/js 项目经系统分享发出去，不占用任何 HTTP/MQTT 会话。
 * 原生实现见 ets/share/NearShareManager.ets。
 * ========================================================================== */
  (function installNearShare () {
    global.NWNearShare = {
      available: true,
      status: function () { return invoke('nearshare', 'status', {}); },
      listFiles: function () { return invoke('nearshare', 'listFiles', {}); },
      enable: function (kind) { return invoke('nearshare', 'enable', { kind: kind || 'both' }); },
      disable: function () { return invoke('nearshare', 'disable', {}); },
      select: function (name) { return invoke('nearshare', 'select', { name: name || '' }); }
    };
  })();

  /* ==========================================================================
 * 鸿蒙专属：NeoWarp SOLO 的 SoloPreload 适配
 *
 * 上游 SOLO 页面与 AI 助手共用 ai-assistant.html：检测到 window.SoloPreload
 * 存在即进入 SOLO 模式（项目选择栏 / SOLO 工具集 / 舞台预览）。桌面版由主进程
 * 注入该对象；鸿蒙版以 AI 窗口的 #nwwin=solo 标识进入，并复用编辑器窗口
 * （editor 服务）完成 sb3 工程加载与导出，不另起后台编辑器。
 * ========================================================================== */
  (function installSoloPreload () {
    var hash = '';
    try { hash = String(global.location.hash || ''); } catch (e) { hash = ''; }
    if (!/([#&]nwwin=solo)(&|$)/.test(hash)) return;

    var listeners = { project: [], frame: [], pixelFrame: [] };
    // 每次打开 SOLO 都是新的工作区。不再从 localStorage 恢复上次的工程快照：
    // 后台编辑器窗口每次都是新建的空白工程，恢复旧工程名会出现「SOLO 显示已选工程、
    // 编辑器里却是空白工程」的错配 —— 既读不到原工程，也因 soloProject 非空而
    // 不再向 AI 提供 create_project 新建工具。
    var state = { project: null, unsaved: false };
    // 本会话内选过/新建过的 sb3 工程原文（name → base64），切换会话时恢复工程用
    var sb3Cache = Object.create(null);

    function emitProject (extra) {
      var payload = {
        project: state.project,
        unsaved: !!state.unsaved,
        loadError: null
      };
      if (extra) {
        for (var k in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, k)) payload[k] = extra[k];
        }
      }
      listeners.project.forEach(function (fn) {
        try { fn(payload); } catch (_e) { /* 页面监听器异常不影响状态 */ }
      });
      // 选中 sb3 工程后立刻唤醒编辑器 GUI 的舞台帧循环（SOLO 页内舞台需要帧）
      ensureStageStream();
    }

    /* 启动编辑器舞台帧流：EditorPreload.onSoloStageStream({active:true}) 会让
 GUI 以约 8fps 抓取舞台；编辑器 shim 把帧经跨窗口总线广播为 solo.stageFrame。
 编辑器页面刚重载时会短暂不可用，这里配合延迟重试兜底。 */
    var stageStreamRequested = 0;
    function ensureStageStream () {
      if (!state.project || state.project.type !== 'sb3') return;
      var now = Date.now();
      if (now - stageStreamRequested < 1200) return;
      stageStreamRequested = now;
      editorRpc('startSoloStageStream', [], 15000).catch(function () {
        stageStreamRequested = 0;
      });
    }

    // 编辑器 shim 经 NW.host.emit('solo','stageFrame',dataURL) 广播的舞台帧
    if (rpc && typeof rpc.on === 'function') {
      rpc.on('editor', 'stageFrame', function (frame) {
        if (!frame || !frame.dataUrl) return;
        listeners.pixelFrame.forEach(function (fn) {
          try { fn(frame); } catch (_e) { /* 忽略 */ }
        });
      });
      rpc.on('solo', 'stageFrame', function (dataURL) {
        if (!dataURL) return;
        listeners.frame.forEach(function (fn) {
          try { fn(dataURL); } catch (_e) { /* 页面回调异常不影响帧流 */ }
        });
      });
    }

    function editorRpc (method, args, timeout) {
      if (!rpc || typeof rpc.call !== 'function') {
        return Promise.reject(new Error('需要编辑器桥接'));
      }
      var deadline = Date.now() + 15000;
      function attempt () {
        return rpc.call('editor', method, args || [], timeout || 60000).catch(function (error) {
          var msg = (error && error.message) || String(error);
          if (msg.indexOf('宿主不可用') >= 0 && Date.now() < deadline) {
            return new Promise(function (resolve) { setTimeout(resolve, 150); }).then(attempt);
          }
          throw error;
        });
      }
      return attempt();
    }

    function pickFile (accept) {
      return new Promise(function (resolve, reject) {
        if (typeof global.showOpenFilePicker !== 'function') {
          reject(new Error('当前环境不支持文件选择'));
          return;
        }
        Promise.resolve(global.showOpenFilePicker({
          multiple: false,
          types: [{ description: '文件', accept: accept }]
        })).then(function (handles) {
          if (!handles || !handles[0]) { resolve(null); return; }
          return handles[0].getFile();
        }).then(function (file) {
          resolve(file || null);
        }, reject);
      });
    }

    function fileNameOf (file, fallback) {
      return (file && file.name) ? String(file.name) : fallback;
    }

    global.SoloPreload = {
      getState: function () {
        return Promise.resolve({
          project: state.project,
          unsaved: !!state.unsaved,
          loadError: null
        });
      },

      pickProject: function (type) {
        if (type === 'js') {
          return pickFile({ 'text/javascript': ['.js'] }).then(function (file) {
            if (!file) return null;
            return Promise.resolve(file.text ? file.text() : '').then(function (text) {
              var name = fileNameOf(file, 'script.js');
              if (!/\.js$/i.test(name)) name += '.js';
              try { global.localStorage.setItem('nw:solo:js:' + name, text); } catch (_e) { /* no-op */ }
              state.project = { type: 'js', name: name, path: name };
              state.unsaved = false;
              emitProject();
              return state.project;
            });
          });
        }
        return pickFile({ 'application/x.scratch.sb3': ['.sb3', '.np1'] }).then(function (file) {
          if (!file) return null;
          return Promise.resolve(file.arrayBuffer()).then(function (buf) {
            var bytes = new Uint8Array(buf);
            var b64 = bytesToBase64(bytes);
            var name = fileNameOf(file, 'project.sb3');
            return editorRpc('openProjectFromSolo', [name, b64], 180000).then(function (res) {
              if (res && res.success === false) {
                throw new Error((res && res.error) || '编辑器无法打开该工程');
              }
              sb3Cache[name] = b64;
              persistSoloSb3(name, b64);
              state.project = { type: 'sb3', name: name, path: name };
              state.unsaved = false;
              emitProject();
              return state.project;
            });
          });
        });
      },

      adoptProject: function (payload) {
        // 两种调用形态：
        // 1) { project, unsaved[, data] }：AI create_project 后同步状态（data 为 sb3 base64）
        // 2) { path, type }：切换会话时按会话记录恢复工程（需要在后台编辑器真正打开）
        if (payload && payload.project !== undefined) {
          var next = payload.project || null;
          if (next && next.type === 'sb3' && typeof payload.data === 'string' && payload.data) {
            sb3Cache[next.name || next.path] = payload.data;
            persistSoloSb3(next.name || next.path, payload.data);
          }
          state.project = next;
          if (typeof payload.unsaved === 'boolean') state.unsaved = payload.unsaved;
          emitProject();
          return Promise.resolve({ success: true, unsaved: !!state.unsaved });
        }
        var target = payload || {};
        var targetType = target.type || 'sb3';
        var targetPath = String(target.path || target.name || '');
        if (!targetPath) return Promise.resolve({ success: false, error: '缺少工程路径' });
        // 当前工程有未保存改动且要换到别的工程：返回 unsaved 让页面拦住切换，
        // 由用户先保存，避免静默丢弃 AI 对当前工程的修改。
        var cur = state.project;
        var sameTarget = !!cur && cur.type === targetType && (cur.path || cur.name) === targetPath;
        if (cur && state.unsaved && !sameTarget) {
          return Promise.resolve({ success: false, unsaved: true, error: '当前工程有未保存的修改' });
        }
        if (targetType === 'js') {
          var jsName = /\.js$/i.test(targetPath) ? targetPath : targetPath + '.js';
          state.project = { type: 'js', name: jsName, path: jsName };
          state.unsaved = false;
          emitProject();
          return Promise.resolve({ success: true, unsaved: false });
        }
        var sb3Name = /\.sb3$/i.test(targetPath) ? targetPath : targetPath + '.sb3';
        var cached = sb3Cache[targetPath] || sb3Cache[sb3Name];
        var withCached = function (data) {
          if (!data) {
            return Promise.resolve({ success: false, error: '工程文件已失效，请重新选择工程' });
          }
          sb3Cache[sb3Name] = data;
          return editorRpc('openProjectFromSolo', [sb3Name, data], 180000).then(function (res) {
            if (res && res.success === false) {
              return { success: false, error: res.error || '编辑器无法打开该工程' };
            }
            state.project = { type: 'sb3', name: sb3Name, path: sb3Name };
            state.unsaved = false;
            emitProject();
            return { success: true, unsaved: false };
          }).catch(function (error) {
            return { success: false, error: (error && error.message) || String(error) };
          });
        };
        if (cached) {
          return withCached(cached);
        }
        // 内存缓存缺失（重启后）：从原生持久分片恢复，不再要求重新选择工程
        return loadPersistedSoloSb3(sb3Name).then(withCached);
      },

      clearProject: function () {
        if (state.project && state.unsaved) {
          return Promise.resolve({ success: false, unsaved: true, error: '当前工程有未保存的修改' });
        }
        state.project = null;
        state.unsaved = false;
        emitProject();
        return Promise.resolve({ success: true, unsaved: false });
      },

      saveProject: function () {
        if (!state.project) {
          return Promise.resolve({ success: false, error: '尚未选择工程' });
        }
        if (state.project.type === 'js') {
          state.unsaved = false;
          emitProject();
          return Promise.resolve({ success: true });
        }
        return editorRpc('exportProjectSb3', [], 90000).then(function (res) {
          if (!res || res.success === false || !res.data) {
            return { success: false, error: (res && res.error) || '无法导出工程' };
          }
          var name = state.project.name || 'project.sb3';
          if (!/\.sb3$/i.test(name)) name = name.replace(/\.[^.]+$/, '') + '.sb3';
          return invoke('fs', 'saveAs', { name: name, data: res.data }).then(function (r) {
            if (r && r.cancelled) {
              return { success: false, code: 'CANCELED', error: '已取消保存' };
            }
            // 同步更新会话内缓存的工程原文，切换会话后恢复的是最新保存内容；
            // 同时刷新持久分片——只更新内存的话重启后恢复的是创建时的空白初始版，
            // 表现为"退出 SOLO 再打开，项目内容被清了"
            sb3Cache[name] = res.data;
            persistSoloSb3(name, res.data);
            state.unsaved = false;
            emitProject();
            return { success: true };
          });
        }).catch(function (error) {
          return { success: false, error: (error && error.message) || String(error) };
        });
      },

      setUnsaved: function (unsaved) {
        state.unsaved = unsaved === true;
        return Promise.resolve(true);
      },

      getExtensionApiNotes: function () {
        return Promise.resolve(null);
      },

      openStageWindow: function () {
        /* 鸿蒙版：舞台在 SOLO 页面内展开，不跳转到编辑器窗口。
 页面侧收到成功响应后直接打开页内舞台浮层，并展示实时帧。 */
        ensureStageStream();
        return Promise.resolve({ success: true, inPage: true });
      },

      stagePixelStream: function (opts) {
        return editorRpc('soloPixelStream', [opts || {}], 10000).catch(function (error) {
          return { success: false, error: (error && error.message) || String(error) };
        });
      },

      onPixelFrame: function (callback) {
        if (typeof callback === 'function') listeners.pixelFrame.push(callback);
      },

      stageControl: function (action, params) {
        return editorRpc('soloStageControl', [action, params || null], 10000).catch(function (error) {
          return { success: false, error: (error && error.message) || String(error) };
        });
      },

      onProjectChanged: function (callback) {
        if (typeof callback === 'function') listeners.project.push(callback);
      },

      onStageFrame: function (callback) {
        if (typeof callback === 'function') listeners.frame.push(callback);
        ensureStageStream();
      },

      removeStageFrameListener: function () {
        listeners.frame.length = 0;
      }
    };

    // 兜底：SOLO 页面加载/编辑器重载后，延迟再唤醒一次帧流
    setTimeout(ensureStageStream, 1500);
    setTimeout(ensureStageStream, 6000);
  })();

})(window);
