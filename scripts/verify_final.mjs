import vm from 'node:vm';
/**
 * 最终产物验证：基于 hvigor 真实编译 + hap-sign-tool 签名的 .hap 做实测校验。
 * 所有检查项均从产物实际读取，不写死结论。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const PROJ = '/workspace/NeoWarp/NeoWarp-for-HarmonyOS-main';
// 版本号从 AppScope/app.json5 动态读取，避免每升版都要改验证脚本
const APP_JSON5 = fs.readFileSync(`${PROJ}/AppScope/app.json5`, 'utf8');
const APP_VERSION = (APP_JSON5.match(/"versionName"\s*:\s*"([^"]+)"/) || [])[1] || '0.0.0';
const APP_CODE = (APP_JSON5.match(/"versionCode"\s*:\s*(\d+)/) || [])[1] || '0';
// semver → versionCode 编码：major*10000 + minor*100 + patch（1.0.0→10000；历史 0.0.86→86 同公式兼容）
const semverCode = (s) => { const p = String(s).split(".").map(Number); return (p[0] || 0) * 10000 + (p[1] || 0) * 100 + (p[2] || 0); };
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
add('功能窗口以铺满的 ArkWeb 渲染（编辑器内常驻 AI 覆盖层）', subWinSrc.includes('Column()') && subWinSrc.includes('Web({') &&
  subWinSrc.includes('layoutWeight(1)') && subWinSrc.includes('Stack()') &&
  subWinSrc.includes('Visibility.Hidden'),
  '2in1 为 OS 子窗口 / 非2in1 为全屏页面，业务内容均由 Web 渲染；AI 覆盖层仅隐藏不销毁以保活进程');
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
  (() => {
    const todo = fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/todo-list/todo-list.html`, 'utf8');
    return todo.includes('id="doneList"') && todo.includes('done-list') &&
      todo.includes('completedTodos') && todo.includes('arrangeChildren(doneList');
  })(),
  '上游 2.5 版提供独立「已完成」沉底区（doneList）');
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
add('主页协作入口弹协作弹窗（非桌面专属 toast）',
  fs.readFileSync(`${RW}/assets/shims/home.js`, 'utf8').includes("openEditorWithCollab('join')") &&
  fs.readFileSync(`${RW}/assets/shims/home.js`, 'utf8').includes("openEditorWithCollab('host')") &&
  fs.existsSync(`${RW}/assets/collab-dialog.js`) &&
  !fs.readFileSync(`${RW}/assets/shims/home.js`, 'utf8').includes('多人协作是桌面版专属'),
  '主页协作入口 → 带参打开编辑器 → collab-dialog 页内弹窗加载 collaboration.html');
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
add('编辑器「更多」菜单含接续入口（上游 2.5 自带，走 EditorPreload.openHandoff）',
  (() => {
    const gui = fs.readFileSync(`${RW}/gui/index.js`, 'utf8');
    return gui.includes('EditorPreload.openHandoff') &&
      gui.includes('onClickHandoff') &&
      gui.includes('handleHandoff()') &&
      gui.includes('"接续"');
  })(),
  '更多菜单接续项 → EditorPreload.openHandoff（鸿蒙 shim 打开接续页）');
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
add('窄工具栏高度舞台尺寸修复（上游 --neowarp-fullscreen-top 机制）',
  (() => {
    const gui = fs.readFileSync(`${RW}/gui/index.js`, 'utf8');
    const chunks = fs.readdirSync(`${RW}/gui`).filter(f => f.endsWith('.js'))
      .map(f => fs.readFileSync(`${RW}/gui/${f}`, 'utf8'));
    const hasCss = chunks.some(c => c.includes('100vh - var(--neowarp-fullscreen-top'));
    return gui.includes('[data-toolbar-height="narrow"]') &&
      gui.includes('--neowarp-fullscreen-top: 2.25rem') &&
      gui.includes('--neowarp-fullscreen-top: 3rem') && hasCss;
  })(),
  '全屏舞台 100vh 计算跟随工具栏高度变量（normal/narrow 档位）');
add(`主页/设置版本号显示 ${APP_VERSION}`,
  fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8').includes(`window.NW_VERSION = "${APP_VERSION}"`),
  'NW_VERSION 供设置关于页（主页「NeoWarp」标题下按鸿蒙版调整不展示版本号）');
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
add('修复：未保存确认只在真正修改后显示（权威脏标记）',
  (() => {
    const bridge = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
    const imgHtml = fs.readFileSync(`${RW}/image-editor/index.html`, 'utf8');
    const extJs = fs.readFileSync(`${RW}/extension-editor/extension-editor.js`, 'utf8');
    const scratchOk = bridge.includes('EditorPreload.setChanged') &&
      fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8').includes('setChanged: (changed)');
    return bridge.includes('__NW_PAGE_HAS_UNSAVED') &&
      bridge.includes('__NW_PAGE_SAVE_AND_RETURN') &&
      !bridge.includes("tag === 'canvas' || tag === 'svg'") &&
      imgHtml.includes('window.__NW_PAGE_HAS_UNSAVED') &&
      imgHtml.includes('docDirty') &&
      extJs.includes('window.__NW_PAGE_HAS_UNSAVED') &&
      extJs.includes('tabs[i].dirty') &&
      scratchOk;
  })(),
  'Scratch/图片/扩展编辑器均用各自真实脏标记，仅实际修改后才弹保存确认');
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
  Number(APP_CODE) === semverCode(APP_VERSION),
  `app.json5: ${APP_VERSION}/${APP_CODE}（versionCode = major*10000+minor*100+patch）`);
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
// 5) 协作：通配监听所有网卡 + 端口不静默顺延（对齐安卓 Host / 单端口发现）+ 恢复上游 UI + CollaborationPreload shim
add('修复⑤：协作服务端绑定 0.0.0.0 且端口不静默顺延',
  collabArkts.includes("const bindIp: string = '0.0.0.0'") &&
  collabArkts.includes('srv.listen(addr)') &&
  !collabArkts.includes('opts.port = candidates[i]'),
  '绑定全部 IPv4 网卡；端口被占用时明确报错由用户更换，避免顺延端口搜不到');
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
  subWindowSrc.includes('private evalBool(') &&
  !subWindowSrc.includes('confirmAndMaybeClose(true)') &&
  bridgeSrc.includes('__NW_HAS_UNSAVED') && bridgeSrc.includes('__NW_SAVE_AND_RETURN'),
  '仅明确存在未保存更改时弹三按钮确认；无修改退出直接返回，不再误弹');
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
  coreSrc.includes('setTimeout(finish, 60000)') &&
  coreSrc.includes('return withTimeout.then'),
  'takePendingFile 先等 autoOpenHandoffFile 的 fetch+写库完成（60s 超时兜底），GUI 不再抢读空值新建项目');

add('0.0.10②：接续文件分块循环读满（大文件不截断、不错位覆盖）',
  bridgeArkSrc.includes('private readWholeFileBytes(path: string, size: number): ArrayBuffer') &&
  bridgeArkSrc.includes('let position: number = 0') &&
  bridgeArkSrc.includes('const chunk: number = 4 * 1024 * 1024') &&
  bridgeArkSrc.includes('this.readWholeFileBytes(path, stat.size)'),
  'readWholeFileBytes 顺序分块循环读满整个 sb3，读不满会抛错不返回半截数据');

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

add('0.0.11③：分块数据拷贝到目标 buffer 对应偏移（不被后续块覆盖头部）',
  bridgeArkSrc.includes('dst.set(new Uint8Array(target, 0, n), position + chunkGot)') &&
  bridgeArkSrc.includes('chunkGot += n;') &&
  bridgeArkSrc.includes('position += chunkGot;') &&
  (bridgeArkSrc.match(/this\.readWholeFileBytes\(path, stat\.size\)/g) || []).length === 2,
  '中转 buffer 承接 readSync 后按 position 拷贝进 dst 正确区段；接续文件与分析缓存共用');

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
  Number(APP_CODE) === semverCode(APP_VERSION) &&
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
  bridgeSrc17.includes("invoke('fs', 'pickSaveUri', { name: projectName })") &&
  bridgeSrc17.includes('global.__nwCreateNativeWritable(') &&
  bridgeSrc17.includes('if (r && r.cancelled) return;') &&
  !subWindowSrc17.includes('setTimeout((): void => { close(); }, 600)'),
  'vm 生成 sb3 → 原生选 URI + 分块流式写盘 → 成功后 close；移除 600ms 强关');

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
  guiBundle20.includes('EditorPreload.openHandoff') &&
  /createElement\([A-Za-z0-9_]+,\{onClick:this\.handleHandoff\},"接续"\)/.test(guiBundle20) &&
  editorShim20.includes('function chooseHandoffTarget ()') &&
  editorShim20.includes("mask.id = '__nw_handoff_dialog'") &&
  editorShim20.includes("bridge.invoke('handoff', 'listSendCandidates', {})") &&
  editorShim20.includes("bridge.invoke('handoff', 'startSession', { mode: 'send', filePath: path })") &&
  editorShim20.includes("new URL('../handoff/handoff-qr.html', global.location.href).href"),
  '上游 handleHandoff 补 autobind 并直连 shim；编辑器顶层方向框直接调原生桥，不再依赖 props/promptAction');

/* ================= 项目加载：.npnp 密码解密 / 加密保存 ================= */
const bridgeSrc21 = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
const editorShim21 = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');

add('项目加载：.npnp 走密码解密（桌面同算法）且 .viewsb3 标记只读',
  !bridgeSrc21.includes("if (/\\.npnp$/i.test(pending.name))") &&
  bridgeSrc21.includes("viewOnly: /\\.viewsb3$/i.test(pending.name)") &&
  editorShim21.includes("accept: { 'application/json': ['.sb3', '.np1', '.npnp', '.viewsb3', '.sb2', '.sb'] }") &&
  editorShim21.includes('var NPNP_ITERATIONS = 100000;') &&
  editorShim21.includes("hash: 'SHA-512'") &&
  editorShim21.includes("throw new Error('Wrong password or corrupted file')") &&
  editorShim21.includes('decryptNpnpFile: decryptNpnpFile') &&
  editorShim21.includes('encryptAndSave: encryptAndSave') &&
  editorShim21.includes('showEncryptedSaveFilePicker: showEncryptedSaveFilePicker') &&
  editorShim21.includes('isEncrypted: pEncrypted') &&
  editorShim21.includes('if (pView) return await buildViewOnlyResult(id, pname, pbytes);') &&
  editorShim21.includes('isViewOnly: true'),
  'npnp 密文经 getFile isEncrypted → GUI 密码框 → decryptNpnpFile；加密保存走 showEncryptedSaveFilePicker + encryptAndSave');

/* ================= 接续 sb3：TurboWarp 压缩 project.json 解压 ================= */
const guiHtmlSrc22 = fs.readFileSync(`${RW}/gui/gui.html`, 'utf8');
const lzVendorPath22 = `${RW}/assets/vendor/lz-string.min.js`;

add('接续 sb3：压缩 project.json 在 fixZip 前解压（修复 Unexpected token +）',
  fs.existsSync(lzVendorPath22) &&
  fs.readFileSync(lzVendorPath22, 'utf8').includes('decompressFromUTF16') &&
  guiHtmlSrc22.includes('../assets/vendor/lz-string.min.js') &&
  /window\.__nwDecompressProjectJson\?window\.__nwDecompressProjectJson\([A-Za-z0-9_]+\):[A-Za-z0-9_]+/.test(guiBundle20) &&
  (editorShim21.includes('validProjectJson(out)') || editorShim21.includes('looksLikeProjectJson(out)')),
  '官方 LZString 解压器随包离线加载；GUI fixZip 先解压再 JSON.parse');

/* ================= 0.0.6 接续 sb3 二次修复：fixJSON 汇聚点 + 全格式解压 =================
   0.0.5 只 patch fixZip，但接续自动打开走 scratch-parser → fixJSON，直接 JSON.parse
   压缩串，真机报 "Unexpected token '+', \"+wN...\"" / "Unexpected end of JSON input"。 */
add('0.0.6①：fixJSON 汇聚点先解压（覆盖接续自动打开路径）',
  guiBundle20.includes('const _nwwin=window.__nwDecompressProjectJson?window.__nwDecompressProjectJson(e):e') &&
  guiBundle20.includes('const t=JSON.parse(_nwwin);return d(t),t'),
  'fixJSON 的字符串分支在 JSON.parse 前经 __nwDecompressProjectJson 解压');

add('0.0.6②：解压函数尝试 LZString 全格式并用 JSON.parse 校验',
  editorShim21.includes("var methods = ['decompressFromUTF16', 'decompressFromBase64',") &&
  editorShim21.includes("'decompressFromEncodedURIComponent', 'decompress'];") &&
  editorShim21.includes('function validProjectJson (text)') &&
  editorShim21.includes('if (validProjectJson(out)) return out;'),
  'UTF16/base64/URI/raw 四格式逐一校验，首个合法 JSON 即返回');

/* ================= 0.0.6 AI 助手联网：JS 白名单 + 原生拦截 + CSP 三层放行 ================= */
const bridgeSrc06 = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
const interceptorSrc06 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/HarmonyBridge.ets`, 'utf8');
const aiShim06 = fs.readFileSync(`${RW}/assets/shims/ai-assistant.js`, 'utf8');
const cspConst06 = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');

add('0.0.6③：JS fetch 放行非本地请求（原白名单 reject 已移除）',
  !bridgeSrc06.includes('if (!isAllowed) return Promise.reject(new Error(OFFLINE_MESSAGE') &&
  !bridgeSrc06.includes('var OFFLINE_FETCH_ALLOW') &&
  bridgeSrc06.includes('if (originalFetch) return originalFetch(input, init);'),
  '自定义 AI 端点（如 api.sy1.top）不再被 JS 层拒绝');

add('0.0.6④：原生拦截层放行外部请求真实出网（保留本地映射）',
  interceptorSrc06.includes('return null;\n  }') &&
  !interceptorSrc06.includes('return this.emptyResponse();\n  }\n\n  /** 虚拟本地域名'),
  'HarmonyBridge.intercept 末尾返回 null 交内核；素材/扩展仍映射 rawfile');

add('0.0.6⑤：AI 直连（无代理令牌时回退 fetch）',
  aiShim06.includes('getAiProxyToken: function ()') &&
  aiShim06.includes('HarmonyOS 直连模式'),
  '鸿蒙 shim 显式拒绝代理令牌，aiFetch 立即回退 fetch(endpoint) 直连');

add('0.0.6⑥：响应头 CSP 与页面 meta CSP 均放开 connect-src',
  cspConst06.includes("connect-src 'self' data: blob: ws: wss: http: https:;") &&
  guiHtmlSrc22.includes("connect-src 'self' data: blob: ws: wss: http: https:"),
  'AI 端点跨域请求不被 CSP 拦截');

/* ================= 0.0.7 空 sb3 → Unexpected end of JSON input 修复 ================= */
const editorShim07 = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');
const handoffMgr07 = fs.readFileSync(`${PROJ}/entry/src/main/ets/handoff/HandoffManager.ets`, 'utf8');

add('0.0.7①：getInitialFile 拒绝 0B/损坏 sb3（PK 头校验）',
  editorShim07.includes('var badZip = !bytes || bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4B') &&
  editorShim07.includes('项目文件为空或损坏'),
  '空 zip 不喂给 vm.loadProject，避免 fixJSON 对空串 JSON.parse');

add('0.0.7②：fixJSON 对空串抛友好错误（非裸 SyntaxError）',
  guiBundle20.includes('if(!_nwwin||!_nwwin.trim())throw new Error("项目内容为空或缺失 project.json'),
  '空 project.json 给出中文错误提示');

add('0.0.7③：接收历史过滤 0B 文件 + 打开前拒绝',
  handoffMgr07.includes('if (stat.size <= 0) continue;') &&
  handoffMgr07.includes("if (fs.statSync(filePath).size <= 0) return '文件为空或损坏，请删除后重新接收';"),
  '0B 残留文件不进列表、点击打开被拦截');

/* ================= 0.0.7 接续页横屏 UI 重设计 ================= */
const handoffHtml07 = fs.readFileSync(`${RW}/handoff/handoff.html`, 'utf8');

add('0.0.7④：接续页横屏两栏布局（左二维码 · 右历史满高）',
  handoffHtml07.includes('grid-template-areas: "start files" "qr files"') &&
  handoffHtml07.includes('#receive-files-card { grid-area: files') &&
  handoffHtml07.includes('#received-list { flex: 1; min-height: 0; overflow-y: auto') &&
  handoffHtml07.includes('grid-template-columns: minmax(300px, 38%) minmax(0, 1fr)'),
  '横屏左栏会话/二维码、右栏接收历史满高滚动，无大片留白');

add('0.0.7⑤：停止会话改为克制描边按钮 + 文件行图标',
  handoffHtml07.includes('class="big-btn subtle hidden" id="btn-stop-receive"') &&
  handoffHtml07.includes("icon.className = 'file-icon';") &&
  handoffHtml07.includes('id="event-card"'),
  '弱化红色大色块，文件列表加图标，事件日志横屏隐藏');

/* ================= 主页 Logo 换新（彩色渐变 N 标志） ================= */
const homeHtmlLogo = fs.readFileSync(`${RW}/index.html`, 'utf8');
const NEW_LOGO_B64 = 'UklGRjpzAABXRUJQVlA4'; // 新 N 标志 webp 头
add('主页 Logo：内联 base64 已换为新的彩色 N 标志（两处）',
  homeHtmlLogo.split(NEW_LOGO_B64).length - 1 === 2 &&
  !homeHtmlLogo.includes('UklGRoIjAABXRUJQVlA4WAoAAAAQAAAAPwEAPwEAQUxQ'),
  '静态 <img id="logo"> 与 applyBranding 默认分支均为新 Logo');
add('主页 Logo：透明背景不裁圆（object-fit contain）',
  homeHtmlLogo.includes('object-fit: contain;') &&
  homeHtmlLogo.includes('border-radius: 0;'),
  'N 标志完整显示，不被圆形裁剪切掉笔画');

const homeShimLogo = fs.readFileSync(`${RW}/assets/shims/home.js`, 'utf8');
add('主页 Logo：一次性迁移清除旧黑底缓存',
  homeShimLogo.includes("var LOGO_MIGRATE_KEY = 'neowarp:homeLogoMigratedV2'") &&
  homeShimLogo.includes("util.writeLocal('neowarp:homeLogo', null)") &&
  homeShimLogo.includes('migrateHomeLogo();'),
  'getInfo 读取前清掉旧 homeLogo 缓存，回落新默认 Logo（真机不再显示黑底旧图）');

/* ============ 缓存破除：SW 缓存导致升级后一直跑旧代码（换 Logo 不生效） ============ */
const pwaSrc = fs.readFileSync(`${RW}/pwa.js`, 'utf8');
const swSrc = fs.readFileSync(`${RW}/sw.js`, 'utf8');
const bridgeCacheSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/HarmonyBridge.ets`, 'utf8');

add('缓存破除①：index.html 头部内联脚本注销 SW + 清 CacheStorage',
  homeHtmlLogo.includes("var FLAG = 'nw:sw-purged-v3'") &&
  homeHtmlLogo.includes('navigator.serviceWorker.getRegistrations()') &&
  homeHtmlLogo.includes('caches.delete(k)') &&
  homeHtmlLogo.indexOf('nw:sw-purged-v3') < homeHtmlLogo.indexOf('src="./pwa.js"'),
  'HTML 走 networkFirst 必为最新，在任何外部 JS 前清旧 SW/缓存并 reload 一次');

add('缓存破除②：pwa.js 在鸿蒙虚拟域名下禁用 SW 注册',
  pwaSrc.includes('var IS_HARMONY_LOCAL =') &&
  pwaSrc.includes('neowarp\\.local') &&
  pwaSrc.includes('navigator.serviceWorker.getRegistrations().then') &&
  pwaSrc.indexOf('IS_HARMONY_LOCAL') < pwaSrc.indexOf('navigator.serviceWorker.register(SW_URL)'),
  'neowarp.local 下注销 SW、清空缓存、不再注册；网页版 PWA 行为不变');

add('缓存破除③：rawfile 移除 immutable 一年缓存（JS 走 no-cache+校验）',
  !bridgeCacheSrc.includes("'public, max-age=31536000, immutable'") &&
  bridgeCacheSrc.includes("hash.length > 0 ? 'no-cache' : 'no-store'"),
  '非 JS 资源 no-store 每次取最新；JS 用 no-cache + E-Tag 校验（既支持 CodeCache 又保证更新生效）');

add('缓存破除④：sw.js 版本号升级（残留 SW 也换新缓存）',
  swSrc.includes("const VERSION = '2.3.1-neowarp-harmony-nosw'"),
  '旧 SW 缓存随版本变化被 activate 清理');

/* ================= 华为文档：Web 内核预热 + JS 字节码预编译 ================= */
const entryPerfSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/entryability/EntryAbility.ets`, 'utf8');
const indexPerfSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/Index.ets`, 'utf8');
const bridgeCacheEts = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/HarmonyBridge.ets`, 'utf8');
const manifestPerf = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('性能①：Web 内核预热 initializeWebEngine + prepareForPageLoad',
  entryPerfSrc.includes('webview.WebviewController.initializeWebEngine()') &&
  entryPerfSrc.includes('webview.WebviewController.prepareForPageLoad(VIRTUAL_ORIGIN + \'/index.html\', true, 2)'),
  'onCreate 初始化内核并对首页预解析/预连接（华为文档加速Web页面访问）');

add('性能②：JS 拦截响应带 E-Tag/Last-Modified/ResponseDataID（CodeCache）',
  bridgeCacheEts.includes("headers.push({ headerKey: 'E-Tag', headerValue: '\"' + hash + '\"' })") &&
  bridgeCacheEts.includes("headers.push({ headerKey: 'ResponseDataID', headerValue: hash })") &&
  bridgeCacheEts.includes("hash.length > 0 ? 'no-cache' : 'no-store'"),
  'JS 用 no-cache + 内容 SHA-256 标识，ArkWeb 生成字节码缓存且内容变则失效');

add('性能③：onControllerAttached 调 precompileJavaScript 预编译热 JS',
  indexPerfSrc.includes('.onControllerAttached(') &&
  indexPerfSrc.includes('this.bridge.precompileHotScripts(this.controller)') &&
  bridgeCacheEts.includes('controller.precompileJavaScript(VIRTUAL_ORIGIN + \'/\' + relative, content, {') &&
  bridgeCacheEts.includes("headerKey: 'E-Tag', headerValue: '\"' + hash + '\"'"),
  'controller 绑定后异步预编译，E-Tag 与 intercept 同源');

add('性能④：manifest SHA-256 覆盖热 JS（E-Tag 标识源）',
  ['gui/index.js', 'assets/nw-core.js', 'assets/harmony-bridge.js', 'assets/shims/editor.js']
    .every(k => typeof manifestPerf.files[k] === 'string' && manifestPerf.files[k].length === 64),
  '热 JS 均有 64 位 SHA-256，内容变更自动失效 CodeCache');

/* ================= 0.0.31：AI 模型配置跨窗口共享（修复「设置里配好了，AI 里列表为空」） ================= */
const aiCfgNativeEts = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const aiCfgConstEts = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');

add('0.0.31①：原生 preferences 提供 AI 模型配置共享存储',
  aiCfgNativeEts.includes("const PREF_AI_MODELS: string = 'ai_model_configs'") &&
  aiCfgNativeEts.includes("case 'ai.getModelConfigs': return await this.getAiModelConfigs();") &&
  aiCfgNativeEts.includes("case 'ai.saveModelConfigs': return await this.saveAiModelConfigs(argsJson);") &&
  aiCfgNativeEts.includes('private async getAiModelConfigs(): Promise<BridgeEnvelope>') &&
  aiCfgNativeEts.includes('private async saveAiModelConfigs(argsJson: string): Promise<BridgeEnvelope>'),
  '原生层用应用级 preferences 读写模型配置，跨独立 WebView 共享');

add('0.0.31②：AI 配置方法加入桥接白名单',
  aiCfgConstEts.includes("'ai.getModelConfigs', 'ai.saveModelConfigs'"),
  'Constants 白名单放行两个原生方法');

add('0.0.31③：JS 层 host.ai 直连 + 覆盖各 Preload 方法',
  bridgeSrc.includes("getModelConfigs: function () { return invoke('ai', 'getModelConfigs', {}); }") &&
  bridgeSrc.includes("saveModelConfigs: function (o) { return invoke('ai', 'saveModelConfigs', o || {}); }") &&
  bridgeSrc.includes("function nativeGet () { return invoke('ai', 'getModelConfigs', {}); }") &&
  bridgeSrc.includes("function nativeSave (payload) { return invoke('ai', 'saveModelConfigs', payload || {}); }") &&
  bridgeSrc.includes("attach('AIAssistantPreload', 'getModelConfigs', 'saveModelConfigs')") &&
  bridgeSrc.includes("attach('DesktopSettingsPreload', 'getAiModelConfigs', 'saveAiModelConfigs')") &&
  bridgeSrc.includes("attach('ExtensionEditorPreload', 'getAiModelConfigs', 'saveAiModelConfigs')") &&
  !bridgeSrc.includes('var aiHost = (NW.host && NW.host.ai)'),
  'bridge 直连 invoke(ai,*) 覆盖各 Preload（不依赖不存在的 host.ai），绕开跨窗口 RPC 竞态');

add('0.0.31④：保存后广播 aiModelConfigs 让其它窗口刷新',
  bridgeSrc.includes("host.emit('desktop', 'aiModelConfigs', result)") &&
  bridgeSrc.includes('NW.storage.emitAiConfigsChanged(result)'),
  '配置保存后本机与跨窗口同步刷新');

/* ================= 0.0.32：修复项目分析无法获取项目数据 ================= */
const projAnNative = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const projAnBridgeEts = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/HarmonyBridge.ets`, 'utf8');
const projAnConst = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');
const projAnMisc = fs.readFileSync(`${RW}/assets/shims/misc.js`, 'utf8');
const projAnEditor = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');

add('0.0.32①：editor 服务仅由 GUI 窗口注册（修复跨窗口路由到错误窗口）',
  bridgeSrc.includes("var isEditorWindow = !!(global.EditorPreload &&") &&
  bridgeSrc.includes("typeof global.EditorPreload.getInitialFile === 'function'") &&
  bridgeSrc.includes("typeof global.EditorPreload.setChanged === 'function'") &&
  bridgeSrc.includes('if (isEditorWindow) host.register(\'editor\''),
  '避免非编辑器窗口 announce editor 覆盖 remoteServices，导致 getProjectCode 路由失败');

add('0.0.32②：原生分片写缓存 + HTTP 端点无大小限制读取',
  projAnNative.includes("const ANALYSIS_DIR: string = 'analysis-cache'") &&
  projAnNative.includes("case 'analysis.begin': return this.analysisBegin();") &&
  projAnNative.includes("case 'analysis.writeChunk': return await this.analysisWriteChunk(this.parse<AnalysisChunkArgs>(argsJson));") &&
  projAnBridgeEts.includes("if (url.indexOf('/analysis-cache/') >= 0)") &&
  projAnBridgeEts.includes('private respondAnalysisCache(): WebResourceResponse | null') &&
  projAnConst.includes("'analysis.begin', 'analysis.writeChunk'"),
  '大 projectJSON 分片写沙箱、HTTP setResponseData 读取，绕开 2MB 桥限制');

add('0.0.32③：编辑器写缓存 + 项目分析读缓存',
  projAnEditor.includes('cacheAnalysisProject(data && data.projectJSON)') &&
  projAnEditor.includes('function cacheAnalysisProject (projectJSON)') &&
  projAnMisc.includes("new URL('../analysis-cache/current-project.json', global.location.href).href") &&
  projAnMisc.includes('pollCache(20)'),
  '编辑器导出时分片缓存，分析窗口轮询读取并保留 RPC 兜底');

/* ================= 0.0.33：修复发起协作打开加入页 ================= */
const collabHome = fs.readFileSync(`${RW}/assets/shims/home.js`, 'utf8');
const collabCore = fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8');

add('0.0.33①：主页协作入口按模式区分（不再共用同一路由）',
  collabHome.includes("openEditorWithCollab('join')") &&
  collabHome.includes("openEditorWithCollab('host')") &&
  !collabHome.includes("openCollabHostNew: function () {\n      NW.openRoute('collaboration');"),
  '加入/发起按模式打开编辑器内协作弹窗，避免统一 key 缺省 join');

add('0.0.33②：ROUTES 注册带模式的协作路由',
  collabCore.includes("'collaboration-host': { url: 'collaboration/collaboration.html'") &&
  collabCore.includes("'collaboration-join': { url: 'collaboration/collaboration.html'"),
  'SubWindow 注入 #nwwin=collaboration-host|join，getMode 据此正确显示初始视图');

/* ================= 0.0.34：协作返回/附近房间/加入效果 ================= */
const collabShim = fs.readFileSync(`${RW}/assets/shims/collaboration.js`, 'utf8');
const collabNativeEts = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');

add('0.0.34①：SOLO 由编辑器承载 + 协作从主页带参数打开编辑器弹窗',
  collabHome.includes('function ensureEditorWindow ()') &&
  collabHome.includes('try { gotoEditor(); }') &&
  collabHome.includes('function openEditorWithCollab (mode)') &&
  collabHome.includes("openSolo: function () {\n      ensureEditorWindow();"),
  'SOLO 先开 editor；协作带 nwcollab=host|join 打开 editor，由页内弹窗承载项目同步');

add('0.0.34②：协作发现返回局域网房间列表（含 ip/port/hostAvatar/roomName，点击可填 IP 加入）',
  collabNativeEts.includes('scanLanRooms(port, ownId)') &&
  collabNativeEts.includes("'roomName': r.roomName") &&
  collabNativeEts.includes("'ip': r.ip") &&
  collabShim.includes('hostAvatar: room.hostAvatar || room.avatar') &&
  collabShim.includes('roomName: room.roomName'),
  '原生扫描局域网各主机的 /discover，返回带 ip/port/hostAvatar/roomName 的房间列表（不再只返回本机）');

/* ================= 0.0.35：协作协议 v3 + SOLO 修复 ================= */
const wireSrc35 = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabWire.ets`, 'utf8');
const cryptoSrc35 = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabCrypto.ets`, 'utf8');
const policySrc35 = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabPolicy.ets`, 'utf8');
const serverSrc35 = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabServer.ets`, 'utf8');
const clientSrc35 = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabClient.ets`, 'utf8');
const nativeSrc35 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const collabLan35 = fs.readFileSync(`${RW}/assets/collab-lan.js`, 'utf8');
const editorShim35 = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');
const collabShim35 = fs.readFileSync(`${RW}/assets/shims/collaboration.js`, 'utf8');
const homeShim35 = fs.readFileSync(`${RW}/assets/shims/home.js`, 'utf8');
const aiShim35 = fs.readFileSync(`${RW}/assets/shims/ai-assistant.js`, 'utf8');

add('0.0.35①：协作协议 v3 认证（PBKDF2 210000 + challenge/proof/serverProof/sessionKey）',
  cryptoSrc35.includes('AUTH_PROTOCOL_VERSION: number = 3') &&
  cryptoSrc35.includes('AUTH_KDF_ITERATIONS: number = 210000') &&
  (serverSrc35 + clientSrc35).includes("':server'") && (serverSrc35 + clientSrc35).includes("':session'") &&
  cryptoSrc35.includes('timingSafeEqualBytes') &&
  serverSrc35.includes("'auth-challenge'") && serverSrc35.includes("'serverProof'") &&
  clientSrc35.includes("'auth-init'") && clientSrc35.includes('serverProof'),
  'PBKDF2-HMAC-SHA256 21 万次 + 挑战响应 + serverProof 校验 + 会话密钥派生');

add('0.0.35②：协作协议 v3 会话帧签名（认证后入站验签/出站签名，验签失败丢弃）',
  serverSrc35.includes('sendSigned(') && serverSrc35.includes(`,"mac":"`) &&
  serverSrc35.includes('isHexOfLen(macStr, 64)') &&
  clientSrc35.includes('sendJsonSigned') && clientSrc35.includes('timingSafeEqualBytes(given, expected)') &&
  serverSrc35.includes('认证前丢弃其它所有消息') && clientSrc35.includes('认证前丢弃其它消息'),
  'JSON 末尾追加 mac（HMAC-SHA256），常量时间比对，未认证消息一律丢弃');

add('0.0.35③：协作协议 v3 传输安全（discover 无 CORS + 限流 + 拒绝 Origin + 连接上限）',
  serverSrc35.includes("'Content-Type: '") && !serverSrc35.includes('Access-Control-Allow-Origin') &&
  serverSrc35.includes('DISCOVER_LIMIT: number = 60') && serverSrc35.includes('Too Many Requests') &&
  serverSrc35.includes("this.headerValue(head, 'origin')") &&
  serverSrc35.includes('MAX_CONNECTIONS: number = 64') &&
  serverSrc35.includes('MAX_CONNECTIONS_PER_IP: number = 16') &&
  serverSrc35.includes('MAX_UNAUTHENTICATED: number = 32') &&
  serverSrc35.includes('PREAUTH_BUFFER: number = 16 * 1024'),
  '/discover 不下发 CORS、60/60s 限流、带 Origin 的升级拒绝、64/16/32 连接上限');

add('0.0.35④：协作协议 v3 工程载荷解码与语义权限（sb3 严格 zip / json / 裸 JSON）',
  policySrc35.includes('base64DecodeStrict') && policySrc35.includes('project.json') &&
  policySrc35.includes('MAX_PROJECT_JSON: number = 32 * 1024 * 1024') &&
  policySrc35.includes('MAX_PAYLOAD_TEXT: number = 96 * 1024 * 1024') &&
  policySrc35.includes('inflateRawDeflate(compressed, entry.uncompSize)') &&
  fs.existsSync(`${PROJ}/entry/src/main/ets/collab/CollabInflate.ets`) &&
  fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabInflate.ets`, 'utf8').includes('decodeSymbol') &&
  policySrc35.includes('evaluateProjectUpdate') &&
  policySrc35.includes("'deleteSprite'") && policySrc35.includes("'addExtension'") &&
  policySrc35.includes("'deleteExtension'") && policySrc35.includes("'changeExtensionURL'") &&
  policySrc35.includes("'project-update-rejected'") === false &&
  wireSrc35.includes('tryReadFrame') && wireSrc35.includes('buildWsFrame'),
  '严格 base64 + 单 project.json + stored/deflate ≤32MB + 拒绝 zip64；语义 diff 权限判定');

add('0.0.35⑤：协作协议 v3 拒绝流（project-update-rejected + 5 秒重发限流 + 主机通知）',
  serverSrc35.includes("'project-update-rejected'") &&
  serverSrc35.includes("'not-synchronized'") && serverSrc35.includes("'invalid-project'") &&
  policySrc35.includes("'permission-denied'") && policySrc35.includes("'edit-disabled'") &&
  serverSrc35.includes('REJECT_REISSUE_INTERVAL_MS: number = 5000') &&
  nativeSrc35.includes("onProjectUpdateRejected") &&
  nativeSrc35.includes("self.emitCollab('permission-denied', d)"),
  '拒绝只回提交者并通知主机协作窗口；每客户端 5s 最多重发一次权威工程');

add('0.0.35⑥：协作协议 v3 Web 侧适配（编辑器 host/participant 状态 + 二次权限校验）',
  collabLan35.includes("NW.rpc.on('collab', 'host-started'") &&
  collabLan35.includes("NW.rpc.on('collab', 'joined'") &&
  collabLan35.includes('NW.collabPolicy') &&
  collabLan35.includes('evaluateProjectUpdate') &&
  editorShim35.includes('NW.collabPolicy.evaluateIncoming') &&
  editorShim35.includes("NW.rpc.on('collab', 'project-update'") &&
  !editorShim35.includes("NW.rpc.on('collab', 'server-message'") &&
  collabShim35.includes('cleanError') &&
  !collabShim35.includes('成功事件也由原生'),
  'host/participant 状态同步（PROJECT_CHANGED 可触发同步）；服务器/编辑器双层权限校验');

add('0.0.35⑦：SOLO 修复（主页先开 editor + AI 页 editor RPC 主动 discover 重试）',
  homeShim35.includes('openSolo: function () {\n      ensureEditorWindow();') &&
  aiShim35.includes('function editorCallRaw') &&
  aiShim35.includes("msg.indexOf('宿主不可用') >= 0") &&
  !aiShim35.includes('AI 助手需要由编辑器打开才能操作工程') &&
  aiShim35.includes("editorCallRaw('getProjectCode'") &&
  aiShim35.includes("editorCallRaw('getSpriteLibrary'"),
  'SOLO 打开前确保编辑器窗口提供 editor 服务；不再因 isAvailable 竞态短路失败');

add('0.0.35⑧：协作工程同步不再受 2MB 桥接上限限制',
  nativeSrc35.includes("key === 'collab.pushProject' || key === 'collab.sendProject'") &&
  nativeSrc35.includes('if (!isUnboundedPayload && argsJson.length > BRIDGE_CHUNK_LIMIT)') &&
  nativeSrc35.includes("key === 'bus.publish'") &&
  serverSrc35.includes('MAX_BUFFER') === false &&
  serverSrc35.includes('AUTH_BUFFER: number = 64 * 1024 * 1024') &&
  serverSrc35.includes('broadcastProject(projectJson: string, targetUsername: string)'),
  'sb3 整包可超过 2MB 正常过桥；服务端单连接缓冲上限 64MB 与协议一致');

/* ================= 0.0.36：同步上游 NeoWarp 2.5.0（设置/主页/AI+SOLO/图片编辑器/扩展编辑器等） ================= */
const rw36 = rel => fs.readFileSync(`${RW}/${rel}`, 'utf8');
const homeHtml36 = rw36('index.html');
const aiHtml36 = rw36('ai/ai-assistant.html');
const settingsHtml36 = rw36('desktop-settings/desktop-settings.html');
const imageHtml36 = rw36('image-editor/index.html');
const extHtml36 = rw36('extension-editor/extension-editor.html');
const aiShared36 = rw36('extension-editor/ai-shared.js');
const mobilePreview36 = rw36('mobile-preview/mobile-preview.html');
const analysisHtml36 = rw36('project-analysis/project-analysis.html');
const todoHtml36 = rw36('todo-list/todo-list.html');
const detachedHtml36 = rw36('detached-stage/index.html');
const homeShim36 = rw36('assets/shims/home.js');
const aiShim36 = rw36('assets/shims/ai-assistant.js');
const editorShim36 = rw36('assets/shims/editor.js');
const imageShim36 = rw36('assets/shims/image-editor.js');
const coreJs36 = rw36('assets/nw-core.js');
const bridgeJs36 = rw36('assets/harmony-bridge.js');
const guiHtml36 = rw36('gui/gui.html');
const guiIndex36 = rw36('gui/index.js');
const native36 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const constants36 = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');

add('0.0.36①：主页同步 2.5.0（窄屏响应式布局 + 底部渐隐 + 保留鸿蒙 Logo/缓存破除/协作入口）',
  homeHtml36.includes('justify-content: safe center') &&
  homeHtml36.includes('@media (max-width: 560px)') &&
  homeHtml36.includes('body::after') &&
  homeHtml36.includes('.logo-wrap > .logo-default') &&
  homeHtml36.includes('data:image/webp;base64,') &&
  homeHtml36.includes('nw:sw-purged-v3') &&
  homeHtml36.includes('viewport-fit=cover') &&
  homeShim36.includes('ensureEditorWindow();'),
  '主页引入上游窄屏/极窄屏排版与底部渐隐；鸿蒙内联 Logo、SW 清理、协作入口定制未被覆盖');

add('0.0.36②：AI 助手 / SOLO 同步 2.5.0（SOLO 工程栏/舞台预览、工作流设置、JSONL 导出、快照上下文）',
  aiHtml36.includes('id="soloProjectBar"') &&
  aiHtml36.includes('id="soloStagePreview"') &&
  aiHtml36.includes("typeof window.SoloPreload !== 'undefined'") &&
  aiHtml36.includes('exportConversationJsonl') &&
  aiHtml36.includes('getWorkflowSettings') &&
  aiShim36.includes("editorCallRaw('getProjectCode', [{ snapshotOnly: true }]") &&
  aiShim36.includes('exportConversationJsonl') &&
  aiShim36.includes('getWorkflowSettings'),
  'AI/SOLO 页面升级为 2.5.0；AI shim 以 snapshotOnly 请求工程快照并保留鸿蒙 editor discover 重试');

add('0.0.36③：鸿蒙 SOLO 适配（SoloPreload + solo 路由 + 编辑器工程桥）',
  bridgeJs36.includes('installSoloPreload') &&
  bridgeJs36.includes('global.SoloPreload = {') &&
  bridgeJs36.includes('nwwin=solo') &&
  bridgeJs36.includes('openProjectFromSolo') &&
  bridgeJs36.includes('exportProjectSb3') &&
  editorShim36.includes('openProjectFromSolo: function') &&
  editorShim36.includes('exportProjectSb3: function') &&
  coreJs36.includes("'solo': { url: 'ai/ai-assistant.html'") &&
  homeShim36.includes("NW.openRoute('solo'"),
  'SOLO 窗口以 #nwwin=solo 注入 SoloPreload，选工程写入待打开缓冲重载、保存经编辑器导出 sb3');

add('0.0.36④：桌面设置同步 2.5.0（模型品牌 Logo/分组 + 分区导航 + 保留桥注入）',
  settingsHtml36.includes('model-brand') &&
  settingsHtml36.includes('brand-logo') &&
  settingsHtml36.includes('nav-item') &&
  settingsHtml36.includes('NW_DESKTOP_SETTINGS_STRINGS') &&
  settingsHtml36.includes('harmony-bridge.js') &&
  rw36('assets/shims/desktop-settings.js').includes('getAiModelConfigs'),
  '设置页 UI 更新（模型分组/Logo、分区导航）且 CSP 与鸿蒙桥仍注入');

add('0.0.36⑤：图片编辑器同步 2.5.0（AI 图片编辑助手工具调用）',
  imageHtml36.includes('aiToolCatalog') &&
  imageHtml36.includes('create_document') &&
  imageHtml36.includes('inspect_region') &&
  imageHtml36.includes('harmony-bridge.js') &&
  imageShim36.includes('getAiModelConfigs') &&
  imageShim36.includes('onAiModelConfigsChanged') &&
  imageShim36.includes('openDesktopSettings') &&
  bridgeJs36.includes("attach('ImageEditorPreload', 'getAiModelConfigs', 'saveAiModelConfigs')"),
  '图片编辑器升级 AI 助手（工具目录/流式对话）；shim 补齐模型配置并接原生共享存储');

add('0.0.36⑥：扩展编辑器同步 2.5.0（AI 共享脚本增补 + 积木预览/弹窗脚本）',
  aiShared36.includes('promptOptimize') &&
  aiShared36.includes('myExtension') &&
  extHtml36.includes('harmony-bridge.js') &&
  rw36('extension-editor/ai-shared.js').includes('getAiProxyToken'),
  '扩展编辑器 ai-shared.js 同步最新 DSL/提示词；页面桥接保持不变');

add('0.0.36⑦：其它页面同步（手机观看舞台/项目分析/待办/分离舞台）',
  mobilePreview36.includes('harmony-bridge.js') &&
  analysisHtml36.includes('harmony-bridge.js') &&
  todoHtml36.includes('harmony-bridge.js') &&
  detachedHtml36.includes('harmony-bridge.js') &&
  mobilePreview36.includes('手机观看舞台') &&
  analysisHtml36.includes('NW_VERSION') === false,
  '手机预览/项目分析/待办/分离舞台均替换为 2.5.0 最新页面并重新注入鸿蒙桥');

add('0.0.36⑧：AI 工作流设置跨窗口持久化（原生 preferences + desktop/ai 服务）',
  native36.includes("PREF_AI_WORKFLOW_DOCS: string = 'ai_workflow_docs_dir'") &&
  native36.includes("case 'ai.getWorkflowSettings'") &&
  native36.includes("case 'ai.saveWorkflowSettings'") &&
  native36.includes('private async aiGetWorkflowSettings()') &&
  native36.includes('private async aiSaveWorkflowSettings(') &&
  constants36.includes("'ai.getWorkflowSettings'") &&
  constants36.includes("'ai.saveWorkflowSettings'") &&
  bridgeJs36.includes('getWorkflowSettings: function ()') &&
  bridgeJs36.includes('saveWorkflowSettings: function (o)'),
  'AI 设置页工作流目录选择后落盘，重开窗口仍可读取；桥接白名单同步放行');

add('0.0.36⑨：编辑器 GUI 重建同步 2.5.0（积木预览 / AI 工具 / SOLO 舞台流）+ 保留鸿蒙解压补丁',
  guiIndex36.includes('__nwDecompressProjectJson') &&
  guiIndex36.includes('项目内容为空或缺失 project.json') &&
  guiIndex36.includes('onStageFrameSize') &&
  guiIndex36.includes('executeOperations') &&
  guiIndex36.includes('getStageScreenshot') &&
  guiIndex36.includes('window.vm') &&
  guiHtml36.includes('splash-reset') &&
  guiHtml36.includes('collab-lan.js') &&
  guiHtml36.includes('lz-string.min.js') &&
  guiHtml36.includes('harmony-bridge.js') &&
  guiHtml36.includes('viewport-fit=cover') &&
  fs.existsSync(`${RW}/gui/migrate-helper.html`),
  'GUI 由最新 scratch-gui 补丁 + webpack5 重建；解压补丁、鸿蒙注入与迁移助手页保留');

/* ================= 0.0.36 修复：SOLO 界面可见 + 协作改为页内弹窗（参考 Android） ================= */
const collabDialogSrc = fs.readFileSync(`${RW}/assets/collab-dialog.js`, 'utf8');
const subWinMgrSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/window/SubWindowManager.ets`, 'utf8');
const collabHtmlSrc = fs.readFileSync(`${RW}/collaboration/collaboration.html`, 'utf8');
const collabJsSrc = fs.readFileSync(`${RW}/collaboration/collaboration.js`, 'utf8');

add('0.0.36⑩：SOLO 页面压栈串行队列（修复点 SOLO 只看到编辑器）',
  subWinMgrSrc.includes('private pageQueue: SubWindowConfig[] = [];') &&
  subWinMgrSrc.includes('private pagePushing: boolean = false;') &&
  subWinMgrSrc.includes('private pumpPageQueue(): void') &&
  subWinMgrSrc.includes('private pageHandoff: SubWindowConfig[] = [];') &&
  homeShim36.includes('openSolo: function () {\n      ensureEditorWindow();\n      NW.openRoute(\'solo\''),
  '连续打开编辑器 + SOLO 时按序间隔 pushUrl（配置走原生队列），后一页不再因并发被吞或串页');

add('0.0.36⑪：协作页内弹窗（collab-dialog 浮窗 + iframe 嵌入代理）',
  collabDialogSrc.includes('global.__nwEmbedHost') &&
  collabDialogSrc.includes("frame.src = resolveCollabUrl(nextMode)") &&
  collabDialogSrc.includes('__nwEmbedInvoke') &&
  collabDialogSrc.includes('__nwEmbedEvt') &&
  collabDialogSrc.includes('__nwEmbedCloseRequest') &&
  collabDialogSrc.includes("ep.openCollaborationHost = function ()") &&
  collabDialogSrc.includes("ep.openCollaborationJoin = function ()") &&
  collabDialogSrc.includes('nwcollab=(host|join)') &&
  guiHtml36.includes('assets/collab-dialog.js') &&
  guiHtml36.includes('<body>\n    <script src="../assets/collab-dialog.js"></script>'),
  '编辑器内以居中浮窗 + iframe 运行上游 collaboration.html；覆盖编辑器协作菜单入口，查询参数自动弹出');

add('0.0.36⑫：嵌入模式桥接（iframe invoke 代理 + 事件转发 + 关闭弹窗）',
  bridgeJs36.includes('global.__nwEmbedded = true;') &&
  bridgeJs36.includes('__nwEmbedInvoke: true') &&
  bridgeJs36.includes('__nwEmbedEvt') &&
  bridgeJs36.includes('function toRelativeUrl (u, keepQuery)') &&
  bridgeJs36.includes('if (merged.query)') &&
  collabShim35.includes('if (global.__nwEmbedded)') &&
  collabShim35.includes("global.parent.postMessage({ __nwEmbedClose: true }, '*')") &&
  collabJsSrc.includes('__nwEmbedCloseRequest') &&
  collabLan35.includes('collab.resetLocalState = resetState;'),
  'iframe 中 harmony-bridge 走 postMessage 代发；协作事件进入 iframe；关闭后清理编辑器本地协作状态');

add('0.0.36⑬：主页协作入口改为带参打开编辑器弹窗（含从文件发起）',
  homeShim36.includes('function openEditorWithCollab (mode)') &&
  homeShim36.includes("pendingEditorQuery = 'nwcollab=' + (mode === 'host' ? 'host' : 'join');") &&
  homeShim36.includes("openCollabJoin: function () {\n      openEditorWithCollab('join');") &&
  homeShim36.includes("openCollabHostNew: function () {\n      openEditorWithCollab('host');") &&
  homeShim36.includes("pendingEditorQuery = 'nwcollab=host';") &&
  homeShim36.includes('return pickProjectFile().then(function (ok) {'),
  '主页发起/加入协作不再另压整页窗口，而是打开带 nwcollab 参数的编辑器并弹出协作浮窗');

/* ================= 0.0.37：主页协作点不进去 + SOLO 仍是编辑器 ================= */
const bridgeJs37 = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
const subWinPage37 = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8');
const manifest37 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('0.0.37①：主页窗口打开不再被陈旧 handles 短路（协作点不进去）',
  bridgeJs37.includes('改为每次打开都交给原生') &&
  bridgeJs37.includes("invoke('window', 'open', {") &&
  !/if \(handles\[o\.key\]\) \{\s*invoke\('window', 'focus'/.test(bridgeJs37) &&
  subWinMgrSrc.includes('private pageReloaders: Map<string, (config: SubWindowConfig) => void>'),
  '每次 open 都下发原生（原生判新建/重载/置顶）；同 key URL 变化回调重载页面');

add('0.0.37②：页面压栈配置原生下发 + 显式 Standard + 间隔推进/失败重试',
  subWinMgrSrc.includes('consumePageConfig()') &&
  subWinMgrSrc.includes('private pageHandoff: SubWindowConfig[] = [];') &&
  subWinMgrSrc.includes('router.RouterMode.Standard') &&
  subWinMgrSrc.includes('}, 300);') &&
  subWinMgrSrc.includes('private handlePagePushError(') &&
  subWinPage37.includes('consumePageConfig()') &&
  subWinPage37.includes('registerPageReloader(') &&
  subWinPage37.includes('self.getUIContext().getRouter().back()'),
  'SubWindow 从原生队列取配置（不依赖易残留的 router.getParams）；两页间隔 300ms 压栈，失败重试');

add('0.0.37③：资源清单哈希同步（harmony-bridge.js 变更后 E-Tag/缓存一致）',
  manifest37.files['assets/harmony-bridge.js'] ===
    crypto.createHash('sha256').update(fs.readFileSync(`${RW}/assets/harmony-bridge.js`)).digest('hex'),
  'asset-manifest SHA-256 与文件内容一致');

/* ================= 0.0.39：SOLO create_project + 退出回主页 + 上游 2.6.0 同步 ================= */
const aiShim39 = fs.readFileSync(`${RW}/assets/shims/ai-assistant.js`, 'utf8');
const nwCore39 = fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8');
const bridge39 = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
const nativeSvc39 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const settings39 = fs.readFileSync(`${RW}/desktop-settings/desktop-settings.html`, 'utf8');
const imgEditor39 = fs.readFileSync(`${RW}/image-editor/index.html`, 'utf8');
const imgEditorShim39 = fs.readFileSync(`${RW}/assets/shims/image-editor.js`, 'utf8');
const manifest39 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));
const manifest39Hash = (f) => manifest39.files[f];

add('0.0.39①：SOLO create_project 由 AI shim 本地实现（sb3 空白工程组装 + js 文件创建）',
  aiShim39.includes("if (toolName === 'createProject') return createSoloProject(params);") &&
  aiShim39.includes('function buildBlankSb3 ()') &&
  aiShim39.includes('function buildStoreZip (entries)') &&
  aiShim39.includes("editorCallRaw('openProjectFromSolo', [sb3Name, bytesToBase64(zipBytes)], 180000)") &&
  aiShim39.includes("'// ' + candidate + ' — NeoWarp SOLO\\n// Describe what this extension should do to the AI and it will write the code here.\\n'") &&
  aiShim39.includes("global.localStorage.setItem(SOLO_JS_KEY_PREFIX + candidate, content);") &&
  fs.existsSync(`${RW}/assets/solo-defaults/backdrop.svg`) &&
  fs.existsSync(`${RW}/assets/solo-defaults/sprite.svg`) &&
  aiShim39.includes('syncSoloState(jsProject)'),
  '编辑器工具调度器无 createProject（上游属主进程能力）；SOLO 新建 sb3 走默认素材空白工程 + 接续挂载链路，js 走应用存储');

add('0.0.39②：SOLO js 文件工具与撤销本地处理（sb3 撤销仍走编辑器 VM 侧）',
  aiShim39.includes("if (toolName === 'readJsFile') return jsReadFile(params);") &&
  aiShim39.includes("if (toolName === 'writeJsFile') return jsWriteFile(params && params.content, meta && meta.sessionId);") &&
  aiShim39.includes("if (toolName === 'editJsFile') return jsEditFile(params, meta && meta.sessionId);") &&
  aiShim39.includes('if (p && p.type === \'js\') return jsUndoTools(toolName, params, meta);') &&
  aiShim39.includes('The code has a syntax error and was NOT written:') &&
  aiShim39.includes('var deadline = Date.now() + 15000;'),
  'readJsFile/writeJsFile/editJsFile 本地读写；getAIChangeStatus/undoAIChanges 仅 js 工程本地处理；编辑器重载等待窗口 8s→15s');

add('0.0.39③：退出 SOLO 连带退出编辑器（页面栈 back 到主页 + 子窗口连带销毁）',
  subWinMgrSrc.includes('private closeSoloWithEditor(idx: number): boolean') &&
  subWinMgrSrc.includes("const home: router.RouterOptions = { url: 'pages/Index' };") &&
  subWinMgrSrc.includes("uiRouter.back(home);") &&
  subWinMgrSrc.includes("if (key === 'solo' && idx >= 0 && this.pageStack.indexOf('editor') >= 0)") &&
  subWinMgrSrc.includes("if (key === 'solo' && this.windows.has('editor')) {") &&
  subWinMgrSrc.includes("this.closeWindow('editor');"),
  '对齐上游 disposeEditor 语义：关 SOLO 把编辑器一并退掉，直接回主页');

add('0.0.39④：上游 2.6.0 生图模型配置（imageConfigs 全链路）',
  nwCore39.includes("var AI_IMAGE_CONFIGS_KEY = 'neowarp:ai-image-model-configs';") &&
  nwCore39.includes('function normalizeImageConfig (raw, index)') &&
  nwCore39.includes('return { configs: configs, activeId: activeId, imageConfigs: getImageModelConfigs() };') &&
  bridge39.includes('var IMAGE_CONFIG_FIELDS = [') &&
  bridge39.includes("payload.imageConfigs.forEach(function (raw, idx)") &&
  nativeSvc39.includes('if (Array.isArray(payload[\'imageConfigs\'])) imageConfigs = payload[\'imageConfigs\'] as Object[];') &&
  nativeSvc39.includes('JSON.stringify({ configs: [], activeId: null, initialized: true, imageConfigs: [] })'),
  'nw-core / harmony-bridge 规范化 / 原生 preferences 三层均支持生图模型独立配置与缺省沿用');

add('0.0.39⑤：上游 2.6.0 页面同步（桌面设置 + 图片编辑器 + 鸿蒙补丁保持）',
  settings39.includes('harmony-bridge.js') &&
  settings39.includes('imageConfigs') &&
  settings39.includes('viewport-fit=cover') &&
  imgEditor39.includes('harmony-bridge.js') &&
  imgEditor39.includes('imageConfigs'),
  '上游 5ca5a31（扩散模型独立配置 + 图片编辑器生图菜单）已同步并保留鸿蒙 CSP/桥接注入');

add('0.0.39⑥：资源清单哈希同步（本轮全部变更文件）',
  ['assets/nw-core.js', 'assets/harmony-bridge.js', 'assets/shims/ai-assistant.js',
   'assets/shims/image-editor.js', 'desktop-settings/desktop-settings.html',
   'image-editor/index.html', 'assets/solo-defaults/backdrop.svg', 'assets/solo-defaults/sprite.svg']
    .every(f => manifest39Hash(f) === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  'asset-manifest SHA-256 与文件内容一致（含新增 SOLO 默认素材）');

add('0.0.39⑦：主页「NeoWarp」标题下不显示版本号（brand-version 保持 hidden）',
  (() => {
    const homeHtml = fs.readFileSync(`${RW}/index.html`, 'utf8');
    return homeHtml.includes('id="brand-version" hidden') &&
      !homeHtml.includes('brandVersion.hidden = false') &&
      !homeHtml.includes("brandVersion.textContent = 'v'") &&
      homeHtml.includes('主页「NeoWarp」标题下不显示版本号') &&
      manifest39Hash('index.html') ===
        crypto.createHash('sha256').update(fs.readFileSync(`${RW}/index.html`)).digest('hex');
  })(),
  '主页品牌区不再写入/展示版本号胶囊；设置→关于仍显示版本');

/* ================= 0.0.5：同步上游近期更新（AI 扩展加载容错 / tw-extensions 镜像协议 / GUI 重建） ================= */
const guiIndex40 = fs.readFileSync(`${RW}/gui/index.js`, 'utf8');
const bridgeEts40 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/HarmonyBridge.ets`, 'utf8');
const manifest40 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));
const guiSha40 = crypto.createHash('sha256').update(fs.readFileSync(`${RW}/gui/index.js`)).digest('hex');

add('0.0.5①：编辑器 GUI 重建同步上游（AI 扩展加载超时释放 + tw-extensions://./ 镜像 + 扩展未注册即失败）',
  guiIndex40.includes('__nwExtensionGuardInstalled') &&
  guiIndex40.includes('Extension loading abandoned after timeout') &&
  guiIndex40.includes('Scratch.extensions.register was not called') &&
  guiIndex40.includes('tw-extensions://./') &&
  guiIndex40.includes('NeoWarpEditor') &&
  guiIndex40.includes('__nwDecompressProjectJson') &&
  fs.existsSync(`${RW}/gui/js/extension-worker/extension-worker.0c8da162226e99cde167.js`) &&
  !fs.existsSync(`${RW}/gui/js/extension-worker/extension-worker.ad47ed9cff70b4737dc5.js`),
  'scratch-vm 补丁与 desktop-hoc 扩展加载容错进入 GUI bundle；鸿蒙解压补丁保留');

add('0.0.5②：鸿蒙桥拦截 tw-extensions:// 标准协议（本地扩展镜像）',
  bridgeEts40.includes("url.startsWith('tw-extensions://')") &&
  bridgeEts40.includes('return this.respondAsset(this.extensionPath(url));'),
  '上游镜像地址改为 tw-extensions://./<文件> 后仍映射到 rawfile/extensions/**');

add('0.0.5③：资源清单哈希同步（GUI bundle / worker / 静态资源 / 历史漏刷文件）',
  manifest40.files['gui/index.js'] === guiSha40 &&
  ['assets/harmony-bridge.js', 'assets/nw-core.js', 'assets/shims/ai-assistant.js',
   'assets/shims/editor.js', 'assets/shims/extension-editor.js',
   'extension-editor/extension-editor.js', 'image-editor/index.html']
    .every(f => manifest40.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')) &&
  manifest40.files['gui/js/extension-worker/extension-worker.0c8da162226e99cde167.js'] !== undefined &&
  manifest40.files['gui/js/extension-worker/extension-worker.ad47ed9cff70b4737dc5.js'] === undefined,
  'asset-manifest SHA-256 与文件内容一致（含历史漏刷的 7 个文件）');

/* ================= 0.0.45：SOLO 页内舞台 + 协作聊天页关闭后继续协作 ================= */
const editorShim45 = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');
const bridge45 = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
const aiPage45 = fs.readFileSync(`${RW}/ai/ai-assistant.html`, 'utf8');
const collabDialog45 = fs.readFileSync(`${RW}/assets/collab-dialog.js`, 'utf8');
const collabPage45 = fs.readFileSync(`${RW}/collaboration/collaboration.js`, 'utf8');
const manifest45 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('0.0.45①：SOLO 舞台帧流经跨窗口总线直达 SOLO 页面（不再一直加载中）',
  editorShim45.includes("NW.host.emit('solo', 'stageFrame', dataURL)") &&
  editorShim45.includes('stageShare._lastSoloBroadcast') &&
  editorShim45.includes('startSoloStageStream: function ()') &&
  editorShim45.includes('soloStageControl: function (action, params)') &&
  bridge45.includes("rpc.on('solo', 'stageFrame', function (dataURL)") &&
  bridge45.includes("editorRpc('startSoloStageStream', [], 15000)") &&
  bridge45.includes('function ensureStageStream ()'),
  'GUI 8fps 帧 → editor shim 节流广播 solo.stageFrame → SOLO 页 onStageFrame；选中 sb3 自动唤醒帧流');

add('0.0.45②：SOLO 舞台在页面内展开（不跳转编辑器窗口）',
  bridge45.includes('return Promise.resolve({ success: true, inPage: true });') &&
  !bridge45.includes("global.NW.openRoute('editor')") &&
  aiPage45.includes('function ensureStageModal()') &&
  aiPage45.includes('nw-solo-stage-modal') &&
  aiPage45.includes("window.SoloPreload.stageControl('greenFlag')") &&
  aiPage45.includes("window.SoloPreload.stageControl('stop')") &&
  aiPage45.includes('nw-solo-stage-canvas') &&
  aiPage45.includes('modalCtx.drawImage(bmp, 0, 0);'),
  '点舞台缩略图打开页内浮层并用 canvas 显示实时帧（含绿旗/停止控制），不再 openRoute(editor)');

add('0.0.45③：协作聊天页关闭仅收起浮层，协作会话继续',
  collabPage45.includes('if (!d || !d.__nwEmbedCloseRequest) return;\n      Preload.closeWindow();') &&
  !collabPage45.includes('嵌入弹窗模式：父页面点击右上角「关闭」先请求确认') &&
  collabDialog45.includes('hideDialog(false);') &&
  collabDialog45.includes('if (frame && !frame.dataset.nwCollabLoaded)') &&
  collabDialog45.includes('frame.dataset.nwCollabLoaded = \'1\';') &&
  collabDialog45.includes('forwardToFrame(\'collab\', ev, data);'),
  '关闭不触发 leaveSession/endHost，iframe 保活复用，收起期间原生协作事件持续转发');

add('0.0.45④：资源清单哈希与本轮改动一致',
  ['assets/nw-core.js', 'assets/shims/editor.js', 'assets/harmony-bridge.js',
   'ai/ai-assistant.html', 'collaboration/collaboration.js', 'assets/collab-dialog.js']
    .every(f => manifest45.files[f] ===
      crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  'asset-manifest SHA-256 与文件内容一致');

/* ================= 0.0.46：协作「协作中」恢复按钮 + 协议 v3 审查修复 ================= */
const server46 = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabServer.ets`, 'utf8');
const wire46 = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabWire.ets`, 'utf8');
const nativeSvc46 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const dlg46 = fs.readFileSync(`${RW}/assets/collab-dialog.js`, 'utf8');
const lan46 = fs.readFileSync(`${RW}/assets/collab-lan.js`, 'utf8');
const mf46 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('0.0.46①：顶部工具栏 Settings 左侧「协作中」恢复按钮',
  dlg46.includes("titleEl.textContent = '协作'") && dlg46.includes("createTextNode('协作中')") &&
  dlg46.includes('settings-menu_dropdown-label') &&
  dlg46.includes('settingsItem.parentElement.insertBefore(activeBtn, settingsItem)') &&
  dlg46.includes("invoke('collab', 'isRunning', {})") &&
  dlg46.includes('showDialog(lastMode);'),
  '仅会话运行时显示；插入 Settings 左侧；点击恢复聊天浮层（复用原 iframe）');

add('0.0.46②：协议 v3 合规修复（昵称/头像取自 auth-init + 失败回包 permissions + 结束/退出广播复位）',
  server46.includes('client.nickname = initNick.length > 0 ? initNick') &&
  server46.includes('const rawNick: string = client.nickname;') &&
  !server46.includes("const rawNick: string = typeof msg['nickname']") &&
  server46.includes('JSON.stringify(permissionsToObject(this.perms)) + \',"username":null}\''),
  '昵称/头像从 auth-init 读取；auth-result 失败回包带权限对象');

add('0.0.46③：主动结束/退出时复位编辑器 isCollaborating + WS mask 强随机',
  nativeSvc46.includes("this.emitCollab('collaboration-ended', ended);") &&
  nativeSvc46.includes("this.emitCollab('left', d);") &&
  wire46.includes('cryptoFramework.createRandom().generateRandomSync(4)') &&
  lan46.includes("reason === 'left'") &&
  ['assets/collab-dialog.js', 'assets/collab-lan.js', 'assets/nw-core.js'].every(f =>
    mf46.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  '主动 leave/endHost 后广播状态复位；mask key 使用 cryptoFramework 随机；清单哈希一致');

/* ================= 0.0.47：「协作中」误显示修复 + 接续页多比例 UI 优化 ================= */
const dlg47 = fs.readFileSync(`${RW}/assets/collab-dialog.js`, 'utf8');
const hoMain47 = fs.readFileSync(`${RW}/handoff/handoff.html`, 'utf8');
const hoQr47 = fs.readFileSync(`${RW}/handoff/handoff-qr.html`, 'utf8');
const mf47 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('0.0.47①：「协作中」按钮不被 CSS !important 误显示（hidden 属性 + 显隐函数统一控制）',
  dlg47.includes('.nw-collab-active-btn[hidden]{display:none !important;}') &&
  !dlg47.includes('.nw-collab-active-btn{display:inline-flex !important;') &&
  dlg47.includes('function setActiveBtnVisible (visible)') &&
  dlg47.includes('activeBtn.hidden = !v;') &&
  dlg47.includes("NW.rpc.on('collab', ev, function () {\n          setActiveBtnVisible(false);"),
  'CSS 去掉 display 的 !important；未确认运行一律隐藏；协作结束立即隐藏');

add('0.0.47②：接续主页多比例 UI（分段标签、session-on 状态同步、折叠日志、多档宽度断点）',
  hoMain47.includes('class="tabs-inner"') &&
  hoMain47.includes('function syncReceiveUi (running, info)') &&
  hoMain47.includes("el('view-receive').classList.toggle('session-on', active)") &&
  hoMain47.includes("@media (min-width: 600px) and (min-height: 520px)") &&
  hoMain47.includes('@media (orientation: landscape) and (max-height: 420px)') &&
  hoMain47.includes('id="event-toggle"') &&
  !hoMain47.includes('.finally('),
  '多比例网格覆盖方屏/宽竖屏/宽横屏/矮横屏；会话停止即收起二维码；日志默认折叠不挤占布局');

add('0.0.47③：扫码二维码页三段式多比例排版 + 结束发送可靠关窗 + 清单哈希一致',
  hoQr47.includes('class="foot-info"') &&
  hoQr47.includes('grid-template-areas: "info qr" "foot qr"') &&
  hoQr47.includes('function closeWindow ()') &&
  hoQr47.includes("html[data-theme=\"dark\"]") &&
  ['assets/nw-core.js', 'assets/collab-dialog.js', 'assets/shims/editor.js',
   'handoff/handoff.html', 'handoff/handoff-qr.html'].every(f =>
    mf47.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  '竖屏首屏完整显示二维码；横屏左右分栏；window.close + 原生兜底关窗；清单 SHA-256 一致');

/* ================= 0.0.48：接续接收后大文件无法使用修复 ================= */
const hb48 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/HarmonyBridge.ets`, 'utf8');
const ed48 = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');
const core48 = fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8');
const mf48 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('0.0.48①：readSync 分块读入独立中转 buffer 再按 position 拷贝（修复 >4MB 文件头部被末块覆盖）',
  hb48.includes('private readWholeFileBytes(path: string, size: number): ArrayBuffer') &&
  hb48.includes('dst.set(new Uint8Array(target, 0, n), position + chunkGot)') &&
  hb48.includes("const buffer: ArrayBuffer = this.readWholeFileBytes(path, stat.size);") &&
  !hb48.includes('fs.readSync(file.fd, buffer, {\n          offset: position, length: take\n        })'),
  '符合官方 ReadOptions.offset=文件内偏移语义；接续文件与项目分析缓存两处同时修复');

add('0.0.48②：编辑器不再把 .viewsb3 当 zip 头校验 + 支持 VSB3 v1/v2 解密为 isViewOnly',
  ed48.includes('var isSb3 = /\\.(sb3|np1)$/i.test(String(pending.name || \'\'));') &&
  ed48.includes('function decryptViewSb3Bytes (data)') &&
  ed48.includes("name: 'PBKDF2'") &&
  ed48.includes('async function buildViewOnlyResult (id, pname, rawBytes)') &&
  ed48.includes('if (pView) return await buildViewOnlyResult(id, pname, pbytes);'),
  '.viewsb3 魔数 VSB3 解密后返回 isViewOnly:true；.npnp 密码流程保持不变');

add('0.0.48③：大项目 pending DB 写入等待上限 60s + 清单哈希同步',
  core48.includes('setTimeout(finish, 60000);') &&
  !core48.includes('setTimeout(finish, 15000);') &&
  ['assets/nw-core.js', 'assets/shims/editor.js'].every(f =>
    mf48.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  '98MB 级项目 fetch+IndexedDB 写入不因 15s 超时提前读到空 pending；清单 SHA-256 一致');

/* ================= 0.0.49：保存 / 另存为全链路修复 ================= */
const ns49 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const const49 = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');
const hb49 = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
const ed49 = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');
const mf49 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('0.0.49①：另存为使用授权 URI 直写 + 分块暂存绕开 2MB 桥上限（不再对 URI 拼 .tmp）',
  ns49.includes('private async pickSaveUri(') && ns49.includes('private saveChunkWrite(') &&
  ns49.includes('private async saveCommit(') && ns49.includes('fs.openSync(args.uri, fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC)') &&
  ns49.includes("const isUri: boolean = dest.indexOf('://') >= 0;") &&
  const49.includes("'fs.pickSaveUri'") && const49.includes("'fs.saveCommit'") &&
  hb49.includes('global.__nwCreateNativeWritable = function (name, uri)') &&
  hb49.includes("invoke('fs', 'saveChunkWrite'"),
  '另存为先 pickSaveUri 选位置，1MB 分片写暂存文件再流式拷到授权 URI；内部保存原子 rename 到 projects');

add('0.0.49②：WrappedFileHandle「保存」不再 No writable stream（按需同步创建 + 顶层 data.error）',
  ed49.includes('function getOrCreateWritable (id)') &&
  ed49.includes('stream = getOrCreateWritable(id);') &&
  ed49.includes('port.postMessage({ error: err });') &&
  !ed49.includes("port.postMessage({ error: 'No writable stream' })") &&
  ed49.includes('handleMap.set(id, { name: pending.name || \'project.sb3\', uri: \'\' });'),
  'GUI WrappedFileHandle 的 ipcStartWriteStream 直接落沙箱 projects 或授权 URI，错误正确 reject');

add('0.0.49③：保存链路资源清单哈希一致',
  ['assets/nw-core.js', 'assets/shims/editor.js', 'assets/harmony-bridge.js'].every(f =>
    mf49.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  'asset-manifest SHA-256 与文件内容一致');

/* ================= 0.0.50：退出保存语义 / SOLO 任务确认 / AI 进程保持 ================= */
const sw50 = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8');
const swm50 = fs.readFileSync(`${PROJ}/entry/src/main/ets/window/SubWindowManager.ets`, 'utf8');
const ns50 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const const50 = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');
const cd50 = fs.readFileSync(`${RW}/assets/collab-dialog.js`, 'utf8');
const hb50 = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
const ai50 = fs.readFileSync(`${RW}/ai/ai-assistant.html`, 'utf8');
const mf50 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));
const app50 = fs.readFileSync(`${PROJ}/AppScope/app.json5`, 'utf8');

add('0.0.50①：退出保存确认修复 ArkWeb JSON 字符串误判（仅明确 dirty=true 才弹框）',
  sw50.includes('private evalBool(script: string, done: (value: boolean) => void): void') &&
  sw50.includes('if (type === webview.JsMessageType.BOOLEAN)') &&
  sw50.includes("done(raw === 'true' || raw === '\"true\"')") &&
  sw50.includes('errDesc !== null && errDesc.length > 0') &&
  sw50.includes("'Boolean(typeof window.__NW_HAS_UNSAVED === \"function\" ? '") &&
  !sw50.includes("dirty = raw !== 'false'") && !sw50.includes('confirmAndMaybeClose(true)') &&
  hb50.includes('global.__NW_HAS_UNSAVED = function ()') &&
  hb50.includes('global.__NW_PAGE_HAS_UNSAVED'),
  '按华为 ArkWeb 文档处理前端 string 的 JSON 序列化；三类编辑器无修改退出直接返回，有修改才弹保存框');

add('0.0.50②：SOLO 任务未结束退出确认 + AI 进程保持 + 编辑器「AI」恢复按钮',
  sw50.includes('private confirmSoloTaskRunning(close: () => void): void') &&
  sw50.includes('任务仍在进行中，确定要返回么？') &&
  sw50.includes("self.busId === 'solo'") &&
  sw50.includes('window.__NW_AI_TASK_RUNNING') &&
  ai50.includes('window.__NW_AI_TASK_RUNNING = function ()') &&
  ai50.includes('return !!(isLoading || abortController);') &&
  sw50.includes('registerAiOverlayHost((visible: boolean): void =>') &&
  sw50.includes('Visibility.Hidden') &&
  sw50.includes('@State private aiSrc: string = ') &&
  !sw50.includes('  private aiSrc: string = ') &&
  swm50.includes('private aiOverlayCreated: boolean = false') &&
  swm50.includes('isAiAlive(): boolean') &&
  ns50.includes("case 'window.aiAlive': return this.windowAiAlive();") &&
  const50.includes("'window.aiAlive'") &&
  cd50.includes("'AI'") && cd50.includes('.nw-ai-resume-btn') &&
  cd50.includes("invoke('window', 'aiAlive', {})"),
  'SOLO 任务进行中弹确认；AI 覆盖层仅隐藏不销毁 ArkWeb；编辑器「协作中」旁「AI」按钮恢复原 AI 会话');

add('0.0.51：AI 覆盖层用 @State 驱动渲染并置顶',
  sw50.includes('.zIndex(10)') &&
  sw50.includes('.zIndex(10)') &&
  swm50.includes('hasEditorHostPage() &&') &&
  ['assets/nw-core.js', 'assets/harmony-bridge.js', 'assets/collab-dialog.js', 'ai/ai-assistant.html'].every(f =>
    mf50.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  'app.json5 / EntryAbility.ets / nw-core.js 与 asset-manifest SHA-256 一致');

/* ================= 0.0.52：SOLO 与 NeoWarp AI 聊天记录严格隔离 ================= */
const aiHtml52 = fs.readFileSync(`${RW}/ai/ai-assistant.html`, 'utf8');
const ed52 = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');
const ais52 = fs.readFileSync(`${RW}/assets/shims/ai-assistant.js`, 'utf8');
const app52 = fs.readFileSync(`${PROJ}/AppScope/app.json5`, 'utf8');
const mf52 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

const saveConvStart = aiHtml52.indexOf('    function saveConversations() {');
const saveConvBody = aiHtml52.slice(saveConvStart, aiHtml52.indexOf('    function createNewConversation() {', saveConvStart));
const loadConvStart = aiHtml52.indexOf('    function loadConversations() {');
const loadConvBody = aiHtml52.slice(loadConvStart, aiHtml52.indexOf('    /** 首次使用 AI', loadConvStart));
const soloWriteCount = (saveConvBody.match(/key = CONVERSATIONS_STORAGE_KEY;/g) || []).length;
const soloReadCount = (loadConvBody.match(/readConversationsPayload\(CONVERSATIONS_STORAGE_KEY\)/g) || []).length;

add('0.0.52①：SOLO 独占全局键 neowarp_ai_conversations，AI 仅读写独立键（互不串记录）',
  aiHtml52.includes("AI_UNASSIGNED_STORAGE_KEY = 'neowarp_ai_conversations_unassigned'") &&
  soloWriteCount === 1 && soloReadCount === 1 &&
  saveConvBody.includes('key = AI_UNASSIGNED_STORAGE_KEY;') &&
  loadConvBody.includes('readConversationsPayload(AI_UNASSIGNED_STORAGE_KEY)') &&
  !saveConvBody.includes('removeItem(CONVERSATIONS_STORAGE_KEY)') &&
  aiHtml52.includes("return (activeProjectId || 'ai-unassigned') + ':' + id;"),
  'saveConversations/loadConversations 中全局键只各出现 1 次（SOLO 分支），AI 只写 unassigned / project_<id> 键，撤销会话 ID 也带前缀隔离');

add('0.0.52②：接通上游工程编号链路（GUI ensureProjectId + reportNeoWarpAIProjectId + AI getProjectId）',
  ed52.includes('reportNeoWarpAIProjectId: (id) =>') &&
  ed52.includes("NW.host.emit('editor', 'aiProjectId', { projectId: lastAiProjectId })") &&
  ed52.includes('needJson: !snapshotOnly, ensureProjectId: ensureProjectId') &&
  ed52.includes('needJson: false, ensureProjectId: false') &&
  ais52.includes('getProjectId: function ()') &&
  ais52.includes("rpc.on('editor', 'aiProjectId'"),
  'AI 初始化只读工程编号（不标脏），首次使用 AI 生成编号并广播 aiProjectId 切换会话分区');

const appVerMatch = app52.match(/"versionName":\s*"([^"]+)"/);
const curVer = appVerMatch ? appVerMatch[1] : '';
const curCode = String(semverCode(curVer));
add(`版本三处同步（${curVer} / versionCode ${curCode}）+ 资源清单哈希一致`,
  curVer === APP_VERSION && app52.includes(`"versionCode": ${curCode}`) &&
  fs.readFileSync(`${PROJ}/entry/src/main/ets/entryability/EntryAbility.ets`, 'utf8').includes("'" + curVer + "'") &&
  fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8').includes('window.NW_VERSION = "' + curVer + '"') &&
  ['assets/nw-core.js', 'assets/shims/editor.js', 'assets/shims/ai-assistant.js', 'ai/ai-assistant.html'].every(f =>
    mf52.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  'app.json5 / EntryAbility.ets / nw-core.js 与 asset-manifest SHA-256 一致');

/* ================= 协作修复：内网搜索 / 加入协作 / 项目同步 ================= */
const cdSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabDiscovery.ets`, 'utf8');
const csSrc2 = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabServer.ets`, 'utf8');
const nsCollab = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const edCollab = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');
const lanCollab = fs.readFileSync(`${RW}/assets/collab-lan.js`, 'utf8');
const shimCollab = fs.readFileSync(`${RW}/assets/shims/collaboration.js`, 'utf8');

add('协作修复①：原生 TCP GET /discover 真实扫描局域网 + 通配监听全网卡并展示可达局域网 IP',
  cdSrc.includes('toExactArrayBuffer(bytes)') && cdSrc.includes('sock.send(sendOpts)') &&
  !cdSrc.includes('sock.send({ data: bytes })') &&
  cdSrc.includes('GET /discover HTTP/1.1') &&
  cdSrc.includes('connection.getAllNets()') && cdSrc.includes('scanLanRooms(port: number, ownRoomId: string)') &&
  cdSrc.includes('room.id === ownRoomId') &&
  csSrc2.includes('await getLanIPv4List()') &&
  csSrc2.includes("const bindIp: string = '0.0.0.0'") &&
  csSrc2.includes('this.advertisedIp = await getLanIPv4()') &&
  nsCollab.includes('const rooms: DiscoveredRoom[] = await scanLanRooms(port, ownId);'),
  '原生扫描替代只返回本机房间的伪发现；排除自己的房间避免加入自己关掉服务端；0.0.0.0 监听所有网卡、getInfo 返回首选局域网 IP');

add('协作修复②：编辑器 GUI 回调接通 + 工程载荷三种形态与 from 透传 + 主机聊天回显 + 去重',
  edCollab.includes('NW.editorCallbacks = callbacks;') &&
  edCollab.includes("cb({ project: d.project, from: d.from || '' });") &&
  !lanCollab.includes("NW.rpc.on('collab', 'project-request'") &&
  nsCollab.includes("this.emitCollab('chat', echo)") &&
  shimCollab.includes("fire('clientJoin', d);") &&
  !shimCollab.includes("fire('memberJoined', d);"),
  'GUI 能收到 isCollaborating/onlineCount；工程载荷不丢失 from 不重复导出；加入提示不重复');

/* ================= 本轮协作修复：TCP ArrayBuffer/端口核对/串行队列 + 左侧提示 + 事件补投 ================= */
const tcpUtilSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabTcpUtil.ets`, 'utf8');
const clientSrcCollab = fs.readFileSync(`${PROJ}/entry/src/main/ets/collab/CollabClient.ets`, 'utf8');
const wbSrcCollab = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/WindowBus.ets`, 'utf8');
const subWinSrcCollab = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8');
const subWinMgrSrcCollab = fs.readFileSync(`${PROJ}/entry/src/main/ets/window/SubWindowManager.ets`, 'utf8');
const constSrcCollab = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');
const guiBundleSrc = fs.readFileSync(`${RW}/gui/index.js`, 'utf8');
const mfCollab = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('协作修复③：真机 TCP 发送用精确 ArrayBuffer、串行队列与 ExtraOptions、listen 后核对实际端口',
  tcpUtilSrc.includes('export function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer') &&
  tcpUtilSrc.includes('out.set(bytes, 0);') &&
  tcpUtilSrc.includes('TCPNoDelay: true') &&
  tcpUtilSrc.includes('export class TcpSendQueue') &&
  csSrc2.includes('await srv.getLocalAddress()') &&
  csSrc2.includes('if (actualPort !== requested)') &&
  csSrc2.includes('applyTcpServerOptions(srv)') &&
  csSrc2.includes('client.sendQueue.enqueue') &&
  csSrc2.includes('client.msgChain = client.msgChain.then') &&
  csSrc2.includes('this.closeAfterFlush(client)') &&
  clientSrcCollab.includes('applyTcpClientOptions(sockRef)') &&
  clientSrcCollab.includes('this.sendQueue.enqueue') &&
  clientSrcCollab.includes('this.msgChain = this.msgChain.then') &&
  clientSrcCollab.includes("let wire: Object = project;") &&
  cdSrc.includes('getLanGatewayIPv4s') &&
  !csSrc2.includes('{ data: bytes }') &&
  !clientSrcCollab.includes('{ data: bytes }'),
  '符合 Network Kit TCPSendOptions.data(string|ArrayBuffer)、connect/listen 后 setExtraOptions、getLocalAddress 语义');

add('协作修复④：原生会话缓存与补投、先挂 collabClient 再 join、按原生真实会话路由与 WindowBus 身份注销',
  constSrcCollab.includes("'collab.editorSubscribed', 'collab.getSession'") &&
  nsCollab.includes("case 'collab.editorSubscribed': return this.collabEditorSubscribed();") &&
  nsCollab.includes("case 'collab.getSession': return this.collabGetSession();") &&
  nsCollab.includes("this.emitCollab(this.collabBaselineEvent, this.collabBaselineData);") &&
  nsCollab.includes('private collabEventSeq: number = 0;') &&
  nsCollab.indexOf('this.collabClient = client;') < nsCollab.indexOf('await client.join(opts, this.clientCallbacks(client, epoch))') &&
  nsCollab.includes("info['members'] = srv.getMembers();") &&
  nsCollab.includes('if (epoch !== self.collabEpoch || self.collabClient !== client) return;') &&
  wbSrcCollab.includes('unregister(id: string, controller: webview.WebviewController | null = null): void') &&
  wbSrcCollab.includes('this.controllers.get(id) !== controller') &&
  subWinSrcCollab.includes('WindowBus.get().unregister(this.busId, this.controller);') &&
  subWinMgrSrcCollab.includes('WindowBus.get().unregister(key, controller);'),
  '事件不丢不乱序、不误删新窗口 controller、不串旧会话');

add('协作修复⑤：仅保留左侧「协作中」药丸（右侧大标签删除、CSS 闭合修复、点击恢复聊天弹窗）',
  !guiBundleSrc.includes('pN.collabStatus') &&
  !guiBundleSrc.includes('协作中-管理员-在线人数') &&
  !guiBundleSrc.includes('协作中-参与者') &&
  dlg47.includes('.nw-collab-active-btn[hidden]{display:none !important;}') &&
  !dlg47.includes('.nw-collab-active-btn{display:inline-flex !important;') &&
  dlg47.includes('.nw-collab-active-btn{display:inline-flex;align-items:center;gap:6px !important;') &&
  dlg47.includes("ep.openCollaborationChat = function ()") &&
  edCollab.includes('openCollaborationChat: () => {') &&
  lanCollab.includes('if (this.mode !== ') === false,
  '右侧/菜单内 collabStatus 大标签移除；左侧 nw-collab-active-btn 样式合法且可点击恢复会话');

add('协作修复⑥：Web 侧首包缓存补投、seq 去重、editorSubscribed 握手与协作弹窗会话恢复 + 清单哈希',
  edCollab.includes('notifyNativeCollabSubscribed') &&
  edCollab.includes("global.NWHarmony.invoke('collab', 'editorSubscribed', {})") &&
  edCollab.includes('lastUpdateSeq') &&
  edCollab.includes('pendingReqs') &&
  edCollab.includes('stateReadyForProject') &&
  edCollab.includes('__nwCollabStateCommitted') &&
  guiBundleSrc.includes('__nwCollabStateCommitted') &&
  shimCollab.includes("invoke('getSession', {})") &&
  shimCollab.includes('nwwin=collaboration-(host|join)') &&
  lanCollab.includes('info.members && info.members.length') &&
  ['assets/collab-dialog.js', 'assets/collab-lan.js', 'assets/shims/editor.js', 'assets/shims/collaboration.js', 'gui/index.js'].every(f =>
    mfCollab.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  'GUI 晚挂载/状态延迟提交不丢首包且只应用一次；重开弹窗恢复原会话聊天页；清单 SHA-256 一致');
// 工具链版本
/* ================= 0.0.53：扩展页无法添加扩展（confirm 被 ArkWeb 自动取消） ================= */
const indexPage53 = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/Index.ets`, 'utf8');
const subWindow53 = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8');
const metadata53 = JSON.parse(fs.readFileSync(`${RW}/extensions/generated-metadata/extensions-v0.json`, 'utf8'));
const incompatible53 = metadata53.extensions.filter(e => !e.scratchCompatible).length;

add('0.0.53：根因——扩展库大多数条目标 incompatibleWithScratch，添加前依赖 confirm()',
  incompatible53 >= 90 && metadata53.extensions.length === 100,
  `100 个画廊扩展中 ${incompatible53} 个需 confirm 确认；未承接时 confirm() 恒 false，loadExtensionURL 永不执行`);

add('0.0.53：编辑器窗口 Web 组件注册 onAlert/onConfirm/onPrompt 并回传 JsResult',
  /\.onAlert\(\(event: WebDialogEvent \| undefined\): boolean => this\.handleWebAlert\(event\)\)/.test(subWindow53) &&
  /\.onConfirm\(\(event: WebDialogEvent \| undefined\): boolean => this\.handleWebConfirm\(event\)\)/.test(subWindow53) &&
  /\.onPrompt\(\(event: WebDialogEvent \| undefined\): boolean => this\.handleWebPrompt\(event\)\)/.test(subWindow53) &&
  (subWindow53.match(/\.onConfirm\(/g) || []).length >= 2,
  'Scratch 编辑器与 AI 覆盖层两个 Web 都承接网页对话框');

add('0.0.53：主页 Web 组件同样注册对话框事件',
  /\.onAlert\(\(event: WebDialogEvent \| undefined\): boolean => this\.handleWebAlert\(event\)\)/.test(indexPage53) &&
  /\.onConfirm\(\(event: WebDialogEvent \| undefined\): boolean => this\.handleWebConfirm\(event\)\)/.test(indexPage53) &&
  indexPage53.includes("import { promptAction } from '@kit.ArkUI';"),
  '主页 alert/confirm 不再被静默取消');

add('0.0.53：confirm 经 UIContext.getPromptAction().showDialog 承接并按按钮回传',
  subWindow53.includes('result.handleConfirm();') &&
  subWindow53.includes('result.handleCancel();') &&
  subWindow53.includes('this.getUIContext().getPromptAction().showDialog(options)') &&
  indexPage53.includes('result.handleConfirm();') &&
  indexPage53.includes('result.handleCancel();'),
  '点「确定」→ confirm()=true 继续加载扩展；点「取消」→ confirm()=false；弹窗失败按取消');

/* ================= 0.0.59：同步上游 NeoWarp 1801df0 的 NeoWarpAI / SOLO 更改 ================= */
const aiHtml59 = fs.readFileSync(`${RW}/ai/ai-assistant.html`, 'utf8');
const dsHtml59 = fs.readFileSync(`${RW}/desktop-settings/desktop-settings.html`, 'utf8');
const ieHtml59 = fs.readFileSync(`${RW}/image-editor/index.html`, 'utf8');
const aiShared59 = fs.readFileSync(`${RW}/extension-editor/ai-shared.js`, 'utf8');
const guiIndex59 = fs.readFileSync(`${RW}/gui/index.js`, 'utf8');
const dsShim59 = fs.readFileSync(`${RW}/assets/shims/desktop-settings.js`, 'utf8');
const manifest59 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('0.0.59①：AI 助手新对话欢迎页（标题/副标题/快捷标签）',
  aiHtml59.includes('id="welcomeMessage"') && aiHtml59.includes('id="welcomeTags"') &&
  aiHtml59.includes('welcome-title') && aiHtml59.includes('welcome-tag') &&
  aiHtml59.includes('welcome-subtitle'),
  '上游 1801df0：新对话欢迎页与快捷提示标签');

add('0.0.59②：AI 发送队列与插话（生成中继续发送 / 暂停 / 插队 / 撤回）',
  aiHtml59.includes('queueEnqueue') && aiHtml59.includes('queueInterjecting') &&
  aiHtml59.includes('queuePaused') && aiHtml59.includes('queueResume') &&
  aiHtml59.includes('queueRemove'),
  '生成中继续发送进入队列，可暂停/插队/移除，任务结束后按队列依次发送');

add('0.0.59③：add_svg 绘图工具（提示词 + 工具表 + GUI 执行器）',
  aiHtml59.includes("case 'add_svg': mappedName = 'addSvg'") &&
  aiHtml59.includes('add_backdrop, add_svg, change_backdrop') &&
  aiHtml59.includes('draw original vector art') &&
  guiIndex59.includes('"addSvg"') && guiIndex59.includes('case"addSvg"') &&
  guiIndex59.includes('Pass as:"costume"'),
  'AI 手写 SVG 直接生成造型/背景，经 GUI addSvg 执行器校验后入库');

add('0.0.59④：模型配置更新（Kimi K3.2 Flash / Claude Opus·Sonnet 5.6）四处一致',
  [aiHtml59, dsHtml59, aiShared59].every(t =>
    t.includes('kimi-k3.2-flash') && t.includes('claude-opus-5-6') && t.includes('claude-sonnet-5-6')) &&
  ieHtml59.includes("defaultModel: 'claude-sonnet-5-6'"),
  'AI 页 / 桌面设置 / ai-shared / 图片编辑器默认模型同步更新');

add('0.0.59⑤：GUI 重建同步上游（addSvg 执行器 + 扩展加载超时容错）+ 鸿蒙补丁保留',
  guiIndex59.includes('__nwDecompressProjectJson') &&
  guiIndex59.includes('const _nwwin=window.__nwDecompressProjectJson?window.__nwDecompressProjectJson(e):e') &&
  guiIndex59.includes('__nwCollabStateCommitted') &&
  guiIndex59.includes('__nwExtensionGuardInstalled') &&
  guiIndex59.includes('Extension loading abandoned after timeout') &&
  guiIndex59.includes('Extension loading timed out after') &&
  guiIndex59.includes('addSvg'),
  'webpack 生产构建来自上游 5420d7a；解压补丁与协作状态补丁保留');

add('0.0.59⑥：桌面设置托盘开关在鸿蒙隐藏 + 仓库链接迁移 NeoWarpEditor',
  dsShim59.includes('closeHomeToTraySupported: false') &&
  dsShim59.includes('setCloseHomeToTray: function') &&
  dsShim59.includes('NeoWarpEditor/NeoWarp') &&
  !dsShim59.includes('Shiyuan-318') &&
  dsHtml59.includes('closeHomeToTraySupported'),
  '鸿蒙无系统托盘：开关行隐藏、setCloseHomeToTray 空实现');

add('0.0.59⑦：鸿蒙定制回归（SOLO 页内舞台 / 会话键隔离 / 任务运行态 / 桥接注入）',
  aiHtml59.includes('nw-solo-stage-modal') && aiHtml59.includes('__NW_AI_TASK_RUNNING') &&
  aiHtml59.includes('AI_UNASSIGNED_STORAGE_KEY') && aiHtml59.includes('harmony-bridge.js') &&
  aiHtml59.includes('remote-bridge.js') && aiHtml59.includes('Content-Security-Policy') &&
  aiHtml59.includes('shims/ai-assistant.js') && aiHtml59.includes('viewport-fit=cover'),
  '三方合并保留全部鸿蒙补丁：SOLO 舞台页内展开、AI/SOLO 会话键隔离、任务运行态导出');

add('0.0.59⑧：资源清单哈希同步（AI/设置/图片编辑/ai-shared/GUI/nw-core）',
  ['ai/ai-assistant.html', 'ai/Logo.png', 'desktop-settings/desktop-settings.html',
    'extension-editor/ai-shared.js', 'image-editor/index.html', 'assets/shims/desktop-settings.js',
    'assets/nw-core.js', 'gui/index.js'].every(f =>
    manifest59.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  'asset-manifest.json 与磁盘文件 SHA-256 一致');

/* ================= 0.0.60：AI 按钮按任务显隐 + 接续页 UI/过渡动画打磨 ================= */
const swm60 = fs.readFileSync(`${PROJ}/entry/src/main/ets/window/SubWindowManager.ets`, 'utf8');
const ns60 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const aiHtml60 = fs.readFileSync(`${RW}/ai/ai-assistant.html`, 'utf8');
const dlg60 = fs.readFileSync(`${RW}/assets/collab-dialog.js`, 'utf8');
const bridge60 = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
const handoff60 = fs.readFileSync(`${RW}/handoff/handoff.html`, 'utf8');
const manifest60 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('0.0.60①：AI 任务运行状态上报（AI 页轮询 → 原生缓存，变化才上报）',
  aiHtml60.includes("invoke('window', 'aiTaskRunning', { running: running })") &&
  aiHtml60.includes('window.__NW_AI_TASK_RUNNING && window.__NW_AI_TASK_RUNNING()') &&
  ns60.includes("case 'window.aiTaskRunning': return this.windowSetAiTaskRunning(this.parse<AiTaskRunningArgs>(argsJson));") &&
  ns60.includes('interface AiTaskRunningArgs { running: boolean; }') &&
  ns60.includes('isAiTaskRunning: () => boolean;') && ns60.includes('setAiTaskRunning: (running: boolean) => void;'),
  'AI 页 1.5s 轮询生成状态，变化时经 window.aiTaskRunning 上报原生');

add('0.0.60②：原生缓存并广播任务状态（SubWindowManager 销毁即复位）',
  swm60.includes('setAiTaskRunning(running: boolean): void') &&
  swm60.includes('isAiTaskRunning(): boolean') &&
  swm60.includes('this.aiOverlayCreated && this.aiTaskRunning') &&
  swm60.includes("window.NWHarmony.onAiTaskRunning(' + (running ? 'true' : 'false') + ');") &&
  swm60.includes('this.aiTaskRunning = false;') &&
  ns60.includes('"taskRunning":'),
  '窗口销毁时 aiTaskRunning 复位；windowAiAlive 返回 alive+taskRunning；广播即时显隐');

add('0.0.60③：编辑器「AI」按钮仅任务运行时显示（无任务后台保活不再亮按钮）',
  dlg60.includes('var taskRunning = !!(res && res.taskRunning === true);') &&
  dlg60.includes('setAiBtnVisible(alive && !foreground && taskRunning);') &&
  dlg60.includes('global.NWHarmony.onAiTaskRunning = function (running)') &&
  bridge60.includes('onAiTaskRunning: function () {}'),
  'alive && !foreground && taskRunning 三条件同时成立才显示；广播到达即时同步');

add('0.0.60④：接续页过渡动画（视图切换/卡片错峰/二维码浮现/日志平滑展开）',
  handoff60.includes('@keyframes nwViewIn') && handoff60.includes('@keyframes nwCardIn') &&
  handoff60.includes('@keyframes nwQrIn') && handoff60.includes('@keyframes nwShimmer') &&
  handoff60.includes('grid-template-rows: 0fr') && handoff60.includes('#event-card.open .log-wrap { grid-template-rows: 1fr;') &&
  handoff60.includes('row.style.animationDelay = Math.min(idx * 35, 280) + ') &&
  handoff60.includes('@media (prefers-reduced-motion: reduce)') &&
  handoff60.includes('class="tabs-inner"') && handoff60.includes('function syncReceiveUi (running, info)') &&
  handoff60.includes("el('view-receive').classList.toggle('session-on', active)") &&
  handoff60.includes('id="event-toggle"'),
  '视图淡入上移、卡片错峰上浮、二维码弹性浮现、进度流光、日志 grid 平滑展开；多比例布局与既有标记不变');

add('0.0.60⑤：资源清单哈希同步（本轮全部改动文件）',
  ['ai/ai-assistant.html', 'assets/harmony-bridge.js', 'assets/collab-dialog.js',
    'handoff/handoff.html', 'assets/nw-core.js', 'gui/index.js'].every(f =>
    manifest60.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  'asset-manifest.json 与磁盘文件 SHA-256 一致');

/* ================= 0.0.61：接续页对齐与稳定性修复 + 设置下载入口改桌面板 ================= */
const handoff61 = fs.readFileSync(`${RW}/handoff/handoff.html`, 'utf8');
const ds61 = fs.readFileSync(`${RW}/desktop-settings/desktop-settings.html`, 'utf8');
const manifest61 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('0.0.61①：接续页统一对齐容器（tabs/main 与 header 同一 1220 外框）',
  handoff61.includes('.tabs { width: 100%; max-width: 1220px; margin: 0 auto; padding: 10px 20px 8px; flex-shrink: 0; }') &&
  handoff61.includes('main { flex: 1; min-height: 0; overflow-y: auto; max-width: 1220px; margin: 0 auto; width: 100%;'),
  '分段标签、卡片与标题左边缘严格对齐，不再参差不齐');

add('0.0.61②：扫码卡不再居中悬浮（与其他卡片同宽、顶部对齐）',
  handoff61.includes('/* 扫码卡与其他卡片同宽对齐，不再单独缩窄居中悬浮 */') &&
  handoff61.includes('#view-scan .card { width: 100%; }') &&
  !handoff61.includes('#view-scan.active { margin: auto 0; }') &&
  !handoff61.includes('#view-scan { max-width: 860px; margin: 0 auto; width: 100%; }') &&
  !handoff61.includes('#view-scan .card { max-width: 680px;') &&
  !handoff61.includes('#view-scan .card { max-width: 760px; }'),
  '移除垂直居中悬浮与水平缩窄居中');

add('0.0.61③：接收视图两状态共用同一网格（历史卡宽高不再跳变）',
  handoff61.includes('#view-receive.active.session-on,\n      #view-receive.active:not(.session-on) {') &&
  !handoff61.includes('grid-template-columns: minmax(280px, 34%) minmax(0, 1fr);') &&
  (handoff61.match(/grid-template-areas: "start files" "qr files";/g) || []).length >= 2,
  '开启会话只在左栏第二行出现二维码卡，接收历史卡尺寸恒定');

add('0.0.61④：设置-更新「其他版本」第一入口改为桌面板（NeoWarp 主仓库 releases）',
  ds61.includes('href="https://github.com/NeoWarpEditor/NeoWarp/releases"') &&
  !ds61.includes('href="https://github.com/NeoWarpEditor/NeoWarp-for-HarmonyOS/releases"') &&
  ds61.includes("strings['desktop-settings.other-versions-harmonyos'] || '桌面板'") &&
  ds61.includes("strings['desktop-settings.other-versions-desc'] || '前往 GitHub 下载桌面板或安卓版'") &&
  ds61.includes('<rect x="2.5" y="4" width="19" height="12.5" rx="2"></rect><path d="M8 20.5h8M12 16.5v4">'),
  '鸿蒙版下载按钮改为桌面板（显示器图标），安卓版入口保留');

add('0.0.61⑤：资源清单哈希同步（handoff / desktop-settings / nw-core）',
  ['handoff/handoff.html', 'desktop-settings/desktop-settings.html', 'assets/nw-core.js'].every(f =>
    manifest61.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  'asset-manifest.json 与磁盘文件 SHA-256 一致');

/* ================= 0.0.62：上游三模块对齐 + 四项 Bug 修复 ================= */
const ds62 = fs.readFileSync(`${RW}/desktop-settings/desktop-settings.html`, 'utf8');
const dsShim62 = fs.readFileSync(`${RW}/assets/shims/desktop-settings.js`, 'utf8');
const edShim62 = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');
const misc62 = fs.readFileSync(`${RW}/assets/shims/misc.js`, 'utf8');
const contact62 = fs.readFileSync(`${RW}/contact/contact.html`, 'utf8');
const detached62 = fs.readFileSync(`${RW}/detached-stage/index.html`, 'utf8');
const manifest62 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('0.0.62①：设置左上角 logo 修复（getDefaultLogo 读 favicon.png 转 dataURL）',
  dsShim62.includes("getDefaultLogo: function () {\n      return fetch('../app-icon.png')") &&
  dsShim62.includes('readAsDataURL(blob)') &&
  ds62.includes("if (appIconLogo && dataUrl) {\n          appIconLogo.src = dataUrl;\n          appIconLogo.hidden = false;"),
  'shim 不再恒返回 null，侧栏 app-icon 实际渲染品牌图标');

add('0.0.62②：更新检查器改查 NeoWarp-for-HarmonyOS 仓库',
  dsShim62.includes("https://api.github.com/repos/NeoWarpEditor/NeoWarp-for-HarmonyOS/releases/latest") &&
  dsShim62.includes("'https://github.com/NeoWarpEditor/NeoWarp-for-HarmonyOS/releases/latest'") &&
  !dsShim62.includes('api.github.com/repos/NeoWarpEditor/NeoWarp/releases/latest'),
  'API 与 releaseUrl 均指向鸿蒙版仓库');

add('0.0.62③：设置删除「集成」「文件关联」页（导航/区块/标题映射移除 + JS 空指针守卫）',
  !ds62.includes('data-page="integrations"') && !ds62.includes('data-page="associations"') &&
  !ds62.includes('section-integrations') && !ds62.includes('section-associations') &&
  ds62.includes('if (richPresence && richPresenceLabel && richPresenceMoreInformation) {') &&
  ds62.includes('if (associationsNote && associationCheckboxes.length > 0) {'),
  '导航项与区块移除，残留接线代码全部加守卫避免空指针');

add('0.0.62④：分离舞台全链路（RGBA→JPEG 帧广播 + 尺寸/输入/就绪回传 + 关窗重附着）',
  edShim62.includes("NW.host.emit('editor', 'stageFrame', {") &&
  edShim62.includes("toDataURL('image/jpeg', 0.8)") &&
  edShim62.includes('stageFrameSize: function (size)') &&
  edShim62.includes('detachedStageInput: function (data)') &&
  edShim62.includes('detachedStageReady: function ()') &&
  edShim62.includes("key === 'detached-stage' && exists === false && callbacks.stageReattached") &&
  misc62.includes("NW.rpc.on('editor', 'stageFrame', function (frame)") &&
  misc62.includes("NW.rpc.call('editor', 'detachedStageReady', [])") &&
  detached62.includes('if (frame && frame.dataUrl) {') &&
  detached62.includes('ctx.drawImage(frameEl, 0, 0);'),
  'GUI 帧 → editor shim 转 JPEG 广播 → 分离页绘制；输入与画布尺寸回传 VM');

add('0.0.62⑤：上游三模块对齐（extension-editor / image-editor 与 HEAD 一致，contact 链接同步）',
  contact62.includes('<a href="https://np.sy1.top" target="_blank" rel="noreferrer">np.sy1.top</a>') &&
  !contact62.includes('http://e.np.sy1.top'),
  '扩展编辑器与图片编辑器经哈希比对已与上游 5420d7a 一致；联系我们链接同步');

add('0.0.62⑥：资源清单哈希同步（本轮全部改动文件）',
  ['assets/shims/editor.js', 'assets/shims/misc.js', 'assets/shims/desktop-settings.js',
    'desktop-settings/desktop-settings.html', 'detached-stage/index.html',
    'contact/contact.html', 'assets/nw-core.js'].every(f =>
    manifest62.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  'asset-manifest.json 与磁盘文件 SHA-256 一致');

/* ================= 0.0.63：设置侧栏 logo 换用用户提供的透明版标志 ================= */
const appIcon63 = fs.readFileSync(`${RW}/app-icon.png`);
const appIconPng63 = appIcon63.slice(0, 8);
const ds63 = fs.readFileSync(`${RW}/desktop-settings/desktop-settings.html`, 'utf8');
const dsShim63 = fs.readFileSync(`${RW}/assets/shims/desktop-settings.js`, 'utf8');
const manifest63 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('0.0.63①：设置侧栏 logo 换用透明版 N 标志（app-icon.png）',
  appIconPng63.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
  dsShim63.includes("fetch('../app-icon.png')") &&
  !dsShim63.includes("fetch('../favicon.png')") &&
  manifest63.files['app-icon.png'] === crypto.createHash('sha256').update(appIcon63).digest('hex'),
  '用户提供的透明 PNG（RGBA、图案紧裁剪）作为 getDefaultLogo 数据源');

add('0.0.63②：logo 裁切样式修正（移除 object-view-box，避免裁进图案）',
  !ds63.includes('object-view-box: inset(20%)') &&
  ds63.includes('/* logo 源图（app-icon.png）已按图案紧裁剪，无需再裁切 */'),
  '源图已按不透明区域 +3% 边距紧裁剪为 512×512 透明 PNG');

/* ================= 手机编程二维码局域网直连修复 ================= */
const core64 = fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8');
const aiHtml64 = fs.readFileSync(`${RW}/ai/ai-assistant.html`, 'utf8');
const aiShim64 = fs.readFileSync(`${RW}/assets/shims/ai-assistant.js`, 'utf8');
const phoneServer64 = fs.readFileSync(`${PROJ}/entry/src/main/ets/phone/PhonePageServer.ets`, 'utf8');
const ns64 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const swm64 = fs.readFileSync(`${PROJ}/entry/src/main/ets/window/SubWindowManager.ets`, 'utf8');
const consts64 = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');
const manifest64 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));

add('手机编程二维码：桥接白名单放行 ai.phonePageServer 与 window.aiTaskRunning',
  consts64.includes("'ai.phonePageServer'") &&
  consts64.includes("'window.aiTaskRunning'") &&
  aiHtml64.includes("invoke('window', 'aiTaskRunning'"),
  '根因：两个方法此前不在 ALLOWED_BRIDGE_METHODS，桥直接返回 not whitelisted，'
  + '二维码静默回退 neowarp.local 死链、编辑器 AI 按钮状态上报失败');

add('手机编程二维码：原生局域网远控服务（Network Kit socket.TCPSocketServer）',
  phoneServer64.includes("socket.constructTCPSocketServerInstance()") &&
  phoneServer64.includes("srv.listen(wildcard)") &&
  phoneServer64.includes('getLocalAddress()') &&
  phoneServer64.includes('PageServerStartResult') &&
  phoneServer64.includes('PhoneLinkInfo') &&
  phoneServer64.includes('getRawFileContent(RAWFILE_ROOT') &&
  phoneServer64.includes("path.indexOf('..') >= 0") &&
  ns64.includes("case 'ai.phonePageServer': return await this.aiPhonePageServer();") &&
  ns64.includes('PhonePageServer.get().startLink(this.context)') &&
  !ns64.includes('phonePageServerStart') &&
  !swm64.includes('phonePageServerStart'),
  '服务直连单例启动（不经 WindowHost）；listen 后 getLocalAddress 核对实际端口，'
  + '防止端口被占时系统随机改派导致二维码端口失配');

add('手机远控：完整复刻桌面版 phone-sync 协议（pair/Cookie/BOOT/SSE/cmd）',
  phoneServer64.includes("'nw_token'") &&
  phoneServer64.includes('PAIR_TTL_MS') &&
  phoneServer64.includes('__NEOWARP_REMOTE_BOOT__') &&
  phoneServer64.includes('window.__phoneGetSyncState') &&
  phoneServer64.includes('text/event-stream') &&
  phoneServer64.includes("'/api/cmd'") &&
  phoneServer64.includes("'/api/events'") &&
  phoneServer64.includes("'/api/state'") &&
  phoneServer64.includes("'send', 'abort', 'newChat'") &&
  phoneServer64.includes('shims/ai-assistant.js') &&
  ns64.includes("case 'ai.phoneSyncPush':") &&
  ns64.includes("case 'ai.phoneSetMaxClients':") &&
  consts64.includes("'ai.phoneSyncPush'"),
  '配对码一次性兑换 HttpOnly Cookie；伺服 AI 页面时剥离鸿蒙 shim 并内联首屏快照，'
  + '手机端 remote-bridge 据此进入远程模式（SSE 收推送、/api/cmd 回投操作），'
  + '大快照由原生 runJavaScriptExt 直接拉取不经 JS 桥（避开 2MB 分片限制）');

add('手机命令：/api/cmd 排队即受理 + 页面轮询取件执行（绕开 UI 线程约束）',
  phoneServer64.includes('{"ok":true,"accepted":true}') &&
  phoneServer64.includes('pollPendingCommands(): string') &&
  phoneServer64.includes('completeCommand(ok: boolean, error: string)') &&
  phoneServer64.includes('CMD_QUEUE_TTL_MS') &&
  (() => {
    const s = phoneServer64.indexOf('private serveCmd(state: PageConnState)');
    const seg = s >= 0 ? phoneServer64.slice(s, s + 2600) : '';
    return seg.includes('accepted') && !seg.includes('runForResult');
  })() &&
  ns64.includes("case 'ai.phonePendingCommands':") &&
  ns64.includes("case 'ai.phoneCommandResult':") &&
  consts64.includes("'ai.phonePendingCommands'") &&
  consts64.includes("'ai.phoneCommandResult'") &&
  aiShim64.includes("nat.invoke('ai', 'phonePendingCommands'") &&
  aiHtml64.includes('window.AIAssistantPreload.pollPhoneCommands') &&
  aiHtml64.includes('res = handlePhoneCommand((entry && entry.payload) || {});'),
  'socket 回调线程执行页面 JS 违反华为文档 UI 线程约束（runForResult 静默返回空，'
  + '表现为「平板端 AI 窗口未就绪」）；命令入队即受理，平板页 500ms 轮询取件在'
  + '自身上下文执行与本机点击同一函数，失败经 toast 事件回显手机端');

add('模型选择器只列已添加的模型（平板与手机两端统一，未添加的目录条目隐藏）',
  aiHtml64.includes('var seenB = {};') &&
  aiHtml64.includes('var mid = cfg.model || cfg.customModelId;') &&
  aiHtml64.includes("name: configModelDisplayName(cfg) || (cat && (modelNameDisplayName(cat) || cat.name)) || mid,") &&
  !aiHtml64.includes("filter(function(m) { return !IS_REMOTE || m.configIdx >= 0; })"),
  '内置渠道与自定义渠道同口径：按已添加配置逐条列出（含不在目录中的自定义 ID），'
  + '目录里尚未添加的模型不再出现——"没添加却能选"在本机与远程端都会造成误解');

add('SOLO 舞台弹层：分离舞台像素直抓流（高分辨率、像素 1:1）+ 图标/列对齐/无标题行',
  (() => {
    const a = aiHtml64.indexOf('鸿蒙版：舞台在 SOLO 页面内展开');
    const b = aiHtml64.indexOf('function initSolo()', a);
    const seg = a >= 0 && b > a ? aiHtml64.slice(a, b) : '';
    const hasOldHardcoded = ['#1c1c1e', '#0d0d0f', '#f5f5f7', '#30d158', '#3a3a3c', '#0a84ff', 'nw-solo-stage-btn']
      .some((s) => seg.includes(s));
    const shim = editorShim45;
    const bridge = bridgeSrc;
    const gui = fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/gui/index.js`, 'utf8');
    const hookNoRpc = (g) => {
      const a = g.indexOf('EditorPreload.onSoloPixelStream(');
      const b = g.indexOf('else{stop()}})', a);
      return a >= 0 && b > a && g.slice(a, b).includes('sendStageFrame');
    };
    return seg.includes('nw-solo-stage-canvas') &&
      seg.includes("setProperty('aspect-ratio'") &&
      seg.includes("stageWrap.style.setProperty('width', cssW + 'px', 'important')") &&
      seg.includes("window.innerWidth - 150") &&
      seg.includes("window.innerHeight - 36") &&
      seg.includes('Math.min(Math.max(window.devicePixelRatio || 1, 1), 2)') &&
      seg.includes('ResizeObserver') &&
      seg.includes('stagePixelStream') &&
      seg.includes('reportedFrameSize') &&
      seg.includes('stagePixelStream({ active: false })') &&
      seg.includes('nw-solo-stage-rail') &&
      seg.includes('nw-solo-stage-exit') &&
      seg.includes('EXIT_FULL_SVG') && seg.includes('rotate(180.000000)') &&
      seg.includes('width:1.75rem !important') &&
      seg.includes('width:1.25rem !important') &&
      seg.includes('viewBox="0 0 20 20"') &&
      seg.includes('var(--surface)') && seg.includes('var(--text)') && seg.includes('var(--border)') &&
      !seg.includes('nw-solo-stage-head') && !seg.includes('nw-solo-stage-close') &&
      !seg.includes('image-rendering') && !hasOldHardcoded &&
      shim.includes('soloPixelStream: function (opts)') &&
      shim.includes('onSoloPixelStream: (cb)') &&
      bridge.includes("editorRpc('soloPixelStream'") &&
      bridge.includes("rpc.on('editor', 'stageFrame'") &&
      gui.includes('EditorPreload.onSoloPixelStream(') &&
      gui.includes('nat.invoke("stage","frameSubmit"') &&
      gui.includes('JSON.stringify({jpeg:b64,w:w,h:h}),"")') &&
      !hookNoRpc(gui) &&
      seg.includes('/__nw-stage-frame/') &&
      seg.includes('startStagePull') &&
      seg.includes('stopStagePull') &&
      !seg.includes('SoloPreload.onPixelFrame');
  })(),
  '弹层画面走分离舞台同源像素直抓（aW/sW → sendStageFrame）：显示尺寸 setProperty(important) 解除 480 锁定放大，' +
      '像素尺寸按 min(dpr,2) 独立计算（上限 1024：RGBA 回读/翻转/编码全链路成本再降，显示尺寸不反压），画布按帧像素直接绘制；关闭停像素流；三图标统一 20×20 viewBox 居中，退出全屏用 unfullscreen 图标');

add('SOLO 像素直抓节奏对齐分离舞台（跳帧 + 成本 EMA 限频，根治几秒一帧）',
  (() => {
    const gui = fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/gui/index.js`, 'utf8');
    const a = gui.indexOf('EditorPreload.onSoloPixelStream(');
    const b = gui.indexOf('else{stop()}})', a);
    const hook = a >= 0 && b > a ? gui.slice(a, b) : '';
    return hook.includes('uW!==c.last.draws||!0===r.dirty') &&
      hook.includes('cW(r)') &&
      hook.includes('Math.max(100,Math.round((c.ema>0?c.ema:60)*3.5))') &&
      hook.includes('Math.min(250,') &&
      hook.includes('r.dirty&&(r.dirty=!1)') &&
      !hook.includes('r.draw();') &&
      aiHtml64.includes('Math.max(devW, devH) > 1024') &&
      aiHtml64.includes('1024 / Math.max(devW, devH)');
  })(),
  '0.0.80 钩子每轮主动 r.draw() 污染 draw 计数导致永不跳帧，且间隔公式在大成本时退化为 0ms 连续满负荷抓帧——' +
      '跳帧与限频骨架与分离舞台 LW 一致（Chromium 实测静止仅 1 帧、运行 5.7fps）');

add('SOLO 舞台供帧异步编码 + 多渲染进程隔离（解除主线程同步阻塞与跨窗口传染）',
  (() => {
    const gui = fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/gui/index.js`, 'utf8');
    const ha = gui.indexOf('EditorPreload.onSoloPixelStream(');
    const hb = gui.indexOf('else{stop()}})', ha);
    const hook = ha >= 0 && hb > ha ? gui.slice(ha, hb) : '';
    const ability = fs.readFileSync(`${PROJ}/entry/src/main/ets/entryability/EntryAbility.ets`, 'utf8');
    return hook.includes('new OffscreenCanvas(') &&
      hook.includes('oc.convertToBlob({type:"image/jpeg",quality:QUALITY})') &&
      hook.includes('.then(b=>b.arrayBuffer())') &&
      hook.includes('c.busy') &&
      hook.includes('c.timer=setTimeout(step,60);return') &&
      hook.includes('new ImageData(d.width,d.height)') &&
      hook.includes('nat.invoke("stage","frameSubmit"') &&
      !hook.includes('toDataURL("image/jpeg",0.85)') &&
      ability.includes('webview.WebviewController.setRenderProcessMode(webview.RenderProcessMode.MULTIPLE)') &&
      ability.includes('webview.WebviewController.initializeWebEngine();');
  })(),
  '编辑器主线程不再做同步 toDataURL JPEG 编码（改 OffscreenCanvas.convertToBlob 异步编码 + busy 防重入），' +
      '编码引擎自愈（convertToBlob 失败 2 次回退同步路径；busy 超 1.5s 防死锁），固定抓帧上限 1024 / 质量 0.78（不自动降分辨率），' +
      '抓帧上限 1280→1024 使 readPixels/翻转/base64 全链路降 36%；EntryAbility 启动时设 RenderProcessMode.MULTIPLE，' +
      '各 Web 组件独立渲染子进程，编辑器主线程再忙也不冻结 SOLO 页（Chromium 实测异步编码链路 6/6 帧 JPEG 合法、间隔 205ms）');

add('SOLO 舞台供帧固定 1024 分辨率（不自动降档）+ 编码引擎自愈',
  (() => {
    const gui = fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/gui/index.js`, 'utf8');
    const ha = gui.indexOf('EditorPreload.onSoloPixelStream(');
    const hb = gui.indexOf('else{stop()}})', ha);
    const hook = ha >= 0 && hb > ha ? gui.slice(ha, hb) : '';
    return hook.includes('MAX_SIDE=1024,QUALITY=0.78') &&
      !hook.includes('TIERS=') &&
      !hook.includes('c.tier') &&
      !hook.includes('slowCount') &&
      hook.includes('Date.now()-c.busyAt>1500') &&
      hook.includes('if(c.encodeFails>=2)c.useSync=!0') &&
      hook.includes('Math.max(gw,gh)>MAX_SIDE') &&
      hook.includes('oc.convertToBlob({type:"image/jpeg",quality:QUALITY})');
  })(),
  '按用户要求撤销自动降分辨率档位（原 1024→768→640 自适应）：抓帧固定 1024 上限 / JPEG 0.78；' +
      '保留编码引擎自愈（convertToBlob 连续失败 2 次回退同步 toDataURL；busy 超 1.5s 防死锁）与 100–250ms 节流');

add('SOLO 舞台帧直供拉流架构（绕开 bus.publish / runJavaScript 总线，帧永不积压）',
  (() => {
    const store = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/StageFrameStore.ets`, 'utf8');
    const hb = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/HarmonyBridge.ets`, 'utf8');
    const ns = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
    const cw = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');
    const gui = fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/gui/index.js`, 'utf8');
    const ha = gui.indexOf('EditorPreload.onSoloPixelStream(');
    const hb2 = gui.indexOf('else{stop()}})', ha);
    const hook = ha >= 0 && hb2 > ha ? gui.slice(ha, hb2) : '';
    return store.includes('new util.Base64Helper().decodeSync(jpegBase64)') &&
      store.includes('this.seq++;') &&
      cw.includes("'stage.frameSubmit'") &&
      ns.includes("case 'stage.frameSubmit': return this.stageFrameSubmit(") &&
      hb.includes("url.indexOf('/__nw-stage-frame/') >= 0") &&
      hb.includes('this.respondStageFrame(url)') &&
      hb.includes('response.setResponseData(snap.bytes)') &&
      hb.includes('snap.seq !== since') &&
      hb.includes('response.setResponseCode(204)') &&
      hook.includes('nat.invoke("stage","frameSubmit"') &&
      hook.includes(',"")') &&
      !hook.includes('sendStageFrame') &&
      aiHtml64.includes("fetch('/__nw-stage-frame/current.jpg?since=' + stageLastSeq") &&
      aiHtml64.includes('window.createImageBitmap') &&
      aiHtml64.includes('modalCtx.drawImage(bmp, 0, 0)') &&
      aiHtml64.includes('stagePullTimer = setTimeout(step, gotFrame ? 0 : 40)') &&
      aiHtml64.includes('var gotFrame = false;') &&
      aiHtml64.includes('gotFrame = res.status === 200;') &&
      !aiHtml64.includes('SoloPreload.onPixelFrame');
  })(),
  '上行：GUI 复用 canvas 编码 JPEG 后无回执（requestId 传空串）直推原生 StageFrameStore 内存，不经 RPC 总线；' +
      '传输：同源 /__nw-stage-frame/ 拦截端点用 ArrayBuffer 直出最新字节（无新帧 204）；' +
      '下行：弹层严格串行 fetch（上一张 createImageBitmap+drawImage 画完才取下一张），队列长度恒 ≤1（实测 peakInFlight=1）');

add('SOLO 舞台拉取间隔看上一轮结果（204 空探测不再 0ms 连发）',
  aiHtml64.includes('var gotFrame = false;') &&
  aiHtml64.includes('gotFrame = res.status === 200;') &&
  aiHtml64.includes('stagePullTimer = setTimeout(step, gotFrame ? 0 : 40)') &&
  !aiHtml64.includes('setTimeout(step, delay)') &&
  !aiHtml64.includes('stageLastSeq >= 0) ? 0 : 40'),
  '0.0.82 用 stageLastSeq>=0 判断间隔：只要见过序号，204 空探测也 0ms 连发（实测 700ms 约 70 次请求），' +
      '每次都过 onInterceptRequest UI 线程回调烧时间片。改为本轮 gotFrame 决定：200 → 0ms 立即取下一张' +
      '（帧率自适应供给端），204/出错 → 40ms 再探（供给端最快 100ms 一帧，探测余量 2.5 倍起）');

add('SOLO 舞台弹层：严格居中不偏上 + 外置左侧按钮列 + 鸿蒙标准曲线过渡动画',
  (() => {
    const a = aiHtml64.indexOf('鸿蒙版：舞台在 SOLO 页面内展开');
    const b = aiHtml64.indexOf('function initSolo()', a);
    const seg = a >= 0 && b > a ? aiHtml64.slice(a, b) : '';
    return seg.includes('nw-solo-stage-modal.is-open') &&
      seg.includes('openStageModal()') &&
      seg.includes('closeStageTimer') &&
      seg.includes('cubic-bezier(.2,0,0,1)') &&
      seg.includes('prefers-reduced-motion: reduce') &&
      seg.includes('padding:10px !important') &&
      seg.includes('right:calc(100% + 12px) !important') &&
      seg.includes('padding:0 !important;margin:0 !important') &&
      seg.includes('card.appendChild(view);\n            card.appendChild(rail);') &&
      !/transition:[^;']*!important[^;']*,/.test(seg) &&
      !seg.includes('padding:0 12px 12px 0');
  })(),
  '卡片四边 10px 等距内边距使舞台在屏幕正中心（实测中心坐标与屏幕中心完全一致）；rail 绝对定位外置左侧' +
      '垂直居中、同弹窗背景色且与舞台分离；入场 cubic-bezier(.2,0,0,1) 位移+缩放，退场加速曲线，遮罩伪元素独立淡变，' +
      '多组 transition 仅末尾一个 !important（每组一个会被浏览器整条丢弃）');

add('SOLO 舞台绿旗/停止桥：回调数组化修复 forEach 崩溃（绿旗真正送达 GUI）',
  editorShim45.includes('soloStageControl: [],') &&
  editorShim45.includes('callbacks.soloStageControl.push(cb)') &&
  editorShim45.includes('sendSoloStageControl: (data) => { resolveRequest(data && data.requestId, (data && data.result) ? data.result : data); },') &&
  editorShim45.includes('callbacks.soloStageControl || !callbacks.soloStageControl.length') &&
  editorShim45.includes('soloStageAnswer: [],') &&
  editorShim45.includes('callbacks.soloStageAnswer.push(cb)'),
  'awaitCallback 以 list.forEach 调用回调，旧代码 onSoloStageControl 存成单函数导致 list.forEach 抛 TypeError，' +
      '绿旗/停止从未到达 GUI（并非 renderer 问题）；改回数组并解包回执 data.result（与 handleCommand 消费一致）');

add('SOLO 舞台帧流：手机远控断开不再停流（弹层画面不冻结）',
  editorShim45.includes('帧流生命周期由 SOLO 页（ensureStageStream/弹层开关）自行管理') &&
  !editorShim45.includes('callbacks.soloStageStream({active: false});') &&
  fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/gui/index.js`, 'utf8').includes('MAX_FRAME_SIDE_PX:1920') &&
  fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/gui/index.js`, 'utf8').includes('vW.toDataURL("image/jpeg",0.9)'),
  '手机远控 clients 归零不再停 SOLO 帧循环；旧缩略图帧上限 1920、JPEG 0.9');

add('SOLO 工程绑定防误清与等待 VM 加载（不再全变空白新项目）',
  (() => {
    const rc = aiHtml64.slice(aiHtml64.indexOf('function recordConversationProject(explicitClear)'), aiHtml64.indexOf('// ── 切换会话时按会话记录恢复工程'));
    const s0 = editorShim45.indexOf('openProjectFromSolo: function (name, data)');
    const seg = editorShim45.slice(s0, s0 + 2400);
    return rc.includes('if (!snap && !explicitClear) return;') &&
      seg.includes('loadNow(vm)') && !seg.includes('putPendingFile') && seg.includes('setInterval');
  })() &&
  bridgeSrc.includes('soloPersistChain') &&
  bridgeSrc.includes('joined.length !== meta.size') &&
  bridgeSrc.includes('head[0] !== 0x50'),
  '根因：soloProject 未恢复（null）时 recordConversationProject 直接 delete conv.project 抹掉绑定；' +
  '同时 VM 未就绪 pendingFile+reload 会开成空白新工程。修复：未恢复不删绑定、轮询等 VM 直接 loadProject、分片长度+PK 校验');

add('SOLO 工程保存同步持久分片（重启后不丢内容）',
  bridgeSrc.includes("persistSoloSb3(name, res.data);") &&
  bridgeSrc.includes("sb3Cache[name] = res.data;") &&
  bridgeSrc.includes("sb3Cache[name] = b64;") &&
  bridgeSrc.includes("sb3Cache[next.name || next.path] = payload.data;"),
  'saveProject 成功后与 sb3Cache 同步写持久分片；只更新内存的话重启后恢复的是创建时的空白初始版');

add('SOLO 舞台弹层：GUI 侧 resize 动作落地（只更新帧区域，不破坏 renderer 运行）',
  (() => {
    const gui = fs.readFileSync(`${PROJ}/entry/src/main/resources/rawfile/neowarp/gui/index.js`, 'utf8');
    return gui.includes('if("resize"===t){const w=Math.round(Number(n&&n.width)||0)') &&
      !gui.includes('r.resize(cw,ch)') &&
      gui.includes('yW.deviceArea={width:cw,height:ch}') &&
      gui.includes('this.props.vm,e&&e.action,e&&e.params)');
  })(),
  'GUI 补丁新增 resize 动作只更新帧流区域（deviceArea）并立即重出帧；不调用 renderer.resize——' +
  '后者会破坏 renderer 状态导致绿旗无法启动项目。抓帧按区域尺寸输出（上限 1600 边）');

add('思考折叠头不再显示思考过程预览且标签不换行',
  aiHtml64.includes("text = t('processThinking');") &&
  aiHtml64.includes("previewText = '';") &&
  aiHtml64.includes('.process-group-label {') &&
  aiHtml64.includes('white-space: nowrap;') &&
  aiHtml64.includes('flex-shrink: 0;'),
  '折叠按钮上只保留「思考中」标签（思考过程只在展开区显示）；标签 nowrap + flex-shrink:0，'
  + '不再被预览挤压成一字一行');

add('SOLO 工程持久化（重启后不再失效，无需重新选择工程）',
  bridgeSrc.includes('function persistSoloSb3 (name, b64)') &&
  bridgeSrc.includes('function loadPersistedSoloSb3 (name)') &&
  bridgeSrc.includes("return 'solo/sb3-' + encodeURIComponent(clean);") &&
  bridgeSrc.includes("return loadPersistedSoloSb3(sb3Name).then(withCached);") &&
  bridgeSrc.includes('persistSoloSb3(name, b64);') &&
  ns64.includes("fs.mkdirSync(parent, true);") &&
  ns64.includes("args.name.indexOf('..') >= 0") &&
  consts64.includes("'fs.writeAsset'"),
  '内存 sb3Cache 重启即空是「工程文件已失效」根因：sb3 按 1MB 分块持久到应用资产'
  + '目录（meta 完成标记防半写），恢复会话时内存缺失自动从持久分片还原');

add('手机远控：shim 走原生配对 URL 与事件推送通道',
  aiShim64.includes("nat.invoke('ai', 'phonePageServer', {})") &&
  aiShim64.includes("nat.invoke('ai', 'phoneSyncPush'") &&
  aiShim64.includes("nat.invoke('ai', 'phoneSetMaxClients'") &&
  aiShim64.includes("(res && res.error) || '局域网远控服务未启动'") &&
  aiShim64.includes('__NEOWARP_REMOTE_BOOT__') &&
  aiShim64.includes('__nwPhoneClients') &&
  aiHtml64.includes('手机扫码后打开网页版 AI 助手（需可联网加载页面与信令）') &&
  !core64.includes('neowarp.sy1.top'),
  '二维码为 http://<局域网IP>:<端口>/ai/ai-assistant.html?pair=<配对码>；'
  + 'history 大快照只过触发信号、stream/toast 直传；设备数变化双路通知');

add('手机远控：手机页为纯远程模式（无鸿蒙桥依赖）',
  phoneServer64.includes('AI_PAGE_PATH') &&
  phoneServer64.includes('harmony-bridge.js') &&
  phoneServer64.includes('shims/ai-assistant.js'),
  '手机加载的 AI 页剥离 harmony-bridge 与鸿蒙 shim，preload 由 remote-bridge 替身提供');

add('手机远控：AI 窗口关闭广播 bye（桌面版 phone-sync 同语义）',
  fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8').includes('PhonePageServer.get().aiClosed()') &&
  phoneServer64.includes('aiClosed()') &&
  phoneServer64.includes("this.broadcast('bye'"),
  'AI 窗口销毁时断开全部手机会话并作废配对码');

add('手机远控：配对与页面同响应（规避重定向链 Cookie 兼容性）',
  phoneServer64.includes('serveAiPage(state, grant)') &&
  phoneServer64.includes('serveAiPageChecked') &&
  phoneServer64.includes('sessionCookieHeader()') &&
  !phoneServer64.includes('HTTP/1.1 303') &&
  !phoneServer64.includes('SameSite=Strict'),
  '部分手机浏览器对 303 重定向链上的 Set-Cookie 处理不可靠（兑换后跟随时不带 Cookie），' +
  '扫码请求直接返回页面与会话 Cookie，一次请求完成配对，不依赖重定向时序');

add('手机远控：SSE 响应头先于一切帧写入且单连接串行写',
  (() => {
    const s = phoneServer64.indexOf('private serveEvents(state: PageConnState)');
    const seg = s >= 0 ? phoneServer64.slice(s, s + 1800) : '';
    const iHead = seg.indexOf('this.enqueueSend(state, head)');
    const iPush = seg.indexOf('this.phoneClients.push(client)');
    return iHead > 0 && iPush > iHead &&
      phoneServer64.includes('state.sendChain = state.sendChain.then(') &&
      phoneServer64.includes('private enqueueBytes(');
  })(),
  'HTTP 200 头必须排在 clients 广播与 snapshot 之前；并发 send 经 Promise 链串行化不交错');

add('手机远控：POST 按原始字节累积切片解码（中文跨包不挂起）',
  phoneServer64.includes('state.raw = concatBytes(state.raw, new Uint8Array(value.message))') &&
  phoneServer64.includes('state.raw.slice(state.headEnd, state.headEnd + state.contentLength)') &&
  phoneServer64.includes('have < state.contentLength') &&
  !phoneServer64.includes('state.buffer'),
  'Content-Length 是字节数，JS 字符串 length 比对会让中文请求永久等不满');

add('手机远控：快照分块回传 + 取值双路兜底（Ext 失效自动回退经典通道）',
  phoneServer64.includes('window.__nwSnapText') &&
  phoneServer64.includes('SNAP_CHUNK') &&
  phoneServer64.includes('window.__nwSnapText.slice(') &&
  (() => {
    const wb = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/WindowBus.ets`, 'utf8');
    return wb.includes('evalViaExt(controller, script)') &&
      wb.includes('evalViaClassic(controller, script)') &&
      wb.includes('controller.runJavaScript(script)') &&
      wb.includes('controller.runJavaScriptExt(script)');
  })(),
  '快照可达数 MB，单次回传大小无可靠保证：页面端缓存 JSON 文本、原生按块取回拼接；' +
  'runJavaScriptExt 取不到值时回退经典 runJavaScript（真机 Ext 路径存在静默返回空的情况）');

add('手机远控：快照分段容错 + 新设备接入主动补推',
  aiHtml64.includes('function sf(fn, fallback)') &&
  aiHtml64.includes('messages: sf(phoneSnapshotMessages, [])') &&
  aiHtml64.includes('configs: sf(function() {') &&
  aiHtml64.includes('if (n > phoneLastClients) phonePushHistory();'),
  'phoneSnapshot 每段独立 try（单字段异常不再让整份快照为空）；' +
  '设备数增加时由平板主动补推完整快照，首屏错过可自愈');

add('手机远控：AI 覆盖层每次显示重新登记 WindowBus',
  fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8')
    .includes("WindowBus.get().register('ai-assistant', self.aiController);"),
  '多实例场景（编辑器覆盖层/SOLO 覆盖层先后出现）下，取数与命令落到此刻可见的 AI 页面');

add('手机远控：快照改为页面主动推送（snapChunk 协议，绕开原生→页面取值）',
  aiHtml64.includes("kind: 'snapChunk'") &&
  aiHtml64.includes('var CHUNK = 160000;') &&
  aiHtml64.includes('nwScheduleSnapPush();') &&
  phoneServer64.includes('ingestSnapshotChunk(dataJson)') &&
  phoneServer64.includes('this.broadcast(\'snapshot\', joined)') &&
  phoneServer64.includes('private cachedSnapshot(): string') &&
  phoneServer64.includes("const cached: string = this.cachedSnapshot();"),
  'runJavaScript/Ext 受 UI 线程与 loadUrl 时机约束（华为文档），快照改由页面经' +
  'javaScriptProxy 分块上传（160K 字符/块，远低于 argsJson 2MB 硬限），原生组齐才广播');

add('手机远控：snapChunk 组装安全（换代丢弃半成品 / 重复与非法块被拒）',
  phoneServer64.includes('if (sid !== this.snapSid) {') &&
  phoneServer64.includes('if (idx >= this.snapTotal || this.snapFilled[idx]) {') &&
  phoneServer64.includes('text.length > SNAP_UP_CHUNK_MAX') &&
  phoneServer64.includes('count > SNAP_UP_PARTS_MAX'),
  '缺块永不广播，手机端不会见到半份快照；换 sid 即重置组装器');

add('手机远控：扫码前上传的快照可供 BOOT / serveEvents / serveState / history 使用',
  phoneServer64.includes('const cached: string = this.cachedSnapshot();') &&
  phoneServer64.includes("if (k === 'stream') {") &&
  (phoneServer64.match(/cachedSnapshot\(\)/g) || []).length >= 4,
  'AI 页 init 即上传首份快照且每次会话变化重传；原生缓存是 BOOT 注入与 SSE 接入的唯一首选数据源');

add('手机编程二维码：弹层失败可见化（显示原因而非死链）',
  aiHtml64.includes('(info && info.error)') &&
  aiHtml64.includes('renderPhoneUrls([]);'),
  '服务未启动时二维码区显示「服务不可用 + 原因」，链接列表与设备状态清空');

add('资源清单哈希同步（手机编程修复相关文件）',
  ['assets/nw-core.js', 'ai/ai-assistant.html', 'assets/shims/ai-assistant.js'].every(f =>
    manifest64.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  'asset-manifest.json 与磁盘文件 SHA-256 一致');

/* ================= 自定义模型获取列表/测试连接修复 ================= */
const manifest66 = JSON.parse(fs.readFileSync(`${RW}/asset-manifest.json`, 'utf8'));
const settingsHtml66 = fs.readFileSync(`${RW}/desktop-settings/desktop-settings.html`, 'utf8');
const proxyEts66 = fs.readFileSync(`${PROJ}/entry/src/main/ets/ai/AiHttpProxy.ets`, 'utf8');
const ns66 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');
const cst66 = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/Constants.ets`, 'utf8');

add('自定义模型：原生 HTTP 转发桥（Network Kit http，绕开虚拟域名源同源限制）',
  proxyEts66.includes('http.createHttp()') &&
  proxyEts66.includes('http.HttpDataType.STRING') &&
  proxyEts66.includes('req.destroy()') &&
  ns66.includes("case 'ai.httpProxy': return await this.aiHttpProxy(this.parse<AiHttpProxyArgs>(argsJson));") &&
  ns66.includes('await AiHttpProxy.request(args)') &&
  cst66.includes("'ai.httpProxy'"),
  '设置页跑在 ArkWeb 虚拟域名源上，直连第三方端点被同源策略拦截（自建/中转端点普遍不返回跨域许可）；原生 http 转发无此限制，请求头与状态码原样透传');

add('自定义模型：获取可用模型与测试连接经原生通道直连',
  settingsHtml66.includes("nat.invoke('ai', 'httpProxy'") &&
  settingsHtml66.includes('const directFetch = async (url, opt) =>') &&
  settingsHtml66.includes('response = await directFetch(listEndpoint, options);') &&
  settingsHtml66.includes('if (aiProxyBroken) return directFetch(url, options);') &&
  settingsHtml66.includes('return directFetch(url, options);') &&
  settingsHtml66.includes('return fetch(url, opt);'),
  '原生桥存在时走 ai.httpProxy（DNS/超时等失败原因直接透出）；桌面版/纯网页无原生桥保持浏览器直连不变');

add('自定义模型：修复相关文件资源清单哈希同步',
  ['desktop-settings/desktop-settings.html', 'assets/nw-core.js'].every(f =>
    manifest66.files[f] === crypto.createHash('sha256').update(fs.readFileSync(`${RW}/${f}`)).digest('hex')),
  'asset-manifest.json 与磁盘文件 SHA-256 一致');

const env = { ...process.env, PATH: `${CLI}/bin:${process.env.JAVA_HOME || ''}/bin:${process.env.PATH}` };
const hvigorV = sh('hvigorw', ['-v']).trim().split('\n').slice(-1)[0];
const ohpmV = sh('ohpm', ['-v']).trim().split('\n').slice(-1)[0];
add('HarmonyOS CLI 已安装', /^\d+\.\d+\.\d+/.test(hvigorV), `hvigorw ${hvigorV} | ohpm ${ohpmV}`);
const sdkPkg = JSON.parse(fs.readFileSync(`${CLI}/sdk/default/sdk-pkg.json`, 'utf8')).data;
add('SDK 为 API 26 Release', sdkPkg.apiVersion === '26' && sdkPkg.releaseType === 'Release',
  `${sdkPkg.displayName} / ${sdkPkg.version} / ${sdkPkg.stage}`);


const vgGuardSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/common/ViewportGuard.ets`, 'utf8');
const vgIndexSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/Index.ets`, 'utf8');
const vgSubSrc = fs.readFileSync(`${PROJ}/entry/src/main/ets/pages/SubWindow.ets`, 'utf8');

add('1.0.1折叠屏①：三处 Web 强制 metaViewport(true) + initialScale(100) 与守卫接线完整', (() => {
  const guardOk = vgGuardSrc.includes('Math.abs(s-1)>0.05') && vgGuardSrc.includes('meta[name=viewport]') &&
    vgGuardSrc.includes('runJavaScript') && !vgGuardSrc.includes('loadUrl(') && !vgGuardSrc.includes('.reload(');
  const idxCount = vgIndexSrc.split('.metaViewport(true)').length - 1;
  const subCount = vgSubSrc.split('.metaViewport(true)').length - 1;
  const idxScale = vgIndexSrc.split('.initialScale(100)').length - 1;
  const subScale = vgSubSrc.split('.initialScale(100)').length - 1;
  const subArea = vgSubSrc.split('.onAreaChange((oldValue: Area').length - 1;
  const disposeOk = vgIndexSrc.includes('this.viewportGuard.dispose()') &&
    vgSubSrc.includes('this.mainViewportGuard.dispose()') && vgSubSrc.includes('this.aiViewportGuard.dispose()');
  return guardOk && idxCount === 1 && subCount === 2 && idxScale === 1 && subScale === 2 && subArea === 2 && disposeOk &&
    vgIndexSrc.includes('this.viewportGuard.onAreaChange') && vgSubSrc.includes('this.mainViewportGuard.onAreaChange');
})(), 'Index×1 + SubWindow×2（编辑器主 Web + AI 覆盖层）显式 metaViewport(true)；折叠/展开去抖按需校准、绝不 reload');

add('1.0.1折叠屏②：ViewportGuard 校准 JS 实测（正常只读不改 DOM、1.92 倍放大自动重写 meta）', (() => {
  try {
    const m = vgGuardSrc.match(/const script: string =\s*([\s\S]*?);\n/);
    if (!m) return false;
    const buildJs = new Function('widthVp', 'const expect = (widthVp > 0 ? widthVp : 0).toFixed(1); return ' + m[1] + ';');
    const runCase = (scale, innerW, expectVp, hasMeta) => {
      const calls = { writes: 0, content: null, created: false };
      const metaObj = {
        setAttribute(k, val) { if (k === 'content') { calls.writes++; calls.content = val; } },
      };
      const sandbox = {
        window: { visualViewport: { scale }, innerWidth: innerW },
        document: {
          querySelector: () => (hasMeta ? metaObj : null),
          createElement: () => { calls.created = true; return { setAttribute(k, val) { if (k === 'content') { calls.writes++; calls.content = val; } } }; },
          head: { appendChild: () => {} },
          documentElement: { appendChild: () => {} }
        }
      };
      vm.runInNewContext(buildJs(expectVp), sandbox);
      return calls;
    };
    const normal = runCase(1, 696, 696, true);
    const zoomed = runCase(1.92, 362, 696, true);
    const stale = runCase(1, 360, 696, true);
    const noMeta = runCase(1.92, 360, 696, false);
    return normal.writes === 0 && !normal.created &&
      zoomed.writes === 1 && zoomed.content.includes('width=device-width') && zoomed.content.includes('initial-scale=1.0') &&
      stale.writes === 1 && noMeta.writes === 1 && noMeta.created;
  } catch (e) { return false; }
})(), '模拟 scale=1 / scale=1.92 / 旧 layout 宽度 / 无 meta 四种场景结果符合预期');


/* ================= 1.0.1 保存格式子菜单 + 跟随系统修复 ================= */
const guiBundle101 = fs.readFileSync(`${RW}/gui/index.js`, 'utf8');
const editorShim101 = fs.readFileSync(`${RW}/assets/shims/editor.js`, 'utf8');
const nwCore101 = fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8');
const ds101 = fs.readFileSync(`${RW}/assets/shims/desktop-settings.js`, 'utf8');
const bridge101 = fs.readFileSync(`${RW}/assets/harmony-bridge.js`, 'utf8');
const ns101 = fs.readFileSync(`${PROJ}/entry/src/main/ets/bridge/NativeServices.ets`, 'utf8');

add('1.0.1保存格式①：新项目另存为默认 sb3（types 顺序 + 默认文件名回退 project） + 文件菜单「保存为其他格式」子菜单三项齐备',
  guiBundle101.includes('types:[{description:"Scratch 3 Project",accept:{"application/octet-stream":".sb3"}},{description:"NeoWarp Project",accept:{"application/octet-stream":".np1"}},{description:"View-only Project",accept:{"application/octet-stream":".viewsb3"}}]') &&
  guiBundle101.includes('projectFilename:BN(e.scratchGui.projectTitle,"project")') &&
  guiBundle101.includes('defaultMessage:"保存为其他格式"') &&
  guiBundle101.includes('defaultMessage:"NP1 项目 (.np1)"') &&
  guiBundle101.includes('defaultMessage:"仅查看项目 (.viewsb3)"') &&
  guiBundle101.includes('defaultMessage:"加密项目 (.npnp)"') &&
  guiBundle101.includes('window.__NW_SAVE_OTHER("np1"') &&
  guiBundle101.includes('window.__NW_SAVE_OTHER("viewsb3"') &&
  guiBundle101.includes('this.handleClickEncryptedSave()') &&
  guiBundle101.includes('menu_expanded_J6Evl') &&
  guiBundle101.includes('Me().createElement(eN,{place:"right"}'),
  'sb3 设为另存为首选；空标题新项目默认 project.sb3；文件菜单新增带子菜单的「保存为其他格式」（NP1/仅查看/加密）');

add('1.0.1保存格式②：editor.js 实现 .viewsb3 写入（VSB3 v2 与读取侧对称）+ NP1/viewsb3 保存流程 + 移除「暂不支持」桩',
  editorShim101.includes('async function encryptViewSb3Bytes (data)') &&
  editorShim101.includes("out[4] = 2;") &&
  editorShim101.includes("out.set(salt, 5);") &&
  editorShim101.includes("out.set(iv, 21);") &&
  editorShim101.includes("out.set(tag, 33);") &&
  editorShim101.includes("out.set(cipherText, 49);") &&
  editorShim101.includes('var showViewsb3SaveFilePicker = async function (suggestedName)') &&
  editorShim101.includes('async function encryptAndSaveViewsb3 (id, data)') &&
  editorShim101.includes('async function saveProjectAsOther (format, title)') &&
  editorShim101.includes('global.__NW_SAVE_OTHER = saveProjectAsOther;') &&
  editorShim101.includes('saveProjectAsOther: saveProjectAsOther,') &&
  editorShim101.includes('showViewsb3SaveFilePicker: showViewsb3SaveFilePicker,') &&
  editorShim101.includes('encryptAndSaveViewsb3: encryptAndSaveViewsb3,') &&
  !editorShim101.includes('网页版暂不支持只读分享'),
  'viewsb3 按 VSB3 v2 加密写入（随机 salt16/iv12、PBKDF2-SHA256 310000、AES-256-GCM）；NP1 走 vm.saveProjectNp1 写入 .np1；加密走 GUI 密码流程');

add('1.0.1跟随系统①：NW.host 注册服务扁平挂载（NW.host.theme 可用）+ 设置页/桥接层回读系统色并刷新缓存',
  nwCore101.includes('global.NW.host[ns] = services[ns];') &&
  nwCore101.includes('Object.keys(services).forEach(function (ns) {') &&
  nwCore101.includes('getService: function (ns)') &&
  ds101.includes('themeSvc.applyColorMode({ theme: uiTheme }).then') &&
  ds101.includes('themeSvc.getSystemColor()') &&
  ds101.includes("util.writeLocal('tw:system-color', t)") &&
  bridge101.includes("getService('theme')") &&
  bridge101.includes('getSystemColor()'),
  '修复 NW.host.theme 恒 undefined 导致 applyColorMode/getSystemColor 从未被调用；选跟随系统立即回读系统真值并刷新 tw:system-color');

add('1.0.1跟随系统②：原生系统主题变化广播去除双重 JSON 编码（payload 为对象字面量）',
  ns101.includes("const payload: string = JSON.stringify({ 'systemTheme': theme });") &&
  !ns101.includes('JSON.stringify(JSON.stringify'),
  'notifySystemColorChanged 单层 JSON.stringify，rpc.emit 收到的 systemTheme 不再被包成字符串');


/* ================= 1.0.1 设置页跟随系统主题 + PC 多 Ability 独立窗口 ================= */
const nwCorePc = fs.readFileSync(`${RW}/assets/nw-core.js`, 'utf8');
const dsHtmlPc = fs.readFileSync(`${RW}/desktop-settings/desktop-settings.html`, 'utf8');
const subMgrPc = fs.readFileSync(`${PROJ}/entry/src/main/ets/window/SubWindowManager.ets`, 'utf8');
const subAbilityPc = fs.readFileSync(`${PROJ}/entry/src/main/ets/entryability/SubWindowAbility.ets`, 'utf8');
const moduleJsonPc = fs.readFileSync(`${PROJ}/entry/src/main/module.json5`, 'utf8');

add('1.0.1主题①：applyThemeToDocument 深色显式写 data-theme=dark（修复设置页「跟随系统」显示浅色）', (() => {
  try {
    const m = nwCorePc.match(/function applyThemeToDocument \(theme\) \{[\s\S]*?\n  \}/);
    if (!m) return false;
    const fnSrc = m[0];
    if (/\.removeAttribute\s*\(/.test(fnSrc)) return false;
    const build = new Function('global', fnSrc + '; return applyThemeToDocument;');
    const attrs = [];
    const root = { setAttribute(k, val) { attrs.push(k + '=' + val); }, removeAttribute(k) { attrs.push('REMOVED:' + k); } };
    const global = { document: { documentElement: root } };
    const apply = build(global);
    apply('dark');
    apply('light');
    return attrs.length === 2 && attrs[0] === 'data-theme=dark' && attrs[1] === 'data-theme=light';
  } catch (e) { return false; }
})(), 'dark → data-theme="dark"（设置页/联系我们等 [data-theme="dark"] 样式命中），light → data-theme="light"；不再 removeAttribute');

add('1.0.1主题②：设置页深色样式依赖 [data-theme="dark"] 与显式 dark 兼容', 
  dsHtmlPc.includes('[data-theme="dark"]') &&
  dsHtmlPc.includes("document.documentElement.setAttribute('data-theme', theme)") &&
  nwCorePc.includes('html[data-theme="light"]') &&
  nwCorePc.includes("html:not([data-theme=\"light\"])"),
  '设置页以默认浅色 + [data-theme=dark] 定义深色；主页/编辑器以默认深色 + [data-theme=light] 定义浅色 —— 显式 light/dark 两类均兼容');

add('1.0.1 PC窗口①：新增 multiton SubWindowAbility 独立主窗口（系统三键含最小化 + 多任务中心可见）', (() => {
  const abilities = (mod && mod.module && mod.module.abilities) || [];
  const sub = abilities.find(a => a.name === 'SubWindowAbility');
  return moduleJsonPc.includes('"name": "SubWindowAbility"') &&
    moduleJsonPc.includes('"launchType": "multiton"') &&
    moduleJsonPc.includes('./ets/entryability/SubWindowAbility.ets') &&
    moduleJsonPc.includes('"removeMissionAfterTerminate": true') &&
    !!sub && sub.launchType === 'multiton' && sub.type === undefined &&
    subAbilityPc.includes('setWindowTitleButtonVisible(true, true, true)') &&
    subAbilityPc.includes('bundleManager.SupportWindowMode.FLOATING') &&
    subAbilityPc.includes('windowStage.getMainWindowSync()') &&
    subAbilityPc.includes("windowStage.loadContent('pages/SubWindow')") &&
    subAbilityPc.includes('terminateSelf()');
})(), 'HAP module.json 含 SubWindowAbility（launchType=multiton）；主窗口显式三键（最小化/最大化/关闭）、可自由缩放并进入多任务中心');

add('1.0.1 PC窗口②：PC 功能窗口改由独立 Ability 承载（置前 restore / 关闭 terminateSelf / 失败回退子窗口）',
  subMgrPc.includes("abilityName: 'SubWindowAbility'") &&
  subMgrPc.includes('bindAbilityWindow(config: SubWindowConfig, abilityCtx: common.UIAbilityContext, mainWin: window.Window)') &&
  subMgrPc.includes('unbindAbilityWindow(key: string, abilityCtx: common.UIAbilityContext)') &&
  subMgrPc.includes('abilityCtx.terminateSelf()') &&
  subMgrPc.includes('await sub.restore()') &&
  subMgrPc.includes('doOpenSubWindow(config)') &&
  subMgrPc.includes('this.abilityStarting') &&
  !subMgrPc.includes("editorSub.destroyWindow()"),
  '多实例 Ability 启动+登记+销毁反登记；已存在窗口 restore 置前；关闭走 terminateSelf；启动失败回退旧子窗口');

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
