/**
*
 * ArkWeb ⇄ ArkTS 双向桥
 *
 * 正向：javaScriptProxy 注入 window.HarmonyNative.invoke(ns, method, argsJson)
 * → NativeServices.dispatch（显式 switch，零反射）
 * 反向：runJavaScript 调用 window.NWHost.emit(ns, name, data)
 * → 复用仓库既有 web/src/core/30-host.js 的事件总线
 *
 * 离线拦截：所有请求映射到 rawfile/neowarp/**；
 * 任何非本地 http(s) 请求直接返回空响应（渲染层二次阻断出网）。
 */

import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { fileIo as fs } from '@kit.CoreFileKit';
import { NativeServices } from './NativeServices';
import { PerformanceManager } from '../common/PerformanceManager';
import { WindowBus } from '../common/WindowBus';
import { StageFrameStore, StageFrameSnapshot } from '../common/StageFrameStore';
import { HandoffManager } from '../handoff/HandoffManager';
import {
  DeviceSnapshot, TaskStats, SpriteStat,
  ALLOWED_BRIDGE_METHODS, OFFLINE_CSP, RAWFILE_ROOT,
  VIRTUAL_ORIGIN, ASSET_CDN_HOSTS, EXTENSION_HOSTS,
  errEnvelope, BRIDGE_ERR_UNKNOWN_METHOD, BRIDGE_ERR_OFFLINE, BRIDGE_ERR_IO, BRIDGE_ERR_BAD_ARGS
} from '../common/Constants';

const CACHE_LIMIT: number = 96;
const TEXT_TYPES: string[] = [
  '.html', '.js', '.css', '.json', '.svg', '.txt', '.webmanifest', '.map', '.wasm'
];
/** 接续沙箱文件经虚拟域名伺服的最大体积（与协议 sb3 上限一致） */
const HANDOFF_FILE_MAX_BYTES: number = 512 * 1024 * 1024;

interface AssetManifest {
  version: string;
  generatedAt: number;
  files: Record<string, string>;
}

export class HarmonyBridge {
  private controller: webview.WebviewController;
  private services: NativeServices;
  private perf: PerformanceManager;
  private context: common.UIAbilityContext;
  // 缓存保存原始字节，按 MIME 以文本或二进制方式返回，避免二进制资源被 UTF-8 解码破坏
  private cache: Map<string, Uint8Array> = new Map<string, Uint8Array>();
  private manifest: AssetManifest | null = null;
  private snapshot: DeviceSnapshot | null = null;

  constructor(
    controller: webview.WebviewController,
    context: common.UIAbilityContext,
    services: NativeServices,
    perf: PerformanceManager
  ) {
    this.controller = controller;
    this.context = context;
    this.services = services;
    this.perf = perf;
  }

/**
  *
 * javaScriptProxy 暴露的唯一方法（asyncMethodList: ['invoke']）。
 *
 * 根因修复 · 双通道返回
 * 华为开发者文档明确：javaScriptProxy 的 asyncMethodList 方法「无法获取返回值」，
 * JS 侧 .then 拿到的是 0 而非 ArkTS return 的 JSON —— 这正是真机
 * 接续/协作/任务管理器「[0] 原生服务暂不可用」的根因（编辑器 CPU/RAM 走
 * runJavaScript 事件推送故正常）。参数也可能被 ArkWeb 打包成数组。
 *
 * 因此采用双通道：
 * 1) 主通道：处理完后用 runJavaScript 把 envelope 推回 Web 的
 * window.__nwBridgeResolve(requestId, json)，Web 侧按 requestId 配对 Promise；
 * 这是与编辑器 CPU/RAM 相同的、真机已证明可靠的通道。
 * 2) 兼容通道：仍有 return（供部分版本能从 Promise 拿到返回值时使用）。
 *
 * 参数兼容：数组打包 invoke(['ns','method','{}','reqId']) 与
 * 独立参数 invoke('ns','method','{}','reqId') 两种形态都解包。
 */
  async invoke(p1: string[] | string, p2?: string, p3?: string, p4?: string): Promise<string> {
    let ns: string = '';
    let method: string = '';
    let argsJson: string = '{}';
    let requestId: string = '';
    if (Array.isArray(p1)) {
      ns = p1.length > 0 ? String(p1[0]) : '';
      method = p1.length > 1 ? String(p1[1]) : '';
      argsJson = p1.length > 2 ? String(p1[2]) : '{}';
      requestId = p1.length > 3 ? String(p1[3]) : '';
    } else {
      ns = typeof p1 === 'string' ? p1 : '';
      method = typeof p2 === 'string' ? p2 : '';
      argsJson = typeof p3 === 'string' ? p3 : '{}';
      requestId = typeof p4 === 'string' ? p4 : '';
    }
    let resultJson: string;
    try {
      if (ns.length === 0 || method.length === 0) {
        resultJson = JSON.stringify(errEnvelope(BRIDGE_ERR_BAD_ARGS, 'ns/method must be non-empty string'));
      } else {
        const key: string = ns + '.' + method;
        if (!ALLOWED_BRIDGE_METHODS.includes(key)) {
          resultJson = JSON.stringify(errEnvelope(BRIDGE_ERR_UNKNOWN_METHOD, 'method not whitelisted: ' + key));
        } else {
          const args: string = argsJson.length > 0 ? argsJson : '{}';
          const envelope = await this.services.dispatch(key, args);
          resultJson = envelope === undefined || envelope === null
            ? JSON.stringify(errEnvelope(BRIDGE_ERR_IO, 'dispatch returned no envelope'))
            : JSON.stringify(envelope);
        }
      }
    } catch (e) {
      const err = e as Error;
      const message: string = err !== undefined && err.message ? err.message : 'native dispatch error';
      try {
        resultJson = JSON.stringify(errEnvelope(BRIDGE_ERR_IO, message));
      } catch (_ignored) {
        resultJson = '{"ok":false,"code":2001,"message":"native dispatch error","data":""}';
      }
    }
    // 主通道：runJavaScript 推回结果（真机唯一可靠通道）
    if (requestId.length > 0) {
      const script: string =
        'if (window.__nwBridgeResolve) {' +
        'window.__nwBridgeResolve(' + JSON.stringify(requestId) + ',' + JSON.stringify(resultJson) + ');' +
        '}';
      this.controller.runJavaScript(script).catch((_e: Object) => { /* Web 未就绪时丢弃 */ });
    }
    // 兼容通道：仍返回结果字符串
    return resultJson;
  }

  /** 反向事件推送：Web 侧 NWHost.emit 已由 30-host.js 注册 */
  emit(ns: string, name: string, jsonData: string): void {
    const payload: string = jsonData.length > 0 ? jsonData : 'null';
    const script: string =
      'if (window.NWHost && window.NWHost.emit) {' +
      'window.NWHost.emit(' + JSON.stringify(ns) + ',' + JSON.stringify(name) + ',' + payload + ');' +
      '}';
    this.controller.runJavaScript(script).catch((_e: Object) => {
      // Web 层尚未就绪时丢弃事件，下一次采样会补偿
    });
  }

  /** 折叠/窗口尺寸变化：只重排布局，不重建 Web 组件 */
  notifyDeviceChange(snapshot: DeviceSnapshot): void {
    this.snapshot = snapshot;
    this.emit('device', 'profile', JSON.stringify(snapshot));
    this.perf.applyForm(snapshot.form);
  }

  notifyThemeChange(theme: string): void {
    this.emit('desktop', 'theme', JSON.stringify({ theme: theme, accent: '#5E5CE6' }));
  }

  notifyVisibility(visible: boolean): void {
    // 编辑器可能位于任一子窗口，前后台挂起事件需要广播到所有 ArkWeb
    const payload: string = JSON.stringify({ visible: visible });
    // 直接调用 rpc.emit，避免经 NWHost.emit 包装造成二次广播放大
    const script: string =
      'if (window.NW && window.NW.rpc && window.NW.rpc.emit) {' +
      'window.NW.rpc.emit("native", "visibility", ' + payload + ');' +
      '}';
    WindowBus.get().broadcast(script);
  }

  /** task-manager 数据推送：采样在 ArkTS/TaskPool，Web 层只负责绘制 */
  pushTaskStats(stats: TaskStats): void {
    this.emit('native', 'taskStats', JSON.stringify(stats));
  }

  updateSpriteStats(sprites: SpriteStat[]): void {
    this.services.updateSpriteStats(sprites);
  }

  /** 启动期预热：读资源清单 + 缓存热文件，消除首帧 IO 抖动 */
  async warmup(): Promise<void> {
    try {
      const raw = this.context.resourceManager.getRawFileContentSync(RAWFILE_ROOT + 'asset-manifest.json');
      const text: string = this.textFromBytes(new Uint8Array(raw));
      this.manifest = JSON.parse(text) as AssetManifest;
      const hot: string[] = [
        'index.html',
        'assets/nw-core.js',
        'assets/harmony-bridge.js',
        'gui/gui.html',
        'gui/index.js'
      ];
      for (const path of hot) {
        const full: string = RAWFILE_ROOT + path;
        try {
          const bytes = this.context.resourceManager.getRawFileContentSync(full);
          this.putCache(full, new Uint8Array(bytes));
        } catch (_ignored) { /* 可选热文件不存在时跳过 */ }
      }
    } catch (_e) {
      this.manifest = null;
    }
  }

  assetCount(): number {
    return this.manifest !== null ? Object.keys(this.manifest.files).length : 0;
  }

/**
  *
 * 离线请求拦截。所有页面以 VIRTUAL_ORIGIN（https://neowarp.local）加载，
 * 因此每个子资源（图片/字体/worker/fetch）都会落到这里，统一映射回 rawfile。
 * 返回 null 表示交给 ArkWeb 默认处理；返回空响应表示拒绝（外部网络请求）。
 */
  intercept(request: WebResourceRequest): WebResourceResponse | null {
    const url: string = request.getRequestUrl();

    // 0) data:/blob: 为内联资源（自定义扩展的 data:application/javascript、
    // worker blob: 等），内容已随 URL/内存提供，绝不能被拦截改写，否则会把
    // 内联脚本清空并触发「Error in unsandboxed script data:...」。交回内核。
    if (url.startsWith('data:') || url.startsWith('blob:')) {
      return null;
    }

    // 1) 素材 CDN（造型/声音/背景 md5 请求）→ library/<md5>.<ext>
    if (this.isAssetMd5(url)) {
      return this.respondAsset(this.md5Path(url));
    }

    // 2) 扩展托管域名（turbowarp/neowarp extensions）→ extensions/**
    if (this.isExtensionUrl(url)) {
      return this.respondAsset(this.extensionPath(url));
    }

    // 2.4) 上游扩展镜像协议 tw-extensions://./<file> → extensions/**
    if (url.startsWith('tw-extensions://')) {
      return this.respondAsset(this.extensionPath(url));
    }

    // 2.5) 接续接收文件：neowarp.local/handoff-files/<name> → 沙箱 filesDir/handoff/<name>
    // 编辑器通过该路径流式加载接收的 sb3/js（避免 base64 过桥的体积与内存问题）
    if (url.indexOf('/handoff-files/') >= 0) {
      return this.respondHandoffFile(url);
    }

    // 2.6) 项目分析缓存：neowarp.local/analysis-cache/current-project.json
    // 编辑器分片写入沙箱，分析窗口经此端点无大小限制读取 projectJSON，
    // 绕开跨窗口 RPC 与 javaScriptProxy 的 2MB 限制（大项目会失败）。
    if (url.indexOf('/analysis-cache/') >= 0) {
      return this.respondAnalysisCache();
    }

    // 2.65) SOLO 放大舞台帧直供：neowarp.local/__nw-stage-frame/current.jpg?since=<seq>
    // 直接返回原生内存中的最新 JPEG 字节（ArrayBuffer），不经过 bus.publish 跨窗口 runJavaScript 注入、
    // 不经 JSON 双重编码；有新帧返回 200+字节，无新帧返回 204（客户端串行拉取，帧永不积压）。
    if (url.indexOf('/__nw-stage-frame/') >= 0) {
      return this.respondStageFrame(url);
    }

    // 3) 本页面虚拟域名及任何含 neowarp/ 的本地 URL → rawfile 相对路径
    if (this.isLocalUrl(url)) {
      const relative: string = this.toRawPath(url);
      if (relative.length === 0) {
        return null;
      }
      return this.respondAsset(relative);
    }

    // 4) 其余外部请求（AI 助手自定义端点、用户配置的服务等）放行到 ArkWeb
    // 真实出网。 前一律返回空响应（离线硬保证），导致 AI 助手无法调用。
    // 返回 null = 交给内核按默认网络栈处理；素材/扩展域名已在上面映射回
    // rawfile，仍保持离线可用，不会被这里放行。
    return null;
  }

  /** 虚拟本地域名，等价于 rawfile/neowarp/** */
  private isLocalUrl(url: string): boolean {
    if (url.startsWith(VIRTUAL_ORIGIN + '/') || url === VIRTUAL_ORIGIN) {
      return true;
    }
    // 兼容历史 resource://rawfile/neowarp/** 与相对路径
    // 注意：data:/blob: 已在 intercept 顶部直接放行，不进入此处。
    return url.includes(RAWFILE_ROOT) || url.startsWith('resource://') || url.startsWith('file://');
  }

  private isAssetMd5(url: string): boolean {
    for (const host of ASSET_CDN_HOSTS) {
      if (url.includes(host)) {
        return true;
      }
    }
    return false;
  }

  private isExtensionUrl(url: string): boolean {
    for (const host of EXTENSION_HOSTS) {
      if (url.includes(host)) {
        return true;
      }
    }
    return false;
  }

/**
  *
 * 素材 CDN URL → library 相对路径。
 * URL 形如 .../internalapi/asset/<md5>/get/，本地文件为 <md5>.<ext>。
 * 同时兼容 .../internalapi/asset/<md5>.svg/get/ 带扩展名形式。
 */
  private md5Path(url: string): string {
    const clean: string = url.split('?')[0].split('#')[0];
    const segs: string[] = clean.split('/');
    let token: string = '';
    for (let i = 0; i < segs.length; i++) {
      const seg: string = segs[i];
      if (/^[0-9a-fA-F]{32}$/.test(seg)) {
        token = seg;
        break;
      }
      if (/^[0-9a-fA-F]{32}\.[a-zA-Z0-9]+$/.test(seg)) {
        return 'library/' + seg;
      }
    }
    if (token.length === 0) {
      // 兜底：取 asset 后的路径段
      const assetIdx: number = segs.indexOf('asset');
      token = assetIdx >= 0 && assetIdx + 1 < segs.length ? segs[assetIdx + 1] : '';
      if (token === 'get' || token.length === 0) return this.emptyAssetPath();
    }
    // 用 manifest 探测真实扩展名（svg/png/wav）
    const ext: string = this.libraryExt(token);
    if (ext.length === 0) {
      return this.emptyAssetPath();
    }
    return 'library/' + token + ext;
  }

  /** 命中但无对应文件时返回不可达路径，交给 respondAsset 的空响应 */
  private emptyAssetPath(): string {
    return '__offline_missing_asset__';
  }

  /** 从 manifest 中探测 <md5> 对应的扩展名 */
  private libraryExt(md5: string): string {
    if (this.manifest !== null) {
      for (const ext of ['.svg', '.png', '.wav', '.mp3', '.jpg', '.gif']) {
        if (this.manifest.files['library/' + md5 + ext] !== undefined) {
          return ext;
        }
      }
    }
    // manifest 缺失时按扩展名猜：常见 Scratch 素材 svg 最多，其次 png/wav
    return '';
  }

/**
  *
 * 扩展 URL → extensions 相对路径。
 * URL 形如 https://extensions.turbowarp.org/lab/face-sensing.js，
 * 本地文件为 extensions/lab/face-sensing.js。
 */
  private extensionPath(url: string): string {
    let path: string = url;
    const schemeEnd: number = path.indexOf('://');
    if (schemeEnd >= 0) {
      path = path.substring(schemeEnd + 3);
    }
    const slash: number = path.indexOf('/');
    path = slash >= 0 ? path.substring(slash + 1) : path;
    const queryIndex: number = path.indexOf('?');
    if (queryIndex >= 0) {
      path = path.substring(0, queryIndex);
    }
    if (path.length === 0 || path.endsWith('/')) {
      path = path + 'index.html';
    }
    const direct: string = 'extensions/' + path;
    // 直接命中优先（lab/face-sensing.js 等与 CDN 路径一致的扩展）
    if (this.manifest === null || this.manifest.files[direct] !== undefined) {
      return direct;
    }
    // basename 兜底：部分扩展 URL 为根目录 <name>.js，
    // 但本地按作者分目录存放（如 tween.js → JeremyGamer13/tween.js）。
    const basename: string = path.substring(path.lastIndexOf('/') + 1);
    if (basename.length > 0 && this.manifest !== null) {
      for (const key of Object.keys(this.manifest.files)) {
        if (key.startsWith('extensions/') && key.substring(key.lastIndexOf('/') + 1) === basename) {
          return key;
        }
      }
    }
    return direct;
  }

  /** URL → rawfile 相对路径（统一去掉虚拟域名/query/hash 与 tw-* scheme 前缀） */
  private toRawPath(url: string): string {
    let path: string = url;
    const schemeEnd: number = path.indexOf('://');
    if (schemeEnd >= 0) {
      path = path.substring(schemeEnd + 3);
    }
    // 去掉虚拟域名主机部分（neowarp.local/...）
    const hostEnd: number = path.indexOf('/');
    if (hostEnd >= 0 && path.substring(0, hostEnd).toLowerCase() === 'neowarp.local') {
      path = path.substring(hostEnd + 1);
    }
    const rawIndex: number = path.indexOf(RAWFILE_ROOT);
    if (rawIndex >= 0) {
      path = path.substring(rawIndex + RAWFILE_ROOT.length);
    }
    const queryIndex: number = path.indexOf('?');
    if (queryIndex >= 0) {
      path = path.substring(0, queryIndex);
    }
    const hashIndex: number = path.indexOf('#');
    if (hashIndex >= 0) {
      path = path.substring(0, hashIndex);
    }
    if (path.startsWith('tw-library/')) {
      path = 'library/' + path.substring('tw-library/'.length);
    } else if (path.startsWith('tw-extensions/')) {
      path = 'extensions/' + path.substring('tw-extensions/'.length);
    } else if (path.startsWith('tw-')) {
      const slash: number = path.indexOf('/');
      path = slash >= 0 ? path.substring(slash + 1) : path;
    }
    if (path.length === 0 || path === '/') {
      path = 'index.html';
    }
    return path;
  }

/**
  *
 * 伺服接续接收的沙箱文件（编辑器自动加载接收项目用）。
 * 只允许 basename，杜绝路径穿越；响应 no-store 防止旧内容缓存。
 */
  /** 项目分析缓存读取：filesDir/analysis-cache/current-project.json → WebView，无大小限制 */
  /** SOLO 舞台帧直供端点：200 返回最新 JPEG 字节；since 已是最新序号时返回 204 空响应 */
  private respondStageFrame(url: string): WebResourceResponse {
    const snap: StageFrameSnapshot = StageFrameStore.get().getSnapshot();
    const m: RegExpMatchArray | null = url.match(/[?&]since=(\d+)/);
    const since: number = m !== null ? Number(m[1]) : -1;
    const hasNew: boolean = snap.seq > 0 && snap.bytes.byteLength > 0 && snap.seq !== since;
    const response = new WebResourceResponse();
    if (!hasNew) {
      response.setResponseMimeType('image/jpeg');
      response.setResponseCode(204);
      response.setReasonMessage('No Content');
      response.setResponseData('');
      response.setResponseHeader([
        { headerKey: 'Cache-Control', headerValue: 'no-store' },
        { headerKey: 'X-Stage-Seq', headerValue: String(snap.seq) }
      ]);
      response.setResponseIsReady(true);
      return response;
    }
    response.setResponseMimeType('image/jpeg');
    response.setResponseHeader([
      { headerKey: 'Cache-Control', headerValue: 'no-store' },
      { headerKey: 'X-Stage-Seq', headerValue: String(snap.seq) },
      { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' }
    ]);
    response.setResponseData(snap.bytes);
    response.setResponseCode(200);
    response.setReasonMessage('OK');
    response.setResponseIsReady(true);
    return response;
  }

  private respondAnalysisCache(): WebResourceResponse | null {
    const path: string = `${this.context.filesDir}/analysis-cache/current-project.json`;
    try {
      const stat = fs.statSync(path);
      if (stat.size <= 0) return this.emptyResponse();
      const buffer: ArrayBuffer = this.readWholeFileBytes(path, stat.size);
      const response = new WebResourceResponse();
      response.setResponseMimeType('application/json; charset=utf-8');
      response.setResponseHeader([
        { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
        { headerKey: 'Cache-Control', headerValue: 'no-store' }
      ]);
      // 直接传 ArrayBuffer，不设文本编码，避免 UTF-8 解码破坏字节
      response.setResponseData(buffer);
      response.setResponseCode(200);
      response.setReasonMessage('OK');
      response.setResponseIsReady(true);
      return response;
    } catch (_e) {
      return this.emptyResponse();
    }
  }

/**
  *
 * 顺序分块读取整个文件到指定大小的 ArrayBuffer。
 * 华为官方文档 fs.ReadOptions：offset 是「文件内读取偏移」，读出的数据总是写到传入
 * ArrayBuffer 的索引 0。因此每次用独立的中转 buffer 承接 readSync，再按 position
 * 拷贝到目标 out 的对应区段，保证字节位置严格正确；读不满预期大小则抛错。
 */
  private readWholeFileBytes(path: string, size: number): ArrayBuffer {
    const out: ArrayBuffer = new ArrayBuffer(size);
    const dst: Uint8Array = new Uint8Array(out);
    const chunk: number = 4 * 1024 * 1024;
    const file = fs.openSync(path, fs.OpenMode.READ_ONLY);
    try {
      let position: number = 0;
      while (position < size) {
        const take: number = Math.min(chunk, size - position);
        const stage: ArrayBuffer = new ArrayBuffer(take);
        let chunkGot: number = 0;
        while (chunkGot < take) {
          const want: number = take - chunkGot;
          const target: ArrayBuffer = chunkGot === 0 ? stage : new ArrayBuffer(want);
          const n: number = fs.readSync(file.fd, target, { length: want });
          if (n <= 0) break;
          dst.set(new Uint8Array(target, 0, n), position + chunkGot);
          chunkGot += n;
        }
        if (chunkGot <= 0) {
          throw new Error('file read failed at offset ' + position.toString());
        }
        position += chunkGot;
      }
      return out;
    } finally {
      try { fs.closeSync(file); } catch (_e) { /* 忽略 */ }
    }
  }

  private respondHandoffFile(url: string): WebResourceResponse | null {
    let name: string = url.substring(url.indexOf('/handoff-files/') + '/handoff-files/'.length);
    const query: number = name.indexOf('?');
    if (query >= 0) name = name.substring(0, query);
    const slash: number = name.lastIndexOf('/');
    if (slash >= 0) name = name.substring(slash + 1);
    try {
      name = decodeURIComponent(name);
    } catch (_e) { /* 保留原名 */ }
    if (name.length === 0 || name.indexOf('..') >= 0 || name.indexOf('\\') >= 0) {
      return this.emptyResponse();
    }
    const path: string = `${HandoffManager.get().saveDir()}/${name}`;
    try {
      const stat = fs.statSync(path);
      if (stat.size <= 0 || stat.size > HANDOFF_FILE_MAX_BYTES) {
        return this.emptyResponse();
      }
      // 根因修复此前循环把每块 readSync 读进同一个大 buffer、传 offset: position，
      // 误以为 offset 是 buffer 内写入偏移。华为官方文档（fs.ReadOptions.offset）：
      // offset 是「文件内读取位置」（Start position of the file to read），数据始终从
      // 传入 ArrayBuffer 的索引 0 开始写入！导致第 2 块起不断覆盖 buffer 头部，文件末尾
      // 最后一块覆盖到最开头——长度仍是原大小（如 98521182），但前 2 字节不再是 PK，
      // 被编辑器 badZip 误判「项目文件为空或损坏」。
      const buffer: ArrayBuffer = this.readWholeFileBytes(path, stat.size);
      const response = new WebResourceResponse();
      response.setResponseMimeType('application/octet-stream');
      response.setResponseHeader([
        { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
        { headerKey: 'Cache-Control', headerValue: 'no-store' },
        { headerKey: 'X-NeoWarp-Handoff-File', headerValue: name }
      ]);
      // 根因修复接续文件是 sb3（ZIP）等二进制，绝不能设文本编码。
      // 一旦调用 UTF-8 编码设置，ArkWeb 会把字节按 UTF-8 解码成字符串，
      // ZIP 的 0x50 0x4B 等字节被替换字符 \uFFFD 破坏，编辑器拿到的就是乱码，
      // JSON.parse 报错 "Unexpected token ... is not valid JSON"（真机截图实证）。
      // 与 respondAsset 的二进制分支保持一致：直接传 ArrayBuffer，不设 encoding。
      response.setResponseData(buffer);
      response.setResponseCode(200);
      response.setReasonMessage('OK');
      response.setResponseIsReady(true);
      return response;
    } catch (_e) {
      return this.emptyResponse();
    }
  }

/**
  *
 * 华为文档《JS 字节码缓存》：JS 资源在 intercept 响应头里带 E-Tag / Last-Modified /
 * ResponseDataID 后，ArkWeb 内核会为该 JS 生成 CodeCache。标识用 asset-manifest.json
 * 里该文件的内容 SHA-256 —— 内容变则标识变，缓存自动失效，杜绝「改了不生效」。
 * 返回空串表示该资源无 hash（非 JS 或 manifest 缺失）。
 */
  manifestHash(relative: string): string {
    if (this.manifest === null) return '';
    const value: string | undefined = this.manifest.files[relative];
    return value !== undefined ? value : '';
  }

  /** 是否 JS 资源（需要生成字节码缓存） */
  private isJsAsset(relative: string): boolean {
    const lower: string = relative.toLowerCase();
    return lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs');
  }

/**
  *
 * 华为文档《加速Web页面的访问 · 预编译JavaScript生成字节码缓存》：
 * 在 Web 组件 onControllerAttached 后调用，提前把热 JS 编译成字节码缓存。
 * E-Tag / Last-Modified 必须与 intercept 响应头一致（同一 hash 源），
 * 否则缓存不命中。异步后台执行，不阻塞页面加载。
 */
  precompileHotScripts(controller: webview.WebviewController): void {
    // 编辑器最重的构建产物 + 主页运行时：冷启动/切编辑器最耗时
    const hot: string[] = [
      'gui/index.js',
      'assets/nw-core.js',
      'assets/harmony-bridge.js',
      'assets/shims/editor.js'
    ];
    for (const relative of hot) {
      const hash: string = this.manifestHash(relative);
      if (hash.length === 0) continue; // manifest 无 hash 则跳过（避免 E-Tag 不匹配）
      let content: Uint8Array;
      try {
        content = new Uint8Array(
          this.context.resourceManager.getRawFileContentSync(RAWFILE_ROOT + relative));
      } catch (_e) {
        continue;
      }
      try {
        controller.precompileJavaScript(VIRTUAL_ORIGIN + '/' + relative, content, {
          responseHeaders: [
            { headerKey: 'E-Tag', headerValue: '"' + hash + '"' },
            { headerKey: 'Last-Modified', headerValue: 'Wed, 21 Mar 2018 00:00:00 GMT' }
          ]
        }).then((errCode: number): void => {
          // errCode 0 表示成功；仅调试阶段关注，忽略失败不影响功能
          if (errCode !== 0) { /* 预编译失败：运行时仍会正常编译该 JS */ }
        }).catch((_e: Object): void => { /* 忽略 */ });
      } catch (_e) { /* 旧系统不支持时忽略 */ }
    }
  }

  private respondAsset(relative: string): WebResourceResponse | null {
    const full: string = RAWFILE_ROOT + relative;
    let bytes: Uint8Array | undefined = this.cache.get(full);
    if (bytes === undefined) {
      try {
        const raw = this.context.resourceManager.getRawFileContentSync(full);
        bytes = new Uint8Array(raw);
        this.putCache(full, bytes);
      } catch (_e) {
        return this.emptyResponse();
      }
    }
    const mime: string = this.mimeOf(relative);
    const response = new WebResourceResponse();
    response.setResponseMimeType(mime);

    // 华为文档《加速Web页面的访问 / JS 字节码缓存》：JS 拦截响应带
    // E-Tag / Last-Modified / ResponseDataID 时，ArkWeb 内核为 JS 生成 CodeCache，
    // 非首次加载跳过解析编译。标识取该文件的 SHA-256（内容变则变，缓存自动失效）。
    // 非 JS 资源仍 no-store（页面/图片每次取最新 rawfile，避免旧缓存问题）。
    const hash: string = this.isJsAsset(relative) ? this.manifestHash(relative) : '';
    const headers: Array<Header> = [
      { headerKey: 'Content-Security-Policy', headerValue: OFFLINE_CSP },
      // 扩展库元数据等通过跨域 fetch(https://extensions.turbowarp.org/...) 加载，
      // 必须由拦截响应返回 CORS 头，否则 ArkWeb 内核按同源策略拒绝，扩展画廊报
      // 「加载扩展库时出错」。虚拟域名为唯一可信来源，放行 * 不会导致真实出网。
      { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
      { headerKey: 'Access-Control-Allow-Methods', headerValue: 'GET, HEAD, OPTIONS' },
      { headerKey: 'Access-Control-Allow-Headers', headerValue: '*' },
      // JS 用 no-cache（带 E-Tag 校验，允许 CodeCache）；其余 no-store。
      { headerKey: 'Cache-Control', headerValue: hash.length > 0 ? 'no-cache' : 'no-store' },
      { headerKey: 'X-NeoWarp-Offline', headerValue: '1' }
    ];
    if (hash.length > 0) {
      headers.push({ headerKey: 'E-Tag', headerValue: '"' + hash + '"' });
      headers.push({ headerKey: 'Last-Modified', headerValue: 'Wed, 21 Mar 2018 00:00:00 GMT' });
      headers.push({ headerKey: 'ResponseDataID', headerValue: hash });
    }
    response.setResponseHeader(headers);
    if (this.isTextAsset(relative)) {
      // 文本资源：按 UTF-8 解码为字符串（索引 HTML/JS/CSS/JSON/SVG 等）
      response.setResponseEncoding('utf-8');
      let text: string = this.textFromBytes(bytes);
      // 编辑器页面：注入接续待打开文件（接收完成自动加载）。
      // 根因修复注入点必须在 harmony-bridge.js 之前！
      // gui.html 中 <script src="harmony-bridge.js"> 是同步脚本，浏览器解析到它时
      // 立即执行 installHandoff，其中 autoOpenHandoffFile 同步读取
      // window.__NW_HANDOFF_OPEN。若注入点放在 </head> 前（harmony-bridge.js 之后），
      // 读取时该变量尚不存在 → return false → pending DB 从未写入 → GUI 新建空项目。
      // 因此把 payload 插到 <head> 之后、所有 <script> 之前，保证消费时变量已就绪。
      if (relative === 'gui/gui.html') {
        const pending = HandoffManager.get().peekPendingOpen();
        if (pending !== null) {
          const payload: string =
            `<script>window.__NW_HANDOFF_OPEN={name:${JSON.stringify(pending.name)},` +
            `kind:${JSON.stringify(pending.kind)}};</script>`;
          const headOpen: number = text.indexOf('<head>');
          const insertAt: number = headOpen >= 0 ? headOpen + '<head>'.length : 0;
          text = text.substring(0, insertAt) + payload + text.substring(insertAt);
        }
      }
      response.setResponseData(text);
    } else {
      // 二进制资源：直接传 ArrayBuffer，保持字节原样（PNG/JPG/WEBP/字体/音频/WASM/ZIP）
      // 若误用 UTF-8 解码，0x89PNG 等字节会被替换字符破坏，导致所有图片/图标/声音加载失败。
      response.setResponseData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    }
    response.setResponseCode(200);
    response.setReasonMessage('OK');
    response.setResponseIsReady(true);
    return response;
  }

  /** 判定是否文本资源；除明确文本类型外一律按二进制处理，避免任何编码损坏 */
  private isTextAsset(path: string): boolean {
    const lower: string = path.toLowerCase();
    if (lower.endsWith('.br') || lower.endsWith('.gz') || lower.endsWith('.zst')) return false;
    const textExt: string[] = [
      '.html', '.htm', '.js', '.mjs', '.cjs', '.css', '.json', '.json5',
      '.svg', '.txt', '.webmanifest', '.map', '.xml', '.md', '.ts', '.tsx'
    ];
    for (const ext of textExt) {
      if (lower.endsWith(ext)) return true;
    }
    return false;
  }

  private emptyResponse(): WebResourceResponse {
    const response = new WebResourceResponse();
    response.setResponseMimeType('text/plain');
    response.setResponseEncoding('utf-8');
    response.setResponseData('');
    response.setResponseHeader([
      { headerKey: 'Content-Security-Policy', headerValue: OFFLINE_CSP },
      { headerKey: 'X-NeoWarp-Blocked', headerValue: 'offline-only' }
    ]);
    response.setResponseCode(204);
    response.setReasonMessage('No Content');
    response.setResponseIsReady(true);
    return response;
  }

  private mimeOf(path: string): string {
    const lower: string = path.toLowerCase().split('?')[0];
    if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
    if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'application/javascript';
    if (lower.endsWith('.css')) return 'text/css';
    if (lower.endsWith('.json') || lower.endsWith('.webmanifest')) return 'application/json';
    if (lower.endsWith('.xml')) return 'application/xml';
    if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'text/plain';
    if (lower.endsWith('.svg')) return 'image/svg+xml';
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.ico')) return 'image/x-icon';
    if (lower.endsWith('.bmp')) return 'image/bmp';
    if (lower.endsWith('.avif')) return 'image/avif';
    if (lower.endsWith('.wav')) return 'audio/wav';
    if (lower.endsWith('.mp3')) return 'audio/mpeg';
    if (lower.endsWith('.ogg') || lower.endsWith('.oga')) return 'audio/ogg';
    if (lower.endsWith('.m4a')) return 'audio/mp4';
    if (lower.endsWith('.mp4')) return 'video/mp4';
    if (lower.endsWith('.webm')) return 'video/webm';
    if (lower.endsWith('.woff')) return 'font/woff';
    if (lower.endsWith('.woff2')) return 'font/woff2';
    if (lower.endsWith('.ttf')) return 'font/ttf';
    if (lower.endsWith('.otf')) return 'font/otf';
    if (lower.endsWith('.eot')) return 'application/vnd.ms-fontobject';
    if (lower.endsWith('.wasm')) return 'application/wasm';
    if (lower.endsWith('.zip') || lower.endsWith('.sb3') || lower.endsWith('.sb2')) return 'application/zip';
    if (lower.endsWith('.pdf')) return 'application/pdf';
    return 'application/octet-stream';
  }

  private putCache(key: string, value: Uint8Array): void {
    if (this.cache.size >= CACHE_LIMIT) {
      const first: string | undefined = this.cache.keys().next().value;
      if (first !== undefined) {
        this.cache.delete(first);
      }
    }
    this.cache.set(key, value);
  }

  private textFromBytes(bytes: Uint8Array): string {
    const decoder = new util.TextDecoder('utf-8');
    return decoder.decodeWithStream(bytes, { stream: false });
  }
}
