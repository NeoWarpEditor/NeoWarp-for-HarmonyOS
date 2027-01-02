/* ==========================================================================
 * NeoWarp 网页版 — 编辑器 EditorPreload 浏览器实现
 * 除了满足 scratch-gui 的契约，还把工程读写能力注册为宿主的 editor 服务，
 * 供 AI 助手、任务管理器、项目分析等子窗口远程调用。
 * ========================================================================== */
(function (global) {
  'use strict';

  /* ---------- TurboWarp 压缩 project.json 解压（LZString 全格式） ----------
 TurboWarp / NeoWarp 为绕开 Scratch 的 5MB project.json 限制，会把 zip 内的
 project.json 用 LZString 压缩。真机从手机接续过来的 sb3 里，内容以 "+wN..."
 开头（compressToUTF16 的首字符恰为 '+'），也可能是 base64 / URI / 原始格式。
 只在 fixZip 里解压，但「接续自动打开」走 scratch-parser → fixJSON 路径，
 直接 JSON.parse 压缩串，导致 "Unexpected token '+'" / "Unexpected end of JSON input"。
 这里尝试 LZString 全部解压方法，逐一用 JSON.parse 校验，返回第一个合法结果。
 实现由 vendor/lz-string.min.js 提供，fixZip 与 fixJSON 两处都会调用本函数。 */
  function looksLikeProjectJson (text) {
    return typeof text === 'string' && /^\s*[\[{]/.test(text);
  }

  function validProjectJson (text) {
    if (!looksLikeProjectJson(text)) return false;
    try { JSON.parse(text); return true; } catch (_e) { return false; }
  }

  global.__nwDecompressProjectJson = function (text) {
    if (typeof text !== 'string' || text.length === 0) return text;
    if (validProjectJson(text)) return text;
    var LZ = global.LZString;
    if (!LZ) return text;

    // 候选文本：原串优先；再补 latin1<->utf8 往返修复版本，应对压缩串在
    // 手机端以错误编码写入 zip、被 JSZip 按 UTF-8 误读的情况。
    var candidates = [text];
    try {
      var asLatin1 = unescape(encodeURIComponent(text));       // utf8 字节 → latin1 串
      if (asLatin1 !== text) candidates.push(asLatin1);
      var asUtf8 = decodeURIComponent(escape(text));           // latin1 串 → utf8
      if (asUtf8 !== text && candidates.indexOf(asUtf8) < 0) candidates.push(asUtf8);
    } catch (_e) { /* 编码不可逆时忽略该候选 */ }

    var methods = ['decompressFromUTF16', 'decompressFromBase64',
      'decompressFromEncodedURIComponent', 'decompress'];
    for (var c = 0; c < candidates.length; c++) {
      for (var m = 0; m < methods.length; m++) {
        if (typeof LZ[methods[m]] !== 'function') continue;
        try {
          var out = LZ[methods[m]](candidates[c]);
          if (validProjectJson(out)) return out;
        } catch (_e) { /* 换下一个方法 */ }
      }
    }
    return text;
  };

  var NW = global.NW || (global.NW = {});
  var util = NW.util;
  var storage = NW.storage;

  /* ------------------------ .npnp 加密项目读写 ------------------------
 与桌面版 NeoWarp（src-main/windows/editor.js）的 encryptNpnp / decryptNpnp
 完全一致：
 magic = "NPNP\x01"（5 字节）
 salt = 16 字节，iv = 12 字节，authTag = 16 字节
 key = PBKDF2-HMAC-SHA512(password_utf8, salt, 100000, 32)
 cipher = AES-256-GCM(key, iv, 明文)
 文件布局 = magic | salt | iv | authTag | 密文
 优先使用 WebCrypto（crypto.subtle）；不可用时回退内置纯 JS 实现。 */
  var NPNP_MAGIC = [0x4E, 0x50, 0x4E, 0x50, 0x01];
  var NPNP_SALT_LENGTH = 16;
  var NPNP_IV_LENGTH = 12;
  var NPNP_TAG_LENGTH = 16;
  var NPNP_ITERATIONS = 100000;
  var NPNP_HEADER_LENGTH = 5 + NPNP_SALT_LENGTH + NPNP_IV_LENGTH + NPNP_TAG_LENGTH;

  function npnpToBytes (data) {
    if (!data) return new Uint8Array(0);
    if (data instanceof Uint8Array) return data;
    if (typeof ArrayBuffer !== 'undefined') {
      if (data instanceof ArrayBuffer) return new Uint8Array(data);
      if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (typeof data.length === 'number') return new Uint8Array(data);
    return new Uint8Array(0);
  }

  function npnpHasMagic (bytes) {
    if (!bytes || bytes.length < 5) return false;
    for (var i = 0; i < 5; i++) {
      if (bytes[i] !== NPNP_MAGIC[i]) return false;
    }
    return true;
  }

  function isNpnpFile (name, bytes) {
    return /\.npnp$/i.test(String(name || '')) || npnpHasMagic(bytes);
  }

  /* -------- .viewsb3 只读分享容器解密（对齐上游 src-main/viewsb3-format.js） -------- */
  var VSB3_PWD = 'neowarp-viewsb3-viewonly-v1';
  function hasViewSb3Magic (bytes) {
    if (!bytes || bytes.length < 5) return false;
    if (bytes[0] !== 0x56 || bytes[1] !== 0x53 || bytes[2] !== 0x42 || bytes[3] !== 0x33) return false;
    return bytes[4] === 1 || bytes[4] === 2;
  }

  function concatBytes (a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  async function decryptViewSb3Bytes (data) {
    var bytes = npnpToBytes(data);
    if (!hasViewSb3Magic(bytes)) throw new Error('不是有效的 .viewsb3 文件');
    var subtle = npnpGetSubtle();
    if (!subtle) throw new Error('当前环境不支持 .viewsb3 解密');
    var version = bytes[4];
    var salt, iv, tag, cipherText, iterations;
    if (version === 1) {
      if (bytes.length < 33) throw new Error('.viewsb3 文件不完整');
      salt = npnpUtf8('NeoWarpViewSb3FixedSalt2024');
      iv = bytes.slice(5, 17);
      tag = bytes.slice(17, 33);
      cipherText = bytes.slice(33);
      iterations = 10000;
    } else {
      if (bytes.length < 49) throw new Error('.viewsb3 文件不完整');
      salt = bytes.slice(5, 21);
      iv = bytes.slice(21, 33);
      tag = bytes.slice(33, 49);
      cipherText = bytes.slice(49);
      iterations = 310000;
    }
    var baseKey = await subtle.importKey('raw', npnpUtf8(VSB3_PWD), 'PBKDF2', false, ['deriveKey']);
    var key = await subtle.deriveKey(
      { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
      baseKey, { name: 'AES-GCM', length: 256 }, false, ['decrypt']
    );
    // WebCrypto AES-GCM 要求密文末尾拼接 16B 认证标签
    var sealed = concatBytes(cipherText, tag);
    var plain = await subtle.decrypt({ name: 'AES-GCM', iv: iv }, key, sealed);
    return new Uint8Array(plain);
  }

  /* .viewsb3 只读分享容器加密（v2：随机 salt 16B + iv 12B，PBKDF2-SHA256 310000 轮，
 与 decryptViewSb3Bytes 的 v2 分支一一对称） */
  async function encryptViewSb3Bytes (data) {
    var plain = npnpToBytes(data);
    var subtle = npnpGetSubtle();
    if (!subtle) throw new Error('当前环境不支持 .viewsb3 加密');
    var salt = npnpRandomBytes(16);
    var iv = npnpRandomBytes(12);
    var baseKey = await subtle.importKey('raw', npnpUtf8(VSB3_PWD), 'PBKDF2', false, ['deriveKey']);
    var key = await subtle.deriveKey(
      { name: 'PBKDF2', salt: salt, iterations: 310000, hash: 'SHA-256' },
      baseKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt']
    );
    var sealed = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, plain));
    if (sealed.length < 16) throw new Error('.viewsb3 加密失败');
    var cipherText = sealed.subarray(0, sealed.length - 16);
    var tag = sealed.subarray(sealed.length - 16);
    var out = new Uint8Array(49 + cipherText.length);
    out[0] = 0x56; out[1] = 0x53; out[2] = 0x42; out[3] = 0x33; out[4] = 2;
    out.set(salt, 5);
    out.set(iv, 21);
    out.set(tag, 33);
    out.set(cipherText, 49);
    return out;
  }

  async function buildViewOnlyResult (id, pname, rawBytes) {
    try {
      var plain = await decryptViewSb3Bytes(rawBytes);
      return { data: plain, name: pname, type: 'file', isViewOnly: true };
    } catch (e) {
      return { data: null, name: pname, type: 'file', isViewOnly: true,
               error: 'Failed to open .viewsb3 file' };
    }
  }

  function npnpUtf8 (text) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(text));
    var s = String(text);
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
      else out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    }
    return new Uint8Array(out);
  }

  function npnpRandomBytes (len) {
    var out = new Uint8Array(len);
    if (global.crypto && typeof global.crypto.getRandomValues === 'function') {
      global.crypto.getRandomValues(out);
      return out;
    }
    for (var i = 0; i < len; i++) out[i] = Math.floor(Math.random() * 256);
    return out;
  }

  function npnpGetSubtle () {
    try {
      if (global.crypto && global.crypto.subtle &&
          typeof global.crypto.subtle.importKey === 'function' &&
          typeof global.crypto.subtle.deriveKey === 'function' &&
          typeof global.crypto.subtle.encrypt === 'function' &&
          typeof global.crypto.subtle.decrypt === 'function') {
        return global.crypto.subtle;
      }
    } catch (_e) { /* no-op */ }
    return null;
  }

  /* -------- 纯 JS 兜底：SHA-512 / HMAC-SHA512 / PBKDF2-HMAC-SHA512 -------- */
  var _npnpSha512K = [
    0x428a2f98, 0xd728ae22, 0x71374491, 0x23ef65cd, 0xb5c0fbcf, 0xec4d3b2f, 0xe9b5dba5, 0x8189dbbc,
    0x3956c25b, 0xf348b538, 0x59f111f1, 0xb605d019, 0x923f82a4, 0xaf194f9b, 0xab1c5ed5, 0xda6d8118,
    0xd807aa98, 0xa3030242, 0x12835b01, 0x45706fbe, 0x243185be, 0x4ee4b28c, 0x550c7dc3, 0xd5ffb4e2,
    0x72be5d74, 0xf27b896f, 0x80deb1fe, 0x3b1696b1, 0x9bdc06a7, 0x25c71235, 0xc19bf174, 0xcf692694,
    0xe49b69c1, 0x9ef14ad2, 0xefbe4786, 0x384f25e3, 0x0fc19dc6, 0x8b8cd5b5, 0x240ca1cc, 0x77ac9c65,
    0x2de92c6f, 0x592b0275, 0x4a7484aa, 0x6ea6e483, 0x5cb0a9dc, 0xbd41fbd4, 0x76f988da, 0x831153b5,
    0x983e5152, 0xee66dfab, 0xa831c66d, 0x2db43210, 0xb00327c8, 0x98fb213f, 0xbf597fc7, 0xbeef0ee4,
    0xc6e00bf3, 0x3da88fc2, 0xd5a79147, 0x930aa725, 0x06ca6351, 0xe003826f, 0x14292967, 0x0a0e6e70,
    0x27b70a85, 0x46d22ffc, 0x2e1b2138, 0x5c26c926, 0x4d2c6dfc, 0x5ac42aed, 0x53380d13, 0x9d95b3df,
    0x650a7354, 0x8baf63de, 0x766a0abb, 0x3c77b2a8, 0x81c2c92e, 0x47edaee6, 0x92722c85, 0x1482353b,
    0xa2bfe8a1, 0x4cf10364, 0xa81a664b, 0xbc423001, 0xc24b8b70, 0xd0f89791, 0xc76c51a3, 0x0654be30,
    0xd192e819, 0xd6ef5218, 0xd6990624, 0x5565a910, 0xf40e3585, 0x5771202a, 0x106aa070, 0x32bbd1b8,
    0x19a4c116, 0xb8d2d0c8, 0x1e376c08, 0x5141ab53, 0x2748774c, 0xdf8eeb99, 0x34b0bcb5, 0xe19b48a8,
    0x391c0cb3, 0xc5c95a63, 0x4ed8aa4a, 0xe3418acb, 0x5b9cca4f, 0x7763e373, 0x682e6ff3, 0xd6b2b8a3,
    0x748f82ee, 0x5defb2fc, 0x78a5636f, 0x43172f60, 0x84c87814, 0xa1f0ab72, 0x8cc70208, 0x1a6439ec,
    0x90befffa, 0x23631e28, 0xa4506ceb, 0xde82bde9, 0xbef9a3f7, 0xb2c67915, 0xc67178f2, 0xe372532b,
    0xca273ece, 0xea26619c, 0xd186b8c7, 0x21c0c207, 0xeada7dd6, 0xcde0eb1e, 0xf57d4f7f, 0xee6ed178,
    0x06f067aa, 0x72176fba, 0x0a637dc5, 0xa2c898a6, 0x113f9804, 0xbef90dae, 0x1b710b35, 0x131c471b,
    0x28db77f5, 0x23047d84, 0x32caab7b, 0x40c72493, 0x3c9ebe0a, 0x15c9bebc, 0x431d67c4, 0x9c100d4c,
    0x4cc5d4be, 0xcb3e42b6, 0x597f299c, 0xfc657e2a, 0x5fcb6fab, 0x3ad6faec, 0x6c44198c, 0x4a475817
  ];
  var _npnpShaW = new Uint32Array(160);

  function npnpSha512InitState () {
    return new Uint32Array([
      0x6a09e667, 0xf3bcc908, 0xbb67ae85, 0x84caa73b,
      0x3c6ef372, 0xfe94f82b, 0xa54ff53a, 0x5f1d36f1,
      0x510e527f, 0xade682d1, 0x9b05688c, 0x2b3e6c1f,
      0x1f83d9ab, 0xfb41bd6b, 0x5be0cd19, 0x137e2179
    ]);
  }

  function npnpSha512Compress (state, block, off) {
    var W = _npnpShaW;
    var i;
    for (i = 0; i < 16; i++) {
      var p = off + (i << 3);
      W[i << 1] = ((block[p] << 24) | (block[p + 1] << 16) | (block[p + 2] << 8) | block[p + 3]) >>> 0;
      W[(i << 1) + 1] = ((block[p + 4] << 24) | (block[p + 5] << 16) | (block[p + 6] << 8) | block[p + 7]) >>> 0;
    }
    for (i = 16; i < 80; i++) {
      var xh = W[(i - 15) << 1];
      var xl = W[((i - 15) << 1) + 1];
      var s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
      var s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
      var yh = W[(i - 2) << 1];
      var yl = W[((i - 2) << 1) + 1];
      var s1h = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6);
      var s1l = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26));
      var wlo = (W[((i - 16) << 1) + 1] >>> 0) + (s0l >>> 0) +
        (W[((i - 7) << 1) + 1] >>> 0) + (s1l >>> 0);
      var whi = (W[(i - 16) << 1] >>> 0) + (s0h >>> 0) +
        (W[(i - 7) << 1] >>> 0) + (s1h >>> 0) + ((wlo / 4294967296) | 0);
      W[i << 1] = whi >>> 0;
      W[(i << 1) + 1] = wlo >>> 0;
    }
    var ah = state[0], al = state[1], bh = state[2], bl = state[3];
    var ch = state[4], cl = state[5], dh = state[6], dl = state[7];
    var eh = state[8], el = state[9], fh = state[10], fl = state[11];
    var gh = state[12], gl = state[13], hh = state[14], hl = state[15];
    for (i = 0; i < 80; i++) {
      var S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
      var S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
      var chh = (eh & fh) ^ (~eh & gh);
      var chl = (el & fl) ^ (~el & gl);
      var t1lo = (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) +
        (_npnpSha512K[(i << 1) + 1] >>> 0) + (W[(i << 1) + 1] >>> 0);
      var t1hi = (hh >>> 0) + (S1h >>> 0) + (chh >>> 0) +
        (_npnpSha512K[i << 1] >>> 0) + (W[i << 1] >>> 0) + ((t1lo / 4294967296) | 0);
      var t1l = t1lo >>> 0;
      var t1h = t1hi >>> 0;
      var S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
      var S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
      var majh = (ah & bh) ^ (ah & ch) ^ (bh & ch);
      var majl = (al & bl) ^ (al & cl) ^ (bl & cl);
      var t2lo = (S0l >>> 0) + (majl >>> 0);
      var t2hi = (S0h >>> 0) + (majh >>> 0) + ((t2lo / 4294967296) | 0);
      var t2l = t2lo >>> 0;
      var t2h = t2hi >>> 0;
      var neLo = (dl >>> 0) + t1l;
      var neHi = (dh >>> 0) + t1h + ((neLo / 4294967296) | 0);
      var naLo = t1l + t2l;
      var naHi = t1h + t2h + ((naLo / 4294967296) | 0);
      hh = gh; hl = gl;
      gh = fh; gl = fl;
      fh = eh; fl = el;
      eh = neHi >>> 0; el = neLo >>> 0;
      dh = ch; dl = cl;
      ch = bh; cl = bl;
      bh = ah; bl = al;
      ah = naHi >>> 0; al = naLo >>> 0;
    }
    var add = [ah, al, bh, bl, ch, cl, dh, dl, eh, el, fh, fl, gh, gl, hh, hl];
    for (i = 0; i < 16; i += 2) {
      var slo = (state[i + 1] >>> 0) + (add[i + 1] >>> 0);
      var shi = (state[i] >>> 0) + (add[i] >>> 0) + ((slo / 4294967296) | 0);
      state[i] = shi >>> 0;
      state[i + 1] = slo >>> 0;
    }
  }

  function npnpSha512Bytes (msg) {
    var state = npnpSha512InitState();
    var len = msg.length;
    var full = len - (len % 128);
    var i;
    for (i = 0; i < full; i += 128) npnpSha512Compress(state, msg, i);
    var rem = len - full;
    var tailLen = rem < 112 ? 128 : 256;
    var tail = new Uint8Array(tailLen);
    for (i = 0; i < rem; i++) tail[i] = msg[full + i];
    tail[rem] = 0x80;
    var bitLen = len * 8;
    var bitsLo = bitLen >>> 0;
    var bitsHi = Math.floor(bitLen / 4294967296) >>> 0;
    tail[tailLen - 8] = (bitsHi >>> 24) & 0xff;
    tail[tailLen - 7] = (bitsHi >>> 16) & 0xff;
    tail[tailLen - 6] = (bitsHi >>> 8) & 0xff;
    tail[tailLen - 5] = bitsHi & 0xff;
    tail[tailLen - 4] = (bitsLo >>> 24) & 0xff;
    tail[tailLen - 3] = (bitsLo >>> 16) & 0xff;
    tail[tailLen - 2] = (bitsLo >>> 8) & 0xff;
    tail[tailLen - 1] = bitsLo & 0xff;
    for (i = 0; i < tailLen; i += 128) npnpSha512Compress(state, tail, i);
    var out = new Uint8Array(64);
    for (i = 0; i < 8; i++) {
      var hi = state[i * 2];
      var lo = state[i * 2 + 1];
      out[i * 8] = (hi >>> 24) & 0xff;
      out[i * 8 + 1] = (hi >>> 16) & 0xff;
      out[i * 8 + 2] = (hi >>> 8) & 0xff;
      out[i * 8 + 3] = hi & 0xff;
      out[i * 8 + 4] = (lo >>> 24) & 0xff;
      out[i * 8 + 5] = (lo >>> 16) & 0xff;
      out[i * 8 + 6] = (lo >>> 8) & 0xff;
      out[i * 8 + 7] = lo & 0xff;
    }
    return out;
  }

  var _npnpSha512Pad192 = (function () {
    var p = new Uint8Array(128);
    p[64] = 0x80;
    // 总消息长度 128 + 64 = 192 字节 = 1536 bit = 0x600
    p[126] = 0x06;
    return p;
  })();
  var _npnpSha512Pad192Tail = _npnpSha512Pad192.subarray(64);

  function npnpHmacSha512 (key, msg) {
    var k = key.length > 128 ? npnpSha512Bytes(key) : key;
    var ipad = new Uint8Array(128);
    var opad = new Uint8Array(128);
    var i;
    for (i = 0; i < 128; i++) {
      var kb = i < k.length ? k[i] : 0;
      ipad[i] = kb ^ 0x36;
      opad[i] = kb ^ 0x5c;
    }
    var inner = new Uint8Array(128 + msg.length);
    inner.set(ipad, 0);
    inner.set(msg, 128);
    var innerHash = npnpSha512Bytes(inner);
    var outer = new Uint8Array(192);
    outer.set(opad, 0);
    outer.set(innerHash, 128);
    return npnpSha512Bytes(outer);
  }

  function npnpHmacSha512Prepare (key) {
    var k = key.length > 128 ? npnpSha512Bytes(key) : key;
    var ipad = new Uint8Array(128);
    var opad = new Uint8Array(128);
    for (var i = 0; i < 128; i++) {
      var kb = i < k.length ? k[i] : 0;
      ipad[i] = kb ^ 0x36;
      opad[i] = kb ^ 0x5c;
    }
    var inner = npnpSha512InitState();
    npnpSha512Compress(inner, ipad, 0);
    var outer = npnpSha512InitState();
    npnpSha512Compress(outer, opad, 0);
    return { inner: inner, outer: outer };
  }

  function npnpHmacSha512Prepared64 (prep, msg, out, scratch) {
    // 内层：ipad 块（预计算）+ 第二个块（64 字节消息 + 0x80 填充 + 192 字节长度）
    var block = scratch.block;
    block.set(msg, 0);
    block.set(_npnpSha512Pad192Tail, 64);
    var st = scratch.inner;
    st.set(prep.inner);
    npnpSha512Compress(st, block, 0);
    var digest = scratch.digest;
    for (var i = 0; i < 8; i++) {
      var hi = st[i * 2];
      var lo = st[i * 2 + 1];
      digest[i * 8] = (hi >>> 24) & 0xff;
      digest[i * 8 + 1] = (hi >>> 16) & 0xff;
      digest[i * 8 + 2] = (hi >>> 8) & 0xff;
      digest[i * 8 + 3] = hi & 0xff;
      digest[i * 8 + 4] = (lo >>> 24) & 0xff;
      digest[i * 8 + 5] = (lo >>> 16) & 0xff;
      digest[i * 8 + 6] = (lo >>> 8) & 0xff;
      digest[i * 8 + 7] = lo & 0xff;
    }
    // 外层：opad 块（预计算）+ 第二个块（64 字节摘要 + 0x80 填充 + 192 字节长度）
    block.set(digest, 0);
    block.set(_npnpSha512Pad192Tail, 64);
    var ost = scratch.outer;
    ost.set(prep.outer);
    npnpSha512Compress(ost, block, 0);
    for (var j = 0; j < 8; j++) {
      var ohi = ost[j * 2];
      var olo = ost[j * 2 + 1];
      out[j * 8] = (ohi >>> 24) & 0xff;
      out[j * 8 + 1] = (ohi >>> 16) & 0xff;
      out[j * 8 + 2] = (ohi >>> 8) & 0xff;
      out[j * 8 + 3] = ohi & 0xff;
      out[j * 8 + 4] = (olo >>> 24) & 0xff;
      out[j * 8 + 5] = (olo >>> 16) & 0xff;
      out[j * 8 + 6] = (olo >>> 8) & 0xff;
      out[j * 8 + 7] = olo & 0xff;
    }
    return out;
  }

  function npnpPbkdf2Sha512 (passwordBytes, salt, iterations, keyLen) {
    var prep = npnpHmacSha512Prepare(passwordBytes);
    var first = new Uint8Array(salt.length + 4);
    first.set(salt, 0);
    first[salt.length] = 0;
    first[salt.length + 1] = 0;
    first[salt.length + 2] = 0;
    first[salt.length + 3] = 1;
    var u = npnpHmacSha512(passwordBytes, first);
    var t = new Uint8Array(u);
    var next = new Uint8Array(64);
    var scratch = {
      inner: new Uint32Array(16),
      outer: new Uint32Array(16),
      digest: new Uint8Array(64),
      block: new Uint8Array(128)
    };
    for (var i = 1; i < iterations; i++) {
      npnpHmacSha512Prepared64(prep, u, next, scratch);
      var tmp = u;
      u = next;
      next = tmp;
      for (var j = 0; j < 64; j++) t[j] ^= u[j];
    }
    return t.slice(0, keyLen);
  }

  /* -------- 纯 JS 兜底：AES-256-GCM -------- */
  var _npnpAesSbox = (function () {
    var sbox = new Uint8Array(256);
    var p = 1;
    var q = 1;
    var x;
    do {
      p = (p ^ (p << 1) ^ ((p & 0x80) ? 0x1B : 0)) & 0xFF;
      q ^= q << 1;
      q ^= q << 2;
      q ^= q << 4;
      q &= 0xFF;
      if (q & 0x80) q ^= 0x09;
      x = (q ^ ((q << 1) | (q >>> 7)) ^ ((q << 2) | (q >>> 6)) ^
        ((q << 3) | (q >>> 5)) ^ ((q << 4) | (q >>> 4))) & 0xFF;
      sbox[p] = (x ^ 0x63) & 0xFF;
    } while (p !== 1);
    sbox[0] = 0x63;
    return sbox;
  })();

  function npnpAesXtime (x) {
    return ((x << 1) ^ ((x & 0x80) ? 0x1B : 0)) & 0xFF;
  }

  function npnpAes256ExpandKey (key) {
    var rk = new Uint8Array(240);
    rk.set(key, 0);
    var rcon = 0x01;
    var bytes = 32;
    var temp = new Uint8Array(4);
    while (bytes < 240) {
      temp[0] = rk[bytes - 4];
      temp[1] = rk[bytes - 3];
      temp[2] = rk[bytes - 2];
      temp[3] = rk[bytes - 1];
      if (bytes % 32 === 0) {
        var t0 = temp[0];
        temp[0] = _npnpAesSbox[temp[1]] ^ rcon;
        temp[1] = _npnpAesSbox[temp[2]];
        temp[2] = _npnpAesSbox[temp[3]];
        temp[3] = _npnpAesSbox[t0];
        rcon = npnpAesXtime(rcon);
      } else if (bytes % 32 === 16) {
        temp[0] = _npnpAesSbox[temp[0]];
        temp[1] = _npnpAesSbox[temp[1]];
        temp[2] = _npnpAesSbox[temp[2]];
        temp[3] = _npnpAesSbox[temp[3]];
      }
      for (var i = 0; i < 4; i++) {
        rk[bytes] = rk[bytes - 32] ^ temp[i];
        bytes++;
      }
    }
    return rk;
  }

  var _npnpAesS = new Uint8Array(16);
  var _npnpAesT = new Uint8Array(16);

  function npnpAes256EncryptBlock (rk, input, out) {
    var s = _npnpAesS;
    var t = _npnpAesT;
    var i;
    for (i = 0; i < 16; i++) s[i] = input[i] ^ rk[i];
    var round;
    var r;
    var c;
    for (round = 1; round <= 13; round++) {
      // SubBytes + ShiftRows
      for (r = 0; r < 4; r++) {
        for (c = 0; c < 4; c++) {
          t[r + (c << 2)] = _npnpAesSbox[s[r + (((c + r) & 3) << 2)]];
        }
      }
      // MixColumns + AddRoundKey
      var base = round << 4;
      for (c = 0; c < 4; c++) {
        var o = c << 2;
        var a0 = t[o];
        var a1 = t[o + 1];
        var a2 = t[o + 2];
        var a3 = t[o + 3];
        var u = a0 ^ a1 ^ a2 ^ a3;
        s[o] = a0 ^ u ^ npnpAesXtime(a0 ^ a1) ^ rk[base + o];
        s[o + 1] = a1 ^ u ^ npnpAesXtime(a1 ^ a2) ^ rk[base + o + 1];
        s[o + 2] = a2 ^ u ^ npnpAesXtime(a2 ^ a3) ^ rk[base + o + 2];
        s[o + 3] = a3 ^ u ^ npnpAesXtime(a3 ^ a0) ^ rk[base + o + 3];
      }
    }
    // 最终轮（无 MixColumns）
    for (r = 0; r < 4; r++) {
      for (c = 0; c < 4; c++) {
        t[r + (c << 2)] = _npnpAesSbox[s[r + (((c + r) & 3) << 2)]];
      }
    }
    for (i = 0; i < 16; i++) out[i] = t[i] ^ rk[224 + i];
  }

  var _npnpGhashOut = new Uint32Array(4);

  function npnpGhashMul (x0, x1, x2, x3, y0, y1, y2, y3) {
    var z0 = 0, z1 = 0, z2 = 0, z3 = 0;
    var v0 = y0 >>> 0, v1 = y1 >>> 0, v2 = y2 >>> 0, v3 = y3 >>> 0;
    for (var wi = 0; wi < 4; wi++) {
      var xw = wi === 0 ? x0 : (wi === 1 ? x1 : (wi === 2 ? x2 : x3));
      for (var b = 31; b >= 0; b--) {
        if ((xw >>> b) & 1) {
          z0 ^= v0; z1 ^= v1; z2 ^= v2; z3 ^= v3;
        }
        var lsb = v3 & 1;
        v3 = (v3 >>> 1) | (v2 << 31);
        v2 = (v2 >>> 1) | (v1 << 31);
        v1 = (v1 >>> 1) | (v0 << 31);
        v0 = (v0 >>> 1) ^ (lsb ? 0xe1000000 : 0);
      }
    }
    _npnpGhashOut[0] = z0 >>> 0;
    _npnpGhashOut[1] = z1 >>> 0;
    _npnpGhashOut[2] = z2 >>> 0;
    _npnpGhashOut[3] = z3 >>> 0;
    return _npnpGhashOut;
  }

  function npnpGhashBytes (h, data) {
    var y0 = 0, y1 = 0, y2 = 0, y3 = 0;
    var len = data.length;
    var pos = 0;
    while (pos < len) {
      var b0 = 0, b1 = 0, b2 = 0, b3 = 0;
      var end = Math.min(pos + 16, len);
      var p;
      for (p = pos; p < end; p++) {
        var shift = 24 - ((p - pos) & 3) * 8;
        var byte = data[p];
        var idx = (p - pos) >> 2;
        if (idx === 0) b0 |= byte << shift;
        else if (idx === 1) b1 |= byte << shift;
        else if (idx === 2) b2 |= byte << shift;
        else b3 |= byte << shift;
      }
      var m = npnpGhashMul(y0 ^ b0, y1 ^ b1, y2 ^ b2, y3 ^ b3, h[0], h[1], h[2], h[3]);
      y0 = m[0]; y1 = m[1]; y2 = m[2]; y3 = m[3];
      pos += 16;
    }
    var bitLen = len * 8;
    var lenLo = bitLen >>> 0;
    var lenHi = Math.floor(bitLen / 4294967296) >>> 0;
    var m2 = npnpGhashMul(y0, y1, y2 ^ lenHi, y3 ^ lenLo, h[0], h[1], h[2], h[3]);
    return new Uint32Array([m2[0], m2[1], m2[2], m2[3]]);
  }

  function npnpAes256GcmEncrypt (key, iv, plaintext) {
    var rk = npnpAes256ExpandKey(key);
    var hBytes = new Uint8Array(16);
    npnpAes256EncryptBlock(rk, new Uint8Array(16), hBytes);
    var h = [
      ((hBytes[0] << 24) | (hBytes[1] << 16) | (hBytes[2] << 8) | hBytes[3]) >>> 0,
      ((hBytes[4] << 24) | (hBytes[5] << 16) | (hBytes[6] << 8) | hBytes[7]) >>> 0,
      ((hBytes[8] << 24) | (hBytes[9] << 16) | (hBytes[10] << 8) | hBytes[11]) >>> 0,
      ((hBytes[12] << 24) | (hBytes[13] << 16) | (hBytes[14] << 8) | hBytes[15]) >>> 0
    ];
    var j0 = new Uint8Array(16);
    j0.set(iv, 0);
    j0[15] = 1;
    var ctr = new Uint8Array(j0);
    var ks = new Uint8Array(16);
    var ciphertext = new Uint8Array(plaintext.length);
    var pos = 0;
    while (pos < plaintext.length) {
      var c = 15;
      while (c >= 12) {
        ctr[c] = (ctr[c] + 1) & 0xff;
        if (ctr[c] !== 0) break;
        c--;
      }
      npnpAes256EncryptBlock(rk, ctr, ks);
      var n = Math.min(16, plaintext.length - pos);
      for (var i = 0; i < n; i++) ciphertext[pos + i] = plaintext[pos + i] ^ ks[i];
      pos += n;
    }
    var g = npnpGhashBytes(h, ciphertext);
    npnpAes256EncryptBlock(rk, j0, ks);
    var tag = new Uint8Array(16);
    for (var j = 0; j < 4; j++) {
      var w = g[j];
      tag[j * 4] = ((w >>> 24) & 0xff) ^ ks[j * 4];
      tag[j * 4 + 1] = ((w >>> 16) & 0xff) ^ ks[j * 4 + 1];
      tag[j * 4 + 2] = ((w >>> 8) & 0xff) ^ ks[j * 4 + 2];
      tag[j * 4 + 3] = (w & 0xff) ^ ks[j * 4 + 3];
    }
    return { ciphertext: ciphertext, tag: tag };
  }

  function npnpAes256GcmDecrypt (key, iv, ciphertext, tag) {
    var rk = npnpAes256ExpandKey(key);
    var hBytes = new Uint8Array(16);
    npnpAes256EncryptBlock(rk, new Uint8Array(16), hBytes);
    var h = [
      ((hBytes[0] << 24) | (hBytes[1] << 16) | (hBytes[2] << 8) | hBytes[3]) >>> 0,
      ((hBytes[4] << 24) | (hBytes[5] << 16) | (hBytes[6] << 8) | hBytes[7]) >>> 0,
      ((hBytes[8] << 24) | (hBytes[9] << 16) | (hBytes[10] << 8) | hBytes[11]) >>> 0,
      ((hBytes[12] << 24) | (hBytes[13] << 16) | (hBytes[14] << 8) | hBytes[15]) >>> 0
    ];
    var j0 = new Uint8Array(16);
    j0.set(iv, 0);
    j0[15] = 1;
    var g = npnpGhashBytes(h, ciphertext);
    var ks = new Uint8Array(16);
    npnpAes256EncryptBlock(rk, j0, ks);
    var expected = new Uint8Array(16);
    for (var j = 0; j < 4; j++) {
      var w = g[j];
      expected[j * 4] = ((w >>> 24) & 0xff) ^ ks[j * 4];
      expected[j * 4 + 1] = ((w >>> 16) & 0xff) ^ ks[j * 4 + 1];
      expected[j * 4 + 2] = ((w >>> 8) & 0xff) ^ ks[j * 4 + 2];
      expected[j * 4 + 3] = (w & 0xff) ^ ks[j * 4 + 3];
    }
    var diff = 0;
    for (var i = 0; i < 16; i++) diff |= expected[i] ^ tag[i];
    if (diff !== 0) throw new Error('Wrong password or corrupted file');
    var ctr = new Uint8Array(j0);
    var plaintext = new Uint8Array(ciphertext.length);
    var pos = 0;
    while (pos < ciphertext.length) {
      var c = 15;
      while (c >= 12) {
        ctr[c] = (ctr[c] + 1) & 0xff;
        if (ctr[c] !== 0) break;
        c--;
      }
      npnpAes256EncryptBlock(rk, ctr, ks);
      var n = Math.min(16, ciphertext.length - pos);
      for (var k = 0; k < n; k++) plaintext[pos + k] = ciphertext[pos + k] ^ ks[k];
      pos += n;
    }
    return plaintext;
  }

  /* -------- WebCrypto 主路径 + 纯 JS 兜底 -------- */
  async function npnpDeriveKeyWebCrypto (subtle, password, salt, usages) {
    var baseKey = await subtle.importKey('raw', npnpUtf8(password), { name: 'PBKDF2' }, false, ['deriveKey']);
    return await subtle.deriveKey({
      name: 'PBKDF2',
      salt: salt,
      iterations: NPNP_ITERATIONS,
      hash: 'SHA-512'
    }, baseKey, { name: 'AES-GCM', length: 256 }, false, usages);
  }

  async function npnpDecryptBytes (data, password) {
    var bytes = npnpToBytes(data);
    if (bytes.length < NPNP_HEADER_LENGTH || !npnpHasMagic(bytes)) {
      throw new Error('Not a valid .npnp file');
    }
    var salt = bytes.slice(5, 5 + NPNP_SALT_LENGTH);
    var iv = bytes.slice(5 + NPNP_SALT_LENGTH, 5 + NPNP_SALT_LENGTH + NPNP_IV_LENGTH);
    var tag = bytes.slice(5 + NPNP_SALT_LENGTH + NPNP_IV_LENGTH, NPNP_HEADER_LENGTH);
    var ciphertext = bytes.slice(NPNP_HEADER_LENGTH);

    var subtle = npnpGetSubtle();
    if (subtle) {
      try {
        var key = await npnpDeriveKeyWebCrypto(subtle, password, salt, ['decrypt']);
        var combined = new Uint8Array(ciphertext.length + tag.length);
        combined.set(ciphertext, 0);
        combined.set(tag, ciphertext.length);
        var plain = await subtle.decrypt({ name: 'AES-GCM', iv: iv, tagLength: 128 }, key, combined);
        return new Uint8Array(plain);
      } catch (e) {
        // AES-GCM 认证失败统一抛 OperationError（密码错误或文件损坏）；
        // 其余错误（算法不支持等）交给纯 JS 兜底实现再试。
        if (e && e.name === 'OperationError') {
          throw new Error('Wrong password or corrupted file');
        }
        subtle = null;
      }
    }
    var keyBytes = npnpPbkdf2Sha512(npnpUtf8(password), salt, NPNP_ITERATIONS, 32);
    try {
      return npnpAes256GcmDecrypt(keyBytes, iv, ciphertext, tag);
    } catch (_e2) {
      throw new Error('Wrong password or corrupted file');
    }
  }

  async function npnpEncryptBytes (data, password) {
    var plain = npnpToBytes(data);
    var salt = npnpRandomBytes(NPNP_SALT_LENGTH);
    var iv = npnpRandomBytes(NPNP_IV_LENGTH);
    var ciphertext = null;
    var tag = null;
    var subtle = npnpGetSubtle();
    if (subtle) {
      try {
        var key = await npnpDeriveKeyWebCrypto(subtle, password, salt, ['encrypt']);
        var combined = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: iv, tagLength: 128 }, key, plain));
        if (combined.length < 16) throw new Error('encrypt failed');
        ciphertext = combined.subarray(0, combined.length - 16);
        tag = combined.subarray(combined.length - 16);
      } catch (_e) {
        // 任意 WebCrypto 失败都回退纯 JS 实现，保证加密保存可用
        subtle = null;
      }
    }
    if (!subtle) {
      var keyBytes = npnpPbkdf2Sha512(npnpUtf8(password), salt, NPNP_ITERATIONS, 32);
      var result = npnpAes256GcmEncrypt(keyBytes, iv, plain);
      ciphertext = result.ciphertext;
      tag = result.tag;
    }
    var out = new Uint8Array(NPNP_HEADER_LENGTH + ciphertext.length);
    out[0] = 0x4E;
    out[1] = 0x50;
    out[2] = 0x4E;
    out[3] = 0x50;
    out[4] = 0x01;
    out.set(salt, 5);
    out.set(iv, 5 + NPNP_SALT_LENGTH);
    out.set(tag, 5 + NPNP_SALT_LENGTH + NPNP_IV_LENGTH);
    out.set(ciphertext, NPNP_HEADER_LENGTH);
    return out;
  }

  /* ------------------------ 环境兜底：mediaDevices ------------------------ */
  if (!global.navigator.mediaDevices) {
    try {
      Object.defineProperty(global.navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: () => Promise.reject(new Error('当前环境不支持媒体设备（需要 HTTPS 安全上下文）')),
          enumerateDevices: () => Promise.resolve([]),
          getSupportedConstraints: () => ({}),
          addEventListener: () => {},
          removeEventListener: () => {}
        }
      });
    } catch (e) { /* 无法定义时保持原状 */ }
  }

  /* ---------------------------- 文件处理 ---------------------------- */
  var fileSeq = 0;
  var fileMap = new Map();       // id -> File
  var handleMap = new Map();     // id -> FileSystemFileHandle
  var writableMap = new Map();   // id -> 可写流
  var pendingFileMap = new Map();
  var encryptedDataMap = new Map(); // id -> .npnp 密文字节（供 decryptNpnpFile 反复尝试密码）

  var FILE_OPEN_ACCEPTS = [
    { description: '项目文件', accept: { 'application/json': ['.sb3', '.np1', '.npnp', '.viewsb3', '.sb2', '.sb'] } },
    { description: '所有文件', accept: { '*/*': ['*'] } }
  ];

  /* 根因修复GUI 的 WrappedFileHandle.createWritable() 返回 WrappedFileWritable，
 它只发 window.postMessage({ipcStartWriteStream: id}) + MessageChannel port2，
 并不会调 EditorPreload.startWriteStream——旧实现只查 writableMap 永远 miss，
 回 {error:'No writable stream'} 导致「保存」必弹「作品未能保存」。
 现在收到消息时按需同步创建可写流，并用内部 Promise 链串行化写入顺序。 */
  function getOrCreateWritable (id) {
    if (writableMap.has(id)) return writableMap.get(id);
    var info = handleMap.get(id) || {};
    var initPromise;
    if (typeof global.__nwCreateNativeWritable === 'function') {
      var targetName = info.name || ('project-' + id + '.sb3');
      var targetUri = typeof info.uri === 'string' ? info.uri : '';
      initPromise = global.__nwCreateNativeWritable(targetName, targetUri);
    } else if (typeof info.createWritable === 'function') {
      initPromise = Promise.resolve(info.createWritable());
    } else {
      initPromise = Promise.reject(new Error('保存通道未就绪'));
    }

    // 所有操作串到同一条 Promise 链，链值始终指向底层 writer 对象
    var chain = initPromise.then(function (w) { return w; });
    function enqueue (fn) {
      chain = chain.then(function (w) {
        return fn(w).then(function () { return w; });
      });
      return chain;
    }
    var adapter = {
      write: function (data) { return enqueue(function (w) { return w.write(data); }); },
      close: function () { return enqueue(function (w) { return w.close(); }); },
      abort: function () { return enqueue(function (w) { return w.abort(); }); }
    };
    writableMap.set(id, adapter);
    return adapter;
  }

  global.addEventListener('message', function (event) {
    if (event.source !== global) return;
    var data = event.data;
    if (!data || typeof data.ipcStartWriteStream !== 'string') return;

    var id = data.ipcStartWriteStream;
    var port = event.ports[0];
    var stream;
    try {
      stream = getOrCreateWritable(id);
    } catch (err0) {
      var e0 = new Error(String(err0 && err0.message || err0));
      port.postMessage({ error: e0 });
      port.close();
      return;
    }

    port.onmessage = async function (message) {
      var payload = message.data;
      try {
        if (payload.write) {
          await stream.write(payload.write);
          port.postMessage({ response: { id: payload.id, result: true } });
        } else if (payload.finish) {
          await stream.close();
          writableMap.delete(id);
          port.postMessage({ response: { id: payload.id, result: true } });
          port.close();
        } else if (payload.abort) {
          await stream.abort();
          writableMap.delete(id);
          port.postMessage({ response: { id: payload.id, result: true } });
          port.close();
        }
      } catch (error) {
        // GUI WrappedFileWritable 契约：顶层 data.error 为 Error 对象才 reject 回调
        var err = new Error((error && error.message) || String(error));
        if (error && error.name) err.name = error.name;
        try { port.postMessage({ error: err }); } catch (_ignore) { /* 忽略 */ }
        port.close();
      }
    };
    if (typeof port.start === 'function') {
      try { port.start(); } catch (_e) { /* 已启动 */ }
    }
  });

  function downloadBlob (blob, fileName) {
    var url = URL.createObjectURL(blob);
    var anchor = global.document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    global.document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    global.setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  var showOpenFilePicker = async function () {
    if (global.showOpenFilePicker) {
      try {
        var handles = await global.showOpenFilePicker({ types: FILE_OPEN_ACCEPTS, multiple: false });
        if (handles && handles.length) {
          var file = await handles[0].getFile();
          var id = 'file-' + (++fileSeq);
          fileMap.set(id, file);
          handleMap.set(id, handles[0]);
          return { id: id, name: file.name };
        }
        return null;
      } catch (error) {
        if (error && error.name === 'AbortError') return null;
        // 权限受限时退回传统 file input
      }
    }
    return legacyOpenFile();
  };

  function legacyOpenFile () {
    return new Promise(function (resolve) {
      var input = global.document.createElement('input');
      input.type = 'file';
      input.accept = '.sb3,.np1,.npnp,.viewsb3,.sb2,.sb';
      input.addEventListener('change', function () {
        var file = input.files && input.files[0];
        if (!file) {
          resolve(null);
          return;
        }
        var id = 'file-' + (++fileSeq);
        fileMap.set(id, file);
        resolve({ id: id, name: file.name });
      });
      input.click();
    });
  }

  var showSaveFilePicker = async function (suggestedName) {
    var name = suggestedName || 'project.sb3';
    // harmony-bridge 覆盖的 window.showSaveFilePicker 直连原生 pickSaveUri + 分块可写流
    if (typeof global.showSaveFilePicker === 'function') {
      var handle = await global.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: '项目文件', accept: { 'application/octet-stream': ['.sb3', '.np1'] } }]
      });
      if (!handle) return null;
      var id = 'save-' + (++fileSeq);
      handleMap.set(id, handle);
      return { id: id, name: handle.name || name };
    }
    var downloadId = 'save-' + (++fileSeq);
    handleMap.set(downloadId, { name: name });
    return { id: downloadId, name: name };
  };

  var showEncryptedSaveFilePicker = async function (suggestedName) {
    var base = String(suggestedName || 'project');
    var name = /\.npnp$/i.test(base) ? base : base + '.npnp';
    if (typeof global.showSaveFilePicker === 'function') {
      var handle = await global.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: 'NeoWarp 加密项目', accept: { 'application/octet-stream': ['.npnp'] } }]
      });
      if (!handle) return null;
      var id = 'save-' + (++fileSeq);
      handleMap.set(id, handle);
      return { id: id, name: handle.name || name };
    }
    var downloadId = 'save-' + (++fileSeq);
    handleMap.set(downloadId, { name: name });
    return { id: downloadId, name: name };
  };

  var showViewsb3SaveFilePicker = async function (suggestedName) {
    var base = String(suggestedName || 'project').replace(/\.(sb3|np1|npnp|viewsb3)$/i, '').trim() || 'project';
    var name = base + '.viewsb3';
    if (typeof global.showSaveFilePicker === 'function') {
      var handle = await global.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: 'View-only Project', accept: { 'application/octet-stream': ['.viewsb3'] } }]
      });
      if (!handle) return null;
      var id = 'save-' + (++fileSeq);
      handleMap.set(id, handle);
      return { id: id, name: handle.name || name };
    }
    var downloadId = 'save-' + (++fileSeq);
    handleMap.set(downloadId, { name: name });
    return { id: downloadId, name: name };
  };

  async function encryptAndSave (id, data, password) {
    var handle = handleMap.get(id);
    if (!handle) throw new Error('保存目标不存在');
    if (typeof password !== 'string' || password.length === 0) throw new Error('密码不能为空');
    var encrypted = await npnpEncryptBytes(data, password);
    var writable = await handle.createWritable();
    await writable.write(encrypted);
    await writable.close();
  }

  async function writeHandleBytes (id, bytes) {
    var handle = handleMap.get(id);
    if (!handle) throw new Error('保存目标不存在');
    var writable = await handle.createWritable();
    await writable.write(bytes);
    await writable.close();
  }

  async function encryptAndSaveViewsb3 (id, data) {
    var handle = handleMap.get(id);
    if (!handle) throw new Error('保存目标不存在');
    var encrypted = await encryptViewSb3Bytes(data);
    var writable = await handle.createWritable();
    await writable.write(encrypted);
    await writable.close();
  }

  /* 保存为其他格式（文件菜单「保存为其他格式」子菜单入口）：
     np1 → vm.saveProjectNp1；viewsb3 → sb3 字节包进只读容器；npnp → 密码加密；sb3 → 标准工程 */
  async function saveProjectAsOther (format, title) {
    var vm = global.vm;
    if (!vm) throw new Error('编辑器尚未就绪，无法保存');
    var base = String(title || 'project').replace(/\.(sb3|np1|npnp|viewsb3)$/i, '').trim() || 'project';
    try {
      if (format === 'np1') {
        if (typeof vm.saveProjectNp1 !== 'function') throw new Error('当前编辑器不支持 NP1 格式');
        var np1 = new Uint8Array(await vm.saveProjectNp1('arraybuffer'));
        var h1 = await showSaveFilePicker(base + '.np1');
        if (!h1) return;
        await writeHandleBytes(h1.id, np1);
        return;
      }
      if (format === 'viewsb3') {
        var showSb3 = await vm.saveProjectSb3('arraybuffer');
        var h2 = await showViewsb3SaveFilePicker(base);
        if (!h2) return;
        await encryptAndSaveViewsb3(h2.id, showSb3);
        return;
      }
      if (format === 'npnp') {
        var pwd = typeof global.prompt === 'function' ? global.prompt('请设置加密密码（保存为 .npnp 加密项目）') : '';
        if (pwd === null || pwd === undefined || pwd === '') return;
        var encSb3 = await vm.saveProjectSb3('arraybuffer');
        var h3 = await showEncryptedSaveFilePicker(base);
        if (!h3) return;
        await encryptAndSave(h3.id, encSb3, String(pwd));
        return;
      }
      if (format === 'sb3') {
        var sb3 = new Uint8Array(await vm.saveProjectSb3('arraybuffer'));
        var h4 = await showSaveFilePicker(base + '.sb3');
        if (!h4) return;
        await writeHandleBytes(h4.id, sb3);
        return;
      }
      throw new Error('不支持的保存格式: ' + format);
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (global.NW && NW.util && NW.util.toast) NW.util.toast('保存失败：' + ((e && e.message) || e));
      throw e;
    }
  }
  global.__NW_SAVE_OTHER = saveProjectAsOther;

  async function decryptNpnpFile (id, password) {
    var encrypted = encryptedDataMap.get(id);
    if (!encrypted) {
      var file = fileMap.get(id);
      if (file) {
        encrypted = new Uint8Array(await file.arrayBuffer());
        encryptedDataMap.set(id, encrypted);
      }
    }
    if (!encrypted) throw new Error('加密文件数据不存在');
    return await npnpDecryptBytes(encrypted, String(password || ''));
  }

  async function getFile (id) {
    if (pendingFileMap.has(id)) {
      var pending = pendingFileMap.get(id);
      pendingFileMap.delete(id);
      var pname = String(pending.name || '');
      var pbytes = npnpToBytes(pending.buffer);
      var pView = !!(pending.viewOnly || /\.viewsb3$/i.test(pname) || hasViewSb3Magic(pbytes));
      if (pView) return await buildViewOnlyResult(id, pname, pbytes);
      var pEncrypted = isNpnpFile(pname, pbytes);
      if (pEncrypted) encryptedDataMap.set(id, pbytes);
      return {
        data: pEncrypted ? null : pbytes,
        name: pname,
        type: 'file',
        isEncrypted: pEncrypted,
        isViewOnly: false
      };
    }
    var file = fileMap.get(id);
    if (!file) throw new Error('文件未找到');
    var buffer = await file.arrayBuffer();
    var bytes = new Uint8Array(buffer);
    var fname = file.name || '';
    var isView = /\.viewsb3$/i.test(fname) || hasViewSb3Magic(bytes);
    if (isView) return await buildViewOnlyResult(id, fname, bytes);
    var encrypted = isNpnpFile(fname, bytes);
    if (encrypted) encryptedDataMap.set(id, bytes);
    return {
      data: encrypted ? null : bytes,
      name: file.name,
      type: 'file',
      isEncrypted: encrypted,
      isViewOnly: false
    };
  }

  function startWriteStream (id) {
    getOrCreateWritable(id);
  }

  /* 当前工程已分配的 NeoWarp AI 编号（由 GUI reportNeoWarpAIProjectId 同步） */
  var lastAiProjectId = null;

  /* ---------------------------- 回调集中管理 ---------------------------- */
  var callbacks = {
    stageDetached: null,
    stageReattached: null,
    detachedStageInput: null,
    stageFrameSize: null,
    soloPixelStream: null,
    requestProjectJSON: [],
    applyProject: [],
    applySprite: [],
    requestSpriteLibrary: [],
    aiToolCall: [],
    spriteStats: [],
    importCostume: [],
    requestTheme: [],
    addExtension: [],
    myExtensionsUpsert: [],
    soloExportProject: [],
    soloStageStream: null,
    soloStageAnswer: [],
    soloStageControl: [],
    collaborationStateChange: [],
    collaborationChatMessage: [],
    collaborationEnded: [],
    collabRequestProjectJSON: [],
    collabProjectUpdate: []
  };
  // 暴露给 assets/collab-lan.js 直接触发 GUI 注册的 EditorPreload 回调
  // （此前 collab-lan.js 读 NW.editorCallbacks 恒为 undefined，导致状态/工程回调全部断链）
  NW.editorCallbacks = callbacks;

  /* SOLO 放大舞台的抓帧尺寸覆盖：弹层把画布像素尺寸报过来后记在这里，
     每次帧流激活（startSoloStageStream）都随消息带给 GUI（onSoloStageStream
     的 size 字段会写进帧流区域），避免激活瞬间把已设尺寸抹掉退回 480×360。
     同时落 localStorage，编辑器页面重载后依然生效。 */
  var soloStageSizeOverride = null;
  try {
    var savedStageSize = global.localStorage && global.localStorage.getItem('nw:soloStageSize');
    if (savedStageSize) {
      var parsedSize = JSON.parse(savedStageSize);
      if (parsedSize && parsedSize.width >= 2 && parsedSize.height >= 2) soloStageSizeOverride = parsedSize;
    }
  } catch (_e) { /* no-op */ }

  function rememberSoloStageSize (size) {
    if (size && size.width >= 2 && size.height >= 2) {
      soloStageSizeOverride = { width: Math.round(size.width), height: Math.round(size.height) };
      try {
        global.localStorage.setItem('nw:soloStageSize', JSON.stringify(soloStageSizeOverride));
      } catch (_e) { /* no-op */ }
    }
  }

  var rpcPending = new Map();

  function awaitCallback (listName, buildPayload, timeout) {
    return new Promise(function (resolve, reject) {
      var list = callbacks[listName];
      if (!list || !list.length) {
        reject(new Error('编辑器尚未就绪'));
        return;
      }
      var requestId = 'nw-editor-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      var timer = global.setTimeout(function () {
        rpcPending.delete(requestId);
        reject(new Error('编辑器响应超时'));
      }, timeout || 60000);
      rpcPending.set(requestId, { resolve: resolve, timer: timer });
      list.forEach(function (callback) {
        try {
          callback(buildPayload(requestId));
        } catch (error) {
          global.clearTimeout(timer);
          rpcPending.delete(requestId);
          reject(error);
        }
      });
    });
  }

  function resolveRequest (requestId, payload) {
    var entry = rpcPending.get(requestId);
    if (!entry) return;
    rpcPending.delete(requestId);
    global.clearTimeout(entry.timer);
    entry.resolve(payload);
  }

  /* ------------------------- 近似系统占用 ------------------------- */
  var cpuEstimate = 0;
  (function sampleCpu () {
    var INTERVAL = 250;
    var startedAt = performance.now();
    global.setTimeout(function () {
      if (!global.document.hidden) {
        var actual = performance.now() - startedAt;
        var busy = (actual - INTERVAL) / INTERVAL;
        if (!isFinite(busy) || busy < 0) busy = 0;
        if (busy > 1) busy = 1;
        cpuEstimate = cpuEstimate * 0.6 + busy * 100 * 0.4;
      }
      sampleCpu();
    }, INTERVAL);
  })();

  /* --------------------------- 接续方向选择 --------------------------- */
  /* 上游 GUI 的「更多 → 接续」处理器 handleHandoff 未被 autobind
 且 props 未透传，原生方向选择框在编辑器里也受 WebView 上下文影响。
 这里在编辑器自身 DOM 顶层插入一个高 z-index 的方向选择框，
 用户点选后直接调原生桥，不依赖上游 props / 原生 promptAction。 */
  function chooseHandoffTarget () {
    return new Promise(function (resolve) {
      if (!global.document || !global.document.body) return resolve(-1);
      if (global.document.getElementById('__nw_handoff_dialog')) return resolve(-1);
      var dark = true;
      try {
        var rawTheme = global.localStorage ? global.localStorage.getItem('tw:theme') : null;
        if (rawTheme === 'light' || rawTheme === 'dark') dark = rawTheme === 'dark';
        else if (rawTheme && rawTheme.indexOf('light') >= 0) dark = false;
        else dark = !!(global.matchMedia && global.matchMedia('(prefers-color-scheme: dark)').matches);
      } catch (_e) { /* 默认深色 */ }
      var mask = global.document.createElement('div');
      mask.id = '__nw_handoff_dialog';
      var ms = mask.style;
      ms.position = 'fixed'; ms.left = '0'; ms.top = '0'; ms.right = '0'; ms.bottom = '0';
      ms.background = 'rgba(0,0,0,0.42)'; ms.zIndex = '2147483647';
      ms.backdropFilter = 'blur(8px)'; ms.webkitBackdropFilter = 'blur(8px)';
      ms.display = 'flex'; ms.alignItems = 'center'; ms.justifyContent = 'center'; ms.padding = '20px';
      ms.boxSizing = 'border-box';
      var card = global.document.createElement('div');
      var cs = card.style;
      cs.width = '380px'; cs.maxWidth = '100%'; cs.boxSizing = 'border-box';
      cs.maxHeight = 'calc(100dvh - 40px)'; cs.overflowY = 'auto';
      cs.background = dark ? '#1c1c1e' : '#f9f9fb';
      cs.color = dark ? '#f5f5f7' : '#1d1d1f';
      cs.border = dark ? '1px solid rgba(255,255,255,0.10)' : '1px solid rgba(0,0,0,0.06)';
      cs.borderRadius = '22px'; cs.padding = '22px';
      cs.boxShadow = '0 18px 50px rgba(0,0,0,0.30)';
      cs.fontFamily = '-apple-system, BlinkMacSystemFont, "PingFang SC", "HarmonyOS Sans SC", "Segoe UI", sans-serif';
      var title = global.document.createElement('div');
      title.textContent = '接续发送';
      title.style.fontSize = '19px'; title.style.fontWeight = '700'; title.style.letterSpacing = '-0.3px'; title.style.marginBottom = '6px';
      var desc = global.document.createElement('div');
      desc.textContent = '选择发送方向，两台设备需连接同一 Wi-Fi';
      desc.style.fontSize = '13px'; desc.style.lineHeight = '1.5';
      desc.style.color = dark ? 'rgba(245,245,247,0.58)' : 'rgba(29,29,31,0.56)';
      desc.style.marginBottom = '16px';
      card.appendChild(title); card.appendChild(desc);

      var options = [
        {
          value: 0, title: '发送到电脑', sub: '扫描对方电脑二维码，上传当前项目',
          icon: '<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>'
        },
        {
          value: 1, title: '发送到手机', sub: '本机生成二维码，手机扫码下载当前项目',
          icon: '<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M11 18h2"/></svg>'
        }
      ];
      var finish = function (val) {
        if (mask.parentNode) mask.parentNode.removeChild(mask);
        global.removeEventListener('keydown', onKey);
        resolve(val);
      };
      var onKey = function (e) {
        if (e.key === 'Escape') finish(2);
      };
      options.forEach(function (item, idx) {
        var btn = global.document.createElement('button');
        btn.setAttribute('type', 'button');
        btn.style.display = 'flex'; btn.style.alignItems = 'center'; btn.style.gap = '12px';
        btn.style.width = '100%'; btn.style.boxSizing = 'border-box'; btn.style.textAlign = 'left';
        btn.style.border = dark ? '1px solid rgba(255,255,255,0.09)' : '1px solid rgba(0,0,0,0.07)';
        btn.style.borderRadius = '15px'; btn.style.padding = '13px 14px';
        btn.style.marginTop = idx === 0 ? '0' : '10px';
        btn.style.fontFamily = 'inherit'; btn.style.cursor = 'pointer';
        btn.style.background = dark ? 'rgba(255,255,255,0.06)' : '#ffffff';
        btn.style.color = dark ? '#f5f5f7' : '#1d1d1f';
        btn.innerHTML =
          '<span style="width:38px;height:38px;border-radius:11px;flex-shrink:0;display:flex;align-items:center;justify-content:center;' +
          'background:rgba(10,132,255,0.15);color:#0a84ff">' + item.icon + '</span>' +
          '<span style="flex:1;min-width:0"><span style="display:block;font-size:15px;font-weight:600">' + item.title + '</span>' +
          '<span style="display:block;font-size:12px;font-weight:400;margin-top:3px;line-height:1.4;color:' +
          (dark ? 'rgba(245,245,247,0.56)' : 'rgba(29,29,31,0.54)') + '">' + item.sub + '</span></span>' +
          '<span style="color:#0a84ff;font-size:19px;font-weight:500">›</span>';
        btn.addEventListener('click', function (e) {
          e.stopPropagation();
          finish(item.value);
        });
        card.appendChild(btn);
      });
      var cancelBtn = global.document.createElement('button');
      cancelBtn.setAttribute('type', 'button');
      cancelBtn.textContent = '取消';
      cancelBtn.style.display = 'block'; cancelBtn.style.width = '100%'; cancelBtn.style.border = 'none';
      cancelBtn.style.borderRadius = '12px'; cancelBtn.style.padding = '11px 16px'; cancelBtn.style.marginTop = '14px';
      cancelBtn.style.fontSize = '14.5px'; cancelBtn.style.fontWeight = '600'; cancelBtn.style.cursor = 'pointer';
      cancelBtn.style.fontFamily = 'inherit';
      cancelBtn.style.background = dark ? 'rgba(120,120,128,0.22)' : 'rgba(120,120,128,0.12)';
      cancelBtn.style.color = dark ? '#f5f5f7' : '#1d1d1f';
      cancelBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        finish(2);
      });
      card.appendChild(cancelBtn);
      global.addEventListener('keydown', onKey);
      mask.addEventListener('click', function (e) {
        if (e.target !== mask) return;
        finish(2);
      });
      mask.appendChild(card);
      global.document.body.appendChild(mask);
    });
  }

  function handoffToast (text) {
    if (text && NW.util && typeof NW.util.toast === 'function') NW.util.toast(text);
  }

  /* --------------------------- 页内窗口入口 --------------------------- */
  function openAppWindow (key, url, options) {
    var title = (options && options.title) || '';
    var width = (options && options.width) || 980;
    var height = (options && options.height) || 700;

    if (!global.NWWindow) {
      global.open(url, '_blank');
      return null;
    }
    return global.NWWindow.open(Object.assign({
      key: key,
      url: url,
      title: title,
      width: width,
      height: height
    }, options || {}));
  }

  /* 分离窗口关闭（页面栈返回 / 销毁）→ 通知 GUI 停止出帧并重新附着舞台。
 harmony-bridge 在本 shim 之后加载，这里延迟等待其出现后再包装 onWindowState。 */
  function installDetachedStageCloseWatcher () {
    if (!(global.NWHarmony && typeof global.NWHarmony.onWindowState !== 'undefined')) {
      global.setTimeout(installDetachedStageCloseWatcher, 150);
      return;
    }
    var prevOnWindowState = global.NWHarmony.onWindowState;
    global.NWHarmony.onWindowState = function (key, exists) {
      if (typeof prevOnWindowState === 'function') prevOnWindowState(key, exists);
      if (key === 'detached-stage' && exists === false && callbacks.stageReattached) {
        try { callbacks.stageReattached(); } catch (_e) { /* 忽略 */ }
      }
    };
  }
  installDetachedStageCloseWatcher();

  /* ------------------------------ 契约实现 ------------------------------ */
  var nativeAlert = typeof global.alert === 'function' ? global.alert.bind(global) : function () {};
  var nativeConfirm = typeof global.confirm === 'function' ? global.confirm.bind(global) : function () { return false; };

  /* ------------- 工具：ArrayBuffer ↔ 字符串（协作项目传输用） ------------- */
  function strToBuf (text) {
    return new TextEncoder().encode(text).buffer;
  }
  function bufToStr (buffer) {
    return new TextDecoder().decode(buffer);
  }
  function bytesToBase64 (bytes) {
    var CHUNK = 0x8000;
    var binary = '';
    for (var i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
    }
    return btoa(binary);
  }

  /* 项目分析缓存写入（分片）：projectJSON 可能是数 MB，直接过桥会撞 2MB 限制。
 每片原始 1MB（base64 后约 1.33MB），逐片写原生沙箱文件；分析窗口经
 /analysis-cache/current-project.json 一次性读取。失败静默，不影响主链路。 */
  function cacheAnalysisProject (projectJSON) {
    try {
      if (typeof projectJSON !== 'string' || !projectJSON) return;
      var bridge = global.NWHarmony;
      if (!bridge || typeof bridge.invoke !== 'function') return;
      var bytes = new TextEncoder().encode(projectJSON);
      var CHUNK = 1024 * 1024; // 1MB 原始 → base64 ~1.33MB，低于 2MB 桥上限
      bridge.invoke('analysis', 'begin', {}).then(function () {
        var offset = 0;
        var tasks = [];
        for (var i = 0; i < bytes.length; i += CHUNK) {
          var slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
          var at = offset;
          offset += slice.length;
          tasks.push(bridge.invoke('analysis', 'writeChunk', { offset: at, data: bytesToBase64(slice) }));
        }
        return Promise.all(tasks);
      }).catch(function () { /* 缓存失败不影响项目加载/分析兜底 */ });
    } catch (_e) { /* no-op */ }
  }

  /* ------------------ 手机观看舞台（WebRTC 实时帧流） ------------------ */
  var stageShare = {
    host: null,
    room: null,
    urls: [],
    clients: 0,
    start: function () {
      var self = this;
      if (this.host) return Promise.resolve(this.urls);
      if (!NW.remote || !NW.remote.isAvailable()) {
        return Promise.reject(new Error('当前浏览器不支持 WebRTC 远控'));
      }
      this.room = NW.remote.generateRoom();
      this.host = NW.remote.host(this.room, {
        onOpen: function () {
          self.clients += 1;
          // 唤醒 GUI 的舞台帧推送（8fps dataURL）
          if (callbacks.soloStageStream) callbacks.soloStageStream({active: true});
        },
        onClose: function () {
          self.clients = Math.max(0, self.clients - 1);
          /* 手机观看断开时不再停用 SOLO 舞台帧流：SOLO 页的放大舞台弹层
             依赖这条流持续出帧，断流会让弹层画面冻结、绿旗后看似没有运行。
             帧流生命周期由 SOLO 页（ensureStageStream/弹层开关）自行管理。 */
        },
        onData: function (link, obj) { self.handleCommand(link, obj); }
      });
      this.urls = [NW.remote.remoteUrl('remote/index.html', this.room)];
      return Promise.resolve(this.urls);
    },
    handleCommand: function (link, obj) {
      if (!obj) return;
      if (obj.t === 'stage-cmd') {
        awaitCallback('soloStageControl', function (requestId) {
          return {requestId: requestId, action: obj.action};
        }, 10000).then(function (result) {
          link.send({t: 'stage-cmd-res', id: obj.id, result: result || {success: false}});
        }).catch(function (error) {
          link.send({
            t: 'stage-cmd-res',
            id: obj.id,
            result: {success: false, error: (error && error.message) || String(error)}
          });
        });
      } else if (obj.t === 'answer') {
        awaitCallback('soloStageAnswer', function (requestId) {
          return {requestId: requestId, text: obj.text};
        }, 10000).catch(function () {});
      }
    },
    pushFrame: function (dataURL) {
      /* 鸿蒙版 SOLO 页内舞台：编辑器 GUI 的帧循环产出 dataURL 后，经跨窗口
 总线广播给 SOLO 页面（不经 WebRTC 房间，也不跳另一个窗口）。
 节流到约 5fps，避免大 base64 串占满 ArkWeb 原生桥。 */
      if (dataURL) {
        var nowTs = Date.now();
        if (nowTs - (stageShare._lastSoloBroadcast || 0) >= 200) {
          stageShare._lastSoloBroadcast = nowTs;
          try {
            if (NW.host && typeof NW.host.emit === 'function') {
              NW.host.emit('solo', 'stageFrame', dataURL);
            }
          } catch (_e) { /* 无 SOLO 监听时忽略 */ }
        }
      }
      if (this.clients && this.host) this.host.broadcast({t: 'frame', data: dataURL});
    },
    pushOverlays: function (data) {
      if (this.clients && this.host) this.host.broadcast({t: 'overlays', data: data});
    }
  };

  /* --------------------- 多人协作（WebRTC 星型拓扑） --------------------- */
  var collab = {
    mode: null, // 'host' | 'participant'
    room: null,
    host: null,
    session: null,
    nickname: '',
    avatar: '🙂',
    roster: [],
    assembler: null,
    state: {isCollaborating: false, role: null, onlineCount: 0, permissions: null},
    defaultPermissions: {allowEdit: true, allowDeleteSprite: true, allowAddExtension: true}
  };

  function pushCollabState () {
    callbacks.collaborationStateChange.slice().forEach(function (cb) {
      try { cb(Object.assign({}, collab.state)); } catch (e) { void e; }
    });
  }

  function resetCollab () {
    collab.mode = null;
    collab.host = null;
    collab.session = null;
    collab.roster = [];
    collab.assembler = null;
    collab.state = {isCollaborating: false, role: null, onlineCount: 0, permissions: null};
    pushCollabState();
  }

  /** 从 VM 收集全部素材（md5ext → base64），随项目一并传给协作对端，
 * 解决「素材不互通」：项目 JSON 里的 md5 引用对端无法从官方 CDN 拉到 */
  function collectVmAssets () {
    var out = [];
    var vm = global.vm;
    if (!vm || !vm.runtime || !vm.runtime.targets) return out;
    vm.runtime.targets.forEach(function (target) {
      var items = [];
      try {
        items = target.getCostumes().concat(target.getSounds());
      } catch (e) {
        return;
      }
      items.forEach(function (item) {
        var asset = item && item.asset;
        if (!asset || !asset.data) return;
        // 网页版 VM 的素材对象只有 assetId（无 md5 / md5ext 字段），
        // 项目 JSON 里的 md5ext 用的就是 assetId 的值，这里按同样规则拼。
        var id = asset.assetId || asset.md5 || asset.md5ext;
        if (!id) return;
        var md5ext = String(id).indexOf('.') >= 0
          ? String(id)
          : String(id) + '.' + (asset.dataFormat || 'png');
        try {
          out.push({md5ext: md5ext, data: bytesToBase64(asset.data)});
        } catch (e) { void e; }
      });
    });
    return out;
  }

  /** 判断 GUI 传来的是否已是内含素材的 sb3 载荷（{format:'sb3',data:<base64>}） */
  function isSb3Payload (value) {
    if (value && typeof value === 'object') {
      return value.format === 'sb3' && !!value.data;
    }
    if (typeof value !== 'string') return false;
    // 便宜的前缀判断，避免为大字符串做一次完整 JSON.parse
    return /^\s*\{\s*"format"\s*:\s*"sb3"/.test(value);
  }

  /** 发送项目 + 素材（blob 分块）；target 传名字则定向，否则广播 */
  function sendProjectPayload (links, json) {
    var alreadyHasAssets = isSb3Payload(json);
    var projectStr = typeof json === 'string' ? json : JSON.stringify(json);
    var payload = JSON.stringify({
      project: projectStr,
      // sb3 载荷已内含全部素材，无需再单独传一遍
      assets: alreadyHasAssets ? [] : collectVmAssets()
    });
    links.forEach(function (link) {
      link.sendBlob('collab-project', strToBuf(payload));
    });
  }

  function applyIncomingProject (buffer) {
    try {
      var payload = JSON.parse(bufToStr(buffer));
      if (payload && payload.project) {
        if (payload.assets && payload.assets.length && global.NW.collabAssets) {
          global.NW.collabAssets.registerAssets(payload.assets);
        }
        callbacks.collabProjectUpdate.slice().forEach(function (cb) {
          try { cb({project: payload.project}); } catch (e) { void e; }
        });
      }
    } catch (e) {
      util.toast('协作：项目数据解析失败');
    }
  }

  /** 请求 GUI 导出当前项目（含全部素材）并推送给指定成员。
 * 直接调用 GUI 注册的回调，避免 awaitCallback 无人 resolve 造成 60s 后误报。 */
  function requestProjectFromGui (targetName) {
    var list = callbacks.collabRequestProjectJSON;
    if (!list || !list.length) return;
    var requestId = 'nw-editor-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    list.forEach(function (cb) {
      try {
        cb({requestId: requestId, targetUsername: targetName});
      } catch (e) { void e; }
    });
  }

  function hostOnData (link, obj) {
    if (!obj) return;
    switch (obj.t) {
      case 'hello': {
        link.meta.name = String(obj.name || '协作者').slice(0, 24);
        collab.roster.push({name: link.meta.name, avatar: obj.avatar || '🙂', role: 'participant'});
        link.send({t: 'welcome', roster: collab.roster, permissions: collab.state.permissions});
        collab.host.broadcast({t: 'roster', roster: collab.roster});
        collab.state.onlineCount = collab.roster.length;
        pushCollabState();
        util.toast('「' + link.meta.name + '」加入了协作');
        // 新成员加入：立刻把当前项目（含角色/背景/造型/音乐等素材）推给它
        requestProjectFromGui(link.meta.name);
        break;
      }
      case 'project-request': {
        requestProjectFromGui(link.meta.name);
        break;
      }
      case 'bye': {
        hostRemoveMember(link);
        break;
      }
    }
  }

  function hostRemoveMember (link) {
    if (collab.mode !== 'host' || !link || !link.meta.name) return;
    collab.roster = collab.roster.filter(function (m) {
      return m.role === 'host' || m.name !== link.meta.name;
    });
    collab.state.onlineCount = collab.roster.length;
    pushCollabState();
    if (collab.host) collab.host.broadcast({t: 'roster', roster: collab.roster});
  }

  function participantOnData (link, obj) {
    if (!obj) return;
    if (collab.assembler && collab.assembler.feed(obj)) return;
    switch (obj.t) {
      case 'welcome': {
        collab.roster = obj.roster || [];
        collab.state = {
          isCollaborating: true,
          role: 'participant',
          onlineCount: collab.roster.length,
          permissions: obj.permissions || collab.defaultPermissions
        };
        pushCollabState();
        break;
      }
      case 'roster': {
        collab.roster = obj.roster || [];
        collab.state.onlineCount = collab.roster.length;
        pushCollabState();
        break;
      }
      case 'collab-ended': {
        util.toast('房主已结束协作');
        callbacks.collaborationEnded.slice().forEach(function (cb) {
          try { cb({}); } catch (e) { void e; }
        });
        resetCollab();
        break;
      }
    }
  }

  /* 协作房间简易弹窗（Apple 风格） */
  function showCollabDialog (options) {
    return new Promise(function (resolve) {
      var backdrop = document.createElement('div');
      backdrop.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.35);z-index:99990;display:flex;align-items:center;justify-content:center;backdrop-filter:blur(6px);';
      var panel = document.createElement('div');
      panel.style.cssText = 'width:min(380px,92vw);background:rgba(252,252,253,0.98);border-radius:18px;padding:24px 22px;box-shadow:0 18px 60px rgba(0,0,0,0.25);font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1d1d1f;';
      var title = document.createElement('div');
      title.textContent = options.title || '';
      title.style.cssText = 'font-size:17px;font-weight:700;letter-spacing:-0.3px;margin-bottom:14px;text-align:center;';
      panel.appendChild(title);

      var values = {};
      (options.fields || []).forEach(function (field) {
        var label = document.createElement('div');
        label.textContent = field.label || '';
        label.style.cssText = 'font-size:12.5px;color:#6e6e73;margin:10px 2px 5px;font-weight:600;';
        var input = document.createElement('input');
        input.value = field.value || '';
        input.placeholder = field.placeholder || '';
        input.style.cssText = 'width:100%;box-sizing:border-box;font-size:14px;padding:10px 12px;border:1px solid #e5e5ea;border-radius:10px;outline:none;background:#fff;color:#1d1d1f;';
        input.addEventListener('input', function () { values[field.key] = input.value; });
        panel.appendChild(label);
        panel.appendChild(input);
        values[field.key] = field.value || '';
      });

      var note = document.createElement('div');
      note.style.cssText = 'font-size:12px;color:#6e6e73;line-height:1.6;margin-top:12px;';
      note.textContent = options.note || '';
      panel.appendChild(note);

      var row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:10px;margin-top:18px;';
      if (options.cancelText) {
        var cancel = document.createElement('button');
        cancel.textContent = options.cancelText;
        cancel.style.cssText = 'flex:1;padding:11px 0;font-size:14px;font-weight:600;border:none;border-radius:10px;background:#eef0f3;color:#1d1d1f;cursor:pointer;';
        cancel.addEventListener('click', function () { document.body.removeChild(backdrop); resolve(null); });
        row.appendChild(cancel);
      }
      var ok = document.createElement('button');
      ok.textContent = options.okText || '确定';
      ok.style.cssText = 'flex:2;padding:11px 0;font-size:14px;font-weight:600;border:none;border-radius:10px;background:#0a84ff;color:#fff;cursor:pointer;';
      ok.addEventListener('click', function () { document.body.removeChild(backdrop); resolve(values); });
      row.appendChild(ok);
      panel.appendChild(row);
      backdrop.appendChild(panel);
      document.body.appendChild(backdrop);
      var firstInput = panel.querySelector('input');
      if (firstInput) firstInput.focus();
    });
  }

  collab.openHost = function () {
    var self = this;
    if (this.mode) {
      util.toast('已处于协作会话中');
      return Promise.resolve(false);
    }
    if (!NW.remote || !NW.remote.isAvailable()) {
      util.toast('当前浏览器不支持 WebRTC 协作');
      return Promise.resolve(false);
    }
    return showCollabDialog({
      title: '发起多人协作',
      fields: [{key: 'nickname', label: '你的昵称', placeholder: '主机', value: this.nickname || '主机'}],
      okText: '创建房间',
      cancelText: '取消',
      note: '网页版协作通过浏览器点对点直连，房间号是唯一的加入凭证。参与者在另一台设备的 NeoWarp 网页版编辑器里选择「加入协作」并输入房间号。'
    }).then(function (values) {
      if (!values) return false;
      self.nickname = String(values.nickname || '主机').slice(0, 24);
      self.room = NW.remote.generateRoom();
      self.mode = 'host';
      self.roster = [{name: self.nickname, avatar: self.avatar, role: 'host'}];
      self.assembler = new NW.remote.BlobAssembler();
      self.state = {
        isCollaborating: true,
        role: 'host',
        onlineCount: 1,
        permissions: Object.assign({}, self.defaultPermissions)
      };
      self.host = NW.remote.host(self.room, {
        onOpen: function () {},
        onClose: function (link) { hostRemoveMember(link); },
        onData: function (link, obj) {
          if (self.assembler.feed(obj)) return;
          hostOnData(link, obj);
        },
        onBinary: function (link, buffer) {
          var done = self.assembler.binary(buffer);
          // 参与者推送的完整项目（编辑同步）→ 本机应用
          if (done && done.name === 'collab-project') applyIncomingProject(done.buffer);
        }
      });
      pushCollabState();
      showCollabDialog({
        title: '协作房间已创建',
        fields: [{key: 'room', label: '房间号（告诉协作者）', value: self.room}],
        okText: '复制邀请链接',
        note: '协作者在 NeoWarp 网页版编辑器的「协作」里选择「加入协作」并输入上方房间号。关闭此弹窗不会关闭房间。'
      }).then(function (v) {
        if (v && v.room) {
          var url = NW.remote.remoteUrl('gui/gui.html', self.room, 'collab=1');
          try {
            navigator.clipboard.writeText(url).then(function () {
              util.toast('邀请链接已复制');
            }, function () {
              util.toast('复制失败，房间号：' + self.room);
            });
          } catch (e) { void e; }
        }
      });
      return true;
    });
  };

  collab.openJoin = function (presetRoom) {
    var self = this;
    if (this.mode) {
      util.toast('已处于协作会话中');
      return Promise.resolve(false);
    }
    if (!NW.remote || !NW.remote.isAvailable()) {
      util.toast('当前浏览器不支持 WebRTC 协作');
      return Promise.resolve(false);
    }
    return showCollabDialog({
      title: '加入协作',
      fields: [
        {key: 'room', label: '房间号', placeholder: '如 k7m2xq', value: presetRoom || ''},
        {key: 'nickname', label: '你的昵称', placeholder: '协作者', value: this.nickname || ''}
      ],
      okText: '加入',
      cancelText: '取消'
    }).then(function (values) {
      if (!values || !values.room) return false;
      return self.joinRoom(String(values.room).trim(), String(values.nickname || '协作者').slice(0, 24));
    });
  };

  collab.joinRoom = function (room, nickname) {
    var self = this;
    if (!room) {
      util.toast('请输入房间号');
      return Promise.resolve(false);
    }
    this.nickname = nickname || '协作者';
    this.mode = 'participant';
    this.room = room;
    this.assembler = new NW.remote.BlobAssembler();
    var joined = false;
    this.session = NW.remote.join(room, {
      onOpen: function (link) {
        joined = true;
        link.send({t: 'hello', name: self.nickname, avatar: self.avatar});
      },
      onData: function (link, obj) { participantOnData(link, obj); },
      onBinary: function (link, buffer) {
        var done = self.assembler.binary(buffer);
        if (done && done.name === 'collab-project') applyIncomingProject(done.buffer);
      },
      onClose: function () {
        if (self.mode === 'participant') {
          util.toast('与房主的连接已断开');
          callbacks.collaborationEnded.slice().forEach(function (cb) {
            try { cb({}); } catch (e) { void e; }
          });
          resetCollab();
        }
      },
      onFail: function (error) {
        self.mode = null;
        self.session = null;
        util.toast('加入失败：' + ((error && error.message) || '房间不可用'));
      }
    });
    global.setTimeout(function () {
      if (!joined && self.mode === 'participant') {
        util.toast('加入超时：请确认房间号正确且房主编辑器仍开着');
      }
    }, 46000);
    return Promise.resolve(true);
  };

  collab.end = function () {
    if (this.mode === 'host' && this.host) {
      this.host.broadcast({t: 'collab-ended'});
      try { this.host.close(); } catch (e) { void e; }
    }
    resetCollab();
    util.toast('协作已结束');
  };

  collab.leave = function () {
    if (this.mode === 'participant' && this.session) {
      try {
        if (this.session.link) this.session.link.send({t: 'bye'});
        this.session.close();
      } catch (e) { void e; }
    }
    resetCollab();
  };

  /** GUI 侧导出完成：把项目 JSON（+素材）发给协作者 */
  collab.deliverProjectJSON = function (json, target) {
    if (this.mode !== 'host' || !this.host) return;
    var links = target
      ? this.host.links.filter(function (l) { return l.meta.name === target; })
      : this.host.links;
    if (!links.length) return;
    sendProjectPayload(links, json);
  };

  /** 参与者本地编辑后向房主回传（GUI PROJECT_CHANGED 防抖后调用） */
  collab.sendProjectUpdate = function (json) {
    if (this.mode !== 'participant' || !this.session || !this.session.link) return;
    // 参与者改动不需要素材（房主本地就有），直接传项目 JSON
    this.session.link.sendBlob('collab-project', strToBuf(JSON.stringify({
      project: typeof json === 'string' ? json : JSON.stringify(json),
      assets: []
    })));
  };

  /* 编辑器地址带 ?collab=<房间号> 时自动弹出加入框 */
  (function checkCollabInvite () {
    try {
      var params = new URLSearchParams(global.location.search);
      var room = params.get('collab');
      if (room && NW.host) {
        // 等 GUI 就绪后再弹（状态回调由 GUI 注册）
        global.setTimeout(function () {
          if (!collab.mode) collab.openJoin(room);
        }, 6000);
      }
    } catch (e) { void e; }
  })();

  /* 供手机预览面板（misc shim）等外部模块驱动 */
  NW.stageShare = stageShare;
  NW.collab = collab;

  /* -------------------- 局域网协作：项目数据桥（协议 v3） --------------------
 collab-lan.js 已把 collab 的建连/发送方法换成 LAN RPC；这里补上"接收侧"：
 房主收到项目请求 → 让 GUI 导出当前项目（走被覆盖的 deliverProjectJSON 推送）；
 任一端收到已验签的 project-update → 仅在协作中应用；主机收到带 from 的参与者
 更新时先做二次权限校验（v3 6.3），拒绝则丢弃并提示。
 对齐安卓 BridgeHub：原生事件可能早于 GUI React 回调注册/状态提交到达，
 因此本地保留最新一帧 project-update 与未处理的 project-request，待 GUI 就绪后补投，
 并用原生 seq 去重，保证首个工程不丢、不重复应用。 */
  var collabLanGuiHooks = {
    onStateCallbackRegistered: function () {},
    onProjectCallbackRegistered: function () {},
    onListenersCleared: function () {}
  };

  (function installCollabLanBridge () {
    if (!NW.rpc || typeof NW.rpc.on !== 'function') return;

    var sessionActive = !!(collab.state && collab.state.isCollaborating);
    var sessionRole = collab.mode || (collab.state && collab.state.role) || null;
    var pendingUpdate = null;
    var lastUpdateSeq = 0;
    var pendingReqs = [];
    var handledReqSeqs = Object.create(null);
    var handledReqList = [];
    var statePushedToGui = false;
    var stateReadyForProject = false;
    var stateCommitTimer = null;
    var stateCommitSeq = 0;
    var nativeSubPolling = false;
    var flushing = false;

    // React 官方 setState 完成回调（gui/index.js）在 this.state.collaborationState 真正提交后调用，
    // 比固定延时更精确：提交一完成立即放行工程帧；未接入钩子的宿主由兜底定时器放行。
    (function installStateCommitHook () {
      var prevHook = global.__nwCollabStateCommitted;
      global.__nwCollabStateCommitted = function (st) {
        if (typeof prevHook === 'function') { try { prevHook(st); } catch (_e) { void _e; } }
        if (!isSessionLive()) return;
        if (st && st.isCollaborating === false) return;
        stateCommitSeq++;
        if (stateCommitTimer) { clearTimeout(stateCommitTimer); stateCommitTimer = null; }
        statePushedToGui = true;
        stateReadyForProject = true;
        flushBacklog();
      };
    })();

    function seqOf (d) {
      return d && typeof d.seq === 'number' && isFinite(d.seq) ? d.seq : 0;
    }

    function isSessionLive () {
      return sessionActive || !!(collab.state && collab.state.isCollaborating);
    }

    function isHostRole () {
      return sessionRole === 'host' || collab.mode === 'host' ||
        !!(collab.state && collab.state.role === 'host');
    }

    function clearBacklog () {
      pendingUpdate = null;
      pendingReqs = [];
      statePushedToGui = false;
      stateReadyForProject = false;
      if (stateCommitTimer) { clearTimeout(stateCommitTimer); stateCommitTimer = null; }
    }

    function markReqHandled (seq) {
      if (!seq || handledReqSeqs[seq]) return;
      handledReqSeqs[seq] = true;
      handledReqList.push(seq);
      while (handledReqList.length > 128) {
        var old = handledReqList.shift();
        delete handledReqSeqs[old];
      }
    }

    // 直接向原生通知编辑器已订阅（原生立即补发基线状态，150ms 后补发缓存的工程更新/请求）
    function sendNativeSubscribed () {
      if (!global.NWHarmony || typeof global.NWHarmony.invoke !== 'function') return false;
      try {
        global.NWHarmony.invoke('collab', 'editorSubscribed', {}).then(function () {
          scheduleFlush([0, 120, 260]);
        }, function () {});
        return true;
      } catch (_e) { return false; }
    }

    function notifyNativeCollabSubscribed (force) {
      if (sendNativeSubscribed()) {
        return;
      }
      if (nativeSubPolling) return;
      nativeSubPolling = true;
      var tries = 0;
      var timer = setInterval(function () {
        tries++;
        if (sendNativeSubscribed() || tries >= 100) {
          clearInterval(timer);
          nativeSubPolling = false;
        }
      }, 100);
    }

    function ensureStateToGui () {
      if (!isSessionLive() || !callbacks.collaborationStateChange.length) return;
      var snapshot = Object.assign({}, collab.state || {}, { isCollaborating: true });
      if (!snapshot.role && sessionRole) snapshot.role = sessionRole;
      if (!snapshot.permissions && collab.defaultPermissions) snapshot.permissions = collab.defaultPermissions;
      statePushedToGui = true;
      stateReadyForProject = false;
      var expectedCommitSeq = ++stateCommitSeq;
      callbacks.collaborationStateChange.slice().forEach(function (cb) {
        try { cb(Object.assign({}, snapshot)); } catch (e) { void e; }
      });
      // 优先等待 GUI setState 完成回调（__nwCollabStateCommitted）；未接入时 120ms 兜底放行
      if (!stateReadyForProject && expectedCommitSeq === stateCommitSeq) {
        if (stateCommitTimer) clearTimeout(stateCommitTimer);
        stateCommitTimer = setTimeout(function () {
          if (expectedCommitSeq !== stateCommitSeq) return;
          stateReadyForProject = true;
          flushBacklog();
        }, 120);
      }
    }

    function deliverProjectUpdateNow (d) {
      if (d.from && isHostRole() && global.NW.collabPolicy) {
        var check = null;
        try {
          check = global.NW.collabPolicy.evaluateIncoming(d.project, collab.state && collab.state.permissions);
        } catch (e) { check = null; }
        if (check && check.allowed === false) {
          util.toast(check.message || '项目更新被主机权限拒绝');
          return;
        }
      }
      // 直接把原始载荷（sb3/json/裸 JSON）连同 from 交给 GUI（GUI parseCollabProject 支持三种形态），
      // 不再二次 JSON.stringify 或丢弃 from（from 用于 GUI 侧二次权限校验 6.3）
      callbacks.collabProjectUpdate.slice().forEach(function (cb) {
        try { cb({ project: d.project, from: d.from || '' }); } catch (e) { void e; }
      });
    }

    function flushRequests () {
      if (!pendingReqs.length || !callbacks.collabRequestProjectJSON.length) return;
      if (!isSessionLive() || !isHostRole()) {
        if (!isSessionLive()) pendingReqs = [];
        return;
      }
      // 同一目标用户在等待期间多次请求只导出最新一次（按 username 合并，保留最大 seq）
      var byUser = Object.create(null);
      var order = [];
      pendingReqs.forEach(function (item) {
        var key = item.username;
        if (!byUser[key]) { byUser[key] = item; order.push(key); }
        else if (item.seq >= byUser[key].seq) byUser[key] = item;
        markReqHandled(item.seq);
      });
      pendingReqs = [];
      order.forEach(function (key) {
        var item = byUser[key];
        var requestId = 'nw-editor-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        callbacks.collabRequestProjectJSON.slice().forEach(function (cb) {
          try { cb({ requestId: requestId, targetUsername: item.username }); } catch (e) { void e; }
        });
      });
    }

    function flushBacklog () {
      if (flushing) return;
      flushing = true;
      try {
        if (!isSessionLive()) {
          pendingUpdate = null;
          pendingReqs = [];
          return;
        }
        flushRequests();
        if (pendingUpdate) {
          var seq = seqOf(pendingUpdate);
          if (seq && seq <= lastUpdateSeq) {
            pendingUpdate = null;
          } else if (callbacks.collabProjectUpdate.length) {
            if (!statePushedToGui) {
              ensureStateToGui();
            }
            if (pendingUpdate && stateReadyForProject) {
              var item = pendingUpdate;
              pendingUpdate = null;
              if (seq) lastUpdateSeq = seq;
              deliverProjectUpdateNow(item);
            }
          }
        }
      } finally {
        flushing = false;
      }
    }

    function scheduleFlush (delays) {
      (delays || [0]).forEach(function (ms) {
        setTimeout(function () { flushBacklog(); }, ms);
      });
    }

    function enqueueProjectUpdate (d) {
      var seq = seqOf(d);
      if (seq && seq <= lastUpdateSeq) return;
      if (pendingUpdate) {
        var pseq = seqOf(pendingUpdate);
        if (pseq && seq && pseq > seq) return; // latest-wins，不回退到旧工程
      }
      pendingUpdate = d;
      // 多次重试覆盖 React 异步提交窗口；seq 去重保证最多应用一次
      scheduleFlush([0, 80, 200, 450]);
    }

    function enqueueProjectRequest (username, seq) {
      if (seq && (handledReqSeqs[seq] || pendingReqs.some(function (r) { return r.seq === seq; }))) return;
      pendingReqs.push({ username: username, seq: seq });
      while (pendingReqs.length > 32) pendingReqs.shift();
      scheduleFlush([0, 80, 200]);
    }

    // 会话可能已开启但本地尚未收到 host-started/joined（如页面刚重载）：查原生会话兜底
    function withLiveSession (fn) {
      if (isSessionLive()) { fn(); return; }
      var done = function (running, role) {
        if (!running) return;
        sessionActive = true;
        if (role) sessionRole = role;
        ensureStateToGui();
        fn();
      };
      try {
        if (global.NWHarmony && typeof global.NWHarmony.invoke === 'function') {
          global.NWHarmony.invoke('collab', 'isRunning', {}).then(function (r) {
            done(!!(r && r.running === true), r && r.role);
          }, function () {});
        }
      } catch (_e) { void _e; }
    }

    NW.rpc.on('collab', 'host-started', function () {
      sessionActive = true;
      sessionRole = 'host';
      setTimeout(function () {
        ensureStateToGui();
        scheduleFlush([0, 80, 200]);
      }, 0);
    });

    NW.rpc.on('collab', 'joined', function () {
      sessionActive = true;
      sessionRole = 'participant';
      setTimeout(function () {
        ensureStateToGui();
        scheduleFlush([0, 80, 200]);
      }, 0);
    });

    ['left', 'collaboration-ended'].forEach(function (ev) {
      NW.rpc.on('collab', ev, function () {
        sessionActive = false;
        sessionRole = null;
        clearBacklog();
      });
    });

    NW.rpc.on('collab', 'project-request', function (d) {
      var username = (d && d.username !== undefined && d.username !== null)
        ? String(d.username)
        : (d && d.targetUsername ? String(d.targetUsername) : '');
      var seq = seqOf(d);
      if (seq && handledReqSeqs[seq]) return;
      if (isSessionLive() && !isHostRole() && (sessionRole || collab.mode)) return;
      withLiveSession(function () {
        if (!isHostRole()) return;
        enqueueProjectRequest(username, seq);
      });
    });

    NW.rpc.on('collab', 'project-update', function (d) {
      if (!d || !d.project) return;
      var seq = seqOf(d);
      if (seq && seq <= lastUpdateSeq) return;
      withLiveSession(function () { enqueueProjectUpdate(d); });
    });

    collabLanGuiHooks.onStateCallbackRegistered = function () {
      notifyNativeCollabSubscribed(true);
      setTimeout(function () {
        ensureStateToGui();
        scheduleFlush([0, 80, 200]);
      }, 0);
    };
    collabLanGuiHooks.onProjectCallbackRegistered = function () {
      if (isSessionLive() && !statePushedToGui) ensureStateToGui();
      scheduleFlush([0, 80, 200]);
    };
    collabLanGuiHooks.onListenersCleared = function () {
      statePushedToGui = false;
      stateReadyForProject = false;
    };

    notifyNativeCollabSubscribed(false);
  })();

  /* GUI 的加密保存 / 打开密码框从 EditorPreload.setLocale(locale).strings 取文案，
 空对象会把弹窗默认文案覆盖成 undefined，这里补齐中英文（对应桌面版 l10n）。 */
  var EDITOR_LOCALE_STRINGS = {
    zh: {
      'prompt.ok': '确定',
      'prompt.cancel': '取消',
      'encrypted-save.title': '加密保存',
      'encrypted-save.title-label': '标题',
      'encrypted-save.password-label': '密码',
      'encrypted-save.confirm-password-label': '确认密码',
      'encrypted-save.save-button': '加密并保存',
      'encrypted-save.cancel-button': '取消',
      'encrypted-save.password-mismatch': '两次输入的密码不一致',
      'encrypted-save.empty-password': '密码不能为空',
      'encrypted-save.empty-title': '标题不能为空',
      'encrypted-save.wrong-password': '密码错误，请重试。',
      'encrypted-save.ok-button': '确定'
    },
    en: {
      'prompt.ok': 'OK',
      'prompt.cancel': 'Cancel',
      'encrypted-save.title': 'Encrypted Save',
      'encrypted-save.title-label': 'Title',
      'encrypted-save.password-label': 'Password',
      'encrypted-save.confirm-password-label': 'Confirm Password',
      'encrypted-save.save-button': 'Encrypt & Save',
      'encrypted-save.cancel-button': 'Cancel',
      'encrypted-save.password-mismatch': 'Passwords do not match',
      'encrypted-save.empty-password': 'Password cannot be empty',
      'encrypted-save.empty-title': 'Title cannot be empty',
      'encrypted-save.wrong-password': 'Wrong password. Please try again.',
      'encrypted-save.ok-button': 'OK'
    }
  };

  var EditorPreload = {
    /* ---- 基础 ---- */
    isInitiallyFullscreen: () => false,
    getInitialFile: () => storage.takePendingFile().then(function (pending) {
      if (!pending || !pending.buffer) return null;
      // .npnp 加密项目由 GUI 密码框 + EditorPreload.decryptNpnpFile 解密后加载，
      // 这里照常返回 id，不再拦截。
      // 校验：接收历史里可能残留 0B / 损坏的 sb3（传输中断留下）。
      // 空 zip 里没有 project.json，GUI 的 fixJSON 会对空串 JSON.parse('') 抛
      // "Unexpected end of JSON input"。这里在喂给 vm.loadProject 前拦截：
      // sb3/np1/viewsb3 必须是 zip（PK 头）且至少要有完整 zip 结构（>22 字节 EOCD）。
      var buf = pending.buffer;
      var bytes = null;
      if (buf) {
        if (typeof ArrayBuffer !== 'undefined' && buf instanceof ArrayBuffer) {
          bytes = new Uint8Array(buf);
        } else if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(buf)) {
          bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        } else if (typeof buf.length === 'number') {
          bytes = new Uint8Array(buf);
        }
      }
      var isSb3 = /\.(sb3|np1)$/i.test(String(pending.name || ''));
      var badZip = !bytes || bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4B;
      if (isSb3 && badZip) {
        if (NW.util && NW.util.toast) {
          NW.util.toast('项目文件为空或损坏（' + (bytes ? bytes.length : 0) + ' B），已跳过加载。请在接续页删除后重新接收。');
        }
        return null;
      }
      var id = 'pending-' + (++fileSeq);
      pendingFileMap.set(id, pending);
      // GUI getInitialFile 会把该 id 包装成 WrappedFileHandle 设为当前 fileHandle，
      // 后续「保存」经 WrappedFileHandle → ipcStartWriteStream(id) 写入这里。
      handleMap.set(id, { name: pending.name || 'project.sb3', uri: '' });
      return id;
    }).catch(function () { return null; }),

    /* ---- 文件 ---- */
    getFile: getFile,
    openedFile: () => {},
    closedFile: () => {},
    showOpenFilePicker: showOpenFilePicker,
    showSaveFilePicker: showSaveFilePicker,
    showEncryptedSaveFilePicker: showEncryptedSaveFilePicker,
    showViewsb3SaveFilePicker: showViewsb3SaveFilePicker,
    startWriteStream: startWriteStream,

    encryptAndSave: encryptAndSave,
    decryptNpnpFile: decryptNpnpFile,
    encryptAndSaveViewsb3: encryptAndSaveViewsb3,
    saveProjectAsOther: saveProjectAsOther,

    setLocale: (locale) => {
      var lang = String(locale || '').toLowerCase();
      var strings = lang.indexOf('zh') === 0 ? EDITOR_LOCALE_STRINGS.zh : EDITOR_LOCALE_STRINGS.en;
      return { strings: strings };
    },
    /* 未保存更改标记：gui 每次工程状态变化时调用；保存成功由桥接层清除。
 平板端返回条据此弹出「未保存更改」确认框 */
    setChanged: (changed) => {
      global.__NW_DIRTY = changed !== false;
    },
    /* 上游 GUI 工程编号回调（分配/载入项目编号、新建项目置 null 时触发）：
 记录编号并通过跨窗口总线广播，供 NeoWarp AI 窗口实时切换会话存储分区 */
    reportNeoWarpAIProjectId: (id) => {
      lastAiProjectId = id || null;
      try {
        if (NW.host && typeof NW.host.emit === 'function') {
          NW.host.emit('editor', 'aiProjectId', { projectId: lastAiProjectId });
        }
      } catch (_e) { /* 广播失败不影响编辑器 */ }
    },
    setIsFullScreen: (isFullScreen) => {
      if (isFullScreen && global.document.documentElement.requestFullscreen) {
        global.document.documentElement.requestFullscreen().catch(() => {});
      } else if (!isFullScreen && global.document.exitFullscreen) {
        global.document.exitFullscreen().catch(() => {});
      }
    },

    /* ---- 窗口 ---- */
    openNewWindow: () => {
      global.open(global.location.href, '_blank');
      return Promise.resolve(true);
    },
    openAddonSettings: () => {
      openAppWindow('addons', new URL('../addons/addons.html', global.location.href).href, {
        title: '附加组件设置',
        width: Math.min(1100, global.innerWidth - 48),
        height: Math.min(760, global.innerHeight - 48)
      });
      return Promise.resolve(true);
    },
    openDesktopSettings: () => {
      openAppWindow('desktop-settings', new URL('../desktop-settings/desktop-settings.html', global.location.href).href, {
        title: '设置',
        width: Math.min(1020, global.innerWidth - 48),
        height: Math.min(720, global.innerHeight - 48),
        minimizable: false,
        maximizable: false,
        resizable: false
      });
      return Promise.resolve(true);
    },
    openPrivacy: () => {
      openAppWindow('privacy', new URL('../privacy/privacy.html', global.location.href).href, {
        title: '隐私设置',
        width: 760,
        height: 620
      });
      return Promise.resolve(true);
    },
    openAbout: () => {
      openAppWindow('about', new URL('../about/about.html', global.location.href).href, {
        title: '关于 NeoWarp',
        width: 760,
        height: 620,
        resizable: false
      });
      return Promise.resolve(true);
    },
    openContact: () => {
      openAppWindow('contact', new URL('../contact/contact.html', global.location.href).href, {
        title: '联系我们',
        width: 560,
        height: 560,
        resizable: false
      });
      return Promise.resolve(true);
    },
    openPackager: () => {
      openAppWindow('packager', new URL('migrate-helper.html', global.location.href).href, {
        title: '打包器',
        width: 900,
        height: 640
      });
      return Promise.resolve(true);
    },

    /**
 * 本地扩展库（Expands）。桌面版扫描 Expands/ 目录；网页版从虚拟文件系统
 * 读取扩展编辑器保存过的 .js，生成等价的库条目。
 */
    getNeowarpExpands: () => NW.storage.vfsList().then(function (entries) {
      return entries
        .filter(function (entry) { return /\.js$/i.test(entry.path || ''); })
        .map(function (entry) {
          var code = String(entry.content == null ? '' : entry.content);
          var match = /^\/\/\s*ID:\s*(\S+)\s*$/m.exec(code.slice(0, 2048));
          var base = String(entry.path).replace(/\.js$/i, '').split('/').pop() || 'extension';
          var url = '';
          try {
            url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
          } catch (e) {
            url = '';
          }
          return {
            name: base,
            extensionId: match ? match[1] : ('neowarp_' + base),
            extensionURL: url,
            iconURL: null,
            insetIconURL: null,
            description: '',
            author: 'NeoWarp'
          };
        })
        .filter(function (item) { return !!item.extensionURL; });
    }).catch(function () { return []; }),

    openAI: () => {
      var handle = openAppWindow('ai-assistant', new URL('../ai/ai-assistant.html', global.location.href).href, {
        title: 'AI 助手',
        width: 480,
        height: 820,
        minWidth: 380,
        minHeight: 420
      });
      return Promise.resolve(!!handle);
    },

    openExtensionEditor: (payload) => {
      var handle = openAppWindow('extension-editor', new URL('../extension-editor/extension-editor.html', global.location.href).href, {
        title: '扩展编辑器',
        width: Math.min(1180, global.innerWidth - 48),
        height: Math.min(800, global.innerHeight - 48)
      });
      if (handle && payload) {
        pendingExtensionFiles.push(payload);
      }
      return Promise.resolve(true);
    },

    openTodoList: () => {
      openAppWindow('todo-list', new URL('../todo-list/todo-list.html', global.location.href).href, {
        title: '待办清单',
        width: 520,
        height: 680
      });
      return Promise.resolve(true);
    },
    openTaskManager: () => {
      openAppWindow('task-manager', new URL('../task-manager/task-manager.html', global.location.href).href, {
        title: '任务管理器',
        width: 640,
        height: 620
      });
      return Promise.resolve(true);
    },
    openProjectAnalysis: () => {
      openAppWindow('project-analysis', new URL('../project-analysis/project-analysis.html', global.location.href).href, {
        title: '工程分析',
        width: 900,
        height: 680
      });
      return Promise.resolve(true);
    },
    openMobilePreview: () => {
      openAppWindow('mobile-preview', new URL('../mobile-preview/mobile-preview.html', global.location.href).href, {
        title: '手机预览',
        width: 480,
        height: 620
      });
      return Promise.resolve(true);
    },
    /* 更多菜单 → 接续：弹方向选择（发送到电脑 / 发送到手机），再执行。
 此前只调 editorSend（发送到手机），且在未保存时静默失败，
 表现为「接续点不开」。现统一走 chooseAndSend，两条路都可用。 */
    openHandoff: () => {
      /* 不再走 NWHandoff.chooseAndSend（原生 promptAction 在
 编辑器桥回调中不稳定）：先弹本页顶层方向选择，再直连原生桥执行。 */
      return chooseHandoffTarget().then(function (choice) {
        if (choice !== 0 && choice !== 1) return false;
        var bridge = global.NWHarmony;
        if (!(bridge && typeof bridge.invoke === 'function')) {
          handoffToast('鸿蒙接续服务未就绪');
          return false;
        }
        if (choice === 0) {
          return bridge.invoke('handoff', 'scanAndSend', { filePath: '', fileName: '', kind: '' })
            .then(function (r) {
              if (r && r.error) { handoffToast(r.error); return false; }
              return true;
            }).catch(function (e) { handoffToast((e && e.message) || '扫码发送失败'); return false; });
        }
        return bridge.invoke('handoff', 'listSendCandidates', {}).then(function (res) {
          var files = (res && res.files) || [];
          var path = files.length > 0 ? String(files[0].path || '') : '';
          if (path.length === 0) { handoffToast('请先在编辑器保存一次项目'); return false; }
          return bridge.invoke('handoff', 'startSession', { mode: 'send', filePath: path })
            .then(function (r) {
              if (!r || !r.success) { handoffToast((r && r.error) || '开启接续会话失败'); return false; }
              if (global.NWWindow && typeof global.NWWindow.open === 'function') {
                global.NWWindow.open({
                  key: 'handoff-qr-' + Date.now(),
                  title: '扫码接续',
                  url: new URL('../handoff/handoff-qr.html', global.location.href).href,
                  width: 460,
                  height: 560
                });
              }
              return true;
            }).catch(function (e) { handoffToast((e && e.message) || '开启接续失败'); return false; });
        }).catch(function (e) { handoffToast((e && e.message) || '读取项目失败'); return false; });
      }).catch(function () { return false; });
    },

    /* ---- 媒体设备 / 自定义 ---- */
    getPreferredMediaDevices: async () => {
      try {
        var devices = await global.navigator.mediaDevices.enumerateDevices();
        var microphone = (devices.find(function (d) { return d.kind === 'audioinput'; }) || {}).deviceId || null;
        var camera = (devices.find(function (d) { return d.kind === 'videoinput'; }) || {}).deviceId || null;
        return { microphone: microphone, camera: camera, audioInputId: microphone || '', videoInputId: camera || '' };
      } catch (e) {
        return { microphone: null, camera: null, audioInputId: '', videoInputId: '' };
      }
    },

    getAdvancedCustomizations: async () => ({
      userscript: util.readLocal('neowarp:userscript', ''),
      userstyle: util.readLocal('neowarp:userstyle', '')
    }),

    setExportForPackager: (callback) => {
      global._neowarpExportForPackager = callback;
    },

    /* ---- 系统状态 ---- */
    /* 顶栏 CPU/RAM 必须与任务管理器同源：任务管理器走原生
 system.getStats（ArkTS PerformanceManager），此前顶栏用页面内
 cpuEstimate + performance.memory 估算，两者必然对不上。这里优先
 使用同一份原生数据，桥不可用时才回退估算。 */
    getSystemStats: async () => {
      var fallback = function () {
        var usedMemory = 0;
        var totalMemory = 0;
        var perfMemory = global.performance && global.performance.memory;
        if (perfMemory) {
          usedMemory = perfMemory.usedJSHeapSize || 0;
          totalMemory = perfMemory.jsHeapSizeLimit || 0;
        } else if (global.navigator.deviceMemory) {
          totalMemory = global.navigator.deviceMemory * 1024 * 1024 * 1024;
        }
        var ramUsedMB = Math.max(0, Math.round(usedMemory / 1024 / 1024));
        var cpuPercent = Math.round(cpuEstimate * 10) / 10;
        return {
          cpuPercent: cpuPercent,
          ramUsedMB: ramUsedMB,
          usedMemory: usedMemory,
          totalMemory: totalMemory,
          cpuUsage: cpuPercent,
          memory: { used: usedMemory, total: totalMemory }
        };
      };
      if (!(global.NWHarmony && typeof global.NWHarmony.invoke === 'function')) return fallback();
      try {
        var result = await global.NWHarmony.invoke('system', 'getStats', {});
        var stats = (result && result.system) || result || {};
        var usedMB = Number(stats.memoryUsedMB) || 0;
        var totalMB = Number(stats.memoryTotalMB) || 0;
        var cpu = Number(stats.cpuPercent) || 0;
        if (usedMB === 0 && totalMB === 0 && cpu === 0) return fallback();
        return {
          cpuPercent: cpu,
          ramUsedMB: usedMB,
          usedMemory: usedMB * 1024 * 1024,
          totalMemory: totalMB * 1024 * 1024,
          cpuUsage: cpu,
          memory: { used: usedMB * 1024 * 1024, total: totalMB * 1024 * 1024 },
          ramTotalMB: totalMB
        };
      } catch (_e) {
        return fallback();
      }
    },
    getTopBarDeviceStats: () => storage.getSettings().topBarDeviceStats !== false,
    // 顶栏设备占用开关：本地存储变化或跨窗口广播时推进菜单栏实时显隐
    onTopBarDeviceStatsChanged: (callback) => {
      storage.onSettingsChanged(function (key, value) {
        if (key === 'topBarDeviceStats') callback(value);
      });
      util.onBroadcast(function (message) {
        if (message.type === 'topBarDeviceStats') callback(message.data && message.data.enabled);
      });
    },
    getAISystemInfo: async () => {
      var stats = await EditorPreload.getSystemStats();
      return {
        platform: 'web',
        version: global.NW_VERSION || '2.0.0',
        cpuPercent: stats.cpuPercent,
        ramUsedMB: stats.ramUsedMB
      };
    },

    /* ---- 分离舞台 ---- */
    detachStage: () => {
      openAppWindow('detached-stage', new URL('../detached-stage/index.html', global.location.href).href, {
        title: '分离舞台',
        width: 720,
        height: 600
      });
      return Promise.resolve(true);
    },
    reattachStage: () => {},
    /* 分离舞台帧输出：RGBA 像素先画到 canvas 转成正立 JPEG（typed array
 无法过 JSON 总线且体积过大），再经 editor 服务广播给分离窗口。 */
    sendStageFrame: (frame) => {
      try {
        if (!frame || !frame.pixels || !frame.pixels.subarray) return;
        var w = Math.floor(frame.width) || 0;
        var h = Math.floor(frame.height) || 0;
        if (!(w > 0 && h > 0) || frame.pixels.length !== w * h * 4) return;
        var detachedCanvas = document.createElement('canvas');
        detachedCanvas.width = w;
        detachedCanvas.height = h;
        var detachedCtx = detachedCanvas.getContext('2d');
        if (!detachedCtx) return;
        var detachedImg = detachedCtx.createImageData(w, h);
        var detachedRow = w * 4;
        for (var y = 0; y < h; y++) {
          detachedImg.data.set(frame.pixels.subarray((h - 1 - y) * detachedRow, (h - y) * detachedRow), y * detachedRow);
        }
        detachedCtx.putImageData(detachedImg, 0, 0);
        if (typeof NW !== 'undefined' && NW.host && typeof NW.host.emit === 'function') {
          NW.host.emit('editor', 'stageFrame', {
            dataUrl: detachedCanvas.toDataURL('image/jpeg', 0.8),
            width: w,
            height: h,
            stageWidth: frame.stageWidth || 0,
            stageHeight: frame.stageHeight || 0
          });
        }
      } catch (_e) { /* 出帧失败不影响编辑器本身 */ }
    },
    onStageDetached: (cb) => { callbacks.stageDetached = cb; },
    onStageReattached: (cb) => { callbacks.stageReattached = cb; },
    onStageFrameSize: (cb) => { callbacks.stageFrameSize = cb; },
    onSoloPixelStream: (cb) => { callbacks.soloPixelStream = cb; },
    onDetachedStageInput: (cb) => { callbacks.detachedStageInput = cb; },

    /* ---- 背景图 / 品牌 ---- */
    getCodeAreaBackgroundImage: () => util.readLocal('neowarp:codeBg', null),
    setCodeAreaBackgroundImage: async (imageData) => {
      util.writeLocal('neowarp:codeBg', imageData || null);
    },
    getStageAreaBackgroundImage: () => util.readLocal('neowarp:stageBg', null),
    setStageAreaBackgroundImage: async (imageData) => {
      util.writeLocal('neowarp:stageBg', imageData || null);
    },
    // 标签栏「源代码Beta」按钮显隐（编辑器设置模态框 → 外观）：
    // 本地存储 + 广播，多标签页实时同步
    getShowSourceCodeButton: () => {
      // localStorage 会把布尔转成 "true"/"false" 字符串，这里统一解析；
      // 未存储过时默认显示
      var value = util.readLocal('neowarp:showSourceCodeButton', null);
      return value === null ? true : String(value) !== 'false';
    },
    setShowSourceCodeButton: async (enabled) => {
      util.writeLocal('neowarp:showSourceCodeButton', enabled !== false);
      util.broadcast('showSourceCodeButton', enabled !== false);
    },
    onShowSourceCodeButtonChanged: (callback) => {
      util.onBroadcast(function (message) {
        if (message.type === 'showSourceCodeButton') callback(message.data);
      });
    },
    getGlobalUITheme: async () => storage.getSettings().uiTheme || 'system',
    onGlobalUIThemeChanged: (callback) => {
      storage.onSettingsChanged(function (key, value) {
        if (key === 'uiTheme') callback(value);
      });
      util.onBroadcast(function (message) {
        if (message.type === 'uiTheme') callback(message.data);
      });
    },

    // 顶部工具栏高度（normal / narrow）。同步返回：需要在 React 渲染前
    // 拿到值，让 Blockly 首次注入时就按正确高度测量代码区。
    getToolbarHeight: () => {
      var value = storage.getSettings().toolbarHeight;
      return value === 'narrow' ? 'narrow' : 'normal';
    },
    onToolbarHeightChanged: (callback) => {
      storage.onSettingsChanged(function (key, value) {
        if (key === 'toolbarHeight') callback(value);
      });
      util.onBroadcast(function (message) {
        if (message.type === 'toolbarHeight') callback(message.data && message.data.height);
      });
    },

    /* ---- AI / 扩展协作回调 ---- */
    onRequestProjectJSON: (cb) => { callbacks.requestProjectJSON.push(cb); },
    sendProjectJSON: (data) => {
      // 项目分析缓存：把 projectJSON 分片写入原生沙箱文件，分析窗口经 HTTP 端点
      // 无大小限制读取。跨窗口 RPC 的 bus 回传会把整个 JSON 内联进 runJavaScript
      // 脚本，受原生 2MB 桥限制，大项目必然失败。这里走分片写 + HTTP 读绕开。
      cacheAnalysisProject(data && data.projectJSON);
      resolveRequest(data && data.requestId, {
        projectJSON: data && data.projectJSON,
        // AI 助手 / SOLO 的快照上下文依赖这三个字段（上游 2.5+ 由 GUI 一并回传）：
        // 此前只转发 projectJSON/assetSize，导致 snapshot 缺失，AI 把已选工程判定为
        // 「内容暂不可读」，SOLO 因此无法连接到工程。
        extensionBlocks: data && data.extensionBlocks,
        snapshot: data && data.snapshot,
        projectId: data && data.projectId,
        assetSize: data && data.assetSize,
        assetCostumeSize: data && data.assetCostumeSize,
        assetSoundSize: data && data.assetSoundSize
      });
    },
    onApplyProject: (cb) => { callbacks.applyProject.push(cb); },
    onApplySprite: (cb) => { callbacks.applySprite.push(cb); },
    onRequestSpriteLibrary: (cb) => { callbacks.requestSpriteLibrary.push(cb); },
    sendSpriteLibrary: (data) => { global._neowarpSpriteLibrary = data; },
    fetchImage: async (url) => {
      var response = await fetch(url);
      var blob = await response.blob();
      return new Uint8Array(await blob.arrayBuffer());
    },
    onAIToolCall: (cb) => { callbacks.aiToolCall.push(cb); },
    sendAIToolResponse: (data) => {
      resolveRequest(data && data.requestId, data && data.result);
    },
    onRequestTheme: (cb) => { callbacks.requestTheme.push(cb); },
    sendTheme: () => {},
    notifyThemeChanged: (theme) => { if (NW.host) NW.host.notifyAppearanceChanged(); },
    onRequestSpriteStats: (cb) => { callbacks.spriteStats.push(cb); },
    sendSpriteStats: (data) => {
      resolveRequest(data && data.requestId, data);
      // 同步角色数据到原生缓存：任务管理器是独立子窗口，跨窗口 RPC 发现存在竞态，
      // 原生 system.getStats 的 sprites 作为可靠回退源供其直连读取。
      try {
        var bridge = global.NWHarmony;
        if (bridge && data && data.sprites) {
          // 先更新本页缓存：harmony-bridge 覆盖的 editor.getSpriteStats 读的就是它，
          // 任务管理器经 RPC 取角色数据时即可拿到 VM 真实值，不再停在「获取角色数据中」。
          if (typeof bridge.reportSpriteStats === 'function') bridge.reportSpriteStats(data.sprites);
          if (typeof bridge.invoke === 'function') {
            bridge.invoke('system', 'reportSpriteStats', { sprites: data.sprites })
              .catch(function () { /* 原生未就绪时忽略，RPC 通道仍可用 */ });
          }
        }
      } catch (e) { /* 非桥环境忽略 */ }
    },
    // 图片编辑器「导出到 Scratch 项目」：把图片导入为造型 / 新角色
    onImportCostume: (cb) => { callbacks.importCostume.push(cb); },
    sendImportCostumeResult: (data) => { resolveRequest(data && data.requestId, data); },
    removeAllAIListeners: () => {
      callbacks.requestProjectJSON.length = 0;
      callbacks.applyProject.length = 0;
      callbacks.applySprite.length = 0;
      callbacks.aiToolCall.length = 0;
      callbacks.requestTheme.length = 0;
      // 注意：不清空 spriteStats —— GUI 在调用 removeAllAIListeners 之前注册
      // onRequestSpriteStats（见 desktop-hoc.jsx 注释），清掉会让角色统计/列表失效
      callbacks.importCostume.length = 0;
    },

    onAddExtension: (cb) => { callbacks.addExtension.push(cb); },
    sendAddExtensionResult: (data) => { resolveRequest(data && data.requestId, data); },
    /* 调试用：返回各回调的注册状态（GUI didMount 完成后 addExtension 应为 1） */
    _nwDebugCallbacks: () => Object.keys(callbacks).map(function (k) {
      var list = callbacks[k];
      return k + ':' + (list && list.length ? 1 : 0);
    }).join(','),
    openExtensionInEditor: (payload) => EditorPreload.openExtensionEditor(payload),
    onMyExtensionsUpsert: (cb) => { callbacks.myExtensionsUpsert.push(cb); },
    sendMyExtensionsUpsertResult: (data) => { resolveRequest(data && data.requestId, data); },

    /* ---- 待加入的桌面能力，先给出安全空实现 ---- */
    onSoloExportProject: (cb) => { callbacks.soloExportProject.push(cb); },
    sendSoloExportProject: (data) => { resolveRequest(data && data.requestId, data); },
    onSoloStageStream: (cb) => { callbacks.soloStageStream = cb; },
    sendSoloStageFrame: (dataURL) => { stageShare.pushFrame(dataURL); },
    sendSoloStageOverlays: (data) => { stageShare.pushOverlays(data); },
    onSoloStageAnswer: (cb) => { callbacks.soloStageAnswer.push(cb); },
    onSoloStageControl: (cb) => { callbacks.soloStageControl.push(cb); },
    sendSoloStageControl: (data) => { resolveRequest(data && data.requestId, (data && data.result) ? data.result : data); },
    sendSoloStageRunStatus: () => {},

    /* 协作入口必须打开上游独立协作窗口（collaboration.html），
 保留上游协作 UI 原样。此前这里直接调 collab.openHost()（只改内部 state、
 不打开窗口）与 collab.openJoin()（被 collab-lan.js 覆盖成空函数），
 表现为「发起/加入协作点不动」。窗口 key 带 host/join 便于 shim 判定初始视图。 */
    openCollaborationHost: () => {
      openAppWindow('collaboration-host', new URL('../collaboration/collaboration.html', global.location.href).href, {
        title: '多人协作', width: 560, height: 720
      });
      return Promise.resolve(true);
    },
    openCollaborationJoin: () => {
      openAppWindow('collaboration-join', new URL('../collaboration/collaboration.html', global.location.href).href, {
        title: '多人协作', width: 560, height: 720
      });
      return Promise.resolve(true);
    },
    endCollaboration: () => collab.end(),
    leaveCollaboration: () => collab.leave(),
    openCollaborationChat: () => {
      if (typeof global.__nwOpenCollabDialog === 'function') global.__nwOpenCollabDialog();
    },
    checkCollaborationPermission: async () => !!(collab.state && collab.state.isCollaborating),
    onCollaborationStateChange: (cb) => {
      callbacks.collaborationStateChange.push(cb);
      collabLanGuiHooks.onStateCallbackRegistered();
    },
    onCollaborationChatMessage: (cb) => { callbacks.collaborationChatMessage.push(cb); },
    onCollaborationEnded: (cb) => { callbacks.collaborationEnded.push(cb); },
    onCollabRequestProjectJSON: (cb) => {
      callbacks.collabRequestProjectJSON.push(cb);
      collabLanGuiHooks.onProjectCallbackRegistered();
    },
    sendCollabProjectJSON: (json, target) => collab.deliverProjectJSON(json, target),
    onCollabProjectUpdate: (cb) => {
      callbacks.collabProjectUpdate.push(cb);
      collabLanGuiHooks.onProjectCallbackRegistered();
    },
    sendCollabProjectUpdate: (json) => collab.sendProjectUpdate(json),
    removeAllCollaborationListeners: () => {
      callbacks.collaborationStateChange.length = 0;
      callbacks.collaborationChatMessage.length = 0;
      callbacks.collaborationEnded.length = 0;
      callbacks.collabRequestProjectJSON.length = 0;
      callbacks.collabProjectUpdate.length = 0;
      collabLanGuiHooks.onListenersCleared();
    }
  };

  global.EditorPreload = EditorPreload;

  global.PromptsPreload = {
    alert: (message) => { nativeAlert(message); return true; },
    confirm: (message) => nativeConfirm(message)
  };

  /* ------------- 扩展编辑器需要的待打开文件（序号从 1 开始） ------------- */
  var pendingExtensionFiles = [];
  global.__neowarpTakeExtensionFiles = function () {
    var files = pendingExtensionFiles.slice();
    pendingExtensionFiles.length = 0;
    return files;
  };

  /* -------------------- 注册为宿主的 editor 服务 -------------------- */
  if (NW.host) {
    var WINDOW_ID = 'editor-' + Math.random().toString(36).slice(2, 8);

    NW.host.register('editor', {
      // options.snapshotOnly 为 true 时（AI 助手页面）：只要工程快照 snapshot（带编号的 DSL）和
      // extensionBlocks，不让编辑器再序列化整份工程 JSON，返回整份结果；
      // 不带参数时（项目分析页面）照旧只返回工程 JSON 的字符串
      getProjectCode: function (options) {
        var snapshotOnly = !!(options && options.snapshotOnly);
        // 与桌面主进程一致：AI 上下文请求带 ensureProjectId，首次使用 AI 时由 GUI
        // 分配工程编号并写入 NeoWarpAI 文件，回包附带 projectId（编辑器 projectJSON 传回）。
        var ensureProjectId = options && options.ensureProjectId !== undefined
          ? !!options.ensureProjectId : snapshotOnly;
        return awaitCallback('requestProjectJSON', function (requestId) {
          return { requestId: requestId, needJson: !snapshotOnly, ensureProjectId: ensureProjectId };
        }, 90000).then(function (result) {
          if (snapshotOnly) return result || null;
          return (result && result.projectJSON) || null;
        });
      },

      /* 只读当前工程的 AI 编号（AI 页初始化查询）：不生成新编号，避免无谓标脏项目 */
      getProjectId: function () {
        return awaitCallback('requestProjectJSON', function (requestId) {
          return { requestId: requestId, needJson: false, ensureProjectId: false };
        }, 20000).then(function (result) {
          var id = (result && result.projectId) || null;
          lastAiProjectId = id;
          return id;
        }).catch(function () { return lastAiProjectId; });
      },

      applyProject: function (projectJSON) {
        if (!callbacks.applyProject.length) return { success: false, error: '编辑器尚未就绪' };
        callbacks.applyProject.forEach(function (cb) {
          try { cb({ projectJSON: projectJSON }); } catch (e) { /* 忽略 */ }
        });
        return { success: true };
      },

      applySprite: function (spriteJSON, targetId) {
        if (!callbacks.applySprite.length) return { success: false, error: '编辑器尚未就绪' };
        callbacks.applySprite.forEach(function (cb) {
          try { cb({ spriteJSON: spriteJSON, targetId: targetId }); } catch (e) { /* 忽略 */ }
        });
        return { success: true };
      },

      getSpriteLibrary: function () {
        return awaitCallback('requestSpriteLibrary', function (requestId) {
          return { requestId: requestId };
        }, 30000).catch(function () { return null; });
      },

      /* ---- 分离舞台：分离窗口经 editor 服务回传尺寸 / 输入 / 就绪 ---- */
      stageFrameSize: function (size) {
        if (callbacks.stageFrameSize) {
          try { callbacks.stageFrameSize(size); } catch (_e) { /* 忽略 */ }
        }
        return { success: true };
      },

      soloPixelStream: function (opts) {
        /* SOLO 放大舞台的像素流（与分离舞台同一像素抓帧通道） */
        if (callbacks.soloPixelStream) {
          try { callbacks.soloPixelStream(opts || {}); } catch (_e) { /* 忽略 */ }
        }
        return { success: true };
      },

      detachedStageInput: function (data) {
        if (callbacks.detachedStageInput) {
          try { callbacks.detachedStageInput(data); } catch (_e) { /* 忽略 */ }
        }
        return { success: true };
      },

      detachedStageReady: function () {
        /* 分离页就绪：通知 GUI 开始向分离窗口出帧 */
        if (callbacks.stageDetached) {
          try { callbacks.stageDetached(); } catch (_e) { /* 忽略 */ }
        }
        return { success: true };
      },

      callTool: function (toolName, params) {
        return awaitCallback('aiToolCall', function (requestId) {
          return { requestId: requestId, toolName: toolName, params: params };
        }, 600000).then(function (result) {
          return result || { success: false, error: '编辑器未返回结果' };
        }, function (error) {
          return { success: false, error: (error && error.message) || String(error) };
        });
      },

      /* -------------------- SOLO 页内舞台桥 --------------------
 SOLO 页面通过 editor 服务唤醒 GUI 的 8fps 舞台帧循环，并转发
 绿旗/停止等控制指令；帧本身由 EditorPreload.sendSoloStageFrame
 经跨窗口总线广播（见 stageShare.pushFrame）。 */
      startSoloStageStream: function () {
        // 激活帧流时带上弹层设置的抓帧尺寸（无覆盖则不带，GUI 走默认 480×360）
        if (callbacks.soloStageStream) {
          callbacks.soloStageStream(soloStageSizeOverride
            ? { active: true, size: { width: soloStageSizeOverride.width, height: soloStageSizeOverride.height } }
            : { active: true });
        }
        return { success: true };
      },

      stopSoloStageStream: function () {
        if (callbacks.soloStageStream) callbacks.soloStageStream({ active: false });
        return { success: true };
      },

      soloStageControl: function (action, params) {
        // 放大弹层的 resize：先记住目标尺寸（重载后仍生效），再转 GUI 执行
        // vm.renderer.resize(w,h) 并立即重出帧
        if (action === 'resize' && params) rememberSoloStageSize(params);
        if (!callbacks.soloStageControl || !callbacks.soloStageControl.length) {
          return Promise.resolve({ success: false, error: '编辑器尚未就绪' });
        }
        return awaitCallback('soloStageControl', function (requestId) {
          return { requestId: requestId, action: action, params: params || null };
        }, 10000).catch(function (error) {
          return { success: false, error: (error && error.message) || String(error) };
        });
      },

      /* -------------------- SOLO 工程桥（AI 页 SOLO 模式） --------------------
 选中 sb3 时由 SOLO 窗口调用：写入本窗口待打开缓冲并重载，
 走与「接续自动打开」完全相同的加载链路（含素材资源）。 */
      openProjectFromSolo: function (name, data) {
        try {
          var binary = global.atob(String(data || ""));
          var bytes = new Uint8Array(binary.length);
          for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          var loadNow = function (vm) {
            return Promise.resolve()
              .then(function () { return vm.loadProject(bytes.buffer); })
              .then(function () {
                global.__NW_DIRTY = false;
                try { vm.emitWorkspaceUpdate(); } catch (_e) { /* no-op */ }
                return { success: true };
              })
              .catch(function (e) {
                return { success: false, error: "无法加载该工程：" + ((e && e.message) || String(e)) };
              });
          };
          var vm = global.vm;
          if (vm && typeof vm.loadProject === "function") return loadNow(vm);
          /* VM 尚未就绪：轮询等待 VM 就绪后直接 loadProject，不走 pendingFile+reload
             （reload 失败会把窗口开成默认空白新工程，表现为"加载不了项目、全是新项目"） */
          return new Promise(function (resolve) {
            var started = Date.now();
            var timer = setInterval(function () {
              var cur = global.vm;
              if (cur && typeof cur.loadProject === "function") {
                clearInterval(timer);
                loadNow(cur).then(resolve);
                return;
              }
              if (Date.now() - started > 30000) {
                clearInterval(timer);
                resolve({ success: false, error: "编辑器尚未就绪，未能加载工程" });
              }
            }, 200);
          });
        } catch (e) {
          return Promise.resolve({ success: false, error: (e && e.message) || String(e) });
        }
      },

      /* SOLO 保存：导出当前编辑器工程为 sb3（base64），由 SOLO 窗口用系统保存框落盘 */
      exportProjectSb3: function () {
        try {
          var vm = global.vm;
          if (!vm || typeof vm.saveProjectSb3 !== 'function') {
            return Promise.resolve({ success: false, error: '编辑器尚未就绪' });
          }
          return Promise.resolve(vm.saveProjectSb3()).then(function (blob) {
            if (blob && typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
            if (blob instanceof ArrayBuffer) return blob;
            if (blob && blob.buffer instanceof ArrayBuffer) return blob.buffer;
            throw new Error('无法读取工程数据');
          }).then(function (buf) {
            return { success: true, data: bytesToBase64(new Uint8Array(buf)) };
          }).catch(function (e) {
            return { success: false, error: (e && e.message) || String(e) };
          });
        } catch (e) {
          return Promise.resolve({ success: false, error: (e && e.message) || String(e) });
        }
      },

      getSpriteStats: function () {
        return awaitCallback('spriteStats', function (requestId) {
          return { requestId: requestId };
        }, 30000).catch(function () { return { sprites: [], totalThreads: 0 }; });
      },

      importCostume: function (targetId, name, dataUrl, asNewSprite) {
        return importCostumeLocal(targetId, name, dataUrl, asNewSprite);
      },

      getSystemStats: EditorPreload.getSystemStats,

      listProjects: function () {
        return [{ id: WINDOW_ID, title: global.document.title || '项目' }];
      },

      addToProject: function (targetId, name, code) {
        var normalized = util.normalizeExtensionCode(code, name);
        return awaitCallback('addExtension', function (requestId) {
          return { requestId: requestId, name: name, code: normalized };
        }, 60000).then(function (result) {
          return result || { success: false, error: '编辑器未响应' };
        }, function (error) {
          return { success: false, error: (error && error.message) || String(error) };
        });
      },

      upsertMyExtension: function (id, name, code) {
        var normalized = util.normalizeExtensionCode(code, name);
        return awaitCallback('myExtensionsUpsert', function (requestId) {
          return { requestId: requestId, id: id || null, name: name, code: normalized };
        }, 60000).then(function (result) {
          return result || { success: false, error: '编辑器未响应' };
        }, function (error) {
          return { success: false, error: (error && error.message) || String(error) };
        });
      },

      takePendingExtensionFiles: function () {
        return global.__neowarpTakeExtensionFiles();
      },

      getProjectAnalysisData: function () {
        return awaitCallback('requestProjectJSON', function (requestId) {
          return { requestId: requestId };
        }, 90000).then(function (result) {
          return (result && result.projectJSON) || null;
        });
      }
    });

    NW.host.register('desktop', {
      openDesktopSettings: function () {
        EditorPreload.openDesktopSettings();
        return true;
      }
    });

    /** 把图片导入本编辑器：targetId 有值 → 追加为该角色的造型；为空或 asNewSprite → 新建角色 */
    function importCostumeLocal (targetId, name, dataUrl, asNewSprite) {
      return awaitCallback('importCostume', function (requestId) {
        return {
          requestId: requestId,
          targetId: targetId || null,
          name: name,
          dataUrl: dataUrl,
          asNewSprite: !!asNewSprite
        };
      }, 60000).then(function (result) {
        return result || { success: false, error: '编辑器未响应' };
      }, function (error) {
        return { success: false, error: (error && error.message) || String(error) };
      });
    }

    /* 编辑器开/关要广播出去：扩展编辑器据此显示「添加到项目 / 添加到我的扩展」，
 图片编辑器据此显示「导出到 Scratch 项目」。跨标签页场景靠 BroadcastChannel
 送达，与页内窗口共用同一套事件名。带上角色列表供图片编辑器选择导入目标。 */
    function announceProjects () {
      if (!NW.host || !NW.host.emit) return;
      var title = global.document.title || '项目';
      var emitList = function (sprites) {
        NW.host.emit('editor', 'projectsChanged', [{ id: WINDOW_ID, title: title, sprites: sprites || [] }]);
      };
      if (callbacks.spriteStats.length) {
        awaitCallback('spriteStats', function (requestId) {
          return { requestId: requestId };
        }, 5000).then(function (data) {
          emitList(data && data.sprites);
        }, function () {
          emitList([]);
        });
      } else {
        emitList([]);
      }
    }

    global.setTimeout(announceProjects, 1200);
    global.addEventListener('pagehide', function () {
      if (NW.host && NW.host.emit) NW.host.emit('editor', 'projectsChanged', []);
    });

    // 图片编辑器广播「请求项目列表」→ 回报本项目的角色；广播「导入造型」→ 只有匹配的编辑器响应
    if (NW.rpc && NW.rpc.on) {
      NW.rpc.on('editor', 'requestProjectsChanged', function () {
        announceProjects();
      });
      NW.rpc.on('editor', 'importCostumeFor', function (data) {
        if (!data || data.editorId !== WINDOW_ID) return;
        importCostumeLocal(data.targetId, data.name, data.dataUrl, data.asNewSprite).then(function (res) {
          if (!NW.host || !NW.host.emit) return;
          NW.host.emit('editor', 'importCostumeResult', {
            requestId: data.requestId,
            editorId: WINDOW_ID,
            success: !!(res && res.success),
            error: (res && res.error) || null
          });
        });
      });
    }
  }
})(window);
