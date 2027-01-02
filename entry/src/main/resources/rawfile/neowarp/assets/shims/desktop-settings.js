/* ==========================================================================
 * NeoWarp 网页版 — 桌面设置 DesktopSettingsPreload 浏览器实现
 * 桌面版 init 是同步 IPC（sendSync），网页版同步返回本地数据，
 * 其余 setter 写入浏览器存储并广播给其它窗口。
 * ========================================================================== */
(function (global) {
  'use strict';

  var NW = global.NW || (global.NW = {});
  var util = NW.util;
  var storage = NW.storage;
  var rpc = NW.rpc;

  var STRINGS = global.NW_DESKTOP_SETTINGS_STRINGS || {};
  var VERSION = global.NW_VERSION || '2.0.0';

  /* HomePreload 读取的品牌键名，与主页保持一致 */
  var BRAND_KEYS = {
    logo: 'neowarp:homeLogo',
    logoText: 'neowarp:homeLogoText',
    background: 'neowarp:homeBackground'
  };

  function getBranding () {
    return {
      homeLogo: util.readLocal(BRAND_KEYS.logo, ''),
      homeLogoText: util.readLocal(BRAND_KEYS.logoText, ''),
      homeBackground: util.readLocal(BRAND_KEYS.background, '')
    };
  }

  function setBrandingValue (key, value) {
    if (value === null || value === undefined || value === '') {
      util.writeLocal(key, null);
    } else {
      util.writeLocal(key, value);
    }
    util.broadcast('branding', getBranding());
  }

  function collectSettings () {
    var stored = storage.getSettings();
    var branding = getBranding();
    return {
      // 网页版没有安装包更新通道，但保留手动检查入口
      updateCheckerAllowed: true,
      updateChecker: stored.updateChecker,
      uiTheme: stored.uiTheme,
      locale: util.resolveLocale(),
      toolbarHeight: stored.toolbarHeight === 'narrow' ? 'narrow' : 'normal',
      microphone: stored.microphone,
      camera: stored.camera,
      hardwareAcceleration: true,
      backgroundThrottling: true,
      bypassCORS: stored.bypassCORS,
      spellchecker: stored.spellchecker,
      exitFullscreenOnEscape: stored.exitFullscreenOnEscape,
      richPresenceAvailable: false,
      richPresence: stored.richPresence,
      // 同步上游 新增设置项（鸿蒙上仅持久化，无系统级效果）
      compactWindowStyle: stored.compactWindowStyle !== false,
      contextMenuGlass: stored.contextMenuGlass === true,
      crashDumps: stored.crashDumps || 'off',
      fileAssociations: [],
      codeAreaBackgroundImage: util.readLocal('neowarp:codeBg', null),
      stageAreaBackgroundImage: util.readLocal('neowarp:stageBg', null),
      topBarDeviceStats: stored.topBarDeviceStats,
      homeLogo: branding.homeLogo,
      homeLogoText: branding.homeLogoText,
      homeBackground: branding.homeBackground,
      showRecentProjects: stored.showRecentProjects,
      // 上游 1801df0：网页/鸿蒙无系统托盘，隐藏「关闭主页时最小化到托盘」开关
      closeHomeToTray: false,
      closeHomeToTraySupported: false
    };
  }

  function compareVersions (a, b) {
    var left = String(a || '').replace(/^v/, '').split('.');
    var right = String(b || '').replace(/^v/, '').split('.');
    for (var i = 0; i < Math.max(left.length, right.length); i++) {
      var x = parseInt(left[i], 10) || 0;
      var y = parseInt(right[i], 10) || 0;
      if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
  }

  function checkUpdatesViaGitHub () {
    /* 更新检查器改查鸿蒙版仓库（原来查的是桌面版主仓库） */
    var url = 'https://api.github.com/repos/NeoWarpEditor/NeoWarp-for-HarmonyOS/releases/latest';
    return fetch(url, { headers: { Accept: 'application/vnd.github+json' } })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
      })
      .then(function (release) {
        var latest = release.tag_name || release.name || '';
        return {
          error: null,
          hasUpdate: compareVersions(latest, VERSION) > 0,
          latestVersion: latest,
          releaseUrl: release.html_url || 'https://github.com/NeoWarpEditor/NeoWarp-for-HarmonyOS/releases/latest'
        };
      });
  }

  global.DesktopSettingsPreload = {
    init: function () {
      var locale = util.resolveLocale();
      var strings = STRINGS[locale] || STRINGS[locale.split('-')[0]] || STRINGS.zh || STRINGS.en || {};
      return {
        locale: locale,
        strings: strings,
        version: VERSION,
        settings: collectSettings()
      };
    },

    getTheme: function () { return Promise.resolve(util.resolveTheme()); },
    onThemeChanged: function (callback) { rpc.on('desktop', 'theme', callback); },

    /* ------------------------------ 常规设置 ------------------------------ */
    setUITheme: function (uiTheme) {
      storage.setSetting('uiTheme', uiTheme);
      // 与 Scratch 的主题偏好打通，让编辑器立即跟随
      if (uiTheme === 'light' || uiTheme === 'dark') {
        util.writeLocal('tw:theme', uiTheme);
      } else {
        util.writeLocal('tw:theme', 'system');
      }
      var apply = function () {
        NW.applyThemeToDocument(util.resolveTheme());
        if (NW.host) NW.host.notifyAppearanceChanged();
        util.broadcast('theme', { theme: util.resolveTheme() });
      };
      // 取原生 theme 服务（register 后已扁平挂在 NW.host.theme，getService 兜底）
      var themeSvc = null;
      if (NW.host) {
        themeSvc = NW.host.theme || (typeof NW.host.getService === 'function' ? NW.host.getService('theme') : null);
      }
      if (themeSvc && typeof themeSvc.applyColorMode === 'function') {
        // 跟随系统把选择应用到 HarmonyOS 应用级颜色模式：
        // light/dark 固定，system → COLOR_MODE_NOT_SET（真正跟随系统）。
        // 应用色模式改变后立即回读系统真实深浅色刷新 tw:system-color，
        // 再应用主题并广播，保证「跟随系统」即时生效且不被旧缓存拖住。
        themeSvc.applyColorMode({ theme: uiTheme }).then(function () {
          if (uiTheme !== 'system' || typeof themeSvc.getSystemColor !== 'function') {
            apply();
            return;
          }
          return themeSvc.getSystemColor().then(function (r) {
            var t = r && r.theme ? r.theme : null;
            if (t === 'light' || t === 'dark') {
              util.writeLocal('tw:system-color', t);
            }
            apply();
          });
        }).catch(function () { apply(); });
      } else {
        apply();
      }
      return Promise.resolve(null);
    },

    setUpdateChecker: function (value) { storage.setSetting('updateChecker', value); return Promise.resolve(null); },

    /* 语言切换：与编辑器 tw:locale 打通，写回后宿主会自动广播 locale 事件 */
    setLocale: function (locale) {
      if (!locale) return Promise.resolve(null);
      util.writeLocal('tw:locale', String(locale));
      if (NW.host) NW.host.notifyAppearanceChanged();
      util.broadcast('locale', { locale: String(locale) });
      return Promise.resolve(null);
    },

    /* 分区跳转（AI 页「打开桌面设置」直达指定分区）：
 1) 监听宿主广播；2) 读取 openDesktopSettings 留下的 pending（窗口刚开时广播会丢） */
    onNavigateTo: function (callback) {
      if (typeof callback !== 'function') return;
      rpc.on('desktop', 'navigateTo', callback);
      try {
        var pending = util.readLocal('neowarp:settingsNavigate', null);
        if (pending) {
          util.writeLocal('neowarp:settingsNavigate', null);
          setTimeout(function () { callback({ section: pending }); }, 60);
        }
      } catch (e) { /* 存储不可用时忽略 */ }
    },

    // 顶部工具栏高度：storage 的变更事件会带动编辑器立即切换
    setToolbarHeight: function (toolbarHeight) {
      if (toolbarHeight !== 'normal' && toolbarHeight !== 'narrow') {
        return Promise.resolve(null);
      }
      storage.setSetting('toolbarHeight', toolbarHeight);
      util.broadcast('toolbarHeight', { height: toolbarHeight });
      return Promise.resolve(null);
    },

    checkForUpdates: function () {
      return checkUpdatesViaGitHub().catch(function (error) {
        return { error: (error && error.message) || String(error) };
      });
    },

    enumerateMediaDevices: function () {
      if (!global.navigator.mediaDevices || !global.navigator.mediaDevices.enumerateDevices) {
        return Promise.resolve([]);
      }
      return global.navigator.mediaDevices.enumerateDevices().then(function (devices) {
        return devices.map(function (device) {
          return { deviceId: device.deviceId, kind: device.kind, label: device.label };
        });
      }).catch(function () { return []; });
    },

    setMicrophone: function (value) { storage.setSetting('microphone', value); return Promise.resolve(null); },
    setCamera: function (value) { storage.setSetting('camera', value); return Promise.resolve(null); },
    setHardwareAcceleration: function () { return Promise.resolve(null); },
    setBackgroundThrottling: function () { return Promise.resolve(null); },
    setBypassCORS: function (value) { storage.setSetting('bypassCORS', value); return Promise.resolve(null); },
    setSpellchecker: function (value) { storage.setSetting('spellchecker', value); return Promise.resolve(null); },
    setExitFullscreenOnEscape: function (value) { storage.setSetting('exitFullscreenOnEscape', value); return Promise.resolve(null); },
    setRichPresence: function (value) { storage.setSetting('richPresence', value); return Promise.resolve(null); },
    setTopBarDeviceStats: function (value) {
      storage.setSetting('topBarDeviceStats', value === true);
      // 广播给其它打开的窗口，菜单栏即时显隐（与 toolbarHeight 一致）
      util.broadcast('topBarDeviceStats', { enabled: value === true });
      return Promise.resolve(null);
    },
    setShowRecentProjects: function (value) { storage.setSetting('showRecentProjects', value); return Promise.resolve(null); },
    setCloseHomeToTray: function () { return Promise.resolve(null); },

    /* ------------- 上游 新增设置（鸿蒙上仅持久化） ------------- */
    setCompactWindowStyle: function (value) {
      storage.setSetting('compactWindowStyle', value === true);
      return Promise.resolve(null);
    },
    setContextMenuGlass: function (value) {
      storage.setSetting('contextMenuGlass', value === true);
      return Promise.resolve(null);
    },
    setCrashDumps: function (value) {
      storage.setSetting('crashDumps', String(value || 'off'));
      return Promise.resolve(null);
    },
    openCrashDumps: function () {
      util.toast('鸿蒙版暂不支持崩溃转储');
      return Promise.resolve(null);
    },
    getFileAssociations: function () {
      // 文件关联是 Windows 桌面概念，鸿蒙版恒为空列表
      return Promise.resolve([]);
    },
    setFileAssociation: function () {
      return Promise.resolve([]);
    },

    openUserData: function () {
      util.toast('网页版数据保存在浏览器本地存储中');
      return Promise.resolve(null);
    },

    /* --------------------------- 背景图与品牌 --------------------------- */
    setCodeAreaBackgroundImage: function (imageData) {
      util.writeLocal('neowarp:codeBg', imageData || null);
      return Promise.resolve(null);
    },
    setStageAreaBackgroundImage: function (imageData) {
      util.writeLocal('neowarp:stageBg', imageData || null);
      return Promise.resolve(null);
    },
    setHomeLogo: function (imageData) {
      setBrandingValue(BRAND_KEYS.logo, imageData);
      return Promise.resolve(null);
    },
    setHomeLogoText: function (value) {
      setBrandingValue(BRAND_KEYS.logoText, value);
      return Promise.resolve(null);
    },
    setHomeBackground: function (imageData) {
      setBrandingValue(BRAND_KEYS.background, imageData);
      return Promise.resolve(null);
    },
    resetHomeBranding: function () {
      setBrandingValue(BRAND_KEYS.logo, null);
      setBrandingValue(BRAND_KEYS.logoText, null);
      setBrandingValue(BRAND_KEYS.background, null);
      return Promise.resolve(null);
    },
    /* 设置左上角 logo 改用用户提供的透明版 N 标志（app-icon.png，
 已按图案紧裁剪；原 favicon.png 是黑色圆角底的旧版图标，不适合做侧栏 logo） */
    getDefaultLogo: function () {
      return fetch('../app-icon.png')
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.blob();
        })
        .then(function (blob) {
          return new Promise(function (resolve) {
            try {
              var reader = new FileReader();
              reader.onloadend = function () { resolve(reader.result || null); };
              reader.onerror = function () { resolve(null); };
              reader.readAsDataURL(blob);
            } catch (_e) { resolve(null); }
          });
        })
        .catch(function () { return null; });
    },

    /* ----------------------------- AI 模型配置 ----------------------------- */
    getAiModelConfigs: function () {
      if (rpc.isAvailable()) {
        return rpc.call('desktop', 'getAiModelConfigs', []).catch(function () { return storage.getAiModelConfigs(); });
      }
      return Promise.resolve(storage.getAiModelConfigs());
    },
    saveAiModelConfigs: function (payload) {
      if (rpc.isAvailable()) {
        return rpc.call('desktop', 'saveAiModelConfigs', [payload]).catch(function () { return storage.saveAiModelConfigs(payload); });
      }
      return Promise.resolve(storage.saveAiModelConfigs(payload));
    },
    onAiModelConfigsChanged: function (callback) {
      rpc.on('desktop', 'aiModelConfigs', callback);
      storage.onAiConfigsChanged(callback);
    }
  };
})(window);
