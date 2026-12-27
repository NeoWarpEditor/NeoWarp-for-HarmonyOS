/**
 * CollabClient —— HarmonyOS 版协作「加入者」客户端（协议 v3）
 *
 * 对齐桌面版 src-main/windows/collaboration.js：
 *   - 原始 TCP 升级 WebSocket（不带 Origin 请求头）
 *   - auth-init {version:3} -> auth-challenge（严格校验 version/iterations/nonce/salt）
 *     -> PBKDF2-HMAC-SHA256 210000 次 + HMAC proof -> auth-result 校验 serverProof
 *     -> 派生 sessionKey，认证成功后才进入协作状态
 *   - 认证前丢弃一切非认证消息；认证失败立即断开
 *   - 认证后所有入站消息验签、所有出站消息签名
 *   - 应用层心跳 25s / 70s 超时；连接+认证总超时 10s
 */
import { socket } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import {
  OPCODE_CLOSE, OPCODE_PING, OPCODE_PONG, OPCODE_TEXT,
  ByteQueue, WsFrame, FrameReadResult, tryReadFrame, buildWsFrame,
  textEncode, textDecode, wsAccept
} from './CollabWire';
import {
  AUTH_PROTOCOL_VERSION, AUTH_KDF_ITERATIONS, AUTH_SALT_BYTES, AUTH_NONCE_BYTES, AUTH_KEY_BYTES,
  toHex, fromHex, isHexOfLen, randomBytes, base64Encode, timingSafeEqualBytes,
  hmacSha256, pbkdf2Sha256, concatBytes
} from './CollabCrypto';
import { isPlainObject } from './CollabPolicy';
import { toExactArrayBuffer, applyTcpClientOptions, TcpSendQueue } from './CollabTcpUtil';

const PREAUTH_BUFFER: number = 16 * 1024;
const AUTH_BUFFER: number = 64 * 1024 * 1024;
const CONNECT_AUTH_TIMEOUT_MS: number = 15000;
const PING_INTERVAL_MS: number = 25000;
const PONG_TIMEOUT_MS: number = 70000;

export interface CollabJoinOptions {
  ip: string;
  port: number;
  password: string;
  nickname: string;
  avatar: string;
}

export interface CollabClientCallbacks {
  /** 认证成功（serverProof 校验通过）后回调，参数为 auth-result 原文 */
  onConnected: (msg: string) => void;
  /** 认证后的每条合法（已验签）服务端消息，去掉 mac 字段后的 JSON */
  onMessage: (msg: string) => void;
  onDisconnected: (reason: string) => void;
}

export class CollabClient {
  private sock: socket.TCPSocket | null = null;
  private opts: CollabJoinOptions | null = null;
  private cb: CollabClientCallbacks | null = null;
  private queue: ByteQueue = new ByteQueue();
  private wsUpgraded: boolean = false;
  private authenticated: boolean = false;
  private disposed: boolean = false;
  private joinSettled: boolean = false;
  private phase: string = 'idle';
  private expectedAccept: string = '';
  private connectTimer: number = -1;
  private pingTimer: number = -1;
  private lastPong: number = 0;
  private kdfKey: Uint8Array | null = null;
  private challengeNonce: Uint8Array | null = null;
  private challengeProcessed: boolean = false;
  private sessionKey: Uint8Array | null = null;
  private resolveJoin: ((error: string) => void) | null = null;
  private sendQueue: TcpSendQueue = new TcpSendQueue();
  private msgChain: Promise<void> = Promise.resolve();

  /**
   * 连接并完成认证。
   * 成功 resolve ''，失败 resolve 错误文案（不会 reject，便于上层转成 BridgeEnvelope）。
   */
  join(opts: CollabJoinOptions, cb: CollabClientCallbacks): Promise<string> {
    if (this.sock !== null || this.disposed) return Promise.resolve('已在连接中');
    this.opts = opts;
    this.cb = cb;
    this.queue.clear();
    this.sock = socket.constructTCPSocketInstance();
    const sockRef: socket.TCPSocket = this.sock;
    this.bindEvents(this.sock);
    return new Promise<string>((resolve) => {
      this.resolveJoin = resolve;
      this.connectTimer = setTimeout(() => {
        if (!this.authenticated) this.settleJoin('连接主机超时');
      }, CONNECT_AUTH_TIMEOUT_MS);
      const addr: socket.NetAddress = { address: opts.ip, port: opts.port };
      const connectOpts: socket.TCPConnectOptions = { address: addr, timeout: 10000 };
      this.sock!.connect(connectOpts).then(() => {
        if (this.disposed) return;
        // 官方要求 connect 成功后设置 TCPNoDelay 等 ExtraOptions
        applyTcpClientOptions(sockRef);
        const key: string = base64Encode(randomBytes(16));
        this.expectedAccept = wsAccept(key);
        const req: string =
          'GET / HTTP/1.1\r\n' +
          'Host: ' + opts.ip + ':' + opts.port + '\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Key: ' + key + '\r\n' +
          'Sec-WebSocket-Version: 13\r\n\r\n';
        this.sendRaw(textEncode(req));
        this.phase = 'upgrading';
      }).catch((_e: BusinessError) => {
        this.settleJoin('无法连接主机');
      });
    });
  }

  private bindEvents(s: socket.TCPSocket): void {
    s.on('message', (info: socket.SocketMessageInfo) => {
      if (this.disposed) return;
      this.onData(new Uint8Array(info.message));
    });
    s.on('close', () => {
      this.handleDisconnect('连接已关闭');
    });
    s.on('error', (_e: BusinessError) => {
      this.handleDisconnect('连接错误');
    });
  }

  private settleJoin(error: string): void {
    if (this.joinSettled) return;
    this.joinSettled = true;
    if (this.connectTimer >= 0) {
      clearTimeout(this.connectTimer);
      this.connectTimer = -1;
    }
    const resolve: ((error: string) => void) | null = this.resolveJoin;
    this.resolveJoin = null;
    if (error.length > 0) {
      this.dispose();
    }
    if (resolve !== null) resolve(error);
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPing();
    if (this.connectTimer >= 0) {
      clearTimeout(this.connectTimer);
      this.connectTimer = -1;
    }
    this.queue.clear();
    const sock: socket.TCPSocket | null = this.sock;
    this.sock = null;
    if (sock !== null) {
      try { sock.close(); } catch (_e) { /* ignore */ }
    }
    this.authenticated = false;
    this.wsUpgraded = false;
    this.sessionKey = null;
    this.kdfKey = null;
    this.challengeNonce = null;
    this.phase = 'closed';
  }

  private handleDisconnect(reason: string): void {
    if (this.disposed) return;
    if (!this.joinSettled) {
      this.settleJoin(reason.length > 0 ? reason : '连接失败');
      return;
    }
    const wasAuthenticated: boolean = this.authenticated;
    this.dispose();
    if (wasAuthenticated && this.cb !== null) {
      this.cb.onDisconnected(reason.length > 0 ? reason : '连接已断开');
    }
  }

  private onData(chunk: Uint8Array): void {
    if (this.disposed) return;
    this.queue.append(chunk);
    if (!this.wsUpgraded) {
      if (this.queue.length > PREAUTH_BUFFER) {
        this.handleDisconnect('服务器响应异常');
        return;
      }
      const end: number = this.queue.findHeaderEnd(PREAUTH_BUFFER);
      if (end < 0) return;
      const head: string = textDecode(this.queue.take(end));
      this.handleUpgradeResponse(head);
      if (this.disposed) return;
    }
    if (!this.wsUpgraded) return;
    while (!this.disposed) {
      const limit: number = this.authenticated ? AUTH_BUFFER : PREAUTH_BUFFER;
      if (this.queue.length > limit) {
        this.handleDisconnect('数据过大');
        return;
      }
      const res: FrameReadResult = tryReadFrame(this.queue, limit);
      if (res.status === 0) return;
      if (res.status === 2 || res.frame === null) {
        this.handleDisconnect('协议错误');
        return;
      }
      const frame: WsFrame = res.frame;
      if (frame.opcode === OPCODE_PING) {
        this.sendFrame(OPCODE_PONG, frame.payload);
      } else if (frame.opcode === OPCODE_PONG) {
        // 控制帧 PONG
      } else if (frame.opcode === OPCODE_CLOSE) {
        this.handleDisconnect('主机已断开连接');
      } else if (frame.opcode === OPCODE_TEXT) {
        const text: string = textDecode(frame.payload);
        // 严格按帧顺序串行处理：防止 auth-challenge 的 await PBKDF2 期间后续帧乱序处理
        this.msgChain = this.msgChain.then((): Promise<void> => {
          return this.handleText(text);
        }).catch((_e: Object) => { /* 输入异常隔离 */ });
      }
    }
  }

  private handleUpgradeResponse(head: string): void {
    const lines: string[] = head.split('\r\n');
    if (lines.length === 0 || lines[0].indexOf(' 101') < 0) {
      this.settleJoin('服务器拒绝连接');
      return;
    }
    let accept: string = '';
    for (const line of lines) {
      const idx: number = line.indexOf(':');
      if (idx > 0 && line.slice(0, idx).trim().toLowerCase() === 'sec-websocket-accept') {
        accept = line.slice(idx + 1).trim();
      }
    }
    if (accept.length > 0 && accept !== this.expectedAccept) {
      this.settleJoin('服务器握手校验失败');
      return;
    }
    this.wsUpgraded = true;
    this.phase = 'auth-init';
    const o: CollabJoinOptions = this.opts!;
    const init: Record<string, Object> = {
      'type': 'auth-init',
      'version': AUTH_PROTOCOL_VERSION,
      'nickname': o.nickname || '',
      'avatar': o.avatar || ''
    };
    this.sendJsonUnsigned(init);
  }

  private async handleText(text: string): Promise<void> {
    if (this.disposed) return;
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

    if (!this.authenticated) {
      if (type === 'auth-challenge') {
        await this.handleChallenge(msg);
        return;
      }
      if (type === 'auth-result') {
        this.handleAuthResult(msg, text);
        return;
      }
      if (type === 'pong') return;
      // 认证前丢弃其它消息（project-update/chat/member-* 等）
      return;
    }

    // 认证后：验签
    if (this.sessionKey === null) return;
    const macVal = msg['mac'];
    if (typeof macVal !== 'string') return;
    const macStr: string = macVal as string;
    if (!isHexOfLen(macStr, 64)) return;
    const clean: Record<string, Object> = {};
    for (const k of Object.keys(msg)) {
      if (k !== 'mac') clean[k] = msg[k];
    }
    const raw: string = JSON.stringify(clean);
    const expected: Uint8Array = hmacSha256(this.sessionKey, textEncode(raw));
    const given: Uint8Array | null = fromHex(macStr);
    if (given === null || !timingSafeEqualBytes(given, expected)) {
      // 验签失败：丢弃
      return;
    }
    if (type === 'pong') {
      this.lastPong = Date.now();
      return;
    }
    if (type === 'collaboration-ended') {
      const cb: CollabClientCallbacks | null = this.cb;
      this.dispose();
      if (cb !== null) cb.onMessage(raw);
      return;
    }
    if (this.cb !== null) this.cb.onMessage(raw);
  }

  private async handleChallenge(msg: Record<string, Object>): Promise<void> {
    if (this.challengeProcessed || this.authenticated || this.phase !== 'auth-init') return;
    const verVal = msg['version'];
    const iterVal = msg['iterations'];
    const isV3: boolean = typeof verVal === 'number' && (verVal as number) === AUTH_PROTOCOL_VERSION;
    const isIter: boolean = typeof iterVal === 'number' && (iterVal as number) === AUTH_KDF_ITERATIONS;
    const nonceVal = msg['nonce'];
    const saltVal = msg['salt'];
    const nonceHex: string = typeof nonceVal === 'string' ? nonceVal as string : '';
    const saltHex: string = typeof saltVal === 'string' ? saltVal as string : '';
    if (!isV3 || !isIter) {
      this.settleJoin('认证协议不兼容，请升级 NeoWarp');
      return;
    }
    if (!isHexOfLen(nonceHex, AUTH_NONCE_BYTES * 2) || !isHexOfLen(saltHex, AUTH_SALT_BYTES * 2)) {
      this.settleJoin('认证协议不兼容，请升级 NeoWarp');
      return;
    }
    const nonceBytes: Uint8Array | null = fromHex(nonceHex);
    const saltBytes: Uint8Array | null = fromHex(saltHex);
    if (nonceBytes === null || saltBytes === null) {
      this.settleJoin('认证协议不兼容，请升级 NeoWarp');
      return;
    }
    this.challengeProcessed = true;
    this.phase = 'auth-proof';
    const password: string = this.opts !== null ? this.opts.password : '';
    let key: Uint8Array;
    try {
      key = await pbkdf2Sha256(password, saltBytes, AUTH_KDF_ITERATIONS, AUTH_KEY_BYTES);
    } catch (_e) {
      this.settleJoin('认证密钥派生失败');
      return;
    }
    if (this.disposed) return;
    this.kdfKey = key;
    this.challengeNonce = nonceBytes;
    const proof: string = toHex(hmacSha256(key, nonceBytes));
    const authMsg: Record<string, Object> = { 'type': 'auth', 'proof': proof };
    this.sendJsonUnsigned(authMsg);
  }

  private handleAuthResult(msg: Record<string, Object>, text: string): void {
    const successVal = msg['success'];
    if (successVal !== true) {
      const errVal = msg['error'];
      const err: string = typeof errVal === 'string' && (errVal as string).length > 0 ? errVal as string : '认证失败';
      this.settleJoin(err);
      return;
    }
    const proofVal = msg['serverProof'];
    if (typeof proofVal !== 'string' || !isHexOfLen(proofVal as string, 64) ||
      this.kdfKey === null || this.challengeNonce === null) {
      this.settleJoin('服务器身份校验失败');
      return;
    }
    const expected: Uint8Array = hmacSha256(this.kdfKey, concatBytes(this.challengeNonce, textEncode(':server')));
    const given: Uint8Array | null = fromHex(proofVal as string);
    if (given === null || !timingSafeEqualBytes(given, expected)) {
      this.settleJoin('服务器身份校验失败');
      return;
    }
    this.sessionKey = hmacSha256(this.kdfKey, concatBytes(this.challengeNonce, textEncode(':session')));
    this.authenticated = true;
    this.phase = 'authenticated';
    this.kdfKey = null;
    this.challengeNonce = null;
    this.settleJoin('');
    this.startPing();
    const cb: CollabClientCallbacks | null = this.cb;
    if (cb !== null) {
      cb.onConnected(text);
      cb.onMessage(text);
    }
  }

  /* ------------------------------ 发送 API ------------------------------ */

  sendChat(text: string): void {
    if (!this.authenticated) return;
    const msg: Record<string, Object> = { 'type': 'chat', 'text': text };
    this.sendJsonSigned(msg);
  }

  sendProject(project: string): void {
    if (!this.authenticated) return;
    // 与安卓 JoinClient.sendProjectUpdate 一致：project 直接携带原始载荷 JSON 字符串（服务端兼容字符串与对象）
    let wire: Object = project;
    try {
      JSON.parse(project);
    } catch (_e) {
      const wrapper: Record<string, Object> = { 'format': 'json', 'data': project };
      wire = wrapper;
    }
    const msg: Record<string, Object> = { 'type': 'project-update', 'project': wire };
    this.sendJsonSigned(msg);
  }

  ping(): void {
    if (this.authenticated) {
      const msg: Record<string, Object> = { 'type': 'ping' };
      this.sendJsonSigned(msg);
    }
  }

  private sendJsonUnsigned(obj: Record<string, Object>): void {
    this.sendFrame(OPCODE_TEXT, textEncode(JSON.stringify(obj)));
  }

  private sendJsonSigned(obj: Record<string, Object>): void {
    if (!this.authenticated || this.sessionKey === null) return;
    const raw: string = JSON.stringify(obj);
    if (raw.length === 0 || raw.charAt(raw.length - 1) !== '}') return;
    const mac: string = toHex(hmacSha256(this.sessionKey, textEncode(raw)));
    const text: string = raw.slice(0, raw.length - 1) + ',"mac":"' + mac + '"}';
    this.sendFrame(OPCODE_TEXT, textEncode(text));
  }

  private sendFrame(opcode: number, payload: Uint8Array): void {
    if (this.disposed) return;
    this.sendRaw(buildWsFrame(opcode, payload, true));
  }

  private sendRaw(bytes: Uint8Array): void {
    const sock: socket.TCPSocket | null = this.sock;
    if (sock === null || this.disposed) return;
    // 官方 TCPSendOptions.data 只接受 string | ArrayBuffer；串行队列保证 WS 帧字节流顺序
    const data: ArrayBuffer = toExactArrayBuffer(bytes);
    const options: socket.TCPSendOptions = { data: data };
    this.sendQueue.enqueue((): Promise<void> => {
      if (this.disposed) return Promise.resolve();
      return sock.send(options);
    });
  }

  private startPing(): void {
    this.stopPing();
    this.lastPong = Date.now();
    this.pingTimer = setInterval(() => {
      if (this.disposed) return;
      const now: number = Date.now();
      if (now - this.lastPong > PONG_TIMEOUT_MS) {
        this.handleDisconnect('连接超时');
        return;
      }
      const pingMsg: Record<string, Object> = { 'type': 'ping' };
      this.sendJsonSigned(pingMsg);
    }, PING_INTERVAL_MS);
  }

  private stopPing(): void {
    if (this.pingTimer >= 0) {
      clearInterval(this.pingTimer);
      this.pingTimer = -1;
    }
  }

  isConnected(): boolean {
    return this.authenticated;
  }

  leave(): void {
    this.dispose();
  }
}
