/**
 * CollabServer —— HarmonyOS 版局域网协作服务端（协议 v3）
 *
 * 对齐桌面版 src-main/collaboration-server.js：
 *   - HTTP GET /discover（无 CORS、每 IP 60 次/60 秒限流）、其它路径 404 文本
 *   - WebSocket 升级：路径 /、版本 13、拒绝带 Origin 的升级、连接/单 IP/未认证上限
 *   - 认证 v3：auth-init -> auth-challenge（PBKDF2 210000 次 + nonce/salt 校验）
 *             -> auth {proof} -> auth-result {serverProof, permissions, members}
 *   - 认证后所有入站验签、所有出站签名（MAC 追加在 JSON 末尾）
 *   - project-update 载荷解码（sb3/json/裸 JSON）+ 语义权限校验 + 拒绝/重发限流
 *   - 单帧 TEXT、PING/PONG、30s 心跳、65s 空闲断开、认证前 16KB 缓冲上限
 */
import { socket, connection } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { util } from '@kit.ArkTS';
import {
  OPCODE_CLOSE, OPCODE_PING, OPCODE_PONG, OPCODE_TEXT,
  ByteQueue, WsFrame, FrameReadResult, tryReadFrame, buildWsFrame,
  textEncode, textDecode, wsAccept
} from './CollabWire';
import {
  AUTH_PROTOCOL_VERSION, AUTH_KDF_ITERATIONS, AUTH_SALT_BYTES, AUTH_NONCE_BYTES, AUTH_KEY_BYTES,
  toHex, fromHex, isHexOfLen, randomBytes, timingSafeEqualBytes,
  hmacSha256, pbkdf2Sha256, concatBytes
} from './CollabCrypto';
import {
  Permissions, defaultPermissions, parsePermissions, permissionsToObject,
  isPlainObject, decodeProjectPayload, evaluateProjectUpdate, DecodedProject, PolicyResult
} from './CollabPolicy';
import { getLanIPv4List } from './CollabDiscovery';
import { toExactArrayBuffer, applyTcpServerOptions, TcpSendQueue } from './CollabTcpUtil';

const MAX_CONNECTIONS: number = 64;
const MAX_CONNECTIONS_PER_IP: number = 16;
const MAX_UNAUTHENTICATED: number = 32;
const PREAUTH_BUFFER: number = 16 * 1024;
const AUTH_BUFFER: number = 64 * 1024 * 1024;
const CHALLENGE_TTL_MS: number = 15000;
const AUTH_FAIL_DELAY_MS: number = 400;
const MAX_AUTH_INITS: number = 10;
const MAX_AUTH_FAILURES: number = 3;
const IP_FAIL_THRESHOLD: number = 5;
const IP_BAN_MS: number = 60000;
const UNAUTH_TIMEOUT_MS: number = 30000;
const IDLE_TIMEOUT_MS: number = 65000;
const HEARTBEAT_INTERVAL_MS: number = 30000;
const DISCOVER_WINDOW_MS: number = 60000;
const DISCOVER_LIMIT: number = 60;
const REJECT_REISSUE_INTERVAL_MS: number = 5000;

export interface CollabStartOptions {
  password: string;
  port: number;
  permissions: string;
  hostName: string;
  hostAvatar: string;
}

export interface CollabCallbacks {
  onClientJoin: (username: string, avatar: string) => void;
  onClientLeave: (username: string) => void;
  onChatMessage: (msg: string) => void;
  onProjectRequest: (username: string) => void;
  onProjectUpdate: (msg: string) => void;
  onProjectUpdateRejected: (username: string, reason: string, message: string, operations: string[]) => void;
}

interface ClientState {
  id: number;
  conn: socket.TCPSocketConnection;
  ip: string;
  ipReady: boolean;
  username: string;
  nickname: string;
  avatar: string;
  authenticated: boolean;
  closed: boolean;
  wsUpgraded: boolean;
  queue: ByteQueue;
  created: number;
  lastSeen: number;
  authInits: number;
  authFailures: number;
  authPending: boolean;
  challengeNonceHex: string;
  challengeSaltHex: string;
  challengeExpires: number;
  challengeUsed: boolean;
  sessionKey: Uint8Array | null;
  lastRejectReissue: number;
  closing: boolean;
  sendQueue: TcpSendQueue;
  msgChain: Promise<void>;
}

/** 选取本机局域网 IPv4（遍历全部网卡，优先 192.168 / 10 / 172.16-31），否则回环 */
export async function getLanIPv4(): Promise<string> {
  const list: string[] = await getLanIPv4List();
  return list.length > 0 ? list[0] : '127.0.0.1';
}

export class CollabServer {
  private server: socket.TCPSocketServer | null = null;
  private clients: Map<socket.TCPSocketConnection, ClientState> = new Map();
  private clientCounter: number = 0;
  private opts: CollabStartOptions | null = null;
  private perms: Permissions = defaultPermissions();
  private callbacks: CollabCallbacks | null = null;
  private heartbeatTimer: number = -1;
  private roomId: string = '';
  private listening: boolean = false;
  private advertisedIp: string = '';
  private authority: Object | null = null;
  private hasAuthority: boolean = false;
  private ipFailCounts: Map<string, number> = new Map();
  private ipBans: Map<string, number> = new Map();
  private discoverLog: Map<string, number[]> = new Map();

  /** 启动服务端；成功返回空字符串，失败返回错误文案 */
  async start(opts: CollabStartOptions, cb: CollabCallbacks): Promise<string> {
    if (this.listening) return '协作服务已在运行';
    const password: string = opts.password || '';
    if (password.length < 8 || password.length > 128) {
      return '密码长度需为 8–128 个字符';
    }
    this.opts = opts;
    this.callbacks = cb;
    this.perms = parsePermissions(opts.permissions || '');
    this.roomId = util.generateRandomUUID(false);
    this.authority = null;
    this.hasAuthority = false;
    this.ipFailCounts.clear();
    this.ipBans.clear();
    this.discoverLog.clear();

    // 绑定 IPv4 通配地址 0.0.0.0：覆盖 Wi-Fi、热点(ap0)、USB、有线等多网卡网段（与安卓 Host 一致）；
    // getInfo 仍返回首选局域网 IP 供界面展示与分享。
    // 端口不静默顺延：顺延会导致只扫单个端口的对端（安卓 discoverSessions）搜不到房间，
    // 因此端口被占用时直接报错，让用户更换端口。
    const bindIp: string = '0.0.0.0';
    this.advertisedIp = await getLanIPv4();
    const requested: number = opts.port > 0 ? opts.port : 8080;
    const srv: socket.TCPSocketServer = socket.constructTCPSocketServerInstance();
    this.bindServerEvents(srv);
    const addr: socket.NetAddress = { address: bindIp, port: requested };
    try {
      await srv.listen(addr);
      // listen 成功后设置 TCPNoDelay / keepAlive / 缓冲区（官方要求 listen 成功后才可调 setExtraOptions）
      applyTcpServerOptions(srv);
      // 官方文档 TCPSocketServer.listen / bind：端口被占用失败时会由系统随机分配端口并正常 resolve。
      // 必须通过 getLocalAddress() 核对实际监听端口，否则 UI 显示请求端口而实际监听随机端口，其他端永远搜不到/连不上。
      let actualPort: number = -1;
      try {
        const localAddr: socket.NetAddress = await srv.getLocalAddress();
        actualPort = localAddr.port !== undefined ? localAddr.port : -1;
      } catch (_e) {
        actualPort = -1;
      }
      if (actualPort !== requested) {
        try { await srv.close(); } catch (_ignored) { /* no-op */ }
        this.server = null;
        this.listening = false;
        this.opts = null;
        this.callbacks = null;
        return '端口 ' + requested + ' 被占用或无法监听，请更换端口后重试';
      }
      this.server = srv;
      opts.port = requested;
      this.listening = true;
      this.startHeartbeat();
      return '';
    } catch (_e) {
      try { await srv.close(); } catch (_ignored) { /* no-op */ }
    }
    this.server = null;
    this.listening = false;
    this.opts = null;
    this.callbacks = null;
    return '端口 ' + requested + ' 被占用或无法监听，请更换端口后重试';
  }

  private bindServerEvents(srv: socket.TCPSocketServer): void {
    srv.on('connect', (conn: socket.TCPSocketConnection) => {
      this.handleConnect(conn);
    });
    srv.on('error', (_e: BusinessError) => { /* listen promise 捕获错误 */ });
  }

  private handleConnect(conn: socket.TCPSocketConnection): void {
    const queue: ByteQueue = new ByteQueue();
    const client: ClientState = {
      id: ++this.clientCounter, conn: conn, ip: '', ipReady: false,
      username: '', nickname: '', avatar: '', authenticated: false, closed: false, wsUpgraded: false,
      queue: queue, created: Date.now(), lastSeen: Date.now(),
      authInits: 0, authFailures: 0, authPending: false,
      challengeNonceHex: '', challengeSaltHex: '', challengeExpires: 0, challengeUsed: false,
      sessionKey: null, lastRejectReissue: 0, closing: false,
      sendQueue: new TcpSendQueue(), msgChain: Promise.resolve()
    };
    this.clients.set(conn, client);
    conn.on('message', (info: socket.SocketMessageInfo) => {
      if (client.closed) return;
      client.lastSeen = Date.now();
      client.queue.append(new Uint8Array(info.message));
      if (client.ipReady) this.processQueue(client);
    });
    conn.on('close', () => { this.handleClose(client); });
    conn.on('error', () => { this.handleClose(client); });
    const onAddr = (addr: socket.NetAddress): void => {
      client.ip = addr.address.length > 0 ? addr.address : 'unknown';
    };
    const onAddrErr = (_e: BusinessError): void => {
      client.ip = 'unknown';
    };
    conn.getRemoteAddress().then(onAddr, onAddrErr).then(() => {
      client.ipReady = true;
      if (!client.closed) this.processQueue(client);
    });
  }

  private processQueue(client: ClientState): void {
    if (client.closed) return;
    if (!client.wsUpgraded) {
      if (client.queue.length > PREAUTH_BUFFER) {
        this.dropClient(client);
        return;
      }
      const end: number = client.queue.findHeaderEnd(PREAUTH_BUFFER);
      if (end < 0) return;
      const headBytes: Uint8Array = client.queue.take(end);
      const head: string = textDecode(headBytes);
      this.handleHttp(client, head);
      if (client.closed) return;
    }
    if (!client.wsUpgraded) return;
    while (!client.closed) {
      const maxPayload: number = client.authenticated ? AUTH_BUFFER : PREAUTH_BUFFER;
      const maxBuffered: number = client.authenticated ? AUTH_BUFFER : PREAUTH_BUFFER;
      if (client.queue.length > maxBuffered) {
        this.dropClient(client);
        return;
      }
      const res: FrameReadResult = tryReadFrame(client.queue, maxPayload);
      if (res.status === 0) return;
      if (res.status === 2 || res.frame === null) {
        this.dropClient(client);
        return;
      }
      const frame: WsFrame = res.frame;
      this.handleFrame(client, frame.opcode, frame.payload);
    }
  }

  private handleFrame(client: ClientState, opcode: number, payload: Uint8Array): void {
    if (opcode === OPCODE_CLOSE) {
      this.handleClose(client);
      return;
    }
    if (opcode === OPCODE_PING) {
      this.sendFrame(client, OPCODE_PONG, payload);
      return;
    }
    if (opcode === OPCODE_PONG) return;
    if (opcode === OPCODE_TEXT) {
      const text: string = textDecode(payload);
      // 按帧到达顺序串行处理：避免 handleProjectUpdate 内 await 解码时后续帧并发进入导致权威基准/diff 竞态
      client.msgChain = client.msgChain.then((): Promise<void> => {
        return this.handleText(client, text);
      }).catch((_e: Object) => { /* 输入异常隔离 */ });
    }
    // continuation/binary 帧不处理
  }

  private handleHttp(client: ClientState, head: string): void {
    const lines: string[] = head.split('\r\n');
    if (lines.length === 0) {
      this.dropClient(client);
      return;
    }
    const parts: string[] = lines[0].split(' ');
    if (parts.length < 2) {
      this.dropClient(client);
      return;
    }
    const method: string = parts[0];
    const target: string = parts[1];
    const qIdx: number = target.indexOf('?');
    const path: string = qIdx >= 0 ? target.slice(0, qIdx) : target;
    const query: string = qIdx >= 0 ? target.slice(qIdx + 1) : '';

    if (method === 'GET' && (path === '/discover' || this.hasDiscoverFlag(query))) {
      this.handleDiscover(client);
      return;
    }
    if (method !== 'GET' || path !== '/') {
      this.replyHttp(client, 'HTTP/1.1 404 Not Found', 'text/plain; charset=utf-8', 'NeoWarp Collaboration Server', true);
      return;
    }
    // WebSocket 升级
    const origin: string = this.headerValue(head, 'origin');
    if (origin.length > 0) {
      // 拒绝带 Origin 的浏览器升级
      this.replyHttp(client, 'HTTP/1.1 403 Forbidden', 'text/plain; charset=utf-8', 'Forbidden', true);
      return;
    }
    const key: string = this.headerValue(head, 'sec-websocket-key');
    const version: string = this.headerValue(head, 'sec-websocket-version');
    if (key.length === 0 || version !== '13') {
      this.replyHttp(client, 'HTTP/1.1 400 Bad Request', 'text/plain; charset=utf-8', 'Bad Request', true);
      return;
    }
    if (!this.allowNewConnection(client)) {
      this.replyHttp(client, 'HTTP/1.1 503 Service Unavailable', 'text/plain; charset=utf-8', 'Too Many Connections', true);
      return;
    }
    const response: string =
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n';
    this.sendRaw(client, textEncode(response));
    client.wsUpgraded = true;
    // 升级请求之后可能已粘包跟随首帧，继续处理
    if (!client.closed) this.processQueue(client);
  }

  private hasDiscoverFlag(query: string): boolean {
    if (query.length === 0) return false;
    const parts: string[] = query.split('&');
    for (const p of parts) {
      if (p === 'discover=1' || p === 'discover=true' || p === 'discover') return true;
    }
    return false;
  }

  private allowNewConnection(client: ClientState): boolean {
    if (this.clients.size > MAX_CONNECTIONS) return false;
    let sameIp: number = 0;
    let unauth: number = 0;
    for (const c of this.clients.values()) {
      if (c.closed) continue;
      if (c !== client && c.ip.length > 0 && c.ip === client.ip) sameIp++;
      if (!c.authenticated) unauth++;
    }
    if (sameIp + 1 > MAX_CONNECTIONS_PER_IP) return false;
    if (unauth > MAX_UNAUTHENTICATED) return false;
    return true;
  }

  private handleDiscover(client: ClientState): void {
    if (!this.allowDiscover(client.ip)) {
      this.replyHttp(client, 'HTTP/1.1 429 Too Many Requests', 'application/json; charset=utf-8',
        '{"ok":false,"error":"too many requests"}', true);
      return;
    }
    if (this.opts === null) {
      this.replyHttp(client, 'HTTP/1.1 404 Not Found', 'text/plain; charset=utf-8', 'NeoWarp Collaboration Server', true);
      return;
    }
    const o: CollabStartOptions = this.opts;
    const info: Record<string, Object> = {
      'ok': true, 'id': this.roomId,
      'roomName': o.hostName + ' 的协作', 'hostName': o.hostName, 'hostAvatar': o.hostAvatar,
      'onlineCount': this.getTotalOnlineCount(), 'port': o.port
    };
    // v3：故意不下发 CORS 宽源头
    this.replyHttp(client, 'HTTP/1.1 200 OK', 'application/json; charset=utf-8', JSON.stringify(info), true);
  }

  private allowDiscover(ip: string): boolean {
    const now: number = Date.now();
    const arr: number[] = this.discoverLog.get(ip) || [];
    const fresh: number[] = [];
    for (const t of arr) {
      if (now - t < DISCOVER_WINDOW_MS) fresh.push(t);
    }
    if (fresh.length >= DISCOVER_LIMIT) {
      this.discoverLog.set(ip, fresh);
      return false;
    }
    fresh.push(now);
    this.discoverLog.set(ip, fresh);
    return true;
  }

  private replyHttp(client: ClientState, statusLine: string, contentType: string, body: string, closeAfter: boolean): void {
    const bodyBytes: Uint8Array = textEncode(body);
    const resp: string =
      statusLine + '\r\n' +
      'Content-Type: ' + contentType + '\r\n' +
      'Content-Length: ' + bodyBytes.length + '\r\n' +
      'Connection: close\r\n\r\n' + body;
    this.sendRaw(client, textEncode(resp));
    if (closeAfter) {
      this.closeAfterFlush(client);
    }
  }

  private headerValue(head: string, name: string): string {
    const lines: string[] = head.split('\r\n');
    for (const line of lines) {
      const idx: number = line.indexOf(':');
      if (idx > 0 && line.slice(0, idx).trim().toLowerCase() === name) {
        return line.slice(idx + 1).trim();
      }
    }
    return '';
  }

  /* ------------------------------ 认证 v3 ------------------------------ */

  private isIpBanned(ip: string): boolean {
    const until: number | undefined = this.ipBans.get(ip);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.ipBans.delete(ip);
    return false;
  }

  private recordIpFailure(ip: string): void {
    const cur: number = this.ipFailCounts.get(ip) || 0;
    const next: number = cur + 1;
    if (next >= IP_FAIL_THRESHOLD) {
      this.ipBans.set(ip, Date.now() + IP_BAN_MS);
      this.ipFailCounts.set(ip, 0);
    } else {
      this.ipFailCounts.set(ip, next);
    }
  }

  private buildAuthFailText(error: string): string {
    return '{"type":"auth-result","success":false,"error":' + JSON.stringify(error) +
      ',"permissions":' + JSON.stringify(permissionsToObject(this.perms)) + ',"username":null}';
  }

  private failAuthResult(client: ClientState, error: string, closeAfter: boolean): void {
    const text: string = this.buildAuthFailText(error);
    setTimeout(() => {
      if (client.closed || client.closing) return;
      this.sendText(client, text);
      if (closeAfter) {
        this.closeAfterFlush(client);
      }
    }, AUTH_FAIL_DELAY_MS);
  }

  private authProofFailed(client: ClientState, error: string): void {
    client.challengeUsed = true;
    client.authPending = false;
    client.authFailures += 1;
    this.recordIpFailure(client.ip);
    const shouldClose: boolean = client.authFailures >= MAX_AUTH_FAILURES;
    this.failAuthResult(client, error, shouldClose);
  }

  private handleAuthInit(client: ClientState, msg: Record<string, Object>): void {
    if (client.authPending) return;
    if (this.isIpBanned(client.ip)) {
      this.failAuthResult(client, '尝试次数过多，请稍后再试', true);
      return;
    }
    client.authInits += 1;
    if (client.authInits > MAX_AUTH_INITS) {
      this.failAuthResult(client, '认证尝试次数过多', true);
      return;
    }
    const ver = msg['version'];
    const isV3: boolean = typeof ver === 'number' && (ver as number) === AUTH_PROTOCOL_VERSION;
    if (!isV3) {
      this.failAuthResult(client, '认证协议不兼容，请升级 NeoWarp', true);
      return;
    }
    // 昵称与头像在 auth-init 中携带（协议 v3 3.3 第 1 步）；空昵称回落「用户-四位随机数」、空头像回落 👤
    const initNickVal = msg['nickname'];
    const initAvatarVal = msg['avatar'];
    const initNick: string = typeof initNickVal === 'string' ? (initNickVal as string).trim() : '';
    const initAvatar: string = typeof initAvatarVal === 'string' ? (initAvatarVal as string).trim() : '';
    client.nickname = initNick.length > 0 ? initNick : ('用户-' + Math.floor(1000 + Math.random() * 9000));
    client.avatar = initAvatar.length > 0 ? initAvatar : '👤';
    const nonceHex: string = toHex(randomBytes(AUTH_NONCE_BYTES));
    const saltHex: string = toHex(randomBytes(AUTH_SALT_BYTES));
    client.challengeNonceHex = nonceHex;
    client.challengeSaltHex = saltHex;
    client.challengeExpires = Date.now() + CHALLENGE_TTL_MS;
    client.challengeUsed = false;
    const challenge: Record<string, Object> = {
      'type': 'auth-challenge',
      'version': AUTH_PROTOCOL_VERSION,
      'nonce': nonceHex,
      'salt': saltHex,
      'iterations': AUTH_KDF_ITERATIONS
    };
    this.sendJsonUnsigned(client, challenge);
  }

  private async handleAuthProof(client: ClientState, msg: Record<string, Object>): Promise<void> {
    if (client.authPending || client.authenticated) return;
    if (this.isIpBanned(client.ip)) {
      this.authProofFailed(client, '尝试次数过多，请稍后再试');
      return;
    }
    const now: number = Date.now();
    if (client.challengeNonceHex.length === 0 || client.challengeUsed || now > client.challengeExpires) {
      this.authProofFailed(client, '认证会话已过期，请重试');
      return;
    }
    const proofVal = msg['proof'];
    if (typeof proofVal !== 'string' || !isHexOfLen(proofVal as string, 64)) {
      this.authProofFailed(client, '认证失败');
      return;
    }
    const nonceHex: string = client.challengeNonceHex;
    const saltHex: string = client.challengeSaltHex;
    const nonceBytes: Uint8Array | null = fromHex(nonceHex);
    const saltBytes: Uint8Array | null = fromHex(saltHex);
    if (nonceBytes === null || saltBytes === null) {
      this.authProofFailed(client, '认证失败');
      return;
    }
    client.challengeUsed = true;
    client.authPending = true;
    const password: string = this.opts !== null ? this.opts.password : '';
    let key: Uint8Array;
    try {
      key = await pbkdf2Sha256(password, saltBytes, AUTH_KDF_ITERATIONS, AUTH_KEY_BYTES);
    } catch (_e) {
      this.authProofFailed(client, '认证失败');
      return;
    }
    if (client.closed) {
      client.authPending = false;
      return;
    }
    // 异步 KDF 期间 challenge 若被新 auth-init 覆盖则放弃本次校验
    if (!client.authenticated && client.challengeNonceHex !== nonceHex) {
      client.authPending = false;
      return;
    }
    const expectedProof: Uint8Array = hmacSha256(key, nonceBytes);
    const givenProof: Uint8Array | null = fromHex(proofVal as string);
    if (givenProof === null || !timingSafeEqualBytes(givenProof, expectedProof)) {
      this.authProofFailed(client, '密码错误');
      return;
    }

    // 成功：派生会话密钥 + serverProof
    const sessionKey: Uint8Array = hmacSha256(key, concatBytes(nonceBytes, textEncode(':session')));
    const serverProof: string = toHex(hmacSha256(key, concatBytes(nonceBytes, textEncode(':server'))));
    client.sessionKey = sessionKey;
    client.authenticated = true;
    client.authPending = false;
    // 使用 auth-init 阶段保存的昵称与头像（协议 v3 3.3：auth 消息只含 proof）
    const rawNick: string = client.nickname;
    const rawAvatar: string = client.avatar;
    client.username = this.uniqueUsername(rawNick.length > 0 ? rawNick : ('用户-' + Math.floor(1000 + Math.random() * 9000)));
    client.avatar = rawAvatar.length > 0 ? rawAvatar : '👤';

    const result: Record<string, Object> = {
      'type': 'auth-result',
      'success': true,
      'serverProof': serverProof,
      'permissions': permissionsToObject(this.perms),
      'username': client.username,
      'avatar': client.avatar,
      'onlineCount': this.getTotalOnlineCount(),
      'hostName': this.opts !== null ? this.opts.hostName : '主机',
      'hostAvatar': this.opts !== null ? this.opts.hostAvatar : '🏠',
      'members': this.getRoster()
    };
    this.sendJsonUnsigned(client, result);

    const joined: Record<string, Object> = {
      'type': 'member-joined',
      'username': client.username,
      'avatar': client.avatar,
      'onlineCount': this.getTotalOnlineCount(),
      'members': this.getRoster()
    };
    this.broadcastExcept(client, joined);
    if (this.callbacks !== null) {
      this.callbacks.onClientJoin(client.username, client.avatar);
      this.callbacks.onProjectRequest(client.username);
    }
  }

  /* ------------------------------ 消息处理 ------------------------------ */

  private async handleText(client: ClientState, text: string): Promise<void> {
    if (client.closed) return;
    let parsed: Object;
    try {
      parsed = JSON.parse(text) as Object;
    } catch (_e) {
      return;
    }
    if (!isPlainObject(parsed)) return;
    const msg: Record<string, Object> = parsed as Record<string, Object>;
    const typeVal = msg['type'];
    const type: string = typeof typeVal === 'string' ? typeVal as string : '';

    if (!client.authenticated) {
      if (type === 'auth-init') {
        this.handleAuthInit(client, msg);
        return;
      }
      if (type === 'auth') {
        await this.handleAuthProof(client, msg);
        return;
      }
      if (type === 'ping') {
        const pong: Record<string, Object> = { 'type': 'pong', 'onlineCount': this.getTotalOnlineCount() };
        this.sendJsonUnsigned(client, pong);
        return;
      }
      // 认证前丢弃其它所有消息（含 project-update/chat/member-* 等）
      return;
    }

    // 认证后：必须带合法 MAC
    if (client.sessionKey === null) return;
    const macVal = msg['mac'];
    if (typeof macVal !== 'string') return;
    const macStr: string = macVal as string;
    if (!isHexOfLen(macStr, 64)) return;
    const clean: Record<string, Object> = {};
    for (const k of Object.keys(msg)) {
      if (k !== 'mac') clean[k] = msg[k];
    }
    const raw: string = JSON.stringify(clean);
    const expected: Uint8Array = hmacSha256(client.sessionKey, textEncode(raw));
    const given: Uint8Array | null = fromHex(macStr);
    if (given === null || !timingSafeEqualBytes(given, expected)) {
      // 验签失败：丢弃，不执行任何业务逻辑
      return;
    }

    if (type === 'ping') {
      const pong: Record<string, Object> = { 'type': 'pong', 'onlineCount': this.getTotalOnlineCount() };
      this.sendSigned(client, pong);
      return;
    }
    if (type === 'chat') {
      this.handleChat(client, clean);
      return;
    }
    if (type === 'project-update') {
      await this.handleProjectUpdate(client, clean);
      return;
    }
    // auth-result / member-* / collaboration-ended 等服务端专属消息忽略
  }

  private handleChat(client: ClientState, msg: Record<string, Object>): void {
    const textVal = msg['text'];
    const text: string = typeof textVal === 'string' ? textVal as string : '';
    const ts: number = Date.now();
    const others: Record<string, Object> = {
      'type': 'chat', 'from': client.username, 'avatar': client.avatar,
      'text': text, 'timestamp': ts, 'isSelf': false
    };
    this.broadcastExcept(client, others);
    const self: Record<string, Object> = {
      'type': 'chat', 'from': client.username, 'avatar': client.avatar,
      'text': text, 'timestamp': ts, 'isSelf': true
    };
    this.sendSigned(client, self);
    if (this.callbacks !== null) this.callbacks.onChatMessage(JSON.stringify(others));
  }

  private async handleProjectUpdate(client: ClientState, msg: Record<string, Object>): Promise<void> {
    const payloadVal = msg['project'];
    const payload: Object | null = payloadVal === undefined || payloadVal === null ? null : payloadVal;
    const decoded: DecodedProject = await decodeProjectPayload(payload);
    if (client.closed) return;
    if (!decoded.ok) {
      this.rejectUpdate(client, 'invalid-project', decoded.message.length > 0 ? decoded.message : '工程数据无效', []);
      return;
    }
    if (!this.hasAuthority || this.authority === null) {
      this.rejectUpdate(client, 'not-synchronized', '房间尚未同步工程，请稍后再试', []);
      return;
    }
    const policy: PolicyResult = evaluateProjectUpdate(this.authority, decoded.projectJSON as Object, this.perms);
    if (!policy.allowed) {
      this.rejectUpdate(client, policy.reason, policy.message, policy.operations);
      return;
    }
    this.authority = decoded.projectJSON;
    this.hasAuthority = true;
    const wireProject: Object = payload !== null ? payload : (decoded.projectJSON as Object);
    const relay: Record<string, Object> = {
      'type': 'project-update', 'project': wireProject, 'from': client.username
    };
    this.broadcastExcept(client, relay);
    if (this.callbacks !== null) this.callbacks.onProjectUpdate(JSON.stringify(relay));
  }

  private rejectUpdate(client: ClientState, reason: string, message: string, operations: string[]): void {
    const obj: Record<string, Object> = {
      'type': 'project-update-rejected',
      'reason': reason,
      'message': message,
      'operations': operations
    };
    this.sendSigned(client, obj);
    if (this.callbacks !== null) {
      this.callbacks.onProjectUpdateRejected(client.username, reason, message, operations);
    }
    const now: number = Date.now();
    if (now - client.lastRejectReissue >= REJECT_REISSUE_INTERVAL_MS) {
      client.lastRejectReissue = now;
      if (this.callbacks !== null) this.callbacks.onProjectRequest(client.username);
    }
  }

  /* ------------------------------ 主机推送 ------------------------------ */

  /** 主机广播工程：刷新权威状态并下发无 from 的签名 project-update；返回错误文案或空串 */
  async broadcastProject(projectJson: string, targetUsername: string): Promise<string> {
    if (this.opts === null) return '未在主持协作';
    let value: Object | null = null;
    try {
      value = JSON.parse(projectJson) as Object;
    } catch (_e) {
      return '工程数据不是合法 JSON';
    }
    if (value === null) return '工程数据为空';
    const decoded: DecodedProject = await decodeProjectPayload(value);
    if (!decoded.ok) {
      return decoded.message.length > 0 ? decoded.message : '工程数据无效';
    }
    this.authority = decoded.projectJSON;
    this.hasAuthority = true;
    // 与上游 collaboration-server.js / 安卓 broadcastProject 一致：线上 project 原样携带传入载荷字符串，
    // 接收端（桌面 GUI parseCollabProject / 安卓 / 上游）均兼容字符串与对象形态。
    const wirePayload: Object = projectJson;
    const msg: Record<string, Object> = { 'type': 'project-update', 'project': wirePayload };
    for (const c of this.clients.values()) {
      if (!c.authenticated || c.closed) continue;
      if (targetUsername.length > 0 && c.username !== targetUsername) continue;
      this.sendSigned(c, msg);
    }
    return '';
  }

  broadcastChatFromHost(text: string): void {
    const msg: Record<string, Object> = {
      'type': 'chat',
      'from': this.opts !== null ? this.opts.hostName : '主机',
      'avatar': this.opts !== null ? this.opts.hostAvatar : '🏠',
      'text': text,
      'timestamp': Date.now(),
      'isSelf': false
    };
    this.broadcast(msg);
  }

  /* ------------------------------ 传输层 ------------------------------ */

  private sendJsonUnsigned(client: ClientState, obj: Record<string, Object>): void {
    this.sendText(client, JSON.stringify(obj));
  }

  private sendSigned(client: ClientState, obj: Record<string, Object>): void {
    if (client.sessionKey === null) return;
    const raw: string = JSON.stringify(obj);
    if (raw.length === 0 || raw.charAt(raw.length - 1) !== '}') return;
    const mac: string = toHex(hmacSha256(client.sessionKey, textEncode(raw)));
    const text: string = raw.slice(0, raw.length - 1) + ',"mac":"' + mac + '"}';
    this.sendText(client, text);
  }

  private sendText(client: ClientState, text: string): void {
    this.sendFrame(client, OPCODE_TEXT, textEncode(text));
  }

  private sendFrame(client: ClientState, opcode: number, payload: Uint8Array): void {
    this.sendRaw(client, buildWsFrame(opcode, payload, false));
  }

  private sendRaw(client: ClientState, bytes: Uint8Array): void {
    if (client.closed || client.closing) return;
    // 官方 TCPSendOptions.data 只接受 string | ArrayBuffer；必须转为精确切片的 ArrayBuffer。
    // 同时同一连接经 sendQueue 串行调用 send，避免并发 send 在 netstack 内乱序写入导致 WS 帧交错。
    const data: ArrayBuffer = toExactArrayBuffer(bytes);
    const options: socket.TCPSendOptions = { data: data };
    const conn: socket.TCPSocketConnection = client.conn;
    client.sendQueue.enqueue((): Promise<void> => {
      if (client.closed) return Promise.resolve();
      return conn.send(options);
    });
  }

  /** 先让已排队的字节全部发出，再关闭连接（避免尾包如 /discover 响应、collaboration-ended 被立即 close 丢弃） */
  private closeAfterFlush(client: ClientState): void {
    if (client.closed || client.closing) return;
    client.closing = true;
    const conn: socket.TCPSocketConnection = client.conn;
    client.sendQueue.enqueue((): Promise<void> => {
      return conn.close().catch((_e: Object) => { /* 已关闭 */ });
    });
    setTimeout(() => { this.dropClient(client); }, 1500);
  }

  private dropClient(client: ClientState): void {
    if (client.closed) return;
    client.closing = true;
    try { client.conn.close(); } catch (_e) { /* ignore */ }
    this.handleClose(client);
  }

  private handleClose(client: ClientState): void {
    if (client.closed) return;
    client.closed = true;
    client.closing = true;
    this.clients.delete(client.conn);
    client.queue.clear();
    if (client.authenticated) {
      const left: Record<string, Object> = {
        'type': 'member-left',
        'username': client.username,
        'onlineCount': this.getTotalOnlineCount(),
        'members': this.getRoster()
      };
      this.broadcast(left);
      if (this.callbacks !== null) this.callbacks.onClientLeave(client.username);
    }
  }

  private broadcast(msg: Record<string, Object>): void {
    for (const c of this.clients.values()) {
      if (c.authenticated && !c.closed) this.sendSigned(c, msg);
    }
  }

  private broadcastExcept(except: ClientState, msg: Record<string, Object>): void {
    for (const c of this.clients.values()) {
      if (c === except || !c.authenticated || c.closed) continue;
      this.sendSigned(c, msg);
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      const now: number = Date.now();
      const list: ClientState[] = Array.from(this.clients.values());
      for (const c of list) {
        if (c.closed) continue;
        if (!c.authenticated && now - c.created > UNAUTH_TIMEOUT_MS) {
          this.dropClient(c);
          continue;
        }
        if (now - c.lastSeen > IDLE_TIMEOUT_MS) {
          this.dropClient(c);
          continue;
        }
        this.sendFrame(c, OPCODE_PING, new Uint8Array(0));
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer >= 0) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = -1;
    }
  }

  /* ------------------------------ 房间信息 ------------------------------ */

  private getRoster(): Record<string, Object>[] {
    const roster: Record<string, Object>[] = [{
      'name': this.opts !== null ? this.opts.hostName : '主机',
      'avatar': this.opts !== null ? this.opts.hostAvatar : '🏠',
      'role': 'host'
    }];
    for (const c of this.clients.values()) {
      if (!c.authenticated) continue;
      const member: Record<string, Object> = { 'name': c.username, 'avatar': c.avatar, 'role': 'participant' };
      roster.push(member);
    }
    return roster;
  }

  private getTotalOnlineCount(): number {
    return this.getOnlineCount() + 1;
  }

  private getOnlineCount(): number {
    let n: number = 0;
    for (const c of this.clients.values()) {
      if (c.authenticated) n++;
    }
    return n;
  }

  private uniqueUsername(base: string): string {
    const taken: Map<string, boolean> = new Map();
    for (const c of this.clients.values()) {
      if (c.authenticated && c.username.length > 0) taken.set(c.username, true);
    }
    if (!taken.has(base)) return base;
    let i: number = 2;
    while (taken.has(base + '-' + i)) i++;
    return base + '-' + i;
  }

  getInfo(): Record<string, Object> {
    const o: CollabStartOptions | null = this.opts;
    const info: Record<string, Object> = {
      'ok': true, 'id': this.roomId,
      'roomName': (o !== null ? o.hostName : '主机') + ' 的协作',
      'hostName': o !== null ? o.hostName : '',
      'hostAvatar': o !== null ? o.hostAvatar : '',
      'onlineCount': this.getTotalOnlineCount(),
      'port': o !== null ? o.port : 0,
      'ip': this.advertisedIp,
      'permissions': permissionsToObject(this.perms)
    };
    return info;
  }

  getMembers(): Record<string, Object>[] {
    return this.getRoster();
  }

  getOnlineCountTotal(): number {
    return this.getTotalOnlineCount();
  }

  isRunning(): boolean {
    return this.listening;
  }

  end(): void {
    this.stopHeartbeat();
    this.listening = false;
    const ended: Record<string, Object> = { 'type': 'collaboration-ended', 'reason': 'host-ended' };
    const list: ClientState[] = Array.from(this.clients.values());
    this.clients.clear();
    this.callbacks = null;
    this.authority = null;
    this.hasAuthority = false;
    for (const c of list) {
      if (c.closed) continue;
      if (c.authenticated) {
        // 先把 collaboration-ended 排队发出并等待冲刷后再关闭 TCP，避免尾包丢失
        this.sendSigned(c, ended);
        this.closeAfterFlush(c);
      } else {
        c.closed = true;
        c.closing = true;
        try { c.conn.close(); } catch (_e) { /* ignore */ }
      }
    }
    if (this.server !== null) {
      const srv: socket.TCPSocketServer = this.server;
      this.server = null;
      try {
        srv.close().catch((_e: BusinessError) => { /* ignore */ });
      } catch (_e) { /* ignore */ }
    }
    this.opts = null;
  }
}
