/* ==========================================================================
 * NeoWarp 网页版 — AI 助手 AIAssistantPreload 浏览器实现
 * 工程读写类能力由宿主（编辑器页面）提供；模型配置与主题走宿主的 desktop 服务。
 * 大模型请求本身由页面直接用 fetch 发出（各厂商均已开放 CORS）。
 * ========================================================================== */
(function (global) {
  'use strict';

  /* 手机远程端不加载鸿蒙 shim：preload 由页面自带的 remote-bridge.js 提供
     远程替身（局域网 HTTP 通道）。服务端伺服手机页时已剥离本文件，这里再
     判一次 BOOT 作为双保险 —— 缺失时才是本机 AI 窗口，shim 才生效。 */
  if (global.__NEOWARP_REMOTE_BOOT__ !== undefined) {
    return;
  }

  var NW = global.NW || (global.NW = {});
  var util = NW.util;
  var rpc = NW.rpc;

  function desktop (method, args, fallback) {
    if (!rpc.isAvailable()) return Promise.resolve(fallback);
    return rpc.call('desktop', method, args).catch(function () { return fallback; });
  }

  /* 跨窗口 editor 服务调用（工程读写 / callTool 等）。
 根因修复子窗口刚打开时 remoteServices 尚未通过 announce 建立，
 rpc.isAvailable() 恒为 false；旧实现直接短路返回「AI 助手需要由编辑器打开
 才能操作工程」，而 rpc.call 内部本会主动 discover 触发宿主 announce。
 这里改为：不短路，直接 call；仅在「宿主不可用」时短暂重试等待编辑器窗口就绪。 */
  function editorCallRaw (method, args, timeout) {
    if (!rpc || typeof rpc.call !== 'function') {
      return Promise.reject(new Error('需要原生桥接支持'));
    }
      var deadline = Date.now() + 15000;
    function attempt () {
      return rpc.call('editor', method, args, timeout).catch(function (error) {
        var msg = (error && error.message) || String(error);
        if (msg.indexOf('宿主不可用') >= 0 && Date.now() < deadline) {
          return new Promise(function (resolve) { setTimeout(resolve, 150); }).then(attempt);
        }
        throw error;
      });
    }
    return attempt();
  }

  function editor (method, args, timeout) {
    return editorCallRaw(method, args, timeout).then(function (result) {
      return result;
    }, function (error) {
      var msg = (error && error.message) || '编辑器未响应';
      if (msg.indexOf('宿主不可用') >= 0) {
        msg = '编辑器尚未就绪，请稍候重试（或从编辑器内打开 AI 助手）';
      }
      return { success: false, error: msg };
    });
  }

  /* --------------------------- 联网搜索（尽力而为） --------------------------- */
  function fetchWithTimeout (url, options, timeout) {
    if (typeof global.AbortController === 'function') {
      var controller = new AbortController();
      var timer = global.setTimeout(function () { controller.abort(); }, timeout || 8000);
      return fetch(url, Object.assign({}, options, { signal: controller.signal }))
        .then(function (response) {
          global.clearTimeout(timer);
          return response;
        }, function (error) {
          global.clearTimeout(timer);
          throw error;
        });
    }
    return fetch(url, options);
  }

  function searchDuckDuckGo (query) {
    var url = 'https://api.duckduckgo.com/?q=' + encodeURIComponent(query) + '&format=json&no_html=1&skip_disambig=1';
    return fetchWithTimeout(url, { method: 'GET' }, 9000)
      .then(function (response) { return response.json(); })
      .then(function (data) {
        var results = [];
        if (data && data.AbstractText) {
          results.push({
            title: data.Heading || query,
            url: data.AbstractURL || '',
            snippet: data.AbstractText
          });
        }
        (data && data.RelatedTopics ? data.RelatedTopics : []).slice(0, 8).forEach(function (topic) {
          if (topic && topic.FirstURL && topic.Text) {
            results.push({ title: topic.Text.split(' - ')[0], url: topic.FirstURL, snippet: topic.Text });
          }
        });
        return results;
      });
  }

  /* ==================== SOLO 工具（鸿蒙版本地实现） ====================
 上游 SOLO 的 create_project（新建工程）与 js 文件工具由 Electron 主进程
 处理（src-main/windows/solo.js）；鸿蒙版没有主进程 JS 层，编辑器端工具
 调度器也不含它们，直接转发会得到「Unknown tool」。这里在 AI shim 内
 本地实现，与上游语义保持一致：
 - createProject(sb3)：组装默认素材空白工程，经编辑器既有链路挂载；
 - createProject(js)：js 文件写入应用存储（localStorage，与选工程一致）；
 - readJsFile / writeJsFile / editJsFile：读写当前 js 工程内容；
 - getAIChangeStatus / undoAIChanges / dropAIChanges：仅 js 工程时本地处理
 （sb3 工程的撤销日志在编辑器 VM 侧，继续转发编辑器）。 */

  var SOLO_ASSET_BASE = '/assets/solo-defaults/';
  var SOLO_JS_KEY_PREFIX = 'nw:solo:js:';

  function sanitizeSoloName (name, fallback) {
    var cleaned = String(name || '')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    return cleaned || fallback;
  }

  /* ---------------- CRC32 与 STORE（不压缩）zip 打包 ---------------- */
  var CRC_TABLE = (function () {
    var table = new Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32 (bytes) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function pushU16 (arr, v) { arr.push(v & 0xFF, (v >>> 8) & 0xFF); }
  function pushU32 (arr, v) { arr.push(v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF); }

  /* entries: [{ name, bytes }] → Uint8Array（标准 STORE zip，scratch-vm 的 JSZip 可直接读） */
  function buildStoreZip (entries) {
    var localParts = [], centralParts = [], offset = 0;
    entries.forEach(function (e) {
      var nameBytes = new TextEncoder().encode(e.name);
      var crc = crc32(e.bytes);
      var lh = [];
      pushU32(lh, 0x04034b50);
      pushU16(lh, 20); pushU16(lh, 0); pushU16(lh, 0); /* 版本20 / 标志 / STORE */
      pushU16(lh, 0); pushU16(lh, 0);                  /* 修改时间/日期 */
      pushU32(lh, crc); pushU32(lh, e.bytes.length); pushU32(lh, e.bytes.length);
      pushU16(lh, nameBytes.length); pushU16(lh, 0);
      localParts.push(new Uint8Array(lh), nameBytes, e.bytes);
      var ch = [];
      pushU32(ch, 0x02014b50);
      pushU16(ch, 20); pushU16(ch, 20); pushU16(ch, 0); pushU16(ch, 0);
      pushU16(ch, 0); pushU16(ch, 0);
      pushU32(ch, crc); pushU32(ch, e.bytes.length); pushU32(ch, e.bytes.length);
      pushU16(ch, nameBytes.length);
      pushU16(ch, 0); pushU16(ch, 0); pushU16(ch, 0); pushU16(ch, 0);
      pushU32(ch, 0); pushU32(ch, offset);
      centralParts.push(new Uint8Array(ch), nameBytes);
      offset += lh.length + nameBytes.length + e.bytes.length;
    });
    var centralSize = centralParts.reduce(function (s, p) { return s + p.length; }, 0);
    var eocd = [];
    pushU32(eocd, 0x06054b50);
    pushU16(eocd, 0); pushU16(eocd, 0);
    pushU16(eocd, entries.length); pushU16(eocd, entries.length);
    pushU32(eocd, centralSize); pushU32(eocd, offset);
    pushU16(eocd, 0);
    var all = localParts.concat(centralParts, [new Uint8Array(eocd)]);
    var total = all.reduce(function (s, p) { return s + p.length; }, 0);
    var out = new Uint8Array(total);
    var pos = 0;
    all.forEach(function (p) { out.set(p, pos); pos += p.length; });
    return out;
  }

  function fetchSoloAsset (file) {
    return fetch(SOLO_ASSET_BASE + file).then(function (r) {
      if (!r.ok) throw new Error('asset missing');
      return r.text();
    });
  }

  /* 与上游 solo.js buildBlankSb3 完全一致的空白工程（默认白背景 + 默认小猫） */
  function buildBlankSb3 () {
    var enc = new TextEncoder();
    var projectJSON = {
      targets: [
        {
          isStage: true, name: 'Stage', variables: {}, lists: {}, broadcasts: {},
          blocks: {}, comments: {}, currentCostume: 0,
          costumes: [{
            name: 'backdrop1',
            assetId: 'cd21514d0531fdffb22204e0ec5ed84a',
            md5ext: 'cd21514d0531fdffb22204e0ec5ed84a.svg',
            dataFormat: 'svg',
            rotationCenterX: 240,
            rotationCenterY: 180
          }],
          sounds: [], volume: 100, layerOrder: 0, tempo: 60,
          videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null
        },
        {
          isStage: false, name: 'Sprite1', variables: {}, lists: {}, broadcasts: {},
          blocks: {}, comments: {}, currentCostume: 0,
          costumes: [{
            name: 'costume1',
            assetId: '927d672925e7b99f7813735c484c6922',
            md5ext: '927d672925e7b99f7813735c484c6922.svg',
            dataFormat: 'svg',
            bitmapResolution: 1,
            rotationCenterX: 30.74937882782359,
            rotationCenterY: 45.23841652903746
          }],
          sounds: [], volume: 100, layerOrder: 1, visible: true,
          x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'
        }
      ],
      monitors: [], extensions: [],
      meta: { semver: '3.0.0', vm: '2.3.0', agent: 'NeoWarp' }
    };
    var projBytes = enc.encode(JSON.stringify(projectJSON));
    return Promise.all([
      fetchSoloAsset('backdrop.svg').catch(function () { return null; }),
      fetchSoloAsset('sprite.svg').catch(function () { return null; })
    ]).then(function (assets) {
      var entries = [{ name: 'project.json', bytes: projBytes }];
      if (assets[0]) entries.push({ name: 'cd21514d0531fdffb22204e0ec5ed84a.svg', bytes: enc.encode(assets[0]) });
      if (assets[1]) entries.push({ name: '927d672925e7b99f7813735c484c6922.svg', bytes: enc.encode(assets[1]) });
      return buildStoreZip(entries);
    });
  }

  function bytesToBase64 (bytes) {
    var chunk = 0x8000;
    var parts = [];
    for (var i = 0; i < bytes.length; i += chunk) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
    }
    return global.btoa(parts.join(''));
  }

  /* ---------------- SOLO 状态同步 ---------------- */
  function getCurrentSoloProject () {
    try {
      if (global.SoloPreload && typeof global.SoloPreload.getState === 'function') {
        return global.SoloPreload.getState().then(function (s) {
          return (s && s.project) || null;
        });
      }
    } catch (_e) { /* 非 SOLO 页面 */ }
    return Promise.resolve(null);
  }

  function syncSoloState (project, sb3Data) {
    try {
      if (global.SoloPreload && typeof global.SoloPreload.adoptProject === 'function') {
        var payload = { project: project, unsaved: false };
        if (sb3Data) payload.data = sb3Data;
        global.SoloPreload.adoptProject(payload);
      }
    } catch (_e) { /* 忽略 */ }
  }

  /* ---------------- create_project ---------------- */
  var SOLO_CREATED_MESSAGE = 'Project created. It is now the active project — continue with the regular tools.';

  function createSoloProject (params) {
    var type = params && params.type === 'js' ? 'js' : params && params.type === 'sb3' ? 'sb3' : null;
    if (!type) {
      return Promise.resolve({ success: false, error: 'type must be "sb3" or "js"' });
    }
    var base = sanitizeSoloName(params && params.name, 'Untitled');
    if (type === 'js') {
      /* js 工程：重名自动追加序号，绝不覆盖已有文件（与上游一致） */
      var candidate = base + '.js';
      var counter = 2;
      try {
        while (global.localStorage.getItem(SOLO_JS_KEY_PREFIX + candidate) !== null) {
          candidate = base + ' (' + counter + ').js';
          counter++;
        }
      } catch (_e) { /* localStorage 不可用时直接用原名 */ }
      var content = typeof (params && params.content) === 'string' && params.content.trim() ?
        params.content :
        '// ' + candidate + ' — NeoWarp SOLO\n// Describe what this extension should do to the AI and it will write the code here.\n';
      var syntax = checkJsSyntax(content);
      if (!syntax.ok) {
        return Promise.resolve({ success: false, error: 'The code has a syntax error and was NOT written: ' + syntax.error });
      }
      try {
        global.localStorage.setItem(SOLO_JS_KEY_PREFIX + candidate, content);
      } catch (e) {
        return Promise.resolve({ success: false, error: '写入工程文件失败：' + ((e && e.message) || e) });
      }
      var jsProject = { type: 'js', name: candidate, path: candidate };
      syncSoloState(jsProject);
      return Promise.resolve({ success: true, data: { project: jsProject, message: SOLO_CREATED_MESSAGE } });
    }
    /* sb3 工程：组装空白 sb3 → 编辑器 openProjectFromSolo 挂载 */
    var sb3Name = base + '.sb3';
    return buildBlankSb3().then(function (zipBytes) {
      var zipB64 = bytesToBase64(zipBytes);
      return editorCallRaw('openProjectFromSolo', [sb3Name, bytesToBase64(zipBytes)], 180000).then(function (res) {
        if (res && res.success === false) {
          throw new Error((res && res.error) || '编辑器无法打开该工程');
        }
        var sb3Project = { type: 'sb3', name: sb3Name, path: sb3Name };
        // 连同工程原文一起交给 SOLO 状态，供会话切换时按记录重新打开
        syncSoloState(sb3Project, zipB64);
        return { success: true, data: { project: sb3Project, message: SOLO_CREATED_MESSAGE } };
      });
    }).catch(function (error) {
      return { success: false, error: '创建工程失败：' + ((error && error.message) || error) };
    });
  }

  /* ---------------- js 工程文件工具 ---------------- */
  function readSoloJs (name) {
    try {
      var v = global.localStorage.getItem(SOLO_JS_KEY_PREFIX + name);
      return (typeof v === 'string') ? v : '';
    } catch (_e) {
      return '';
    }
  }

  function writeSoloJs (name, content) {
    try {
      global.localStorage.setItem(SOLO_JS_KEY_PREFIX + name, content);
      return true;
    } catch (_e) {
      return false;
    }
  }

  function checkJsSyntax (code) {
    try {
      new Function(code);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  }

  function jsReadFile (params) {
    return getCurrentSoloProject().then(function (p) {
      if (!p || p.type !== 'js') {
        return { success: false, error: 'No js project is loaded' };
      }
      var full = readSoloJs(p.name);
      var lines = full.split(/\r\n|\r|\n/);
      var startLine = params && params.start_line !== undefined ? params.start_line : params && params.startLine;
      var endLine = params && params.end_line !== undefined ? params.end_line : params && params.endLine;
      var wantsRange = startLine !== undefined || endLine !== undefined;
      var content = full;
      var s = Math.max(1, parseInt(startLine, 10) || 1);
      var e = Math.min(lines.length, parseInt(endLine, 10) || lines.length);
      if (wantsRange) {
        if (s > e) return { success: false, error: 'Invalid line range' };
        content = lines.slice(s - 1, e).join('\n');
      }
      /* 单段读取上限，防止一次要来半个文件（对齐上游 JS_READ_LIMIT） */
      var truncated = false;
      if (content.length > 20000) {
        content = content.substring(0, 20000);
        truncated = true;
      }
      var data = {
        name: p.name,
        path: p.path || p.name,
        content: content,
        truncated: truncated,
        totalLines: lines.length,
        startLine: wantsRange ? s : 1,
        endLine: wantsRange ? e : lines.length
      };
      if (truncated && !wantsRange) {
        data.hint = 'The file is longer than the limit, so only the beginning was returned. Pass start_line and end_line to read other parts.';
      }
      return { success: true, data: data };
    });
  }

  function jsWriteFile (content, sessionId, skipSyntaxCheck) {
    return getCurrentSoloProject().then(function (p) {
      if (!p || p.type !== 'js') {
        return { success: false, error: 'No js project is loaded' };
      }
      if (typeof content !== 'string' || !content.length) {
        return { success: false, error: 'content must be a non-empty string' };
      }
      var syntax = skipSyntaxCheck ? { ok: true } : checkJsSyntax(content);
      if (!syntax.ok) {
        return {
          success: false,
          error: 'The code has a syntax error and was NOT written: ' + syntax.error + '. Fix it and send the complete file again.'
        };
      }
      var before = readSoloJs(p.name);
      if (!writeSoloJs(p.name, content)) {
        return { success: false, error: '写入工程文件失败' };
      }
      recordJsWrite(sessionId, before, content);
      syncSoloState(p);
      return { success: true, data: { path: p.path || p.name, bytes: new TextEncoder().encode(content).length } };
    });
  }

  function jsEditFile (params, sessionId) {
    return getCurrentSoloProject().then(function (p) {
      if (!p || p.type !== 'js') {
        return { success: false, error: 'No js project is loaded' };
      }
      var oldText = String((params && params.old_text) || '');
      var newText = String((params && params.new_text) || '');
      if (!oldText) {
        return { success: false, error: 'old_text is required' };
      }
      var content = readSoloJs(p.name);
      var occurrences = oldText ? content.split(oldText).length - 1 : 0;
      if (occurrences === 0) {
        return { success: false, error: 'old_text not found in file. Read the file again and copy the passage exactly as it appears.' };
      }
      if (occurrences > 1 && !(params && params.replace_all)) {
        return {
          success: false,
          error: 'old_text appears ' + occurrences + ' times. Include a few more lines to make it unique, or pass replace_all: true.'
        };
      }
      var updated = (params && params.replace_all) ? content.split(oldText).join(newText) : content.replace(oldText, newText);
      var syntax = checkJsSyntax(updated);
      if (!syntax.ok) {
        return { success: false, error: 'The edited code has a syntax error and was NOT written: ' + syntax.error };
      }
      if (!writeSoloJs(p.name, updated)) {
        return { success: false, error: '写入工程文件失败' };
      }
      recordJsWrite(sessionId, content, updated);
      syncSoloState(p);
      return { success: true, data: { path: p.path || p.name, bytes: new TextEncoder().encode(updated).length } };
    });
  }

  /* ---------------- js 工程撤销日志（内存，重开页面后清空） ---------------- */
  var jsWriteLog = [];

  function recordJsWrite (sessionId, before, after) {
    if (!sessionId) return;
    jsWriteLog.push({ sessionId: sessionId, at: Date.now(), before: before, after: after });
    /* 只留最近若干次写入，长对话不至于把源码攒满内存 */
    if (jsWriteLog.length > 100) jsWriteLog.shift();
  }

  function jsUndoTools (method, params, meta) {
    var sessionId = (params && params.sessionId) || (meta && meta.sessionId) || 'default';
    if (method === 'getAIChangeStatus') {
      var entries = jsWriteLog.filter(function (entry) { return entry.sessionId === sessionId; });
      return Promise.resolve({ success: true, data: {
        count: entries.length,
        toolCount: entries.length,
        tools: entries.length ? ['write_js_file', 'edit_js_file'] : [],
        updatedAt: entries.length ? entries[entries.length - 1].at : 0
      } });
    }
    if (method === 'dropAIChanges') {
      var before = jsWriteLog.length;
      jsWriteLog = jsWriteLog.filter(function (entry) { return entry.sessionId !== sessionId; });
      return Promise.resolve({ success: true, data: { dropped: jsWriteLog.length !== before } });
    }
    /* undoAIChanges：从最新一次写入往回退；文件内容仍等于 AI 写完的那一版才回退，
 用户自己改过就停下并如实上报（与上游一致）。 */
    return getCurrentSoloProject().then(function (p) {
      var entries = jsWriteLog.filter(function (entry) { return entry.sessionId === sessionId; });
      if (!entries.length) {
        return { success: false, error: 'No AI changes to undo in this chat' };
      }
      if (!p || p.type !== 'js') {
        return { success: false, error: 'No js project is loaded' };
      }
      var current = readSoloJs(p.name);
      var working = current;
      var reverted = 0;
      var conflicts = [];
      for (var i = entries.length - 1; i >= 0; i--) {
        var entry = entries[i];
        if (entry.before === null) {
          conflicts.push({ unit: p.name, tool: 'write_js_file' });
          continue;
        }
        if (working !== entry.after) {
          conflicts.push({ unit: p.name, tool: 'write_js_file' });
          continue;
        }
        if (!writeSoloJs(p.name, entry.before)) {
          return { success: false, error: '写入工程文件失败' };
        }
        working = entry.before;
        reverted++;
      }
      jsWriteLog = jsWriteLog.filter(function (entry) { return entry.sessionId !== sessionId; });
      return { success: true, data: {
        reverted: reverted,
        conflicts: conflicts.length,
        conflictDetails: conflicts.slice(0, 20),
        tools: reverted ? ['write_js_file', 'edit_js_file'] : []
      } };
    });
  }

  var AiAssistantPreload = {
    /* ------------------------ 工程读写 ------------------------ */
    // 与桌面版一致：只要工程快照（带编号的 DSL）和扩展积木词典，不要整份工程 JSON
    getProjectCode: function () {
      return editorCallRaw('getProjectCode', [{ snapshotOnly: true }], 60000).catch(function () { return null; });
    },

    /* NeoWarp AI 工程编号（按项目隔离会话）：初始化只读；首次发消息时由
 getProjectCode 在编辑器分配并回传 projectId，同时经广播同步切换 */
    getProjectId: function () {
      return editorCallRaw('getProjectId', [], 20000).catch(function () { return null; });
    },

    onProjectIdChanged: function (callback) {
      rpc.on('editor', 'aiProjectId', function (data) {
        try { callback({ projectId: (data && data.projectId) || null }); } catch (_e) { /* 忽略 */ }
      });
    },

    applyProject: function (projectJSON, sessionId) {
      return editor('applyProject', [projectJSON, sessionId], 120000);
    },

    applySprite: function (spriteJSON, targetId, sessionId) {
      return editor('applySprite', [spriteJSON, targetId, sessionId], 120000);
    },

    getSpriteLibrary: function () {
      return editorCallRaw('getSpriteLibrary', [], 30000).catch(function () { return null; });
    },

    callTool: function (toolName, params, meta) {
      /* SOLO 专属工具（上游由主进程处理）：本地实现，见文件顶部说明 */
      if (toolName === 'createProject') return createSoloProject(params);
      if (toolName === 'readJsFile') return jsReadFile(params);
      if (toolName === 'writeJsFile') return jsWriteFile(params && params.content, meta && meta.sessionId);
      if (toolName === 'editJsFile') return jsEditFile(params, meta && meta.sessionId);
      /* 撤销三件套：js 工程本地处理；sb3 工程的日志在编辑器 VM 侧，照旧转发 */
      if (toolName === 'getAIChangeStatus' || toolName === 'undoAIChanges' || toolName === 'dropAIChanges') {
        return getCurrentSoloProject().then(function (p) {
          if (p && p.type === 'js') return jsUndoTools(toolName, params, meta);
          return editor('callTool', [toolName, params, meta], 300000);
        });
      }
      return editor('callTool', [toolName, params, meta], 300000);
    },

    /* -------------------- 统一的 AI 模型配置存储 -------------------- */
    getModelConfigs: function () {
      return desktop('getAiModelConfigs', [], { configs: [], activeId: null });
    },

    saveModelConfigs: function (payload) {
      return desktop('saveAiModelConfigs', [payload], { configs: [], activeId: null });
    },

    onAiModelConfigsChanged: function (callback) {
      rpc.on('desktop', 'aiModelConfigs', callback);
    },

    openDesktopSettings: function (section) {
      return desktop('openDesktopSettings', [section || ''], false);
    },

    /* ---------------- AI 工作流设置（Plan / Spec / Goal） ----------------
 * 与桌面版一致：复用全局设置的 aiWorkflow / aiWorkflowDocsDir 两个字段。
 * 文档落盘走原生桥（ai.saveWorkflowDoc），写入应用沙箱的
 * ai-workflow-docs/<任务名>/ 目录；docsDir 为空表示不落盘。 */
    getWorkflowSettings: function () {
      return desktop('getWorkflowSettings', [], { workflow: 'none', docsDir: '' });
    },

    saveWorkflowSettings: function (payload) {
      return desktop('saveWorkflowSettings', [payload || {}], { workflow: 'none', docsDir: '' });
    },

    onWorkflowSettingsChanged: function (callback) {
      rpc.on('desktop', 'workflowSettings', callback);
    },

    pickWorkflowDocsDir: function () {
      if (!rpc.isAvailable()) {
        return Promise.resolve({ success: false, error: '需要原生桥接支持' });
      }
      return rpc.call('ai', 'pickWorkflowDocsDir', [{}]).catch(function (error) {
        return { success: false, error: (error && error.message) || String(error) };
      });
    },

    saveWorkflowDoc: function (payload) {
      if (!rpc.isAvailable()) {
        return Promise.resolve({ success: false, error: '需要原生桥接支持' });
      }
      var data = payload || {};
      return rpc.call('ai', 'saveWorkflowDoc', [{
        folder: data.folder || '',
        file: data.file || '',
        content: data.content || ''
      }]).catch(function (error) {
        return { success: false, error: (error && error.message) || String(error) };
      });
    },

    openWorkflowDocsDir: function () {
      // 沙箱目录没有系统文件管理器入口，提示保存位置即可
      return desktop('getWorkflowSettings', [], { docsDir: '' }).then(function (s) {
        util.toast('工作流文档保存在应用目录 ai-workflow-docs/' + (s && s.docsDir ? '' : '（未开启落盘）'));
        return { success: true };
      });
    },

    /* ---------------- 导出对话 JSONL（复用系统保存框） ---------------- */
    exportConversationJsonl: function (payload) {
      var data = payload || {};
      if (!data.content) {
        return Promise.resolve({ success: false, error: '导出内容为空' });
      }
      if (!rpc.isAvailable()) {
        return Promise.resolve({ success: false, error: '需要原生桥接支持' });
      }
      // 文本 → UTF-8 → base64（原生侧统一按字节落盘）
      var bytes = new global.TextEncoder().encode(data.content);
      var binary = '';
      for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      var b64 = global.btoa(binary);
      return rpc.call('ai', 'exportConversationJsonl', [{
        defaultName: data.defaultName || 'conversation.jsonl',
        contentBase64: b64
      }]).catch(function (error) {
        return { success: false, error: (error && error.message) || String(error) };
      });
    },

    setPhoneMaxClients: function (max) {
      /* 鸿蒙：上限持久在原生伺服器（名额只影响之后的接入） */
      var nat = global.NWHarmony;
      if (nat && typeof nat.invoke === 'function') {
        return nat.invoke('ai', 'phoneSetMaxClients', { max: max }).then(function () {
          return true;
        }).catch(function () {
          return false;
        });
      }
      return desktop('setPhoneMaxClients', [max], false);
    },

    /* ── 手机命令队列：/api/cmd 只排队，页面轮询取件在自身上下文执行 ──
       原生 socket 回调线程不能跨线程执行页面 JS（华为文档：runJavaScript
       必须在 UI 线程调用），排队 + 页面轮询是线程安全的正确姿势。 */
    pollPhoneCommands: function () {
      var nat = global.NWHarmony;
      if (nat && typeof nat.invoke === 'function') {
        return nat.invoke('ai', 'phonePendingCommands', {}).then(function (res) {
          if (typeof res === 'string') {
            try { res = JSON.parse(res); } catch (e) { res = []; }
          }
          return Array.isArray(res) ? res : [];
        }).catch(function () {
          return [];
        });
      }
      // 桌面版有自己的原生 IPC 通道；纯网页部署无手机远控
      return Promise.resolve([]);
    },

    phoneCommandResult: function (id, ok, error) {
      var nat = global.NWHarmony;
      if (nat && typeof nat.invoke === 'function') {
        nat.invoke('ai', 'phoneCommandResult', { id: id, ok: ok !== false, error: error || '' })
          .catch(function () {});
      }
    },

    /* ------------------------ 主题与语言 ------------------------ */
    getTheme: function () {
      return desktop('getTheme', [], util.resolveTheme());
    },

    getLocale: function () {
      return desktop('getLocale', [], util.resolveLocale());
    },

    onThemeChanged: function (callback) {
      rpc.on('desktop', 'theme', callback);
    },

    onLocaleChanged: function (callback) {
      rpc.on('desktop', 'locale', callback);
    },

    removeThemeListener: function () { /* 事件由宿主统一广播，无需逐个解绑 */ },
    removeLocaleListener: function () { /* 同上 */ },

    onProjectCodeResponse: function (callback) {
      rpc.on('editor', 'projectCode', callback);
    },

    /* ------------------------ 联网搜索 ------------------------ */
    webSearch: function (query) {
      if (!query) return Promise.resolve({ success: false, error: '搜索词为空' });
      return searchDuckDuckGo(query).then(function (results) {
        if (!results.length) {
          return { success: false, error: '没有检索到结果（网页版的联网能力受浏览器跨域限制）' };
        }
        return { success: true, results: results };
      }, function (error) {
        return { success: false, error: '网页版联网搜索不可用：' + ((error && error.message) || error) };
      });
    },

    /* -------------------- AI 代理（鸿蒙版直连，不走 tw-ai-proxy） --------------------
 上游 aiFetch 先尝试 tw-ai-proxy:// 由桌面主进程转发；鸿蒙 ArkWeb 没有该协议
 处理器。这里显式让 getAiProxyToken 拒绝，使 aiFetch 立即回退到 fetch(endpoint)
 直连各厂商端点（配合已放开的 JS 白名单 / 原生拦截 / CSP，可正常出网）。 */
    getAiProxyToken: function () {
      return Promise.reject(new Error('HarmonyOS 直连模式，无需代理令牌'));
    },

    /* -------------------- 手机远程（WebRTC 房间） -------------------- */
    getPhoneLink: function () {
      /* 鸿蒙：原生远控服务直接给出带配对码的可扫 URL（每次打开弹层换新码，
         旧码立即作废）与当前设备数；扫码兑换会话 Cookie 后进入与平板一致的
         AI 页面（remote-bridge 远程模式）。无原生桥（纯网页部署）时走
         WebRTC 房间（网页版链路）。 */
      var nat = global.NWHarmony;
      if (nat && typeof nat.invoke === 'function') {
        return nat.invoke('ai', 'phonePageServer', {}).then(function (res) {
          if (typeof res === 'string') {
            try { res = JSON.parse(res); } catch (_e) { res = null; }
          }
          if (!res || !res.ok || !res.urls || !res.urls.length) {
            return { ok: false, error: (res && res.error) || '局域网远控服务未启动' };
          }
          return { ok: true, urls: res.urls, clients: res.clients || 0, maxClients: res.maxClients || 0 };
        }).catch(function (error) {
          return { ok: false, error: (error && error.message) ? String(error.message) : '局域网远控服务调用失败' };
        });
      }
      var remote = NW.remote;
      if (!remote || !remote.isAvailable()) {
        return Promise.resolve({ ok: false, error: '当前浏览器不支持 WebRTC 远控' });
      }
      return NW.phoneSync.ensureHost().then(function (host) {
        return { ok: true, urls: [host.url], clients: host.clients };
      }).catch(function (error) {
        return { ok: false, error: (error && error.message) || String(error) };
      });
    },
    phoneSyncBroadcast: function (payload) {
      /* 鸿蒙：事件经原生转发给所有已配对手机（SSE）。history 的完整快照可能
         数 MB，超出桥单次调用的 2MB 限制——只送触发信号，原生直接从 AI 窗口
         拉最新快照广播；纯网页部署（无原生桥）走 WebRTC 广播。 */
      var nat = global.NWHarmony;
      if (nat && typeof nat.invoke === 'function') {
        var kind = (payload && payload.kind) || 'history';
        var data = (payload && payload.data) || {};
        var body = { kind: kind, data: data };
        try {
          if (JSON.stringify(body).length > 512 * 1024) {
            body = { kind: kind, big: true };
          }
        } catch (e) {
          body = { kind: kind, big: true };
        }
        nat.invoke('ai', 'phoneSyncPush', body).catch(function () {});
        return;
      }
      if (NW.phoneSync) NW.phoneSync.broadcastPush(payload);
    },
    onPhoneClientsChanged: function (callback) {
      /* 双路注册：原生在设备接入/断开时调 window.__nwPhoneClients(n)；
         纯网页部署走 WebRTC 的 clients 回调。 */
      global.__nwPhoneClients = function (n) {
        try { callback({ count: n }); } catch (e) { void e; }
      };
      if (NW.phoneSync) NW.phoneSync.onClients(callback);
    },

    /* ------------------------ 窗口控制 ------------------------ */
    closeWindow: function () {
      if (rpc.postToHost({ __nw: 1, t: 'close' })) return Promise.resolve(true);
      try { global.close(); } catch (e) { /* 忽略 */ }
      return Promise.resolve(true);
    }
  };

  global.AIAssistantPreload = AiAssistantPreload;
})(window);
