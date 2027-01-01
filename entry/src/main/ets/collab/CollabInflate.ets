/**
*
 * CollabInflate —— 纯 ArkTS 的 RAW DEFLATE 解码器（RFC 1951）
 *
 * 用于协作协议 v3 解码 sb3 载荷里的 project.json（zip method 8）。
 * 不依赖 @ohos.zlib 的流式 API 行为，算法与 zlib 完全兼容（stored / fixed / dynamic）。
 * 输出缓冲按 zip 中央目录声明的解压大小预分配，任何越界/损坏输入返回 null。
 */

const MAX_BITS: number = 15;
const LEN_BASE: number[] = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258
];
const LEN_EXTRA: number[] = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0
];
const DIST_BASE: number[] = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577
];
const DIST_EXTRA: number[] = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13
];
const CL_ORDER: number[] = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

class HuffmanTree {
  counts: Int32Array;
  symbols: Int32Array;

  constructor(counts: Int32Array, symbols: Int32Array) {
    this.counts = counts;
    this.symbols = symbols;
  }
}

class BitReader {
  input: Uint8Array;
  pos: number = 0;
  bitBuf: number = 0;
  bitCnt: number = 0;

  constructor(input: Uint8Array) {
    this.input = input;
  }

  /** 读取 n 位（LSB 优先）；数据不足返回 -1 */
  bits(n: number): number {
    let v: number = 0;
    for (let i = 0; i < n; i++) {
      if (this.bitCnt === 0) {
        if (this.pos >= this.input.length) return -1;
        this.bitBuf = this.input[this.pos] & 0xff;
        this.pos++;
        this.bitCnt = 8;
      }
      v |= (this.bitBuf & 1) << i;
      this.bitBuf >>>= 1;
      this.bitCnt--;
    }
    return v;
  }

  /** 丢弃当前字节里剩余位（stored 块对齐） */
  alignByte(): void {
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
}

function buildTree(lengths: Int32Array, n: number): HuffmanTree | null {
  const counts: Int32Array = new Int32Array(16);
  for (let i = 0; i < n; i++) {
    const l: number = lengths[i];
    if (l < 0 || l > MAX_BITS) return null;
    counts[l]++;
  }
  // 全零长度（空树）合法
  if (counts[0] === n) {
    return new HuffmanTree(counts, new Int32Array(0));
  }
  let left: number = 1;
  for (let len = 1; len <= MAX_BITS; len++) {
    left <<= 1;
    left -= counts[len];
    if (left < 0) return null; // 过度订阅
  }
  const offs: Int32Array = new Int32Array(16);
  for (let l = 1; l < MAX_BITS; l++) {
    offs[l + 1] = offs[l] + counts[l];
  }
  const symbols: Int32Array = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    const len: number = lengths[s];
    if (len !== 0) {
      symbols[offs[len]] = s;
      offs[len]++;
    }
  }
  return new HuffmanTree(counts, symbols);
}

function decodeSymbol(reader: BitReader, tree: HuffmanTree): number {
  let code: number = 0;
  let first: number = 0;
  let index: number = 0;
  for (let len = 1; len <= MAX_BITS; len++) {
    const bit: number = reader.bits(1);
    if (bit < 0) return -1;
    code |= bit;
    const count: number = tree.counts[len];
    if (code - count < first) {
      const symIndex: number = index + (code - first);
      if (symIndex < 0 || symIndex >= tree.symbols.length) return -1;
      return tree.symbols[symIndex];
    }
    index += count;
    first += count;
    first <<= 1;
    code <<= 1;
  }
  return -1;
}

class Inflater {
  reader: BitReader;
  out: Uint8Array;
  outPos: number = 0;
  fixedLit: HuffmanTree | null = null;
  fixedDist: HuffmanTree | null = null;

  constructor(input: Uint8Array, outputSize: number) {
    this.reader = new BitReader(input);
    this.out = new Uint8Array(outputSize);
  }

  private ensureFixed(): boolean {
    if (this.fixedLit !== null && this.fixedDist !== null) return true;
    const ll: Int32Array = new Int32Array(288);
    for (let i = 0; i < 144; i++) ll[i] = 8;
    for (let i = 144; i < 256; i++) ll[i] = 9;
    for (let i = 256; i < 280; i++) ll[i] = 7;
    for (let i = 280; i < 288; i++) ll[i] = 8;
    const lit: HuffmanTree | null = buildTree(ll, 288);
    const dd: Int32Array = new Int32Array(32);
    for (let j = 0; j < 32; j++) dd[j] = 5;
    const dist: HuffmanTree | null = buildTree(dd, 32);
    if (lit === null || dist === null) return false;
    this.fixedLit = lit;
    this.fixedDist = dist;
    return true;
  }

  private readCodeLengths(hlit: number, hdist: number): HuffmanTree[] | null {
    const hclen: number = this.reader.bits(4);
    if (hclen < 0) return null;
    const totalCl: number = hclen + 4;
    const clLens: Int32Array = new Int32Array(19);
    for (let c = 0; c < totalCl; c++) {
      const v: number = this.reader.bits(3);
      if (v < 0) return null;
      clLens[CL_ORDER[c]] = v;
    }
    const clTree: HuffmanTree | null = buildTree(clLens, 19);
    if (clTree === null) return null;
    const total: number = hlit + hdist;
    const lens: Int32Array = new Int32Array(total);
    let idx: number = 0;
    while (idx < total) {
      const sym: number = decodeSymbol(this.reader, clTree);
      if (sym < 0) return null;
      if (sym < 16) {
        lens[idx] = sym;
        idx++;
      } else if (sym === 16) {
        if (idx === 0) return null;
        const repVal: number = this.reader.bits(2);
        if (repVal < 0) return null;
        const rep: number = repVal + 3;
        if (idx + rep > total) return null;
        const prev: number = lens[idx - 1];
        for (let r = 0; r < rep; r++) {
          lens[idx] = prev;
          idx++;
        }
      } else if (sym === 17) {
        const repVal: number = this.reader.bits(3);
        if (repVal < 0) return null;
        const rep: number = repVal + 3;
        if (idx + rep > total) return null;
        for (let r = 0; r < rep; r++) {
          lens[idx] = 0;
          idx++;
        }
      } else if (sym === 18) {
        const repVal: number = this.reader.bits(7);
        if (repVal < 0) return null;
        const rep: number = repVal + 11;
        if (idx + rep > total) return null;
        for (let r = 0; r < rep; r++) {
          lens[idx] = 0;
          idx++;
        }
      } else {
        return null;
      }
    }
    if (lens[256] === 0) return null;
    const litLens: Int32Array = new Int32Array(hlit);
    for (let i = 0; i < hlit; i++) litLens[i] = lens[i];
    const distLens: Int32Array = new Int32Array(hdist);
    for (let j = 0; j < hdist; j++) distLens[j] = lens[hlit + j];
    const lit: HuffmanTree | null = buildTree(litLens, hlit);
    const dist: HuffmanTree | null = buildTree(distLens, hdist);
    if (lit === null || dist === null) return null;
    const result: HuffmanTree[] = [lit, dist];
    return result;
  }

  private copyLength(length: number, distance: number): boolean {
    if (distance <= 0 || distance > this.outPos) return false;
    if (this.outPos + length > this.out.length) return false;
    for (let q = 0; q < length; q++) {
      this.out[this.outPos] = this.out[this.outPos - distance];
      this.outPos++;
    }
    return true;
  }

  run(): boolean {
    let last: number = 0;
    while (last === 0) {
      last = this.reader.bits(1);
      if (last < 0) return false;
      const type: number = this.reader.bits(2);
      if (type < 0) return false;
      let litTree: HuffmanTree | null = null;
      let distTree: HuffmanTree | null = null;
      if (type === 0) {
        this.reader.alignByte();
        const lenLo: number = this.reader.bits(8);
        const lenHi: number = this.reader.bits(8);
        const nlenLo: number = this.reader.bits(8);
        const nlenHi: number = this.reader.bits(8);
        if (lenLo < 0 || lenHi < 0 || nlenLo < 0 || nlenHi < 0) return false;
        const len: number = lenLo | (lenHi << 8);
        const nlen: number = nlenLo | (nlenHi << 8);
        if (((len ^ 0xffff) & 0xffff) !== nlen) return false;
        if (this.outPos + len > this.out.length) return false;
        if (this.reader.pos + len > this.reader.input.length) return false;
        for (let k = 0; k < len; k++) {
          this.out[this.outPos] = this.reader.input[this.reader.pos];
          this.reader.pos++;
          this.outPos++;
        }
        continue;
      } else if (type === 1) {
        if (!this.ensureFixed()) return false;
        litTree = this.fixedLit;
        distTree = this.fixedDist;
      } else if (type === 2) {
        const hlitVal: number = this.reader.bits(5);
        const hdistVal: number = this.reader.bits(5);
        if (hlitVal < 0 || hdistVal < 0) return false;
        const trees: HuffmanTree[] | null = this.readCodeLengths(hlitVal + 257, hdistVal + 1);
        if (trees === null || trees.length < 2) return false;
        litTree = trees[0];
        distTree = trees[1];
      } else {
        return false;
      }
      if (litTree === null || distTree === null) return false;
      while (true) {
        const s: number = decodeSymbol(this.reader, litTree);
        if (s < 0) return false;
        if (s < 256) {
          if (this.outPos >= this.out.length) return false;
          this.out[this.outPos] = s;
          this.outPos++;
        } else if (s === 256) {
          break;
        } else {
          const li: number = s - 257;
          if (li < 0 || li >= 29) return false;
          const lenExtra: number = this.reader.bits(LEN_EXTRA[li]);
          if (lenExtra < 0) return false;
          const length: number = LEN_BASE[li] + lenExtra;
          const ds: number = decodeSymbol(this.reader, distTree);
          if (ds < 0 || ds >= 30) return false;
          const distExtra: number = this.reader.bits(DIST_EXTRA[ds]);
          if (distExtra < 0) return false;
          const distance: number = DIST_BASE[ds] + distExtra;
          if (!this.copyLength(length, distance)) return false;
        }
      }
    }
    return true;
  }
}

/**
*
 * 解压 RAW DEFLATE 数据到固定大小的输出缓冲。
 * @param input 压缩字节（不含 zlib/gzip 头）
 * @param outputSize zip 中央目录声明的解压字节数
 * @returns 解压结果；数据损坏、越界或长度不符返回 null
 */
export function inflateRawDeflate(input: Uint8Array, outputSize: number): Uint8Array | null {
  if (outputSize <= 0 || outputSize > 32 * 1024 * 1024) return null;
  try {
    const inflater: Inflater = new Inflater(input, outputSize);
    if (!inflater.run()) return null;
    if (inflater.outPos !== outputSize) return null;
    return inflater.out;
  } catch (_e) {
    return null;
  }
}
