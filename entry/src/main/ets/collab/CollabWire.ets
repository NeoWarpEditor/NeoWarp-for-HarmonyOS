/**
 * CollabWire —— 协作协议 v3 的字节队列与 WebSocket 帧编解码
 *
 * - ByteQueue：避免大工程载荷（最大 64MB）逐字节塞进 number[] 造成的
 *   巨大内存与耗时开销，统一用 Uint8Array 分块存取。
 * - tryReadFrame：只读取单帧（TEXT 0x1 / PING 0x9 / PONG 0xA / CLOSE 0x8），
 *   不做 continuation（0x0）重组，与桌面版自研解析器一致。
 * - buildWsFrame：服务端发送不 mask，客户端发送必须 mask。
 */
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';

export const WS_MAGIC_STRING: string = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const OPCODE_CONTINUATION: number = 0x0;
export const OPCODE_TEXT: number = 0x1;
export const OPCODE_BINARY: number = 0x2;
export const OPCODE_CLOSE: number = 0x8;
export const OPCODE_PING: number = 0x9;
export const OPCODE_PONG: number = 0xA;

export interface WsFrame {
  opcode: number;
  payload: Uint8Array;
}

export interface FrameReadResult {
  /** 0 = 数据不足；1 = 读到完整帧；2 = 帧非法或超限 */
  status: number;
  frame: WsFrame | null;
}

export function textEncode(s: string): Uint8Array {
  return new util.TextEncoder().encodeInto(s);
}

export function textDecode(b: Uint8Array): string {
  return new util.TextDecoder().decodeToString(b);
}

export function wsAccept(key: string): string {
  const md = cryptoFramework.createMd('SHA1');
  md.updateSync({ data: textEncode(key + WS_MAGIC_STRING) });
  return new util.Base64Helper().encodeToStringSync(md.digestSync().data);
}

/** 字节队列：append 追加分块，peek/take 顺序读取，consume 丢弃前缀 */
export class ByteQueue {
  private chunks: Uint8Array[] = [];
  private firstOffset: number = 0;
  private total: number = 0;

  get length(): number {
    return this.total;
  }

  append(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.total += chunk.length;
  }

  clear(): void {
    this.chunks = [];
    this.firstOffset = 0;
    this.total = 0;
  }

  /** 读取前 n 字节（不消费） */
  peek(n: number): Uint8Array {
    const len: number = Math.min(n, this.total);
    const out: Uint8Array = new Uint8Array(len);
    let copied: number = 0;
    let ci: number = 0;
    while (copied < len && ci < this.chunks.length) {
      const chunk: Uint8Array = this.chunks[ci];
      const start: number = ci === 0 ? this.firstOffset : 0;
      const avail: number = chunk.length - start;
      const take: number = Math.min(avail, len - copied);
      out.set(chunk.subarray(start, start + take), copied);
      copied += take;
      ci++;
    }
    return out;
  }

  /** 丢弃前 n 字节 */
  consume(n: number): void {
    if (n <= 0) return;
    let remaining: number = Math.min(n, this.total);
    const want: number = remaining;
    while (remaining > 0 && this.chunks.length > 0) {
      const first: Uint8Array = this.chunks[0];
      const avail: number = first.length - this.firstOffset;
      if (remaining >= avail) {
        remaining -= avail;
        this.chunks.shift();
        this.firstOffset = 0;
      } else {
        this.firstOffset += remaining;
        remaining = 0;
      }
    }
    this.total -= (want - remaining);
    if (this.total < 0) this.total = 0;
  }

  /** 取出并消费前 n 字节 */
  take(n: number): Uint8Array {
    const out: Uint8Array = this.peek(n);
    this.consume(out.length);
    return out;
  }

  /** 在可用字节前 limit 范围内查找 \r\n\r\n，返回结束位置（含 4 字节）或 -1 */
  findHeaderEnd(limit: number): number {
    const len: number = Math.min(limit, this.total);
    if (len < 4) return -1;
    const data: Uint8Array = this.peek(len);
    for (let i = 0; i + 3 < len; i++) {
      if (data[i] === 0x0d && data[i + 1] === 0x0a && data[i + 2] === 0x0d && data[i + 3] === 0x0a) {
        return i + 4;
      }
    }
    return -1;
  }
}

/**
 * 尝试从队列读取一个完整帧。
 * @param maxPayload 单帧净荷上限（认证前 16KB / 认证后 64MB）
 */
export function tryReadFrame(queue: ByteQueue, maxPayload: number): FrameReadResult {
  if (queue.length < 2) {
    const need: FrameReadResult = { status: 0, frame: null };
    return need;
  }
  const head: Uint8Array = queue.peek(2);
  const opcode: number = head[0] & 0x0f;
  const masked: boolean = (head[1] & 0x80) !== 0;
  let len: number = head[1] & 0x7f;
  let pos: number = 2;
  if (len === 126) {
    if (queue.length < 4) {
      const need: FrameReadResult = { status: 0, frame: null };
      return need;
    }
    const h4: Uint8Array = queue.peek(4);
    len = (h4[2] << 8) | h4[3];
    pos = 4;
  } else if (len === 127) {
    if (queue.length < 10) {
      const need: FrameReadResult = { status: 0, frame: null };
      return need;
    }
    const h10: Uint8Array = queue.peek(10);
    // 高 32 位非 0 说明帧超过 4GB，直接判非法
    if (h10[2] !== 0 || h10[3] !== 0 || h10[4] !== 0 || h10[5] !== 0) {
      const bad: FrameReadResult = { status: 2, frame: null };
      return bad;
    }
    len = (((h10[6] << 24) | (h10[7] << 16) | (h10[8] << 8) | h10[9]) >>> 0);
    pos = 10;
  }
  if (len > maxPayload) {
    const bad: FrameReadResult = { status: 2, frame: null };
    return bad;
  }
  const maskLen: number = masked ? 4 : 0;
  const totalLen: number = pos + maskLen + len;
  if (queue.length < totalLen) {
    const need: FrameReadResult = { status: 0, frame: null };
    return need;
  }
  const raw: Uint8Array = queue.take(totalLen);
  const payload: Uint8Array = raw.slice(pos + maskLen, totalLen);
  if (masked) {
    for (let i = 0; i < payload.length; i++) {
      payload[i] = payload[i] ^ raw[pos + (i & 3)];
    }
  }
  const frame: WsFrame = { opcode: opcode, payload: payload };
  const ok: FrameReadResult = { status: 1, frame: frame };
  return ok;
}

/** 构造 WebSocket 帧；mask=true 供客户端发送 */
export function buildWsFrame(opcode: number, payload: Uint8Array, mask: boolean): Uint8Array {
  const len: number = payload.length;
  let headerLen: number = 2;
  if (len > 65535) {
    headerLen += 8;
  } else if (len > 125) {
    headerLen += 2;
  }
  const maskLen: number = mask ? 4 : 0;
  const total: number = headerLen + maskLen + len;
  const out: Uint8Array = new Uint8Array(total);
  out[0] = (0x80 | opcode) & 0xff;
  let p: number = 1;
  const maskBit: number = mask ? 0x80 : 0;
  if (len <= 125) {
    out[p++] = (maskBit | len) & 0xff;
  } else if (len <= 65535) {
    out[p++] = (maskBit | 126) & 0xff;
    out[p++] = (len >> 8) & 0xff;
    out[p++] = len & 0xff;
  } else {
    out[p++] = (maskBit | 127) & 0xff;
    // 64 位大端长度：高 32 位为 0
    out[p++] = 0;
    out[p++] = 0;
    out[p++] = 0;
    out[p++] = 0;
    out[p++] = (len >>> 24) & 0xff;
    out[p++] = (len >>> 16) & 0xff;
    out[p++] = (len >>> 8) & 0xff;
    out[p++] = len & 0xff;
  }
  if (mask) {
    // RFC 6455 5.3：客户端 mask key 需来自不可预测的强随机源（不用 Math.random）
    const rnd: Uint8Array = new Uint8Array(cryptoFramework.createRandom().generateRandomSync(4).data);
    out.set(rnd, p);
    p += 4;
    for (let i = 0; i < len; i++) {
      out[p + i] = (payload[i] ^ rnd[i & 3]) & 0xff;
    }
  } else {
    out.set(payload, p);
  }
  return out;
}
