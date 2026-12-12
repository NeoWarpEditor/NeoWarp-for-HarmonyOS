/**
 * 真实子窗口管理器
 *
 * 对应 Windows 版 src-main/windows/*.js 里的每个 BrowserWindow：
 * 设置、编辑器、扩展编辑器、图片编辑器、AI 助手、任务管理器、关于……
 * 全部以 OS 级子窗口呈现（系统标题栏 / 可拖动 / 可缩放 / 任务栏可见），
 * 窗口内部只有铺满的 ArkWeb，不含任何自绘装饰，与桌面版保持同一套渲染内容。
 */

import { window, router, Router } from '@kit.ArkUI';
import { deviceInfo } from '@kit.BasicServicesKit';
import { common, abilityAccessCtrl, Permissions, PermissionRequestResult, Want } from '@kit.AbilityKit';
import { WindowHost } from '../bridge/NativeServices';
import { WindowBus } from '../common/WindowBus';
import { Runtime } from '../common/Runtime';
import { DeviceSnapshot } from '../common/Constants';

export interface SubWindowConfig {
  key: string;
  title: string;
  url: string;
  width: number;
  height: number;
}

/** 页面模式路由参数（ArkTS 严格模式要求对象字面量有显式类型） */
interface PageRouteParams {
  key: string;
  title: string;
  url: string;
  width: number;
  height: number;
  pageMode: boolean;
}

interface PageRouteOptions {
  url: string;
  params: PageRouteParams;
}

export class SubWindowManager implements WindowHost {
  private static instance: SubWindowManager = new SubWindowManager();
  private stage: window.WindowStage | null = null;
  private context: common.UIAbilityContext | null = null;
  private mainWindow: window.Window | null = null;
  private windows: Map<string, window.Window> = new Map<string, window.Window>();
  private pending: SubWindowConfig[] = [];
  private chain: Promise<void> = Promise.resolve();
  private seq: number = 0;
  // 页面模式（平板/手机等非 2in1）：功能窗口以应用内全屏页面呈现，
  // 用 router 页面栈返回，而非 OS 子窗口（后者在非 2in1 形态无系统装饰三键，
  // 无法关闭/移动，实测不可用）。键为 router 压栈时的窗口 key。
  private pageStack: string[] = [];
  // 页面模式路由必须使用与主窗口绑定的 UIContext.getRouter()。
  // 全局 router 在异步桥接回调（非组件上下文）中调用可能静默失败，
  // 这正是「平板上点新建窗口/编辑器没反应」的根因之一。
  private uiRouter: Router | null = null;
  // 平板返回条颜色跟随当页顶部：页面组件注册的回调（key → setter）
  private topColorCallbacks: Map<string, (color: string) => void> = new Map();

  private constructor() {}

  /** 页面组件注册返回条颜色 setter；页面销毁时注销 */
  registerTopColorSink(key: string, sink: (color: string) => void): void {
    this.topColorCallbacks.set(key, sink);
  }

  unregisterTopColorSink(key: string): void {
    this.topColorCallbacks.delete(key);
  }

  /** Web 上报的当页顶部颜色 → 染到对应窗口的返回条上 */
  setTopColor(key: string, color: string): void {
    const sink = this.topColorCallbacks.get(key);
    if (sink !== undefined) {
      sink(color);
    }
  }

  /**
   * 是否 2in1 PC 形态。仅 2in1 支持带系统装饰（标题栏三键）的自由子窗口；
   * 平板/三折叠/手机一律走应用内全屏页面 + 返回条。
   */
  isPcForm(): boolean {
    try {
      return deviceInfo.deviceType === '2in1';
    } catch (_e) {
      return false;
    }
  }

  static get(): SubWindowManager {
    return SubWindowManager.instance;
  }

  attach(stage: window.WindowStage, context: common.UIAbilityContext, mainWindow: window.Window | null): void {
    this.stage = stage;
    this.context = context;
    this.mainWindow = mainWindow;
    if (mainWindow !== null) {
      try {
        this.uiRouter = mainWindow.getUIContext().getRouter();
      } catch (_e) {
        this.uiRouter = null;
      }
    }
  }

  /** 由 pages/SubWindow 在 aboutToAppear 时取走自己的配置（创建已串行化） */
  consumeConfig(): SubWindowConfig | null {
    const config: SubWindowConfig | undefined = this.pending.shift();
    return config === undefined ? null : config;
  }

  /** 窗口/页面销毁时由页面回调，保持状态与 Web 侧窗口清单同步 */
  onWindowDestroyed(key: string): void {
    if (key.length === 0) return;
    this.windows.delete(key);
    // 页面模式：系统返回手势/返回条退出时同样要清栈（closePage 已退栈则此处幂等）
    const idx: number = this.pageStack.indexOf(key);
    if (idx >= 0) this.pageStack.splice(idx, 1);
    WindowBus.get().unregister(key);
    this.announceState(key, false);
  }

  // ── WindowHost ────────────────────────────────────────────────────────

  openWindow(key: string, title: string, url: string, width: number, height: number): void {
    const config: SubWindowConfig = {
      key: key, title: title, url: url, width: width, height: height
    };
    // 非 2in1（平板/三折叠/手机）：应用内全屏页面 + 返回条，可执行可关闭。
    // 2in1 PC：保留 OS 级自由子窗口（带系统标题栏三键），与桌面版一致。
    if (!this.isPcForm()) {
      this.openAsPage(config);
      return;
    }
    this.chain = this.chain
      .then((): Promise<void> => this.doOpen(config))
      .catch((_e: Object): void => {
        // 单个窗口创建失败不影响后续窗口
      });
  }

  /** 页面模式：把功能窗口压入应用页面栈，占满主窗口，由页面内返回条退出 */
  private openAsPage(config: SubWindowConfig): void {
    if (this.pageStack.indexOf(config.key) >= 0) {
      // 已打开：把该页面带回栈顶（先看 Web 侧状态，重复 push 会叠加页面）
      return;
    }
    this.pageStack.push(config.key);
    this.announceState(config.key, true);
    const options: PageRouteOptions = {
      url: 'pages/SubWindow',
      params: {
        key: config.key,
        title: config.title,
        url: config.url,
        width: config.width,
        height: config.height,
        pageMode: true
      }
    };
    const uiRouter: Router | null = this.uiRouter;
    const routeOptions = options as router.RouterOptions;
    if (uiRouter !== null) {
      uiRouter.pushUrl(routeOptions).catch((_e: Object): void => {
        // 压栈失败：撤销状态，避免 Web 侧窗口清单与原生不一致
        const idx: number = this.pageStack.indexOf(config.key);
        if (idx >= 0) this.pageStack.splice(idx, 1);
        this.announceState(config.key, false);
      });
      return;
    }
    // UIContext 尚未就绪时的兜底（通常在 attach 之后不会走到）
    router.pushUrl(routeOptions).catch((_e: Object): void => {
      const idx: number = this.pageStack.indexOf(config.key);
      if (idx >= 0) this.pageStack.splice(idx, 1);
      this.announceState(config.key, false);
    });
  }

  /** 页面模式返回：由页面返回条或 Web 侧 window.close 触发 */
  closePage(key: string): void {
    const idx: number = this.pageStack.indexOf(key);
    if (idx < 0) return;
    this.pageStack.splice(idx, 1);
    this.announceState(key, false);
    const uiRouter: Router | null = this.uiRouter;
    if (uiRouter !== null) {
      uiRouter.back();
    } else {
      router.back();
    }
  }

  closeWindow(key: string): void {
    // 页面模式：退栈返回；页面 aboutToDisappear 会完成 WindowBus 清理
    if (this.pageStack.indexOf(key) >= 0) {
      this.closePage(key);
      return;
    }
    const sub: window.Window | undefined = this.windows.get(key);
    if (sub === undefined) return;
    this.windows.delete(key);
    WindowBus.get().unregister(key);
    this.announceState(key, false);
    sub.destroyWindow().catch((_e: Object): void => {
      // 已被系统销毁
    });
  }

  focusWindow(key: string): void {
    if (this.pageStack.indexOf(key) >= 0) {
      // 页面模式：目标页已在栈顶，无需操作
      return;
    }
    this.bringToFront(key);
  }

  setTitle(key: string, title: string): void {
    if (key.length > 0 && this.pageStack.indexOf(key) >= 0) {
      // 页面模式：标题由页面内返回条渲染，Web 页面自身也显示标题，无需原生改名
      return;
    }
    if (key.length > 0) {
      const sub: window.Window | undefined = this.windows.get(key);
      if (sub !== undefined) {
        sub.setWindowTitle(title).catch((_e: Object): void => {
          // 窗口已关闭
        });
        return;
      }
    }
    if (this.mainWindow !== null) {
      this.mainWindow.setWindowTitle(title).catch((_e: Object): void => {
        // 主窗口不可用
      });
    }
  }

  setFullscreen(enabled: boolean): void {
    if (this.mainWindow === null) return;
    this.mainWindow.setWindowLayoutFullScreen(enabled).catch((_e: Object): void => {
      // 自由窗口不支持沉浸式
    });
  }

  hasWindow(key: string): boolean {
    return this.windows.has(key) || this.pageStack.indexOf(key) >= 0;
  }

  publish(data: string): void {
    const script: string =
      'if (window.NWHarmony && window.NWHarmony.onBusMessage) {' +
      'window.NWHarmony.onBusMessage(' + data + ');' +
      '}';
    WindowBus.get().broadcast(script);
  }

  currentSnapshot(): DeviceSnapshot {
    return Runtime.get().snapshot;
  }

  async openExternal(url: string): Promise<boolean> {
    if (this.context === null) return false;
    try {
      const want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: url
      };
      await (this.context as common.UIAbilityContext).startAbility(want);
      return true;
    } catch (_e) {
      return false;
    }
  }

  async requestPermissions(names: string[]): Promise<boolean> {
    if (this.context === null) return false;
    try {
      const atManager = abilityAccessCtrl.createAtManager();
      const perms: Permissions[] = names as Permissions[];
      const pending = atManager.requestPermissionsFromUser(this.context, perms) as Promise<PermissionRequestResult>;
      const result: PermissionRequestResult = await pending;
      return result.authResults.every((v: number): boolean => v === 0);
    } catch (_e) {
      return false;
    }
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  /**
   * 计算子窗口初始尺寸（px）。网页侧部分路由未声明尺寸或值过小，
   * 这里统一给一个下限，避免用户每次都要手动放大窗口。
   * 编辑器需要更大画布，单独放宽到 1280×800。
   */
  private initialRect(config: SubWindowConfig): window.Rect {
    const isEditor: boolean = config.url.indexOf('gui/') >= 0 || config.key === 'editor';
    const minW: number = isEditor ? 1280 : 1024;
    const minH: number = isEditor ? 800 : 680;
    let width: number = config.width > 0 ? config.width : minW;
    let height: number = config.height > 0 ? config.height : minH;
    width = width < minW ? minW : width;
    height = height < minH ? minH : height;
    return { left: 120, top: 80, width: width, height: height };
  }

  private async doOpen(config: SubWindowConfig): Promise<void> {
    if (this.windows.has(config.key)) {
      await this.bringToFront(config.key);
      return;
    }
    if (this.stage === null) return;
    const safeName: string = 'nw_' + config.key.replace(/[^A-Za-z0-9_]/g, '_');
    // createSubWindow() 创建的是沉浸式无装饰子窗口，setWindowDecorVisible(true) 对其无效。
    // 必须用 createSubWindowWithOptions 并在创建时声明 decorEnabled:true，
    // 子窗口才会带 2in1/平板自由多窗的系统标题栏（图标/名称/三键），等价 Electron 默认 frame。
    // 标题栏三键：decorEnabled 显示系统装饰；maximizeSupported:true 才会出现
    // 最小化/最大化按钮（默认 false，导致此前只能关闭）。windowRect 直接给出
    // 合理的初始尺寸，避免 showWindow 前窗口过小再二次 resize 的闪烁。
    const rect = this.initialRect(config);
    const options: window.SubWindowOptions = {
      title: config.title,
      decorEnabled: true,
      maximizeSupported: true,
      windowRect: rect
    };
    let sub: window.Window;
    try {
      sub = await this.stage.createSubWindowWithOptions(safeName, options);
    } catch (_e) {
      // 旧 API/不支持字段的形态回退：仅传标题与装饰
      const fallback: window.SubWindowOptions = {
        title: config.title,
        decorEnabled: true
      };
      sub = await this.stage.createSubWindowWithOptions(safeName, fallback);
    }
    this.pending.push(config);
    try {
      sub.setWindowDecorHeight(37);
    } catch (_e) {
      // 仅 2in1/平板自由多窗支持设置标题栏高度，其余形态忽略
    }
    // API 26：显式声明支持全屏/悬浮，配合 maximizeSupported 让标题栏按钮生效
    try {
      await sub.setSupportedWindowModes([
        0 /* SupportWindowMode.FULL_SCREEN */,
        2 /* SupportWindowMode.FLOATING */
      ]);
    } catch (_e) {
      // 形态不支持时忽略
    }
    await sub.setUIContent('pages/SubWindow');
    try {
      await sub.resize(rect.width, rect.height);
      const offset: number = (this.seq % 6) * 24;
      await sub.moveWindowTo(rect.left + offset, rect.top + offset);
    } catch (_e) {
      // 尺寸受限时保持系统默认值
    }
    this.seq += 1;
    await sub.showWindow();
    this.windows.set(config.key, sub);
    this.announceState(config.key, true);
  }

  private async bringToFront(key: string): Promise<void> {
    const sub: window.Window | undefined = this.windows.get(key);
    if (sub === undefined) return;
    try {
      await sub.showWindow();
    } catch (_e) {
      // 窗口已销毁
    }
  }

  /** 窗口开合状态广播给所有 WebView，保证 NWWindow.has 跨窗口一致 */
  private announceState(key: string, exists: boolean): void {
    const script: string =
      'if (window.NWHarmony && window.NWHarmony.onWindowState) {' +
      'window.NWHarmony.onWindowState(' + JSON.stringify(key) + ', ' + (exists ? 'true' : 'false') + ');' +
      '}';
    WindowBus.get().broadcast(script);
  }
}
