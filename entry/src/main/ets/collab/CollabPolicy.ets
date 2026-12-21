/**
 * CollabPolicy —— 协作协议 v3 的工程载荷解码与语义权限判定
 *
 * 与桌面版 src-main/collaboration-project-payload.js / collaboration-project-policy.js
 * 等价：
 *   - 载荷三形态：sb3 整包（严格 base64 + zip 解析）、json 快照、裸工程 JSON 对象
 *   - sb3 zip：必须恰好一个 project.json，stored(0) 或 deflate(8)，解压后 ≤ 32MB，拒绝 zip64
 *   - 语义 diff：deleteSprite / addExtension / deleteExtension / changeExtensionURL
 *   - stableStringify 采用显式栈迭代，避免深嵌套 JSON 栈溢出
 */
import { textDecode } from './CollabWire';
import { base64DecodeStrict } from './CollabCrypto';
import { inflateRawDeflate } from './CollabInflate';

export const MAX_PAYLOAD_TEXT: number = 96 * 1024 * 1024;
export const MAX_PROJECT_JSON: number = 32 * 1024 * 1024;

export interface Permissions {
  allowAddExtension: boolean;
  allowDeleteExtension: boolean;
  allowDeleteSprite: boolean;
  allowEdit: boolean;
}

export interface DecodedProject {
  ok: boolean;
  reason: string;
  message: string;
  projectJSON: Object | null;
}

export interface PolicyResult {
  allowed: boolean;
  reason: string;
  message: string;
  operations: string[];
}

interface ZipEntry {
  method: number;
  compSize: number;
  uncompSize: number;
  localOffset: number;
}

interface StringifyTask {
  isLiteral: boolean;
  literal: string;
  value: Object | null;
}

interface RawInflateResult {
  ok: boolean;
  bytes: Uint8Array | null;
}

export function defaultPermissions(): Permissions {
  const p: Permissions = {
    allowAddExtension: true,
    allowDeleteExtension: true,
    allowDeleteSprite: true,
    allowEdit: true
  };
  return p;
}

/** 解析主机下发的 permissions JSON：缺省视为允许，仅严格等于 false 才拒绝 */
export function parsePermissions(raw: string): Permissions {
  const p: Permissions = defaultPermissions();
  if (!raw || raw.length === 0) return p;
  try {
    const parsed = JSON.parse(raw) as Object;
    if (!isPlainObject(parsed)) return p;
    const rec = parsed as Record<string, Object>;
    if (rec['allowAddExtension'] === false) p.allowAddExtension = false;
    if (rec['allowDeleteExtension'] === false) p.allowDeleteExtension = false;
    if (rec['allowDeleteSprite'] === false) p.allowDeleteSprite = false;
    if (rec['allowEdit'] === false) p.allowEdit = false;
  } catch (_e) {
    // 非法 JSON 回落默认权限
  }
  return p;
}

export function permissionsToObject(p: Permissions): Record<string, Object> {
  const rec: Record<string, Object> = {};
  rec['allowAddExtension'] = p.allowAddExtension;
  rec['allowDeleteExtension'] = p.allowDeleteExtension;
  rec['allowDeleteSprite'] = p.allowDeleteSprite;
  rec['allowEdit'] = p.allowEdit;
  return rec;
}

export function isPlainObject(value: Object | null | undefined): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value !== 'object') return false;
  return !Array.isArray(value);
}

function failDecoded(message: string): DecodedProject {
  const r: DecodedProject = { ok: false, reason: 'invalid-project', message: message, projectJSON: null };
  return r;
}

function hasOwn(rec: Record<string, Object>, key: string): boolean {
  const keys: string[] = Object.keys(rec);
  for (const k of keys) {
    if (k === key) return true;
  }
  return false;
}

/** 按键排序的稳定序列化（迭代实现，避免深嵌套栈溢出） */
export function stableStringify(root: Object | null): string {
  const out: string[] = [];
  const stack: StringifyTask[] = [];
  const first: StringifyTask = { isLiteral: false, literal: '', value: root };
  stack.push(first);
  while (stack.length > 0) {
    const task = stack.pop() as StringifyTask;
    if (task.isLiteral) {
      out.push(task.literal);
      continue;
    }
    const v: Object | null = task.value;
    if (v === null || v === undefined) {
      out.push('null');
      continue;
    }
    const t: string = typeof v;
    if (t === 'string' || t === 'number' || t === 'boolean') {
      out.push(JSON.stringify(v));
      continue;
    }
    if (Array.isArray(v)) {
      const arr: Object[] = v as Object[];
      const closeTask: StringifyTask = { isLiteral: true, literal: ']', value: null };
      stack.push(closeTask);
      for (let i = arr.length - 1; i >= 0; i--) {
        const item: StringifyTask = { isLiteral: false, literal: '', value: arr[i] };
        stack.push(item);
        if (i > 0) {
          const comma: StringifyTask = { isLiteral: true, literal: ',', value: null };
          stack.push(comma);
        }
      }
      const openTask: StringifyTask = { isLiteral: true, literal: '[', value: null };
      stack.push(openTask);
      continue;
    }
    if (t === 'object') {
      const rec = v as Record<string, Object>;
      const keys: string[] = Object.keys(rec).sort();
      const validKeys: string[] = [];
      for (const k of keys) {
        if (rec[k] !== undefined) validKeys.push(k);
      }
      const closeTask: StringifyTask = { isLiteral: true, literal: '}', value: null };
      stack.push(closeTask);
      for (let i = validKeys.length - 1; i >= 0; i--) {
        const k: string = validKeys[i];
        const valTask: StringifyTask = { isLiteral: false, literal: '', value: rec[k] };
        stack.push(valTask);
        const keyLit: StringifyTask = { isLiteral: true, literal: JSON.stringify(k) + ':', value: null };
        stack.push(keyLit);
        if (i > 0) {
          const comma: StringifyTask = { isLiteral: true, literal: ',', value: null };
          stack.push(comma);
        }
      }
      const openTask: StringifyTask = { isLiteral: true, literal: '{', value: null };
      stack.push(openTask);
      continue;
    }
    out.push('null');
  }
  return out.join('');
}

/* ------------------------------ 载荷解码 ------------------------------ */

function u16(b: Uint8Array, off: number): number {
  return (b[off] | (b[off + 1] << 8)) & 0xffff;
}

function u32(b: Uint8Array, off: number): number {
  // ZIP 字段为小端无符号 32 位
  return ((b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0);
}

function findEocd(b: Uint8Array): number {
  if (b.length < 22) return -1;
  const minPos: number = Math.max(0, b.length - 65557);
  for (let i = b.length - 22; i >= minPos; i--) {
    if (b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 0x05 && b[i + 3] === 0x06) {
      const commentLen: number = u16(b, i + 20);
      if (i + 22 + commentLen === b.length) return i;
    }
  }
  return -1;
}

function hasZip64Extra(b: Uint8Array, start: number, extraLen: number): boolean {
  let pos: number = start;
  const end: number = start + extraLen;
  while (pos + 4 <= end) {
    const id: number = u16(b, pos);
    const size: number = u16(b, pos + 2);
    if (id === 0x0001) return true;
    pos += 4 + size;
  }
  return false;
}

/** 解析 sb3 zip，返回 project.json 字节 */
function extractProjectJsonFromZip(bytes: Uint8Array): RawInflateResult {
  const fail: RawInflateResult = { ok: false, bytes: null };
  const eocd: number = findEocd(bytes);
  if (eocd < 0) return fail;
  const diskNo: number = u16(bytes, eocd + 4);
  const cdDiskNo: number = u16(bytes, eocd + 6);
  const entriesOnDisk: number = u16(bytes, eocd + 8);
  const entriesTotal: number = u16(bytes, eocd + 10);
  const cdSize: number = u32(bytes, eocd + 12);
  const cdOffset: number = u32(bytes, eocd + 16);
  if (diskNo !== 0 || cdDiskNo !== 0 || entriesOnDisk !== entriesTotal) return fail;
  if (entriesTotal === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) return fail;
  if (cdOffset > bytes.length || cdOffset + cdSize > bytes.length) return fail;

  let pos: number = cdOffset;
  let matched: number = 0;
  let entry: ZipEntry | null = null;
  for (let i = 0; i < entriesTotal; i++) {
    if (pos + 46 > bytes.length) return fail;
    if (u32(bytes, pos) !== 0x02014b50) return fail;
    const method: number = u16(bytes, pos + 10);
    const compSize: number = u32(bytes, pos + 20);
    const uncompSize: number = u32(bytes, pos + 24);
    const nameLen: number = u16(bytes, pos + 28);
    const extraLen: number = u16(bytes, pos + 30);
    const commentLen: number = u16(bytes, pos + 32);
    const localOffset: number = u32(bytes, pos + 42);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) return fail;
    if (pos + 46 + nameLen + extraLen + commentLen > bytes.length) return fail;
    if (hasZip64Extra(bytes, pos + 46 + nameLen, extraLen)) return fail;
    const name: string = textDecode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    if (name === 'project.json') {
      matched++;
      if (matched > 1) return fail;
      const e: ZipEntry = {
        method: method, compSize: compSize, uncompSize: uncompSize, localOffset: localOffset
      };
      entry = e;
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  if (matched !== 1 || entry === null) return fail;

  const localOffset: number = entry.localOffset;
  if (localOffset + 30 > bytes.length) return fail;
  if (u32(bytes, localOffset) !== 0x04034b50) return fail;
  const ln: number = u16(bytes, localOffset + 26);
  const le: number = u16(bytes, localOffset + 28);
  const dataStart: number = localOffset + 30 + ln + le;
  if (dataStart + entry.compSize > bytes.length) return fail;
  if (entry.uncompSize <= 0 || entry.uncompSize > MAX_PROJECT_JSON) return fail;

  if (entry.method === 0) {
    if (entry.compSize !== entry.uncompSize) return fail;
    const stored: Uint8Array = bytes.slice(dataStart, dataStart + entry.compSize);
    const ok: RawInflateResult = { ok: true, bytes: stored };
    return ok;
  }
  if (entry.method === 8) {
    const compressed: Uint8Array = bytes.slice(dataStart, dataStart + entry.compSize);
    const inflated: Uint8Array | null = inflateRawDeflate(compressed, entry.uncompSize);
    if (inflated === null) return fail;
    const okInflated: RawInflateResult = { ok: true, bytes: inflated };
    return okInflated;
  }
  return fail;
}

function validateSnapshot(project: Object): DecodedProject {
  if (!isPlainObject(project)) return failDecoded('工程不是合法对象');
  const rec = project as Record<string, Object>;
  const targets = rec['targets'];
  if (!Array.isArray(targets)) return failDecoded('工程缺少 targets');
  const arr: Object[] = targets as Object[];
  if (arr.length === 0) return failDecoded('工程 targets 为空');
  let hasStage: boolean = false;
  for (const t of arr) {
    if (!isPlainObject(t)) continue;
    const target = t as Record<string, Object>;
    if (target['isStage'] === true) {
      hasStage = true;
      break;
    }
  }
  if (!hasStage) return failDecoded('工程缺少舞台');
  const ok: DecodedProject = { ok: true, reason: '', message: '', projectJSON: project };
  return ok;
}

function decodeSb3Base64(b64: string): DecodedProject {
  if (b64.length > MAX_PAYLOAD_TEXT) return failDecoded('sb3 载荷超过 96MB 上限');
  const bytes: Uint8Array | null = base64DecodeStrict(b64);
  if (bytes === null) return failDecoded('sb3 base64 数据不合法');
  const extracted: RawInflateResult = extractProjectJsonFromZip(bytes);
  if (!extracted.ok || extracted.bytes === null) return failDecoded('sb3 压缩包损坏或不含唯一 project.json');
  if (extracted.bytes.length > MAX_PROJECT_JSON) return failDecoded('project.json 超过 32MB 上限');
  let parsed: Object;
  try {
    parsed = JSON.parse(textDecode(extracted.bytes)) as Object;
  } catch (_e) {
    return failDecoded('project.json 不是合法 JSON');
  }
  return validateSnapshot(parsed);
}

/** 解码 project-update 的 project 载荷；任何异常都收敛为 invalid-project */
export async function decodeProjectPayload(payload: Object | null): Promise<DecodedProject> {
  try {
    if (payload === null || payload === undefined) return failDecoded('工程数据为空');
    let value: Object = payload;
    if (typeof value === 'string') {
      const text: string = value as string;
      if (text.length > MAX_PAYLOAD_TEXT) return failDecoded('工程数据超过 96MB 上限');
      try {
        value = JSON.parse(text) as Object;
      } catch (_e) {
        return failDecoded('工程数据不是合法 JSON');
      }
      if (typeof value === 'string') return failDecoded('工程数据格式错误');
    }
    if (!isPlainObject(value)) return failDecoded('工程数据不是对象');
    const rec = value as Record<string, Object>;
    const fmt = rec['format'];
    if (fmt === 'sb3') {
      const data = rec['data'];
      if (typeof data !== 'string') return failDecoded('sb3 载荷缺少 data');
      return decodeSb3Base64(data as string);
    }
    if (fmt === 'json') {
      const data = rec['data'];
      if (typeof data === 'string') {
        const text: string = data as string;
        if (text.length > MAX_PAYLOAD_TEXT) return failDecoded('工程 JSON 超过 96MB 上限');
        let parsed: Object;
        try {
          parsed = JSON.parse(text) as Object;
        } catch (_e) {
          return failDecoded('工程 JSON 无法解析');
        }
        return validateSnapshot(parsed);
      }
      if (isPlainObject(data as Object)) {
        return validateSnapshot(data as Object);
      }
      return failDecoded('json 载荷缺少 data');
    }
    return validateSnapshot(value);
  } catch (_e) {
    return failDecoded('工程数据解析失败');
  }
}

/* ------------------------------ 语义权限 ------------------------------ */

const CORE_EXTENSIONS: string[] = [
  'argument', 'colour', 'control', 'data', 'event', 'looks', 'math',
  'motion', 'operator', 'procedures', 'sensing', 'sound'
];

function isCoreExtension(prefix: string): boolean {
  for (const name of CORE_EXTENSIONS) {
    if (name === prefix) return true;
  }
  return false;
}

function extensionPrefix(opcode: string): string {
  const idx: number = opcode.indexOf('_');
  const raw: string = idx >= 0 ? opcode.slice(0, idx) : opcode;
  let out: string = '';
  for (let i = 0; i < raw.length; i++) {
    const c: number = raw.charCodeAt(i);
    const isWord: boolean = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x61 && c <= 0x7a) || c === 0x5f || c === 0x2d;
    out += isWord ? raw.charAt(i) : '-';
  }
  return out;
}

function collectOpcodePrefix(ids: Set<string>, opcode: Object | undefined): void {
  if (typeof opcode !== 'string') return;
  const prefix: string = extensionPrefix(opcode as string);
  if (prefix.length === 0 || isCoreExtension(prefix)) return;
  ids.add(prefix);
}

/** 扩展 id 并集：extensions[]、extensionURLs 键、积木/监视器 opcode 前缀 */
export function extractExtensionIds(project: Object): Set<string> {
  const ids: Set<string> = new Set<string>();
  if (!isPlainObject(project)) return ids;
  const rec = project as Record<string, Object>;
  const ext = rec['extensions'];
  if (Array.isArray(ext)) {
    const arr: Object[] = ext as Object[];
    for (const item of arr) {
      if (typeof item === 'string' && (item as string).length > 0) ids.add(item as string);
    }
  }
  const urls = rec['extensionURLs'];
  if (isPlainObject(urls)) {
    const urlRec = urls as Record<string, Object>;
    for (const key of Object.keys(urlRec)) {
      if (key.length > 0) ids.add(key);
    }
  }
  const targets = rec['targets'];
  if (Array.isArray(targets)) {
    const targetArr: Object[] = targets as Object[];
    for (const t of targetArr) {
      if (!isPlainObject(t)) continue;
      const blocks = (t as Record<string, Object>)['blocks'];
      if (!isPlainObject(blocks)) continue;
      const blockRec = blocks as Record<string, Object>;
      for (const bid of Object.keys(blockRec)) {
        const block = blockRec[bid];
        if (!isPlainObject(block)) continue;
        collectOpcodePrefix(ids, (block as Record<string, Object>)['opcode']);
      }
    }
  }
  const monitors = rec['monitors'];
  if (Array.isArray(monitors)) {
    const monArr: Object[] = monitors as Object[];
    for (const m of monArr) {
      if (!isPlainObject(m)) continue;
      collectOpcodePrefix(ids, (m as Record<string, Object>)['opcode']);
    }
  }
  return ids;
}

function targetName(target: Object): string {
  const rec = target as Record<string, Object>;
  const name = rec['name'];
  return typeof name === 'string' ? name as string : '';
}

function isStageTarget(target: Object): boolean {
  if (!isPlainObject(target)) return false;
  return (target as Record<string, Object>)['isStage'] === true;
}

function spriteFingerprint(target: Object): string {
  const rec = target as Record<string, Object>;
  const copy: Record<string, Object> = {};
  for (const k of Object.keys(rec)) {
    if (k === 'name') continue;
    copy[k] = rec[k];
  }
  return stableStringify(copy);
}

function addUnique(list: string[], value: string): void {
  if (list.indexOf(value) < 0) list.push(value);
}

function opLabel(op: string): string {
  if (op === 'deleteSprite') return '删除角色';
  if (op === 'addExtension') return '添加扩展';
  if (op === 'deleteExtension') return '删除扩展';
  if (op === 'changeExtensionURL') return '修改扩展来源';
  return op;
}

function buildDeniedMessage(ops: string[]): string {
  let labels: string = '';
  for (let i = 0; i < ops.length; i++) {
    if (i > 0) labels += '、';
    labels += opLabel(ops[i]);
  }
  return '主机权限不允许：' + labels;
}

export function evaluateProjectUpdate(previous: Object, next: Object, permissions: Permissions): PolicyResult {
  const allowedResult: PolicyResult = { allowed: true, reason: '', message: '', operations: [] };
  if (permissions.allowEdit === false) {
    if (stableStringify(previous) !== stableStringify(next)) {
      const r: PolicyResult = {
        allowed: false, reason: 'edit-disabled', message: '主机已关闭编辑权限', operations: []
      };
      return r;
    }
  }

  const ops: string[] = [];

  // 扩展增删改
  const prevExt: Set<string> = extractExtensionIds(previous);
  const nextExt: Set<string> = extractExtensionIds(next);
  for (const id of nextExt) {
    if (!prevExt.has(id)) {
      addUnique(ops, 'addExtension');
      break;
    }
  }
  for (const id of prevExt) {
    if (!nextExt.has(id)) {
      addUnique(ops, 'deleteExtension');
      break;
    }
  }
  const prevRec = previous as Record<string, Object>;
  const nextRec = next as Record<string, Object>;
  const prevUrlsVal = prevRec['extensionURLs'];
  const nextUrlsVal = nextRec['extensionURLs'];
  if (isPlainObject(prevUrlsVal) && isPlainObject(nextUrlsVal)) {
    const prevUrls = prevUrlsVal as Record<string, Object>;
    const nextUrls = nextUrlsVal as Record<string, Object>;
    for (const id of Object.keys(prevUrls)) {
      if (!hasOwn(nextUrls, id)) continue;
      if (prevUrls[id] !== nextUrls[id]) {
        addUnique(ops, 'changeExtensionURL');
        break;
      }
    }
  }

  // 删除角色（改名不算删除）
  const prevTargetsVal = prevRec['targets'];
  const nextTargetsVal = nextRec['targets'];
  if (Array.isArray(prevTargetsVal) && Array.isArray(nextTargetsVal)) {
    const prevTargets: Object[] = prevTargetsVal as Object[];
    const nextTargets: Object[] = nextTargetsVal as Object[];
    const prevNames: Set<string> = new Set<string>();
    const nextNames: Set<string> = new Set<string>();
    for (const t of prevTargets) {
      if (!isStageTarget(t)) prevNames.add(targetName(t));
    }
    for (const t of nextTargets) {
      if (!isStageTarget(t)) nextNames.add(targetName(t));
    }
    for (const prevSprite of prevTargets) {
      if (isStageTarget(prevSprite)) continue;
      const name: string = targetName(prevSprite);
      if (nextNames.has(name)) continue;
      const fp: string = spriteFingerprint(prevSprite);
      let renamed: boolean = false;
      for (const nextSprite of nextTargets) {
        if (isStageTarget(nextSprite)) continue;
        const nextName: string = targetName(nextSprite);
        if (prevNames.has(nextName)) continue;
        if (spriteFingerprint(nextSprite) === fp) {
          renamed = true;
          break;
        }
      }
      if (!renamed) {
        addUnique(ops, 'deleteSprite');
        break;
      }
    }
  }

  if (ops.length === 0) return allowedResult;

  const denied: string[] = [];
  for (const op of ops) {
    let permitted: boolean = true;
    if (op === 'addExtension' || op === 'changeExtensionURL') permitted = permissions.allowAddExtension;
    else if (op === 'deleteExtension') permitted = permissions.allowDeleteExtension;
    else if (op === 'deleteSprite') permitted = permissions.allowDeleteSprite;
    if (!permitted) denied.push(op);
  }
  if (denied.length === 0) return allowedResult;

  const deniedResult: PolicyResult = {
    allowed: false,
    reason: 'permission-denied',
    message: buildDeniedMessage(denied),
    operations: denied
  };
  return deniedResult;
}
