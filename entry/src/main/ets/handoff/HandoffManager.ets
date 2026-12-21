/**
 * HandoffManager —— 接续功能门面（单例）
 *
 * 三端融合的接续会话管理：
 *   - 服务器角色（桌面能力）：本机开局域网 HTTP 服务器，展示二维码，
 *     接收其他设备的 sb3/js（receive）或提供本机项目下载（send）
 *   - 扫码客户端角色（手机能力，对标 NeoWarp for Android）：ScanKit 扫码 →
 *     上传本机文件 / 下载对方项目
 *   - 原生确认框：接收与下载必须用户明确同意（协议安全模型）
 *   - 接收完成自动用编辑器打开（pendingOpen + handoff-files 虚拟路径）
 */

import { common } from '@kit.AbilityKit';
import { connection } from '@kit.NetworkKit';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { deviceInfo, BusinessError } from '@kit.BasicServicesKit';
import { preferences } from '@kit.ArkData';
import { promptAction } from '@kit.ArkUI';
import { util } from '@kit.ArkTS';
import {
  RecentProject
} from '../common/Constants';
import { WindowBus } from '../common/WindowBus';
import {
  HandoffServer, HandoffServerOptions, HandoffStartResult,
  HandoffOfferView, HandoffProjectInfo
} from './HandoffServer';
import {
  HandoffClient, HandoffProgress, HandoffProgressSink, HandoffParsedUrl,
  parseHandoffUrl
} from './HandoffClient';

const PREF_STORE: string = 'neowarp_native';
const PREF_RECENT: string = 'recent_projects';
const HANDOFF_DIR: string = 'handoff';
const SESSION_TOKEN_TTL_REFRESH: number = 9 * 60 * 1000;
const KIND_SCRATCH: string = 'scratch';
const KIND_EXTENSION: string = 'extension';

export interface HandoffSessionInfo {
  running: boolean;
  mode: string;
  port: number;
  urls: string[];
  expiresAt: number;
  saveDir: string;
  filePath: string;
}

interface PendingOpenState {
  name: string;
  kind: string;
  setAt: number;
}

export class HandoffManager {
  private static instance: HandoffManager | null = null;

  private context: common.UIAbilityContext | null = null;
  private uiContext: UIContext | null = null;
  // 当前可见页面/窗口的 UIContext。Scratch 编辑器等独立窗口打开时，
  // 必须用该窗口自己的 UIContext 弹原生对话框；否则对话框落在主窗口
  // 背后，用户看到的就是「点接续完全没反应」。
  private activeUiContext: UIContext | null = null;
  private server: HandoffServer | null = null;
  private client: HandoffClient | null = null;
  private appVersion: string = '0.0.5';
  private pendingOpen: PendingOpenState | null = null;
  private startedAt: number = 0;
  private handoffOpenSeq: number = 0;

  static get(): HandoffManager {
    if (HandoffManager.instance === null) {
      HandoffManager.instance = new HandoffManager();
    }
    return HandoffManager.instance;
  }

  attach(context: common.UIAbilityContext, uiContext: UIContext, appVersion: string): void {
    this.context = context;
    this.uiContext = uiContext;
    this.activeUiContext = uiContext;
    this.appVersion = appVersion;
    try {
      if (!fs.accessSync(this.saveDir())) {
        fs.mkdirSync(this.saveDir(), true);
      }
    } catch (_e) { /* 目录可能已存在 */ }
  }

  /** 页面前台时登记自己的 UIContext，确保接续弹窗出现在当前窗口之上 */
  setActiveUIContext(uiContext: UIContext): void {
    this.activeUiContext = uiContext;
  }

  /** 页面退出时回退到主窗口 UIContext */
  resetActiveUIContext(): void {
    this.activeUiContext = this.uiContext;
  }

  /**
   * 【0.0.5】鸿蒙文件管理器“使用 NeoWarp 打开”入口。
   * 系统按 module.json5 + utd.json5 拉起 EntryAbility 并给出文件 URI；
   * 这里把 URI 授权文件复制进沙箱 handoff 目录，再复用接收历史/接续的
   * 自动打开链路（sb3 → Scratch 编辑器，js → 扩展编辑器）。
   */
  importExternalFile(uri: string): string {
    if (uri.length === 0) return '文件地址为空';
    // URI 末段即文件名；只取纯文件名，防目录穿越
    let name: string = '';
    try {
      name = decodeURIComponent(uri.substring(uri.lastIndexOf('/') + 1));
    } catch (_e) {
      name = uri.substring(uri.lastIndexOf('/') + 1);
    }
    name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
    const lower: string = name.toLowerCase();
    const supported: string[] = ['.sb3', '.js', '.npnp', '.viewsb3', '.np1'];
    let ext: string = '';
    for (const candidate of supported) {
      if (lower.endsWith(candidate)) { ext = candidate; break; }
    }
    if (ext.length === 0) return '不支持的文件类型：' + name;
    if (name.length === 0 || name === '.' || name === '..') name = 'project' + ext;

    const dir: string = this.saveDir();
    try {
      if (!fs.accessSync(dir)) fs.mkdirSync(dir, true);
    } catch (_e) { /* 目录已存在 */ }

    // 同名文件加序号，避免覆盖最近接收的接续文件
    const stem: string = name.substring(0, name.length - ext.length);
    let destName: string = name;
    let seq: number = 1;
    while (true) {
      try {
        if (!fs.accessSync(`${dir}/${destName}`)) break;
      } catch (_e) { break; }
      destName = `${stem}-${seq}${ext}`;
      seq += 1;
      if (seq > 999) return '同名文件过多';
    }
    const destPath: string = `${dir}/${destName}`;
    let srcFile: fs.File | null = null;
    let destFile: fs.File | null = null;
    try {
      srcFile = fs.openSync(uri, fs.OpenMode.READ_ONLY);
      destFile = fs.openSync(destPath, fs.OpenMode.WRITE_ONLY | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      const buf: ArrayBuffer = new ArrayBuffer(64 * 1024);
      let readLen: number = fs.readSync(srcFile.fd, buf);
      while (readLen > 0) {
        fs.writeSync(destFile.fd, buf, { length: readLen });
        readLen = fs.readSync(srcFile.fd, buf);
      }
    } catch (err) {
      const e = err as BusinessError;
      return `读取文件失败：${e.code} ${e.message}`;
    } finally {
      try { if (srcFile !== null) fs.closeSync(srcFile); } catch (_e) { /* no-op */ }
      try { if (destFile !== null) fs.closeSync(destFile); } catch (_e) { /* no-op */ }
    }
    const kind: string = ext === '.js' ? KIND_EXTENSION : KIND_SCRATCH;
    return this.openReceived(destName, kind);
  }

  saveDir(): string {
    if (this.context === null) return '/data/local/tmp/neowarp-handoff';
    return `${this.context.filesDir}/${HANDOFF_DIR}`;
  }

  /**
   * 【0.0.11 修复接收历史点击仍新建项目】
   * 接续打开编辑器必须用唯一递增 key，而不是固定 'editor-handoff'。
   * SubWindowManager.openAsPage 对「已打开」的 key 会直接 return 不重新加载，
   * 固定 key 会导致：接收历史点击第二个文件 / 二次接收时命中旧页面，
   * __NW_HANDOFF_OPEN 不重新注入、pending DB 不被重写 → 仍显示旧项目（新项目）。
   * 唯一 key 强制每次新建页面，保证注入与 fetch 重跑。
   */
  private nextHandoffKey(base: string): string {
    this.handoffOpenSeq += 1;
    return `${base}-${this.handoffOpenSeq}`;
  }

  /** 接收完成后待自动打开的文件（编辑器窗口初始化时消费） */
  takePendingOpen(): PendingOpenState | null {
    const pending = this.pendingOpen;
    if (pending !== null && Date.now() - pending.setAt < 60 * 1000) {
      this.pendingOpen = null;
      return pending;
    }
    return null;
  }

  /** 拦截器查看（不消费）：编辑器 HTML 注入 __NW_HANDOFF_OPEN 用 */
  peekPendingOpen(): PendingOpenState | null {
    const pending = this.pendingOpen;
    if (pending !== null && Date.now() - pending.setAt < 60 * 1000) {
      return pending;
    }
    return null;
  }

  // ── 局域网 IP ───────────────────────────────────────────────────────────

  async lanIp(): Promise<string> {
    if (this.context === null) return '127.0.0.1';
    try {
      const net: connection.NetHandle = await connection.getDefaultNet();
      const props: connection.ConnectionProperties = await connection.getConnectionProperties(net);
      for (const link of props.linkAddresses) {
        const raw: string = link.address.address;
        if (raw.length > 0 && raw.indexOf(':') < 0 && raw !== '127.0.0.1') {
          return raw;
        }
      }
    } catch (_e) { /* 无网络时回退 */ }
    return '127.0.0.1';
  }

  // ── 服务器会话 ──────────────────────────────────────────────────────────

  async startSession(mode: string, filePath: string): Promise<HandoffStartResult> {
    if (this.context === null) {
      const noCtx: HandoffStartResult = {
        success: false, port: 0, urls: [], token: '', expiresAt: 0,
        error: '应用上下文未就绪，请重启应用后重试'
      };
      return noCtx;
    }
    // 全链路防御：任何异常都转为可读错误回传 Web（避免 [0] 0 这类神秘失败）
    try {
      return await this.startSessionInner(mode, filePath);
    } catch (e) {
      const err = e as Error;
      const fail: HandoffStartResult = {
        success: false, port: 0, urls: [], token: '', expiresAt: 0,
        error: err !== undefined && err.message ? `会话异常：${err.message}` : '会话异常：未知错误'
      };
      return fail;
    }
  }

  private async startSessionInner(mode: string, filePath: string): Promise<HandoffStartResult> {
    await this.stopSession();
    const self = this;
    const deviceName: string = this.deviceName();
    const opts: HandoffServerOptions = {
      mode: mode === 'send' ? 'send' : 'receive',
      saveDir: this.saveDir(),
      deviceName: deviceName,
      appVersion: this.appVersion,
      getLanIp: (): string => {
        // 同步路径：用最近一次异步查询的缓存；首次启动时先查一次
        return self.lanIpCached;
      },
      getProjectInfo: (): HandoffProjectInfo | null => {
        if (mode !== 'send' || filePath.length === 0) return null;
        const name: string = filePath.substring(filePath.lastIndexOf('/') + 1);
        const info: HandoffProjectInfo = {
          name: name,
          kind: name.toLowerCase().endsWith('.js') ? KIND_EXTENSION : KIND_SCRATCH
        };
        return info;
      },
      getProjectPath: (): string => {
        return mode === 'send' ? filePath : '';
      },
      callbacks: {
        decideOffer: (offer: HandoffOfferView): Promise<boolean> => {
          return self.confirmOfferDialog(offer);
        },
        decideDownload: (peer: string, projectName: string): Promise<boolean> => {
          return self.confirmDownloadDialog(peer, projectName);
        },
        onStatus: (eventJson: string): void => {
          self.emitStatus(eventJson);
        },
        onFileSaved: (filePathSaved: string, fileName: string, kind: string): void => {
          self.onFileSaved(filePathSaved, fileName, kind);
        }
      }
    };
    this.lanIpCached = await this.lanIp();
    const server = new HandoffServer(opts);
    const result: HandoffStartResult = await server.start();
    if (result.success) {
      this.server = server;
      this.startedAt = Date.now();
    }
    return result;
  }

  private lanIpCached: string = '127.0.0.1';

  async stopSession(): Promise<void> {
    if (this.server !== null) {
      const srv = this.server;
      this.server = null;
      await srv.stop();
      this.emitStatus(JSON.stringify({ 'type': 'session-stopped' } as Record<string, Object>));
    }
  }

  currentFilePath: string = '';

  isRunning(): boolean {
    return this.server !== null && this.server.isRunning();
  }

  sessionInfo(): HandoffSessionInfo {
    if (this.server === null) {
      const idle: HandoffSessionInfo = {
        running: false, mode: '', port: 0, urls: [], expiresAt: 0,
        saveDir: this.saveDir(), filePath: this.currentFilePath
      };
      return idle;
    }
    const info: HandoffSessionInfo = {
      running: true,
      mode: this.server.getMode(),
      port: this.server.getPort(),
      urls: this.server.urls(),
      expiresAt: this.server.getExpiresAt(),
      saveDir: this.saveDir(),
      filePath: this.currentFilePath
    };
    return info;
  }

  /** 会话临期自动刷新（10 分钟 TTL，9 分钟时主动换新令牌）；未运行时不启动 */
  maybeRefreshSession(): void {
    if (this.server === null) return;
    // 【修复：大文件传到一半不要重建会话】重建会 stopSession 销毁服务器并删除
    // 已接收的 .part 临时文件，手机端被迫从头/旧断点重传。传输期间一律跳过刷新。
    if (this.server.hasActiveTransfer()) return;
    if (Date.now() - this.startedAt > SESSION_TOKEN_TTL_REFRESH) {
      this.restartSession();
    }
  }

  async restartSession(): Promise<HandoffStartResult> {
    if (this.server === null) {
      const idle: HandoffStartResult = {
        success: false, port: 0, urls: [], token: '', expiresAt: 0, error: ''
      };
      return idle;
    }
    const mode: string = this.server.getMode();
    const filePath: string = this.currentFilePath;
    return await this.startSession(mode, filePath);
  }

  private deviceName(): string {
    const market: string = deviceInfo.marketName;
    if (market !== undefined && market.length > 0) return market;
    return `NeoWarp ${deviceInfo.deviceType} 设备`;
  }

  // ── 原生确认框 ──────────────────────────────────────────────────────────

  /**
   * 【0.0.17】统一对话框入口。
   * 华为开发者文档（Fixed-Style Dialog Box / UIContext）明确：
   *   showDialog 必须先通过 UIContext.getPromptAction() 拿到 PromptAction 对象再调用；
   *   全局 promptAction.showDialog 在「非 UI 页面或异步回调（如 WebView javaScriptProxy
   *   回调）」中无法追踪 UIContext，调用会失败。
   * 接续是从 Web 桥回调链发起的，正是上述场景——这就是为什么 Scratch 编辑器里点
   * 「接续」毫无反应（原生弹窗静默失败、结果被 catch 吞掉）。
   * 这里优先用 attach 时保存的 UIContext，失败再回退全局 API（兼容不同 SDK 行为）。
   */
  private showNativeDialog(options: promptAction.ShowDialogOptions): Promise<promptAction.ShowDialogSuccessResponse> {
    // 优先当前可见页面（Scratch 编辑器是独立窗口/独立 router 页面），
    // 再退回 attach 时保存的主窗口 UIContext，最后才是全局 API。
    const contexts: UIContext[] = [];
    if (this.activeUiContext !== null) contexts.push(this.activeUiContext);
    if (this.uiContext !== null && contexts.indexOf(this.uiContext) < 0) contexts.push(this.uiContext);
    for (const ui of contexts) {
      try {
        return ui.getPromptAction().showDialog(options);
      } catch (_e) { /* 尝试下一个上下文 */ }
    }
    return promptAction.showDialog(options);
  }

  private confirmDialog(title: string, message: string, acceptText: string,
                        declineText: string, timeoutMs: number): Promise<boolean> {
    const ui = this.uiContext;
    if (ui === null) return Promise.resolve(false);
    return new Promise<boolean>((resolve: (v: boolean) => void) => {
      let settled: boolean = false;
      const settle = (v: boolean): void => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      const timer: number = setTimeout(() => settle(false), timeoutMs);
      const accept: promptAction.Button = { text: acceptText, color: '#0a84ff' };
      const decline: promptAction.Button = { text: declineText, color: '#ff453a' };
      const options: promptAction.ShowDialogOptions = {
        title: title,
        message: message,
        buttons: [accept, decline]
      };
      try {
        this.showNativeDialog(options).then((response: promptAction.ShowDialogSuccessResponse) => {
          clearTimeout(timer);
          settle(response.index === 0);
        }).catch((_e: Object) => {
          clearTimeout(timer);
          settle(false);
        });
      } catch (_e) {
        clearTimeout(timer);
        settle(false);
      }
    });
  }

  /**
   * 【0.0.15】编辑器「接续」原生方向选择（绕开 Web 弹窗在 Scratch 编辑器被遮挡的问题）。
   * 弹三按钮：发送到电脑 / 发送到手机 / 取消。
   *   - 发送到电脑：本机扫码对方 receive 二维码，上传当前项目（scanAndSend）
   *   - 发送到手机：本机开 send 服务出二维码，对方扫码下载（startSession('send') + openHost）
   * 返回 JSON：{ success, cancelled, mode, error }
   */
  async editorHandoff(): Promise<Record<string, Object>> {
    const result: Record<string, Object> = {
      'success': false, 'cancelled': false, 'mode': '', 'error': ''
    };
    const choice: number = await this.showSendTargetDialog();
    if (choice === -1) {
      // 原生弹窗本身失败（上下文不可用/超时）：明确回错误，让 Web 侧 toast 提示，
      // 而不是伪装成用户取消导致「点了什么都没发生」。
      result['error'] = '接续弹窗不可用，请重试';
      return result;
    }
    if (choice === 2) {
      result['cancelled'] = true;
      return result;
    }
    if (choice === 0) {
      // 发送到电脑：鸿蒙端扫码，上传当前项目到对方 receive 服务
      result['mode'] = 'to-computer';
      const err: string = await this.scanAndSend('', '', '');
      result['success'] = err.length === 0;
      result['error'] = err;
      return result;
    }
    // 发送到手机：鸿蒙端开 send 服务出二维码
    result['mode'] = 'to-phone';
    let path: string = this.currentFilePath;
    if (path.length === 0) {
      // 未显式保存过时，尝试用最近一个可发送候选
      const candidates: Record<string, Object>[] = this.listSendCandidates();
      if (candidates.length > 0) path = String(candidates[0]['path'] || '');
    }
    if (path.length === 0) {
      result['error'] = '请先在编辑器保存一次项目，再使用接续发送';
      return result;
    }
    const start = await this.startSession('send', path);
    if (!start.success) {
      result['error'] = start.error.length > 0 ? start.error : '开启接续会话失败';
      return result;
    }
    if (this.openHost !== null) {
      // 【0.0.17】发送到手机只展示一个二维码窗口（扫码下载当前项目），
      // 不再打开完整的接续页面（发/收标签、接收历史等）。窗口内可复制地址或结束发送。
      this.openHost('handoff-qr', '扫码接续', 'handoff/handoff-qr.html', 460, 560);
    }
    result['success'] = true;
    return result;
  }

  /** 三按钮方向选择：0=发送到电脑 1=发送到手机 2=取消；-1=弹窗失败 */
  private showSendTargetDialog(): Promise<number> {
    return new Promise<number>((resolve: (v: number) => void) => {
      let settled: boolean = false;
      const settle = (v: number): void => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      const timer: number = setTimeout(() => settle(-1), 60 * 1000);
      const btns: promptAction.Button[] = [
        { text: '发送到电脑', color: '#0a84ff' },
        { text: '发送到手机', color: '#0a84ff' },
        { text: '取消', color: '#8e8e93' }
      ];
      const options: promptAction.ShowDialogOptions = {
        title: '接续发送',
        message: '发送到电脑：鸿蒙端扫码，把当前项目上传到电脑\n发送到手机：鸿蒙端出二维码，手机扫码下载当前项目',
        buttons: btns
      };
      try {
        this.showNativeDialog(options).then((response: promptAction.ShowDialogSuccessResponse) => {
          clearTimeout(timer);
          settle(response.index);
        }).catch((_e: Object) => {
          clearTimeout(timer);
          settle(-1);
        });
      } catch (_e) {
        clearTimeout(timer);
        settle(-1);
      }
    });
  }

  private confirmOfferDialog(offer: HandoffOfferView): Promise<boolean> {
    const kindLabel: string = offer.kind === KIND_EXTENSION ? '扩展代码' : 'Scratch 项目';
    const sizeLabel: string = this.formatBytes(offer.sizeBytes);
    const message: string =
      `其他设备请求接续「${offer.fileName}」\n\n` +
      `来源：${offer.peer}\n类型：${kindLabel}\n大小：${sizeLabel}\n\n` +
      `接收后将保存到应用目录，并自动用对应编辑器打开。`;
    return this.confirmDialog('接续请求', message, '接收', '拒绝', 2 * 60 * 1000);
  }

  private confirmDownloadDialog(peer: string, projectName: string): Promise<boolean> {
    const message: string =
      `设备 ${peer} 请求下载「${projectName}」。\n\n` +
      `允许后本次会话内该设备不再询问。`;
    return this.confirmDialog('允许下载', message, '允许', '拒绝', 2 * 60 * 1000);
  }

  private formatBytes(bytes: number): string {
    const value: number = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / 1024 / 1024).toFixed(1)} MB`;
  }

  // ── 状态事件 → Web ──────────────────────────────────────────────────────

  private emitStatus(eventJson: string): void {
    const script: string =
      'if (window.NWHandoff && window.NWHandoff._onStatus) {' +
      'window.NWHandoff._onStatus(' + eventJson + ');' +
      '}';
    WindowBus.get().broadcast(script);
  }

  private onFileSaved(filePath: string, fileName: string, kind: string): void {
    this.pushRecent(fileName, filePath);
    if (kind === KIND_SCRATCH) {
      const pending: PendingOpenState = { name: fileName, kind: kind, setAt: Date.now() };
      this.pendingOpen = pending;
    }
    this.emitStatus(JSON.stringify({
      'type': 'opened', 'fileName': fileName, 'kind': kind
    } as Record<string, Object>));
    // 自动用对应编辑器打开：js 扩展 → 扩展编辑器；sb3 项目 → Scratch 编辑器（pending 机制）。
    // 【0.0.13 修复】扩展此前只弹 toast 不打开，现与 sb3 同等待遇，接收后直接打开。
    if (kind === KIND_EXTENSION) {
      const err: string = this.openExtensionEditor(filePath, fileName);
      if (err.length > 0) {
        WindowBus.get().broadcast(
          'if (window.NW && window.NW.util && window.NW.util.toast) ' +
          'window.NW.util.toast(' + JSON.stringify(err) + ');');
      }
      return;
    }
    if (this.openHost !== null) {
      this.openHost(this.nextHandoffKey('editor-handoff'), 'NeoWarp', 'gui/gui.html', 1280, 800);
    }
  }

  openHost: ((key: string, title: string, url: string, w: number, h: number) => void) | null = null;

  /**
   * 用扩展编辑器打开一个已落盘的 .js 文件。
   * 扩展编辑器经 ?file=<urlencoded JSON> 接收初始文件；用原生读沙箱内容，
   * 避免浏览器跨源读取 handoff-files 的不确定性。
   * 返回 '' 表示成功打开，否则返回错误信息。
   * 接收完成自动打开、扫码接收、接收历史点击三处共用，确保 js 与 sb3 同等待遇。
   */
  private openExtensionEditor(filePath: string, name: string): string {
    let code: string = '';
    try {
      const stat = fs.statSync(filePath);
      const f = fs.openSync(filePath, fs.OpenMode.READ_ONLY);
      const buf: ArrayBuffer = new ArrayBuffer(stat.size);
      fs.readSync(f.fd, buf, { offset: 0, length: stat.size });
      fs.closeSync(f);
      const decoder: util.TextDecoder = util.TextDecoder.create('utf-8');
      code = decoder.decodeToString(new Uint8Array(buf));
    } catch (_e) {
      return '无法读取扩展文件';
    }
    const initial = JSON.stringify({ path: '', name: name, content: code });
    const url: string = 'extension-editor/extension-editor.html?file=' + encodeURIComponent(initial);
    if (this.openHost !== null) {
      this.openHost(this.nextHandoffKey('extension-from-handoff'), name, url, 1280, 800);
    }
    return '';
  }

  /**
   * 从「接收历史」点击已接收文件：在对应编辑器中打开。
   * sb3 → Scratch 编辑器（经 pendingOpen + handoff-files 虚拟路径加载）；
   * js  → 扩展编辑器（经其自身的 openFile 流程）。
   */
  openReceived(name: string, kind: string): string {
    if (name.length === 0) return '文件名不能为空';
    // 只允许简单文件名，防路径穿越
    if (name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name === '.' || name === '..') {
      return '无效文件名';
    }
    const filePath: string = `${this.saveDir()}/${name}`;
    try {
      if (!fs.accessSync(filePath)) return '文件不存在或已被清理';
      // 0.0.7：拒绝打开 0B 空文件（早期传输中断的残留），避免空 zip 触发
      // "Unexpected end of JSON input"。这类垃圾应在接续页被过滤/删除。
      if (fs.statSync(filePath).size <= 0) return '文件为空或损坏，请删除后重新接收';
    } catch (_e) {
      return '文件不存在或已被清理';
    }
    const resolvedKind: string = kind.length > 0 ? kind
      : (name.toLowerCase().endsWith('.js') ? KIND_EXTENSION : KIND_SCRATCH);
    if (resolvedKind === KIND_EXTENSION) {
      return this.openExtensionEditor(filePath, name);
    }
    // Scratch 项目：设置 pendingOpen，编辑器窗口初始化时经 getInitialFile 加载
    this.pendingOpen = { name: name, kind: KIND_SCRATCH, setAt: Date.now() };
    if (this.openHost !== null) {
      this.openHost(this.nextHandoffKey('editor-handoff'), 'NeoWarp', 'gui/gui.html', 1280, 800);
    }
    return '';
  }

  private async pushRecent(name: string, path: string): Promise<void> {
    if (this.context === null) return;
    try {
      const store = await preferences.getPreferences(this.context, PREF_STORE);
      const raw: string = await store.get(PREF_RECENT, '[]') as string;
      const items: RecentProject[] = JSON.parse(raw) as RecentProject[];
      const kept: RecentProject[] = items.filter((item) => item.path !== path);
      kept.unshift({ path: path, name: name, modifiedAt: Date.now() });
      await store.put(PREF_RECENT, JSON.stringify(kept.slice(0, 20)));
      await store.flush();
    } catch (_e) { /* 非关键路径 */ }
  }

  /** 接收目录文件列表（Web 端「已接收」列表） */
  listReceived(): Record<string, Object>[] {
    const out: Record<string, Object>[] = [];
    try {
      const names: string[] = fs.listFileSync(this.saveDir());
      for (const name of names) {
        if (name.endsWith('.part')) continue;
        const stat = fs.statSync(`${this.saveDir()}/${name}`);
        // 0.0.7：跳过 0B 空文件（传输中断残留），它们打开只会报 JSON 解析错误。
        if (stat.size <= 0) continue;
        const item: Record<string, Object> = {
          'name': name,
          'size': stat.size,
          'modifiedAt': stat.mtime,
          'kind': name.toLowerCase().endsWith('.js') ? KIND_EXTENSION : KIND_SCRATCH
        };
        out.push(item);
      }
    } catch (_e) { /* 目录不存在 */ }
    return out;
  }

  /** 供 send 会话选择的候选文件：最近项目里实际存在的 sb3/js */
  listSendCandidates(): Record<string, Object>[] {
    if (this.context === null) return [];
    const out: Record<string, Object>[] = [];
    try {
      const dir: string = `${this.context.filesDir}/projects`;
      const names: string[] = fs.listFileSync(dir);
      for (const name of names) {
        const lower: string = name.toLowerCase();
        if (!lower.endsWith('.sb3') && !lower.endsWith('.js')) continue;
        const stat = fs.statSync(`${dir}/${name}`);
        const item: Record<string, Object> = {
          'name': name,
          'size': stat.size,
          'modifiedAt': stat.mtime,
          'path': `${dir}/${name}`
        };
        out.push(item);
      }
    } catch (_e) { /* 目录不存在 */ }
    return out;
  }

  // ── 扫码（ScanKit 默认界面） ────────────────────────────────────────────

  async scanCode(): Promise<HandoffParsedUrl> {
    const empty: HandoffParsedUrl = { ok: false, baseUrl: '', token: '', error: '' };
    if (this.context === null) {
      const noCtx: HandoffParsedUrl = { ok: false, baseUrl: '', token: '', error: '应用上下文未就绪' };
      return noCtx;
    }
    const options: scanBarcode.ScanOptions = {
      scanTypes: [scanCore.ScanType.QR_CODE],
      enableMultiMode: false,
      enableAlbum: true
    };
    try {
      const result: scanBarcode.ScanResult = await scanBarcode.startScanForResult(this.context, options);
      const parsed: HandoffParsedUrl = parseHandoffUrl(result.originalValue);
      return parsed;
    } catch (e) {
      const err = e as BusinessError;
      const cancelled: boolean = err.code === 1000500002;
      const fail: HandoffParsedUrl = {
        ok: false, baseUrl: '', token: '',
        error: cancelled ? '已取消扫码' : `扫码失败（${err.code}）`
      };
      return fail;
    }
  }

  // ── 扫码客户端：发送 / 接收 ─────────────────────────────────────────────

  private progressSink(): HandoffProgressSink {
    const self = this;
    const sink: HandoffProgressSink = {
      onProgress: (p: HandoffProgress): void => {
        self.emitStatus(JSON.stringify({
          'type': 'client-progress',
          'direction': p.direction,
          'fileName': p.fileName,
          'currentBytes': p.currentBytes,
          'totalBytes': p.totalBytes
        } as Record<string, Object>));
      },
      onCancelled: (): boolean => {
        return self.clientCancelled;
      }
    };
    return sink;
  }

  clientCancelled: boolean = false;

  setClientCancelled(cancelled: boolean): void {
    this.clientCancelled = cancelled;
  }

  /** 扫码 → 把本机文件发给对方（对方为 receive 服务器） */
  async scanAndSend(filePath: string, fileName: string, kind: string): Promise<string> {
    // 必须先弹扫码（用户点「扫码发送」即期望立即出现扫码界面）；
    // 待选文件在扫码成功后再解析，避免因候选列表为空而「点击没反应」。
    const scan = await this.scanCode();
    if (!scan.ok) return scan.error;

    // 未显式指定文件时，优先用最近保存的项目，其次用候选列表第一个
    let resolvedPath: string = filePath;
    let resolvedName: string = fileName;
    let resolvedKind: string = kind;
    if (resolvedPath.length === 0) {
      const candidates: Record<string, Object>[] = this.listSendCandidates();
      let chosen: Record<string, Object> | null = null;
      if (this.currentFilePath.length > 0) {
        for (const item of candidates) {
          if (item['path'] === this.currentFilePath) { chosen = item; break; }
        }
      }
      if (chosen === null && candidates.length > 0) chosen = candidates[0];
      if (chosen === null) {
        return '本机暂无可发送的文件：请先在编辑器保存一次项目（.sb3 或 .js）';
      }
      resolvedPath = String(chosen['path']);
      resolvedName = String(chosen['name']);
      resolvedKind = resolvedName.toLowerCase().endsWith('.js') ? KIND_EXTENSION : KIND_SCRATCH;
    }
    if (resolvedKind.length === 0) {
      resolvedKind = resolvedName.toLowerCase().endsWith('.js') ? KIND_EXTENSION : KIND_SCRATCH;
    }

    const client = new HandoffClient();
    this.client = client;
    this.clientCancelled = false;
    this.emitStatus(JSON.stringify({
      'type': 'client-connecting', 'baseUrl': scan.baseUrl
    } as Record<string, Object>));
    const info = await client.fetchInfo(scan.baseUrl, scan.token);
    if (!info.ok) {
      this.client = null;
      return info.error.length > 0 ? info.error : '无法连接对方设备';
    }
    if (info.mode !== 'receive') {
      this.client = null;
      return `对方处于「发送项目」模式（${info.deviceName}），请在对方打开「接收文件」模式`;
    }
    const sink: HandoffProgressSink = this.progressSink();
    const result = await client.sendFile(scan.baseUrl, scan.token, resolvedPath, resolvedName, resolvedKind, sink);
    this.client = null;
    if (result.success) {
      this.emitStatus(JSON.stringify({
        'type': 'client-sent', 'fileName': result.fileName
      } as Record<string, Object>));
      return '';
    }
    return result.error;
  }

  /** 扫码 → 下载对方当前项目（对方为 send 服务器） */
  async scanAndReceive(): Promise<string> {
    const scan = await this.scanCode();
    if (!scan.ok) return scan.error;
    const client = new HandoffClient();
    this.client = client;
    this.clientCancelled = false;
    this.emitStatus(JSON.stringify({
      'type': 'client-connecting', 'baseUrl': scan.baseUrl
    } as Record<string, Object>));
    const info = await client.fetchInfo(scan.baseUrl, scan.token);
    if (!info.ok) {
      this.client = null;
      return info.error.length > 0 ? info.error : '无法连接对方设备';
    }
    if (info.mode !== 'send') {
      this.client = null;
      return `对方处于「接收文件」模式（${info.deviceName}），请在对方选择要发送的项目`;
    }
    this.emitStatus(JSON.stringify({
      'type': 'client-project',
      'deviceName': info.deviceName,
      'projectName': info.projectName,
      'projectKind': info.projectKind
    } as Record<string, Object>));
    const sink: HandoffProgressSink = this.progressSink();
    const result = await client.receiveProject(scan.baseUrl, scan.token, this.saveDir(), sink);
    this.client = null;
    if (!result.success) return result.error;
    this.pushRecent(result.fileName, result.filePath);
    if (result.kind === KIND_SCRATCH) {
      const pending: PendingOpenState = {
        name: result.fileName, kind: KIND_SCRATCH, setAt: Date.now()
      };
      this.pendingOpen = pending;
      if (this.openHost !== null) {
        this.openHost(this.nextHandoffKey('editor-handoff'), 'NeoWarp', 'gui/gui.html', 1280, 800);
      }
    } else if (result.kind === KIND_EXTENSION) {
      // 【0.0.13 修复】扫码接收 js 扩展后自动打开扩展编辑器，与 sb3 同等待遇。
      const err: string = this.openExtensionEditor(result.filePath, result.fileName);
      if (err.length > 0) {
        WindowBus.get().broadcast(
          'if (window.NW && window.NW.util && window.NW.util.toast) ' +
          'window.NW.util.toast(' + JSON.stringify(err) + ');');
      }
    }
    this.emitStatus(JSON.stringify({
      'type': 'client-received', 'fileName': result.fileName, 'kind': result.kind
    } as Record<string, Object>));
    return '';
  }
}
