/**
 * CollabCrypto —— 协作协议 v3 密码学原语
 *
 * 与桌面版 src-main/collaboration-server.js 的 Node crypto 实现保持一致：
 *   key         = PBKDF2-HMAC-SHA256(password_utf8, salt_16B, 210000, 32)
 *   proof       = HMAC-SHA256(key, nonce_32B).hex()
 *   serverProof = HMAC-SHA256(key, nonce_32B || ":server").hex()
 *   sessionKey  = HMAC-SHA256(key, nonce_32B || ":session") (32B)
 */
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import { textEncode } from './CollabWire';

export const AUTH_PROTOCOL_VERSION: number = 3;
export const AUTH_KDF_ITERATIONS: number = 210000;
export const AUTH_SALT_BYTES: number = 16;
export const AUTH_NONCE_BYTES: number = 32;
export const AUTH_KEY_BYTES: number = 32;

export function toHex(bytes: Uint8Array): string {
  const hex: string = '0123456789abcdef';
  let out: string = '';
  for (let i = 0; i < bytes.length; i++) {
    const v: number = bytes[i] & 0xff;
    out += hex.charAt((v >> 4) & 0x0f) + hex.charAt(v & 0x0f);
  }
  return out;
}

export function isHexOfLen(s: string, len: number): boolean {
  if (s.length !== len) return false;
  for (let i = 0; i < s.length; i++) {
    const c: number = s.charCodeAt(i);
    const isDigit: boolean = c >= 0x30 && c <= 0x39;
    const isLower: boolean = c >= 0x61 && c <= 0x66;
    const isUpper: boolean = c >= 0x41 && c <= 0x46;
    if (!isDigit && !isLower && !isUpper) return false;
  }
  return true;
}

export function fromHex(hex: string): Uint8Array | null {
  if ((hex.length & 1) !== 0) return null;
  const out: Uint8Array = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const hi: number = hexNibble(hex.charCodeAt(i * 2));
    const lo: number = hexNibble(hex.charCodeAt(i * 2 + 1));
    if (hi < 0 || lo < 0) return null;
    out[i] = ((hi << 4) | lo) & 0xff;
  }
  return out;
}

function hexNibble(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
  return -1;
}

export function randomBytes(len: number): Uint8Array {
  const rnd = cryptoFramework.createRandom();
  const blob = rnd.generateRandomSync(len);
  return new Uint8Array(blob.data);
}

/** 常量时间比较（长度不同直接 false，不进循环泄露内容） */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff: number = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function sha256(bytes: Uint8Array): Uint8Array {
  const md = cryptoFramework.createMd('SHA256');
  md.updateSync({ data: bytes });
  return new Uint8Array(md.digestSync().data);
}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  const gen = cryptoFramework.createSymKeyGenerator('HMAC');
  const symKey = gen.convertKeySync({ data: key });
  const mac = cryptoFramework.createMac('SHA256');
  mac.initSync(symKey);
  mac.updateSync({ data: data });
  return new Uint8Array(mac.doFinalSync().data);
}

/** PBKDF2-HMAC-SHA256（异步，避免 21 万次迭代阻塞主线程） */
export async function pbkdf2Sha256(password: string, salt: Uint8Array, iterations: number, keySize: number): Promise<Uint8Array> {
  const kdf = cryptoFramework.createKdf('PBKDF2|SHA256');
  const spec: cryptoFramework.PBKDF2Spec = {
    algName: 'PBKDF2',
    password: textEncode(password),
    salt: salt,
    iterations: iterations,
    keySize: keySize
  };
  const secret = await kdf.generateSecret(spec);
  return new Uint8Array(secret.data);
}

/** 拼接两个字节数组 */
export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out: Uint8Array = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * 严格 base64 解码：
 *  - 长度必须是 4 的倍数；
 *  - 字符集仅 A-Z a-z 0-9 + /，尾部最多两个 =；
 *  - 非法输入返回 null（绝不静默截断）。
 */
export function base64DecodeStrict(text: string): Uint8Array | null {
  const len: number = text.length;
  if (len === 0) return new Uint8Array(0);
  if ((len & 3) !== 0) return null;
  let pad: number = 0;
  if (text.charAt(len - 1) === '=') pad++;
  if (text.charAt(len - 2) === '=') pad++;
  if (pad === 2) {
    // 两个填充仅允许出现在最后，且倒数第三位不能是填充
  }
  const outLen: number = (len / 4) * 3 - pad;
  const out: Uint8Array = new Uint8Array(outLen);
  let outPos: number = 0;
  for (let i = 0; i < len; i += 4) {
    const c0: number = text.charCodeAt(i);
    const c1: number = text.charCodeAt(i + 1);
    const c2: number = text.charCodeAt(i + 2);
    const c3: number = text.charCodeAt(i + 3);
    const v0: number = b64Value(c0);
    const v1: number = b64Value(c1);
    const isLast: boolean = i + 4 === len;
    let v2: number = 0;
    let v3: number = 0;
    if (c2 === 0x3d) {
      // '=' 只能出现在最后一组，且后面必须是 '='
      if (!isLast || c3 !== 0x3d) return null;
      if (v0 < 0 || v1 < 0) return null;
      v2 = 0;
      v3 = 0;
      out[outPos++] = ((v0 << 2) | (v1 >> 4)) & 0xff;
    } else if (c3 === 0x3d) {
      if (!isLast) return null;
      v2 = b64Value(c2);
      if (v0 < 0 || v1 < 0 || v2 < 0) return null;
      out[outPos++] = ((v0 << 2) | (v1 >> 4)) & 0xff;
      out[outPos++] = (((v1 & 0x0f) << 4) | (v2 >> 2)) & 0xff;
    } else {
      v2 = b64Value(c2);
      v3 = b64Value(c3);
      if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
      out[outPos++] = ((v0 << 2) | (v1 >> 4)) & 0xff;
      out[outPos++] = (((v1 & 0x0f) << 4) | (v2 >> 2)) & 0xff;
      out[outPos++] = (((v2 & 0x03) << 6) | v3) & 0xff;
    }
  }
  return out;
}

function b64Value(c: number): number {
  if (c >= 0x41 && c <= 0x5a) return c - 0x41;
  if (c >= 0x61 && c <= 0x7a) return c - 0x61 + 26;
  if (c >= 0x30 && c <= 0x39) return c - 0x30 + 52;
  if (c === 0x2b) return 62; // '+'
  if (c === 0x2f) return 63; // '/'
  return -1;
}

export function base64Encode(bytes: Uint8Array): string {
  return new util.Base64Helper().encodeToStringSync(bytes);
}
