/**
 * ArkWeb ⇄ ArkTS 双向桥
 *
 * 正向：javaScriptProxy 注入 window.HarmonyNative.invoke(ns, method, argsJson)
 *       → NativeServices.dispatch（显式 switch，零反射）
 * 反向：runJavaScript 调用 window.NWHost.emit(ns, name, data)
 *       → 复用仓库既有 web/src/core/30-host.js 的事件总线
 *
 * 离线拦截：所有请求映射到 rawfile/neowarp/**；
 * 任何非本地 http(s) 请求直接返回空响应（渲染层二次阻断出网）。
 */

import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { NativeServices } from './NativeServices';
import { PerformanceManager } from '../common/PerformanceManager';
import { WindowBus } from '../common/WindowBus';
import {
  DeviceSnapshot, TaskStats, SpriteStat,
  ALLOWED_BRIDGE_METHODS, OFFLINE_CSP, RAWFILE_ROOT,
  VIRTUAL_ORIGIN, ASSET_CDN_HOSTS, EXTENSION_HOSTS,
  errEnvelope, BRIDGE_ERR_UNKNOWN_METHOD, BRIDGE_ERR_OFFLINE
} from '../common/Constants';

const CACHE_LIMIT: number = 96;
const TEXT_TYPES: string[] = [
  '.html', '.js', '.css', '.json', '.svg', '.txt', '.webmanifest', '.map', '.wasm'
];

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

  /** javaScriptProxy 暴露的唯一方法（asyncMethodList: ['invoke']） */
  async invoke(ns: string, method: string, argsJson: string): Promise<string> {
    const key: string = ns + '.' + method;
    if (!ALLOWED_BRIDGE_METHODS.includes(key)) {
      return JSON.stringify(errEnvelope(BRIDGE_ERR_UNKNOWN_METHOD, 'method not whitelisted: ' + key));
    }
    const args: string = argsJson === undefined || argsJson === null ? '{}' : argsJson;
    const envelope = await this.services.dispatch(key, args);
    return JSON.stringify(envelope);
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
   * 离线请求拦截。所有页面以 VIRTUAL_ORIGIN（https://neowarp.local）加载，
   * 因此每个子资源（图片/字体/worker/fetch）都会落到这里，统一映射回 rawfile。
   * 返回 null 表示交给 ArkWeb 默认处理；返回空响应表示拒绝（外部网络请求）。
   */
  intercept(request: WebResourceRequest): WebResourceResponse | null {
    const url: string = request.getRequestUrl();

    // 0) data:/blob: 为内联资源（自定义扩展的 data:application/javascript、
    //    worker blob: 等），内容已随 URL/内存提供，绝不能被拦截改写，否则会把
    //    内联脚本清空并触发「Error in unsandboxed script data:...」。交回内核。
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

    // 3) 本页面虚拟域名及任何含 neowarp/ 的本地 URL → rawfile 相对路径
    if (this.isLocalUrl(url)) {
      const relative: string = this.toRawPath(url);
      if (relative.length === 0) {
        return null;
      }
      return this.respondAsset(relative);
    }

    // 4) 其余外部请求一律拒绝（离线硬保证）
    return this.emptyResponse();
  }

  /** 虚拟本地域名，等价于 rawfile/neowarp/** */
  private isLocalUrl(url: string): boolean {
    if (url.startsWith(VIRTUAL_ORIGIN + '/') || url === VIRTUAL_ORIGIN) {
      return true;
    }
    // 兼容历史 resource://rawfile/neowarp/** 与相对路径
    // 注意：data:/blob: 已在 intercept() 顶部直接放行，不进入此处。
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
    response.setResponseHeader([
      { headerKey: 'Content-Security-Policy', headerValue: OFFLINE_CSP },
      // 扩展库元数据等通过跨域 fetch(https://extensions.turbowarp.org/...) 加载，
      // 必须由拦截响应返回 CORS 头，否则 ArkWeb 内核按同源策略拒绝，扩展画廊报
      // 「加载扩展库时出错」。虚拟域名为唯一可信来源，放行 * 不会导致真实出网。
      { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
      { headerKey: 'Access-Control-Allow-Methods', headerValue: 'GET, HEAD, OPTIONS' },
      { headerKey: 'Access-Control-Allow-Headers', headerValue: '*' },
      { headerKey: 'Cache-Control', headerValue: 'public, max-age=31536000, immutable' },
      { headerKey: 'X-NeoWarp-Offline', headerValue: '1' }
    ]);
    if (this.isTextAsset(relative)) {
      // 文本资源：按 UTF-8 解码为字符串（索引 HTML/JS/CSS/JSON/SVG 等）
      response.setResponseEncoding('utf-8');
      response.setResponseData(this.textFromBytes(bytes));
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
