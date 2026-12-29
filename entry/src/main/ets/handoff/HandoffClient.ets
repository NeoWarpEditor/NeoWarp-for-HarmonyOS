/**
 * HandoffClient —— 接续扫码客户端（协议 v1）
 *
 * 对标 NeoWarp for Android 的扫码接续：鸿蒙手机/平板扫描电脑端二维码后，
 * 作为协议客户端与桌面版 / 鸿蒙版 / Android 版服务器互通：
 *   - 扫码 → 电脑收（POST offers → 轮询确认 → 分片 PUT 上传，断点续传）
 *   - 扫码 → 手机收（GET /project 流式下载，Range 续传）
 * 完整性一律以整文件 SHA-256 判定（cryptoFramework 流式计算）。
 *
 * 协议细节见《NeoWarp 多设备协同「接续」协议 v1（手机版适配方案）》：
 *   - 令牌推荐 Authorization: Bearer 头传递
 *   - 上传分片 4MB，Content-Range 精确对位；409 offset_mismatch 用 receivedBytes 重对
 *   - 轮询 800ms–1.5s，确认框最长等 2 分钟
 *   - 下载首字节可能等待桌面确认框，超时放宽到 90s
 */

import { http } from '@kit.NetworkKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';

const UPLOAD_CHUNK_BYTES: number = 4 * 1024 * 1024;
const POLL_INTERVAL_MS: number = 1000;
const POLL_MAX_MS: number = 2 * 60 * 1000;
const INFO_TIMEOUT_MS: number = 10 * 1000;
const UPLOAD_TIMEOUT_MS: number = 60 * 1000;
const DOWNLOAD_TIMEOUT_MS: number = 90 * 1000;

export interface HandoffParsedUrl {
  ok: boolean;
  baseUrl: string;
  token: string;
  error: string;
}

export interface HandoffRemoteInfo {
  ok: boolean;
  protocolVersion: number;
  mode: string;
  deviceName: string;
  appVersion: string;
  projectName: string;
  projectKind: string;
  expiresAt: number;
  error: string;
}

export interface HandoffTransferResult {
  success: boolean;
  fileName: string;
  kind: string;
  filePath: string;
  error: string;
}

export interface HandoffProgress {
  direction: string;
  fileName: string;
  currentBytes: number;
  totalBytes: number;
}

export interface HandoffProgressSink {
  onProgress: (p: HandoffProgress) => void;
  onCancelled: () => boolean;
}

interface OfferView {
  id: string;
  status: string;
  fileName: string;
  kind: string;
  sizeBytes: number;
  receivedBytes: number;
}

interface OfferResponse {
  protocolVersion: number;
  offer: OfferView;
}

interface ErrorBody {
  error: HandoffErrorDetail;
}

interface HandoffErrorDetail {
  code: string;
  message: string;
  receivedBytes: number;
}

interface ChunkOutcome {
  completed: boolean;
  serverBytes: number;
  finalName: string;
  error: string;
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

/** 流式计算整文件 SHA-256（大文件分块，不占大内存） */
export function sha256OfFile(path: string): string {
  const md = cryptoFramework.createMd('SHA256');
  try {
    const stat = fs.statSync(path);
    const size: number = stat.size;
    const file = fs.openSync(path, fs.OpenMode.READ_ONLY);
    let position: number = 0;
    const block: number = 512 * 1024;
    while (position < size) {
      const take: number = Math.min(block, size - position);
      const buf: ArrayBuffer = new ArrayBuffer(take);
      fs.readSync(file.fd, buf, { offset: position, length: take });
      md.updateSync({ data: new Uint8Array(buf) });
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

/** 解析二维码 URL：必须是 http + /v1/handoff 路径 + token 查询参数 */
export function parseHandoffUrl(raw: string): HandoffParsedUrl {
  const empty: HandoffParsedUrl = { ok: false, baseUrl: '', token: '', error: '' };
  const url: string = String(raw || '').trim();
  const m = /^http:\/\/([^/:]+):(\d+)(\/v1\/handoff(?:\/.*)?)\?token=([A-Za-z0-9_-]+)$/.exec(url);
  if (m === null) {
    const bad: HandoffParsedUrl = {
      ok: false, baseUrl: '', token: '',
      error: '不是 NeoWarp 接续二维码（需要 http://IP:端口/v1/handoff?token=…）'
    };
    return bad;
  }
  const good: HandoffParsedUrl = {
    ok: true,
    baseUrl: `http://${m[1]}:${m[2]}`,
    token: m[4],
    error: ''
  };
  return good;
}

export class HandoffClient {
  private cancelled: boolean = false;

  cancel(): void {
    this.cancelled = true;
  }

  private destroyClient(client: http.HttpRequest): void {
    try {
      client.destroy();
    } catch (_e) { /* 已销毁 */ }
  }

  private extractError(raw: string): HandoffErrorDetail {
    const fallback: HandoffErrorDetail = { code: 'unknown', message: raw, receivedBytes: -1 };
    try {
      const body = JSON.parse(raw) as ErrorBody;
      if (body && body.error && body.error.code) {
        const detail: HandoffErrorDetail = {
          code: body.error.code,
          message: body.error.message || raw,
          receivedBytes: typeof body.error.receivedBytes === 'number' ? body.error.receivedBytes : -1
        };
        return detail;
      }
    } catch (_e) { /* 非 JSON 响应体 */ }
    return fallback;
  }

  // ── 会话信息 ────────────────────────────────────────────────────────────

  async fetchInfo(baseUrl: string, token: string): Promise<HandoffRemoteInfo> {
    const fail: HandoffRemoteInfo = {
      ok: false, protocolVersion: 0, mode: '', deviceName: '', appVersion: '',
      projectName: '', projectKind: '', expiresAt: 0, error: ''
    };
    const client = http.createHttp();
    try {
      const resp = await client.request(`${baseUrl}/v1/handoff/info`, {
        method: http.RequestMethod.GET,
        header: { 'Authorization': `Bearer ${token}` },
        connectTimeout: INFO_TIMEOUT_MS,
        readTimeout: INFO_TIMEOUT_MS
      });
      if (resp.responseCode !== 200) {
        const detail = this.extractError(resp.result as string);
        fail.error = detail.message.length > 0 ? detail.message : `HTTP ${resp.responseCode}`;
        return fail;
      }
      const body = JSON.parse(resp.result as string) as Record<string, Object>;
      const app = body['app'] as Record<string, Object>;
      const desktop = body['desktop'] as Record<string, Object>;
      const session = body['session'] as Record<string, Object>;
      const project = body['project'] as Record<string, Object> | null;
      const info: HandoffRemoteInfo = {
        ok: Number(body['protocolVersion']) === 1,
        protocolVersion: Number(body['protocolVersion']) || 0,
        mode: String(body['mode'] || ''),
        deviceName: desktop ? String(desktop['name'] || '') : '',
        appVersion: app ? String(app['version'] || '') : '',
        projectName: project ? String(project['name'] || '') : '',
        projectKind: project ? String(project['kind'] || '') : '',
        expiresAt: session ? Number(session['expiresAt']) || 0 : 0,
        error: ''
      };
      return info;
    } catch (e) {
      const err = e as BusinessError;
      fail.error = `连接失败：${err.message || err.code}`;
      return fail;
    } finally {
      this.destroyClient(client);
    }
  }

  // ── 扫码发送：本机文件 → 电脑 ───────────────────────────────────────────

  async sendFile(baseUrl: string, token: string, filePath: string, fileName: string,
                 kind: string, sink: HandoffProgressSink): Promise<HandoffTransferResult> {
    this.cancelled = false;
    const failed: HandoffTransferResult = {
      success: false, fileName: fileName, kind: kind, filePath: '', error: ''
    };
    let size: number = 0;
    try {
      size = fs.statSync(filePath).size;
    } catch (_e) {
      failed.error = '无法读取文件';
      return failed;
    }
    const sha: string = sha256OfFile(filePath);
    if (sha.length === 0) {
      failed.error = '计算文件摘要失败';
      return failed;
    }

    // 1. 发起接续请求（服务器立即返回 offerId，确认框异步弹）
    const offer = await this.createOffer(baseUrl, token, fileName, kind, size, sha);
    if (!offer) {
      failed.error = '发起接续请求失败';
      return failed;
    }
    let current: OfferView = offer;

    // 2. 轮询确认状态
    const deadline: number = Date.now() + POLL_MAX_MS;
    while (current.status === 'pending') {
      if (this.cancelled || sink.onCancelled()) {
        await this.cancelOffer(baseUrl, token, current.id);
        failed.error = '已取消';
        return failed;
      }
      if (Date.now() > deadline) {
        failed.error = '电脑端确认超时，请重试';
        return failed;
      }
      await this.sleep(POLL_INTERVAL_MS);
      const polled: OfferView | null = await this.pollOffer(baseUrl, token, current.id);
      if (polled === null) continue; // 网络抖动：继续轮询
      current = polled;
    }
    if (current.status !== 'approved') {
      const status: string = current.status;
      failed.error = status === 'denied' ? '电脑端拒绝了接续请求'
        : (status === 'expired' ? '电脑端确认超时，请重试' : '接续请求已失效');
      return failed;
    }

    // 3. 分片上传（断点续传：起点用服务器报告的 receivedBytes）
    let offset: number = current.receivedBytes > 0 ? current.receivedBytes : 0;
    const file: fs.File = await fs.open(filePath, fs.OpenMode.READ_ONLY);
    try {
      while (offset < size) {
        if (this.cancelled || sink.onCancelled()) {
          await this.cancelOffer(baseUrl, token, current.id);
          failed.error = '已取消';
          return failed;
        }
        const take: number = Math.min(UPLOAD_CHUNK_BYTES, size - offset);
        const buf: ArrayBuffer = new ArrayBuffer(take);
        const bytesRead: number = await fs.read(file.fd, buf, { offset: offset, length: take });
        if (this.cancelled || sink.onCancelled()) {
          await this.cancelOffer(baseUrl, token, current.id);
          failed.error = '已取消';
          return failed;
        }
        if (bytesRead !== take) {
          failed.error = '无法读取文件';
          return failed;
        }
        const end: number = offset + take - 1;
        const upload = await this.uploadChunk(baseUrl, token, current.id, buf, offset, end, size, sha);
        if (upload.completed) {
          const done: HandoffTransferResult = {
            success: true, fileName: upload.finalName, kind: kind, filePath: '', error: ''
          };
          return done;
        }
        if (upload.serverBytes >= 0) {
          // 分片未收齐或对位纠正：从服务器报告的落盘位置继续
          offset = upload.serverBytes;
          sink.onProgress({ direction: 'upload', fileName: fileName,
            currentBytes: offset, totalBytes: size });
          continue;
        }
        failed.error = upload.error;
        return failed;
      }
    } finally {
      try {
        await fs.close(file);
      } catch (_ignored) { /* no-op */ }
    }
    // 整个循环结束意味着 offset === size 但最后一片没报 completed：
    // 服务器语义保证收齐即返回 completed，这里兜底轮询一次状态
    const final = await this.pollOffer(baseUrl, token, current.id);
    if (final !== null && final.status === 'completed') {
      const ok: HandoffTransferResult = {
        success: true, fileName: final.fileName, kind: kind, filePath: '', error: ''
      };
      return ok;
    }
    failed.error = '传输未完成，请重试';
    return failed;
  }

  private async createOffer(baseUrl: string, token: string, fileName: string,
                            kind: string, size: number, sha: string): Promise<OfferView | null> {
    const client = http.createHttp();
    try {
      const body: Record<string, Object> = {
        'fileName': fileName, 'kind': kind, 'sizeBytes': size, 'sha256': sha
      };
      const resp = await client.request(`${baseUrl}/v1/handoff/offers`, {
        method: http.RequestMethod.POST,
        header: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json; charset=utf-8'
        },
        extraData: JSON.stringify(body),
        connectTimeout: INFO_TIMEOUT_MS,
        readTimeout: 15 * 1000
      });
      if (resp.responseCode !== 200) {
        return null;
      }
      const parsed = JSON.parse(resp.result as string) as OfferResponse;
      return parsed.offer;
    } catch (_e) {
      return null;
    } finally {
      this.destroyClient(client);
    }
  }

  private async pollOffer(baseUrl: string, token: string, id: string): Promise<OfferView | null> {
    const client = http.createHttp();
    try {
      const resp = await client.request(`${baseUrl}/v1/handoff/offers/${id}`, {
        method: http.RequestMethod.GET,
        header: { 'Authorization': `Bearer ${token}` },
        connectTimeout: 5000,
        readTimeout: 5000
      });
      if (resp.responseCode !== 200) return null;
      const parsed = JSON.parse(resp.result as string) as OfferResponse;
      return parsed.offer;
    } catch (_e) {
      return null;
    } finally {
      this.destroyClient(client);
    }
  }

  private async cancelOffer(baseUrl: string, token: string, id: string): Promise<void> {
    const client = http.createHttp();
    try {
      await client.request(`${baseUrl}/v1/handoff/offers/${id}`, {
        method: http.RequestMethod.DELETE,
        header: { 'Authorization': `Bearer ${token}` },
        connectTimeout: 5000,
        readTimeout: 5000
      });
    } catch (_e) { /* 尽力而为 */ } finally {
      this.destroyClient(client);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve: (v: void) => void) => {
      setTimeout(() => resolve(), ms);
    });
  }

  private async uploadChunk(baseUrl: string, token: string, id: string, buf: ArrayBuffer,
                            start: number, end: number, total: number, sha: string): Promise<ChunkOutcome> {
    const client = http.createHttp();
    const outcome: ChunkOutcome = { completed: false, serverBytes: -1, finalName: '', error: '' };
    try {
      const resp = await client.request(`${baseUrl}/v1/handoff/offers/${id}/file`, {
        method: http.RequestMethod.PUT,
        header: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'X-File-Sha256': sha
        },
        extraData: buf,
        connectTimeout: 15 * 1000,
        readTimeout: UPLOAD_TIMEOUT_MS
      });
      if (resp.responseCode === 200) {
        const body = JSON.parse(resp.result as string) as Record<string, Object>;
        if (body['completed'] === true) {
          outcome.completed = true;
          outcome.finalName = String(body['fileName'] || '');
          return outcome;
        }
        outcome.serverBytes = Number(body['receivedBytes']) || 0;
        return outcome;
      }
      const detail = this.extractError(resp.result as string);
      outcome.error = detail.message || `HTTP ${resp.responseCode}`;
      if (detail.receivedBytes >= 0) {
        outcome.serverBytes = detail.receivedBytes;
      } else if (resp.responseCode === 409 && detail.code === 'offer_not_approved') {
        // 确认框还没弹完：把游标停在当前偏移等下一轮
        outcome.serverBytes = start;
      }
      return outcome;
    } catch (e) {
      const err = e as BusinessError;
      outcome.error = `上传中断：${err.message || err.code}`;
      return outcome;
    } finally {
      this.destroyClient(client);
    }
  }

  // ── 扫码接收：电脑项目 → 本机 ───────────────────────────────────────────

  async receiveProject(baseUrl: string, token: string, destDir: string,
                       sink: HandoffProgressSink): Promise<HandoffTransferResult> {
    this.cancelled = false;
    const failed: HandoffTransferResult = {
      success: false, fileName: '', kind: '', filePath: '', error: ''
    };
    const client = http.createHttp();
    const partPath: string = `${destDir}/handoff-download.part`;
    let fd: number = -1;
    let startOffset: number = 0;
    let received: number = 0;
    let totalSize: number = 0;
    let remoteSha: string = '';
    let finalName: string = '';
    let kind: string = '';

    // 断点续传：已有 .part 则从其大小继续
    try {
      if (fs.accessSync(partPath)) {
        startOffset = fs.statSync(partPath).size;
      }
    } catch (_e) {
      startOffset = 0;
    }

    try {
      const dlFile: fs.File = fs.openSync(partPath,
        startOffset > 0 ? fs.OpenMode.READ_WRITE | fs.OpenMode.APPEND
          : fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      fd = dlFile.fd;
    } catch (_e) {
      failed.error = '无法创建下载临时文件';
      return failed;
    }

    try {
      const header: Record<string, string> = { 'Authorization': `Bearer ${token}` };
      if (startOffset > 0) {
        header['Range'] = `bytes=${startOffset}-`;
      }
      client.on('headersReceive', (value: Object) => {
        const headers = value as Record<string, string>;
        const sizeHeader: string = headers['x-neowarp-size'] || headers['X-NeoWarp-Size'] || '';
        const shaHeader: string = headers['x-neowarp-sha256'] || headers['X-NeoWarp-Sha256'] || '';
        const nameHeader: string = headers['x-neowarp-file-name'] || headers['X-NeoWarp-File-Name'] || '';
        const kindHeader: string = headers['x-neowarp-kind'] || headers['X-NeoWarp-Kind'] || '';
        if (sizeHeader.length > 0) totalSize = Number(sizeHeader) || 0;
        if (shaHeader.length > 0) remoteSha = shaHeader;
        if (nameHeader.length > 0) {
          try {
            finalName = decodeURIComponent(nameHeader);
          } catch (_e) {
            finalName = nameHeader;
          }
        }
        if (kindHeader.length > 0) kind = kindHeader;
      });
      client.on('dataReceive', (value: ArrayBuffer) => {
        if (value.byteLength === 0) return;
        try {
          fs.writeSync(fd, value);
          received += value.byteLength;
          const total: number = totalSize > 0 ? totalSize : startOffset + received;
          sink.onProgress({ direction: 'download', fileName: finalName,
            currentBytes: startOffset + received, totalBytes: total });
        } catch (_e) { /* 写盘失败由 catch 兜底 */ }
      });
      const finished: Promise<boolean> = new Promise<boolean>((resolve: (v: boolean) => void) => {
        client.on('dataEnd', () => resolve(true));
      });
      // requestInStream 直接返回响应码（Promise<number>），不是完整 HttpResponse
      const code: number = await client.requestInStream(`${baseUrl}/v1/handoff/project`, {
        method: http.RequestMethod.GET,
        header: header,
        connectTimeout: 15 * 1000,
        readTimeout: DOWNLOAD_TIMEOUT_MS
      });
      if (code !== 200 && code !== 206) {
        failed.error = code === 403 ? '电脑端拒绝了下载请求'
          : (code === 401 ? '接续会话已过期，请重新扫码' : `下载失败（HTTP ${code}）`);
        return failed;
      }
      await finished;
    } catch (e) {
      const err = e as BusinessError;
      // 断连不清理 .part：下次从断点续传
      failed.error = `下载中断（已收 ${startOffset + received} 字节）：${err.message || err.code}`;
      return failed;
    } finally {
      if (fd >= 0) {
        try {
          fs.closeSync(fd);
        } catch (_ignored) { /* no-op */ }
      }
      this.destroyClient(client);
    }

    // SHA-256 校验（不符必须丢弃重下，绝不「先打开看看」）
    if (remoteSha.length > 0) {
      const actual: string = sha256OfFile(partPath);
      if (actual !== remoteSha) {
        try {
          fs.unlinkSync(partPath);
        } catch (_ignored) { /* no-op */ }
        failed.error = '文件校验失败，已丢弃（请重新下载）';
        return failed;
      }
    }
    if (finalName.length === 0) finalName = 'handoff.sb3';
    const destPath: string = `${destDir}/${finalName}`;
    try {
      fs.renameSync(partPath, destPath);
    } catch (_e) {
      failed.error = '保存文件失败';
      return failed;
    }
    const ok: HandoffTransferResult = {
      success: true, fileName: finalName, kind: kind, filePath: destPath, error: ''
    };
    return ok;
  }
}
