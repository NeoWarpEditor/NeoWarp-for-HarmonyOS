/* NeoWarp for HarmonyOS —— 局域网协作适配层
 *
 * 协作协议 v3（认证挑战-响应 + 会话 MAC 签名 + 语义权限校验）的网络部分全部在
 * ArkTS（CollabServer / CollabClient）；本文件只负责：
 *   1) 覆盖 editor.js 的 collab 网络层（openHost / joinRoom / deliverProjectJSON /
 *      sendProjectUpdate / sendChat / end / leave），保持 GUI 契约不变；
 *   2) 订阅原生协作事件，驱动 editor 窗口的 collab.state / roster / chat / 项目同步。
 *
 * 事件来源（NativeServices.emitCollab）：
 *   host-started / joined / member-joined / member-left / chat /
 *   project-request / project-update / collaboration-ended / left / permission-denied
 */
(function (global) {
  'use strict';

  var NW = global.NW || (global.NW = {});
  var util = NW.util || {};

  function invoke(method, args) {
    // 原生 collab 服务是全局单例（NativeServices），任一窗口调用都操作同一实例。
    // 优先走 harmony-bridge 的 NWHarmony.invoke（requestId 双通道，真机可拿返回值），
    // 不依赖跨窗口 RPC 发现；桥未就绪时回退原始 javaScriptProxy。
    var bridge = global.NWHarmony;
    if (bridge && typeof bridge.invoke === 'function') {
      return bridge.invoke('collab', method, args || {});
    }
    var nat = global.HarmonyNative;
    if (nat && typeof nat.invoke === 'function') {
      return new Promise(function (resolve, reject) {
        var tries = 0;
        function attempt() {
          var n = global.HarmonyNative;
          if (n && typeof n.invoke === 'function') {
            Promise.resolve(n.invoke('collab', method, JSON.stringify(args || {}), '')).then(function (text) {
              var env;
              try { env = JSON.parse(text); } catch (e) { reject(new Error('非法桥响应')); return; }
              if (!env || !env.ok) { reject(new Error('[' + (env && env.code) + '] ' + (env && env.message))); return; }
              if (!env.data) { resolve(null); return; }
              try { resolve(JSON.parse(env.data)); } catch (e) { resolve(env.data); }
            }, reject);
          } else if (++tries > 100) {
            reject(new Error('HarmonyNative unavailable'));
          } else {
            setTimeout(attempt, 20);
          }
        }
        attempt();
      });
    }
    return Promise.resolve(null);
  }

  function toast(msg) {
    if (util.toast) util.toast(msg);
  }

  function cleanError(error) {
    var msg = (error && error.message) || '';
    return String(msg).replace(/^\[\d+\]\s*/, '');
  }

  /* ---------------- collabNative：collab.* RPC 封装 ---------------- */
  var native = {
    available: function () {
      return !!(global.HarmonyNative && typeof global.HarmonyNative.invoke === 'function');
    },
    startHost: function (opts) { return invoke('startHost', opts); },
    endHost: function () { return invoke('endHost', {}); },
    getInfo: function () { return invoke('getInfo', {}); },
    getMembers: function () { return invoke('getMembers', {}); },
    getLocalIP: function () { return invoke('getLocalIP', {}); },
    pushProject: function (project, target) { return invoke('pushProject', { project: project, target: target || '' }); },
    sendChat: function (text) { return invoke('sendChat', { text: text }); },
    join: function (opts) { return invoke('join', opts); },
    leave: function () { return invoke('leave', {}); },
    sendProject: function (project) { return invoke('sendProject', { project: project }); },
    isRunning: function () { return invoke('isRunning', {}); }
  };
  NW.collabNative = native;

  /* ---------------- 覆盖 editor.js 的 collab 网络层 ---------------- */
  var collab = NW.collab;
  if (!collab) {
    // editor 尚未加载（如主页）：仅提供 native，待协作子窗口加载 editor 后再接管
    return;
  }

  if (!collab.defaultPermissions) {
    collab.defaultPermissions = { allowEdit: true, allowDeleteSprite: true, allowAddExtension: true };
  }

  function mergePermissions(raw) {
    var permissions = Object.assign({}, collab.defaultPermissions);
    if (raw && typeof raw === 'object') {
      if (raw.allowAddExtension === false) permissions.allowAddExtension = false;
      if (raw.allowDeleteExtension === false) permissions.allowDeleteExtension = false;
      if (raw.allowDeleteSprite === false) permissions.allowDeleteSprite = false;
      if (raw.allowEdit === false) permissions.allowEdit = false;
    }
    return permissions;
  }

  function pushState() {
    dispatchCallbacks('collaborationStateChange', Object.assign({}, collab.state));
  }

  function dispatchCallbacks(name, payload) {
    var list = (NW.editorCallbacks && NW.editorCallbacks[name]) || null;
    if (list && list.slice) {
      list.slice().forEach(function (cb) { try { cb(payload); } catch (e) { void e; } });
      return;
    }
    // 兼容 editor.js 暴露的 NW.editor.<onXxx> 注册（回调存于闭包，走 rpc）
    if (NW.rpc && NW.rpc.emit) NW.rpc.emit('collab', name, payload);
  }

  function resetState() {
    collab.mode = null;
    collab.host = null;
    collab.session = null;
    collab.roster = [];
    collab.state = { isCollaborating: false, role: null, onlineCount: 0, permissions: null };
    pushState();
  }

  /* host：开房间（协议 v3 服务端，密码 8-128 字符） */
  function doStartHost(self, opts, nickname) {
    return native.startHost({
      password: (opts && opts.password) || '',
      port: (opts && opts.port) || 8080,
      permissions: JSON.stringify(self.defaultPermissions || {}),
      hostName: nickname,
      hostAvatar: self.avatar || '🏠'
    }).then(function (result) {
      if (!result || result.ok === false) { toast((result && result.error) || '创建房间失败'); return false; }
      self.mode = 'host';
      self.nickname = nickname;
      self.room = result.id;
      self.roster = (result.members && result.members.length) ? result.members : [{ name: nickname, avatar: self.avatar || '🏠', role: 'host' }];
      self.state = {
        isCollaborating: true, role: 'host', onlineCount: result.onlineCount || self.roster.length || 1,
        permissions: mergePermissions(result.permissions)
      };
      pushState();
      return { info: result, host: true };
    }, function (e) {
      toast(cleanError(e) || '创建房间失败');
      return false;
    });
  }

  collab.openHost = function (options) {
    var self = this;
    if (!native.available()) { toast('当前设备不支持协作'); return Promise.resolve(false); }
    var nickname = (options && options.nickname) || this.nickname || '主机';
    // 以原生 isRunning 为准清理陈旧 Web 状态（避免上次异常断开后 this.mode 卡死导致无法重开）
    return native.isRunning().then(function (st) {
      if (st && st.running === true) { toast('已处于协作会话中'); return false; }
      return doStartHost(self, options, nickname);
    }, function () { return doStartHost(self, options, nickname); });
  };

  /* join：加入房间（认证成功后才 resolve） */
  collab.joinRoom = function (ip, port, nickname, password) {
    var self = this;
    if (!native.available()) { toast('当前设备不支持协作'); return Promise.resolve(false); }
    function doJoin() {
      return native.join({
        ip: ip, port: port || 8080, password: password || '',
        nickname: nickname || self.nickname || '协作者', avatar: self.avatar || '🙂'
      }).then(function (result) {
        if (!result || result.joined !== true) { toast('连接主机失败'); return false; }
        // 协作状态由原生 joined 事件统一写入（含成员与权限）
        return true;
      }, function (e) {
        toast(cleanError(e) || '连接主机失败');
        return false;
      });
    }
    return native.isRunning().then(function (st) {
      if (st && st.running === true) { toast('已处于协作会话中'); return false; }
      return doJoin();
    }, function () { return doJoin(); });
  };

  /* openJoin：兼容旧调用（弹房间输入由协作窗口负责，这里直接返回） */
  collab.openJoin = function () {
    return Promise.resolve(true);
  };

  /* 主机导出项目 → 推给对端（协议 v3：服务端解码校验并刷新权威状态）。
     不依赖 Web this.mode 是否已刷新（原生按真实会话路由），仅在明确非 host 且非原生会话时由原生返回错误。 */
  collab.deliverProjectJSON = function (json, target) {
    var str = typeof json === 'string' ? json : JSON.stringify(json);
    native.pushProject(str, target || '').catch(function (e) {
      var msg = cleanError(e);
      if (!msg || msg.indexOf('not hosting') >= 0 || msg.indexOf('未在主持') >= 0 || msg.indexOf('not joined') >= 0) return;
      toast('项目同步失败：' + msg);
    });
  };

  /* 参与者本地改动 → 回传主机（signed project-update） */
  collab.sendProjectUpdate = function (json) {
    var str = typeof json === 'string' ? json : JSON.stringify(json);
    native.sendProject(str).catch(function (e) {
      var msg = cleanError(e);
      if (!msg || msg.indexOf('not joined') >= 0 || msg.indexOf('not hosting') >= 0 || msg.indexOf('未在') >= 0) return;
      toast('项目同步失败：' + msg);
    });
  };

  /* 发送聊天 */
  collab.sendChat = function (text) {
    native.sendChat(text).catch(function () {});
  };

  collab.end = function () {
    selfEndMark = Date.now();
    native.endHost().catch(function () {});
    toast('协作已结束');
    resetState();
  };

  collab.leave = function () {
    selfEndMark = Date.now();
    native.leave().catch(function () {});
    toast('已退出协作');
    resetState();
  };

  collab.getLocalIP = function () { return native.getLocalIP(); };
  collab.getInfo = function () { return native.getInfo(); };

  // 供嵌入弹窗关闭后清理编辑器本地协作状态（原生 endHost/leave 不回推事件）
  collab.resetLocalState = resetState;

  NW.collabLANReady = true;

  /* ---------------- 协议 v3 权限策略（编辑器侧二次校验，6.3） ----------------
     与 ArkTS CollabPolicy 等价：主机收到带 from 的参与者更新时，以本地当前工程
     为 previous 重新计算语义操作；sb3 载荷无法在渲染层廉价解包，交由服务端校验。 */
  (function installCollabPolicy () {
    var CORE_EXT = {
      argument: 1, colour: 1, control: 1, data: 1, event: 1, looks: 1,
      math: 1, motion: 1, operator: 1, procedures: 1, sensing: 1, sound: 1
    };

    function stableStringify(value) {
      if (value === null || value === undefined) return 'null';
      var t = typeof value;
      if (t === 'string' || t === 'number' || t === 'boolean') return JSON.stringify(value);
      if (Array.isArray(value)) {
        var arrParts = [];
        for (var i = 0; i < value.length; i++) arrParts.push(stableStringify(value[i]));
        return '[' + arrParts.join(',') + ']';
      }
      if (t === 'object') {
        var keys = Object.keys(value).sort();
        var objParts = [];
        for (var j = 0; j < keys.length; j++) {
          var k = keys[j];
          if (value[k] === undefined) continue;
          objParts.push(JSON.stringify(k) + ':' + stableStringify(value[k]));
        }
        return '{' + objParts.join(',') + '}';
      }
      return 'null';
    }

    function isObject(v) {
      return v !== null && typeof v === 'object' && !Array.isArray(v);
    }

    function extensionPrefix(opcode) {
      var idx = opcode.indexOf('_');
      var raw = idx >= 0 ? opcode.slice(0, idx) : opcode;
      return raw.replace(/[^\w-]/g, '-');
    }

    function addPrefixIds(set, opcode) {
      if (typeof opcode !== 'string') return;
      var prefix = extensionPrefix(opcode);
      if (!prefix || CORE_EXT[prefix]) return;
      set[prefix] = true;
    }

    function extractExtensionIds(project) {
      var ids = {};
      if (!isObject(project)) return ids;
      if (Array.isArray(project.extensions)) {
        project.extensions.forEach(function (e) {
          if (typeof e === 'string' && e) ids[e] = true;
        });
      }
      if (isObject(project.extensionURLs)) {
        Object.keys(project.extensionURLs).forEach(function (k) { if (k) ids[k] = true; });
      }
      if (Array.isArray(project.targets)) {
        project.targets.forEach(function (t) {
          if (!isObject(t) || !isObject(t.blocks)) return;
          Object.keys(t.blocks).forEach(function (bid) {
            var b = t.blocks[bid];
            if (isObject(b)) addPrefixIds(ids, b.opcode);
          });
        });
      }
      if (Array.isArray(project.monitors)) {
        project.monitors.forEach(function (m) {
          if (isObject(m)) addPrefixIds(ids, m.opcode);
        });
      }
      return ids;
    }

    function spriteFingerprint(target) {
      var copy = {};
      Object.keys(target).forEach(function (k) {
        if (k !== 'name') copy[k] = target[k];
      });
      return stableStringify(copy);
    }

    function evaluateProjectUpdate(previous, next, permissions) {
      var perms = permissions || {};
      if (perms.allowEdit === false && stableStringify(previous) !== stableStringify(next)) {
        return { allowed: false, reason: 'edit-disabled', message: '主机已关闭编辑权限', operations: [] };
      }
      var ops = [];
      function addOp(op) { if (ops.indexOf(op) < 0) ops.push(op); }
      var prevExt = extractExtensionIds(previous);
      var nextExt = extractExtensionIds(next);
      var hasAdd = false;
      var hasDel = false;
      Object.keys(nextExt).forEach(function (id) { if (!prevExt[id]) hasAdd = true; });
      Object.keys(prevExt).forEach(function (id) { if (!nextExt[id]) hasDel = true; });
      if (hasAdd) addOp('addExtension');
      if (hasDel) addOp('deleteExtension');
      if (isObject(previous.extensionURLs) && isObject(next.extensionURLs)) {
        var changedUrl = false;
        Object.keys(previous.extensionURLs).forEach(function (id) {
          if (Object.prototype.hasOwnProperty.call(next.extensionURLs, id) &&
            previous.extensionURLs[id] !== next.extensionURLs[id]) changedUrl = true;
        });
        if (changedUrl) addOp('changeExtensionURL');
      }
      if (Array.isArray(previous.targets) && Array.isArray(next.targets)) {
        var nextSprites = next.targets.filter(function (t) { return isObject(t) && t.isStage !== true; });
        var prevSprites = previous.targets.filter(function (t) { return isObject(t) && t.isStage !== true; });
        var prevNames = {};
        var nextNames = {};
        prevSprites.forEach(function (t) { prevNames[String(t.name || '')] = true; });
        nextSprites.forEach(function (t) { nextNames[String(t.name || '')] = true; });
        prevSprites.forEach(function (prevSprite) {
          var name = String(prevSprite.name || '');
          if (nextNames[name]) return;
          var fp = spriteFingerprint(prevSprite);
          var renamed = nextSprites.some(function (nextSprite) {
            var nextName = String(nextSprite.name || '');
            if (prevNames[nextName]) return false;
            return spriteFingerprint(nextSprite) === fp;
          });
          if (!renamed) addOp('deleteSprite');
        });
      }
      if (!ops.length) return { allowed: true, reason: '', message: '', operations: [] };
      var labels = {
        deleteSprite: '删除角色', addExtension: '添加扩展',
        deleteExtension: '删除扩展', changeExtensionURL: '修改扩展来源'
      };
      var denied = ops.filter(function (op) {
        if (op === 'addExtension' || op === 'changeExtensionURL') return perms.allowAddExtension === false;
        if (op === 'deleteExtension') return perms.allowDeleteExtension === false;
        if (op === 'deleteSprite') return perms.allowDeleteSprite === false;
        return false;
      });
      if (!denied.length) return { allowed: true, reason: '', message: '', operations: [] };
      var msg = '主机权限不允许：' + denied.map(function (op) { return labels[op] || op; }).join('、');
      return { allowed: false, reason: 'permission-denied', message: msg, operations: denied };
    }

    function decodeIncoming(payload) {
      if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch (e) { return null; }
      }
      if (!isObject(payload)) return null;
      if (payload.format === 'sb3') return null; // 交给服务端解码校验
      if (payload.format === 'json') {
        var d = payload.data;
        if (typeof d === 'string') {
          try { return JSON.parse(d); } catch (e) { return null; }
        }
        return isObject(d) ? d : null;
      }
      return payload;
    }

    NW.collabPolicy = {
      stableStringify: stableStringify,
      extractExtensionIds: extractExtensionIds,
      evaluateProjectUpdate: evaluateProjectUpdate,
      evaluateIncoming: function (payload, permissions) {
        var next = decodeIncoming(payload);
        if (!next) return { allowed: true, reason: '', message: '', operations: [] };
        if (!global.vm || typeof global.vm.toJSON !== 'function') {
          return { allowed: true, reason: '', message: '', operations: [] };
        }
        var prev = null;
        try { prev = JSON.parse(global.vm.toJSON()); } catch (e) { prev = null; }
        if (!prev) return { allowed: true, reason: '', message: '', operations: [] };
        return evaluateProjectUpdate(prev, next, permissions || {});
      }
    };
  })();


  /* ---------------- 订阅原生协作事件（协议 v3 类型化推送） ---------------- */
  var selfEndMark = 0;
  function installEventBridge() {
    if (!NW.rpc || typeof NW.rpc.on !== 'function') return;

    // 主机启动成功：编辑器窗口同步进入 host 协作状态
    NW.rpc.on('collab', 'host-started', function (info) {
      if (!info || info.ok === false) return;
      collab.mode = 'host';
      collab.room = info.id || null;
      collab.nickname = info.hostName || collab.nickname || '主机';
      collab.roster = (info.members && info.members.length) ? info.members : [{ name: info.hostName || '主机', avatar: info.hostAvatar || '🏠', role: 'host' }];
      collab.state = {
        isCollaborating: true,
        role: 'host',
        onlineCount: info.onlineCount || collab.roster.length || 1,
        permissions: mergePermissions(info.permissions)
      };
      pushState();
    });

    // 加入端认证成功（serverProof 已校验）：编辑器窗口同步进入 participant 协作状态
    NW.rpc.on('collab', 'joined', function (d) {
      if (!d) return;
      collab.mode = 'participant';
      collab.nickname = d.username || collab.nickname || '协作者';
      collab.roster = d.members || [];
      collab.state = {
        isCollaborating: true,
        role: 'participant',
        onlineCount: d.onlineCount || collab.roster.length || 2,
        permissions: mergePermissions(d.permissions)
      };
      pushState();
    });

    NW.rpc.on('collab', 'member-joined', function (d) {
      if (!d) return;
      if (d.members) collab.roster = d.members;
      if (typeof d.onlineCount === 'number') collab.state.onlineCount = d.onlineCount;
      else if (collab.roster) collab.state.onlineCount = collab.roster.length;
      pushState();
      if (d.username && collab.mode === 'host') toast('「' + d.username + '」加入了协作');
    });

    NW.rpc.on('collab', 'member-left', function (d) {
      if (!d) return;
      if (d.members) collab.roster = d.members;
      if (typeof d.onlineCount === 'number') collab.state.onlineCount = d.onlineCount;
      else if (collab.roster) collab.state.onlineCount = Math.max(1, collab.roster.length);
      pushState();
    });

    NW.rpc.on('collab', 'chat', function (d) {
      dispatchCallbacks('collaborationChatMessage', d);
    });

    // project-request 由 editor.js installCollabLanBridge 统一处理（走 requestProjectFromGui →
    // callbacks.collabRequestProjectJSON），这里不再重复订阅，避免一次请求导出/推送两份工程。

    NW.rpc.on('collab', 'collaboration-ended', function () {
      var isOwnHost = collab.mode === 'host' || (collab.state && collab.state.role === 'host');
      var selfEnd = isOwnHost || Date.now() - selfEndMark < 3000;
      if (!selfEnd) toast('房主已结束协作');
      dispatchCallbacks('collaborationEnded', {});
      resetState();
    });

    NW.rpc.on('collab', 'left', function (d) {
      var reason = (d && d.reason) || '';
      var selfEnd = reason === 'left' || Date.now() - selfEndMark < 3000;
      if (!selfEnd) toast('协作连接已断开：' + (reason || '未知'));
      dispatchCallbacks('collaborationEnded', {});
      resetState();
    });

    NW.rpc.on('collab', 'permission-denied', function (d) {
      if (d && d.message) toast(d.message);
      dispatchCallbacks('permissionDenied', d || {});
    });
  }
  installEventBridge();

})(typeof window !== 'undefined' ? window : globalThis);
