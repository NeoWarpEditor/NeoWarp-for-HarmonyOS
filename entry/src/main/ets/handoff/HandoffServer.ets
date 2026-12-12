/**
 * HandoffServer —— 多设备协同「接续」服务器（协议 v1）
 *
 * 复刻 NeoWarp 桌面版 src-main/handoff-server.js 的 HTTP 协议（手机版适配方案），
 * 用 ArkTS socket.TCPSocketServer 手写 HTTP/1.1 实现。桌面版与 Android 版
 * 手机客户端可直接扫码连接本服务器。
 *
 * 端点（与桌面版逐字节兼容）：
 *   GET    /v1/handoff | /v1/handoff/info   会话信息
 *   GET    /v1/handoff/ping                 心跳
 *   POST   /v1/handoff/offers               发起接续（receive）
 *   GET    /v1/handoff/offers/<id>          查询确认状态与已收字节（receive）
 *   PUT    /v1/handoff/offers/<id>/file     上传文件，Content-Range 续传（receive）
 *   DELETE /v1/handoff/offers/<id>          取消接续（receive）
 *   GET/HEAD /v1/handoff/project            下载项目，Range 续传（send）
 *
 * 安全模型（与桌面版一致）：
 *   - 二维码 URL 带一次性会话令牌（32 字节 base64url），10 分钟过期，常数时间比较
 *   - 只接受私网来源，公网一律 403
 *   - 接收必须经过确认框；被拒绝设备 60s 冷却
 *   - 上传不设体积上限（仅受设备可用磁盘约束），文件名清洗防路径穿越
 *   - 收尾强制 SHA-256 校验，不符不落盘
 */

import { socket } from '@kit.NetworkKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';

// ── 协议常量（与桌面版 handoff-server.js 一致） ────────────────────────────

const PROTOCOL_VERSION: number = 1;
const API_PREFIX: string = '/v1/handoff';
const TOKEN_PARAM: string = 'token';

const SESSION_TTL_MS: number = 10 * 60 * 1000;
const OFFER_TTL_MS: number = 2 * 60 * 1000;
const UPLOAD_TTL_MS: number = 30 * 60 * 1000;
const OFFER_IDLE_MS: number = 2 * 60 * 1000;
// 鸿蒙版不设上传体积上限（桌面版限 sb3 512MB / js 16MB）。
// 取 Number.MAX_SAFE_INTEGER 作为事实上的无限制值：任何真实文件都不会超过，
// 同时保留 kindMaxBytes() 调用点与原协议结构，避免大面积改动引入回归。
const MAX_SCRATCH_BYTES: number = Number.MAX_SAFE_INTEGER;
const MAX_EXTENSION_BYTES: number = Number.MAX_SAFE_INTEGER;
const PROGRESS_INTERVAL_MS: number = 200;
const AUTH_RATE_LIMIT_MAX: number = 30;
const AUTH_RATE_LIMIT_WINDOW: number = 10 * 1000;
const OFFER_RATE_LIMIT_MAX: number = 12;
const OFFER_RATE_LIMIT_WINDOW: number = 60 * 1000;
const DENY_COOLDOWN_MS: number = 60 * 1000;
const MAX_HEAD_BYTES: number = 32 * 1024;
const MAX_JSON_BODY: number = 64 * 1024;
const UPLOAD_CHUNK_SEEK: number = 512 * 1024;
const CONNECTION_TTL_MS: number = 15 * 60 * 1000;

const KIND_SCRATCH: string = 'scratch';
const KIND_EXTENSION: string = 'extension';

// ── 类型 ──────────────────────────────────────────────────────────────────

export interface HandoffProjectInfo {
  name: string;
  kind: string;
}

export interface HandoffOfferView {
  id: string;
  fileName: string;
  kind: string;
  sizeBytes: number;
  peer: string;
}

export interface HandoffServerCallbacks {
  decideOffer: (offer: HandoffOfferView) => Promise<boolean>;
  decideDownload: (peer: string, projectName: string) => Promise<boolean>;
  onStatus: (eventJson: string) => void;
  onFileSaved: (filePath: string, fileName: string, kind: string) => void;
}

export interface HandoffServerOptions {
  mode: string;
  saveDir: string;
  deviceName: string;
  appVersion: string;
  getLanIp: () => string;
  getProjectInfo: () => HandoffProjectInfo | null;
  getProjectPath: () => string;
  callbacks: HandoffServerCallbacks;
}

export interface HandoffStartResult {
  success: boolean;
  port: number;
  urls: string[];
  token: string;
  expiresAt: number;
  error: string;
}

interface RateEntry {
  start: number;
  count: number;
}

interface OfferRecord {
  id: string;
  fileName: string;
  kind: string;
  sizeBytes: number;
  sha256: string;
  receivedBytes: number;
  status: string;
  peer: string;
  createdAt: number;
  decidedAt: number;
  lastActivityAt: number;
  uploading: boolean;
  tempPath: string;
}

interface ParsedRequest {
  method: string;
  pathname: string;
  token: string;
  authorization: string;
  contentRange: string;
  range: string;
  contentLength: number;
  userAgent: string;
  jsonBody: string;
}

interface ConnState {
  conn: socket.TCPSocketConnection;
  ip: string;
  buffer: number[];
  headParsed: boolean;
  req: ParsedRequest | null;
  bodyFileFd: number;
  bodyWritten: number;
  bodyTarget: number;
  receiving: boolean;
  uploadOfferId: string;
  createdAt: number;
  closed: boolean;
  // 异步发送链：socket.send() 返回 Promise，必须等它 resolve 后才能关闭连接，
  // 否则响应体尚未刷到对端 socket 就被 close，安卓 OkHttp 读到 EOF 报
  // "unexpected end of stream"（扫码握手 / 分片回执都可能中招）。
  sendChain: Promise<void>;
}

interface RangeSlice {
  start: number;
  end: number;
  unsatisfiable: boolean;
}

// ── 工具函数 ──────────────────────────────────────────────────────────────

function textEncode(s: string): Uint8Array {
  return new util.TextEncoder().encodeInto(s);
}

function textDecode(b: Uint8Array): string {
  return new util.TextDecoder().decodeToString(b);
}

function sha256HexOfBytes(bytes: Uint8Array): string {
  const md = cryptoFramework.createMd('SHA256');
  md.updateSync({ data: bytes });
  const digest = md.digestSync().data;
  let out: string = '';
  for (let i = 0; i < digest.length; i++) {
    out += digest[i].toString(16).padStart(2, '0');
  }
  return out;
}

/** 常数时间 token 比较：双哈希后逐字节比对 */
function safeEqual(a: string, b: string): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const ha: string = sha256HexOfBytes(textEncode(a));
  const hb: string = sha256HexOfBytes(textEncode(b));
  let diff: number = 0;
  for (let i = 0; i < 64; i++) {
    diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  }
  return diff === 0;
}

const LAN_PATTERNS: RegExp[] = [
  new RegExp('^127\\.'),
  new RegExp('^10\\.'),
  new RegExp('^192\\.168\\.'),
  new RegExp('^172\\.(1[6-9]|2\\d|3[01])\\.'),
  new RegExp('^100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.'),
  new RegExp('^169\\.254\\.')
];

function isLanIp(ip: string): boolean {
  for (const re of LAN_PATTERNS) {
    if (re.test(ip)) return true;
  }
  return false;
}

function isLanPeer(address: string): boolean {
  if (address.length === 0) return false;
  const ip: string = address.startsWith('::ffff:') ? address.substring(7) : address;
  return ip === '::1' || isLanIp(ip);
}

function normalizeIp(address: string): string {
  const ip: string = address.startsWith('::ffff:') ? address.substring(7) : address;
  return ip === '::1' ? '127.0.0.1' : ip;
}

const HEX_SHA256: RegExp = /^[0-9a-f]{64}$/i;
const WINDOWS_RESERVED: RegExp = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;

function kindExt(kind: string): string {
  return kind === KIND_EXTENSION ? '.js' : '.sb3';
}

function kindMaxBytes(kind: string): number {
  return kind === KIND_EXTENSION ? MAX_EXTENSION_BYTES : MAX_SCRATCH_BYTES;
}

/** 复刻桌面版 sanitizeFileName：basename + 非法字符清洗 + 强制扩展名 */
function sanitizeFileName(name: string, kind: string): string {
  const ext: string = kindExt(kind);
  let base: string = String(name || '').replace(/\\/g, '/');
  const slash: number = base.lastIndexOf('/');
  if (slash >= 0) base = base.substring(slash + 1);
  base = base.replace(new RegExp('[\\u0000-\\u001f\\u007f<>:"/\\\\|?*]', 'g'), '');
  base = base.replace(/^\.+/, '').trim();
  if (base.length === 0) base = `handoff${ext}`;
  if (WINDOWS_RESERVED.test(base)) base = `_${base}`;
  const extRe: RegExp = new RegExp(`${ext.replace('.', '\\.')}$`, 'i');
  if (!extRe.test(base)) {
    base = `${base.replace(new RegExp('\\.(sb3|js)$', 'i'), '')}${ext}`;
  }
  if (base.length > 120) {
    base = `${base.substring(0, 120 - ext.length)}${ext}`;
  }
  return base;
}

interface ContentRange {
  start: number;
  end: number;
  total: number;
  hasTotal: boolean;
}

/** 解析 Content-Range: bytes <start>-<end>/<total|*> */
function parseContentRange(header: string): ContentRange | null {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(header || '').trim());
  if (m === null) return null;
  const start: number = Number(m[1]);
  const end: number = Number(m[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  const hasTotal: boolean = m[3] !== '*';
  const total: number = hasTotal ? Number(m[3]) : 0;
  if (hasTotal && !Number.isSafeInteger(total)) return null;
  const cr: ContentRange = { start: start, end: end, total: total, hasTotal: hasTotal };
  return cr;
}

/** 解析 Range: bytes=<start>-<end>（单区间） */
function parseRange(header: string, total: number): RangeSlice | null {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(header || '').trim());
  if (m === null) return null;
  if (m[1] === '' && m[2] === '') return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const suffix: number = Number(m[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  if (start >= total) {
    const bad: RangeSlice = { start: 0, end: 0, unsatisfiable: true };
    return bad;
  }
  if (start > end) return null;
  const ok: RangeSlice = { start: start, end: end, unsatisfiable: false };
  return ok;
}

function base64Url(bytes: Uint8Array): string {
  const b64: string = new util.Base64Helper().encodeToStringSync(bytes);
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function urlEncodeComponent(s: string): string {
  return encodeURIComponent(s);
}

// ── 服务器 ────────────────────────────────────────────────────────────────

export class HandoffServer {
  private opts: HandoffServerOptions;
  private server: socket.TCPSocketServer | null = null;
  private conns: Map<socket.TCPSocketConnection, ConnState> = new Map();
  private offers: Map<string, OfferRecord> = new Map();
  private authHits: Map<string, RateEntry> = new Map();
  private offerHits: Map<string, RateEntry> = new Map();
  private denyCooldowns: Map<string, number> = new Map();
  private approvedDownloadPeers: Set<string> = new Set();
  private connectedPeers: Set<string> = new Set();
  private token: string = '';
  private createdAt: number = 0;
  private expiresAt: number = 0;
  private port: number = 0;
  private stopped: boolean = true;
  private pruneTimer: number = -1;
  private activeOfferId: string = '';
  private progressAt: number = 0;
  private downloadSha256: string = '';
  private downloadSize: number = 0;
  private offerCounter: number = 0;

  constructor(opts: HandoffServerOptions) {
    this.opts = opts;
  }

  isRunning(): boolean {
    return !this.stopped && this.server !== null;
  }

  getPort(): number {
    return this.port;
  }

  getToken(): string {
    return this.token;
  }

  getExpiresAt(): number {
    return this.expiresAt;
  }

  /** 是否有分片正在上传或最近活跃的接续请求（用于阻止传输中途重建会话） */
  hasActiveTransfer(): boolean {
    for (const offer of this.offers.values()) {
      if (offer.uploading ||
          (offer.status === 'approved' && Date.now() - offer.lastActivityAt < OFFER_IDLE_MS)) {
        return true;
      }
    }
    return false;
  }

  getMode(): string {
    return this.opts.mode;
  }

  urls(): string[] {
    if (this.port === 0 || this.token.length === 0) return [];
    const ip: string = this.localLanIp();
    const url: string = `http://${ip}:${this.port}${API_PREFIX}?${TOKEN_PARAM}=${this.token}`;
    return [url];
  }

  /** 本机局域网 IP：与协作模块一致的取法（默认网络的首个 IPv4 私网地址） */
  private localLanIp(): string {
    return this.opts.getLanIp ? this.opts.getLanIp() : '127.0.0.1';
  }

  async start(): Promise<HandoffStartResult> {
    if (this.isRunning()) {
      const again: HandoffStartResult = {
        success: true, port: this.port, urls: this.urls(), token: this.token,
        expiresAt: this.expiresAt, error: ''
      };
      return again;
    }
    this.stopped = false;
    this.token = base64Url(this.randomBytes(32));
    this.createdAt = Date.now();
    this.expiresAt = this.createdAt + SESSION_TTL_MS;
    this.offers.clear();
    this.activeOfferId = '';
    this.denyCooldowns.clear();
    this.approvedDownloadPeers.clear();
    this.connectedPeers.clear();
    this.downloadSha256 = '';
    this.downloadSize = 0;
    try {
      // accessSync 对不存在的路径会抛异常（而非返回 false），因此两种情况都要兜住
      if (!fs.accessSync(this.opts.saveDir)) {
        fs.mkdirSync(this.opts.saveDir, true);
      }
    } catch (_e) {
      try {
        fs.mkdirSync(this.opts.saveDir, true);
      } catch (_ignored) {
        this.stopped = true;
        const noDir: HandoffStartResult = {
          success: false, port: 0, urls: [], token: '', expiresAt: 0,
          error: '无法创建保存目录'
        };
        return noDir;
      }
    }

    // send 模式：启动时对固定文件预计算 SHA-256 与大小（文件在本会话内不变）
    if (this.opts.mode === 'send') {
      const path: string = this.opts.getProjectPath();
      if (path.length === 0) {
        this.stopped = true;
        const none: HandoffStartResult = {
          success: false, port: 0, urls: [], token: '', expiresAt: 0, error: '未选择要发送的文件'
        };
        return none;
      }
      this.downloadSha256 = await this.sha256OfFile(path);
      this.downloadSize = this.fileSizeOf(path);
    }

    const srv: socket.TCPSocketServer = socket.constructTCPSocketServerInstance();
    this.server = srv;
    const state = this;
    srv.on('connect', (conn: socket.TCPSocketConnection) => {
      state.onConnect(conn);
    });
    srv.on('error', (_e: BusinessError) => {
      // listen 失败由 start 的 promise 捕获；运行期错误断开全部连接
    });

    // 端口策略（修复真机「会话启动失败」）：
    //   优先 port=0 让系统分配空闲端口（彻底避开占用/保留端口冲突），
    //   通过 getLocalAddress() 读回实际端口；若该形态不支持 port=0，
    //   再退回 53421~53430 逐个尝试。每次尝试用全新实例，避免失败后状态污染。
    let bound: boolean = false;
    let lastError: string = '无法监听端口';
    const candidates: number[] = [0, 53421, 53422, 53423, 53424, 53425, 53426, 53427, 53428, 53429, 53430];
    for (let i = 0; i < candidates.length && !bound; i++) {
      const candidate: number = candidates[i];
      const attempt: socket.TCPSocketServer = i === 0 ? srv : socket.constructTCPSocketServerInstance();
      if (attempt !== srv) {
        attempt.on('connect', (conn: socket.TCPSocketConnection) => {
          state.onConnect(conn);
        });
        attempt.on('error', (_e: BusinessError) => { /* listen 失败由 promise 捕获 */ });
      }
      const addr: socket.NetAddress = { address: '0.0.0.0', port: candidate };
      try {
        await attempt.listen(addr);
        bound = true;
        this.server = attempt;
        if (candidate === 0) {
          // 系统分配端口：读回真实端口写入二维码 URL
          try {
            const local: socket.NetAddress = await attempt.getLocalAddress();
            const boundPort: number | undefined = local.port;
            this.port = boundPort !== undefined && boundPort > 0 ? boundPort : 0;
          } catch (_e) {
            this.port = 0;
          }
          if (this.port === 0) {
            // 读不到端口无法生成二维码，关闭后退回固定端口重试
            bound = false;
            try { await attempt.close(); } catch (_ignored) { /* no-op */ }
            lastError = '系统未返回监听端口';
          }
        } else {
          this.port = candidate;
        }
      } catch (e) {
        const err = e as BusinessError;
        lastError = candidate === 0
          ? `自动分配端口失败(${err.code})，尝试固定端口`
          : `端口 ${candidate} 绑定失败(${err.code})`;
        if (attempt !== srv) {
          try {
            await attempt.close();
          } catch (_ignored) { /* no-op */ }
        }
      }
    }
    if (!bound) {
      this.stopped = true;
      this.server = null;
      const fail: HandoffStartResult = {
        success: false, port: 0, urls: [], token: '', expiresAt: 0,
        error: lastError + '；请确认设备已连接 Wi-Fi 且其他应用未占用局域网端口'
      };
      return fail;
    }

    this.startPrune();
    const ok: HandoffStartResult = {
      success: true, port: this.port, urls: this.urls(), token: this.token,
      expiresAt: this.expiresAt, error: ''
    };
    return ok;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.token = '';
    this.expiresAt = 0;
    this.port = 0;
    if (this.pruneTimer >= 0) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = -1;
    }
    for (const state of this.conns.values()) {
      this.closeConn(state);
    }
    this.conns.clear();
    this.offers.clear();
    this.activeOfferId = '';
    this.cleanupTempFiles();
    const srv = this.server;
    this.server = null;
    if (srv !== null) {
      try {
        await srv.close();
      } catch (_e) { /* 已关闭 */ }
    }
  }

  private randomBytes(n: number): Uint8Array {
    const out = new Uint8Array(n);
    // util.generateRandomBinaryUUID 不可控长度，改用 cryptoFramework 随机字节
    const rng = cryptoFramework.createRandom();
    const blob: cryptoFramework.DataBlob = rng.generateRandomSync(n);
    for (let i = 0; i < n; i++) {
      out[i] = blob.data[i];
    }
    return out;
  }

  private cleanupTempFiles(): void {
    for (const offer of this.offers.values()) {
      if (offer.tempPath.length > 0) {
        try {
          fs.unlinkSync(offer.tempPath);
        } catch (_e) { /* 已不存在 */ }
      }
    }
  }

  private startPrune(): void {
    const self = this;
    this.pruneTimer = setInterval(() => {
      self.pruneOffers();
    }, 30 * 1000);
  }

  private pruneOffers(): void {
    const now: number = Date.now();
    const expired: OfferRecord[] = [];
    for (const offer of this.offers.values()) {
      if (offer.status === 'pending' && now - offer.createdAt > OFFER_TTL_MS) {
        expired.push(offer);
      } else if (offer.status === 'approved' && !offer.uploading) {
        const idle: number = now - offer.lastActivityAt;
        const total: number = now - offer.decidedAt;
        if (idle > OFFER_IDLE_MS || total > UPLOAD_TTL_MS) {
          expired.push(offer);
        }
      }
    }
    for (const offer of expired) {
      offer.status = 'expired';
      if (offer.tempPath.length > 0) {
        try {
          fs.unlinkSync(offer.tempPath);
        } catch (_e) { /* 已不存在 */ }
        offer.tempPath = '';
      }
      if (this.activeOfferId === offer.id) this.activeOfferId = '';
      this.emit(offer.peer, 'offer-expired', offer);
    }
  }

  private emit(peer: string, type: string, offer: OfferRecord | null): void {
    const payload: Record<string, Object> = {
      'type': type,
      'peer': peer,
      'offerId': offer !== null ? offer.id : '',
      'fileName': offer !== null ? offer.fileName : '',
      'kind': offer !== null ? offer.kind : '',
      'sizeBytes': offer !== null ? offer.sizeBytes : 0,
      'receivedBytes': offer !== null ? offer.receivedBytes : 0,
      'status': offer !== null ? offer.status : ''
    };
    this.opts.callbacks.onStatus(JSON.stringify(payload));
  }

  private emitProgress(direction: string, offer: OfferRecord, finished: boolean): void {
    const now: number = Date.now();
    if (!finished && now - this.progressAt < PROGRESS_INTERVAL_MS) return;
    this.progressAt = now;
    const payload: Record<string, Object> = {
      'type': 'transfer-progress',
      'direction': direction,
      'offerId': offer.id,
      'fileName': offer.fileName,
      'kind': offer.kind,
      'currentBytes': offer.receivedBytes,
      'totalBytes': offer.sizeBytes
    };
    this.opts.callbacks.onStatus(JSON.stringify(payload));
  }

  // ── 连接与 HTTP 解析 ────────────────────────────────────────────────────

  private onConnect(conn: socket.TCPSocketConnection): void {
    const state = this;
    const info: ConnState = {
      conn: conn,
      ip: '0.0.0.0',
      buffer: [],
      headParsed: false,
      req: null,
      bodyFileFd: -1,
      bodyWritten: 0,
      bodyTarget: 0,
      receiving: false,
      uploadOfferId: '',
      createdAt: Date.now(),
      closed: false,
      sendChain: Promise.resolve()
    };
    this.conns.set(conn, info);
    conn.on('message', (value: socket.SocketMessageInfo) => {
      info.ip = normalizeIp(value.remoteInfo.address);
      state.onData(info, new Uint8Array(value.message));
    });
    conn.on('close', () => {
      state.abandonConn(info);
    });
    conn.on('error', () => {
      state.abandonConn(info);
    });
  }

  private abandonConn(info: ConnState): void {
    if (info.closed) return;
    info.closed = true;
    if (info.bodyFileFd >= 0) {
      try {
        fs.closeSync(info.bodyFileFd);
      } catch (_e) { /* 已关闭 */ }
      info.bodyFileFd = -1;
    }
    this.conns.delete(info.conn);
    // 上传中断：保留已收字节，等待客户端续传
    if (info.uploadOfferId.length > 0) {
      const offer = this.offers.get(info.uploadOfferId);
      if (offer) {
        offer.uploading = false;
        offer.lastActivityAt = Date.now();
        const payload: Record<string, Object> = {
          'type': 'transfer-interrupted',
          'direction': 'upload',
          'offerId': offer.id,
          'fileName': offer.fileName,
          'currentBytes': offer.receivedBytes,
          'totalBytes': offer.sizeBytes
        };
        this.opts.callbacks.onStatus(JSON.stringify(payload));
      }
    }
  }

  private closeConn(info: ConnState): void {
    if (info.closed) return;
    info.closed = true;
    if (info.bodyFileFd >= 0) {
      try {
        fs.closeSync(info.bodyFileFd);
      } catch (_e) { /* 已关闭 */ }
      info.bodyFileFd = -1;
    }
    this.conns.delete(info.conn);
    // 【修复 unexpected end of stream】socket.send() 是异步 Promise。旧实现
    // respond() 发出 send 后立即同步 close()，响应尚未刷到对端 socket 就被关闭，
    // 安卓 OkHttp 读到 EOF → "unexpected end of stream"（扫码握手/分片回执都可能中招）。
    // 这里等待发送链清空再真正关闭连接；同步标记已置位，重入会被上面的守卫挡住。
    const chain: Promise<void> = info.sendChain;
    chain.then((): Promise<void> => {
      return info.conn.close();
    }).catch((_e: Object) => { /* 连接可能已被动断开 */ });
  }

  private onData(info: ConnState, chunk: Uint8Array): void {
    if (info.closed || this.stopped) {
      this.closeConn(info);
      return;
    }
    if (Date.now() - info.createdAt > CONNECTION_TTL_MS) {
      this.closeConn(info);
      return;
    }
    if (!info.headParsed) {
      for (let i = 0; i < chunk.length; i++) {
        info.buffer.push(chunk[i]);
      }
      const head: string = textDecode(new Uint8Array(info.buffer));
      const sep: number = head.indexOf('\r\n\r\n');
      if (sep < 0) {
        if (info.buffer.length > MAX_HEAD_BYTES) {
          this.respondError(info, 431, 'headers_too_large', '请求头过大');
          this.closeConn(info);
        }
        return;
      }
      const rest: number = info.buffer.length - (sep + 4);
      const bodyChunk: Uint8Array = new Uint8Array(rest);
      for (let i = 0; i < rest; i++) {
        bodyChunk[i] = info.buffer[sep + 4 + i];
      }
      info.buffer = [];
      const parseOk: boolean = this.parseHead(info, head.substring(0, sep));
      if (!parseOk) {
        this.closeConn(info);
        return;
      }
      // 【修复：请求体过大】PUT 上传时，TCP 首包通常同时带来 header 和一部分文件 body。
      // 旧逻辑在 parseHead 后直接 onBody()，但此时 receiving 仍为 false（要到 finishRequest
      // → handleUpload 才置 true），这段文件 body 被误当成 JSON body，触发 MAX_JSON_BODY
      // (64KB) 的 413「请求体过大」，导致稍大的文件（实测 ~1.2MB）上传失败。
      // 这里在解析完 header 后立刻识别上传请求并完成 handleUpload（含 token 校验、offer
      // 校验、打开临时文件、置 receiving=true），使随后的 body 走流式写盘，不受 64KB 限制。
      const req: ParsedRequest | null = info.req;
      if (req !== null && req.method === 'PUT' && req.pathname.endsWith('/file')) {
        if (!this.checkToken(req)) {
          this.respondError(info, 401, 'unauthorized', '令牌无效');
          this.closeConn(info);
          return;
        }
        const um = /^\/v1\/handoff\/offers\/([A-Za-z0-9_-]{1,64})\/file$/.exec(req.pathname);
        if (um !== null) {
          this.handleUpload(info, req, um[1]);
          // handleUpload 失败会关闭连接并置 receiving=false；只有成功进入流式接收才继续喂 body
          if (!info.receiving) return;
        }
      }
      if (chunk.length === 0 && bodyChunk.length === 0) return;
      this.onBody(info, bodyChunk);
      return;
    }
    this.onBody(info, chunk);
  }

  private parseHead(info: ConnState, head: string): boolean {
    const lines: string[] = head.split('\r\n');
    const requestLine: string = lines.length > 0 ? lines[0] : '';
    const parts: string[] = requestLine.split(' ');
    if (parts.length < 3) {
      this.respondError(info, 400, 'invalid_request', '无效请求');
      return false;
    }
    const req: ParsedRequest = {
      method: parts[0].toUpperCase(),
      pathname: '/',
      token: '',
      authorization: '',
      contentRange: '',
      range: '',
      contentLength: 0,
      userAgent: '',
      jsonBody: ''
    };
    let target: string = parts[1];
    const q: number = target.indexOf('?');
    if (q >= 0) {
      const query: string = target.substring(q + 1);
      target = target.substring(0, q);
      const pairs: string[] = query.split('&');
      for (const pair of pairs) {
        const kv: string[] = pair.split('=');
        if (kv.length === 2 && kv[0] === TOKEN_PARAM) {
          req.token = decodeURIComponent(kv[1]);
        }
      }
    }
    req.pathname = target.length > 1 ? target.replace(/\/+$/, '') : target;
    for (let i = 1; i < lines.length; i++) {
      const line: string = lines[i];
      const colon: number = line.indexOf(':');
      if (colon <= 0) continue;
      const key: string = line.substring(0, colon).trim().toLowerCase();
      const val: string = line.substring(colon + 1).trim();
      if (key === 'authorization') req.authorization = val;
      else if (key === 'x-handoff-token') req.token = val;
      else if (key === 'content-range') req.contentRange = val;
      else if (key === 'range') req.range = val;
      else if (key === 'content-length') req.contentLength = Number(val) || 0;
      else if (key === 'user-agent') req.userAgent = val.substring(0, 200);
    }
    info.req = req;
    info.headParsed = true;
    info.bodyTarget = req.contentLength;
    return true;
  }

  private onBody(info: ConnState, chunk: Uint8Array): void {
    const req = info.req;
    if (req === null) return;
    const isUpload: boolean = info.receiving;
    if (!isUpload && info.bodyTarget > 0) {
      // 内存 body（JSON）
      if (info.buffer.length + chunk.length > MAX_JSON_BODY) {
        this.respondError(info, 413, 'too_large', '请求体过大');
        this.closeConn(info);
        return;
      }
      for (let i = 0; i < chunk.length; i++) {
        info.buffer.push(chunk[i]);
      }
      if (info.buffer.length < info.bodyTarget) return;
      req.jsonBody = textDecode(new Uint8Array(info.buffer));
      info.buffer = [];
      this.finishRequest(info);
      return;
    }
    if (isUpload) {
      // 流式写文件（PUT file）
      const remaining: number = info.bodyTarget - info.bodyWritten;
      const take: number = Math.min(chunk.length, remaining);
      if (take > 0) {
        const slice: Uint8Array = chunk.subarray(0, take);
        try {
          fs.writeSync(info.bodyFileFd, slice.buffer.slice(slice.byteOffset,
            slice.byteOffset + take) as ArrayBuffer, { offset: info.bodyWritten, length: take });
        } catch (_e) {
          this.respondError(info, 500, 'internal', '写入临时文件失败');
          this.closeConn(info);
          return;
        }
        info.bodyWritten += take;
        const offer = this.offers.get(info.uploadOfferId);
        if (offer) {
          offer.receivedBytes = info.bodyWritten;
          offer.lastActivityAt = Date.now();
          // 传输进行中滑动续期会话，避免大文件慢传超过固定 TTL 后被 401 打断。
          this.expiresAt = Math.max(this.expiresAt, Date.now() + SESSION_TTL_MS);
          this.emitProgress('upload', offer, info.bodyWritten >= offer.sizeBytes);
        }
      }
      if (info.bodyWritten >= info.bodyTarget) {
        info.receiving = false;
        const id: string = info.uploadOfferId;
        info.uploadOfferId = '';
        this.finishUpload(info, id);
      }
      return;
    }
    // 无 body 请求
    this.finishRequest(info);
  }

  // ── 请求分派 ────────────────────────────────────────────────────────────

  private finishRequest(info: ConnState): void {
    const req = info.req;
    if (req === null) return;
    if (!isLanPeer(info.ip)) {
      this.respondError(info, 403, 'forbidden', '只允许局域网设备访问');
      this.closeConn(info);
      return;
    }
    if (req.method === 'OPTIONS') {
      this.respond(info, 204, 'text/plain; charset=utf-8', new Uint8Array(0), true);
      this.closeConn(info);
      return;
    }
    if (!this.checkToken(req)) {
      if (!this.rateHit(this.authHits, info.ip, AUTH_RATE_LIMIT_MAX, AUTH_RATE_LIMIT_WINDOW)) {
        this.respondError(info, 429, 'rate_limited', '尝试过于频繁，请重新扫码');
      } else if (this.token.length === 0 || Date.now() > this.expiresAt) {
        this.respondError(info, 401, 'session_expired', '接续会话已过期，请在本机刷新二维码');
      } else {
        this.respondError(info, 401, 'unauthorized', '令牌无效');
      }
      this.closeConn(info);
      return;
    }
    this.pruneOffers();
    const pathname: string = req.pathname;
    if (req.method === 'GET' && (pathname === API_PREFIX || pathname === API_PREFIX + '/')) {
      this.respondSession(info);
      this.closeConn(info);
      return;
    }
    if (req.method === 'GET' && pathname === API_PREFIX + '/info') {
      this.respondSession(info);
      this.closeConn(info);
      return;
    }
    if (req.method === 'GET' && pathname === API_PREFIX + '/ping') {
      const body: Record<string, Object> = {
        'protocolVersion': PROTOCOL_VERSION, 'ok': true,
        'mode': this.opts.mode, 'serverTime': Date.now()
      };
      this.respondJson(info, 200, body);
      this.closeConn(info);
      return;
    }
    if (this.opts.mode === 'receive') {
      this.dispatchReceive(info, req, pathname);
      return;
    }
    if (this.opts.mode === 'send') {
      this.dispatchSend(info, req, pathname);
      return;
    }
    this.respondError(info, 404, 'not_found', '接口不存在');
    this.closeConn(info);
  }

  private dispatchReceive(info: ConnState, req: ParsedRequest, pathname: string): void {
    if (req.method === 'POST' && pathname === API_PREFIX + '/offers') {
      this.handleCreateOffer(info, req);
      return;
    }
    const m = /^\/v1\/handoff\/offers\/([A-Za-z0-9_-]{1,64})$/.exec(pathname);
    if (m !== null && req.method === 'GET') {
      this.handleGetOffer(info, m[1]);
      return;
    }
    if (m !== null && req.method === 'DELETE') {
      this.handleCancelOffer(info, m[1]);
      return;
    }
    const u =
      /^\/v1\/handoff\/offers\/([A-Za-z0-9_-]{1,64})\/file$/.exec(pathname);
    if (u !== null && req.method === 'PUT') {
      // 上传请求已在 onData 解析 header 时提前 handleUpload（置 receiving=true）。
      // 这里仅为兜底：若因极端分包时序走到此处且尚未进入流式接收，再补一次。
      if (!info.receiving) this.handleUpload(info, req, u[1]);
      return;
    }
    this.respondError(info, 404, 'not_found', '接口不存在');
    this.closeConn(info);
  }

  private dispatchSend(info: ConnState, req: ParsedRequest, pathname: string): void {
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === API_PREFIX + '/project') {
      this.handleDownload(info, req);
      return;
    }
    this.respondError(info, 404, 'not_found', '接口不存在');
    this.closeConn(info);
  }

  private checkToken(req: ParsedRequest): boolean {
    if (this.token.length === 0) return false;
    // 【修复：大文件传到一半被会话 10 分钟硬过期打断】
    // 只要当前有分片正在上传（或刚完成、手机仍在轮询确认），就视为会话活跃，
    // 忽略固定 TTL；否则 98MB 文件在慢网下传超 10 分钟后，所有 PUT 被 401 拒绝，
    // 手机端被迫重建会话从头传，表现为「快传完又退回几 MB 重来」。
    let transferActive: boolean = false;
    for (const offer of this.offers.values()) {
      if (offer.uploading ||
          (offer.status === 'approved' && Date.now() - offer.lastActivityAt < OFFER_IDLE_MS)) {
        transferActive = true;
        break;
      }
    }
    if (!transferActive && Date.now() > this.expiresAt) return false;
    let candidate: string = req.token;
    if (candidate.length === 0 && req.authorization.length > 0) {
      const m = /^Bearer\s+(.+)$/i.exec(req.authorization);
      if (m !== null) candidate = m[1].trim();
    }
    return safeEqual(candidate, this.token);
  }

  private rateHit(store: Map<string, RateEntry>, key: string, max: number, windowMs: number): boolean {
    const now: number = Date.now();
    const entry = store.get(key);
    if (!entry || now - entry.start >= windowMs) {
      const fresh: RateEntry = { start: now, count: 1 };
      store.set(key, fresh);
      return true;
    }
    entry.count += 1;
    return entry.count <= max;
  }

  // ── receive：offer 生命周期 ─────────────────────────────────────────────

  private offerViewJson(offer: OfferRecord): Record<string, Object> {
    const view: Record<string, Object> = {
      'id': offer.id,
      'status': offer.status,
      'fileName': offer.fileName,
      'kind': offer.kind,
      'sizeBytes': offer.sizeBytes,
      'sha256': offer.sha256,
      'receivedBytes': offer.receivedBytes
    };
    return view;
  }

  private handleCreateOffer(info: ConnState, req: ParsedRequest): void {
    const peer: string = info.ip;
    if (!this.rateHit(this.offerHits, peer, OFFER_RATE_LIMIT_MAX, OFFER_RATE_LIMIT_WINDOW)) {
      this.respondError(info, 429, 'rate_limited', '请求过于频繁，请稍后再试');
      this.closeConn(info);
      return;
    }
    const cooldownUntil: number = this.denyCooldowns.get(peer) || 0;
    if (Date.now() < cooldownUntil) {
      this.respondError(info, 429, 'cooldown', '上一次接续请求被拒绝，请稍后再试');
      this.closeConn(info);
      return;
    }
    let body: Record<string, string> = {};
    try {
      body = JSON.parse(req.jsonBody) as Record<string, string>;
    } catch (_e) {
      this.respondError(info, 400, 'invalid_json', '请求体不是合法 JSON');
      this.closeConn(info);
      return;
    }
    const kind: string = body['kind'] || '';
    if (kind !== KIND_SCRATCH && kind !== KIND_EXTENSION) {
      this.respondError(info, 400, 'unsupported_kind', '只支持 scratch 或 extension');
      this.closeConn(info);
      return;
    }
    const sizeBytes: number = Number(body['sizeBytes']);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || Math.floor(sizeBytes) !== sizeBytes) {
      this.respondError(info, 400, 'invalid_size', 'sizeBytes 必须是正整数');
      this.closeConn(info);
      return;
    }
    if (sizeBytes > kindMaxBytes(kind)) {
      this.respondError(info, 413, 'too_large',
        `文件超过上限（${kindMaxBytes(kind)} 字节）`);
      this.closeConn(info);
      return;
    }
    let sha256: string = body['sha256'] || '';
    if (sha256.length > 0 && !HEX_SHA256.test(sha256)) {
      this.respondError(info, 400, 'invalid_checksum', 'sha256 必须是 64 位十六进制摘要');
      this.closeConn(info);
      return;
    }
    sha256 = sha256.toLowerCase();
    const active: OfferRecord | undefined = this.activeOfferId.length > 0
      ? this.offers.get(this.activeOfferId) : undefined;
    if (active !== undefined && (active.status === 'pending' || active.status === 'approved')) {
      this.respondError(info, 409, 'busy', '已有一个接续请求正在处理');
      this.closeConn(info);
      return;
    }

    this.offerCounter += 1;
    const id: string = base64Url(this.randomBytes(12)).substring(0, 16);
    const offer: OfferRecord = {
      id: id,
      fileName: sanitizeFileName(body['fileName'] || `handoff${kindExt(kind)}`, kind),
      kind: kind,
      sizeBytes: sizeBytes,
      sha256: sha256,
      receivedBytes: 0,
      status: 'pending',
      peer: peer,
      createdAt: Date.now(),
      decidedAt: 0,
      lastActivityAt: Date.now(),
      uploading: false,
      tempPath: `${this.opts.saveDir}/${id}.part`
    };
    this.offers.set(id, offer);
    this.activeOfferId = id;
    this.emit(peer, 'offer', offer);

    const payload: Record<string, Object> = {
      'protocolVersion': PROTOCOL_VERSION,
      'offer': this.offerViewJson(offer)
    };
    this.respondJson(info, 200, payload);
    this.closeConn(info);

    // 确认框异步走：客户端立即拿到 offerId 后轮询状态
    const self = this;
    const view: HandoffOfferView = {
      id: offer.id, fileName: offer.fileName, kind: offer.kind,
      sizeBytes: offer.sizeBytes, peer: offer.peer
    };
    this.opts.callbacks.decideOffer(view).then((approved: boolean) => {
      self.resolveOffer(offer.id, approved);
    }).catch((_e: Object) => {
      self.resolveOffer(offer.id, false);
    });
  }

  private resolveOffer(id: string, approved: boolean): void {
    const offer = this.offers.get(id);
    if (!offer || offer.status !== 'pending') return;
    offer.status = approved ? 'approved' : 'denied';
    offer.decidedAt = Date.now();
    offer.lastActivityAt = offer.decidedAt;
    if (!approved) {
      if (this.activeOfferId === offer.id) this.activeOfferId = '';
      this.denyCooldowns.set(offer.peer, Date.now() + DENY_COOLDOWN_MS);
    }
    this.emit(offer.peer, approved ? 'offer-approved' : 'offer-denied', offer);
  }

  private handleGetOffer(info: ConnState, id: string): void {
    const offer = this.offers.get(id);
    if (!offer || offer.peer !== info.ip) {
      this.respondError(info, 404, 'offer_not_found', '接续请求不存在或已过期');
      this.closeConn(info);
      return;
    }
    const payload: Record<string, Object> = {
      'protocolVersion': PROTOCOL_VERSION,
      'offer': this.offerViewJson(offer)
    };
    this.respondJson(info, 200, payload);
    this.closeConn(info);
  }

  private handleCancelOffer(info: ConnState, id: string): void {
    const offer = this.offers.get(id);
    if (!offer || offer.peer !== info.ip) {
      this.respondError(info, 404, 'offer_not_found', '接续请求不存在或已过期');
      this.closeConn(info);
      return;
    }
    if (offer.status === 'completed') {
      this.respondError(info, 409, 'already_completed', '文件已接收完成，不能再取消');
      this.closeConn(info);
      return;
    }
    if (offer.uploading) {
      this.respondError(info, 409, 'busy', '文件正在上传中');
      this.closeConn(info);
      return;
    }
    offer.status = 'expired';
    if (offer.tempPath.length > 0) {
      try {
        fs.unlinkSync(offer.tempPath);
      } catch (_e) { /* 已不存在 */ }
      offer.tempPath = '';
    }
    if (this.activeOfferId === offer.id) this.activeOfferId = '';
    const payload: Record<string, Object> = { 'protocolVersion': PROTOCOL_VERSION, 'ok': true };
    this.respondJson(info, 200, payload);
    this.closeConn(info);
  }

  // ── receive：上传（Content-Range 续传） ─────────────────────────────────

  private handleUpload(info: ConnState, req: ParsedRequest, id: string): void {
    this.pruneOffers();
    const offer = this.offers.get(id);
    if (!offer || offer.peer !== info.ip) {
      this.respondError(info, 404, 'offer_not_found', '接续请求不存在或已过期');
      this.closeConn(info);
      return;
    }
    if (offer.status !== 'approved') {
      const status: number = offer.status === 'pending' ? 409 : 403;
      const message: string = offer.status === 'pending' ? '接续请求尚未确认' : '接续请求已被拒绝或过期';
      this.respondError(info, status, 'offer_not_approved', message);
      this.closeConn(info);
      return;
    }
    if (offer.uploading) {
      this.respondError(info, 409, 'busy', '文件正在上传中');
      this.closeConn(info);
      return;
    }

    const range = parseContentRange(req.contentRange);
    const offset: number = range !== null ? range.start : 0;
    if (range !== null && range.hasTotal && range.total !== offer.sizeBytes) {
      this.respondError(info, 400, 'size_mismatch', 'Content-Range 的总长度与声明的 sizeBytes 不一致');
      this.closeConn(info);
      return;
    }
    if (offset > offer.sizeBytes) {
      this.respondError(info, 400, 'invalid_range', '起始偏移超出文件长度');
      this.closeConn(info);
      return;
    }
    const receivedBefore: number = offer.receivedBytes;
    if (offset > receivedBefore) {
      this.respondErrorWithExtra(info, 409, 'offset_mismatch',
        `起始偏移超出已接收长度（已接收 ${receivedBefore} 字节）`, receivedBefore);
      this.closeConn(info);
      return;
    }
    if (req.contentLength > 0 && offset + req.contentLength > offer.sizeBytes) {
      this.respondError(info, 413, 'too_large',
        `文件超过上限（${kindMaxBytes(offer.kind)} 字节）`);
      this.closeConn(info);
      return;
    }
    const hasTemp: boolean = fs.accessSync(offer.tempPath);
    if (offset > 0 && !hasTemp) {
      offer.receivedBytes = 0;
      this.respondErrorWithExtra(info, 409, 'offset_mismatch',
        '续传数据已失效，请从头重新上传', 0);
      this.closeConn(info);
      return;
    }

    // 打开临时文件：从 0 覆盖写；续传追加写
    let fd: number = -1;
    let partFile: fs.File | null = null;
    try {
      const flags: number = offset === 0
        ? fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC
        : fs.OpenMode.READ_WRITE;
      partFile = fs.openSync(offer.tempPath, flags);
      fd = partFile.fd;
    } catch (_e) {
      this.respondError(info, 500, 'internal', '无法创建临时文件');
      this.closeConn(info);
      return;
    }
    offer.uploading = true;
    offer.lastActivityAt = Date.now();
    info.bodyFileFd = fd;
    info.bodyWritten = offset;
    // 【修复：大文件分片上传卡在 0%】一个 PUT 请求只携带一片（手机端按 ~4MB 分片），
    // bodyTarget 必须是「本片结束位置」而不是整文件大小。旧写法 bodyTarget = offer.sizeBytes
    // 会让第一片写完后 bodyWritten(如 4MB) 永远到不了 bodyTarget(如 98MB)，finishUpload
    // 不触发、不返回响应，手机端一直等响应 → 进度停在 0%。
    // 带 Content-Range 时用 range.end+1 精确定位本片；无 Range 但有 Content-Length 时用
    // offset+contentLength；整文件上传（两者都无）兜底用整文件大小。最后钳制不得超过整文件。
    let chunkTarget: number;
    if (range !== null) {
      chunkTarget = range.end + 1;
    } else if (req.contentLength > 0) {
      chunkTarget = offset + req.contentLength;
    } else {
      chunkTarget = offer.sizeBytes;
    }
    if (chunkTarget > offer.sizeBytes) chunkTarget = offer.sizeBytes;
    info.bodyTarget = chunkTarget;
    info.receiving = true;
    info.uploadOfferId = id;
    if (offset === 0) offer.receivedBytes = 0;
    this.emit(info.ip, 'receiving', offer);
    // body 由 onBody 流式写入；本片写满即走 finishUpload（未收齐则返回 receivedBytes 让手机续传）
    info.req = req;
  }

  /** PUT body 收齐后的收尾：SHA-256 校验 + 格式校验 + 落盘改名 */
  private finishUpload(info: ConnState, id: string): void {
    const offer = this.offers.get(id);
    if (!offer) return;
    if (info.bodyFileFd >= 0) {
      try {
        fs.closeSync(info.bodyFileFd);
      } catch (_e) { /* 已关闭 */ }
      info.bodyFileFd = -1;
    }
    if (info.bodyWritten < offer.sizeBytes) {
      // 分片未收齐（客户端带 Content-Range 的单片）：返回已收字节等下一片
      offer.uploading = false;
      const payload: Record<string, Object> = {
        'protocolVersion': PROTOCOL_VERSION, 'ok': true, 'completed': false,
        'receivedBytes': offer.receivedBytes,
        'fileName': offer.fileName, 'kind': offer.kind, 'sizeBytes': offer.sizeBytes
      };
      this.respondJson(info, 200, payload);
      this.closeConn(info);
      return;
    }
    offer.uploading = false;

    // 格式校验：sb3 必须是 zip（PK 头）
    try {
      const headBuf = new ArrayBuffer(2);
      const file = fs.openSync(offer.tempPath, fs.OpenMode.READ_ONLY);
      fs.readSync(file.fd, headBuf);
      fs.closeSync(file);
      const headBytes: Uint8Array = new Uint8Array(headBuf);
      if (offer.kind === KIND_SCRATCH && (headBytes[0] !== 0x50 || headBytes[1] !== 0x4B)) {
        fs.unlinkSync(offer.tempPath);
        offer.status = 'failed';
        if (this.activeOfferId === offer.id) this.activeOfferId = '';
        this.emit(offer.peer, 'error', offer);
        this.respondError(info, 415, 'invalid_file', '不是有效的 sb3（zip）文件');
        this.closeConn(info);
        return;
      }
    } catch (_e) {
      this.respondError(info, 500, 'internal', '读取文件失败');
      this.closeConn(info);
      return;
    }

    // SHA-256 整文件校验
    const actual: string = this.sha256OfFile(offer.tempPath);
    const declared: string = offer.sha256.length > 0 ? offer.sha256 : actual;
    if (offer.sha256.length > 0 && actual !== declared) {
      fs.unlinkSync(offer.tempPath);
      offer.status = 'failed';
      if (this.activeOfferId === offer.id) this.activeOfferId = '';
      this.emit(offer.peer, 'error', offer);
      this.respondError(info, 400, 'checksum_mismatch', '文件摘要与声明值不符，文件已丢弃');
      this.closeConn(info);
      return;
    }

    // 落盘：找不冲突的名字并改名
    const finalPath: string = this.uniquePath(this.opts.saveDir, offer.fileName);
    try {
      fs.renameSync(offer.tempPath, finalPath);
    } catch (_e) {
      this.respondError(info, 500, 'internal', '保存文件失败');
      this.closeConn(info);
      return;
    }
    offer.tempPath = '';
    offer.status = 'completed';
    if (this.activeOfferId === offer.id) this.activeOfferId = '';
    const name: string = finalPath.substring(finalPath.lastIndexOf('/') + 1);

    const payload: Record<string, Object> = {
      'protocolVersion': PROTOCOL_VERSION, 'ok': true, 'completed': true,
      'fileName': name, 'kind': offer.kind, 'sizeBytes': offer.sizeBytes,
      'sha256': actual
    };
    this.respondJson(info, 200, payload);
    this.emit(offer.peer, 'completed', offer);
    this.closeConn(info);
    this.opts.callbacks.onFileSaved(finalPath, name, offer.kind);
  }

  private uniquePath(dir: string, fileName: string): string {
    const dot: number = fileName.lastIndexOf('.');
    const stem: string = dot > 0 ? fileName.substring(0, dot) : fileName;
    const ext: string = dot > 0 ? fileName.substring(dot) : '';
    let candidate: string = `${dir}/${fileName}`;
    for (let index: number = 0; index < 1000; index++) {
      candidate = index === 0 ? `${dir}/${fileName}` : `${dir}/${stem} (${index})${ext}`;
      try {
        if (!fs.accessSync(candidate)) return candidate;
      } catch (_e) {
        return candidate;
      }
    }
    return candidate;
  }

  // ── send：项目下载（Range 续传） ────────────────────────────────────────

  private handleDownload(info: ConnState, req: ParsedRequest): void {
    const path: string = this.opts.getProjectPath();
    const project: HandoffProjectInfo | null = this.opts.getProjectInfo();
    if (path.length === 0 || project === null) {
      this.respondError(info, 404, 'not_found', '没有可发送的项目');
      this.closeConn(info);
      return;
    }
    if (!this.approvedDownloadPeers.has(info.ip)) {
      const self = this;
      this.opts.callbacks.decideDownload(info.ip, project.name).then((allowed: boolean) => {
        if (allowed) {
          self.approvedDownloadPeers.add(info.ip);
          self.streamProject(info, req, path, project);
        } else {
          self.respondError(info, 403, 'download_denied', '本机拒绝了下载请求');
          self.closeConn(info);
        }
      }).catch((_e: Object) => {
        self.respondError(info, 403, 'download_denied', '本机拒绝了下载请求');
        self.closeConn(info);
      });
      return;
    }
    this.streamProject(info, req, path, project);
  }

  private streamProject(info: ConnState, req: ParsedRequest,
                        path: string, project: HandoffProjectInfo): void {
    const total: number = this.fileSizeOf(path);
    if (total <= 0) {
      this.respondError(info, 500, 'internal', '读取项目文件失败');
      this.closeConn(info);
      return;
    }
    let start: number = 0;
    let end: number = total - 1;
    let partial: boolean = false;
    if (req.range.length > 0) {
      const slice = parseRange(req.range, total);
      if (slice !== null && slice.unsatisfiable) {
        this.respond(info, 416, 'text/plain; charset=utf-8', textEncode(`bytes */${total}`), false);
        this.closeConn(info);
        return;
      }
      if (slice !== null) {
        start = slice.start;
        end = slice.end;
        partial = true;
      }
    }
    const length: number = end - start + 1;
    const headers: Record<string, string> = {
      'Accept-Ranges': 'bytes',
      'X-NeoWarp-File-Name': urlEncodeComponent(project.name),
      'X-NeoWarp-Kind': project.kind,
      'X-NeoWarp-Size': String(total),
      'X-NeoWarp-Sha256': this.downloadSha256
    };
    if (partial) {
      headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
    }
    const contentType: string = project.kind === KIND_EXTENSION
      ? 'text/javascript; charset=utf-8' : 'application/octet-stream';

    let head: string = `HTTP/1.1 ${partial ? 206 : 200} ${partial ? 'Partial Content' : 'OK'}\r\n`;
    head += `Content-Type: ${contentType}\r\n`;
    for (const key of Object.keys(headers)) {
      head += `${key}: ${headers[key]}\r\n`;
    }
    head += `Content-Length: ${length}\r\n`;
    head += 'Connection: close\r\n\r\n';

    const self = this;
    let fd: number = -1;
    let projFile: fs.File | null = null;
    try {
      projFile = fs.openSync(path, fs.OpenMode.READ_ONLY);
      fd = projFile.fd;
    } catch (_e) {
      this.respondError(info, 500, 'internal', '读取项目文件失败');
      this.closeConn(info);
      return;
    }
    let sent: number = 0;
    this.emit(info.ip, 'sending', null);
    // 先发响应头，再顺序分块发文件内容
    info.conn.send({ data: textEncode(head).buffer as ArrayBuffer }).then(() => {
      const sendNext = (): void => {
        if (info.closed || sent >= length) {
          try {
            fs.closeSync(fd);
          } catch (_ignored) { /* no-op */ }
          fd = -1;
          self.closeConn(info);
          return;
        }
        const position: number = start + sent;
        const take: number = Math.min(UPLOAD_CHUNK_SEEK, length - sent);
        const buf: ArrayBuffer = new ArrayBuffer(take);
        try {
          fs.readSync(fd, buf, { offset: position, length: take });
        } catch (_e) {
          try {
            fs.closeSync(fd);
          } catch (_ignored) { /* no-op */ }
          fd = -1;
          self.closeConn(info);
          return;
        }
        sent += take;
        self.trackDownload(sent, length);
        info.conn.send({ data: buf }).then(sendNext).catch(() => {
          if (fd >= 0) {
            try {
              fs.closeSync(fd);
            } catch (_ignored) { /* no-op */ }
          }
          self.closeConn(info);
        });
      };
      sendNext();
    }).catch(() => {
      if (fd >= 0) {
        try {
          fs.closeSync(fd);
        } catch (_ignored) { /* no-op */ }
      }
      self.closeConn(info);
    });
  }

  private trackDownload(sent: number, total: number): void {
    const payload: Record<string, Object> = {
      'type': 'transfer-progress', 'direction': 'download',
      'currentBytes': sent, 'totalBytes': total
    };
    this.opts.callbacks.onStatus(JSON.stringify(payload));
  }

  // ── 会话信息与响应 ──────────────────────────────────────────────────────

  private respondSession(info: ConnState): void {
    const project: HandoffProjectInfo | null = this.opts.mode === 'send'
      ? this.opts.getProjectInfo() : null;
    // 协议字段含 null（project/receive/send 三选一），ArkTS Record 值不接受 null，
    // 这里手写 JSON 保证与桌面版逐字段一致。
    let json: string = '{"protocolVersion":1,';
    json += `"app":{"name":"NeoWarp HarmonyOS","version":${JSON.stringify(this.opts.appVersion)}},`;
    json += `"mode":"${this.opts.mode}",`;
    json += `"desktop":{"name":${JSON.stringify(this.opts.deviceName)},"platform":"harmonyos","locale":"zh-CN"},`;
    json += `"session":{"createdAt":${this.createdAt},"expiresAt":${this.expiresAt}},`;
    json += '"project":';
    json += project !== null
      ? `{"name":${JSON.stringify(project.name)},"kind":"${project.kind}"}`
      : 'null';
    json += ',"receive":';
    json += this.opts.mode === 'receive'
      ? '{"allowedKinds":["scratch","extension"],"maxBytes":{"scratch":536870912,"extension":16777216},"resumable":true,"checksum":"sha256"}'
      : 'null';
    json += ',"send":';
    json += this.opts.mode === 'send'
      ? '{"resumable":true,"checksum":"sha256"}'
      : 'null';
    json += '}';
    this.respond(info, 200, 'application/json; charset=utf-8', textEncode(json), true);
  }

  private baseHeaders(includeCors: boolean): string {
    let head: string = 'X-Content-Type-Options: nosniff\r\n';
    head += 'Cache-Control: no-store\r\n';
    head += 'Referrer-Policy: no-referrer\r\n';
    if (includeCors) {
      head += 'Access-Control-Allow-Origin: *\r\n';
      head += 'Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS\r\n';
      head += 'Access-Control-Allow-Headers: Authorization, Content-Type, X-Handoff-Token, X-File-Sha256\r\n';
      head += 'Access-Control-Max-Age: 600\r\n';
    }
    return head;
  }

  private respond(info: ConnState, status: number, contentType: string,
                  body: Uint8Array, cors: boolean): void {
    let head: string = `HTTP/1.1 ${status} ${this.statusText(status)}\r\n`;
    head += `Content-Type: ${contentType}\r\n`;
    head += this.baseHeaders(cors);
    head += `Content-Length: ${body.length}\r\n`;
    head += 'Connection: close\r\n\r\n';
    const merged: Uint8Array = new Uint8Array(body.length + head.length);
    merged.set(textEncode(head), 0);
    merged.set(body, head.length);
    // 【修复 unexpected end of stream】把每次 send 串进连接的发送链。
    // closeConn() 会等这条链清空后才 close()，保证响应完整送达对端。
    info.sendChain = info.sendChain.then((): Promise<void> => {
      return info.conn.send({ data: merged.buffer as ArrayBuffer });
    }).catch((_e: Object) => { /* 连接已断开：吞掉错误，不阻断后续关闭 */ });
  }

  private respondJson(info: ConnState, status: number, payload: Object): void {
    this.respond(info, status, 'application/json; charset=utf-8',
      textEncode(JSON.stringify(payload)), true);
  }

  private respondError(info: ConnState, status: number, code: string, message: string): void {
    const payload: Record<string, Object> = {
      'error': { 'code': code, 'message': message } as Record<string, Object>
    };
    this.respond(info, status, 'application/json; charset=utf-8',
      textEncode(JSON.stringify(payload)), true);
  }

  private respondErrorWithExtra(info: ConnState, status: number, code: string,
                                message: string, receivedBytes: number): void {
    const payload: Record<string, Object> = {
      'error': {
        'code': code, 'message': message, 'receivedBytes': receivedBytes
      } as Record<string, Object>
    };
    this.respond(info, status, 'application/json; charset=utf-8',
      textEncode(JSON.stringify(payload)), true);
  }

  private statusText(status: number): string {
    switch (status) {
      case 200: return 'OK';
      case 204: return 'No Content';
      case 206: return 'Partial Content';
      case 400: return 'Bad Request';
      case 401: return 'Unauthorized';
      case 403: return 'Forbidden';
      case 404: return 'Not Found';
      case 409: return 'Conflict';
      case 413: return 'Payload Too Large';
      case 415: return 'Unsupported Media Type';
      case 416: return 'Range Not Satisfiable';
      case 429: return 'Too Many Requests';
      case 431: return 'Request Header Fields Too Large';
      case 500: return 'Internal Server Error';
      default: return 'Unknown';
    }
  }

  private fileSizeOf(path: string): number {
    try {
      return fs.statSync(path).size;
    } catch (_e) {
      return 0;
    }
  }

  private sha256OfFile(path: string): string {
    const md = cryptoFramework.createMd('SHA256');
    try {
      const size: number = this.fileSizeOf(path);
      const file = fs.openSync(path, fs.OpenMode.READ_ONLY);
      let position: number = 0;
      const buf: ArrayBuffer = new ArrayBuffer(UPLOAD_CHUNK_SEEK);
      while (position < size) {
        const take: number = Math.min(UPLOAD_CHUNK_SEEK, size - position);
        const view: ArrayBuffer = take === UPLOAD_CHUNK_SEEK ? buf : new ArrayBuffer(take);
        fs.readSync(file.fd, view, { offset: position, length: take });
        md.updateSync({ data: new Uint8Array(view) });
        position += take;
      }
      fs.closeSync(file);
      const digest = md.digestSync().data;
      let out: string = '';
      for (let i = 0; i < digest.length; i++) {
        out += digest[i].toString(16).padStart(2, '0');
      }
      return out;
    } catch (_e) {
      return '';
    }
  }
}
