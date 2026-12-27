/* ==========================================================================
 * CollaborationPreload —— 让上游 collaboration.js 原样运行的鸿蒙适配层
 *
 * 上游 Electron 版通过 ipcRenderer.invoke/on 与协作窗口通信（见
 * src-preload/collaboration.js）。这里用 NW.host 的原生桥（invoke）与
 * NW.rpc.on 事件总线等价复刻同一份 API，上游渲染脚本零改动。
 *
 * 关键差异：Electron 的 startHost/joinConnect 是「发起即返回、结果走事件」，
 * 而鸿蒙原生 invoke 直接 Promise 返回结果。shim 在 Promise resolve 后主动
 * 触发对应的 onHostStarted/onJoinConnected 回调，抹平语义差异。
 * ========================================================================== */
(function (global) {
  'use strict';

  var rpc = global.NW && global.NW.rpc;

  function invoke(method, args) {
    // NWHarmony.invoke 是 harmony-bridge.js 暴露的封装，第三参接收对象（内部自行 JSON.stringify）。
    // 带就绪重试：shim 先于 harmony-bridge.js 加载，调用时桥可能尚未注入。
    return new Promise(function (resolve, reject) {
      var tries = 0;
      (function attempt() {
        var bridge = global.NWHarmony;
        if (bridge && typeof bridge.invoke === 'function') {
          bridge.invoke('collab', method, args || {}).then(resolve, reject);
        } else if (++tries > 100) {
          reject(new Error('collab bridge unavailable'));
        } else {
          setTimeout(attempt, 20);
        }
      })();
    });
  }

  /* ---- 事件订阅表：原生事件名 -> 上游回调名 ---- */
  var listeners = Object.create(null);

  function on(name, cb) {
    (listeners[name] || (listeners[name] = [])).push(cb);
  }

  function cleanError(error) {
    var msg = (error && error.message) || '';
    return String(msg).replace(/^\[\d+\]\s*/, '');
  }

  function fire(name, data) {
    (listeners[name] || []).forEach(function (cb) {
      try { cb(data); } catch (e) { /* 单个回调异常不影响其它 */ }
    });
  }

  // 本地聊天视图是否已进入：避免 startHost 本地 Promise 与原生广播重复进入聊天页
  var shimChatActive = false;
  var selfEnding = false;

  // 订阅原生 collab 事件并转译为上游回调语义
  if (rpc && typeof rpc.on === 'function') {
    // 成员加入/离开：上游页面同时订阅了 onClientJoin 与 onMemberJoined，
    // 这里只触发其中一组，避免一次加入弹出两条相同的系统提示。
    rpc.on('collab', 'member-joined', function (d) {
      fire('clientJoin', d);
    });
    rpc.on('collab', 'member-left', function (d) {
      fire('clientLeave', d);
    });
    rpc.on('collab', 'chat', function (d) {
      fire('chatMessage', d);
    });
    rpc.on('collab', 'host-started', function (info) {
      if (!info || info.ok === false || shimChatActive) return;
      shimChatActive = true;
      var members = (info.members && info.members.length) ? info.members : [{ name: info.hostName || '主机', avatar: info.hostAvatar || '🏠', role: 'host' }];
      try {
        var addrEl = global.document && global.document.getElementById('host-address');
        if (addrEl && info.ip) addrEl.textContent = info.ip + ':' + (info.port || 8080);
      } catch (_e) { /* 忽略 */ }
      fire('hostStarted', {
        success: true,
        nickname: info.hostName || '主机',
        avatar: info.hostAvatar || '🏠',
        onlineCount: info.onlineCount || members.length || 1,
        members: members,
        address: info.ip || '',
        permissions: info.permissions || {}
      });
    });
    // 客户端加入成功（认证 v3 完成且 serverProof 校验通过后才触发）
    rpc.on('collab', 'joined', function (d) {
      if (shimChatActive) return;
      shimChatActive = true;
      fire('joinConnected', {
        success: true,
        username: (d && (d.username || d.nickname)) || '',
        avatar: (d && d.avatar) || '🙂',
        hostName: (d && d.hostName) || '主机',
        hostAvatar: (d && d.hostAvatar) || '🏠',
        onlineCount: (d && d.onlineCount) || 2,
        members: (d && d.members) || [],
        permissions: (d && d.permissions) || {}
      });
    });
    // 协作结束/退出：主动 leave/endHost 不弹「连接已断开/协作已结束」模态框
    rpc.on('collab', 'left', function (d) {
      shimChatActive = false;
      if (selfEnding || (d && d.reason === 'left')) {
        selfEnding = false;
        return;
      }
      fire('collaborationEnded', { reason: 'connection-lost', detail: (d && d.reason) || '' });
    });
    rpc.on('collab', 'collaboration-ended', function (d) {
      shimChatActive = false;
      if (selfEnding) {
        selfEnding = false;
        return;
      }
      fire('collaborationEnded', d || { reason: 'host-ended' });
    });
    rpc.on('collab', 'permission-denied', function (d) {
      fire('permissionDenied', d);
    });
    // 主题变化
    rpc.on('desktop', 'theme', function (d) {
      fire('themeChanged', d);
    });
  }

  function resolveTheme() {
    try {
      var raw = global.localStorage && global.localStorage.getItem('tw:theme');
      if (raw === 'light' || raw === 'dark') return raw;
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && (parsed.gui === 'light' || parsed.gui === 'dark')) return parsed.gui;
      }
      if (global.matchMedia) {
        return global.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      }
    } catch (e) { /* 忽略 */ }
    return 'light';
  }

  global.CollaborationPreload = {
    getMode: function () {
      // 初始视图：优先显式 #collab-mode=host|join；
      // 其次从原生子窗口注入的 #nwwin=collaboration-host|join 判定（编辑器入口打开）。
      // 缺省 join。若原生会话仍在后台运行（收起浮层后重开 / 页面重载），恢复对应角色并在
      // getMode().then(showView) 之后进入聊天页。
      var mode = 'join';
      try {
        var hash = String(global.location.hash || '');
        var m = hash.match(/collab-mode=(host|join)/);
        if (m) {
          mode = m[1];
        } else {
          var w = hash.match(/nwwin=collaboration-(host|join)/);
          if (w) mode = w[1];
        }
      } catch (e) { /* 忽略 */ }
      return invoke('getSession', {}).then(function (s) {
        if (s && s.running === true && (s.role === 'host' || s.role === 'participant')) {
          var role = s.role;
          mode = role === 'host' ? 'host' : 'join';
          setTimeout(function () {
            if (shimChatActive) return;
            shimChatActive = true;
            if (role === 'host') {
              var info = s.info || {};
              var members = (s.members && s.members.length) ? s.members
                : (info.members && info.members.length ? info.members : [{ name: info.hostName || '主机', avatar: info.hostAvatar || '🏠', role: 'host' }]);
              try {
                var addrEl = global.document && global.document.getElementById('host-address');
                if (addrEl && info.ip) addrEl.textContent = info.ip + ':' + (info.port || 8080);
              } catch (_e) { /* 忽略 */ }
              fire('hostStarted', {
                success: true,
                nickname: info.hostName || '主机',
                avatar: info.hostAvatar || '🏠',
                onlineCount: info.onlineCount || members.length || 1,
                members: members,
                address: info.ip || '',
                permissions: info.permissions || {}
              });
            } else {
              var j = s.joined || {};
              fire('joinConnected', {
                success: true,
                username: j.username || '',
                avatar: j.avatar || '🙂',
                hostName: j.hostName || '主机',
                hostAvatar: j.hostAvatar || '🏠',
                onlineCount: j.onlineCount || 2,
                members: (j.members && j.members.length) ? j.members : (s.members || []),
                permissions: j.permissions || {}
              });
            }
          }, 60);
        }
        return mode;
      }, function () { return mode; });
    },

    getTheme: function () { return Promise.resolve(resolveTheme()); },

    getLocalIP: function () {
      return invoke('getLocalIP', {}).then(function (r) {
        return (r && r.ip) || '127.0.0.1';
      }).catch(function () { return '127.0.0.1'; });
    },

    discoverSessions: function (port) {
      // 原生经 TCP GET /discover 扫描局域网各主机（协议 2.1，原生通道无 CORS 限制）
      return invoke('discover', { port: port || 8080 }).then(function (r) {
        var rooms = (r && r.rooms) || [];
        var sessions = rooms.map(function (room) {
          return {
            ip: room.ip || '',
            port: room.port || port || 8080,
            hostName: room.hostName || room.nickname || '主机',
            // 原生 getInfo 字段名为 hostAvatar（非 avatar）；renderDiscovery 读 session.hostAvatar
            hostAvatar: room.hostAvatar || room.avatar || '🏠',
            avatar: room.hostAvatar || room.avatar || '🏠',
            roomName: room.roomName || '',
            onlineCount: room.onlineCount || 1
          };
        });
        return { success: true, sessions: sessions };
      }).catch(function () { return { success: false, sessions: [] }; });
    },

    startHost: function (password, port, permissions, nickname, avatar) {
      var info = {
        password: password || '',
        port: port || 8080,
        permissions: JSON.stringify(permissions || {}),
        hostName: nickname || '主机',
        hostAvatar: avatar || '🏠'
      };
      return invoke('startHost', info).then(function (r) {
        // 若原生端口被占用后顺延到其它端口，同步界面上的展示地址，保证伙伴按地址能连上
        try {
          if (r && r.port) {
            var portInput = global.document && global.document.getElementById('host-port');
            if (portInput && parseInt(portInput.value, 10) !== r.port) portInput.value = String(r.port);
            var addrEl = global.document && global.document.getElementById('host-address');
            if (addrEl && r.ip) addrEl.textContent = r.ip + ':' + r.port;
          }
        } catch (_e) { /* 界面更新失败不影响开房 */ }
        // 原生直接返回房间信息 → 主动触发 onHostStarted
        var okFlag = !!(r && (r.id || r.port || r.success !== false) && r.ok !== false);
        if (okFlag && !shimChatActive) {
          shimChatActive = true;
          fire('hostStarted', {
            success: true,
            nickname: nickname || '主机',
            avatar: avatar || '🏠',
            onlineCount: (r && r.onlineCount) || 1,
            members: (r && r.members && r.members.length) ? r.members : [{ name: nickname || '主机', avatar: avatar || '🏠', role: 'host' }],
            address: (r && r.ip) || '',
            permissions: (r && r.permissions) || permissions || {}
          });
        } else if (!okFlag) {
          fire('hostStarted', {
            success: false,
            error: (r && r.error) || '启动失败，请检查端口是否被占用'
          });
        }
        return r;
      }).catch(function (e) {
        var msg = cleanError(e) || '启动失败';
        fire('hostStarted', { success: false, error: msg });
        return { success: false, error: msg }; // 不 rethrow，避免上游裸调用产生未处理 rejection
      });
    },

    joinConnect: function (ip, port, password, nickname, avatar) {
      // 兼容用户直接把「192.168.x.x:端口」粘贴进 IP 输入框的情况
      var cleanIp = String(ip || '').trim();
      var m = /^([0-9a-fA-F.:]+):(\d{1,5})$/.exec(cleanIp);
      if (m && cleanIp.split(':').length === 2) {
        cleanIp = m[1];
        port = parseInt(m[2], 10) || port;
      }
      return invoke('join', {
        ip: cleanIp, port: port || 8080, password: password || '',
        nickname: nickname || '协作者', avatar: avatar || '🙂'
      }).then(function (r) {
        // 成功事件统一由原生 'joined' 推送（认证完成且 serverProof 校验通过后），
        // 这里不再重复触发 joinConnected，避免进入会话界面两次。
        return r;
      }).catch(function (e) {
        var msg = cleanError(e) || '连接失败';
        fire('joinConnected', { success: false, error: msg });
        return { success: false, error: msg };
      });
    },

    endHost: function () {
      selfEnding = true;
      shimChatActive = false;
      return invoke('endHost', {}).then(function (r) {
        setTimeout(function () { selfEnding = false; }, 2500);
        return r;
      }, function (e) {
        selfEnding = false;
        return { ended: false, error: cleanError(e) };
      });
    },
    leave: function () {
      selfEnding = true;
      shimChatActive = false;
      return invoke('leave', {}).then(function (r) {
        setTimeout(function () { selfEnding = false; }, 2500);
        return r;
      }, function (e) {
        selfEnding = false;
        return { left: false, error: cleanError(e) };
      });
    },
    sendMessage: function (text) {
      return invoke('sendChat', { text: text }).catch(function () { return null; });
    },

    closeWindow: function () {
      // 嵌入弹窗模式（编辑器页内 iframe）：关闭弹窗而非关闭整个编辑器窗口
      if (global.__nwEmbedded) {
        try {
          if (global.parent && global.parent !== global) {
            global.parent.postMessage({ __nwEmbedClose: true }, '*');
            return;
          }
        } catch (e) { /* 回退原生关闭 */ }
      }
      if (global.NWHarmony && typeof global.NWHarmony.close === 'function') {
        global.NWHarmony.close();
      } else if (global.NW && global.NW.host && global.NW.host.call) {
        global.NW.host.call('window', 'close', {});
      } else {
        global.close && global.close();
      }
    },

    /* ---- 事件订阅 API ---- */
    onHostStarted: function (cb) { on('hostStarted', cb); },
    onJoinConnected: function (cb) { on('joinConnected', cb); },
    onChatMessage: function (cb) { on('chatMessage', cb); },
    onClientJoin: function (cb) { on('clientJoin', cb); },
    onClientLeave: function (cb) { on('clientLeave', cb); },
    onMemberJoined: function (cb) { on('memberJoined', cb); },
    onMemberLeft: function (cb) { on('memberLeft', cb); },
    onCollaborationEnded: function (cb) { on('collaborationEnded', cb); },
    onPermissionDenied: function (cb) { on('permissionDenied', cb); },
    onFocusChat: function (cb) { on('focusChat', cb); },
    onEndRequested: function (cb) { on('endRequested', cb); },
    onLeaveRequested: function (cb) { on('leaveRequested', cb); },
    onThemeChanged: function (cb) { on('themeChanged', cb); }
  };
})(window);
