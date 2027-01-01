/* ==========================================================================
 * NeoWarp 网页版 — 小型窗口统一 shim
 * 关于 / 隐私 / 联系 / 任务管理器 / 待办清单 / 工程分析 / 手机预览 /
 * 附加组件设置 / 文件授权等页面共用一份实现（各页面只会用到自己那一个）。
 * ========================================================================== */
(function (global) {
  'use strict';

  var NW = global.NW || (global.NW = {});
  var util = NW.util;
  var storage = NW.storage;
  var rpc = NW.rpc;

  /* 根因修复独立子窗口刚打开时 remoteServices 尚未通过 announce 建立，
 rpc.isAvailable() 恒为 false，旧实现直接返回 null，导致项目分析"取不到数据"、
 getSpriteStats 拿不到编辑器真实角色。改为：即使 isAvailable() 为 false 也
 主动 discover 一次再调用；rpc.call 内部本身会 discover 并对 req 做 30s 兜底。 */
  function editorCall (method, args, timeout) {
    var doCall = function () {
      return rpc.call('editor', method, args, timeout || 15000).catch(function () { return null; });
    };
    if (rpc.isAvailable()) return doCall();
    // 等宿主 announce：子窗口加载时宿主可能尚未广播服务清单，最多约 2 秒
    return new Promise(function (resolve) {
      var tries = 0;
      (function attempt () {
        if (rpc.isAvailable()) { resolve(null); return; }
        if (++tries > 100) { resolve(null); return; }
        if (typeof rpc.discover === 'function') rpc.discover('editor');
        setTimeout(attempt, 20);
      })();
    }).then(doCall);
  }

  /* 原生单例直连（任务管理器专用）：
 任务管理器是独立子窗口/页面，跨窗口 RPC 的服务发现是异步的，
 rpc.isAvailable() 在页面刚打开时返回 false，导致 editorCall 直接给 null，
 界面表现为「CPU 0 / RAM 0 / 获取角色数据中」一直转。
 原生服务（system.getStats 返回 {system, sprites}）是全局单例，任一窗口
 经 HarmonyNative.invoke 都能直连，绕开 RPC 发现，最可靠。 */
  function nativeCall (ns, method, args) {
    var bridge = global.NWHarmony;
    if (bridge && typeof bridge.invoke === 'function') {
      return bridge.invoke(ns, method, args || {});
    }
    // 兜底：等待桥注入（最多约 2 秒）
    return new Promise(function (resolve, reject) {
      var tries = 0;
      (function attempt () {
        var b = global.NWHarmony;
        if (b && typeof b.invoke === 'function') {
          b.invoke(ns, method, args || {}).then(resolve, reject);
        } else if (++tries > 100) {
          resolve(null);
        } else {
          setTimeout(attempt, 20);
        }
      })();
    });
  }

  function closeSelf () {
    if (rpc.postToHost({ __nw: 1, t: 'close' })) return Promise.resolve(true);
    try { global.close(); } catch (e) { /* 忽略 */ }
    return Promise.resolve(true);
  }

  /* ------------------------------ 关于 ------------------------------ */
  global.AboutPreload = {
    getInfo: function () {
      return {
        name: 'NeoWarp',
        version: global.NW_VERSION || '2.0.0',
        electron: 'Web',
        platform: '浏览器',
        arch: (global.navigator && global.navigator.platform) || 'web',
        dist: 'NeoWarp Web'
      };
    }
  };

  /* ------------------------------ 隐私 ------------------------------ */
  global.PrivacyPreload = {
    isUpdateCheckerAllowed: function () { return true; },
    openDesktopSettings: function () {
      if (rpc.isAvailable()) {
        return rpc.call('desktop', 'openDesktopSettings', []).catch(function () { return false; });
      }
      return Promise.resolve(false);
    }
  };

  /* ------------------------------ 联系方式 ------------------------------ */
  global.ContactPreload = {
    getTheme: function () { return Promise.resolve(util.resolveTheme()); },
    onThemeChanged: function (callback) { rpc.on('desktop', 'theme', callback); }
  };

  /* ---------------------------- 任务管理器 ---------------------------- */
  // system.getStats 原生返回 { system: {...}, sprites: [...] }，一次直连同时取到
  // 系统指标与角色列表，避免走跨窗口 editor 服务发现（独立窗口不可用）。
  function normalizeStats (stats) {
    if (!stats) return null;
    var sys = stats.system || stats;
    var usedMB = sys.memoryUsedMB || 0;
    var totalMB = sys.memoryTotalMB || 0;
    return {
      cpuPercent: sys.cpuPercent || 0,
      ramUsedMB: usedMB,
      ramTotalMB: totalMB,
      usedMemory: usedMB * 1024 * 1024,
      totalMemory: totalMB * 1024 * 1024,
      coreCount: sys.coreCount || 0,
      threadCount: sys.threadCount || 0
    };
  }
  global.TaskManagerPreload = {
    getSystemStats: function () {
      return nativeCall('system', 'getStats', {}).then(function (result) {
        return normalizeStats(result) || {
          cpuPercent: 0, ramUsedMB: 0, ramTotalMB: 0,
          usedMemory: 0, totalMemory: 0, coreCount: 0, threadCount: 0
        };
      }).catch(function () {
        return { cpuPercent: 0, ramUsedMB: 0, ramTotalMB: 0,
          usedMemory: 0, totalMemory: 0, coreCount: 0, threadCount: 0 };
      });
    },
    getSpriteStats: function () {
      // 优先向编辑器窗口请求真实角色数据（editor shim 的 getSpriteStats 走 VM
      // onRequestSpriteStats 回调）。editorCall 已修复独立窗口的 RPC 发现竞态。
      var viaEditor = editorCall('getSpriteStats', [], 10000);
      return viaEditor.then(function (fromVm) {
        if (fromVm && fromVm.sprites) return fromVm;
        // 回退：原生缓存（编辑器 VM 经 NWHarmony.reportSpriteStats 定时推送）
        return nativeCall('system', 'getStats', {}).then(function (result) {
          var sprites = (result && result.sprites) || [];
          var cached = (global.NWHarmony && global.NWHarmony.taskStats &&
            global.NWHarmony.taskStats().sprites) || [];
          if (sprites.length === 0 && cached.length > 0) sprites = cached;
          var totalThreads = 0;
          sprites.forEach(function (s) { totalThreads += s.threads || 0; });
          return { sprites: sprites, totalThreads: totalThreads };
        });
      }).catch(function () { return { sprites: [], totalThreads: 0 }; });
    },
    getTheme: function () { return Promise.resolve(util.resolveTheme()); },
    closeWindow: closeSelf,
    onThemeChanged: function (callback) { rpc.on('desktop', 'theme', callback); },
    removeThemeListener: function () {}
  };

  /* ---------------------------- 待办清单 ---------------------------- */
  var REMINDER_KEY = 'neowarp:reminders';
  var reminderListeners = [];

  function readReminders () {
    return util.readJSON(REMINDER_KEY, {});
  }

  function writeReminders (value) {
    util.writeJSON(REMINDER_KEY, value);
  }

  var reminderTimer = null;
  function scheduleReminders () {
    if (reminderTimer) return;
    reminderTimer = global.setInterval(function () {
      var now = Date.now();
      var reminders = readReminders();
      var changed = false;
      Object.keys(reminders).forEach(function (todoId) {
        var reminder = reminders[todoId];
        if (!reminder || reminder.triggered) return;
        if (reminder.reminderTime && reminder.reminderTime <= now) {
          reminder.triggered = true;
          changed = true;
          reminderListeners.forEach(function (listener) {
            try { listener({ todoId: todoId, todoText: reminder.todoText, reminderTime: reminder.reminderTime }); } catch (e) { /* 忽略 */ }
          });
        }
      });
      if (changed) writeReminders(reminders);
    }, 5000);
  }

  global.TodoListPreload = {
    getTheme: function () { return Promise.resolve(util.resolveTheme()); },
    closeWindow: closeSelf,
    onThemeChanged: function (callback) { rpc.on('desktop', 'theme', callback); },
    removeThemeListener: function () {},

    setReminder: function (todoId, todoText, reminderTime) {
      var reminders = readReminders();
      reminders[todoId] = { todoText: todoText, reminderTime: reminderTime, triggered: false };
      writeReminders(reminders);
      scheduleReminders();
      return Promise.resolve(true);
    },
    cancelReminder: function (todoId) {
      var reminders = readReminders();
      delete reminders[todoId];
      writeReminders(reminders);
      return Promise.resolve(true);
    },
    getReminders: function () {
      return Promise.resolve(readReminders());
    },
    onReminderTriggered: function (callback) {
      reminderListeners.push(callback);
      scheduleReminders();
    },
    removeReminderTriggeredListener: function () { reminderListeners.length = 0; }
  };

  /* ---------------------------- 工程分析 ---------------------------- */
  global.ProjectAnalysisPreload = {
    getProjectData: function () {
      // 编辑器把 projectJSON 分片写入原生沙箱缓存，本窗口经 HTTP 端点一次性读取，
      // 绕开跨窗口 RPC 的 bus 脚本注入 2MB 限制（大项目必然失败）。
      // 缓存由「请求编辑器导出 projectJSON」触发写入，因此先发一个轻量预热 RPC，
      // 再从缓存读取；缓存命中即用，未命中才回到 RPC 结果本身（小项目兜底）。
      var cacheUrl = new URL('../analysis-cache/current-project.json', global.location.href).href;
      function fromCache () {
        return fetch(cacheUrl, { cache: 'no-store' }).then(function (resp) {
          if (!resp || !resp.ok) throw new Error('cache miss');
          return resp.json();
        }).then(function (projectJSON) {
          if (!projectJSON || !Array.isArray(projectJSON.targets)) throw new Error('invalid cache');
          return { projectJSON: projectJSON, projectTitle: '' };
        });
      }
      // 预热：调用 getProjectCode 会让编辑器执行 vm.toJSON() 并顺带写缓存。
      // 不等待其大数据结果（走 bus 回传可能超时），改为轮询缓存直到写入完成。
      editorCall('getProjectCode', [], 90000).catch(function () { return null; });
      function pollCache (tries) {
        return fromCache().catch(function (err) {
          if (tries > 0) {
            return new Promise(function (resolve) { setTimeout(resolve, 400); })
              .then(function () { return pollCache(tries - 1); });
          }
          throw err;
        });
      }
      // 最多约 8 秒（20 × 400ms）等编辑器写完分片缓存
      return pollCache(20);
    },
    getTheme: function () { return Promise.resolve(util.resolveTheme()); },
    closeWindow: closeSelf,
    saveImage: function (dataUrl) {
      if (typeof dataUrl !== 'string' || !dataUrl) return Promise.resolve(null);
      if (global.showSaveFilePicker) {
        return global.showSaveFilePicker({
          suggestedName: 'project-analysis.png',
          types: [{ description: 'PNG 图片', accept: { 'image/png': ['.png'] } }]
        }).then(function (handle) {
          return fetch(dataUrl).then(function (response) { return response.blob(); }).then(function (blob) {
            return handle.createWritable().then(function (writable) {
              return writable.write(blob).then(function () { return writable.close(); });
            });
          }).then(function () { return { name: handle.name }; });
        }).catch(function (error) {
          if (error && error.name === 'AbortError') return null;
          downloadDataUrl(dataUrl, 'project-analysis.png');
          return { name: 'project-analysis.png' };
        });
      }
      downloadDataUrl(dataUrl, 'project-analysis.png');
      return Promise.resolve({ name: 'project-analysis.png' });
    },
    onThemeChanged: function (callback) { rpc.on('desktop', 'theme', callback); },
    removeThemeListener: function () {}
  };

  function downloadDataUrl (dataUrl, fileName) {
    var anchor = global.document.createElement('a');
    anchor.href = dataUrl;
    anchor.download = fileName;
    global.document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }

  /* ---------------------------- 手机预览 ---------------------------- */
  /* 鸿蒙版根因修复网页版用 WebRTC + 公网 MQTT 信令做实时舞台串流，
 但离线 ArkWeb 无 INTERNET 权限，且 NW.stageShare 只存在于编辑器页面，
 独立子窗口里 undefined → 必然"预览服务启动失败"。
 改用鸿蒙原生「接续」局域网 HTTP 服务（handoff.startSession('send')）：
 把最近保存的项目开成 send 会话，返回二维码 URL，手机扫码即可查看/下载。 */
  global.MobilePreviewPreload = {
    start: function () {
      return nativeCall('handoff', 'startSession', { mode: 'send', filePath: '' }).then(function (r) {
        if (!r || r.success === false) {
          return { success: false, error: (r && r.error) || '预览服务启动失败' };
        }
        var urls = (r && r.urls) || [];
        if (!urls.length) {
          return { success: false, error: '未能生成预览地址，请先在编辑器保存一次项目' };
        }
        return { success: true, url: urls[0], urls: urls, port: r.port || 'LAN' };
      }).catch(function (error) {
        return { success: false, error: (error && error.message) || '预览服务启动失败' };
      });
    },
    stop: function () {
      return nativeCall('handoff', 'stopSession', {}).catch(function () { return true; });
    },
    getQRCode: function (url) {
      if (!url) return Promise.resolve(null);
      var svg = null;
      try {
        if (typeof global.qrcode === 'function') {
          var qr = global.qrcode(0, 'M');
          qr.addData(url);
          qr.make();
          svg = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
        } else if (NW.remote && typeof NW.remote.qrSvg === 'function') {
          svg = NW.remote.qrSvg(url);
        }
      } catch (e) { svg = null; }
      return Promise.resolve(svg);
    },
    copyText: function (text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return false; });
        }
      } catch (e) { void e; }
      return Promise.resolve(false);
    },
    getTheme: function () { return Promise.resolve(util.resolveTheme()); },
    onThemeChanged: function (callback) { rpc.on('desktop', 'theme', callback); }
  };

  /* ------------------------- 附加组件设置导出 ------------------------- */
  global.AddonsPreload = {
    exportSettings: function (settings) {
      var blob = new Blob([settings], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var anchor = global.document.createElement('a');
      anchor.href = url;
      anchor.download = 'neowarp-addon-settings.json';
      global.document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      global.setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      return Promise.resolve(true);
    }
  };

  /* ---------------------- 文件访问权限说明窗口 ---------------------- */
  global.FileAccessPreload = {
    init: function () {
      return { theme: util.resolveTheme() };
    },
    onNewPath: function () {}
  };

  /* ---------------------------- 分离舞台 ---------------------------- */
  /* ---------------------------- 分离舞台 ----------------------------
 鸿蒙链路实现：帧由编辑器经 editor 服务广播（JPEG dataURL，
 已正立、无需翻转）；画布尺寸与键鼠输入经 editor 服务回传编辑器 VM。 */
  global.DetachedStagePreload = {
    onFrame: function (cb) {
      try {
        if (global.NW && global.NW.rpc && typeof global.NW.rpc.on === 'function') {
          global.NW.rpc.on('editor', 'stageFrame', function (frame) {
            if (typeof cb === 'function' && frame) cb(frame);
          });
        }
      } catch (_e) { /* 桥未就绪 */ }
    },
    onDimensions: function () {
      /* 帧自带 stageWidth/stageHeight，无需单独尺寸事件 */
    },
    onClose: function (cb) {
      /* 编辑器侧关闭本窗口（返回条退出/销毁）时经窗口清单广播触发 */
      var install = function () {
        try {
          if (!(global.NWHarmony && typeof global.NWHarmony.onWindowState !== 'undefined')) {
            global.setTimeout(install, 150);
            return;
          }
          var prev = global.NWHarmony.onWindowState;
          global.NWHarmony.onWindowState = function (key, exists) {
            if (typeof prev === 'function') prev(key, exists);
            if (key === 'detached-stage' && exists === false && typeof cb === 'function') cb();
          };
        } catch (_e) { /* 忽略 */ }
      };
      install();
    },
    sendFrameSize: function (size) {
      try {
        if (global.NW && global.NW.rpc) {
          global.NW.rpc.call('editor', 'stageFrameSize', [size || null]).catch(function () {});
        }
      } catch (_e) { /* 桥未就绪 */ }
    },
    sendInput: function (data) {
      try {
        if (global.NW && global.NW.rpc) {
          global.NW.rpc.call('editor', 'detachedStageInput', [data || null]).catch(function () {});
        }
      } catch (_e) { /* 桥未就绪 */ }
    },
    ready: function () {
      try {
        if (global.NW && global.NW.rpc) {
          global.NW.rpc.call('editor', 'detachedStageReady', []).catch(function () {});
        }
      } catch (_e) { /* 桥未就绪 */ }
    }
  };
})(window);
