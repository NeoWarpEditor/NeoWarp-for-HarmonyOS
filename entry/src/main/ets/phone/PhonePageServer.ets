/**
*
 * AI/SOLO 手机编程的局域网远控服务（官方 Network Kit socket 实现）。
 *
 * 复刻桌面版 phone-sync 的完整协议：手机扫码打开的就是 AI 助手页面本体，
 * 同一套 DOM/CSS/渲染函数，两端观感完全一致；差异由页面自带的
 * remote-bridge.js 抹平——它顶起 preload 替身、经 SSE 接收推送、把操作
 * 回投平板执行。平板（本机 AI 窗口）是唯一事实源：模型调用、会话存储
 * 都只发生在平板；手机端只负责显示状态和发起操作。
 *
 * 安全模型（与桌面版一致）：
 * - 二维码 URL 只带短时效配对码（pair），GET 时一次性兑换会话 Cookie
 *   （HttpOnly，配对与页面同响应下发）后进入远控会话；
 * - 会话令牌只走 Cookie，绝不进 URL / 页面脚本；
 * - 手机命令先过白名单规整，只有已知 cmd 与已知形状的字段才会进入
 *   AI 页面的 __phoneRemoteCommand；
 * - 所有路由只服务私网对端（应用层校验来源 IP）。
 *
 * 大快照不经过 JS 桥（桥单次调用有 2MB 分片限制），由原生
 * runJavaScriptExt 直接从 AI 窗口拉取；桥上只走小事件（stream 增量 /
 * history 触发信号 / 设备数变化通知）。
 *
 * HTTP/1.1 报文解析、端口占用重试、连接收发分帧与接续服务器
 * （HandoffServer）保持同一套实现模式。
 */
import { socket, connection } from '@kit.NetworkKit';
import { wifi } from '@kit.ConnectivityKit';
import { util } from '@kit.ArkTS';
import { common } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { WindowBus } from '../common/WindowBus';

const HTTP_PORT_MIN: number = 18640;
const HTTP_PORT_MAX: number = 18649;
const RAWFILE_ROOT: string = 'neowarp';
const HEADER_TERMINATOR: string = '\r\n\r\n';
const AI_PAGE_PATH: string = '/ai/ai-assistant.html';
const COOKIE_NAME: string = 'nw_token';
/** 配对码有效期：扫码窗口内有效，过期后重新打开弹窗即可换新码 */
const PAIR_TTL_MS: number = 10 * 60 * 1000;
/** SSE 心跳间隔：中间设备掐空闲连接的兜底 */
const SSE_HEARTBEAT_MS: number = 20000;
/** 命令通道限流：10 秒 60 条（正常手机操作远够用） */
const CMD_RATE_MAX: number = 60;
const CMD_RATE_WINDOW_MS: number = 10000;
/** 鉴权失败限流：压制对配对码/令牌的枚举尝试 */
const AUTH_RATE_MAX: number = 30;
const AUTH_RATE_WINDOW_MS: number = 10000;
/** /api/cmd 请求体上限（应用工程 JSON 也走这条通道） */
const CMD_BODY_LIMIT: number = 8 * 1024 * 1024;
/** 快照分块回传的单块 JS 字符数：免受单次 runJavaScript 回传大小的未知限制 */
const SNAP_CHUNK: number = 400000;
/** 页面推送 snapChunk 的单块字符上限与块数上限（javaScriptProxy argsJson 有 2MB 硬限） */
const SNAP_UP_CHUNK_MAX: number = 500000;
const SNAP_UP_PARTS_MAX: number = 4096;
/** 扫码连接数上限硬顶 */
const MAX_CLIENTS_CAP: number = 16;
/** 手机命令队列：容量上限与超时（页面轮询取件执行） */
const CMD_QUEUE_MAX: number = 32;
const CMD_QUEUE_TTL_MS: number = 15000;

/** 手机命令白名单：页面端 handlePhoneCommand 认识的 cmd 全集 */
const KNOWN_COMMANDS: string[] = [
  'send', 'abort', 'newChat', 'selectChat', 'deleteChat', 'undoChanges',
  'clearChat', 'selectModel', 'setThinking', 'answerQuestion', 'applyProject', 'ping'
];

/** 私网网段：回环 / RFC1918 / CGNAT / 链路本地 */
const LAN_PATTERNS: RegExp[] = [
  new RegExp('^127\\.'),
  new RegExp('^10\\.'),
  new RegExp('^192\\.168\\.'),
  new RegExp('^172\\.(1[6-9]|2\\d|3[01])\\.'),
  new RegExp('^100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.'),
  new RegExp('^169\\.254\\.')
];

function isLanIp(ip: string): boolean {
  if (ip.length === 0) {
    return false;
  }
  for (const re of LAN_PATTERNS) {
    if (re.test(ip)) {
      return true;
    }
  }
  return false;
}

/** start() 的结构化返回：urls 为空时 error 说明原因，页面弹层据此展示 */
export class PageServerStartResult {
  ok: boolean = false;
  urls: string[] = [];
  error: string = '';

  constructor(ok: boolean, urls: string[], error: string) {
    this.ok = ok;
    this.urls = urls;
    this.error = error;
  }
}

/** startLink() 的结构化返回：urls 为带配对码的可扫 URL，clients/maxClients 供弹层展示 */
export class PhoneLinkInfo {
  ok: boolean = false;
  urls: string[] = [];
  clients: number = 0;
  maxClients: number = 0;
  error: string = '';

  constructor(ok: boolean, urls: string[], clients: number, maxClients: number, error: string) {
    this.ok = ok;
    this.urls = urls;
    this.clients = clients;
    this.maxClients = maxClients;
    this.error = error;
  }
}

/** 单个客户端连接的状态 */
class PageConnState {
  conn: socket.TCPSocketConnection;
  // 原始字节缓冲：Content-Length 是字节数，多字节中文按字符串 length 比对会永远等不满
  raw: Uint8Array = new Uint8Array(0);
  headEnd: number = 0;
  responded: boolean = false;
  headDone: boolean = false;
  isSse: boolean = false;
  closed: boolean = false;
  // 单连接串行写链：保证任何 SSE 帧都排在 HTTP 响应头之后，且并发 send 不交错
  sendChain: Promise<void> = Promise.resolve();
  method: string = '';
  path: string = '';
  query: string = '';
  cookie: string = '';
  origin: string = '';
  host: string = '';
  contentLength: number = 0;
  body: string = '';

  constructor(conn: socket.TCPSocketConnection) {
    this.conn = conn;
  }
}

/** 一台已配对手机（SSE 长连接） */
class PhoneClient {
  state: PageConnState;

  constructor(state: PageConnState) {
    this.state = state;
  }
}

/** 待执行的手机命令（页面轮询取件，在页面自身上下文执行） */
class PendingCommand {
  id: number = 0;
  payload: string = '';
  createdAt: number = 0;

  constructor(id: number, payload: string, createdAt: number) {
    this.id = id;
    this.payload = payload;
    this.createdAt = createdAt;
  }
}

function textEncode(s: string): Uint8Array {
  return new util.TextEncoder().encodeInto(s);
}

function textDecode(b: Uint8Array): string {
  return new util.TextDecoder().decodeToString(b);
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out: Uint8Array = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** 在原始字节里定位 \r\n\r\n 的起始下标（未找到返回 -1） */
function findHeaderEnd(b: Uint8Array): number {
  for (let i = 0; i + 3 < b.length; i++) {
    if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}

/** 从 http://<IP>:<端口> 形式的源里取出 IP 部分，用于换网后判断地址是否变化 */
function originIpOf(origin: string): string {
  const schemeEnd: number = origin.indexOf('://');
  if (schemeEnd < 0) {
    return '';
  }
  const rest: string = origin.substring(schemeEnd + 3);
  const colon: number = rest.indexOf(':');
  return colon >= 0 ? rest.substring(0, colon) : rest;
}

/** Wi-Fi IpInfo 的整数 IP（小端序）转点分十进制字符串 */
function intIpToDotted(value: number): string {
  if (value <= 0) {
    return '';
  }
  const a: number = value & 0xFF;
  const b: number = (value >>> 8) & 0xFF;
  const c: number = (value >>> 16) & 0xFF;
  const d: number = (value >>> 24) & 0xFF;
  return `${a}.${b}.${c}.${d}`;
}

/** 从 query 串里取参数值（不含 URLSearchParams 的简化解析） */
function queryParam(query: string, key: string): string {
  const mark: string = key + '=';
  let start: number = query.indexOf(mark);
  if (start < 0) {
    return '';
  }
  start += mark.length;
  let end: number = query.indexOf('&', start);
  if (end < 0) {
    end = query.length;
  }
  try {
    return decodeURIComponent(query.substring(start, end));
  } catch (_e) {
    return query.substring(start, end);
  }
}

/** 内联进 <script> 的 JSON 需转义 `</script>`（统一转 <，JSON 解析后还原） */
function inlineSafeJson(jsonText: string): string {
  return jsonText.replace(/</g, '\\u003c');
}

function mimeOf(path: string): string {
  const lower: string = path.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) {
    return 'text/html; charset=utf-8';
  }
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) {
    return 'application/javascript; charset=utf-8';
  }
  if (lower.endsWith('.css')) {
    return 'text/css; charset=utf-8';
  }
  if (lower.endsWith('.json') || lower.endsWith('.json5') || lower.endsWith('.webmanifest')) {
    return 'application/json; charset=utf-8';
  }
  if (lower.endsWith('.png')) {
    return 'image/png';
  }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    return 'image/jpeg';
  }
  if (lower.endsWith('.gif')) {
    return 'image/gif';
  }
  if (lower.endsWith('.svg')) {
    return 'image/svg+xml';
  }
  if (lower.endsWith('.ico')) {
    return 'image/x-icon';
  }
  if (lower.endsWith('.mp3')) {
    return 'audio/mpeg';
  }
  if (lower.endsWith('.wav')) {
    return 'audio/wav';
  }
  if (lower.endsWith('.woff')) {
    return 'font/woff';
  }
  if (lower.endsWith('.woff2')) {
    return 'font/woff2';
  }
  if (lower.endsWith('.txt') || lower.endsWith('.md')) {
    return 'text/plain; charset=utf-8';
  }
  return 'application/octet-stream';
}

export class PhonePageServer {
  private static instance: PhonePageServer | null = null;

  static get(): PhonePageServer {
    if (PhonePageServer.instance === null) {
      PhonePageServer.instance = new PhonePageServer();
    }
    return PhonePageServer.instance;
  }

  private context: common.UIAbilityContext | null = null;
  private server: socket.TCPSocketServer | null = null;
  private port: number = 0;
  private origins: string[] = [];
  private starting: Promise<PageServerStartResult> | null = null;
  // 远控会话状态
  private token: string = '';
  private pairCode: string = '';
  private pairExpiresAt: number = 0;
  private maxClients: number = 0;
  private phoneClients: PhoneClient[] = [];
  private heartbeatTimer: number = -1;
  private cmdCount: number = 0;
  private cmdWindowStart: number = 0;
  private authCount: number = 0;
  private authWindowStart: number = 0;
  // 手机命令队列：serveCmd 只排队即受理，页面轮询取件在自身上下文执行
  private pendingCmds: PendingCommand[] = [];
  private cmdSeq: number = 0;
  // 页面推送式快照缓存（snapChunk 组装结果；取数方向改为页面→原生，
  // 原生→页面 JS 取值受 UI 线程 / loadUrl 时机约束，只作兜底）
  private snapSid: string = '';
  private snapParts: string[] = [];
  private snapFilled: boolean[] = [];
  private snapTotal: number = 0;
  private snapReceived: number = 0;
  private latestSnapshot: string = '';

  private constructor() {
  }

/**
  *
 * 启动（幂等）：返回可用的局域网服务源（http://<IP>:<端口>，可能多个网卡多个地址）。
 * 已在监听时仅复核局域网 IP：设备换网/重连后地址变化则自动重启到新地址；
 * 端口被占用时依次向后重试，全部占用则返回带原因的失败结果。
 */
  start(context: common.UIAbilityContext): Promise<PageServerStartResult> {
    this.context = context;
    if (this.starting !== null) {
      return this.starting;
    }
    this.starting = this.doStart().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async doStart(): Promise<PageServerStartResult> {
    if (this.context === null) {
      return new PageServerStartResult(false, [], '应用上下文未就绪');
    }
    // 已在监听：若局域网地址没变直接复用；变了（换 Wi-Fi/热点）则重启到新地址
    if (this.server !== null && this.origins.length > 0) {
      const ip: string = await this.resolveLanIp();
      if (ip.length > 0 && ip === originIpOf(this.origins[0])) {
        return new PageServerStartResult(true, this.origins, '');
      }
      await this.stop();
    }
    const ip: string = await this.resolveLanIp();
    if (ip.length === 0) {
      return new PageServerStartResult(false, [], '未检测到局域网连接（请先连接 Wi-Fi）');
    }
    for (let candidate = HTTP_PORT_MIN; candidate <= HTTP_PORT_MAX; candidate++) {
      const bound: number = await this.tryListen(candidate, ip);
      if (bound > 0) {
        this.port = bound;
        this.origins = [`http://${ip}:${bound}`];
        return new PageServerStartResult(true, this.origins, '');
      }
    }
    return new PageServerStartResult(false, [],
      `端口 ${HTTP_PORT_MIN}-${HTTP_PORT_MAX} 均不可用`);
  }

  /**
   * 打开弹层用的连接信息：确保服务器就绪 + 换新配对码 + 返回可扫 URL 与设备数。
   * 与桌面版 getLinkInfo 同语义：旧码立即作废，泄露面收敛到「此刻屏幕上这一个」。
   */
  async startLink(context: common.UIAbilityContext): Promise<PhoneLinkInfo> {
    const started: PageServerStartResult = await this.start(context);
    if (!started.ok) {
      return new PhoneLinkInfo(false, [], this.phoneClients.length, this.maxClients, started.error);
    }
    if (this.token.length === 0) {
      this.token = this.newSecret();
    }
    this.pairCode = this.newSecret().substring(0, 20);
    this.pairExpiresAt = Date.now() + PAIR_TTL_MS;
    const urls: string[] = [];
    for (const o of started.urls) {
      urls.push(o + AI_PAGE_PATH + '?pair=' + this.pairCode);
    }
    this.startHeartbeat();
    return new PhoneLinkInfo(true, urls, this.phoneClients.length, this.maxClients, '');
  }

  /** 设置扫码连接数上限（0 = 不限），只影响之后的接入 */
  setMaxClients(value: number): number {
    this.maxClients = value > 0 && value <= MAX_CLIENTS_CAP ? value : 0;
    return this.maxClients;
  }

  /** AI 窗口关闭：广播 bye、清空全部手机会话、配对码作废 */
  aiClosed(): void {
    if (this.phoneClients.length === 0) {
      return;
    }
    this.broadcast('bye', '{}');
    const dead: PhoneClient[] = this.phoneClients;
    this.phoneClients = [];
    for (const c of dead) {
      c.state.closed = true;
      try {
        c.state.conn.close().catch(() => {
          // 忽略
        });
      } catch (_e) {
        // 忽略
      }
    }
    this.pairCode = '';
    this.pairExpiresAt = 0;
  }

  /**
   * AI 页面推送入口（ai.phoneSyncPush）。history 的完整快照可能有数 MB，
   * 不经桥直传：这里只当触发信号，由原生直接从 AI 窗口拉最新快照广播；
   * stream / toast 体积小，直接透传。
   */
  pushEvent(kind: string, dataJson: string): void {
    if (kind === 'snapChunk') {
      // 没有手机在线也要吃快照块：扫码前先攒住最新快照，BOOT 才有内容
      this.ingestSnapshotChunk(dataJson);
      return;
    }
    if (kind === 'history') {
      this.pushSnapshotHistory();
      return;
    }
    this.broadcast(kind, dataJson);
  }

  /**
   * 页面分块上传的快照组装：sid 换代即丢弃半成品，按索引收齐才整份广播。
   * 块可乱序/重复，缺块永不广播（手机端不会见到半份快照）。
   */
  private ingestSnapshotChunk(dataJson: string): void {
    let sid: string = '';
    let idx: number = -1;
    let count: number = -1;
    let text: string = '';
    try {
      const obj = JSON.parse(dataJson) as Record<string, Object>;
      const sidRaw: Object | undefined = obj['sid'];
      if (typeof sidRaw === 'string') {
        sid = sidRaw as string;
      }
      const iRaw: Object | undefined = obj['i'];
      if (typeof iRaw === 'number') {
        idx = iRaw as number;
      }
      const nRaw: Object | undefined = obj['n'];
      if (typeof nRaw === 'number') {
        count = nRaw as number;
      }
      const tRaw: Object | undefined = obj['text'];
      if (typeof tRaw === 'string') {
        text = tRaw as string;
      }
    } catch (_e) {
      return;
    }
    if (sid.length === 0 || sid.length > 128 || idx < 0 || count <= 0 ||
      count > SNAP_UP_PARTS_MAX || text.length === 0 || text.length > SNAP_UP_CHUNK_MAX) {
      return;
    }
    if (sid !== this.snapSid) {
      this.snapSid = sid;
      this.snapTotal = count;
      this.snapReceived = 0;
      this.snapParts = new Array<string>(count);
      this.snapFilled = new Array<boolean>(count);
      for (let i = 0; i < count; i++) {
        this.snapParts[i] = '';
        this.snapFilled[i] = false;
      }
    }
    if (idx >= this.snapTotal || this.snapFilled[idx]) {
      return;
    }
    this.snapParts[idx] = text;
    this.snapFilled[idx] = true;
    this.snapReceived++;
    if (this.snapReceived < this.snapTotal) {
      return;
    }
    let joined: string = '';
    for (let i = 0; i < this.snapTotal; i++) {
      joined += this.snapParts[i];
    }
    if (joined.length > 0 && joined !== 'null') {
      this.latestSnapshot = joined;
      this.broadcast('snapshot', joined);
    }
    this.snapParts = [];
    this.snapFilled = [];
    this.snapReceived = 0;
    this.snapTotal = 0;
  }

  /** 缓存快照是否可用 */
  private cachedSnapshot(): string {
    if (this.latestSnapshot.length > 0 && this.latestSnapshot !== 'null') {
      return this.latestSnapshot;
    }
    return '';
  }

  private async pushSnapshotHistory(): Promise<void> {
    // 缓存优先：原生直接剥 stream 字段（重建对象剔除，ArkTS 不允许 undefined 赋值）
    const cached: string = this.cachedSnapshot();
    if (cached.length > 0) {
      let stripped: string = cached;
      try {
        const obj = JSON.parse(cached) as Record<string, Object>;
        const rebuild: Record<string, Object> = {};
        const keys: string[] = Object.keys(obj);
        for (const k of keys) {
          if (k === 'stream') {
            continue;
          }
          rebuild[k] = obj[k];
        }
        stripped = JSON.stringify(rebuild);
      } catch (_e) {
        // 剥字段失败广播原样（snapshot/history 在手机端同一渲染分支）
      }
      this.broadcast('history', stripped);
      return;
    }
    // 缓存未就绪：回退原生拉取链（runForResult，受文档时机约束仅作兜底）
    const snap: string = await this.getSnapshot(true);
    if (snap.length === 0 || snap === 'null') {
      return;
    }
    this.broadcast('history', snap);
  }

  /**
   * 从 AI 窗口拉当前快照（JSON 文本）。stripStream 为 true 时在页面端
   * 剥掉 stream 字段（history 事件语义与桌面版一致）。
   * 分块传输：快照可达数 MB，单次 runJavaScript 回传大小没有可靠保证——
   * 页面端先把 JSON 文本缓存到 window.__nwSnapText，原生按块取回拼接；
   * 任何一块失败即整体放弃（返回空串由调用方按「快照不可用」处理）。
   */
  private async getSnapshot(stripStream: boolean): Promise<string> {
    const prep: string = '(function(){try{' +
      'var s=window.__phoneGetSyncState?window.__phoneGetSyncState():null;' +
      (stripStream ? 'if(s&&"stream" in s){delete s.stream;}' : '') +
      'var t=JSON.stringify(s===undefined?null:s);window.__nwSnapText=t;' +
      'return String(t.length);}catch(e){window.__nwSnapText=null;' +
      'return "E:"+String((e&&e.message)||e);}})()';
    const lenRaw: string = await WindowBus.get().runForResult('ai-assistant', prep);
    if (lenRaw.length === 0 || lenRaw.charAt(0) === 'E') {
      return '';
    }
    const total: number = parseInt(lenRaw, 10);
    if (isNaN(total) || total <= 0) {
      return '';
    }
    let out: string = '';
    for (let offset = 0; offset < total; offset += SNAP_CHUNK) {
      const end: number = Math.min(offset + SNAP_CHUNK, total);
      const piece: string = await WindowBus.get().runForResult('ai-assistant',
        `(function(){try{return window.__nwSnapText.slice(${offset},${end});}catch(e){return "";}})()`);
      if (piece.length === 0) {
        out = '';
        break;
      }
      out += piece;
    }
    // 取完立即释放页面端缓存（fire-and-forget，不阻塞返回）
    WindowBus.get().sendTo('ai-assistant', 'try{window.__nwSnapText=null;}catch(e){}');
    return out;
  }

  /** 生成随机配对/令牌：UUID 去横线（局域网 + 短时效 + 限流下强度足够） */
  private newSecret(): string {
    return util.generateRandomUUID(false).replace(/-/g, '');
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer >= 0) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = -1;
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer >= 0) {
      return;
    }
    this.heartbeatTimer = setInterval((): void => {
      for (const c of this.phoneClients.slice()) {
        this.enqueueSend(c.state, ': ping\n\n');
      }
    }, SSE_HEARTBEAT_MS) as number;
  }

  /** 停止当前监听（换网重启 / 资源释放用） */
  async stop(): Promise<void> {
    const srv: socket.TCPSocketServer | null = this.server;
    this.server = null;
    this.port = 0;
    this.origins = [];
    this.stopHeartbeat();
    for (const c of this.phoneClients) {
      c.state.closed = true;
      try {
        c.state.conn.close().catch(() => {
          // 忽略
        });
      } catch (_e) {
        // 忽略
      }
    }
    this.phoneClients = [];
    if (srv !== null) {
      try {
        await srv.close();
      } catch (_e) {
        // 关闭失败交给系统回收
      }
    }
  }

  /**
 * 单端口监听尝试，返回实际生效端口（0 表示失败）。
 * 官方文档行为：请求端口被占用时 listen 仍可能正常 resolve 并由系统随机
 * 分配端口 —— 必须用 getLocalAddress() 读回真实端口核对；对不上就关闭换下一
 * 个端口，否则二维码里的端口和服务实际监听端口不一致，手机永远连不上。
 * 绑定 0.0.0.0 失败时回退绑定具体局域网 IP（部分版本对通配地址有限制）。
 */
  private tryListen(port: number, lanIp: string): Promise<number> {
    return new Promise<number>((resolve) => {
      const srv: socket.TCPSocketServer = socket.constructTCPSocketServerInstance();
      srv.on('connect', (conn: socket.TCPSocketConnection) => {
        this.onConnect(conn);
      });
      const wildcard: socket.NetAddress = { address: '0.0.0.0', port: port };
      srv.listen(wildcard).then(() => {
        return srv.getLocalAddress().then((local: socket.NetAddress) => {
          const actual: number = local.port !== undefined ? local.port : port;
          if (actual !== port) {
            // 端口冲突被系统改派随机端口：本端口不可用，关闭换下一个
            srv.close().catch(() => {
              // 忽略
            });
            resolve(0);
            return;
          }
          this.server = srv;
          resolve(actual);
        }).catch((_e: BusinessError) => {
          // 实际端口读不到就无法保证二维码端口正确：同样放弃本端口
          srv.close().catch(() => {
            // 忽略
          });
          resolve(0);
        });
      }).catch((_e: BusinessError) => {
        // 通配地址被拒：关闭旧实例，改绑具体局域网 IP 再试一次
        srv.close().catch(() => {
          // 忽略
        });
        if (lanIp.length === 0 || lanIp === '127.0.0.1') {
          resolve(0);
          return;
        }
        const retry: socket.TCPSocketServer = socket.constructTCPSocketServerInstance();
        retry.on('connect', (conn: socket.TCPSocketConnection) => {
          this.onConnect(conn);
        });
        const specific: socket.NetAddress = { address: lanIp, port: port };
        retry.listen(specific).then(() => {
          return retry.getLocalAddress().then((local: socket.NetAddress) => {
            const actual: number = local.port !== undefined ? local.port : port;
            if (actual !== port) {
              retry.close().catch(() => {
                // 忽略
              });
              resolve(0);
              return;
            }
            this.server = retry;
            resolve(actual);
          }).catch((_e2: BusinessError) => {
            retry.close().catch(() => {
              // 忽略
            });
            resolve(0);
          });
        }).catch((_e3: BusinessError) => {
          retry.close().catch(() => {
            // 忽略
          });
          resolve(0);
        });
      });
    });
  }

  /**
 * 局域网 IPv4 解析，三级回退：
 * 1) 默认网络的链路本地地址（以太网 / Wi-Fi 通用）；
 * 2) 所有活动网络的链路地址（默认网络为 VPN/无 IPv4 的场景）；
 * 3) Wi-Fi IpInfo 整数地址（以上都拿不到时的保底，GET_WIFI_INFO 已声明）。
 * 拿不到返回空串，由调用方给出明确的失败原因。
 */
  private async resolveLanIp(): Promise<string> {
    if (this.context === null) {
      return '';
    }
    try {
      const net: connection.NetHandle = await connection.getDefaultNet();
      const fromDefault: string = await this.ipFromNet(net);
      if (fromDefault.length > 0) {
        return fromDefault;
      }
    } catch (_e) {
      // 默认网络不可用，继续回退
    }
    try {
      const nets: connection.NetHandle[] = await connection.getAllNets();
      for (const net of nets) {
        const ip: string = await this.ipFromNet(net);
        if (ip.length > 0) {
          return ip;
        }
      }
    } catch (_e) {
      // 继续回退
    }
    try {
      const info: wifi.IpInfo = wifi.getIpInfo();
      const dotted: string = intIpToDotted(info.ipAddress);
      if (dotted.length > 0 && dotted !== '127.0.0.1') {
        return dotted;
      }
    } catch (_e) {
      // 非 Wi-Fi 环境或权限受限：最终放弃
    }
    return '';
  }

  /** 取一个 NetHandle 的首个 IPv4 链路地址；无则返回空串 */
  private async ipFromNet(net: connection.NetHandle): Promise<string> {
    try {
      const props: connection.ConnectionProperties = await connection.getConnectionProperties(net);
      for (const link of props.linkAddresses) {
        const raw: string = link.address.address;
        if (raw.length > 0 && raw.indexOf(':') < 0 && raw !== '127.0.0.1') {
          return raw;
        }
      }
    } catch (_e) {
      // 单个网络查询失败不影响其它候选
    }
    return '';
  }

  private onConnect(conn: socket.TCPSocketConnection): void {
    const state: PageConnState = new PageConnState(conn);
    // 私网守卫：对端地址拿不到时放行（TCPSocketServer 只在局域网侧可达）
    conn.getRemoteAddress().then((addr: socket.NetAddress) => {
      if (!isLanIp(addr.address)) {
        conn.close().catch(() => {
          // 忽略
        });
        state.responded = true;
      }
    }).catch(() => {
      // 对端地址不可得：不阻断（局域网部署下风险可控）
    });
    conn.on('message', (value: socket.SocketMessageInfo) => {
      this.onMessage(state, value);
    });
    conn.on('close', () => {
      this.onConnClosed(state);
    });
    conn.on('error', () => {
      this.onConnClosed(state);
    });
  }

  private onMessage(state: PageConnState, value: socket.SocketMessageInfo): void {
    if (state.responded || state.closed) {
      // SSE 连接建立后浏览器不再发新请求；普通连接应答后也不接收
      return;
    }
    state.raw = concatBytes(state.raw, new Uint8Array(value.message));
    if (!state.headDone) {
      const cut: number = findHeaderEnd(state.raw);
      if (cut < 0) {
        // 头部还没收满；超长防护（正常请求头远小于该值）
        if (state.raw.length > 65536) {
          state.responded = true;
          this.respondSimple(state, 431, 'text/plain; charset=utf-8', 'Request Header Fields Too Large');
        }
        return;
      }
      this.parseRequestHead(state, cut);
      state.headEnd = cut + HEADER_TERMINATOR.length;
      state.headDone = true;
      if (state.contentLength > CMD_BODY_LIMIT) {
        state.responded = true;
        this.respondSimple(state, 413, 'application/json; charset=utf-8', '{"ok":false,"error":"payload too large"}');
        return;
      }
    }
    if (state.method === 'POST' && state.contentLength > 0) {
      const have: number = state.raw.length - state.headEnd;
      if (have > CMD_BODY_LIMIT) {
        state.responded = true;
        this.respondSimple(state, 413, 'application/json; charset=utf-8', '{"ok":false,"error":"payload too large"}');
        return;
      }
      if (have < state.contentLength) {
        return;
      }
      // 按精确字节区间切片后再解码：UTF-8 中文跨包不损坏、字节数比对不卡死
      state.body = textDecode(state.raw.slice(state.headEnd, state.headEnd + state.contentLength));
    }
    state.responded = true;
    this.route(state);
  }

  private parseRequestHead(state: PageConnState, cut: number): void {
    const head: string = textDecode(state.raw.slice(0, cut));
    const lines: string[] = head.split('\r\n');
    const first: string = lines.length > 0 ? lines[0] : '';
    const parts: string[] = first.split(' ');
    state.method = parts.length > 0 ? parts[0] : '';
    const rawPath: string = parts.length > 1 ? parts[1] : '/';
    const q: number = rawPath.indexOf('?');
    state.path = q >= 0 ? rawPath.substring(0, q) : rawPath;
    state.query = q >= 0 ? rawPath.substring(q + 1) : '';
    for (let i = 1; i < lines.length; i++) {
      const line: string = lines[i];
      const lower: string = line.toLowerCase();
      if (lower.startsWith('cookie:')) {
        state.cookie = line.substring(7).trim();
      } else if (lower.startsWith('content-length:')) {
        const n: number = parseInt(line.substring(15).trim(), 10);
        state.contentLength = isNaN(n) || n < 0 ? 0 : n;
      } else if (lower.startsWith('origin:')) {
        state.origin = line.substring(7).trim();
      } else if (lower.startsWith('host:')) {
        state.host = line.substring(5).trim();
      }
    }
  }

  private onConnClosed(state: PageConnState): void {
    state.closed = true;
    if (!state.isSse) {
      return;
    }
    state.isSse = false;
    const remain: PhoneClient[] = [];
    for (const c of this.phoneClients) {
      if (c.state === state) {
        continue;
      }
      remain.push(c);
    }
    if (remain.length !== this.phoneClients.length) {
      this.phoneClients = remain;
      this.notifyClients();
    }
  }

  /* ------------------------- 路由 ------------------------- */

  private route(state: PageConnState): void {
    if (state.method === 'POST') {
      if (state.path === '/api/cmd') {
        this.serveCmd(state);
        return;
      }
      this.respondSimple(state, 405, 'text/plain; charset=utf-8', 'Method Not Allowed');
      return;
    }
    if (state.method !== 'GET' && state.method !== 'HEAD') {
      this.respondSimple(state, 405, 'text/plain; charset=utf-8', 'Method Not Allowed');
      return;
    }
    let path: string = state.path;
    if (path === '/' || path === '/index.html') {
      // 与桌面版「扫码即到页面」对齐：根路径直接落 AI 页面（配对码在 query 时先兑换）
      path = AI_PAGE_PATH;
    }
    if (path === AI_PAGE_PATH) {
      if (queryParam(state.query, 'pair').length > 0) {
        this.pairPage(state);
        return;
      }
      this.serveAiPageChecked(state);
      return;
    }
    if (path === '/api/state') {
      this.serveState(state);
      return;
    }
    if (path === '/api/events') {
      this.serveEvents(state);
      return;
    }
    this.serveStatic(state, path);
  }

  /* ------------------- 配对 / 鉴权 ------------------- */

  private checkPairCode(code: string): boolean {
    if (this.pairCode.length === 0 || Date.now() > this.pairExpiresAt) {
      return false;
    }
    return code.length > 0 && code === this.pairCode;
  }

  private checkToken(state: PageConnState): boolean {
    // 只认 Cookie；URL 里的 pair 只用于一次性兑换，不当 API 凭据
    for (const part of state.cookie.split(';')) {
      const idx: number = part.indexOf('=');
      if (idx < 0) {
        continue;
      }
      const name: string = part.substring(0, idx).trim();
      const value: string = part.substring(idx + 1).trim();
      if (name === COOKIE_NAME && value.length > 0 && value === this.token) {
        return true;
      }
    }
    return false;
  }

  private hasClientSlot(): boolean {
    return this.maxClients === 0 || this.phoneClients.length < this.maxClients;
  }

  private authAllowed(): boolean {
    const now: number = Date.now();
    if (this.authWindowStart + AUTH_RATE_WINDOW_MS < now) {
      this.authWindowStart = now;
      this.authCount = 0;
    }
    this.authCount += 1;
    return this.authCount <= AUTH_RATE_MAX;
  }

  private cmdAllowed(): boolean {
    const now: number = Date.now();
    if (this.cmdWindowStart + CMD_RATE_WINDOW_MS < now) {
      this.cmdWindowStart = now;
      this.cmdCount = 0;
    }
    this.cmdCount += 1;
    return this.cmdCount <= CMD_RATE_MAX;
  }

  /** 配对：校验配对码与名额 → 下发会话 Cookie → 直接返回注入快照的页面 */
  private pairPage(state: PageConnState): void {
    const code: string = queryParam(state.query, 'pair');
    if (!this.checkPairCode(code) || !this.authAllowed()) {
      this.respondSimple(state, 403, 'text/plain; charset=utf-8',
        '配对码无效或已过期，请在平板端重新打开「手机编程」二维码扫码。');
      return;
    }
    if (!this.hasClientSlot()) {
      this.respondSimple(state, 403, 'text/plain; charset=utf-8',
        '已达最大连接数，请断开已连接的设备，或在平板端调大上限。');
      return;
    }
    /* 配对与页面同响应：部分手机浏览器对 303 重定向链上的 Set-Cookie
       处理不可靠（兑换后跟随时不带 Cookie，直接落到 403），一次请求
       即完成配对并看到镜像，不依赖重定向时序。配对码在有效期内可重复
       兑换（与桌面版一致），过期后重新打开弹层换新。 */
    const grant: string = this.sessionCookieHeader() + 'Referrer-Policy: no-referrer\r\n';
    this.serveAiPage(state, grant);
  }

  /** 会话 Cookie 响应头（HttpOnly；页面子请求同源自动携带） */
  private sessionCookieHeader(): string {
    return `Set-Cookie: ${COOKIE_NAME}=${this.token}; Path=/; HttpOnly\r\n`;
  }

  /** 持 Cookie 的常规页面访问：续签会话后伺服页面 */
  private serveAiPageChecked(state: PageConnState): void {
    if (!this.checkToken(state) || !this.authAllowed()) {
      this.respondSimple(state, 403, 'text/plain; charset=utf-8',
        '未配对或会话已过期，请重新扫码。');
      return;
    }
    const renew: string = this.sessionCookieHeader() + 'Referrer-Policy: no-referrer\r\n';
    this.serveAiPage(state, renew);
  }

  /** 主页面：AI 页面本体 + 剥离鸿蒙桥 + 内联首屏快照（手机端 remote-bridge 据此激活） */
  private async serveAiPage(state: PageConnState, extra: string): Promise<void> {
    // 首屏快照优先用页面推送攒下的缓存；缓存未就绪才走拉取兜底链
    const cached: string = this.cachedSnapshot();
    const snap: string = cached.length > 0 ? cached : await this.getSnapshot(false);
    const boot: string = (snap.length > 0 && snap !== 'null') ? inlineSafeJson(snap) : '{}';
    if (this.context === null) {
      this.respondSimple(state, 500, 'text/plain; charset=utf-8', 'Server Not Ready');
      return;
    }
    this.context.resourceManager.getRawFileContent(RAWFILE_ROOT + AI_PAGE_PATH).then((data: Uint8Array) => {
      let html: string = textDecode(data);
      // 手机端没有原生桥：鸿蒙 shim 与 harmony-bridge 都必须剥离，
      // preload 由页面自带的 remote-bridge.js 提供远程替身
      const lines: string[] = html.split('\n');
      const kept: string[] = [];
      for (const line of lines) {
        if (line.indexOf('harmony-bridge.js') >= 0 || line.indexOf('shims/ai-assistant.js') >= 0) {
          continue;
        }
        kept.push(line);
      }
      html = kept.join('\n');
      // 远程桥之前内联首屏快照：主脚本同步初始化即可拿到完整会话，不闪空界面
      const inject: string = '<link rel="icon" href="data:,">' +
        '<script>window.__NEOWARP_REMOTE_BOOT__=' + boot + ';</script>\n';
      const anchor: string = '<script src="remote-bridge.js"></script>';
      if (html.indexOf(anchor) >= 0) {
        html = html.replace(anchor, inject + anchor);
      } else {
        html = html.replace('</head>', inject + '</head>');
      }
      // extra 由调用方携带（配对授予 / 会话续签），这里直接应答
      this.respondBytes(state, 200, 'text/html; charset=utf-8', textEncode(html), extra);
    }).catch((_e: BusinessError) => {
      this.respondSimple(state, 404, 'text/plain; charset=utf-8', 'Not Found');
    });
  }

  private async serveState(state: PageConnState): Promise<void> {
    if (!this.checkToken(state) || !this.authAllowed()) {
      this.respondSimple(state, 403, 'application/json; charset=utf-8', '{"ok":false,"error":"forbidden"}');
      return;
    }
    const cached: string = this.cachedSnapshot();
    const snap: string = cached.length > 0 ? cached : await this.getSnapshot(false);
    const body: string = (snap.length > 0 && snap !== 'null')
      ? snap
      : '{"messages":[],"loading":false,"theme":"light"}';
    this.respondBytes(state, 200, 'application/json; charset=utf-8', textEncode(body), '');
  }

  /** SSE 事件流：接入即补发快照，之后由 AI 页面推送驱动 */
  private serveEvents(state: PageConnState): void {
    if (!this.checkToken(state) || !this.authAllowed()) {
      this.respondSimple(state, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    // 持旧 Cookie 的设备不重扫也可能回来，这里同样要过名额闸门；
    // 拒绝后手机端每 2.5s 自动重试，空出名额即可接上
    if (!this.hasClientSlot()) {
      this.respondSimple(state, 429, 'text/plain; charset=utf-8', 'Device limit reached');
      return;
    }
    state.isSse = true;
    // 先把 HTTP 响应头放进串行写链，再注册客户端做广播：
    // 顺序颠倒会让浏览器先收到 event: clients 字节流而非 HTTP 状态行，直接解析失败断开
    const head: string = 'HTTP/1.1 200 OK\r\n' +
      'Content-Type: text/event-stream\r\n' +
      'Cache-Control: no-cache\r\n' +
      'Connection: keep-alive\r\n' +
      'X-Accel-Buffering: no\r\n' +
      'X-Content-Type-Options: nosniff\r\n\r\n' +
      'retry: 2500\n\n';
    this.enqueueSend(state, head);
    const client: PhoneClient = new PhoneClient(state);
    this.phoneClients.push(client);
    this.notifyClients();
    // 新设备接入：补发完整快照（与桌面版一致的 snapshot 事件）。缓存优先，
    // 未就绪才走原生拉取兜底链
    const cached: string = this.cachedSnapshot();
    if (cached.length > 0) {
      this.enqueueSend(state, 'event: snapshot\ndata: ' + cached + '\n\n');
      return;
    }
    this.getSnapshot(false).then((snap: string) => {
      if (!state.closed && snap.length > 0 && snap !== 'null') {
        this.enqueueSend(state, 'event: snapshot\ndata: ' + snap + '\n\n');
      }
    });
  }

  /** 手机命令：白名单规整后入队即受理（执行在页面轮询侧，见 pollPendingCommands） */
  private serveCmd(state: PageConnState): void {
    if (!this.checkToken(state)) {
      this.respondSimple(state, 403, 'application/json; charset=utf-8', '{"ok":false,"error":"forbidden"}');
      return;
    }
    // CSRF 纵深：浏览器才会带 Origin，若带了就必须同源
    if (state.origin.length > 0 && !this.sameOrigin(state.origin, state.host)) {
      this.respondSimple(state, 403, 'application/json; charset=utf-8',
        '{"ok":false,"error":"cross-origin request rejected"}');
      return;
    }
    if (!this.cmdAllowed()) {
      this.respondSimple(state, 429, 'application/json; charset=utf-8',
        '{"ok":false,"error":"请求过于频繁，请稍后再试"}');
      return;
    }
    const payload: string = this.sanitizeCommand(state.body);
    if (payload.length === 0) {
      this.respondBytes(state, 200, 'application/json; charset=utf-8',
        textEncode('{"ok":false,"error":"不支持的操作"}'), '');
      return;
    }
    // 入队即受理：socket 回调线程执行页面 JS 违反华为 UI 线程约束
    // （跨线程取值会静默返回空，表现为「平板端 AI 窗口未就绪」），
    // 页面轮询取件在自身上下文执行；失败经 toast 事件回显手机端
    this.cmdSeq++;
    this.pendingCmds.push(new PendingCommand(this.cmdSeq, payload, Date.now()));
    if (this.pendingCmds.length > CMD_QUEUE_MAX) {
      this.pendingCmds.shift();
    }
    this.respondBytes(state, 200, 'application/json; charset=utf-8',
      textEncode('{"ok":true,"accepted":true}'), '');
  }

  /** 页面轮询取件：丢弃超时命令后整批返回并清空队列（不重复执行） */
  pollPendingCommands(): string {
    const now: number = Date.now();
    const fresh: PendingCommand[] = [];
    for (const c of this.pendingCmds) {
      if (now - c.createdAt <= CMD_QUEUE_TTL_MS) {
        fresh.push(c);
      }
    }
    this.pendingCmds = [];
    let out: string = '[';
    for (let i = 0; i < fresh.length; i++) {
      out += `${i > 0 ? ',' : ''}{"id":${fresh[i].id},"payload":${fresh[i].payload}}`;
    }
    out += ']';
    return out;
  }

  /** 页面回报执行结果：失败转 toast 事件回显手机端 */
  completeCommand(ok: boolean, error: string): void {
    if (!ok && error.length > 0) {
      this.pushEvent('toast', JSON.stringify({ 'message': error, 'type': 'error' }));
    }
  }

  /** Origin 与 Host 同源判定（只比 host 部分） */
  private sameOrigin(origin: string, host: string): boolean {
    const start: number = origin.indexOf('://');
    if (start < 0 || host.length === 0) {
      return false;
    }
    const rest: string = origin.substring(start + 3);
    const slash: number = rest.indexOf('/');
    const originHost: string = slash >= 0 ? rest.substring(0, slash) : rest;
    return originHost === host;
  }

  /**
   * 校验并规整手机命令（与桌面版 sanitizeCommand 同一集合与形状）：
   * 只保留白名单字段，剔除其余一切。返回规整后的 JSON 文本，空串表示拒绝。
   */
  private sanitizeCommand(bodyJson: string): string {
    if (bodyJson.length === 0 || bodyJson.length > CMD_BODY_LIMIT) {
      return '';
    }
    let raw: Record<string, Object>;
    try {
      raw = JSON.parse(bodyJson) as Record<string, Object>;
    } catch (_e) {
      return '';
    }
    const cmdRaw: Object | undefined = raw['cmd'];
    const cmd: string = typeof cmdRaw === 'string' ? cmdRaw as string : '';
    if (KNOWN_COMMANDS.indexOf(cmd) < 0) {
      return '';
    }
    const out: Record<string, Object> = { 'cmd': cmd };
    if (cmd === 'send') {
      const textRaw: Object | undefined = raw['text'];
      const text: string = typeof textRaw === 'string' ? textRaw as string : '';
      if (text.length > 256 * 1024) {
        return '';
      }
      if (text.length > 0) {
        out['text'] = text;
      }
      const imagesRaw: Object | undefined = raw['images'];
      if (Array.isArray(imagesRaw)) {
        const list: Object[] = imagesRaw as Object[];
        if (list.length > 8) {
          return '';
        }
        const images: string[] = [];
        for (const item of list) {
          if (typeof item === 'string') {
            const s: string = item as string;
            if (s.startsWith('data:image/') && s.length <= 6 * 1024 * 1024) {
              images.push(s);
            }
          }
        }
        if (images.length > 0) {
          out['images'] = images;
        }
      }
    } else if (cmd === 'selectChat' || cmd === 'deleteChat') {
      const idRaw: Object | undefined = raw['id'];
      const id: string = typeof idRaw === 'string' ? idRaw as string : '';
      if (id.length === 0 || id.length > 128) {
        return '';
      }
      out['id'] = id;
    } else if (cmd === 'selectModel') {
      const index: number = Number(raw['index']);
      if (!isFinite(index) || index < 0 || index > 999 || Math.floor(index) !== index) {
        return '';
      }
      out['index'] = index;
    } else if (cmd === 'setThinking') {
      const levelRaw: Object | undefined = raw['level'];
      const level: string = typeof levelRaw === 'string' ? levelRaw as string : '';
      if (level.length === 0 || level.length > 32) {
        return '';
      }
      out['level'] = level;
    } else if (cmd === 'answerQuestion') {
      const answerRaw: Object | undefined = raw['answer'];
      const answer: string = typeof answerRaw === 'string' ? answerRaw as string : '';
      if (answer.length === 0 || answer.length > 4096) {
        return '';
      }
      out['answer'] = answer;
      if (raw['isCustom'] === true) {
        out['isCustom'] = true;
      }
    } else if (cmd === 'applyProject') {
      const pjRaw: Object | undefined = raw['projectJSON'];
      const pj: string = typeof pjRaw === 'string' ? pjRaw as string : '';
      if (pj.length === 0 || pj.length > CMD_BODY_LIMIT) {
        return '';
      }
      out['projectJSON'] = pj;
    }
    // abort / newChat / undoChanges / clearChat / ping 无参数
    return JSON.stringify(out);
  }

  /** 静态资源：rawfile 白名单目录内伺服，同样要求会话 Cookie */
  private serveStatic(state: PageConnState, path: string): void {
    if (!this.checkToken(state)) {
      this.respondSimple(state, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    if (path.length === 0 || path.charAt(0) !== '/' || path.indexOf('..') >= 0) {
      this.respondSimple(state, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    if (this.context === null) {
      this.respondSimple(state, 500, 'text/plain; charset=utf-8', 'Server Not Ready');
      return;
    }
    this.context.resourceManager.getRawFileContent(RAWFILE_ROOT + path).then((data: Uint8Array) => {
      this.respondBytes(state, 200, mimeOf(path), data, '');
    }).catch((_e: BusinessError) => {
      this.respondSimple(state, 404, 'text/plain; charset=utf-8', 'Not Found');
    });
  }

  /* ------------------------- 推送 ------------------------- */

  /** 向所有已配对手机广播 SSE 事件；写失败由串行链统一清理连接 */
  private broadcast(kind: string, dataJson: string): void {
    if (this.phoneClients.length === 0) {
      return;
    }
    const frame: string = `event: ${kind}\ndata: ${dataJson}\n\n`;
    for (const c of this.phoneClients.slice()) {
      this.enqueueSend(c.state, frame);
    }
  }

  /** 设备数变化：SSE 广播 clients 事件 + 通知 AI 页面刷新弹层状态 */
  private notifyClients(): void {
    const n: number = this.phoneClients.length;
    this.broadcast('clients', `{"count":${n}}`);
    WindowBus.get().sendTo('ai-assistant',
      'window.__nwPhoneClients&&window.__nwPhoneClients(' + n + ')');
  }

  /* ------------------------- 应答 ------------------------- */

  /** 单连接串行写：保证响应头先于一切帧、多帧之间字节不交错、关闭后不再写 */
  private enqueueSend(state: PageConnState, text: string): void {
    this.enqueueBytes(state, textEncode(text), false);
  }

  private enqueueBytes(state: PageConnState, payload: Uint8Array, closeAfter: boolean): void {
    if (state.closed) {
      return;
    }
    state.sendChain = state.sendChain.then((): Promise<void> => {
      if (state.closed) {
        return Promise.resolve();
      }
      return state.conn.send({ data: payload.buffer as ArrayBuffer }).then((): Promise<void> => {
        if (closeAfter) {
          state.closed = true;
          return state.conn.close().catch(() => {
            // 关闭失败交给对端超时
          });
        }
        return Promise.resolve();
      });
    }).catch((_e: BusinessError) => {
      // 写失败（对端断开等）：关闭并清理该连接
      this.onConnClosed(state);
      state.conn.close().catch(() => {
        // 忽略
      });
    });
  }

  private respondSimple(state: PageConnState, code: number, mime: string, text: string): void {
    this.respondBytes(state, code, mime, textEncode(text), '');
  }

  private respondBytes(state: PageConnState, code: number, mime: string, body: Uint8Array, extra: string): void {
    if (state.closed) {
      return;
    }
    const reason: string = code === 200 ? 'OK'
      : code === 303 ? 'See Other'
        : code === 400 ? 'Bad Request'
          : code === 403 ? 'Forbidden'
            : code === 404 ? 'Not Found'
              : code === 405 ? 'Method Not Allowed'
                : code === 413 ? 'Payload Too Large'
                  : code === 429 ? 'Too Many Requests'
                    : code === 431 ? 'Request Header Fields Too Large'
                      : 'Internal Server Error';
    const head: string = `HTTP/1.1 ${code} ${reason}\r\n` +
      `Content-Type: ${mime}\r\n` +
      `Content-Length: ${body.length}\r\n` +
      'Cache-Control: no-cache\r\n' +
      'X-Content-Type-Options: nosniff\r\n' +
      `${extra}` +
      `Connection: close\r\n\r\n`;
    const headBytes: Uint8Array = textEncode(head);
    const payload: Uint8Array = new Uint8Array(headBytes.length + body.length);
    payload.set(headBytes, 0);
    payload.set(body, headBytes.length);
    // 经串行写链发送完成后关闭连接（与接续服务器同一处理）
    this.enqueueBytes(state, payload, true);
  }
}
