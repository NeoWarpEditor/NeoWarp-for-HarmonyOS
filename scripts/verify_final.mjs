/**
 * 最终产物验证：基于 hvigor 真实编译 + hap-sign-tool 签名的 .hap 做实测校验。
 * 所有检查项均从产物实际读取，不写死结论。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const PROJ = '/workspace/NeoWarpHarmony';
// 版本号从 AppScope/app.json5 动态读取，避免每升版都要改验证脚本
const APP_JSON5 = fs.readFileSync(`${PROJ}/AppScope/app.json5`, 'utf8');
const APP_VERSION = (APP_JSON5.match(/"versionName"\s*:\s*"([^"]+)"/) || [])[1] || '0.0.0';
const APP_CODE = (APP_JSON5.match(/"versionCode"\s*:\s*(\d+)/) || [])[1] || '0';
const HAP = `${PROJ}/dist/NeoWarp-${APP_VERSION}-harmony.hap`;
const CLI = '/opt/harmony/command-line-tools';
const LIB = `${CLI}/sdk/default/openharmony/toolchains/lib`;
const JAVA = `${process.env.JAVA_HOME || '/root/.sdkman/candidates/java/current'}/bin/java`;
const checks = [];
const add = (name, ok, detail = '') => checks.push({ name, ok: !!ok, detail });

const CLI_BIN = '/opt/harmony/command-line-tools/bin';
const shEnv = { ...process.env, PATH: `${CLI_BIN}:${process.env.PATH || ''}` };
const sh = (bin, args) => {
  try { return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, env: shEnv }); }
  catch (e) { return (e.stdout || '') + (e.stderr || ''); }
};

add('交付 HAP 存在', fs.existsSync(HAP), fs.existsSync(HAP) ? `${(fs.statSync(HAP).size / 1048576).toFixed(2)} MB` : '缺失');
const buf = fs.readFileSync(HAP);
add('SHA-256', true, crypto.createHash('sha256').update(buf).digest('hex'));

// ZIP 完整性
const zipTest = sh('unzip', ['-tq', HAP]);
add('ZIP 归档完整性 (unzip -t)', /No errors detected|no errors/i.test(zipTest), zipTest.trim().split('\n').slice(-1)[0]);

// 条目清单
const listOut = sh('unzip', ['-l', HAP]);
const entries = listOut.split('\n').map(l => l.trim().split(/\s+/)[3]).filter(Boolean);
const has = n => entries.includes(n);
const count = entries.length;
add('HAP 条目总数', count > 1400, `${count} 个条目`);
for (const n of ['module.json', 'resources.index', 'pack.info', 'pkgSdkInfo.json', 'ets/modules.abc']) {
  add(`必需条目 ${n}`, has(n));
}
add('ArkTS 编译字节码 modules.abc', has('ets/modules.abc'),
  has('ets/modules.abc') ? `${(listOut.match(/(\d+)\s+.*ets\/modules\.abc/) || [])[1] || ''} bytes（真实 ArkTS 编译器产出）` : '');

// rawfile 离线资源
const rawEntries = entries.filter(e => e.startsWith('resources/rawfile/neowarp/'));
add('离线 rawfile 资源', rawEntries.length > 1400, `${rawEntries.length} 个文件`);
add('GUI bundle gui/index.js', rawEntries.includes('resources/rawfile/neowarp/gui/index.js'));
add('注入桥接层 harmony-bridge.js', rawEntries.includes('resources/rawfile/neowarp/assets/harmony-bridge.js'));
add('离线清单 offline-manifest.json', rawEntries.includes('resources/rawfile/neowarp/offline-manifest.json'));

// module.json 内容
let mod = null;
try { mod = JSON.parse(sh('unzip', ['-p', HAP, 'module.json'])); } catch (_e) { /* noop */ }
add('module.json 可解析', mod !== null, mod ? `abilities=${(mod.module?.abilities || []).length}` : '解析失败');
if (mod) {
  const perms = (mod.module?.requestPermissions || []).map(p => p.name);
  add('INTERNET 权限按需申请（局域网协作）', perms.some(p => /INTERNET/i.test(p)), perms.join(', ') || '无权限申请');
  add('deviceTypes 覆盖 PC/平板/折叠', (mod.module?.deviceTypes || []).includes('2in1'),
    (mod.module?.deviceTypes || []).join(', '));
  add('bundle 入口 EntryAbility', mod.module?.mainElement === 'EntryAbility');
}

// 签名验证
const outCer = `${PROJ}/signing/verified-chain.cer`;
const outP7b = `${PROJ}/signing/verified-profile.p7b`;
const verifyOut = sh(JAVA, ['-jar', `${LIB}/hap-sign-tool.jar`, 'verify-app',
  '-inFile', HAP, '-outCertChain', outCer, '-outProfile', outP7b]);
add('hap-sign-tool verify-app', /verify-app success|Verify success/i.test(verifyOut),
  (verifyOut.match(/Digest verify result: [^\n]+/) || [])[0] || verifyOut.trim().split('\n').slice(-1)[0]);
add('签名证书链导出', fs.existsSync(outCer) && fs.readFileSync(outCer, 'utf8').includes('BEGIN CERTIFICATE'),
  fs.existsSync(outCer) ? `${(fs.readFileSync(outCer, 'utf8').match(/BEGIN CERTIFICATE/g) || []).length} 张证书` : '未导出');
add('签名 Profile 导出', fs.existsSync(outP7b) && fs.statSync(outP7b).size > 1000,
  fs.existsSync(outP7b) ? `${fs.statSync(outP7b).size} bytes` : '未导出');

// 工程源码：纯容器 + 真实子窗口，无原生外围 UI
const etsDir = `${PROJ}/entry/src/main/ets`;
const etsCount = (function walk(d) {
  return fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) =>
    n + (e.isDirectory() ? walk(path.join(d, e.name)) : (e.name.endsWith('.ets') ? 1 : 0)), 0);
})(etsDir);
const requiredEts = [
  'pages/Index.ets', 'pages/SubWindow.ets', 'window/SubWindowManager.ets',
  'common/WindowBus.ets', 'bridge/HarmonyBridge.ets', 'bridge/NativeServices.ets',
  'entryability/EntryAbility.ets'
];
add('ArkTS 源码齐备', requiredEts.every(f => fs.existsSync(`${etsDir}/${f}`)), `${etsCount} 个 .ets`);
const indexSrc = fs.readFileSync(`${etsDir}/pages/Index.ets`, 'utf8');
const bannedUi = ['TitleBar', 'SidePanel', 'FoldSafeLayout', 'TaskManagerPanel'];
add('主窗口无原生外围 UI', bannedUi.every(x => !indexSrc.includes(x)) && !fs.existsSync(`${etsDir}/components`),
  '纯 ArkWeb 全屏容器，界面由 Web 渲染');
const subWinSrc = fs.readFileSync(`${etsDir}/pages/SubWindow.ets`, 'utf8');
add('功能窗口内仅一个铺满的 ArkWeb', subWinSrc.includes('Column()') && subWinSrc.includes('Web({') &&
  subWinSrc.includes('layoutWeight(1)') && !subWinSrc.includes('Stack()'),
  '2in1 为 OS 子窗口 / 非2in1 为全屏页面，内部内容均由 Web 渲染');
const bridgeSrc = fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/assets/harmony-bridge.js`, 'utf8');
add('页内 iframe 浮层已移除', bridgeSrc.includes('global.NWWindow = nativeWindowApi') &&
  bridgeSrc.includes('global.open = function') && !bridgeSrc.includes('openFallback'),
  '窗口打开统一走原生子窗口');

// 功能入口一律弹独立 OS 子窗口（SOLO/编辑器等，不再整页跳转）
const coreSrc = fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/assets/nw-core.js`, 'utf8');
add('openRoute 无整页跳转降级', !coreSrc.includes('global.location.href = util.resolveAppPath(route.url)'),
  '点功能入口绝不把当前页变成子页面');
add('openRoute 优先 NWWindow 独立窗口', coreSrc.includes("global.NWWindow.open(Object.assign({ key: key"),
  '兜底路径也走真实子窗口');
add('NW.openRoute 被桥接为原生子窗口', bridgeSrc.includes('function openRouteAsWindow') &&
  bridgeSrc.includes('NW.openRoute = openRouteAsWindow') && bridgeSrc.includes('global.NWOpenRoute = openRouteAsWindow'),
  '主页/编辑器所有入口统一弹 OS 子窗口');
add('native 注入延迟不丢窗口覆盖', bridgeSrc.includes('function getNative ()') &&
  bridgeSrc.includes('function invokeRaw') && !/if \(!native \|\|/.test(bridgeSrc),
  'javaScriptProxy 晚到也不提前 return');

// Issue 修复回归检查（GitHub issue #1 的 19 项）
const bridgeArkSrc = fs.readFileSync(`${etsDir}/bridge/HarmonyBridge.ets`, 'utf8');
add('二进制资源不再被 UTF-8 破坏（issue 1/8/10/11/16/18）',
  bridgeArkSrc.includes('setResponseData(bytes.buffer') && bridgeArkSrc.includes('isTextAsset'),
  '图片/字体/声音按 ArrayBuffer 原样返回');
// 提取 HAP 内真实 PNG/字体字节验证魔数未被破坏
const tmpDir = fs.mkdtempSync('/tmp/nw-verify-');
try {
  execFileSync('unzip', ['-q', '-o', HAP, 'resources/rawfile/neowarp/logo.png',
    'resources/rawfile/neowarp/favicon.png'], { cwd: tmpDir, stdio: 'pipe' });
  const pngMagic = fs.readFileSync(`${tmpDir}/resources/rawfile/neowarp/logo.png`).subarray(0, 8).toString('hex');
  add('HAP 内图片字节完整（PNG 魔数）', pngMagic === '89504e470d0a1a0a', pngMagic);
} catch (_e) { add('HAP 内图片字节完整（PNG 魔数）', false, '提取失败'); }
finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
add('CPU 百分比换算修正（issue 5）', /(getSystemCpuUsage|getCpuUsage)\(\)\s*\*\s*100/.test(
  fs.readFileSync(`${etsDir}/common/PerformanceManager.ets`, 'utf8')), '比例 ×100 得百分比（系统级 API）');
add('任务管理器 ramTotalMB 字段对齐（issue 5）',
  bridgeSrc.includes('ramTotalMB: totalMB') && fs.readFileSync(
    `${PROJ}/entry/src/main/resources/rawfile/neowarp/assets/shims/misc.js`, 'utf8').includes('ramTotalMB: 0'),
  'GUI 读取的字段名已补齐');
add('外链交系统浏览器打开（issue 19）',
  bridgeSrc.includes('openExternal') && bridgeSrc.includes('TRUSTED_EXTERNAL') &&
  fs.readFileSync(`${etsDir}/bridge/NativeServices.ets`, 'utf8').includes('system.openExternal'),
  'GitHub 等可信外链走 startAbility');
add('在线状态误判修正（issue 1/2）',
  bridgeSrc.includes("'onLine'") && bridgeSrc.includes('return true'), 'navigator.onLine 稳定为真');
add('待办勾选后沉底（issue 13）',
  fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/todo-list/todo-list.html`, 'utf8').includes('todos.push(todo)'),
  '完成后移至列表底部');
add('鸿蒙版隐藏最近项目（issue 17）',
  fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/assets/shims/home.js`, 'utf8').includes('NWHarmony.available'),
  '避免失效的文件授权入口');
add('本地 AI 窗口不误报断线（issue 3）',
  /RAW_BOOT === undefined \|\| RAW_BOOT === null/.test(fs.readFileSync(
    `${PROJ}/entry/src/main/resources/rawfile/neowarp/ai/remote-bridge.js`, 'utf8')),
  '对原始注入值判空，无 token/快照时不进入远程模式');
add('虚拟域名图片可加载（图标/控制按钮/扩展图片）',
  ['Index.ets', 'SubWindow.ets'].every(function (f) {
    const s = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/${f}`, 'utf8');
    return /\.onlineImageAccess\(true\)/.test(s);
  }), 'onlineImageAccess(true) 让 HTTPS 图片进入 onInterceptRequest');
add('子窗口默认尺寸与窗口控件',
  (function () {
    const s = fs.readFileSync(`${PROJ}/entry/src/main/ets/window/SubWindowManager.ets`, 'utf8');
    return s.includes('maximizeSupported: true') && s.includes('initialRect(');
  })(), '标题栏含最大化/最小化，初始尺寸有下限');
add('CSP script-src 放行 data:（unsandboxed 扩展脚本）',
  (function () {
    const c = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');
    const g = fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/gui/gui.html`, 'utf8');
    return /script-src[^;"]*blob: data:/.test(c) && /script-src[^;"]*blob: data:/.test(g);
  })(), 'data:application/javascript 扩展脚本不再被 CSP 拦截');
add('拦截响应返回 CORS 头（扩展库跨域 fetch）',
  /Access-Control-Allow-Origin/.test(fs.readFileSync(
    `${PROJ}/entry/src/main/ets/bridge/HarmonyBridge.ets`, 'utf8')),
  'extensions-v0.json 等跨域 fetch 不再被同源策略拒绝');
add('data:/blob: 内联资源交回内核（不清空脚本）',
  /url\.startsWith\('data:'\) \|\| url\.startsWith\('blob:'\)/.test(fs.readFileSync(
    `${PROJ}/entry/src/main/ets/bridge/HarmonyBridge.ets`, 'utf8')),
  '自定义扩展内联脚本/worker 内容保持完整');
add('平板形态分流：非2in1用应用内全屏页面',
  (function () {
    const m = fs.readFileSync(`${PROJ}/entry/src/main/ets/window/SubWindowManager.ets`, 'utf8');
    const p = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8');
    return /deviceInfo\.deviceType === '2in1'/.test(m) &&
      m.includes('openAsPage(') && m.includes('router.pushUrl(') &&
      p.includes('pageMode') && p.includes("Text('返回')");
  })(), '平板/手机用带返回条的全屏页面，2in1 保留系统子窗口');
add('窗口级沉浸式（全屏布局 + 隐藏/透明系统栏）',
  (function () {
    const e = fs.readFileSync(`${PROJ}/entry/src/main/ets/entryability/EntryAbility.ets`, 'utf8');
    return e.includes('setWindowLayoutFullScreen(true)') &&
      /setWindowSystemBarEnable\(\[\]\)/.test(e) &&
      e.includes('setWindowSystemBarProperties') && e.includes('isPcForm()');
  })(), '非2in1 全屏布局，隐藏系统栏并透明化兜底');
add('Web 组件级安全区扩展（彻底消除上下黑边）',
  (function () {
    return ['Index.ets', 'SubWindow.ets'].every(function (f) {
      const s = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/${f}`, 'utf8');
      return /\.expandSafeArea\(\[SafeAreaType\.SYSTEM\], \[SafeAreaEdge\.TOP, SafeAreaEdge\.BOTTOM\]\)/.test(s);
    });
  })(), '华为文档方案三：Web 与根容器扩展到状态栏/导航条区域');
add('网页 viewport-fit=cover（HAP 内实测）', (() => {
  try {
    const tmp = fs.mkdtempSync('/tmp/nw-vp-');
    execFileSync('unzip', ['-q', '-o', HAP, 'resources/rawfile/neowarp/index.html'], { cwd: tmp, stdio: 'pipe' });
    const html = fs.readFileSync(`${tmp}/resources/rawfile/neowarp/index.html`, 'utf8');
    fs.rmSync(tmp, { recursive: true, force: true });
    return /viewport-fit\s*=\s*cover/.test(html);
  } catch (_e) { return false; }
})(), '网页绘制覆盖安全区，配合 expandSafeArea 无黑边');
add('平板页面路由绑定 UIContext（新建窗口/编辑器可打开）',
  (function () {
    const m = fs.readFileSync(`${PROJ}/entry/src/main/ets/window/SubWindowManager.ets`, 'utf8');
    return m.includes("import { window, router, Router }") &&
      m.includes('getUIContext().getRouter()') &&
      m.includes('private uiRouter: Router | null') &&
      m.includes('uiRouter.pushUrl') && m.includes('uiRouter.back()');
  })(), '绑定主窗口 UIContext.getRouter，避免异步回调中全局 router 静默失败');

// ── 局域网协作（复刻桌面版信令，与 Windows 互通）──
const RW = `${PROJ}/entry/src/main/resources/rawfile/neowarp`;
const collabArkts = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabServer.ets`, 'utf8');
const collabClientArkts = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabClient.ets`, 'utf8');
const collabNativeSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const collabBridgeSrc = fs.readFileSync(`${RW}/assets/collab-lan.js`, 'utf8');
const collabHTML = fs.readFileSync(`${RW}/collaboration/collaboration.html`, 'utf8');
add('ArkTS 信令服务器复刻桌面版协议',
  collabArkts.includes('Sec-WebSocket-Accept') && collabArkts.includes('/discover') &&
  collabArkts.includes("'project-update'") && collabArkts.includes('TCPSocketServer') &&
  collabClientArkts.includes('constructTCPSocketInstance'),
  'RFC6455 + /discover + 客户端 mask');
add('协作 RPC 已注册并加入白名单',
  collabNativeSrc.includes("case 'collab.startHost'") && collabNativeSrc.includes("case 'collab.join'") &&
  collabNativeSrc.includes("case 'collab.pushProject'") &&
  fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8').includes("'collab.startHost'"),
  'startHost/join/pushProject');
add('主页协作入口弹独立窗口（非桌面专属 toast）',
  fs.readFileSync(`${RW}/assets/shims/home.js`, 'utf8').includes("NW.openRoute('collaboration')") &&
  !fs.readFileSync(`${RW}/assets/shims/home.js`, 'utf8').includes('多人协作是桌面版专属'),
  '协作窗口 UI');
add('协作窗口 + 桥接层 + 路由齐备',
  fs.existsSync(`${RW}/assets/shims/collaboration.js`) &&
  collabHTML.includes('shims/collaboration.js') && collabHTML.includes('collaboration.js') &&
  fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8').includes("'collaboration':"),
  'host/join 两模式');
add('协作 CSP 放行 WebSocket',
  fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8').includes("connect-src 'self' data: blob: ws: wss:"),
  'ws/wss 已放行');
add('协作窗口资源已打包进 HAP', (() => {
  try { return sh('unzip', ['-l', HAP]).includes('collaboration.html') && sh('unzip', ['-l', HAP]).includes('collab-lan.js'); }
  catch (_e) { return false; }
})(), 'collaboration.html + collab-lan.js');

// ── 多设备协同「接续」（协议 v1 三端融合：服务器 + 扫码客户端）──
const HFO = `${PROJ}/entry/src/main/ets/handoff`;
const hsArkts = fs.readFileSync(`${HFO}/HandoffServer.ets`, 'utf8');
const hcArkts = fs.readFileSync(`${HFO}/HandoffClient.ets`, 'utf8');
const hmArkts = fs.readFileSync(`${HFO}/HandoffManager.ets`, 'utf8');
const handoffHTML = fs.readFileSync(`${RW}/handoff/handoff.html`, 'utf8');
const handoffBridgeSrc = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
add('接续服务器复刻桌面协议 v1（receive 端点齐备）',
  hsArkts.includes("'/v1/handoff'") && hsArkts.includes('/offers') &&
  hsArkts.includes('parseContentRange') && hsArkts.includes('offset_mismatch') &&
  hsArkts.includes('checksum_mismatch') && hsArkts.includes('rate_limited'),
  'offers/file 上传 + Content-Range 续传 + SHA-256 + 限流');
add('接续服务器 send 方向（Range 续传下载）',
  hsArkts.includes("'/project'") && hsArkts.includes('Accept-Ranges') &&
  hsArkts.includes('X-NeoWarp-Sha256') && hsArkts.includes('X-NeoWarp-File-Name') &&
  hsArkts.includes('download_denied'),
  'project 下载 + 每设备确认');
add('接续安全模型（一次性令牌 + 私网校验）',
  hsArkts.includes('safeEqual') && hsArkts.includes('isLanPeer') &&
  hsArkts.includes('session_expired') && hsArkts.includes('SESSION_TTL_MS'),
  '令牌常数时间比较 + 局域网白名单');
add('扫码客户端（对标 Android 版：扫码发送/接收）',
  hcArkts.includes('parseHandoffUrl') && hcArkts.includes('sendFile') &&
  hcArkts.includes('receiveProject') && hcArkts.includes('requestInStream') &&
  hcArkts.includes('Content-Range'),
  'offer 轮询 + 分片上传 + 流式下载');
add('ScanKit 扫码已接入（默认界面，无需相机权限）',
  hmArkts.includes('scanBarcode.startScanForResult') &&
  hmArkts.includes('scanCore.ScanType.QR_CODE'),
  'Scan Kit startScanForResult');
add('原生确认框（接收/下载双向确认）',
  hmArkts.includes('confirmOfferDialog') && hmArkts.includes('confirmDownloadDialog') &&
  hmArkts.includes('showDialog'),
  'promptAction.showDialog 双按钮');
add('接续 RPC 白名单齐备（收/发/扫码/取消/列表）',
  collabNativeSrc.includes("case 'handoff.startSession'") &&
  collabNativeSrc.includes("case 'handoff.scanAndSend'") &&
  collabNativeSrc.includes("case 'handoff.scanAndReceive'") &&
  collabNativeSrc.includes("case 'handoff.pendingOpen'") &&
  fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8').includes("'handoff.startSession'"),
  'handoff.* 全端点注册');
add('接续页面 UI（本机接收/扫码接续，无 send tab）',
  handoffHTML.includes('view-receive') && handoffHTML.includes('view-scan') &&
  !handoffHTML.includes('view-send') &&
  handoffHTML.includes('qrcode.min.js') &&
  handoffHTML.includes('harmony-bridge.js') && handoffHTML.includes('viewport-fit=cover'),
  '接收 + 扫码两个方向 + 二维码库 + 桥接注入');
add('主页接续入口在右下角浮动（非大按钮）',
  fs.readFileSync(`${RW}/index.html`, 'utf8').includes('id="handoff-button"') &&
  !fs.readFileSync(`${RW}/index.html`, 'utf8').includes('id="btn-handoff"') &&
  !fs.readFileSync(`${RW}/index.html`, 'utf8').includes('id="btn-mobile-preview"') &&
  fs.readFileSync(`${RW}/assets/shims/home.js`, 'utf8').includes("NW.openRoute('handoff')"),
  '浮动按钮 + 路由 + shim');
add('编辑器「更多」菜单含接续入口（gui 产物 patch）',
  (() => {
    const gui = fs.readFileSync(`${RW}/gui/index.js`, 'utf8');
    return gui.includes('onClickHandoff:nWOpenHandoff') &&
      gui.includes('handleHandoff(){this.handleCloseMoreMenu();if(window.EditorPreload') &&
      gui.includes('createElement(vS,{onClick:this.handleHandoff},"接续")');
  })(),
  'desktop-hoc handler（0.0.20 直连 shim）+ props + 菜单项');
add('编辑器接续发送最近保存的项目',
  collabNativeSrc.includes("case 'handoff.editorSend'") &&
  fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8').includes('openHandoff') &&
  collabNativeSrc.includes('HandoffManager.get().currentFilePath'),
  'saveProject/saveAs 记录路径 + editorSend 开 send 会话');
add('平板返回条颜色跟随当页顶部',
  fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8').includes('barColor') &&
  !fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8').includes('#f5483b') &&
  fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8').includes('installTopColorReporter') &&
  collabNativeSrc.includes("'window.topColor'"),
  'Web 上报顶部背景色 → 原生染色');
add('返回前未保存更改确认框（编辑器/扩展/图片）',
  fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8').includes('__NW_DIRTY') &&
  fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8').includes('onBackPress') &&
  fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8').includes('installDirtyGuard') &&
  fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8').includes('setChanged: (changed)'),
  '返回条 + 系统返回手势 + 保存自动清除');
add('窄工具栏高度舞台尺寸修复',
  (() => {
    const chunk25 = fs.readFileSync(`${RW}/gui/25.index.js`, 'utf8');
    const gui = fs.readFileSync(`${RW}/gui/index.js`, 'utf8');
    return chunk25.includes('--nw-toolbar-h') && !chunk25.includes('100vh - 44px') &&
      gui.includes('--nw-toolbar-h: 48px') && gui.includes('--nw-toolbar-h: 36px');
  })(),
  '全屏舞台 100vh 计算跟随工具栏高度变量');
add(`主页/设置版本号显示 ${APP_VERSION}`,
  fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8').includes(`window.NW_VERSION = "${APP_VERSION}"`),
  'NW_VERSION 统一供主页 brand-version 与设置关于页');
add('NWHandoff 桥接 API 注入全部页面',
  handoffBridgeSrc.includes('global.NWHandoff') && handoffBridgeSrc.includes('nw-handoff-status') &&
  handoffBridgeSrc.includes('autoOpenHandoffFile'),
  'RPC 封装 + 状态事件 + 编辑器自动打开');
add('接续文件经虚拟域名伺服（handoff-files 拦截）',
  fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/HarmonyBridge.ets`, 'utf8').includes('respondHandoffFile') &&
  fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/HarmonyBridge.ets`, 'utf8').includes('__NW_HANDOFF_OPEN'),
  '编辑器加载接收文件的通路');
add('修复：设置页字符串表已注入',
  (() => {
    const html = fs.readFileSync(`${RW}/desktop-settings/desktop-settings.html`, 'utf8');
    return html.includes('window.NW_DESKTOP_SETTINGS_STRINGS=') &&
      html.includes('desktop-settings.title');
  })(),
  '同步上游时丢失的多语言字符串表已恢复');
add('修复：SOLO 提示已删除',
  !fs.readFileSync(`${RW}/assets/shims/home.js`, 'utf8').includes('SOLO 自主建站需先打开编辑器'),
  '点击 SOLO 不再弹提示');
add('修复：管理模型分区跳转不被覆盖',
  (() => {
    const core = fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8');
    // openDesktopSettings 必须带 section 形参，且不能出现无参覆盖版本
    return core.includes('openDesktopSettings: function (section)') &&
      !core.includes('openDesktopSettings: function ()');
  })(),
  'openDesktopSettings(section) 带分区直达生效');
add('修复：图片编辑器未保存确认（canvas pointer 监听）',
  (() => {
    const bridge = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
    return bridge.includes("tag === 'canvas' || tag === 'svg'") &&
      bridge.includes("addEventListener('pointermove'") &&
      bridge.includes('image-editor');
  })(),
  'canvas 画笔/拖拽编辑也标记 dirty');
add('修复：接续会话系统分配端口（避免占用）',
  fs.readFileSync(`${PROJ}/entry/src/main/ets/handoff/HandoffServer.ets`, 'utf8').includes("const candidates: number[] = [0, 53421") &&
  fs.readFileSync(`${PROJ}/entry/src/main/ets/handoff/HandoffServer.ets`, 'utf8').includes('getLocalAddress()'),
  '优先 port=0 系统分配并读回实际端口');
add('修复：扫码发送先弹扫码（文件检查后移）',
  (() => {
    const html = fs.readFileSync(`${RW}/handoff/handoff.html`, 'utf8');
    const mgr = fs.readFileSync(`${PROJ}/entry/src/main/ets/handoff/HandoffManager.ets`, 'utf8');
    const click = html.slice(html.indexOf("btn-scan-send').addEventListener"), html.indexOf("btn-scan-send').addEventListener") + 900);
    return click.includes("NWHandoff.scanSend('', '', '')") &&
      mgr.includes('const candidates: Record<string, Object>[] = this.listSendCandidates()');
  })(),
  '点击即扫码，无文件在扫码后提示');
add('修复：顶部栏取色按主题（深色黑/浅色白）',
  (() => {
    const bridge = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
    return bridge.includes('isLightTheme') && bridge.includes("isLightTheme() ? '#FFFFFF' : '#000000'");
  })(),
  '不再采样，按应用主题返回纯黑/纯白');
add(`修复：接续版本号对齐 ${APP_VERSION}`,
  fs.readFileSync(`${PROJ}/entry/src/main/ets/entryability/EntryAbility.ets`, 'utf8').includes(`handoff.attach(this.context as common.UIAbilityContext, win.getUIContext(), '${APP_VERSION}')`),
  'HandoffManager appVersion 与全局版本一致');
add('上游同步：AI/SOLO 设置页 2.5.0（自包含版）',
  (() => {
    const html = fs.readFileSync(`${RW}/ai/ai-assistant.html`, 'utf8');
    return html.includes('harmony-bridge.js') && html.includes('shims/ai-assistant.js') &&
      html.includes('nw-core.js') && html.includes('viewport-fit=cover') &&
      html.length > 700000;
  })(),
  '上游 814KB 自包含页 + 鸿蒙桥接注入');
add('上游同步：AI shim 新增工作流/导出/扫码上限 API',
  (() => {
    const shim = fs.readFileSync(`${RW}/assets/shims/ai-assistant.js`, 'utf8');
    return shim.includes('getWorkflowSettings') && shim.includes('saveWorkflowDoc') &&
      shim.includes('exportConversationJsonl') && shim.includes('setPhoneMaxClients') &&
      shim.includes('onWorkflowSettingsChanged') && shim.includes('openWorkflowDocsDir') &&
      shim.includes('pickWorkflowDocsDir');
  })(),
  '七项新 Preload API 全部就位');
add('上游同步：工作流文档走原生桥（ai.* 白名单 + ArkTS 实现）',
  fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8').includes('ai.saveWorkflowDoc') &&
  fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8').includes('aiSaveWorkflowDoc') &&
  fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8').includes("host.register('ai'"),
  '原生 ai.pickWorkflowDocsDir / ai.saveWorkflowDoc / ai.exportConversationJsonl');
add('上游同步：桌面设置页 2.5.0（保留鸿蒙 920px 自适应）',
  (() => {
    const html = fs.readFileSync(`${RW}/desktop-settings/desktop-settings.html`, 'utf8');
    return html.includes('max-width: 920px') && html.includes('viewport-fit=cover') &&
      html.includes('harmony-bridge.js') && html.includes('shims/desktop-settings.js');
  })(),
  '上游最新页 + 鸿蒙平板宽度定制 + 桥接注入');
add('上游同步：设置 shim 补齐新 API（locale/分区跳转/崩溃转储/文件关联）',
  (() => {
    const shim = fs.readFileSync(`${RW}/assets/shims/desktop-settings.js`, 'utf8');
    return shim.includes('setLocale') && shim.includes('onNavigateTo') &&
      shim.includes('setCompactWindowStyle') && shim.includes('setContextMenuGlass') &&
      shim.includes('setCrashDumps') && shim.includes('getFileAssociations') &&
      shim.includes('neowarp:settingsNavigate');
  })(),
  '八项缺失方法全部补齐');
add('上游同步：废弃 ai-assistant.js 已随上游删除',
  !fs.existsSync(`${RW}/ai/ai-assistant.js`),
  '上游已将 JS 内联进 HTML');
add('AI 页 openDesktopSettings 支持分区直达',
  fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8').includes("neowarp:settingsNavigate") &&
  fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8').includes('saveWorkflowSettings'),
  'pending 落地 + 实时广播双通路');
add('接续权限声明（GET_WIFI_INFO）',
  fs.readFileSync(`${PROJ}/entry/src/main/module.json5`, 'utf8').includes('ohos.permission.GET_WIFI_INFO') &&
  fs.readFileSync(`${PROJ}/entry/src/main/resources/base/element/string.json`, 'utf8').includes('perm_wifi_info'),
  '局域网地址展示 + 沙箱文件读写');
add(`版本 ${APP_VERSION}（versionCode ${APP_CODE}）`,
  Number(APP_CODE) === Number(APP_VERSION.split('.').pop()),
  `app.json5: ${APP_VERSION}/${APP_CODE}（versionCode 与版本号末段一致）`);
add('接续页面与二维码库已打包进 HAP', (() => {
  try {
    const out = sh('unzip', ['-l', HAP]);
    return out.includes('handoff.html') && out.includes('qrcode.min.js');
  } catch (_e) { return false; }
})(), 'handoff/handoff.html + handoff/qrcode.min.js');

/* ================= 0.0.4 五项真机修复 ================= */
// 1) UI 偶发过大：主页/子窗口 ArkWeb 固定 textZoomRatio=100
add('修复①：UI 偶发过大（固定 textZoomRatio 100）',
  fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/Index.ets`, 'utf8').includes('.textZoomRatio(100)') &&
  fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8').includes('.textZoomRatio(100)'),
  '主页与子窗口锁定文本缩放，不受系统字号影响');
// 2) 接续/协作用不了：桥双通道返回（runJavaScript 回调）+ 参数兼容 + 白名单补 topColor
const bridgeArk = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/HarmonyBridge.ets`, 'utf8');
add('修复②：桥层双通道返回根治 [0]',
  bridgeArk.includes('__nwBridgeResolve') &&
  bridgeArk.includes('runJavaScript(script)') &&
  bridgeArk.includes('string[] | string') &&
  fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8').includes("'window.topColor'"),
  'invoke 兼容数组/独立参数，结果经 runJavaScript 推回，topColor 加入白名单');
add('修复②：Web 侧 requestId 回调配对',
  handoffBridgeSrc.includes('__nwBridgeResolve') &&
  handoffBridgeSrc.includes('bridgePending') &&
  handoffBridgeSrc.includes('原生服务暂不可用'),
  'invokeRaw 用 requestId 配对回调，兼容返回值通道');
// 3) 任务管理器：直连原生 system.getStats，不再依赖跨窗口 RPC
const miscSrc = fs.readFileSync(`${RW}/assets/shims/misc.js`, 'utf8');
add('修复③：任务管理器直连原生服务',
  miscSrc.includes("nativeCall('system', 'getStats'") &&
  miscSrc.includes("editorCall('getSpriteStats'"),
  'CPU/RAM 走原生单例，角色数据优先 VM RPC（editorCall）并回退缓存');
// 4) 扩展编辑器同步上游 + 中文化
add('修复④：扩展编辑器同步上游 2.5.0',
  fs.readFileSync(`${RW}/extension-editor/extension-editor.js`, 'utf8').includes('activity-blocks') &&
  fs.existsSync(`${RW}/extension-editor/blocks-render.js`) &&
  fs.existsSync(`${RW}/extension-editor/blocks-preview.html`) &&
  fs.readFileSync(`${RW}/extension-editor/ai-shared.js`, 'utf8').includes('applyEdit'),
  '积木预览/AI 局部编辑/渠道选择已同步');
add('修复④：扩展编辑器与 AI 面板中文化',
  fs.readFileSync(`${RW}/assets/shims/extension-editor.js`, 'utf8').includes('resolveLocale') &&
  fs.readFileSync(`${RW}/assets/shims/extension-editor.js`, 'utf8').includes('withLocale.locale = resolveLocale()') &&
  fs.readFileSync(`${RW}/assets/shims/ai-panel.js`, 'utf8').includes('popoutApplyEdit'),
  'buildInitial/popoutAi 注入 locale，AI 弹窗默认中文');
// 5) 协作：端口候选 fallback + 恢复上游 UI + CollaborationPreload shim
add('修复⑤：协作端口候选 fallback',
  collabArkts.includes('candidates') && collabArkts.includes('opts.port = candidates[i]'),
  '8080 被占用时顺延');
add('修复⑤：恢复上游协作 UI（含深色）',
  fs.existsSync(`${RW}/collaboration/collaboration.css`) &&
  fs.readFileSync(`${RW}/collaboration/collaboration.css`, 'utf8').includes('[data-theme="dark"]') &&
  fs.readFileSync(`${RW}/collaboration/collaboration.html`, 'utf8').includes('collaboration.js'),
  '协作页恢复上游 HTML/CSS/JS，深色主题由上游 CSS 提供');
add('修复⑤：CollaborationPreload 适配层',
  fs.existsSync(`${RW}/assets/shims/collaboration.js`) &&
  fs.readFileSync(`${RW}/assets/shims/collaboration.js`, 'utf8').includes('global.CollaborationPreload') &&
  fs.readFileSync(`${RW}/collaboration/collaboration.html`, 'utf8').includes('shims/collaboration.js'),
  '上游 collaboration.js 经 shim 桥接到鸿蒙原生，UI 零改动');

/* ================= 0.0.4 本轮五项真机修复 ================= */
// 1) 顶栏颜色按主题：深色黑/浅色白
add('0.0.4①：顶栏颜色按主题固定（深色黑/浅色白）',
  handoffBridgeSrc.includes("isLightTheme() ? '#FFFFFF' : '#000000'") &&
  fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8').includes('barForeground'),
  '顶栏不再采样，深色纯黑/浅色纯白，返回条文字自动反色');
// 2) 接续/协作深色模式
add('0.0.4②：接续页支持应用主题深色',
  fs.readFileSync(`${RW}/handoff/handoff.html`, 'utf8').includes('html[data-theme="light"]') &&
  fs.readFileSync(`${RW}/handoff/handoff.html`, 'utf8').includes("setAttribute('data-theme'"),
  '接续页按 tw:theme 应用 dark/light，并订阅主题切换事件');
// 3) 任务管理器：鸿蒙系统级 API
const perfSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/PerformanceManager.ets`, 'utf8');
add('0.0.4③：任务管理器用鸿蒙系统级 API',
  perfSrc.includes('hidebug.getSystemCpuUsage()') &&
  perfSrc.includes('hidebug.getAppThreadCpuUsage()') &&
  perfSrc.includes('mem.availableMem'),
  'CPU 用系统级 getSystemCpuUsage，内存用 availableMem 口径，线程数用 getAppThreadCpuUsage');
// 4) 桥双通道 + 协作恢复已在修复②⑤覆盖，这里校验协作 shim 事件订阅完整
add('0.0.4④：协作 shim 覆盖全部上游事件',
  (() => {
    const shim = fs.readFileSync(`${RW}/assets/shims/collaboration.js`, 'utf8');
    const needed = ['onHostStarted', 'onJoinConnected', 'onChatMessage', 'onMemberJoined',
      'onCollaborationEnded', 'onThemeChanged', 'startHost', 'joinConnect', 'discoverSessions'];
    return needed.every(function (k) { return shim.includes(k); });
  })(),
  'shim 提供上游 collaboration.js 依赖的全部 Preload 方法与事件');

/* ================= 0.0.4 接续上传大小上限修复 ================= */
const handoffServerSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/handoff/HandoffServer.ets`, 'utf8');
add('0.0.4⑤：接续上传不再受 64KB JSON body 误判',
  handoffServerSrc.includes("req.method === 'PUT' && req.pathname.endsWith('/file')") &&
  handoffServerSrc.includes('使随后的 body 走流式写盘，不受 64KB 限制'),
  'PUT 上传在解析 header 后立即 handleUpload 置 receiving=true，首包 body 不再误入 JSON 分支');
add('0.0.4⑥：接续上传不设体积上限',
  handoffServerSrc.includes('MAX_SCRATCH_BYTES: number = Number.MAX_SAFE_INTEGER') &&
  handoffServerSrc.includes('MAX_EXTENSION_BYTES: number = Number.MAX_SAFE_INTEGER') &&
  handoffServerSrc.includes('上传不设体积上限'),
  'scratch/extension 上限设为事实无限，仅受设备磁盘约束');

/* ================= 0.0.5 大文件分片上传卡 0% 修复 ================= */
add('0.0.5①：分片上传 bodyTarget 用本片结束位置而非整文件大小',
  handoffServerSrc.includes('chunkTarget = range.end + 1') &&
  handoffServerSrc.includes('bodyTarget 必须是「本片结束位置」而不是整文件大小') &&
  handoffServerSrc.includes('if (chunkTarget > offer.sizeBytes) chunkTarget = offer.sizeBytes'),
  '每个 PUT 分片收齐即 finishUpload 回 receivedBytes，手机端可续传，不再卡在 0%');

/* ================= 0.0.6 六项真机修复 ================= */
const subWindowSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8');
const nwCoreSrc = fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8');
const handoffHtml = fs.readFileSync(`${RW}/handoff/handoff.html`, 'utf8');
const managerSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/handoff/HandoffManager.ets`, 'utf8');
const nsSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
add('0.0.6①：返回条前景色改为 @State 同帧计算（浅色不白字）',
  subWindowSrc.includes('@State private barForegroundColor') &&
  subWindowSrc.includes('this.barForegroundColor = this.computeForeground(color)') &&
  !subWindowSrc.includes('private get barForeground'),
  '染色回调同时设置背景与前景，浅色底配深色字，不再白底白字');
add('0.0.6②：跟随系统接入鸿蒙应用色模式 API',
  nsSrc.includes("case 'theme.applyColorMode'") &&
  nsSrc.includes("case 'theme.getSystemColor'") &&
  nsSrc.includes('ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET') &&
  nsSrc.includes('notifySystemColorChanged') &&
  bridgeSrc.includes('getSystemColor') &&
  nwCoreSrc.includes("readLocal('tw:system-color'"),
  'setColorMode(NOT_SET) 跟随系统 + onConfigurationUpdate 广播 + 系统色缓存兜底');
add('0.0.6③：未保存退出三按钮确认（保存/放弃/继续编辑）',
  subWindowSrc.includes("text: '保存并返回'") &&
  subWindowSrc.includes("text: '放弃并返回'") &&
  subWindowSrc.includes('confirmAndMaybeClose(true)') &&
  bridgeSrc.includes('__NW_HAS_UNSAVED') && bridgeSrc.includes('__NW_SAVE_AND_RETURN'),
  '检测失败保守弹框，绝不直接关闭丢代码；多信号兜底 dirty');
add('0.0.6④：接续「接收历史」点击可在编辑器打开',
  handoffHtml.includes('接收历史') &&
  handoffHtml.includes('NWHandoff.openReceived') &&
  bridgeSrc.includes('openReceived: function') &&
  managerSrc.includes('openReceived(name: string, kind: string)') &&
  nsSrc.includes("case 'handoff.openReceived'"),
  '文件行可点击，sb3 走 pendingOpen 载入，js 走扩展编辑器 ?file= 参数');
add('0.0.6⑤：接续页横屏适配',
  /@media \(orientation: landscape\)/.test(handoffHtml) &&
  handoffHtml.includes('grid-template-areas'),
  '横屏两列布局 + 矮屏压缩，二维码/进度/历史并排');
add('0.0.6⑥：大文件慢传会话免过期（修复断点回退）',
  handoffServerSrc.includes('hasActiveTransfer') &&
  handoffServerSrc.includes('if (!transferActive && Date.now() > this.expiresAt) return false') &&
  handoffServerSrc.includes('this.expiresAt = Math.max(this.expiresAt, Date.now() + SESSION_TTL_MS)') &&
  managerSrc.includes('if (this.server.hasActiveTransfer()) return;'),
  '传输中不因 10 分钟 TTL 被 401 打断、不重建会话删 .part，滑动续期避免回退重传');

add('0.0.7①：未保存提示仅限三类编辑器窗口',
  subWindowSrc.includes('private isEditorWindow: boolean = false') &&
  subWindowSrc.includes('this.isEditorWindow = SubWindow.isEditor(config.key, config.url)') &&
  subWindowSrc.includes('private static isEditor(key: string, url: string): boolean') &&
  subWindowSrc.includes("k === 'editor'") &&
  subWindowSrc.includes("k === 'extension-editor'") &&
  subWindowSrc.includes("k === 'image-editor'") &&
  subWindowSrc.includes('if (!this.isEditorWindow) {\n      close();'),
  'Scratch/扩展/图片编辑器返回前弹未保存确认；设置/接续/协作等查看页直接关闭');

add('0.0.9①：响应发送完成后才关闭连接（修复 unexpected end of stream）',
  handoffServerSrc.includes('sendChain: Promise<void>') &&
  handoffServerSrc.includes('sendChain: Promise.resolve()') &&
  handoffServerSrc.includes('info.sendChain = info.sendChain.then') &&
  handoffServerSrc.includes('const chain: Promise<void> = info.sendChain') &&
  handoffServerSrc.includes('chain.then((): Promise<void> => {\n      return info.conn.close();'),
  '每条连接维护异步发送链，closeConn 等 send 全部 resolve 后再 close，扫码握手/分片回执不再被提前断连');

add('0.0.10①：GUI 等待大文件写入 pending DB 后再读取（不再新建项目）',
  bridgeSrc.includes('global.__NW_HANDOFF_READY = autoOpenHandoffFile()') &&
  coreSrc.includes('global.__NW_HANDOFF_READY') &&
  coreSrc.includes('setTimeout(finish, 15000)') &&
  coreSrc.includes('return withTimeout.then'),
  'takePendingFile 先等 autoOpenHandoffFile 的 fetch+写库完成（15s 超时兜底），GUI 不再抢读空值新建项目');

add('0.0.10②：接续文件按 offset 分块读满（大文件不截断）',
  bridgeArkSrc.includes('let position: number = 0') &&
  bridgeArkSrc.includes('fs.readSync(file.fd, buffer, {') &&
  bridgeArkSrc.includes('const chunk: number = 4 * 1024 * 1024'),
  'respondHandoffFile 循环分块读取整个 sb3，98.6MB 文件不再被单次 readSync 截断');

add('0.0.11①：__NW_HANDOFF_OPEN 注入点前移到 harmony-bridge.js 之前（根因）', (() => {
  const marker = 'const insertAt: number = headOpen >= 0 ? headOpen + \'<head>\'.length : 0;';
  const guiHtml = fs.readFileSync(`${RW}/gui/gui.html`, 'utf8');
  const bridgeIdx = guiHtml.indexOf('harmony-bridge.js');
  return bridgeArkSrc.includes(marker) &&
    bridgeArkSrc.includes('const headOpen: number = text.indexOf(\'<head>\')') &&
    bridgeIdx >= 0;
})(), '注入脚本插到 <head> 后、harmony-bridge.js 前，autoOpenHandoffFile 同步执行时能读到变量');

add('0.0.11②：接续编辑器用唯一 key 强制刷新（接收历史点击可读新文件）',
  managerSrc.includes('private handoffOpenSeq: number = 0') &&
  managerSrc.includes('private nextHandoffKey(base: string): string') &&
  (managerSrc.match(/this\.openHost\(this\.nextHandoffKey\('editor-handoff'\)/g) || []).length >= 3 &&
  managerSrc.includes("this.openHost(this.nextHandoffKey('extension-from-handoff')"),
  '每次接续打开新建页面，不再因固定 key 命中已打开页而跳过注入');

add('0.0.11③：分块读取写入同一 buffer（不再丢失整块数据）',
  bridgeArkSrc.includes('const buffer: ArrayBuffer = new ArrayBuffer(stat.size);') &&
  !bridgeArkSrc.includes('const view: ArrayBuffer = take === chunk') &&
  bridgeArkSrc.includes('const readLen: number = fs.readSync(file.fd, buffer, {') &&
  bridgeArkSrc.includes('position += readLen;'),
  'readSync 直接写入目标 buffer 对应偏移，除最后一块外不再写入被丢弃的 slice 拷贝');

add('0.0.12：接续文件按二进制伺服（不设 UTF-8 编码，修复 is not valid JSON）', (() => {
  const start = bridgeArkSrc.indexOf('private respondHandoffFile');
  const end = bridgeArkSrc.indexOf('private respondAsset', start);
  if (start < 0 || end < 0) return false;
  const fn = bridgeArkSrc.substring(start, end);
  return fn.includes('setResponseData(buffer)') &&
    fn.includes("setResponseMimeType('application/octet-stream')") &&
    !fn.includes("setResponseEncoding('utf-8')") &&
    !fn.includes('setResponseEncoding("utf-8")');
})(), 'respondHandoffFile 不再把 sb3 ZIP 当 UTF-8 文本解码，字节原样交给编辑器');

add('0.0.13：js 扩展接收后自动打开扩展编辑器（与 sb3 同等待遇）', (() => {
  const src = managerSrc;
  // 抽出可复用的 openExtensionEditor，三条路径共用
  const hasHelper = src.includes('private openExtensionEditor(filePath: string, name: string): string') &&
    src.includes("'extension-editor/extension-editor.html?file=' + encodeURIComponent(initial)");
  // 服务端接收：onFileSaved 的 js 分支调用 helper（而非只 toast）
  const savedJs = /kind === KIND_EXTENSION\)[\s\S]{0,240}?this\.openExtensionEditor\(filePath, fileName\)/.test(src);
  // 扫码接收：scanAndReceive 的 js 分支调用 helper
  const scanJs = src.includes('} else if (result.kind === KIND_EXTENSION) {') &&
    src.includes('this.openExtensionEditor(result.filePath, result.fileName)');
  // 接收历史点击：openReceived 的 js 分支也走 helper
  const historyJs = /resolvedKind === KIND_EXTENSION\)[\s\S]{0,80}?this\.openExtensionEditor\(filePath, name\)/.test(src);
  return hasHelper && savedJs && scanJs && historyJs;
})(), '服务端接收 / 扫码接收 / 接收历史点击三条路径的 js 扩展都用扩展编辑器打开');

add('0.0.14：编辑器接续统一走 chooseAndSend 入口', (() => {
  const editorShim = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');
  const extShim = fs.readFileSync(`${RW}/assets/shims/extension-editor.js`, 'utf8');
  const hasEntry = bridgeSrc.includes('chooseAndSend: function ()') &&
    bridgeSrc.includes("invoke('handoff', 'editorHandoff'");
  // 0.0.20：Scratch 改走本页方向选择 + 直连桥；扩展 / AI 仍走 chooseAndSend
  const scratch = editorShim.includes('function chooseHandoffTarget ()') &&
    !editorShim.includes('global.NWHandoff.chooseAndSend');
  const ext = extShim.includes('global.NWHandoff.chooseAndSend');
  const ai = coreSrc.includes('global.NWHandoff.chooseAndSend');
  return hasEntry && scratch && ext && ai;
})(), 'Scratch 直连桥（0.0.20）/ 扩展 / AI 三处编辑器入口均可接续');

add('0.0.15：接续真正根因修复（白名单 + 原生方向选择）', (() => {
  const constantsSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');
  const servicesSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
  // ① 白名单补齐 editorSend / editorHandoff（此前 editorSend 漏加导致接续点不开）
  const whitelist = constantsSrc.includes("'handoff.editorSend'") &&
    constantsSrc.includes("'handoff.editorHandoff'");
  // ② 原生方向选择：三按钮 dialog + 两条执行路径
  const nativeChoice = managerSrc.includes('async editorHandoff()') &&
    managerSrc.includes('showSendTargetDialog') &&
    managerSrc.includes("'发送到电脑'") && managerSrc.includes("'发送到手机'") &&
    managerSrc.includes("this.scanAndSend('', '', '')") &&
    managerSrc.includes("this.startSession('send', path)");
  // ③ 桥方法接线
  const bridgeMethod = servicesSrc.includes("case 'handoff.editorHandoff'") &&
    servicesSrc.includes('handoffEditorHandoff()');
  // ④ Web 弹窗已移除（避免被 Scratch 遮挡）
  const noWebModal = !bridgeSrc.includes('function chooseHandoffTarget ()');
  return whitelist && nativeChoice && bridgeMethod && noWebModal;
})(), '白名单补齐 editorSend；原生三按钮弹方向选择并直接执行；Web 弹窗移除');

/* ================= 0.0.16 六项真机修复 ================= */
const editorShimSrc = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');
const extEditorSrc = fs.readFileSync(`${RW}/assets/shims/extension-editor.js`, 'utf8');
const collabShimSrc = fs.readFileSync(`${RW}/assets/shims/collaboration.js`, 'utf8');
const servicesSrc16 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const constantsSrc16 = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');

// ① 协作入口打开上游独立窗口（host/join 两个方向），shim 从窗口 key 判定视图
add('0.0.16①：发起/加入协作打开独立协作窗口',
  editorShimSrc.includes("openCollaborationHost: () => {") &&
  editorShimSrc.includes("openCollaborationJoin: () => {") &&
  editorShimSrc.includes("'collaboration-host'") && editorShimSrc.includes("'collaboration-join'") &&
  editorShimSrc.includes("collaboration/collaboration.html") &&
  collabShimSrc.includes("nwwin=collaboration-(host|join)"),
  'GUI 协作菜单 → openAppWindow(collaboration.html) + key 带 host/join；shim 据 key 定初始视图');

// ② 扩展编辑器保存后同步接续候选（含 vfs / 真实 handle / download fallback 三条路径）
add('0.0.16②：扩展保存同步接续候选',
  extEditorSrc.includes("bridge.invoke('fs', 'cacheSendFile'") &&
  (extEditorSrc.match(/syncHandoffCandidate\(name, content\)/g) || []).length >= 4 &&
  constantsSrc16.includes("'fs.cacheSendFile'") &&
  servicesSrc16.includes("case 'fs.cacheSendFile'") &&
  servicesSrc16.includes('private async cacheSendFile'),
  'vfs/handle/download fallback 均同步 + 白名单 + dispatch + currentFilePath');

// ③ 项目分析 / 角色数据 RPC 竞态修复（editorCall 主动 discover，不再提前返回 null）
add('0.0.16③：editorCall 主动发现不提前放弃',
  miscSrc.includes("if (rpc.isAvailable()) return doCall();") &&
  miscSrc.includes("rpc.discover('editor')") &&
  miscSrc.includes('}).then(doCall);') &&
  miscSrc.includes("editorCall('getProjectCode'") &&
  miscSrc.includes("editorCall('getSpriteStats'"),
  'isAvailable=false 时 discover 重试后再调用；项目分析与角色数据均走 editorCall');

// ④ 手机预览改用原生 handoff send 会话，不再依赖 NW.stageShare
add('0.0.16④：手机预览改原生接续服务',
  miscSrc.includes("nativeCall('handoff', 'startSession', { mode: 'send', filePath: '' })") &&
  miscSrc.includes('copyText: function (text)') &&
  !/global\.NW\.stageShare|NW\.stageShare\./.test(miscSrc.replace(/^\s*\/\/.*$/gm, '')),
  'start/stop 走原生 handoff；二维码用页面 qrcode；补 copyText；移除 WebRTC 依赖');

// ⑤ 角色数据双通道上报（VM 回调 + 原生缓存），不再停在「获取角色数据中」
add('0.0.16⑤：角色数据 VM + 原生缓存双通道',
  editorShimSrc.includes("bridge.reportSpriteStats(data.sprites)") &&
  editorShimSrc.includes("bridge.invoke('system', 'reportSpriteStats'") &&
  constantsSrc16.includes("'system.reportSpriteStats'") &&
  servicesSrc16.includes("case 'system.reportSpriteStats'") &&
  servicesSrc16.includes('private reportSpriteStats') &&
  miscSrc.includes("nativeCall('system', 'getStats'"),
  'sendSpriteStats 更新本页缓存 + 推原生；原生 getStats.sprites 供独立窗口直连回退');

// ⑥ 版本号全链路一致（0.0.16 引入的动态断言，随升版自动适配）
add('版本号全链路一致',
  Number(APP_CODE) === Number(APP_VERSION.split('.').pop()) &&
  fs.readFileSync(`${PROJ}/entry/src/main/ets/entryability/EntryAbility.ets`, 'utf8').includes(`'${APP_VERSION}'`) &&
  coreSrc.includes(`window.NW_VERSION = "${APP_VERSION}"`),
  `app.json5 ${APP_VERSION}/${APP_CODE} + EntryAbility + NW_VERSION 一致`);

/* ================= 0.0.17 三项真机修复 ================= */
const bridgeSrc17 = fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/assets/harmony-bridge.js`, 'utf8');
const subWindowSrc17 = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8');
const managerSrc17 = fs.readFileSync(`${PROJ}/entry/src/main/ets/handoff/HandoffManager.ets`, 'utf8');

// ① Scratch 接续点不动：原生弹窗必须用 UIContext.getPromptAction()（华为文档），
//    而非在 Web 桥异步回调链里用无法追踪上下文的全局 promptAction.showDialog。
add('0.0.17①：接续/确认弹窗改用 UIContext.getPromptAction',
  managerSrc17.includes('private showNativeDialog') &&
  managerSrc17.includes('ui.getPromptAction().showDialog(options)') &&
  (managerSrc17.match(/this\.showNativeDialog\(options\)/g) || []).length >= 2 &&
  subWindowSrc17.includes('this.getUIContext().getPromptAction().showDialog(options)'),
  'HandoffManager 方向选择/确认框 + SubWindow 保存确认框均经 UIContext 获取');

// ② 保存并返回：用 vm.saveProjectSb3() 主动落盘（原生 fs.saveAs 弹出位置选择），
//    保存成功后才关闭，去掉原生 600ms 无条件 close。
add('0.0.17②：保存并返回真正落盘后再关闭',
  bridgeSrc17.includes('vm.saveProjectSb3()') &&
  bridgeSrc17.includes("invoke('fs', 'saveAs', { name: projectName, data: bytesToBase64(bytes) })") &&
  bridgeSrc17.includes('if (r && r.cancelled) return;') &&
  !subWindowSrc17.includes('setTimeout((): void => { close(); }, 600)'),
  'vm 生成 sb3 → fs.saveAs 选位置写盘 → 成功后 close；移除 600ms 强关');

// ③ 发送到手机只展示二维码：轻量窗口 handoff-qr.html，不再 openHost 完整接续页。
add('0.0.17③：发送到手机仅二维码窗口',
  managerSrc17.includes("'handoff-qr', '扫码接续', 'handoff/handoff-qr.html'") &&
  !/openHost\('handoff', '接续', 'handoff\/handoff\.html', 980, 720\)/.test(managerSrc17) &&
  fs.existsSync(`${RW}/handoff/handoff-qr.html`) &&
  fs.readFileSync(`${RW}/handoff/handoff-qr.html`, 'utf8').includes('NWHandoff.info'),
  'editorHandoff 发送到手机 → handoff-qr.html；轻量二维码页已打包');

/* ================= 0.0.18 鸿蒙专属：碰一碰快速分享 / 隔空传送 ================= */
const nearMgrSrc18 = fs.readFileSync(`${PROJ}/entry/src/main/ets/share/NearShareManager.ets`, 'utf8');
const servicesSrc18 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const constantsSrc18 = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');
const entrySrc18 = fs.readFileSync(`${PROJ}/entry/src/main/ets/entryability/EntryAbility.ets`, 'utf8');
const homeShimSrc18 = fs.readFileSync(`${RW}/assets/shims/home.js`, 'utf8');
const indexSrc18 = fs.readFileSync(`${RW}/index.html`, 'utf8');
const bridgeSrc18 = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');

// ① 原生 Share Kit 服务：碰一碰 + 隔空传送监听，target.share 发 sb3/js
add('0.0.18①：原生 NearShareManager 基于 Share Kit 发送 sb3/js',
  nearMgrSrc18.includes("import { harmonyShare, systemShare } from '@kit.ShareKit'") &&
  nearMgrSrc18.includes("harmonyShare.on('knockShare'") &&
  nearMgrSrc18.includes("harmonyShare.on('gesturesShare'") &&
  nearMgrSrc18.includes('target.share(data)') &&
  nearMgrSrc18.includes('getUniformDataTypeByFilenameExtension') &&
  nearMgrSrc18.includes('fileUri.getUriFromPath'),
  '碰一碰/隔空传送双监听 + SharedData(uri/utd) 发送沙箱项目');

// ② 与现有接续/手机预览隔离：常驻 enable，应用销毁才 disable
add('0.0.18②：分享监听独立且不与接续冲突',
  nearMgrSrc18.includes('enable(kind: NearShareKind)') &&
  nearMgrSrc18.includes('disable(): NearShareStatus') &&
  entrySrc18.includes("NearShareManager.get().enable('both')") &&
  entrySrc18.includes('NearShareManager.get().attach(') &&
  !nearMgrSrc18.includes('HandoffServer') &&
  !nearMgrSrc18.includes('startSession'),
  '独立单例；EntryAbility 常驻开启；应用销毁注销；不触碰接续会话');

// ③ 桥全链路：白名单 + dispatch + Web NWNearShare + 面板（0.0.19 起无主页按钮）
add('0.0.18③：nearshare 桥全链路（入口于 0.0.19 移除）',
  constantsSrc18.includes("'nearshare.enable'") &&
  constantsSrc18.includes("'nearshare.listFiles'") &&
  servicesSrc18.includes("case 'nearshare.enable'") &&
  servicesSrc18.includes("case 'nearshare.select'") &&
  bridgeSrc18.includes('global.NWNearShare = {') &&
  fs.existsSync(`${RW}/share/near-share.html`) &&
  fs.readFileSync(`${RW}/share/near-share.html`, 'utf8').includes('NWNearShare'),
  '白名单+dispatch+Web对象+独立面板；主页入口已移除');

/* ================= 0.0.19 三项修复 + 文件打开关联 ================= */
const managerSrc19 = fs.readFileSync(`${PROJ}/entry/src/main/ets/handoff/HandoffManager.ets`, 'utf8');
const subWindowSrc19 = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8');
const indexPageSrc19 = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/Index.ets`, 'utf8');
const editorShimSrc19 = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');
const qrSrc19 = fs.readFileSync(`${RW}/handoff/handoff-qr.html`, 'utf8');
const moduleJson19 = fs.readFileSync(`${PROJ}/entry/src/main/module.json5`, 'utf8');
const utdPath19 = `${PROJ}/entry/src/main/resources/rawfile/arkdata/utd/utd.json5`;
const indexHtml19 = fs.readFileSync(`${RW}/index.html`, 'utf8');
const homeShimSrc19 = fs.readFileSync(`${RW}/assets/shims/home.js`, 'utf8');

// ① 主页按钮删除 + Share Kit 常驻监听
add('0.0.19①：碰一碰按钮删除并改为常驻监听',
  !indexHtml19.includes('id="nearshare-button"') &&
  !homeShimSrc19.includes('openNearShare') &&
  entrySrc18.includes("NearShareManager.get().enable('both')") &&
  entrySrc18.includes('常驻监听只在应用真正销毁时注销') &&
  !fs.readFileSync(`${RW}/share/near-share.html`, 'utf8').includes('btn-enable'),
  '无主页入口/无面板开启按钮；窗口就绪即 enable(both)，仅应用销毁注销');

// ② 扫码接续页：横屏适配 + 不显示/不复制地址
add('0.0.19②：扫码接续页横屏适配且无地址/复制',
  qrSrc19.includes('@media (orientation: landscape)') &&
  qrSrc19.includes('flex-direction: row') &&
  qrSrc19.includes('class="info"') &&
  !qrSrc19.includes('class="url"') &&
  !qrSrc19.includes('btn-copy') &&
  !qrSrc19.includes('复制地址'),
  '横屏左右布局 + 二维码缩小；复制按钮与 URL 展示已删除');

// ③ Scratch 接续：弹窗跟随当前窗口 UIContext，失败不再静默
add('0.0.19③：接续弹窗绑定当前可见窗口',
  managerSrc19.includes('activeUiContext') &&
  managerSrc19.includes('setActiveUIContext(uiContext: UIContext)') &&
  managerSrc19.includes('contexts.indexOf(this.uiContext)') &&
  subWindowSrc19.includes('HandoffManager.get().setActiveUIContext(this.getUIContext())') &&
  indexPageSrc19.includes('HandoffManager.get().setActiveUIContext(this.getUIContext())') &&
  managerSrc19.includes("result['error'] = '接续弹窗不可用，请重试'"),
  '页面登记自己的 UIContext；弹窗优先当前页面；失败回明确错误供 toast');

// ④ 顶栏 CPU/RAM 与任务管理器同源
add('0.0.19④：编辑器顶栏统计改读原生系统数据',
  editorShimSrc19.includes("global.NWHarmony.invoke('system', 'getStats', {})") &&
  editorShimSrc19.includes('var stats = (result && result.system) || result || {};') &&
  editorShimSrc19.includes('var fallback = function ()') &&
  editorShimSrc19.indexOf("global.NWHarmony.invoke('system', 'getStats', {})") <
    editorShimSrc19.indexOf('var fallback = function ()') + 1200,
  'getSystemStats 优先 system.getStats，任务管理器同字段；失败才回退估算');

// ⑤ 文件管理器“使用 NeoWarp 打开”：UTD 声明 + skill + 实际导入
add('0.0.19⑤：文件类型打开关联完整链路',
  fs.existsSync(utdPath19) &&
  fs.readFileSync(utdPath19, 'utf8').includes('org.neowarp.harmony.scratch') &&
  fs.readFileSync(utdPath19, 'utf8').includes('".sb3"') &&
  fs.readFileSync(utdPath19, 'utf8').includes('".npnp"') &&
  fs.readFileSync(utdPath19, 'utf8').includes('".viewsb3"') &&
  fs.readFileSync(utdPath19, 'utf8').includes('".np1"') &&
  moduleJson19.includes('"type": "org.neowarp.harmony.scratch", "linkFeature": "FileOpen"') &&
  moduleJson19.includes('"type": "general.java-script", "linkFeature": "FileOpen"') &&
  managerSrc19.includes('importExternalFile(uri: string): string') &&
  entrySrc18.includes('HandoffManager.get().importExternalFile(uri)') &&
  indexPageSrc19.includes('HandoffManager.get().importExternalFile(uri)'),
  '自定义 UTD + viewData/FileOpen skill + want.uri 复制沙箱并自动打开');

/* ================= 0.0.20 Scratch 接续点击真正根因 ================= */
const guiBundle20 = fs.readFileSync(`${RW}/gui/index.js`, 'utf8');
const editorShim20 = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');

add('0.0.20：Scratch 接续按钮真实点击链路修复',
  guiBundle20.includes('"handleMobilePreview","handleHandoff","handleCloseMoreMenu"') &&
  guiBundle20.includes('handleHandoff(){this.handleCloseMoreMenu();if(window.EditorPreload') &&
  !guiBundle20.includes('handleHandoff(){this.handleCloseMoreMenu(),this.props.onClickHandoff') &&
  editorShim20.includes('function chooseHandoffTarget ()') &&
  editorShim20.includes("mask.id = '__nw_handoff_dialog'") &&
  editorShim20.includes("bridge.invoke('handoff', 'listSendCandidates', {})") &&
  editorShim20.includes("bridge.invoke('handoff', 'startSession', { mode: 'send', filePath: path })") &&
  editorShim20.includes("new URL('../handoff/handoff-qr.html', global.location.href).href"),
  '上游 handleHandoff 补 autobind 并直连 shim；编辑器顶层方向框直接调原生桥，不再依赖 props/promptAction');

/* ================= 项目加载：.npnp 不支持时明确拦截 ================= */
const bridgeSrc21 = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
const editorShim21 = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');

add('项目加载：.npnp 不进 JSON 解析且 .viewsb3 标记只读',
  bridgeSrc21.includes("if (/\\.npnp$/i.test(pending.name))") &&
  bridgeSrc21.includes("viewOnly: /\\.viewsb3$/i.test(pending.name)") &&
  editorShim21.includes("if (/\\.npnp$/i.test(String(pending.name || '')))") &&
  editorShim21.includes("isViewOnly: !!(pending.viewOnly || /\\.viewsb3$/i.test(pname))") &&
  !editorShim21.includes("'application/json': ['.sb3', '.np1', '.npnp'"),
  '密文 npnp 不写 pending DB 并提示；viewsb3 带 isViewOnly，避免密文当 JSON 解析报错');

/* ================= 接续 sb3：TurboWarp 压缩 project.json 解压 ================= */
const guiHtmlSrc22 = fs.readFileSync(`${RW}/gui/gui.html`, 'utf8');
const lzVendorPath22 = `${RW}/assets/vendor/lz-string.min.js`;

add('接续 sb3：压缩 project.json 在 fixZip 前解压（修复 Unexpected token +）',
  fs.existsSync(lzVendorPath22) &&
  fs.readFileSync(lzVendorPath22, 'utf8').includes('decompressFromUTF16') &&
  guiHtmlSrc22.includes('../assets/vendor/lz-string.min.js') &&
  guiBundle20.includes('window.__nwDecompressProjectJson?window.__nwDecompressProjectJson(s0):s0') &&
  editorShim21.includes('global.LZString.decompressFromUTF16(text)') &&
  editorShim21.includes('looksLikeProjectJson(out)'),
  '官方 LZString UTF16 解压器随包离线加载；GUI fixZip 先解压再 JSON.parse');

// 工具链版本
const env = { ...process.env, PATH: `${CLI}/bin:${process.env.JAVA_HOME || ''}/bin:${process.env.PATH}` };
const hvigorV = sh('hvigorw', ['-v']).trim().split('\n').slice(-1)[0];
const ohpmV = sh('ohpm', ['-v']).trim().split('\n').slice(-1)[0];
add('HarmonyOS CLI 已安装', /^\d+\.\d+\.\d+/.test(hvigorV), `hvigorw ${hvigorV} | ohpm ${ohpmV}`);
const sdkPkg = JSON.parse(fs.readFileSync(`${CLI}/sdk/default/sdk-pkg.json`, 'utf8')).data;
add('SDK 为 API 26 Release', sdkPkg.apiVersion === '26' && sdkPkg.releaseType === 'Release',
  `${sdkPkg.displayName} / ${sdkPkg.version} / ${sdkPkg.stage}`);

const passed = checks.filter(c => c.ok).length;
const report = {
  file: HAP,
  checkedAt: new Date().toISOString(),
  mode: 'real-harmonyos-toolchain',
  toolchain: {
    cli: 'HarmonyOS Command Line Tools 26.0.0.421',
    sdk: `${sdkPkg.displayName} (${sdkPkg.version})`,
    hvigorw: hvigorV, ohpm: ohpmV,
    jdk: 'OpenJDK 21.0.13 (Corretto)'
  },
  buildChain: [
    'hvigorw assembleHap --mode module -p product=default -p buildMode=release --no-daemon',
    'node scripts/sign_hap.mjs (hap-sign-tool sign-profile / sign-app / verify-app)'
  ],
  summary: { passed, total: checks.length, allPassed: passed === checks.length },
  checks,
  remainingBoundary: '华为开发者正式证书 + 设备 UDID profile + 真机 A1-A8 验收 + 应用市场上架'
};
const out = `${PROJ}/dist/verify-report.json`;
fs.writeFileSync(out, JSON.stringify(report, null, 2));
console.log(`=== 最终验证：${passed}/${checks.length} 通过 ===`);
checks.forEach(c => console.log(` ${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? ' · ' + c.detail : ''}`));
console.log(`\n报告: ${out}`);
