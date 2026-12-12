/**
 * NearShareManager —— 鸿蒙专属「碰一碰快速分享 / 隔空传送」门面（单例）
 *
 * 基于华为 Share Kit（@kit.ShareKit），与官方样例 knock-share / GesturesShare
 * 同构，但只做「把本机 sb3/js 项目发出去」这一件事：
 *   - harmonyShare.on('knockShare')    碰一碰：两机顶部轻碰触发
 *   - harmonyShare.on('gesturesShare') 隔空传送：一抓一放手势触发
 *   回调里用 SharableTarget.share(SharedData) 把当前选中的沙箱文件发给对端。
 *
 * 设计约束（与现有功能零冲突）：
 *   - 不触碰接续会话（HandoffManager）、局域网协作（CollabServer）、手机预览，
 *     它们走各自的 HTTP/MQTT 通道；本服务只注册系统分享监听、发本地文件。
 *   - 常驻监听：EntryAbility 窗口就绪后 enable('both')，应用运行期间始终有效；
 *     无主页入口、无需点击面板，只有应用销毁时才注销。
 *   - 零权限：Share Kit 不涉及权限申请，canIUse 能力探测后再注册。
 *   - 只服务鸿蒙：本文件与对应 Web 面板仅在鸿蒙 HAP 内，其它平台不存在。
 *
 * 接收端：系统把文件按 module.json5 注册的 viewData skill（sb3/js）拉起
 * EntryAbility，want.uri → pendingOpenUri → Web openUri，沿用既有自动打开链路。
 */

import { common } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo as fs, fileUri } from '@kit.CoreFileKit';
import { uniformTypeDescriptor } from '@kit.ArkData';
import { harmonyShare, systemShare } from '@kit.ShareKit';

const PROJECT_DIR: string = 'projects';
const CAPABILITY: string = 'SystemCapability.Collaboration.HarmonyShare';

/** 监听类型：碰一碰 / 隔空传送 / 两者都开 */
export type NearShareKind = 'knock' | 'gestures' | 'both';

/** 传给 Web 面板的状态快照 */
export interface NearShareStatus {
  supported: boolean;
  listening: boolean;
  kind: string;
  windowId: number;
  selected: string;
  fileCount: number;
}

export class NearShareManager {
  private static instance: NearShareManager | null = null;

  private context: common.UIAbilityContext | null = null;
  private windowId: number = -1;
  private listening: boolean = false;
  private kind: NearShareKind = 'both';
  private selectedName: string = '';
  private lastError: string = '';
  private knockCallback: ((target: harmonyShare.SharableTarget) => void) | null = null;
  private gestureCallback: ((target: harmonyShare.SharableTarget) => void) | null = null;

  static get(): NearShareManager {
    if (NearShareManager.instance === null) {
      NearShareManager.instance = new NearShareManager();
    }
    return NearShareManager.instance;
  }

  /** 由 EntryAbility 在窗口就绪后调用，拿到主窗口 id 供隔空传送监听绑定 */
  attach(context: common.UIAbilityContext, windowId: number): void {
    this.context = context;
    this.windowId = windowId;
  }

  /** 系统是否支持 Share Kit 分享能力 */
  private supported(): boolean {
    try {
      return canIUse(CAPABILITY);
    } catch (_e) {
      return false;
    }
  }

  /**
   * 注册分享监听。kind 决定注册哪类手势回调。
   * 用带 windowId 的 SendCapabilityRegistry 重载（与官方 GesturesShare 样例一致），
   * windowId 无效时回退到无参重载。重复调用会先解绑，避免重复回调。
   */
  enable(kind: NearShareKind): NearShareStatus {
    this.lastError = '';
    if (!this.supported()) {
      this.lastError = '当前设备/系统不支持华为分享（Share Kit）';
      return this.status();
    }
    if (this.context === null) {
      this.lastError = '分享服务未初始化';
      return this.status();
    }
    this.disable();
    this.kind = kind;

    const knockCb = (target: harmonyShare.SharableTarget): void => {
      this.onShareable(target);
    };
    const gestureCb = (target: harmonyShare.SharableTarget): void => {
      this.onShareable(target);
    };
    this.knockCallback = knockCb;
    this.gestureCallback = gestureCb;

    try {
      if (kind === 'knock' || kind === 'both') {
        if (this.windowId >= 0) {
          const cap: harmonyShare.SendCapabilityRegistry = {
            windowId: this.windowId, sendOnly: true
          };
          harmonyShare.on('knockShare', cap, knockCb);
        } else {
          harmonyShare.on('knockShare', knockCb);
        }
      }
      if (kind === 'gestures' || kind === 'both') {
        if (this.windowId >= 0) {
          const cap: harmonyShare.SendCapabilityRegistry = {
            windowId: this.windowId, sendOnly: true
          };
          harmonyShare.on('gesturesShare', cap, gestureCb);
        } else {
          harmonyShare.on('gesturesShare', gestureCb);
        }
      }
      this.listening = true;
    } catch (err) {
      const e = err as BusinessError;
      this.lastError = `注册分享监听失败：${e.code} ${e.message}`;
      this.listening = false;
    }
    return this.status();
  }

  /** 注销全部分享监听 */
  disable(): NearShareStatus {
    if (!this.listening) {
      return this.status();
    }
    try {
      if (this.kind === 'knock' || this.kind === 'both') {
        if (this.windowId >= 0) {
          const cap: harmonyShare.SendCapabilityRegistry = {
            windowId: this.windowId, sendOnly: true
          };
          if (this.knockCallback !== null) {
            harmonyShare.off('knockShare', cap, this.knockCallback);
          }
        } else {
          harmonyShare.off('knockShare');
        }
      }
      if (kindIsGesture(this.kind)) {
        if (this.windowId >= 0) {
          const cap: harmonyShare.SendCapabilityRegistry = {
            windowId: this.windowId, sendOnly: true
          };
          if (this.gestureCallback !== null) {
            harmonyShare.off('gesturesShare', cap, this.gestureCallback);
          }
        } else {
          harmonyShare.off('gesturesShare');
        }
      }
    } catch (_e) { /* 注销失败不影响状态复位 */ }
    this.knockCallback = null;
    this.gestureCallback = null;
    this.listening = false;
    return this.status();
  }

  /** 列出可发送的 sb3/js 项目（沙箱 projects 目录） */
  listFiles(): Record<string, Object>[] {
    const out: Record<string, Object>[] = [];
    if (this.context === null) return out;
    try {
      const dir: string = `${this.context.filesDir}/${PROJECT_DIR}`;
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

  /** 选择要发送的文件（按文件名，必须存在于 projects 目录） */
  select(name: string): NearShareStatus {
    if (name.length === 0) {
      this.selectedName = '';
      return this.status();
    }
    // 防目录穿越：只接受纯文件名
    const safe: string = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
    const files: Record<string, Object>[] = this.listFiles();
    for (const f of files) {
      if (String(f['name']) === safe) {
        this.selectedName = safe;
        return this.status();
      }
    }
    this.lastError = '文件不存在：' + safe;
    return this.status();
  }

  /** 面板轮询状态 */
  status(): NearShareStatus {
    return {
      supported: this.supported(),
      listening: this.listening,
      kind: this.kind,
      windowId: this.windowId,
      selected: this.selectedName,
      fileCount: this.listFiles().length
    };
  }

  /** 取最近一次错误（供桥返回） */
  error(): string {
    return this.lastError;
  }

  /**
   * 系统碰一碰/隔空传送手势触发：把当前选中的文件发出去。
   * 未选文件时回退到最近修改的候选；完全没有候选则 reject(NO_CONTENT_ERROR)，
   * 由系统提示用户。
   */
  private onShareable(target: harmonyShare.SharableTarget): void {
    let path: string = '';
    let name: string = this.selectedName;
    const files: Record<string, Object>[] = this.listFiles();

    if (name.length > 0) {
      for (const f of files) {
        if (String(f['name']) === name) {
          path = String(f['path']);
          break;
        }
      }
    }
    if (path.length === 0 && files.length > 0) {
      path = String(files[0]['path']);
      name = String(files[0]['name']);
    }
    if (path.length === 0) {
      target.reject(harmonyShare.SharableErrorCode.NO_CONTENT_ERROR)
        .catch((_e: BusinessError) => { /* 系统已提示用户无内容 */ });
      this.lastError = '没有可发送的项目，请先在编辑器保存一次';
      return;
    }

    try {
      const lower: string = name.toLowerCase();
      const suffix: string = lower.endsWith('.js') ? '.js' : '.sb3';
      let utd: string = uniformTypeDescriptor.getUniformDataTypeByFilenameExtension(suffix);
      if (utd.length === 0) {
        // sb3 本质是 zip；系统不识别 .sb3 时回退到 .zip 的通用文件类型
        utd = uniformTypeDescriptor.getUniformDataTypeByFilenameExtension('.zip');
      }
      const uri: string = fileUri.getUriFromPath(path);
      const record: systemShare.SharedRecord = {
        utd: utd,
        uri: uri,
        title: name,
        description: '来自 NeoWarp 鸿蒙版的项目'
      };
      const data: systemShare.SharedData = new systemShare.SharedData(record);
      target.share(data)
        .then(() => { this.lastError = ''; })
        .catch((err: BusinessError) => {
          this.lastError = `发送失败：${err.code} ${err.message}`;
        });
    } catch (err) {
      const e = err as BusinessError;
      this.lastError = `构造分享数据失败：${e.code} ${e.message}`;
    }
  }
}

/** ArkTS 不允许在 switch/比较里复用字面量联合的简写，抽出纯函数 */
function kindIsGesture(kind: NearShareKind): boolean {
  return kind === 'gestures' || kind === 'both';
}
