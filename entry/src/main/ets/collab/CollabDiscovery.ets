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
import { toExactArrayBuffer } from './CollabTcpUtil';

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
        if (props && props.linkAddresses) {
          for (const link of props.linkAddresses) {
            if (link && link.address) push(link.address.address);
          }
        }
      } catch (_e) { /* 单个网络不可用忽略 */ }
    }
  } catch (_e) { /* getAllNets 不可用时走默认网络 */ }
  try {
    const def: connection.NetHandle = await connection.getDefaultNet();
    const props: connection.ConnectionProperties = await connection.getConnectionProperties(def);
    if (props && props.linkAddresses) {
      for (const link of props.linkAddresses) {
        if (link && link.address) push(link.address.address);
      }
    }
  } catch (_e) { /* 无网络时忽略 */ }

  found.sort((a: string, b: string): number => isPrivateIpv4(b) - isPrivateIpv4(a));
  return found;
}

/** 从 ConnectionProperties.routes 提取默认/有效网关 IPv4（官方 RouteInfo.gateway / hasGateway 字段），用于优先探测与补充网段 */
export async function getLanGatewayIPv4s(): Promise<string[]> {
  const gateways: string[] = [];
  const pushGw = (ip: string): void => {
    if (!usableIpv4(ip) || ip.endsWith('.255')) return;
    if (gateways.indexOf(ip) < 0) gateways.push(ip);
  };
  try {
    const nets: connection.NetHandle[] = await connection.getAllNets();
    for (const net of nets) {
      try {
        const props: connection.ConnectionProperties = await connection.getConnectionProperties(net);
        if (props && props.routes) {
          for (const r of props.routes) {
            if (r && r.gateway && (r.hasGateway || r.isDefaultRoute)) {
              pushGw(r.gateway.address);
            }
          }
        }
      } catch (_e) { /* 单个网络路由读取失败忽略 */ }
    }
  } catch (_e) { /* getAllNets 不可用 */ }
  return gateways;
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
    const opts: socket.TCPConnectOptions = { address: addr, timeout: timeoutMs };
    sock.connect(opts).then((): void => {
      if (settled) return;
      const req: string = 'GET /discover HTTP/1.1\r\nHost: ' + ip + ':' + port + '\r\nConnection: close\r\n\r\n';
      const bytes: Uint8Array = new Uint8Array(req.length);
      for (let i = 0; i < req.length; i++) bytes[i] = req.charCodeAt(i);
      // 官方 TCPSendOptions.data 为 string | ArrayBuffer：必须传 ArrayBuffer 而非 Uint8Array
      const data: ArrayBuffer = toExactArrayBuffer(bytes);
      try {
        const sendOpts: socket.TCPSendOptions = { data: data };
        sock.send(sendOpts).then((): void => { /* 已提交内核发送 */ }, (_e: BusinessError): void => { finish(null); });
      } catch (_e) {
        finish(null);
      }
    }).catch((_e: BusinessError) => {
      finish(null);
    });
  });
}

/**
 * 扫描局域网内开启的协作房间。
 * - 扫描本机每个私有局域网 IPv4 所在 /24 网段（1..254），并纳入网关所在 /24（兼容跨网段/非 /24 掩码路由）；
 * - 主端口优先整网段扫完，相邻端口 basePort+1..basePort+9 作为兼容补充在后扫描；
 * - 网关地址优先插队，并发 48（避免 96+ 裸 socket 并发导致真机 netstack/ARP 拥塞），
 *   单探测 1400ms 超时（官方 TCPConnectOptions.timeout 同步设置，覆盖 Wi-Fi ARP 慢解析）；
 * - 总预算 12s（远小于桥接 invoke 30s 超时）：预算到期后只停止派发新任务，仍在途的探测正常收尾并保留结果，
 *   不再因超时一刀切丢弃已收到的房间应答。
 */
export async function scanLanRooms(port: number, ownRoomId: string): Promise<DiscoveredRoom[]> {
  const localIps: string[] = await getLanIPv4List();
  const gateways: string[] = await getLanGatewayIPv4s();
  const prefixes: string[] = [];
  const addPrefix = (ip: string): void => {
    if (isPrivateIpv4(ip) === 0) return; // 只扫私有内网网段，避免对公网 IP 做扫描
    const parts: string[] = ip.split('.');
    if (parts.length !== 4) return;
    const p: string = parts[0] + '.' + parts[1] + '.' + parts[2];
    if (prefixes.indexOf(p) < 0) prefixes.push(p);
  };
  for (const ip of localIps) addPrefix(ip);
  for (const gw of gateways) addPrefix(gw);

  const basePort: number = port > 0 && port <= 65535 ? port : 8080;
  const ports: number[] = [basePort];
  for (let i = 1; i <= 9; i++) {
    if (basePort + i <= 65535) ports.push(basePort + i);
  }

  const taskIp: string[] = [];
  const taskPort: number[] = [];
  for (const tp of ports) {
    for (const p of prefixes) {
      // 每个 /24 内：网关地址优先探测，其余 1..254 顺序探测
      for (const gw of gateways) {
        if (gw.indexOf(p + '.') === 0) {
          taskIp.push(gw);
          taskPort.push(tp);
        }
      }
      for (let h = 1; h <= 254; h++) {
        const targetIp: string = p + '.' + h;
        // 不跳过本机 IP：同机可能还跑着桌面版或其他实例；自己的房间在收集阶段按 ownRoomId 排除
        if (gateways.indexOf(targetIp) >= 0) continue;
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
      const room: DiscoveredRoom | null = await probeOne(taskIp[idx], taskPort[idx], 1400);
      if (room === null) continue;
      if (ownRoomId.length > 0 && room.id === ownRoomId) continue;
      if (!results.has(room.id)) {
        results.set(room.id, room);
      }
    }
  };

  const CONCURRENCY: number = 48;
  const workers: Promise<void>[] = [];
  for (let i = 0; i < CONCURRENCY; i++) {
    workers.push(worker());
  }

  let budgetTimer: number = -1;
  const budgetPromise: Promise<void> = new Promise<void>((resolve) => {
    budgetTimer = setTimeout((): void => {
      aborted = true;
      resolve();
    }, 12000);
  });
  await Promise.race([Promise.all(workers), budgetPromise]);
  aborted = true;
  if (budgetTimer >= 0) clearTimeout(budgetTimer);
  // 等待在途探测按自身超时收尾（最多再 ~1.4s），确保超时边界前发出的响应不丢失
  await Promise.all(workers);

  const out: DiscoveredRoom[] = [];
  results.forEach((v: DiscoveredRoom) => { out.push(v); });
  return out;
}
