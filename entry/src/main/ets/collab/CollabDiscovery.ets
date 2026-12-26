/**
 * CollabDiscovery —— 协作协议 v3 局域网发现（原生 TCP HTTP GET /discover）
 *
 * 按协议 2.1 / 10.2：
 *  - /discover 不带 CORS 头，必须由非浏览器运行时发 HTTP GET（不能用页面 fetch）；
 *  - 只接受 HTTP 200 且 JSON ok === true 的应答，按服务端实例 id 去重；
 *  - 排除本机自己开启的房间，避免误把自己加进自己的房间而把主机服务端关掉。
 */

import { socket, connection } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { textDecode } from './CollabWire';

export interface DiscoveredRoom {
  id: string;
  ip: string;
  port: number;
  roomName: string;
  hostName: string;
  hostAvatar: string;
  onlineCount: number;
}

function isPrivateIpv4(ip: string): number {
  const parts: string[] = ip.split('.');
  if (parts.length !== 4) return 0;
  const a: number = parseInt(parts[0], 10);
  const b: number = parseInt(parts[1], 10);
  if (isNaN(a) || isNaN(b)) return 0;
  if (a === 192 && b === 168) return 40;
  if (a === 10) return 30;
  if (a === 172 && b >= 16 && b <= 31) return 20;
  return 0;
}

function usableIpv4(raw: string): boolean {
  if (raw.length === 0 || raw.indexOf(':') >= 0) return false;
  if (raw === '127.0.0.1' || raw.indexOf('127.') === 0) return false;
  if (raw.indexOf('169.254.') === 0 || raw === '0.0.0.0') return false;
  return true;
}

/**
 * 收集本机所有网卡的局域网 IPv4（不只默认网络，避免默认路由走蜂窝时漏掉 Wi-Fi 地址）。
 * 按局域网优先级排序：Wi-Fi 常见 192.168.x.x 最高，其次 10 / 172.16-31。
 */
export async function getLanIPv4List(): Promise<string[]> {
  const found: string[] = [];
  const push = (ip: string): void => {
    if (!usableIpv4(ip)) return;
    if (found.indexOf(ip) >= 0) return;
    found.push(ip);
  };
  try {
    const nets: connection.NetHandle[] = await connection.getAllNets();
    for (const net of nets) {
      try {
        const props: connection.ConnectionProperties = await connection.getConnectionProperties(net);
        for (const link of props.linkAddresses) {
          push(link.address.address);
        }
      } catch (_e) { /* 单个网络不可用忽略 */ }
    }
  } catch (_e) { /* getAllNets 不可用时走默认网络 */ }
  try {
    const def: connection.NetHandle = await connection.getDefaultNet();
    const props: connection.ConnectionProperties = await connection.getConnectionProperties(def);
    for (const link of props.linkAddresses) {
      push(link.address.address);
    }
  } catch (_e) { /* 无网络时忽略 */ }

  found.sort((a: string, b: string): number => isPrivateIpv4(b) - isPrivateIpv4(a));
  return found;
}

function findHeaderEnd(data: Uint8Array): number {
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] === 0x0d && data[i + 1] === 0x0a && data[i + 2] === 0x0d && data[i + 3] === 0x0a) {
      return i + 4;
    }
  }
  return -1;
}

function parseHttpDiscover(buf: Uint8Array, ip: string, fallbackPort: number, allowIncompleteBody: boolean): DiscoveredRoom | null {
  try {
    const headEnd: number = findHeaderEnd(buf);
    if (headEnd < 0) return null;
    const head: string = textDecode(buf.subarray(0, headEnd));
    const lines: string[] = head.split('\r\n');
    if (lines.length === 0 || lines[0].indexOf(' 200') < 0) return null;
    let contentLength: number = -1;
    for (let i = 1; i < lines.length; i++) {
      const idx: number = lines[i].indexOf(':');
      if (idx <= 0) continue;
      const name: string = lines[i].slice(0, idx).trim().toLowerCase();
      if (name === 'content-length') {
        contentLength = parseInt(lines[i].slice(idx + 1).trim(), 10);
      }
    }
    const avail: number = buf.length - headEnd;
    if (contentLength >= 0 && avail < contentLength && !allowIncompleteBody) return null;
    const take: number = contentLength >= 0 ? Math.min(contentLength, avail) : avail;
    const body: string = textDecode(buf.subarray(headEnd, headEnd + take));
    if (body.length === 0 || body.length > 65536) return null;
    const obj = JSON.parse(body) as Record<string, Object>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (obj['ok'] !== true) return null;
    const idVal = obj['id'];
    const id: string = typeof idVal === 'string' && (idVal as string).length > 0 ? idVal as string : (ip + ':' + fallbackPort);
    const portVal = obj['port'];
    const p: number = typeof portVal === 'number' && (portVal as number) > 0 && (portVal as number) <= 65535
      ? (portVal as number) : fallbackPort;
    const hostVal = obj['hostName'];
    const roomVal = obj['roomName'];
    const avatarVal = obj['hostAvatar'];
    const onlineVal = obj['onlineCount'];
    const hostName: string = typeof hostVal === 'string' && (hostVal as string).length > 0 ? hostVal as string : '主机';
    const roomName: string = typeof roomVal === 'string' && (roomVal as string).length > 0
      ? roomVal as string : (hostName + ' 的协作');
    const hostAvatar: string = typeof avatarVal === 'string' && (avatarVal as string).length > 0 ? avatarVal as string : '🏠';
    const onlineCount: number = typeof onlineVal === 'number' && (onlineVal as number) >= 1 ? (onlineVal as number) : 1;
    return { id: id, ip: ip, port: p, roomName: roomName, hostName: hostName, hostAvatar: hostAvatar, onlineCount: onlineCount };
  } catch (_e) {
    return null;
  }
}

/** 单台目标 IP:port 的 HTTP GET /discover（原生 TCP，不带 Origin，短超时） */
function probeOne(ip: string, port: number, timeoutMs: number): Promise<DiscoveredRoom | null> {
  return new Promise<DiscoveredRoom | null>((resolve) => {
    let settled: boolean = false;
    let timer: number = -1;
    const sock: socket.TCPSocket = socket.constructTCPSocketInstance();
    const chunks: Uint8Array[] = [];
    let total: number = 0;

    const finish = (room: DiscoveredRoom | null): void => {
      if (settled) return;
      settled = true;
      if (timer >= 0) clearTimeout(timer);
      try { sock.close().catch((_e: BusinessError) => { /* 已关闭 */ }); } catch (_e) { /* 已关闭 */ }
      resolve(room);
    };

    const tryParse = (allowIncomplete: boolean): void => {
      if (settled || total < 16) return;
      const all: Uint8Array = new Uint8Array(total);
      let pos: number = 0;
      for (const c of chunks) {
        all.set(c, pos);
        pos += c.length;
      }
      const room: DiscoveredRoom | null = parseHttpDiscover(all, ip, port, allowIncomplete);
      if (room !== null) finish(room);
      else if (allowIncomplete) finish(null);
    };

    timer = setTimeout((): void => {
      if (settled) return;
      tryParse(true);
      finish(null);
    }, timeoutMs);

    sock.on('message', (info: socket.SocketMessageInfo): void => {
      if (settled) return;
      const arr: Uint8Array = new Uint8Array(info.message);
      if (arr.length === 0) return;
      chunks.push(arr);
      total += arr.length;
      if (total > 131072) {
        finish(null);
        return;
      }
      tryParse(false);
    });
    sock.on('close', (): void => {
      if (settled) return;
      tryParse(true);
      finish(null);
    });
    sock.on('error', (_e: BusinessError): void => {
      finish(null);
    });

    const addr: socket.NetAddress = { address: ip, port: port };
    const opts: socket.TCPConnectOptions = { address: addr };
    sock.connect(opts).then((): void => {
      if (settled) return;
      const req: string = 'GET /discover HTTP/1.1\r\nHost: ' + ip + ':' + port + '\r\nConnection: close\r\n\r\n';
      const bytes: Uint8Array = new Uint8Array(req.length);
      for (let i = 0; i < req.length; i++) bytes[i] = req.charCodeAt(i);
      sock.send({ data: bytes }).catch((_e: BusinessError) => { finish(null); });
    }).catch((_e: BusinessError) => {
      finish(null);
    });
  });
}

/**
 * 扫描局域网内开启的协作房间。
 * - 扫描本机每个私有局域网 IPv4 所在 /24 网段（1..254）；
 * - 主端口优先，附带扫描 basePort..basePort+9（兼容桌面版或旧版可能使用的相邻端口；本机开房端口不顺延）；
 * - 高并发池（96）+ 单探测 550ms 超时 + 整轮 6.5s 上限，按 id 去重并排除本机自己的房间。
 */
export async function scanLanRooms(port: number, ownRoomId: string): Promise<DiscoveredRoom[]> {
  const localIps: string[] = await getLanIPv4List();
  const prefixes: string[] = [];
  for (const ip of localIps) {
    const parts: string[] = ip.split('.');
    if (parts.length !== 4) continue;
    if (isPrivateIpv4(ip) === 0) continue; // 只扫私有内网网段，避免对公网 IP 做扫描
    const p: string = parts[0] + '.' + parts[1] + '.' + parts[2];
    if (prefixes.indexOf(p) < 0) prefixes.push(p);
  }
  const basePort: number = port > 0 && port <= 65535 ? port : 8080;
  // 外层遍历端口保证主端口优先整网段扫完、最先出结果，相邻端口作为兼容补充在后扫描。
  const ports: number[] = [basePort];
  for (let i = 1; i <= 9; i++) {
    if (basePort + i <= 65535) ports.push(basePort + i);
  }

  const taskIp: string[] = [];
  const taskPort: number[] = [];
  for (const tp of ports) {
    for (const p of prefixes) {
      for (let h = 1; h <= 254; h++) {
        const targetIp: string = p + '.' + h;
        // 不跳过本机 IP：同机可能还跑着桌面版或其他实例；自己的房间在收集阶段按 ownRoomId 排除
        taskIp.push(targetIp);
        taskPort.push(tp);
      }
    }
  }

  const results: Map<string, DiscoveredRoom> = new Map();
  let cursor: number = 0;
  let aborted: boolean = false;

  const worker = async (): Promise<void> => {
    while (!aborted) {
      const idx: number = cursor++;
      if (idx >= taskIp.length) return;
      const room: DiscoveredRoom | null = await probeOne(taskIp[idx], taskPort[idx], 550);
      if (aborted || room === null) continue;
      if (ownRoomId.length > 0 && room.id === ownRoomId) continue;
      if (!results.has(room.id)) {
        results.set(room.id, room);
      }
    }
  };

  const CONCURRENCY: number = 96;
  const workers: Promise<void>[] = [];
  for (let i = 0; i < CONCURRENCY; i++) {
    workers.push(worker());
  }

  await Promise.race([
    Promise.all(workers),
    new Promise<void>((resolve) => { setTimeout((): void => { resolve(); }, 6500); })
  ]);
  aborted = true;

  const out: DiscoveredRoom[] = [];
  results.forEach((v: DiscoveredRoom) => { out.push(v); });
  return out;
}
