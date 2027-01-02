/**
*
 * ArkTS 原生能力服务
 *
 * 这是桌面版 Electron 主进程职责在 HarmonyOS 上的等价实现：
 * fs / crypto / system / theme / window / media / perf / package / distributed / device
 *
 * 设计约束：
 * - 显式 switch 分派，零反射、零 any 动态调用（热路径编译期可检查）
 * - 所有跨边界数据 JSON 字符串进出，错误统一为 BridgeEnvelope
 * - 不申请 INTERNET：任何试图出网的调用直接返回 BRIDGE_ERR_OFFLINE
 */

import { common, ConfigurationConstant, Configuration } from '@kit.AbilityKit';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { preferences } from '@kit.ArkData';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';
import {
  DeviceSnapshot, BridgeEnvelope, PerfPolicy, SpriteStat, RecentProject,
  okEnvelope, errEnvelope,
  BRIDGE_ERR_UNKNOWN_METHOD, BRIDGE_ERR_BAD_ARGS, BRIDGE_ERR_IO,
  BRIDGE_ERR_PERMISSION, BRIDGE_ERR_OFFLINE, BRIDGE_CHUNK_LIMIT
} from '../common/Constants';
import { PerformanceManager } from '../common/PerformanceManager';
import { WindowBus } from '../common/WindowBus';
import { CollabServer, CollabStartOptions, CollabCallbacks, getLanIPv4 } from '../collab/CollabServer';
import { scanLanRooms, DiscoveredRoom } from '../collab/CollabDiscovery';
import { PhonePageServer, PhoneLinkInfo } from '../phone/PhonePageServer';
import { AiHttpProxy, AiHttpProxyArgs, AiHttpProxyResult } from '../ai/AiHttpProxy';
import { StageFrameStore, StageFramePayload } from '../common/StageFrameStore';
import { CollabClient, CollabJoinOptions, CollabClientCallbacks } from '../collab/CollabClient';
import {
  HandoffManager, HandoffSessionInfo
} from '../handoff/HandoffManager';
import {
  NearShareManager, NearShareKind, NearShareStatus
} from '../share/NearShareManager';

const PREF_STORE: string = 'neowarp_native';
const PREF_RECENT: string = 'recent_projects';
const PREF_THEME: string = 'ui_theme';
// AI 模型配置跨窗口共享：各子页面是独立 ArkWeb，localStorage 不互通，
// 统一落在原生 preferences，避免「设置里配好了模型，AI 里列表为空」。
const PREF_AI_MODELS: string = 'ai_model_configs';
const PREF_AI_WORKFLOW_DOCS: string = 'ai_workflow_docs_dir';
const PREF_AI_WORKFLOW: string = 'ai_workflow_mode';
const PROJECT_DIR: string = 'projects';
// 项目分析缓存目录：编辑器把 projectJSON 分片写入，分析窗口经 HTTP 端点读取，
// 绕开跨窗口 RPC 与 javaScriptProxy 的 2MB 限制（大项目 projectJSON 可达数 MB）。
const ANALYSIS_DIR: string = 'analysis-cache';
const ANALYSIS_FILE: string = 'current-project.json';
const ASSET_DIR: string = 'assets';

interface SaveProjectArgs { name: string; data: string; }
interface SaveAsArgs { name: string; data: string; }

interface SaveSessionArgs {
  session: string;
}

interface SaveChunkWriteArgs {
  session: string;
  offset: number;
  data: string;
}

interface SaveCommitArgs {
  session: string;
  name: string;
  uri: string;
}
interface CacheSendFileArgs { name: string; data: string; }
interface ReadAssetArgs { name: string; }
/** 项目分析缓存分片写入：data 为 base64，offset 为文件内字节偏移 */
interface AnalysisChunkArgs { offset: number; data: string; }
interface WriteAssetArgs { name: string; data: string; }
interface HashArgs { data: string; }
interface ThemeSetArgs { theme: string; }
interface WindowOpenArgs { key: string; title: string; url: string; width: number; height: number; }
interface WindowKeyArgs { key: string; }
interface WindowTitleArgs { key: string; title: string; }
interface FullscreenArgs { enabled: boolean; }
interface PerfProfileArgs { tier: number; }
interface VisibilityArgs { visible: boolean; }
interface SpriteStatsArgs { sprites: SpriteStat[]; }
interface PermissionArgs { name: string; }
interface BusPublishArgs { data: string; }
interface AiTaskRunningArgs { running: boolean; }
interface OpenExternalArgs { url: string; }
interface TopColorArgs { key: string; color: string; }
interface HandoffOpenArgs { name: string; kind: string; }
interface CollabHostArgs { password: string; port: number; permissions: string; hostName: string; hostAvatar: string; }
interface CollabJoinArgs { ip: string; port: number; password: string; nickname: string; avatar: string; }
interface CollabPushArgs { project: string; target: string; }
interface CollabChatArgs { text: string; }
interface CollabDiscoverArgs { port: number; }
interface NearShareEnableArgs { kind: string; }
interface NearShareSelectArgs { name: string; }
interface HandoffSessionArgs { mode: string; filePath: string; }
interface HandoffSendArgs { filePath: string; fileName: string; kind: string; }
interface HandoffCancelArgs { cancelled: boolean; }
interface AiWorkflowDocArgs { folder: string; file: string; content: string; }
interface AiExportJsonlArgs { defaultName: string; contentBase64: string; }
interface AiWorkflowSettingsArgs { workflow: string; docsDir: string; }
interface AiPhoneSyncPushArgs { kind?: string; data?: Object; }
interface AiPhoneSetMaxClientsArgs { max?: number; }

interface AiPhoneCommandResultArgs { id?: number; ok?: boolean; error?: string; }

/** 由 UI 层实现的窗口/设备宿主能力，避免服务层反向依赖 ArkUI 组件 */
export interface WindowHost {
  openWindow: (key: string, title: string, url: string, width: number, height: number) => void;
  closeWindow: (key: string) => void;
  focusWindow: (key: string) => void;
  setTitle: (key: string, title: string) => void;
  setFullscreen: (enabled: boolean) => void;
  hasWindow: (key: string) => boolean;
  publish: (data: string) => void;
  requestPermissions: (names: string[]) => Promise<boolean>;
  currentSnapshot: () => DeviceSnapshot;
  openExternal: (url: string) => Promise<boolean>;
  setTopColor: (key: string, color: string) => void;
  isAiAlive: () => boolean;
  isAiTaskRunning: () => boolean;
  setAiTaskRunning: (running: boolean) => void;
}

export class NativeServices {
  private context: common.UIAbilityContext;
  private perf: PerformanceManager;
  private host: WindowHost | null = null;
  private sandbox: string = '';
  private collabServer: CollabServer | null = null;
  private collabClient: CollabClient | null = null;
  private collabIsHost: boolean = false;
  // 会话代次与事件序号：代次隔离异步回调/延迟补投（防旧会话污染新会话），序号供 Web 去重防重复应用
  private collabEpoch: number = 0;
  private collabEventSeq: number = 0;
  private collabBaselineEvent: string = '';
  private collabBaselineData: Record<string, Object> | null = null;
  private collabPendingUpdate: Record<string, Object> | null = null;
  private collabPendingRequests: Record<string, Object>[] = [];
  private collabLastJoined: Record<string, Object> | null = null;

  constructor(context: common.UIAbilityContext, perf: PerformanceManager) {
    this.context = context;
    this.perf = perf;
    this.sandbox = context.filesDir;
  }

  attachHost(host: WindowHost): void {
    this.host = host;
    // 接续接收文件后自动打开编辑器的通道（与 window.open 同一条真实窗口管线）
    const handoff = HandoffManager.get();
    handoff.openHost = (key: string, title: string, url: string,
                        w: number, h: number): void => {
      host.openWindow(key, title, url, w, h);
    };
  }

  /** 启动期建目录，避免首次保存时才创建造成卡顿 */
  async initialize(): Promise<void> {
    this.ensureDir(this.sandbox + '/' + PROJECT_DIR);
    this.ensureDir(this.sandbox + '/' + ASSET_DIR);
  }

  /** 唯一入口：显式分派表 */
  async dispatch(key: string, argsJson: string): Promise<BridgeEnvelope> {
    // 协作工程同步（sb3 整包 / 大 JSON）与跨窗口 RPC 镜像（bus.publish，SOLO 打开/保存
    // 工程会携带整份 sb3 base64）不设 2MB 上限，与接续一样不限制项目大小
    const isUnboundedPayload: boolean =
      key === 'collab.pushProject' || key === 'collab.sendProject' || key === 'bus.publish';
    if (!isUnboundedPayload && argsJson.length > BRIDGE_CHUNK_LIMIT) {
      return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'payload exceeds 2MB chunk limit');
    }
    switch (key) {
      case 'fs.openProject': return await this.openProject();
      case 'fs.saveProject': return await this.saveProject(this.parse<SaveProjectArgs>(argsJson));
      case 'fs.saveAs': return await this.saveAs(this.parse<SaveAsArgs>(argsJson));
      case 'fs.pickSaveUri': return await this.pickSaveUri(this.parse<SaveCommitArgs>(argsJson));
      case 'fs.saveChunkBegin': return this.saveChunkBegin(this.parse<SaveSessionArgs>(argsJson));
      case 'fs.saveChunkWrite': return this.saveChunkWrite(this.parse<SaveChunkWriteArgs>(argsJson));
      case 'fs.saveCommit': return await this.saveCommit(this.parse<SaveCommitArgs>(argsJson));
      case 'fs.saveChunkAbort': return this.saveChunkAbort(this.parse<SaveSessionArgs>(argsJson));
      case 'fs.listRecent': return await this.listRecent();
      case 'fs.deleteRecent': return await this.deleteRecent(this.parse<WindowKeyArgs>(argsJson));
      case 'fs.readAsset': return await this.readAsset(this.parse<ReadAssetArgs>(argsJson));
      case 'fs.writeAsset': return await this.writeAsset(this.parse<WriteAssetArgs>(argsJson));
      case 'fs.cacheSendFile': return await this.cacheSendFile(this.parse<CacheSendFileArgs>(argsJson));
      case 'crypto.hash': return await this.hash(this.parse<HashArgs>(argsJson));
      case 'crypto.encrypt': return errEnvelope(BRIDGE_ERR_UNKNOWN_METHOD, 'encrypt is handled by Web packager');
      case 'crypto.decrypt': return errEnvelope(BRIDGE_ERR_UNKNOWN_METHOD, 'decrypt is handled by Web packager');
      case 'system.getStats': return this.systemStats();
      case 'system.getMemoryInfo': return this.memoryInfo();
      case 'system.reportSpriteStats': return this.reportSpriteStats(this.parse<SpriteStatsArgs>(argsJson));
      case 'theme.get': return await this.getTheme();
      case 'theme.set': return await this.setTheme(this.parse<ThemeSetArgs>(argsJson));
      case 'ai.getModelConfigs': return await this.getAiModelConfigs();
      case 'ai.saveModelConfigs': return await this.saveAiModelConfigs(argsJson);
      case 'analysis.begin': return this.analysisBegin();
      case 'analysis.writeChunk': return await this.analysisWriteChunk(this.parse<AnalysisChunkArgs>(argsJson));
      case 'theme.applyColorMode': return this.applyColorMode(this.parse<ThemeSetArgs>(argsJson));
      case 'theme.getSystemColor': return this.getSystemColor();
      case 'window.open': return this.windowOpen(this.parse<WindowOpenArgs>(argsJson));
      case 'window.close': return this.windowClose(this.parse<WindowKeyArgs>(argsJson));
      case 'window.focus': return this.windowFocus(this.parse<WindowKeyArgs>(argsJson));
      case 'window.setTitle': return this.windowSetTitle(this.parse<WindowTitleArgs>(argsJson));
      case 'window.fullscreen': return this.windowFullscreen(this.parse<FullscreenArgs>(argsJson));
      case 'window.has': return this.windowHas(this.parse<WindowKeyArgs>(argsJson));
      case 'window.aiAlive': return this.windowAiAlive();
      case 'window.aiTaskRunning': return this.windowSetAiTaskRunning(this.parse<AiTaskRunningArgs>(argsJson));
      case 'window.topColor': return this.windowTopColor(this.parse<TopColorArgs>(argsJson));
      case 'bus.publish': return this.busPublish(this.parse<BusPublishArgs>(argsJson));
      case 'collab.startHost': return await this.collabStartHost(this.parse<CollabHostArgs>(argsJson));
      case 'collab.endHost': return this.collabEnd();
      case 'collab.getInfo': return this.collabGetInfo();
      case 'collab.getMembers': return this.collabGetMembers();
      case 'collab.getOnlineCount': return this.collabGetOnlineCount();
      case 'collab.pushProject': return await this.collabPushProject(this.parse<CollabPushArgs>(argsJson));
      case 'collab.sendChat': return this.collabSendChat(this.parse<CollabChatArgs>(argsJson));
      case 'collab.isRunning': return this.collabIsRunning();
      case 'collab.join': return await this.collabJoin(this.parse<CollabJoinArgs>(argsJson));
      case 'collab.leave': return this.collabLeave();
      case 'collab.sendProject': return await this.collabSendProject(this.parse<CollabPushArgs>(argsJson));
      case 'collab.editorSubscribed': return this.collabEditorSubscribed();
      case 'collab.getSession': return this.collabGetSession();
      case 'collab.getLocalIP': return await this.collabGetLocalIP();
      case 'collab.discover': return await this.collabDiscover(this.parse<CollabDiscoverArgs>(argsJson));
      case 'handoff.startSession': return await this.handoffStartSession(this.parse<HandoffSessionArgs>(argsJson));
      case 'handoff.stopSession': return await this.handoffStopSession();
      case 'handoff.restartSession': return await this.handoffRestartSession();
      case 'handoff.info': return this.handoffInfo();
      case 'handoff.editorSend': return this.handoffEditorSend();
      case 'handoff.editorHandoff': return await this.handoffEditorHandoff();
      case 'handoff.scanAndSend': return await this.handoffScanAndSend(this.parse<HandoffSendArgs>(argsJson));
      case 'handoff.scanAndReceive': return await this.handoffScanAndReceive();
      case 'handoff.cancelClient': return this.handoffCancelClient(this.parse<HandoffCancelArgs>(argsJson));
      case 'handoff.listReceived': return this.handoffListReceived();
      case 'handoff.openReceived': return this.handoffOpenReceived(this.parse<HandoffOpenArgs>(argsJson));
      case 'handoff.listSendCandidates': return this.handoffListSendCandidates();
      case 'handoff.pendingOpen': return this.handoffPendingOpen();
      // 鸿蒙专属：碰一碰快速分享 / 隔空传送（Share Kit），独立于接续会话
      case 'nearshare.status': return this.nearShareStatus();
      case 'nearshare.listFiles': return this.nearShareListFiles();
      case 'nearshare.enable': return this.nearShareEnable(this.parse<NearShareEnableArgs>(argsJson));
      case 'nearshare.disable': return this.nearShareDisable();
      case 'nearshare.select': return this.nearShareSelect(this.parse<NearShareSelectArgs>(argsJson));
      case 'ai.pickWorkflowDocsDir': return await this.aiPickWorkflowDocsDir();
      case 'ai.saveWorkflowDoc': return await this.aiSaveWorkflowDoc(this.parse<AiWorkflowDocArgs>(argsJson));
      case 'ai.exportConversationJsonl': return await this.aiExportConversationJsonl(this.parse<AiExportJsonlArgs>(argsJson));
      case 'ai.phonePageServer': return await this.aiPhonePageServer();
      case 'ai.phoneSyncPush': return this.aiPhoneSyncPush(this.parse<AiPhoneSyncPushArgs>(argsJson));
      case 'ai.phoneSetMaxClients': return this.aiPhoneSetMaxClients(this.parse<AiPhoneSetMaxClientsArgs>(argsJson));
      case 'ai.phonePendingCommands': return okEnvelope(PhonePageServer.get().pollPendingCommands());
      case 'ai.phoneCommandResult':
        return this.aiPhoneCommandResult(this.parse<AiPhoneCommandResultArgs>(argsJson));
      case 'ai.httpProxy': return await this.aiHttpProxy(this.parse<AiHttpProxyArgs>(argsJson));
      case 'stage.frameSubmit': return this.stageFrameSubmit(this.parse<StageFramePayload>(argsJson));
      case 'ai.getWorkflowSettings': return await this.aiGetWorkflowSettings();
      case 'ai.saveWorkflowSettings': return await this.aiSaveWorkflowSettings(this.parse<AiWorkflowSettingsArgs>(argsJson));
      case 'system.openExternal': return await this.openExternal(this.parse<OpenExternalArgs>(argsJson));
      case 'media.enumerateDevices': return this.enumerateMediaDevices();
      case 'media.requestPermission': return await this.requestMediaPermission(this.parse<PermissionArgs>(argsJson));
      case 'perf.setProfile': return this.setProfile(this.parse<PerfProfileArgs>(argsJson));
      case 'perf.getMetrics': return this.getMetrics();
      case 'perf.notifyVisibility': return this.notifyVisibility(this.parse<VisibilityArgs>(argsJson));
      case 'package.html': return this.packageTarget('html');
      case 'package.zip': return this.packageTarget('zip');
      case 'distributed.discover': return this.distributedDiscover();
      case 'distributed.send': return errEnvelope(BRIDGE_ERR_OFFLINE, 'public network is disabled; use system distributed channel');
      case 'device.getProfile': return this.deviceProfile();
      case 'device.onFoldChange': return this.deviceProfile();
      default: return errEnvelope(BRIDGE_ERR_UNKNOWN_METHOD, 'unknown native method: ' + key);
    }
  }

  /** VM 事件总线：由 Web 层推送角色统计，供 task-manager 使用 */
  updateSpriteStats(sprites: SpriteStat[]): void {
    this.perf.updateSpriteStats(sprites);
  }

  // ── fs ────────────────────────────────────────────────────────────────

  private async openProject(): Promise<BridgeEnvelope> {
    try {
      const options = new picker.DocumentSelectOptions();
      options.maxSelectNumber = 1;
      options.fileSuffixFilters = ['.sb3', '.sb2', '.sb', '.np1', '.npnp', '.viewsb3'];
      const viewPicker = new picker.DocumentViewPicker(this.context);
      const uris: string[] = await viewPicker.select(options);
      if (uris.length === 0) {
        return okEnvelope('{"cancelled":true}');
      }
      const uri: string = uris[0];
      const file = fs.openSync(uri, fs.OpenMode.READ_ONLY);
      const stat = fs.statSync(file.fd);
      const buffer = new ArrayBuffer(stat.size);
      fs.readSync(file.fd, buffer);
      fs.closeSync(file);
      const encoded: string = this.toBase64(new Uint8Array(buffer));
      await this.pushRecent(this.fileName(uri), uri);
      return okEnvelope(JSON.stringify({ name: this.fileName(uri), uri: uri, data: encoded }));
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'open project failed');
    }
  }

  private async saveProject(args: SaveProjectArgs): Promise<BridgeEnvelope> {
    if (!args.name || args.data === undefined) {
      return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'name/data required');
    }
    const dest: string = this.sandbox + '/' + PROJECT_DIR + '/' + args.name;
    const result: BridgeEnvelope = await this.atomicWrite(dest, args.data);
    if (result.ok) {
      // 接续：记录最近保存的项目，供编辑器「更多 → 接续」发送
      HandoffManager.get().currentFilePath = dest;
    }
    return result;
  }

  private async saveAs(args: SaveAsArgs): Promise<BridgeEnvelope> {
    if (!args.name || args.data === undefined) {
      return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'name/data required');
    }
    try {
      const options = new picker.DocumentSaveOptions();
      options.newFileNames = [args.name];
      const viewPicker = new picker.DocumentViewPicker(this.context);
      const uris: string[] = await viewPicker.save(options);
      const uri: string = uris.length > 0 ? uris[0] : '';
      if (uri.length === 0) {
        return okEnvelope('{"cancelled":true}');
      }
      const result = await this.atomicWrite(uri, args.data);
      if (result.ok) {
        await this.pushRecent(this.fileName(uri), uri);
        // 接续：同步一份沙箱副本（用户目录 uri 服务器读不了），
        // 「更多 → 接续」据此发送最近保存的项目
        try {
          const bytes: Uint8Array = this.fromBase64(args.data);
          const copyPath: string = this.sandbox + '/' + PROJECT_DIR + '/' + args.name;
          const file = fs.openSync(copyPath,
            fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
          fs.writeSync(file.fd, bytes.buffer as ArrayBuffer);
          fs.closeSync(file);
          HandoffManager.get().currentFilePath = copyPath;
        } catch (_copyErr) { /* 副本失败不影响保存本身 */ }
      }
      return result;
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'save as failed');
    }
  }
/*
  * 临时文件 + rename，保证断电/崩溃不会留下写一半的项目。
 * 注意：DocumentViewPicker 返回的 file://docs 授权 URI 只允许写该精确 URI，
 * 绝不可拼 .tmp 另建文件或 renameSync 到 URI——URI 直接打开写入。 */
  private async atomicWrite(dest: string, data: string): Promise<BridgeEnvelope> {
    const isUri: boolean = dest.indexOf('://') >= 0;
    const target: string = isUri ? dest : dest + '.tmp';
    try {
      const bytes: Uint8Array = this.fromBase64(data);
      const exact: ArrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const file = fs.openSync(target, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      fs.writeSync(file.fd, exact);
      fs.fsyncSync(file.fd);
      fs.closeSync(file);
      if (!isUri) fs.renameSync(target, dest);
      return okEnvelope(JSON.stringify({ path: dest, size: bytes.length }));
    } catch (_e) {
      if (!isUri) { try { fs.unlinkSync(target); } catch (_ignored) { /* 忽略 */ } }
      return errEnvelope(BRIDGE_ERR_IO, isUri ? 'write to uri failed' : 'atomic write failed');
    }
  }

  /* ===================== 大项目分块保存（绕开 2MB 桥参数限制） ===================== */

  private safeProjectName(name: string): string {
    let base: string = (name || 'project.sb3').trim();
    const slash: number = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
    if (slash >= 0) base = base.substring(slash + 1);
    base = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
    if (!base || base === '.' || base === '..') base = 'project.sb3';
    return base.substring(0, 120);
  }

  private saveSessionSuffix(session: string): string {
    const s: string = (session || 'default').replace(/[^a-zA-Z0-9_-]/g, '').substring(0, 32);
    return s.length > 0 ? s : 'default';
  }

  private saveStagingPath(session: string): string {
    return `${this.sandbox}/${PROJECT_DIR}/.save-${this.saveSessionSuffix(session)}.part`;
  }

  /** 另存为立即弹系统保存框，返回用户授权的 URI（用户取消返回 cancelled:true） */
  private async pickSaveUri(args: SaveCommitArgs): Promise<BridgeEnvelope> {
    try {
      const safeName: string = this.safeProjectName(args.name);
      const options = new picker.DocumentSaveOptions();
      options.newFileNames = [safeName];
      const viewPicker = new picker.DocumentViewPicker(this.context);
      const uris: string[] = await viewPicker.save(options);
      const uri: string = uris && uris.length > 0 ? uris[0] : '';
      if (uri.length === 0) return okEnvelope('{"cancelled":true}');
      let displayName: string = this.fileName(uri);
      try { displayName = decodeURIComponent(displayName); } catch (_e) { /* 保留 */ }
      if (!displayName || displayName.indexOf('.') < 0) displayName = safeName;
      return okEnvelope(JSON.stringify({ cancelled: false, uri: uri, name: displayName }));
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'open save picker failed');
    }
  }

  private saveChunkBegin(args: SaveSessionArgs): BridgeEnvelope {
    try {
      this.ensureDir(this.sandbox + '/' + PROJECT_DIR);
      const path: string = this.saveStagingPath(args.session);
      const file = fs.openSync(path, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      fs.closeSync(file);
      return okEnvelope('{"begun":true}');
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'save chunk begin failed');
    }
  }

  private saveChunkWrite(args: SaveChunkWriteArgs): BridgeEnvelope {
    if (!args || typeof args.data !== 'string' || typeof args.offset !== 'number' || args.offset < 0) {
      return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'offset/data required');
    }
    try {
      const path: string = this.saveStagingPath(args.session);
      const bytes: Uint8Array = this.fromBase64(args.data);
      if (bytes.byteLength === 0) return okEnvelope('{"written":0}');
      const exact: ArrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const file = fs.openSync(path, fs.OpenMode.READ_WRITE);
      try {
        // WriteOptions.offset 是文件内写入位置；分片按 Web 端指定 offset 精确落位
        let written: number = 0;
        while (written < exact.byteLength) {
          const view: ArrayBuffer = written === 0 ? exact : exact.slice(written);
          const n: number = fs.writeSync(file.fd, view, { offset: args.offset + written, length: exact.byteLength - written });
          if (n <= 0) break;
          written += n;
        }
        if (written !== exact.byteLength) {
          return errEnvelope(BRIDGE_ERR_IO, 'short write to staging');
        }
      } finally {
        fs.closeSync(file);
      }
      return okEnvelope(JSON.stringify({ written: exact.byteLength }));
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'save chunk write failed');
    }
  }

  /** 把暂存文件流式拷贝到目标 fd（4MB 分块顺序读、顺序写） */
  private copyStagingToFd(stagingPath: string, destFd: number, size: number): void {
    const src = fs.openSync(stagingPath, fs.OpenMode.READ_ONLY);
    try {
      const chunk: number = 1024 * 1024;
      let copied: number = 0;
      while (copied < size) {
        const want: number = Math.min(chunk, size - copied);
        const buf: ArrayBuffer = new ArrayBuffer(want);
        // 不传 offset：顺序读，数据写入 buf 索引 0
        const n: number = fs.readSync(src.fd, buf, { length: want });
        if (n <= 0) break;
        const payload: ArrayBuffer = n === want ? buf : buf.slice(0, n);
        fs.writeSync(destFd, payload); // 顺序写，文件指针自动推进 n 字节
        copied += n;
      }
      if (copied !== size) throw new Error('incomplete copy');
    } finally {
      try { fs.closeSync(src); } catch (_e) { /* 忽略 */ }
    }
  }

  private async saveCommit(args: SaveCommitArgs): Promise<BridgeEnvelope> {
    const staging: string = this.saveStagingPath(args.session);
    try {
      if (!fs.accessSync(staging)) return errEnvelope(BRIDGE_ERR_IO, 'staging file missing');
      const total: number = fs.statSync(staging).size;
      const safeName: string = this.safeProjectName(args.name);
      const copyDir: string = this.sandbox + '/' + PROJECT_DIR;
      this.ensureDir(copyDir);
      const copyPath: string = `${copyDir}/${safeName}`;

      if (args.uri && args.uri.length > 0) {
        // 另存为到用户选择的 URI：直接写授权 URI（TRUNC），绝不拼 .tmp
        const destFile = fs.openSync(args.uri, fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC);
        try {
          this.copyStagingToFd(staging, destFile.fd, total);
          fs.fsyncSync(destFile.fd);
        } finally {
          try { fs.closeSync(destFile); } catch (_e) { /* 忽略 */ }
        }
        // 同步一份沙箱副本供「接续」服务器读取（服务器无法读 file://docs URI）
        try {
          const tmpCopy: string = copyPath + '.savetmp';
          fs.copyFileSync(staging, tmpCopy);
          fs.renameSync(tmpCopy, copyPath);
          HandoffManager.get().currentFilePath = copyPath;
        } catch (_c) { /* 副本失败不影响用户已保存文件 */ }
        try { fs.unlinkSync(staging); } catch (_e) { /* 忽略 */ }
        await this.pushRecent(safeName, args.uri);
        return okEnvelope(JSON.stringify({ path: args.uri, name: safeName, size: total }));
      }

      // 普通保存（内部沙箱）：原子 rename 覆盖同名项目，保证「接续」可发最新内容
      fs.renameSync(staging, copyPath);
      HandoffManager.get().currentFilePath = copyPath;
      await this.pushRecent(safeName, copyPath);
      return okEnvelope(JSON.stringify({ path: copyPath, name: safeName, size: total }));
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'save commit failed');
    }
  }

  private saveChunkAbort(args: SaveSessionArgs): BridgeEnvelope {
    try {
      const path: string = this.saveStagingPath(args.session);
      if (fs.accessSync(path)) fs.unlinkSync(path);
    } catch (_e) { /* 忽略 */ }
    return okEnvelope('{"aborted":true}');
  }

  private async listRecent(): Promise<BridgeEnvelope> {
    try {
      const store = await preferences.getPreferences(this.context, PREF_STORE);
      const raw: string = await store.get(PREF_RECENT, '[]') as string;
      const items: RecentProject[] = JSON.parse(raw) as RecentProject[];
      return okEnvelope(JSON.stringify(items));
    } catch (_e) {
      return okEnvelope('[]');
    }
  }

  private async deleteRecent(args: WindowKeyArgs): Promise<BridgeEnvelope> {
    try {
      const store = await preferences.getPreferences(this.context, PREF_STORE);
      const raw: string = await store.get(PREF_RECENT, '[]') as string;
      const items: RecentProject[] = JSON.parse(raw) as RecentProject[];
      const kept: RecentProject[] = items.filter((item) => item.path !== args.key);
      await store.put(PREF_RECENT, JSON.stringify(kept));
      await store.flush();
      return okEnvelope('{"deleted":true}');
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'delete recent failed');
    }
  }

  private async pushRecent(name: string, path: string): Promise<void> {
    try {
      const store = await preferences.getPreferences(this.context, PREF_STORE);
      const raw: string = await store.get(PREF_RECENT, '[]') as string;
      const items: RecentProject[] = JSON.parse(raw) as RecentProject[];
      const kept: RecentProject[] = items.filter((item) => item.path !== path);
      kept.unshift({ path: path, name: name, modifiedAt: Date.now() });
      await store.put(PREF_RECENT, JSON.stringify(kept.slice(0, 20)));
      await store.flush();
    } catch (_e) { /* 最近列表是非关键路径，失败不影响主流程 */ }
  }

/**
  *
 * 扩展编辑器「接续」发送候选同步。
 * 扩展编辑器保存 .js 走浏览器 File System Access polyfill（vfs/用户目录，
 * 不经过 fs.saveProject/saveAs），原生 currentFilePath 与 projects 目录都拿不到它，
 * 导致点「发送到手机」时 listSendCandidates 为空、反复提示"请先保存"。
 * 这里在扩展编辑器每次保存成功后调用，把内容同步一份到沙箱 projects 目录并置为
 * currentFilePath，使接续总是能立即找到刚编辑的扩展文件。
 */
  private async cacheSendFile(args: CacheSendFileArgs): Promise<BridgeEnvelope> {
    if (!args.name || args.data === undefined) {
      return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'name/data required');
    }
    // 只接受 .js/.sb3 等可发送扩展名，且过滤路径穿越
    let name: string = args.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
    if (!/\.(js|sb3|sb2|sb|np1|npnp|viewsb3)$/i.test(name)) {
      name += '.js';
    }
    const dest: string = this.sandbox + '/' + PROJECT_DIR + '/' + name;
    const result: BridgeEnvelope = await this.atomicWrite(dest, args.data);
    if (result.ok) {
      HandoffManager.get().currentFilePath = dest;
    }
    return result;
  }

  private async readAsset(args: ReadAssetArgs): Promise<BridgeEnvelope> {
    if (!args.name || args.name.indexOf('..') >= 0) return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'invalid asset name');
    const path: string = this.sandbox + '/' + ASSET_DIR + '/' + args.name;
    try {
      const file = fs.openSync(path, fs.OpenMode.READ_ONLY);
      const stat = fs.statSync(file.fd);
      const buffer = new ArrayBuffer(stat.size);
      fs.readSync(file.fd, buffer);
      fs.closeSync(file);
      return okEnvelope(JSON.stringify({ data: this.toBase64(new Uint8Array(buffer)) }));
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'asset not found: ' + args.name);
    }
  }

  private async writeAsset(args: WriteAssetArgs): Promise<BridgeEnvelope> {
    if (!args.name || args.name.indexOf('..') >= 0 || args.name.startsWith('/')) {
      return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'invalid asset name');
    }
    // SOLO 工程持久化用子目录分块存放：写入前确保父目录存在（原子写不建目录）
    const dir: string = this.sandbox + '/' + ASSET_DIR;
    const slash: number = args.name.lastIndexOf('/');
    if (slash > 0) {
      const parent: string = dir + '/' + args.name.substring(0, slash);
      try {
        fs.mkdirSync(parent, true);
      } catch (_e) {
        // 已存在或并发创建：忽略
      }
    }
    return await this.atomicWrite(dir + '/' + args.name, args.data);
  }

  // ── crypto / system / theme ──────────────────────────────────────────

  private async hash(args: HashArgs): Promise<BridgeEnvelope> {
    try {
      const encoder = new util.TextEncoder();
      const bytes: Uint8Array = encoder.encodeInto(args.data);
      const md = cryptoFramework.createMd('SHA256');
      await md.update({ data: bytes });
      const digest = await md.digest();
      return okEnvelope(JSON.stringify({ hex: this.toHex(digest.data) }));
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'hash failed');
    }
  }

  private systemStats(): BridgeEnvelope {
    // sample 本身即返回 { system, sprites }，sprites 来自编辑器 VM 定时推送的缓存，
    // 供独立子窗口（任务管理器）直连读取，避免跨窗口 RPC 竞态导致「获取角色数据中」一直转圈。
    const sample = this.perf.sample();
    return okEnvelope(JSON.stringify(sample));
  }

  /** 编辑器 VM 定时推送角色统计到原生缓存（任务管理器直连回退源） */
  private reportSpriteStats(args: SpriteStatsArgs): BridgeEnvelope {
    if (args === undefined || args.sprites === undefined) {
      return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'sprites required');
    }
    this.perf.updateSpriteStats(args.sprites || []);
    return okEnvelope('{"saved":true}');
  }

  private memoryInfo(): BridgeEnvelope {
    const stats = this.perf.sample();
    return okEnvelope(JSON.stringify({
      usedMB: stats.system.memoryUsedMB,
      totalMB: stats.system.memoryTotalMB,
      cacheLimitMB: this.perf.cacheLimitMB()
    }));
  }

/**
  *
 * AI 模型配置：应用级共享存储。
 * 各 ArkWeb 子窗口（设置页 / AI 助手 / 扩展编辑器）localStorage 互相隔离，
 * 因此统一存原生 preferences，任何窗口读到的都是同一份。
 * 数据形状与 Web 侧 storage.getAiModelConfigs 保持一致：
 * {configs, activeId, initialized, imageConfigs}。
 */
  private async getAiModelConfigs(): Promise<BridgeEnvelope> {
    const fallback: string =
      JSON.stringify({ configs: [], activeId: null, initialized: true, imageConfigs: [] });
    try {
      const store = await preferences.getPreferences(this.context, PREF_STORE);
      const raw: string = await store.get(PREF_AI_MODELS, fallback) as string;
      if (!raw || raw.length === 0) return okEnvelope(fallback);
      // 校验是否为合法 JSON 且含 configs 数组，避免脏数据让 AI 列表解析失败
      const parsed: Record<string, Object> = JSON.parse(raw) as Record<string, Object>;
      if (!Array.isArray(parsed['configs'])) return okEnvelope(fallback);
      return okEnvelope(raw);
    } catch (_e) {
      return okEnvelope(fallback);
    }
  }

  private async saveAiModelConfigs(argsJson: string): Promise<BridgeEnvelope> {
    try {
      const payload: Record<string, Object> = this.parse<Record<string, Object>>(argsJson);
      const store = await preferences.getPreferences(this.context, PREF_STORE);
      // 上游语义：configs / activeId / imageConfigs 三个字段缺省时沿用现有值，
      // 避免「图片编辑器只传 {activeId} 或 {imageConfigs}」这类局部调用把其余配置清空
      let configs: Object[] = [];
      let activeId: string | null = null;
      let imageConfigs: Object[] = [];
      const raw: string = await store.get(PREF_AI_MODELS, '') as string;
      if (raw && raw.length > 0) {
        try {
          const cur: Record<string, Object> = JSON.parse(raw) as Record<string, Object>;
          if (Array.isArray(cur['configs'])) configs = cur['configs'] as Object[];
          if (typeof cur['activeId'] === 'string') activeId = cur['activeId'] as string;
          if (Array.isArray(cur['imageConfigs'])) imageConfigs = cur['imageConfigs'] as Object[];
        } catch (_e) {
          // 脏数据按空处理
        }
      }
      if (Array.isArray(payload['configs'])) configs = payload['configs'] as Object[];
      if (typeof payload['activeId'] === 'string') {
        const v: string = payload['activeId'] as string;
        activeId = v.length > 0 ? v : null;
      }
      if (Array.isArray(payload['imageConfigs'])) imageConfigs = payload['imageConfigs'] as Object[];
      const result: string = JSON.stringify({
        configs: configs,
        activeId: activeId,
        initialized: true,
        imageConfigs: imageConfigs
      });
      await store.put(PREF_AI_MODELS, result);
      await store.flush();
      return okEnvelope(result);
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'save ai model configs failed');
    }
  }

  private async getTheme(): Promise<BridgeEnvelope> {
    try {
      const store = await preferences.getPreferences(this.context, PREF_STORE);
      const theme: string = await store.get(PREF_THEME, 'dark') as string;
      return okEnvelope(JSON.stringify({ theme: theme }));
    } catch (_e) {
      return okEnvelope('{"theme":"dark"}');
    }
  }

  private async setTheme(args: ThemeSetArgs): Promise<BridgeEnvelope> {
    if (!args.theme) return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'theme required');
    try {
      const store = await preferences.getPreferences(this.context, PREF_STORE);
      await store.put(PREF_THEME, args.theme);
      await store.flush();
      // 同步把选择应用到应用级颜色模式：light/dark 固定，system 跟随系统。
      // 这样 ArkWeb 的 prefers-color-scheme 与系统栏配色都会一致生效。
      this.applyColorModeCore(args.theme);
      return okEnvelope('{"saved":true}');
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'save theme failed');
    }
  }

/**
  *
 * 把主题选择应用到 HarmonyOS 应用级颜色模式（真正的「跟随系统」实现）。
 * - light → COLOR_MODE_LIGHT
 * - dark → COLOR_MODE_DARK
 * - system → COLOR_MODE_NOT_SET（应用跟随系统深浅色）
 * 应用色模式改变后，context.config.colorMode 会变成实际值，ArkWeb 的
 * matchMedia('(prefers-color-scheme: dark)') 也会据此返回正确结果。
 */
  private applyColorMode(args: ThemeSetArgs): BridgeEnvelope {
    if (!args.theme) return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'theme required');
    const applied: string = this.applyColorModeCore(args.theme);
    return okEnvelope(JSON.stringify({ 'applied': applied }));
  }

  private applyColorModeCore(theme: string): string {
    let mode: ConfigurationConstant.ColorMode = ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET;
    if (theme === 'light') mode = ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT;
    else if (theme === 'dark') mode = ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    try {
      this.context.getApplicationContext().setColorMode(mode);
    } catch (_e) { /* 形态不支持时由 Web 侧 matchMedia 兜底 */ }
    return theme;
  }

/**
  *
 * 读取系统当前深浅色（跟随系统时的真实值）。
 * config.colorMode 在 NOT_SET 时会反映系统当前值；若仍为 NOT_SET，
 * 回退按 light 处理，Web 侧再以 matchMedia 兜底。
 */
  private getSystemColor(): BridgeEnvelope {
    let theme: string = 'light';
    try {
      const config: Configuration = this.context.config;
      if (config !== undefined && config.colorMode !== undefined) {
        if (config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK) theme = 'dark';
        else if (config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT) theme = 'light';
      }
    } catch (_e) { /* 读取失败按 light 兜底 */ }
    return okEnvelope(JSON.stringify({ 'theme': theme }));
  }

  /** 系统配置（深浅色）变化：广播给所有窗口，让跟随系统模式实时刷新 */
  notifySystemColorChanged(config: Configuration): void {
    let theme: string = 'light';
    if (config !== undefined && config.colorMode !== undefined) {
      if (config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK) theme = 'dark';
      else if (config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT) theme = 'light';
    }
    // 只带 systemTheme，不改 tw:theme（保留用户在设置里的 system/light/dark 选择）。
    // Web 侧据此刷新 tw:system-color 缓存；仅当当前偏好为 system 时重应用主题。
    // 单层 JSON.stringify 生成 JS 对象字面量 {systemTheme:"dark"}；双层会被编码成
    // 字符串导致 Web 回调里 payload.systemTheme 恒为 undefined。
    const payload: string = JSON.stringify({ 'systemTheme': theme });
    const script: string =
      'if (window.NW && window.NW.rpc && window.NW.rpc.emit) {' +
      'window.NW.rpc.emit("desktop", "theme", ' + payload + ');' +
      '}';
    WindowBus.get().broadcast(script);
  }

  // ── window / media / perf / package / distributed ────────────────────

  private windowOpen(args: WindowOpenArgs): BridgeEnvelope {
    if (!this.host) return errEnvelope(BRIDGE_ERR_IO, 'window host not attached');
    const width: number = args.width > 0 ? args.width : 980;
    const height: number = args.height > 0 ? args.height : 700;
    this.host.openWindow(args.key, args.title, args.url, width, height);
    return okEnvelope('{"opened":true}');
  }

  private windowClose(args: WindowKeyArgs): BridgeEnvelope {
    if (!this.host) return errEnvelope(BRIDGE_ERR_IO, 'window host not attached');
    this.host.closeWindow(args.key);
    return okEnvelope('{"closed":true}');
  }

  private windowFocus(args: WindowKeyArgs): BridgeEnvelope {
    if (!this.host) return errEnvelope(BRIDGE_ERR_IO, 'window host not attached');
    this.host.focusWindow(args.key);
    return okEnvelope('{"focused":true}');
  }

  private windowSetTitle(args: WindowTitleArgs): BridgeEnvelope {
    if (!this.host) return errEnvelope(BRIDGE_ERR_IO, 'window host not attached');
    this.host.setTitle(args.key, args.title);
    return okEnvelope('{"saved":true}');
  }

  private windowFullscreen(args: FullscreenArgs): BridgeEnvelope {
    if (!this.host) return errEnvelope(BRIDGE_ERR_IO, 'window host not attached');
    this.host.setFullscreen(args.enabled);
    return okEnvelope('{"saved":true}');
  }

  private windowHas(args: WindowKeyArgs): BridgeEnvelope {
    const exists: boolean = this.host !== null && this.host.hasWindow(args.key);
    return okEnvelope(exists ? '{"exists":true}' : '{"exists":false}');
  }

/**
  *
 * AI/SOLO 手机编程二维码：启动局域网远控服务并返回本次的配对 URL。
 * urls 为 http://<局域网IP>:<端口>/ai/ai-assistant.html?pair=<配对码>，
 * 手机扫码兑换会话 Cookie 后进入与平板一致的 AI 页面（remote-bridge
 * 远程模式）；clients/maxClients 供弹层展示当前设备数。
 */
  private async aiPhonePageServer(): Promise<BridgeEnvelope> {
    if (this.context === null) {
      return okEnvelope('{"ok":false,"urls":[],"clients":0,"maxClients":0,"error":"应用上下文未就绪"}');
    }
    const link: PhoneLinkInfo = await PhonePageServer.get().startLink(this.context);
    interface PhoneLinkPayload {
      ok: boolean;
      urls: string[];
      clients: number;
      maxClients: number;
      error: string;
    }
    const payload: PhoneLinkPayload =
      { ok: link.ok, urls: link.urls, clients: link.clients, maxClients: link.maxClients, error: link.error };
    return okEnvelope(JSON.stringify(payload));
  }

  /** AI 页面 → 手机的事件推送：history 只过触发信号（大快照由原生拉取），其余直传 */
  private aiPhoneSyncPush(args: AiPhoneSyncPushArgs): BridgeEnvelope {
    const kind: string = typeof args.kind === 'string' ? args.kind : '';
    if (kind.length === 0) {
      return okEnvelope('{"ok":false}');
    }
    const dataJson: string = args.data !== undefined ? JSON.stringify(args.data) : '{}';
    PhonePageServer.get().pushEvent(kind, dataJson);
    return okEnvelope('{"ok":true}');
  }

  /** 设置扫码连接数上限（0 = 不限） */
  private aiPhoneSetMaxClients(args: AiPhoneSetMaxClientsArgs): BridgeEnvelope {
    const max: number = PhonePageServer.get().setMaxClients(args.max !== undefined && args.max > 0 ? args.max : 0);
    return okEnvelope(`{"ok":true,"maxClients":${max}}`);
  }

  /** 页面回报手机命令执行结果：失败转 toast 事件回显手机端 */
  private aiPhoneCommandResult(args: AiPhoneCommandResultArgs): BridgeEnvelope {
    PhonePageServer.get().completeCommand(args.ok !== false, typeof args.error === 'string' ? args.error : '');
    return okEnvelope('{"ok":true}');
  }

  /**
 * AI 模型管理的 HTTP 转发：设置页「获取可用模型 / 测试连接」出网用。
 * 页面源是 ArkWeb 虚拟域名，直连第三方端点会被同源策略拦截（自建/中转
 * 端点普遍不返回跨域许可）；经 Network Kit http 原生转发绕开，请求头
 * 与状态码原样透传，网络层失败的原因带回页面展示。
 */
  /**
   * 舞台帧直推原生内存（fire-and-forget）：调用方不带 requestId，
   * HarmonyBridge 不会执行 __nwBridgeResolve 回执脚本，编辑器侧零跨窗口广播。
   */
  private stageFrameSubmit(args: StageFramePayload): BridgeEnvelope {
    const jpeg: string = typeof args.jpeg === 'string' ? args.jpeg : '';
    const w: number = typeof args.w === 'number' ? args.w : 0;
    const h: number = typeof args.h === 'number' ? args.h : 0;
    const seq: number = StageFrameStore.get().submit(jpeg, w, h);
    return okEnvelope(`{"seq":${seq}}`);
  }

  private async aiHttpProxy(args: AiHttpProxyArgs): Promise<BridgeEnvelope> {
    const result: AiHttpProxyResult = await AiHttpProxy.request(args);
    return okEnvelope(JSON.stringify(result));
  }

  /** NeoWarp AI 会话是否仍在后台保持 + 是否有任务运行（编辑器「AI」按钮据此显隐） */
  private windowAiAlive(): BridgeEnvelope {
    const alive: boolean = this.host !== null && this.host.isAiAlive();
    const running: boolean = this.host !== null && this.host.isAiTaskRunning();
    return okEnvelope('{"alive":' + (alive ? 'true' : 'false') +
      ',"taskRunning":' + (running ? 'true' : 'false') + '}');
  }

  /** AI 页面上报任务运行状态：原生缓存并广播，编辑器按钮即时显隐 */
  private windowSetAiTaskRunning(args: AiTaskRunningArgs): BridgeEnvelope {
    if (this.host === null) return okEnvelope('{"saved":false}');
    this.host.setAiTaskRunning(args.running === true);
    return okEnvelope('{"saved":true}');
  }

  /** 平板返回条颜色跟随当页顶部：Web 上报实际渲染的顶部背景色 */
  private windowTopColor(args: TopColorArgs): BridgeEnvelope {
    if (this.host === null) return errEnvelope(BRIDGE_ERR_IO, 'window host not attached');
    const color: string = /^#[0-9a-fA-F]{3,8}$|^rgba?\(/.test(args.color) ? args.color : '';
    if (color.length > 0) {
      this.host.setTopColor(args.key, color);
    }
    return okEnvelope('{"saved":true}');
  }

  /** Web 侧 BroadcastChannel 消息的原生镜像：转发到所有真实窗口 */
  private busPublish(args: BusPublishArgs): BridgeEnvelope {
    const script: string =
      'if (window.NWHarmony && window.NWHarmony.onBusMessage) {' +
      'window.NWHarmony.onBusMessage(' + args.data + ');' +
      '}';
    WindowBus.get().broadcast(script);
    return okEnvelope('{"published":true}');
  }

  /* ===================== 局域网协作（复刻桌面版信令协议） ===================== */

  /** 把协作事件广播到所有 ArkWeb 窗口，Web 侧 NW.rpc.emit('collab', ...) 接收 */
  private emitCollab(event: string, data: Object): void {
    const script: string =
      'if (window.NW && window.NW.rpc && window.NW.rpc.emit) {' +
      'window.NW.rpc.emit("collab",' + JSON.stringify(event) + ',' + JSON.stringify(data) + ');' +
      '}';
    WindowBus.get().broadcast(script);
  }

  private resetCollabSyncCache(): void {
    this.collabBaselineEvent = '';
    this.collabBaselineData = null;
    this.collabPendingUpdate = null;
    this.collabPendingRequests = [];
    this.collabLastJoined = null;
  }

  private updateCollabBaselineRoster(d: Record<string, Object>): void {
    if (this.collabBaselineData === null) return;
    if (d['onlineCount'] !== undefined) this.collabBaselineData['onlineCount'] = d['onlineCount'];
    if (d['members'] !== undefined) this.collabBaselineData['members'] = d['members'];
  }

  private cacheCollabRequest(username: string): Record<string, Object> {
    const seq: number = ++this.collabEventSeq;
    const d: Record<string, Object> = { 'username': username, 'seq': seq };
    this.collabPendingRequests.push(d);
    while (this.collabPendingRequests.length > 32) {
      this.collabPendingRequests.shift();
    }
    return d;
  }

  private collabCallbacks(srv: CollabServer): CollabCallbacks {
    const self = this;
    const cb: CollabCallbacks = {
      onClientJoin: (username: string, avatar: string): void => {
        if (self.collabServer !== srv) return;
        const members: Record<string, Object>[] = srv.getMembers();
        const d: Record<string, Object> = {
          'username': username,
          'avatar': avatar,
          'onlineCount': srv.getOnlineCountTotal(),
          'members': members
        };
        self.updateCollabBaselineRoster(d);
        self.emitCollab('member-joined', d);
      },
      onClientLeave: (username: string): void => {
        if (self.collabServer !== srv) return;
        const members: Record<string, Object>[] = srv.getMembers();
        const d: Record<string, Object> = {
          'username': username,
          'onlineCount': srv.getOnlineCountTotal(),
          'members': members
        };
        self.updateCollabBaselineRoster(d);
        self.emitCollab('member-left', d);
      },
      onChatMessage: (msg: string): void => {
        if (self.collabServer !== srv) return;
        self.emitCollab('chat', JSON.parse(msg) as Record<string, Object>);
      },
      onProjectRequest: (username: string): void => {
        if (self.collabServer !== srv) return;
        const d: Record<string, Object> = self.cacheCollabRequest(username);
        self.emitCollab('project-request', d);
      },
      onProjectUpdate: (msg: string): void => {
        if (self.collabServer !== srv) return;
        const parsed: Record<string, Object> = JSON.parse(msg) as Record<string, Object>;
        const seq: number = ++self.collabEventSeq;
        const d: Record<string, Object> = {
          'project': parsed['project'] !== undefined ? parsed['project'] : '',
          'from': parsed['from'] !== undefined ? parsed['from'] : '',
          'seq': seq
        };
        self.collabPendingUpdate = d;
        self.emitCollab('project-update', d);
      },
      onProjectUpdateRejected: (username: string, reason: string, message: string, operations: string[]): void => {
        if (self.collabServer !== srv) return;
        // 通知主机会话窗口展示拒绝提示（v3 6.2）
        const d: Record<string, Object> = {
          'username': username,
          'reason': reason,
          'message': message,
          'operations': operations
        };
        self.emitCollab('permission-denied', d);
      }
    };
    return cb;
  }

  private async collabStartHost(args: CollabHostArgs): Promise<BridgeEnvelope> {
    this.collabEndInternal();
    const epoch: number = this.collabEpoch;
    const opts: CollabStartOptions = {
      password: args.password || '',
      port: args.port > 0 ? args.port : 8080,
      permissions: args.permissions || '{}',
      hostName: args.hostName || '主机',
      hostAvatar: args.hostAvatar || '🏠'
    };
    const srv = new CollabServer();
    const err: string = await srv.start(opts, this.collabCallbacks(srv));
    if (epoch !== this.collabEpoch) {
      srv.end();
      return errEnvelope(BRIDGE_ERR_IO, '协作启动已取消');
    }
    if (err.length > 0) return errEnvelope(BRIDGE_ERR_IO, err);
    this.collabServer = srv;
    this.collabIsHost = true;
    const info: Record<string, Object> = srv.getInfo();
    info['members'] = srv.getMembers();
    this.collabBaselineEvent = 'host-started';
    this.collabBaselineData = info;
    // 让编辑器窗口同步进入 host 协作状态（否则 PROJECT_CHANGED 不会触发协作同步）
    this.emitCollab('host-started', info);
    // 对齐安卓 startCollabHost：开房后立即让主机导出当前工程作为房间权威状态（不等成员加入，避免 hasAuthority=false 拒绝）
    const req: Record<string, Object> = this.cacheCollabRequest('');
    this.emitCollab('project-request', req);
    return okEnvelope(JSON.stringify(info));
  }

  private collabEnd(): BridgeEnvelope {
    this.collabEndInternal();
    // 通知本机编辑器与协作窗口退出协作状态（协议 v3 6.3/7.2：isCollaborating=false 后忽略远程更新）
    const ended: Record<string, Object> = { 'reason': 'host-ended' };
    this.emitCollab('collaboration-ended', ended);
    return okEnvelope('{"ended":true}');
  }

  private collabEndInternal(): void {
    this.collabEpoch++;
    this.resetCollabSyncCache();
    if (this.collabServer !== null) {
      this.collabServer.end();
      this.collabServer = null;
    }
    if (this.collabClient !== null) {
      this.collabClient.leave();
      this.collabClient = null;
    }
    this.collabIsHost = false;
  }

  private collabGetInfo(): BridgeEnvelope {
    if (this.collabServer !== null) return okEnvelope(JSON.stringify(this.collabServer.getInfo()));
    return okEnvelope('{"ok":false}');
  }

  private collabGetMembers(): BridgeEnvelope {
    if (this.collabServer !== null) return okEnvelope(JSON.stringify({ members: this.collabServer.getMembers() }));
    return okEnvelope('{"members":[]}');
  }

  private collabGetOnlineCount(): BridgeEnvelope {
    const n: number = this.collabServer !== null ? this.collabServer.getOnlineCountTotal()
      : (this.collabClient !== null && this.collabClient.isConnected() ? 2 : 0);
    return okEnvelope(JSON.stringify({ onlineCount: n }));
  }

  private async collabPushProject(args: CollabPushArgs): Promise<BridgeEnvelope> {
    // 路由以原生真实会话为准（Web this.mode 尚未同步时也不静默丢弃）
    if (this.collabServer !== null) {
      const err: string = await this.collabServer.broadcastProject(args.project, args.target || '');
      if (err.length > 0) return errEnvelope(BRIDGE_ERR_BAD_ARGS, err);
      return okEnvelope('{"pushed":true}');
    }
    if (this.collabClient !== null && this.collabClient.isConnected()) {
      this.collabClient.sendProject(args.project);
      return okEnvelope('{"sent":true}');
    }
    return errEnvelope(BRIDGE_ERR_IO, 'not hosting');
  }

  private collabSendChat(args: CollabChatArgs): BridgeEnvelope {
    if (this.collabServer !== null) {
      this.collabServer.broadcastChatFromHost(args.text);
      // 主机本机聊天回显（协议 5.1：发送者收到 isSelf:true；远程客户端已由广播收到 isSelf:false）
      const o = this.collabServer.getInfo();
      const hostName: string = typeof o['hostName'] === 'string' ? o['hostName'] as string : '主机';
      const hostAvatar: string = typeof o['hostAvatar'] === 'string' ? o['hostAvatar'] as string : '🏠';
      const echo: Record<string, Object> = {
        'type': 'chat', 'from': hostName, 'avatar': hostAvatar,
        'text': args.text, 'timestamp': Date.now(), 'isSelf': true
      };
      this.emitCollab('chat', echo);
      return okEnvelope('{"sent":true}');
    }
    if (this.collabClient !== null && this.collabClient.isConnected()) {
      this.collabClient.sendChat(args.text);
      return okEnvelope('{"sent":true}');
    }
    return errEnvelope(BRIDGE_ERR_IO, 'no active collaboration');
  }

  private collabIsRunning(): BridgeEnvelope {
    const hostRunning: boolean = this.collabServer !== null && this.collabServer.isRunning();
    const clientRunning: boolean = this.collabClient !== null && this.collabClient.isConnected();
    if (!hostRunning && !clientRunning) return okEnvelope('{"running":false}');
    const role: string = hostRunning ? 'host' : 'participant';
    const d: Record<string, Object> = { 'running': true, 'role': role };
    return okEnvelope(JSON.stringify(d));
  }

  private clientCallbacks(client: CollabClient, epoch: number): CollabClientCallbacks {
    const self = this;
    const cb: CollabClientCallbacks = {
      onConnected: (msg: string): void => {
        if (epoch !== self.collabEpoch || self.collabClient !== client) return;
        const d: Record<string, Object> = JSON.parse(msg) as Record<string, Object>;
        const emptyMembers: Record<string, Object>[] = [];
        const emptyPermissions: Record<string, Object> = {};
        const joined: Record<string, Object> = {
          'username': d['username'] !== undefined ? d['username'] : '',
          'avatar': d['avatar'] !== undefined ? d['avatar'] : '🙂',
          'hostName': d['hostName'] !== undefined ? d['hostName'] : '主机',
          'hostAvatar': d['hostAvatar'] !== undefined ? d['hostAvatar'] : '🏠',
          'onlineCount': d['onlineCount'] !== undefined ? d['onlineCount'] : 2,
          'members': d['members'] !== undefined ? d['members'] : emptyMembers,
          'permissions': d['permissions'] !== undefined ? d['permissions'] : emptyPermissions
        };
        self.collabLastJoined = joined;
        self.collabBaselineEvent = 'joined';
        self.collabBaselineData = joined;
        self.emitCollab('joined', joined);
      },
      onMessage: (msg: string): void => {
        if (epoch !== self.collabEpoch || self.collabClient !== client) return;
        const parsed: Record<string, Object> = JSON.parse(msg) as Record<string, Object>;
        const typeVal = parsed['type'];
        const type: string = typeof typeVal === 'string' ? typeVal as string : '';
        if (type === 'auth-result') return; // 已由 onConnected 处理
        if (type === 'project-update-rejected') {
          const d: Record<string, Object> = {
            'reason': parsed['reason'] !== undefined ? parsed['reason'] : '',
            'message': parsed['message'] !== undefined ? parsed['message'] : '项目更新被主机权限拒绝',
            'operations': parsed['operations'] !== undefined ? parsed['operations'] : []
          };
          self.emitCollab('permission-denied', d);
          return;
        }
        if (type === 'member-joined' || type === 'member-left') {
          self.updateCollabBaselineRoster(parsed);
        } else if (type === 'project-update') {
          parsed['seq'] = ++self.collabEventSeq;
          self.collabPendingUpdate = parsed;
        } else if (type === 'collaboration-ended') {
          // 服务端主动结束：CollabClient 已 dispose，清理原生引用与缓存，避免后续误按已连接客户端路由
          if (self.collabClient === client) self.collabClient = null;
          self.resetCollabSyncCache();
        }
        // 已验签的服务端消息按 type 广播各窗口（chat / member-joined / member-left / project-update / collaboration-ended）
        self.emitCollab(type.length > 0 ? type : 'server-message', parsed);
      },
      onDisconnected: (reason: string): void => {
        // 旧客户端/已切换会话的迟到断开事件不得把新会话的编辑器状态复位
        if (epoch !== self.collabEpoch || self.collabClient !== client) return;
        self.collabClient = null;
        self.resetCollabSyncCache();
        const d: Record<string, Object> = { 'reason': reason };
        self.emitCollab('left', d);
      }
    };
    return cb;
  }

  private async collabJoin(args: CollabJoinArgs): Promise<BridgeEnvelope> {
    this.collabEndInternal();
    const epoch: number = this.collabEpoch;
    const opts: CollabJoinOptions = {
      ip: args.ip,
      port: args.port > 0 ? args.port : 8080,
      password: args.password || '',
      nickname: args.nickname || '协作者',
      avatar: args.avatar || '🙂'
    };
    const client = new CollabClient();
    // 在 await join 之前就挂载引用：handleAuthResult 先 settleJoin 再同步回调 onConnected/首帧消息，
    // 若 await 后才赋值，回调期间 collabClient 仍为 null，紧随的聊天/发送会被判为未连接。
    this.collabClient = client;
    this.collabIsHost = false;
    const err: string = await client.join(opts, this.clientCallbacks(client, epoch));
    if (err.length > 0 || epoch !== this.collabEpoch || this.collabClient !== client || !client.isConnected()) {
      if (this.collabClient === client) {
        this.collabClient = null;
      }
      client.leave();
      if (err.length > 0) return errEnvelope(BRIDGE_ERR_IO, err);
      return errEnvelope(BRIDGE_ERR_IO, '连接已断开');
    }
    return okEnvelope('{"joined":true}');
  }

  private collabLeave(): BridgeEnvelope {
    this.collabEndInternal();
    // 主动退出时广播 left，让编辑器窗口复位 isCollaborating（原生主动 leave 不触发 onDisconnected）
    const d: Record<string, Object> = { 'reason': 'left' };
    this.emitCollab('left', d);
    return okEnvelope('{"left":true}');
  }

  private async collabSendProject(args: CollabPushArgs): Promise<BridgeEnvelope> {
    // 以原生真实会话路由：优先客户端会话，主机态兜底广播，不依赖 Web 层 this.mode 是否已刷新
    if (this.collabClient !== null && this.collabClient.isConnected()) {
      this.collabClient.sendProject(args.project);
      return okEnvelope('{"sent":true}');
    }
    if (this.collabServer !== null) {
      const err: string = await this.collabServer.broadcastProject(args.project, '');
      if (err.length > 0) return errEnvelope(BRIDGE_ERR_BAD_ARGS, err);
      return okEnvelope('{"pushed":true}');
    }
    return errEnvelope(BRIDGE_ERR_IO, 'not joined');
  }

/**
  *
 * 编辑器 NW.rpc 监听就绪后通知原生（对齐安卓 BridgeHub inv('collabEditorSubscribed')）：
 * 先立即补发会话基线状态（host-started / joined，含最新人数与成员列表），
 * 延迟 150ms（等编辑器 React setState 提交 isCollaborating）再补发缓存的 project-update 与 project-request。
 */
  private collabEditorSubscribed(): BridgeEnvelope {
    if (this.collabBaselineData === null || this.collabBaselineEvent.length === 0) {
      return okEnvelope('{"subscribed":true}');
    }
    const epoch: number = this.collabEpoch;
    this.emitCollab(this.collabBaselineEvent, this.collabBaselineData);
    setTimeout(() => {
      if (epoch !== this.collabEpoch) return;
      if (this.collabPendingUpdate !== null) {
        this.emitCollab('project-update', this.collabPendingUpdate);
      }
      const reqs: Record<string, Object>[] = this.collabPendingRequests.slice();
      this.collabPendingRequests = [];
      for (const r of reqs) {
        this.emitCollab('project-request', r);
      }
    }, 150);
    return okEnvelope('{"subscribed":true}');
  }

  /** 查询原生真实会话（供协作弹窗重开/恢复聊天视图） */
  private collabGetSession(): BridgeEnvelope {
    const d: Record<string, Object> = { 'running': false };
    if (this.collabServer !== null && this.collabServer.isRunning()) {
      d['running'] = true;
      d['role'] = 'host';
      d['info'] = this.collabServer.getInfo();
      d['members'] = this.collabServer.getMembers();
    } else if (this.collabClient !== null && this.collabClient.isConnected()) {
      d['running'] = true;
      d['role'] = 'participant';
      d['joined'] = this.collabLastJoined !== null ? this.collabLastJoined : new Object();
    }
    return okEnvelope(JSON.stringify(d));
  }

  /** 获取本机局域网 IP（用于主机显示邀请地址） */
  private async collabGetLocalIP(): Promise<BridgeEnvelope> {
    const ip: string = await getLanIPv4();
    const result: Record<string, Object> = { 'ip': ip };
    return okEnvelope(JSON.stringify(result));
  }

  /** 局域网发现：原生 TCP HTTP GET /discover 扫描局域网网段，按 id 去重并排除本机房间 */
  private async collabDiscover(args: CollabDiscoverArgs): Promise<BridgeEnvelope> {
    const port: number = args.port > 0 ? args.port : 8080;
    let ownId: string = '';
    if (this.collabServer !== null) {
      const info = this.collabServer.getInfo();
      if (typeof info['id'] === 'string') ownId = info['id'] as string;
    }
    const rooms: DiscoveredRoom[] = await scanLanRooms(port, ownId);
    const arr: Record<string, Object>[] = [];
    for (const r of rooms) {
      const item: Record<string, Object> = {
        'ok': true, 'id': r.id, 'ip': r.ip, 'port': r.port,
        'roomName': r.roomName, 'hostName': r.hostName,
        'hostAvatar': r.hostAvatar, 'onlineCount': r.onlineCount
      };
      arr.push(item);
    }
    return okEnvelope(JSON.stringify({ success: true, rooms: arr }));
  }

  /* ===================== 多设备协同「接续」 ===================== */

  private handoffStartSession(args: HandoffSessionArgs): Promise<BridgeEnvelope> {
    const mode: string = args.mode === 'send' ? 'send' : 'receive';
    const manager: HandoffManager = HandoffManager.get();
    manager.currentFilePath = args.filePath || '';
    return manager.startSession(mode, args.filePath || '').then((result) => {
      const info: Record<string, Object> = {
        'success': result.success,
        'mode': mode,
        'port': result.port,
        'urls': result.urls,
        'expiresAt': result.expiresAt,
        'error': result.error,
        'saveDir': manager.saveDir()
      };
      return okEnvelope(JSON.stringify(info));
    });
  }

  private handoffStopSession(): Promise<BridgeEnvelope> {
    return HandoffManager.get().stopSession().then(() => okEnvelope('{"stopped":true}'));
  }

  private handoffRestartSession(): Promise<BridgeEnvelope> {
    const manager: HandoffManager = HandoffManager.get();
    return manager.restartSession().then((result) => {
      const info: Record<string, Object> = {
        'success': result.success,
        'port': result.port,
        'urls': result.urls,
        'expiresAt': result.expiresAt,
        'error': result.error
      };
      return okEnvelope(JSON.stringify(info));
    });
  }

  private handoffInfo(): BridgeEnvelope {
    const manager: HandoffManager = HandoffManager.get();
    manager.maybeRefreshSession();
    const info: HandoffSessionInfo = manager.sessionInfo();
    const payload: Record<string, Object> = {
      'running': info.running,
      'mode': info.mode,
      'port': info.port,
      'urls': info.urls,
      'expiresAt': info.expiresAt,
      'saveDir': info.saveDir,
      'filePath': info.filePath
    };
    return okEnvelope(JSON.stringify(payload));
  }

  /** 编辑器「更多 → 接续」：用最近保存的项目开 send 会话，成功后弹接续窗口 */
  private handoffEditorSend(): BridgeEnvelope {
    const manager: HandoffManager = HandoffManager.get();
    const path: string = manager.currentFilePath;
    if (path.length === 0) {
      const empty: Record<string, Object> = {
        'success': false, 'error': '请先在编辑器保存一次项目，再使用接续发送'
      };
      return okEnvelope(JSON.stringify(empty));
    }
    const self = this;
    manager.startSession('send', path).then((result) => {
      const payload: Record<string, Object> = {
        'success': result.success,
        'mode': 'send',
        'port': result.port,
        'urls': result.urls,
        'error': result.error
      };
      if (result.success && self.host !== null) {
        self.host.openWindow('handoff', '接续', 'handoff/handoff.html', 980, 720);
      }
      const script: string =
        'if (window.NWHandoff && window.NWHandoff._onStatus) {' +
        'window.NWHandoff._onStatus(' + JSON.stringify(payload) + ');' +
        '}';
      WindowBus.get().broadcast(script);
    });
    return okEnvelope('{"success":true}');
  }

  /** 编辑器「接续」：原生弹方向选择并执行，绕开 Web 弹窗遮挡问题 */
  private handoffEditorHandoff(): Promise<BridgeEnvelope> {
    return HandoffManager.get().editorHandoff().then((result: Record<string, Object>) => {
      return okEnvelope(JSON.stringify(result));
    });
  }

  private handoffScanAndSend(args: HandoffSendArgs): Promise<BridgeEnvelope> {
    return HandoffManager.get()
      .scanAndSend(args.filePath || '', args.fileName || '', args.kind || 'scratch')
      .then((error: string) => okEnvelope(JSON.stringify({ error: error })));
  }

  private handoffScanAndReceive(): Promise<BridgeEnvelope> {
    return HandoffManager.get()
      .scanAndReceive()
      .then((error: string) => okEnvelope(JSON.stringify({ error: error })));
  }

  private handoffCancelClient(args: HandoffCancelArgs): BridgeEnvelope {
    HandoffManager.get().setClientCancelled(args.cancelled === true);
    return okEnvelope('{"saved":true}');
  }

  private handoffListReceived(): BridgeEnvelope {
    return okEnvelope(JSON.stringify({ files: HandoffManager.get().listReceived() }));
  }

  private handoffOpenReceived(args: HandoffOpenArgs): BridgeEnvelope {
    const error: string = HandoffManager.get().openReceived(args.name || '', args.kind || '');
    if (error.length > 0) return errEnvelope(BRIDGE_ERR_IO, error);
    return okEnvelope('{"opened":true}');
  }

  private handoffListSendCandidates(): BridgeEnvelope {
    return okEnvelope(JSON.stringify({ files: HandoffManager.get().listSendCandidates() }));
  }

  private handoffPendingOpen(): BridgeEnvelope {
    const pending = HandoffManager.get().takePendingOpen();
    if (pending === null) {
      return okEnvelope('{"name":""}');
    }
    const payload: Record<string, Object> = { 'name': pending.name, 'kind': pending.kind };
    return okEnvelope(JSON.stringify(payload));
  }

  /* --------------- 鸿蒙专属：碰一碰 / 隔空传送（Share Kit） --------------- */

  private nearShareStatus(): BridgeEnvelope {
    return okEnvelope(JSON.stringify(NearShareManager.get().status()));
  }

  private nearShareListFiles(): BridgeEnvelope {
    return okEnvelope(JSON.stringify({ files: NearShareManager.get().listFiles() }));
  }

  private nearShareEnable(args: NearShareEnableArgs): BridgeEnvelope {
    const raw: string = (args && args.kind) ? args.kind : 'both';
    let kind: NearShareKind = 'both';
    if (raw === 'knock' || raw === 'gestures' || raw === 'both') {
      kind = raw as NearShareKind;
    }
    const status: NearShareStatus = NearShareManager.get().enable(kind);
    const err: string = NearShareManager.get().error();
    if (err.length > 0 && !status.listening) {
      return errEnvelope(BRIDGE_ERR_PERMISSION, err);
    }
    return okEnvelope(JSON.stringify(status));
  }

  private nearShareDisable(): BridgeEnvelope {
    return okEnvelope(JSON.stringify(NearShareManager.get().disable()));
  }

  private nearShareSelect(args: NearShareSelectArgs): BridgeEnvelope {
    const name: string = (args && args.name) ? args.name : '';
    return okEnvelope(JSON.stringify(NearShareManager.get().select(name)));
  }

  /* --------------- AI 工作流文档与对话导出（同步上游） --------------- */

  /** 工作流文档根目录：应用沙箱 files/ai-workflow-docs/<任务名>/plan|spec|tasks|checklist.md */
  private workflowDocsDir(): string {
    return this.sandbox + '/ai-workflow-docs';
  }

  private async aiPickWorkflowDocsDir(): Promise<BridgeEnvelope> {
    const dir: string = this.workflowDocsDir();
    try {
      // accessSync 对不存在的路径抛异常，异常即目录缺失 → 创建
      fs.accessSync(dir);
    } catch (_e) {
      try {
        fs.mkdirSync(dir, true);
      } catch (_ignored) { /* 并发创建冲突时忽略 */ }
    }
    // 持久化用户启用的文档目录：AI 助手窗口重开后仍需读到（上游 settings.aiWorkflowDocsDir）
    try {
      const store = await preferences.getPreferences(this.context, PREF_STORE);
      await store.put(PREF_AI_WORKFLOW_DOCS, dir);
      await store.flush();
    } catch (_e) { /* 写入失败不阻塞目录创建 */ }
    const payload: Record<string, Object> = { 'success': true, 'docsDir': dir };
    return okEnvelope(JSON.stringify(payload));
  }

  private async aiGetWorkflowSettings(): Promise<BridgeEnvelope> {
    try {
      const store = await preferences.getPreferences(this.context, PREF_STORE);
      const workflow: string = await store.get(PREF_AI_WORKFLOW, 'none') as string;
      const docsDir: string = await store.get(PREF_AI_WORKFLOW_DOCS, '') as string;
      const payload: Record<string, Object> = { 'workflow': workflow, 'docsDir': docsDir };
      return okEnvelope(JSON.stringify(payload));
    } catch (_e) {
      return okEnvelope('{"workflow":"none","docsDir":""}');
    }
  }

  private async aiSaveWorkflowSettings(args: AiWorkflowSettingsArgs): Promise<BridgeEnvelope> {
    const mode: string = args.workflow === 'plan' || args.workflow === 'spec' || args.workflow === 'goal'
      ? args.workflow : 'none';
    const docsDir: string = typeof args.docsDir === 'string' ? args.docsDir : '';
    try {
      const store = await preferences.getPreferences(this.context, PREF_STORE);
      await store.put(PREF_AI_WORKFLOW, mode);
      await store.put(PREF_AI_WORKFLOW_DOCS, docsDir);
      await store.flush();
      const payload: Record<string, Object> = { 'workflow': mode, 'docsDir': docsDir };
      return okEnvelope(JSON.stringify(payload));
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'save workflow settings failed');
    }
  }

  private async aiSaveWorkflowDoc(args: AiWorkflowDocArgs): Promise<BridgeEnvelope> {
    // 与上游 ai-workflow-settings.js 相同的白名单：只允许写这四类文档
    const allowed: string[] = ['plan.md', 'spec.md', 'tasks.md', 'checklist.md'];
    const file: string = allowed.includes(args.file) ? args.file : '';
    if (file.length === 0) {
      return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'workflow doc file not allowed: ' + args.file);
    }
    // 任务名 → 安全文件夹名（去非法字符、限长、防路径穿越）
    let folder: string = (args.folder || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
      .replace(/^\.+/, '');
    if (folder.length === 0) folder = '未命名任务';
    const dir: string = `${this.workflowDocsDir()}/${folder}`;
    const dest: string = `${dir}/${file}`;
    try {
      try {
        fs.accessSync(dir);
      } catch (_missing) {
        fs.mkdirSync(dir, true);
      }
      const bytes: Uint8Array = new util.TextEncoder().encodeInto(args.content);
      const fileHandle = fs.openSync(dest, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      fs.writeSync(fileHandle.fd, bytes.buffer as ArrayBuffer);
      fs.fsyncSync(fileHandle.fd);
      fs.closeSync(fileHandle);
      const payload: Record<string, Object> = { 'success': true, 'path': dest };
      return okEnvelope(JSON.stringify(payload));
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'workflow doc write failed');
    }
  }

  private async aiExportConversationJsonl(args: AiExportJsonlArgs): Promise<BridgeEnvelope> {
    if (!args.contentBase64) {
      return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'contentBase64 required');
    }
    try {
      const options = new picker.DocumentSaveOptions();
      options.newFileNames = [args.defaultName && args.defaultName.length > 0 ? args.defaultName : 'conversation.jsonl'];
      const viewPicker = new picker.DocumentViewPicker(this.context);
      const uris: string[] = await viewPicker.save(options);
      const uri: string = uris.length > 0 ? uris[0] : '';
      if (uri.length === 0) {
        return okEnvelope('{"canceled":true}');
      }
      const result = await this.atomicWrite(uri, args.contentBase64);
      if (result.ok) {
        return okEnvelope('{"success":true}');
      }
      return errEnvelope(BRIDGE_ERR_IO, 'jsonl write failed');
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'jsonl export failed');
    }
  }

  private enumerateMediaDevices(): BridgeEnvelope {
    return okEnvelope(JSON.stringify({ devices: [], source: 'arkts-permission-gate' }));
  }

  private async requestMediaPermission(args: PermissionArgs): Promise<BridgeEnvelope> {
    if (!this.host) return errEnvelope(BRIDGE_ERR_IO, 'window host not attached');
    const granted: boolean = await this.host.requestPermissions([args.name]);
    if (!granted) return errEnvelope(BRIDGE_ERR_PERMISSION, 'permission denied');
    return okEnvelope('{"granted":true}');
  }

  private setProfile(args: PerfProfileArgs): BridgeEnvelope {
    const policy: PerfPolicy = this.perf.currentPolicy();
    return okEnvelope(JSON.stringify({ requestedTier: args.tier, applied: policy }));
  }

  private getMetrics(): BridgeEnvelope {
    return okEnvelope(JSON.stringify({
      policy: this.perf.currentPolicy(),
      foreground: this.perf.isForeground(),
      cacheLimitMB: this.perf.cacheLimitMB(),
      cpuSeries: this.perf.cpuSeries(),
      memorySeries: this.perf.memorySeries()
    }));
  }

  private notifyVisibility(args: VisibilityArgs): BridgeEnvelope {
    if (args.visible) {
      this.perf.onForeground();
    } else {
      this.perf.onBackground();
    }
    return okEnvelope('{"saved":true}');
  }

  private packageTarget(target: string): BridgeEnvelope {
    // 打包器本体是内置 Web 资产（web/build.mjs 的 standalone.html），
    // 原生层只负责提供输出目录，产物仍在沙箱内，不经网络。
    return okEnvelope(JSON.stringify({
      target: target,
      outputDir: this.sandbox + '/' + PROJECT_DIR,
      engine: 'rawfile://neowarp/packager/standalone.html'
    }));
  }

/**
  *
 * 用系统浏览器打开受信任外链（主页 GitHub 等）。
 * 仅允许 http(s)，离线站点内容本身不依赖网络；这只是把链接交给系统。
 */
  private async openExternal(args: OpenExternalArgs): Promise<BridgeEnvelope> {
    const url: string = args && args.url ? args.url : '';
    if (!/^https?:\/\//i.test(url)) {
      return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'only http(s) links allowed');
    }
    if (this.host === null) {
      return errEnvelope(BRIDGE_ERR_IO, 'window host not attached');
    }
    const opened: boolean = await this.host.openExternal(url);
    return opened ? okEnvelope('{"opened":true}') : errEnvelope(BRIDGE_ERR_IO, 'no browser available');
  }

  private distributedDiscover(): BridgeEnvelope {
    return okEnvelope(JSON.stringify({
      channel: 'ohos-distributed-datasync',
      internet: false
    }));
  }

  private deviceProfile(): BridgeEnvelope {
    if (!this.host) return errEnvelope(BRIDGE_ERR_IO, 'window host not attached');
    return okEnvelope(JSON.stringify(this.host.currentSnapshot()));
  }

  // ── helpers ──────────────────────────────────────────────────────────

  private parse<T>(json: string): T {
    return JSON.parse(json) as T;
  }

  private ensureDir(path: string): void {
    try {
      if (!fs.accessSync(path)) {
        fs.mkdirSync(path, true);
      }
    } catch (_e) { /* 目录已存在或不可访问时由后续 IO 报错 */ }
  }

  private fileName(uri: string): string {
    const parts: string[] = uri.split('/');
    return parts.length > 0 ? parts[parts.length - 1] : 'project.sb3';
  }

  /** 项目分析缓存文件路径 */
  private analysisCachePath(): string {
    return `${this.sandbox}/${ANALYSIS_DIR}/${ANALYSIS_FILE}`;
  }

  /** 开始一次缓存写入：建目录 + 清空旧文件 */
  private analysisBegin(): BridgeEnvelope {
    try {
      const dir: string = `${this.sandbox}/${ANALYSIS_DIR}`;
      if (!fs.accessSync(dir)) fs.mkdirSync(dir, true);
      const path: string = this.analysisCachePath();
      const file = fs.openSync(path, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      fs.closeSync(file);
      return okEnvelope('{"begun":true}');
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'analysis begin failed');
    }
  }

  /** 分片写入缓存：把 base64 解码后写到指定 offset（随机写，避免整段过桥） */
  private async analysisWriteChunk(args: AnalysisChunkArgs): Promise<BridgeEnvelope> {
    if (!args || typeof args.data !== 'string' || typeof args.offset !== 'number' || args.offset < 0) {
      return errEnvelope(BRIDGE_ERR_BAD_ARGS, 'offset/data required');
    }
    try {
      const bytes: Uint8Array = this.fromBase64(args.data);
      const path: string = this.analysisCachePath();
      const file = fs.openSync(path, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE);
      fs.writeSync(file.fd, bytes.buffer as ArrayBuffer, { offset: args.offset });
      fs.closeSync(file);
      return okEnvelope(JSON.stringify({ written: bytes.length }));
    } catch (_e) {
      return errEnvelope(BRIDGE_ERR_IO, 'analysis write chunk failed');
    }
  }

  private toBase64(bytes: Uint8Array): string {
    const helper = new util.Base64Helper();
    return helper.encodeToStringSync(bytes);
  }

  private fromBase64(text: string): Uint8Array {
    const helper = new util.Base64Helper();
    return helper.decodeSync(text);
  }

  private toHex(bytes: Uint8Array): string {
    let out: string = '';
    for (const b of bytes) {
      out += b.toString(16).padStart(2, '0');
    }
    return out;
  }
}
