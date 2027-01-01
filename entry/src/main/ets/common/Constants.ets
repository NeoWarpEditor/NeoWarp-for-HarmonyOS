/**
*
 * NeoWarp HarmonyOS 7 / API 26 · 全局类型与常量
 *
 * 约定：热路径零反射、零 any、零动态分派。
 * 所有跨边界数据用显式 interface + JSON 序列化，编译期可检查。
 */

export enum DeviceForm {
  PHONE_COMPACT = 0,
  TABLET_PORTRAIT = 1,
  TABLET_LANDSCAPE = 2,
  WIDE_FOLD_CLOSED = 3,
  WIDE_FOLD_OPEN = 4,
  TRIPLE_FOLD_SINGLE = 5,
  TRIPLE_FOLD_DUAL = 6,
  TRIPLE_FOLD_TRIPLE = 7,
  PC = 8
}

export enum PerformanceTier {
  HIGH = 0,
  BALANCED = 1,
  SAVER = 2
}

export enum FoldState {
  UNKNOWN = 0,
  FOLDED = 1,
  HALF_FOLDED = 2,
  EXPANDED = 3
}

export interface CreaseRegion {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface DeviceSnapshot {
  form: DeviceForm;
  foldState: FoldState;
  widthVp: number;
  heightVp: number;
  aspectRatio: number;
  dpr: number;
  creaseRegions: CreaseRegion[];
  creaseCount: number;
  isPc: boolean;
  hasKeyboard: boolean;
}

export interface PerfPolicy {
  tier: PerformanceTier;
  targetFps: number;
  dprCap: number;
  workerCount: number;
  assetCacheMB: number;
  sampleIntervalMs: number;
  suspendOnBackground: boolean;
}

export interface BridgeEnvelope {
  ok: boolean;
  code: number;
  message: string;
  data: string;
}

export interface SystemStats {
  cpuPercent: number;
  memoryUsedMB: number;
  memoryTotalMB: number;
  coreCount: number;
  threadCount: number;
  timestamp: number;
}

export interface SpriteStat {
  name: string;
  threads: number;
  cpuPercent: number;
  memEstimateKB: number;
  blockCount: number;
  costumeCount: number;
  isStage: boolean;
}

export interface TaskStats {
  system: SystemStats;
  sprites: SpriteStat[];
}

export interface RecentProject {
  path: string;
  name: string;
  modifiedAt: number;
}

export interface NativeError {
  code: number;
  message: string;
}

/** ArkWeb 注入对象名：Web 侧通过 window.HarmonyNative.invoke(...) 调用 */
export const BRIDGE_OBJECT_NAME: string = 'HarmonyNative';

/** 离线站点在 rawfile 中的根路径 */
export const RAWFILE_ROOT: string = 'neowarp/';

/**
*
 * 虚拟本地域名（华为官方推荐：用 http(s) 替代 resource:// 以规避 ArkWeb 的
 * resource:// origin=null 跨域拦截）。所有页面 URL 与子资源请求都使用此域名，
 * 统一由 HarmonyBridge.intercept 映射回 rawfile/neowarp/**。
 */
export const VIRTUAL_ORIGIN: string = 'https://neowarp.local';

/**
*
 * Scratch/TurboWarp 素材 CDN 主机名。造型/声音/背景以 md5 形式请求，
 * 映射到 rawfile/neowarp/library/<md5>.<ext>。
 */
export const ASSET_CDN_HOSTS: string[] = [
  'assets.scratch.mit.edu',
  'cdn.assets.scratch.mit.edu'
];

/** 扩展托管域名，映射到 rawfile/neowarp/extensions/** */
export const EXTENSION_HOSTS: string[] = [
  'extensions.turbowarp.org',
  'extensions.neowarp.org'
];

/** 资源清单文件（由 scripts/prepare_offline.mjs 生成） */
export const ASSET_MANIFEST: string = 'neowarp/asset-manifest.json';

/** 原生服务白名单：显式分派，禁止字符串反射到方法 */
export const ALLOWED_BRIDGE_METHODS: string[] = [
  'fs.openProject', 'fs.saveProject', 'fs.saveAs', 'fs.listRecent', 'fs.deleteRecent',
  'fs.pickSaveUri', 'fs.saveChunkBegin', 'fs.saveChunkWrite', 'fs.saveCommit', 'fs.saveChunkAbort',
  'fs.readAsset', 'fs.writeAsset', 'fs.cacheSendFile',
  'crypto.hash', 'crypto.encrypt', 'crypto.decrypt',
  'system.getStats', 'system.getMemoryInfo', 'system.openExternal', 'system.reportSpriteStats',
  'theme.get', 'theme.set', 'theme.applyColorMode', 'theme.getSystemColor',
  // AI 模型配置跨窗口共享（原生 preferences，避免各 WebView localStorage 隔离导致列表为空）
  'ai.getModelConfigs', 'ai.saveModelConfigs',
  // 项目分析缓存：分片写入沙箱文件，绕开 javaScriptProxy/跨窗口 RPC 的 2MB 限制
  'analysis.begin', 'analysis.writeChunk',
  'window.open', 'window.close', 'window.focus', 'window.setTitle', 'window.fullscreen', 'window.has', 'window.aiAlive', 'window.topColor',
  // 编辑器「AI」按钮显隐依赖：AI 页面把任务运行状态上报给原生（漏加会被白名单拦截，
  // 状态永远到不了 SubWindowManager，按钮也就永不显示）
  'window.aiTaskRunning',
  'media.enumerateDevices', 'media.requestPermission',
  'perf.setProfile', 'perf.getMetrics', 'perf.notifyVisibility',
  'package.html', 'package.zip',
  'distributed.discover', 'distributed.send',
  'device.getProfile', 'device.onFoldChange',
  'bus.publish',
  // 局域网协作（复刻桌面版内置信令服务器）
  'collab.startHost', 'collab.endHost', 'collab.getInfo', 'collab.getMembers',
  'collab.getOnlineCount', 'collab.pushProject', 'collab.sendChat', 'collab.isRunning',
  'collab.getLocalIP', 'collab.discover',
  'collab.join', 'collab.leave', 'collab.sendProject',
  'collab.editorSubscribed', 'collab.getSession',
  // 多设备协同「接续」（协议 v1：本机收发 + 扫码客户端）
  'handoff.startSession', 'handoff.stopSession', 'handoff.restartSession', 'handoff.info',
  'handoff.scanAndSend', 'handoff.scanAndReceive', 'handoff.cancelClient',
  'handoff.listReceived', 'handoff.openReceived', 'handoff.listSendCandidates', 'handoff.pendingOpen',
  // 编辑器「接续」入口：原生方向选择 + 发送（补白名单，editorSend 此前漏加导致接续点不开）
  'handoff.editorSend', 'handoff.editorHandoff',
  // 鸿蒙专属：碰一碰快速分享 / 隔空传送（Share Kit）
  'nearshare.status', 'nearshare.listFiles', 'nearshare.enable', 'nearshare.disable', 'nearshare.select',
  // AI 工作流文档与对话导出（同步上游 AI 设置页）
  'ai.pickWorkflowDocsDir', 'ai.saveWorkflowDoc', 'ai.exportConversationJsonl',
  'ai.getWorkflowSettings', 'ai.saveWorkflowSettings',
  // AI/SOLO 手机编程：启动局域网远控服务，二维码改指手机可达的内网地址
  // （漏加会让桥直接报「method not whitelisted」，页面回退渲染 neowarp.local 死链）
  'ai.phonePageServer',
  // AI 手机远控事件推送（history 触发信号 / stream 增量 / toast / snapChunk）
  // 与连接数上限、命令队列轮询（页面取件在自身上下文执行，绕开 UI 线程约束）
  'ai.phoneSyncPush', 'ai.phoneSetMaxClients', 'ai.phonePendingCommands', 'ai.phoneCommandResult',
  // AI 模型管理：设置页「获取可用模型 / 测试连接」经原生 http 转发出网
  // （虚拟域名源直连第三方端点会被同源策略拦截，漏加会静默失败）
  'ai.httpProxy',
  // SOLO 舞台像素直抓帧直推原生内存缓存：以空 requestId 单向调用（原生不做 runJavaScript 回执），
  // 弹层经同源 /__nw-stage-frame/ 拦截端点拉字节，彻底绕开 bus.publish 大字符串注入
  'stage.frameSubmit'
];

/**
*
 * 离线 CSP（作为拦截响应头注入）。必须与 HTML meta CSP 保持一致，否则取交集
 * 会更严格。要点：
 * - script-src 必须含 data: —— TurboWarp 自定义扩展以
 * <script src="data:application/javascript,..."> 加载 unsandboxed 扩展，
 * 缺少 data: 会触发 onerror「Error in unsandboxed script data:...」。
 * - script/img/font/media-src 放行扩展与素材域名 —— 扩展 JS 通过 script src
 * 加载、扩展元数据图片跨域请求；这些 URL 由 onInterceptRequest 映射回 rawfile。
 * - 出网仍由 intercept 硬拦截（外部请求返回 204），CSP 不做唯一防线。
 */
export const OFFLINE_CSP: string =
  "default-src 'self' data: blob:; " +
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: " +
  "https://assets.scratch.mit.edu https://cdn.assets.scratch.mit.edu " +
  "https://extensions.turbowarp.org https://extensions.neowarp.org; " +
  "style-src 'self' 'unsafe-inline' data:; " +
  "img-src 'self' data: blob: " +
  "https://assets.scratch.mit.edu https://cdn.assets.scratch.mit.edu " +
  "https://extensions.turbowarp.org https://extensions.neowarp.org; " +
  "font-src 'self' data: " +
  "https://assets.scratch.mit.edu https://cdn.assets.scratch.mit.edu " +
  "https://extensions.turbowarp.org https://extensions.neowarp.org; " +
  "media-src 'self' data: blob: " +
  "https://assets.scratch.mit.edu https://cdn.assets.scratch.mit.edu " +
  "https://extensions.turbowarp.org https://extensions.neowarp.org; " +
  "worker-src 'self' blob:; " +
  "connect-src 'self' data: blob: ws: wss: http: https:; " +
  "form-action 'self'; base-uri 'self'; object-src 'none'";

/** 单次桥调用数据上限（字节），超限由调用方分片 */
export const BRIDGE_CHUNK_LIMIT: number = 2 * 1024 * 1024;

export const BRIDGE_OK: number = 0;
export const BRIDGE_ERR_UNKNOWN_METHOD: number = 1001;
export const BRIDGE_ERR_BAD_ARGS: number = 1002;
export const BRIDGE_ERR_IO: number = 2001;
export const BRIDGE_ERR_PERMISSION: number = 3001;
export const BRIDGE_ERR_OFFLINE: number = 4001;
export const BRIDGE_ERR_TIMEOUT: number = 5001;

export const BREAKPOINT_SM: number = 320;
export const BREAKPOINT_MD: number = 600;
export const BREAKPOINT_LG: number = 840;
export const CREASE_SAFETY_VP: number = 24;
export const TOUCH_TARGET_MIN_VP: number = 48;

export function okEnvelope(data: string): BridgeEnvelope {
  return { ok: true, code: BRIDGE_OK, message: '', data: data };
}

export function errEnvelope(code: number, message: string): BridgeEnvelope {
  return { ok: false, code: code, message: message, data: '' };
}

export function formName(form: DeviceForm): string {
  switch (form) {
    case DeviceForm.PC: return 'PC';
    case DeviceForm.TABLET_PORTRAIT:
    case DeviceForm.TABLET_LANDSCAPE: return '平板';
    case DeviceForm.WIDE_FOLD_CLOSED:
    case DeviceForm.WIDE_FOLD_OPEN: return '阔折叠';
    case DeviceForm.TRIPLE_FOLD_SINGLE:
    case DeviceForm.TRIPLE_FOLD_DUAL:
    case DeviceForm.TRIPLE_FOLD_TRIPLE: return '三折叠';
    default: return '紧凑屏';
  }
}

export function tierName(tier: PerformanceTier): string {
  switch (tier) {
    case PerformanceTier.HIGH: return '高性能';
    case PerformanceTier.BALANCED: return '均衡';
    default: return '省电';
  }
}
