/**
*
 * 真实子窗口管理器
 *
 * 对应 Windows 版 src-main/windows/*.js 里的每个 BrowserWindow：
 * 设置、编辑器、扩展编辑器、图片编辑器、AI 助手、任务管理器、关于……
 * 全部以 OS 级子窗口呈现（系统标题栏 / 可拖动 / 可缩放 / 任务栏可见），
 * 窗口内部只有铺满的 ArkWeb，不含任何自绘装饰，与桌面版保持同一套渲染内容。
 */

import { window, router, Router } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { deviceInfo, BusinessError } from '@kit.BasicServicesKit';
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
  // 2in1 PC 独立窗口：key → 承载该窗口的 SubWindowAbility 上下文（用于关闭时 terminateSelf）
  private abilityCtx: Map<string, common.UIAbilityContext> = new Map<string, common.UIAbilityContext>();
  // 正在等待 SubWindowAbility 实例创建完成的 key（防重复启动同一窗口）
  private abilityStarting: Set<string> = new Set<string>();
  private pending: SubWindowConfig[] = [];
  private chain: Promise<void> = Promise.resolve();
  private seq: number = 0;
  // 页面模式（平板/手机等非 2in1）：功能窗口以应用内全屏页面呈现，
  // 用 router 页面栈返回，而非 OS 子窗口（后者在非 2in1 形态无系统装饰三键，
  // 无法关闭/移动，实测不可用）。键为 router 压栈时的窗口 key。
  private pageStack: string[] = [];
  // 页面模式路由必须使用与主窗口绑定的 UIContext.getRouter。
  // 全局 router 在异步桥接回调（非组件上下文）中调用可能静默失败，
  // 这正是「平板上点新建窗口/编辑器没反应」的根因之一。
  private uiRouter: Router | null = null;
  // 页面压栈串行队列：连续打开「编辑器 + SOLO/协作」时，ArkUI 的 pushUrl
  // 在上一页尚未完成压栈前再次调用会失败或被丢弃，导致只看到第一页（编辑器）。
  // 这里把多次打开排队，逐页间隔压栈（见 pumpPageQueue）。
  private pageQueue: SubWindowConfig[] = [];
  private pagePushing: boolean = false;
  // 已交给 pushUrl、等待新页面 aboutToAppear 取走的配置（按压栈顺序）。
  // 页面配置不再依赖 router.getParams：多次跳转同一页面时 getParams
  // 可能拿到上一次残留参数（第二次压栈会显示成上一页），改由原生按顺序直接下发。
  private pageHandoff: SubWindowConfig[] = [];
  // 当前存活页面/窗口的配置，用于同 key 重开时比较 URL 是否变化（如协作参数）
  private pageLive: Map<string, SubWindowConfig> = new Map();
  // 页面已创建后可接收配置更新（URL 变化时重载 Web）的回调（key → reloader）
  private pageReloaders: Map<string, (config: SubWindowConfig) => void> = new Map();
  // pushUrl 失败重试计数，避免转场瞬间偶发失败导致目标页永远不出现
  private pageRetries: Map<string, number> = new Map();
  // 平板返回条颜色跟随当页顶部：页面组件注册的回调（key → setter）
  private topColorCallbacks: Map<string, (color: string) => void> = new Map();
  // NeoWarp AI 进程保持：编辑器页面内常驻的 AI 覆盖层（pageMode）。
  // 退出 AI 只隐藏 ArkWeb 而不销毁，会话、流式请求与后台任务得以继续；
  // 点编辑器顶部「AI」按钮再显示原实例，不重建页面。
  private aiOverlayHost: ((visible: boolean) => void) | null = null;
  private aiOverlayCreated: boolean = false;
  private aiOverlayOpen: boolean = false;
  /** AI 页面上报的任务运行状态（编辑器「AI」按钮仅在任务运行时显示） */
  private aiTaskRunning: boolean = false;

  private constructor() {}

  /** 当前页面栈中是否有可承载 AI 覆盖层的编辑器页面 */
  private hasEditorHostPage(): boolean {
    if (this.pageStack.indexOf('editor') >= 0) {
      return true;
    }
    let found: boolean = false;
    this.pageLive.forEach((cfg: SubWindowConfig): void => {
      if (cfg.url.indexOf('gui/') >= 0) {
        found = true;
      }
    });
    return found;
  }

  /** 编辑器页面注册/注销 AI 覆盖层宿主 */
  registerAiOverlayHost(host: ((visible: boolean) => void) | null): void {
    this.aiOverlayHost = host;
    if (host === null) {
      this.aiOverlayCreated = false;
      this.aiOverlayOpen = false;
      this.aiTaskRunning = false;
      WindowBus.get().unregister('ai-assistant');
    }
  }

  /** AI 会话实例是否仍在（隐藏但存活也算），供编辑器「AI」按钮显示判断 */
  isAiAlive(): boolean {
    return this.aiOverlayCreated;
  }

/**
  *
 * AI 页面上报任务运行状态：缓存并广播给所有窗口，
 * 编辑器「AI」按钮据此即时显隐（仅任务运行时显示，无任务不显示）。
 */
  setAiTaskRunning(running: boolean): void {
    if (this.aiTaskRunning === running) return;
    this.aiTaskRunning = running;
    WindowBus.get().broadcast(
      'if (window.NWHarmony && window.NWHarmony.onAiTaskRunning) {' +
      'window.NWHarmony.onAiTaskRunning(' + (running ? 'true' : 'false') + ');' +
      '}');
  }

  /** AI 是否有任务运行中（AI 覆盖层已销毁时恒为 false） */
  isAiTaskRunning(): boolean {
    return this.aiOverlayCreated && this.aiTaskRunning;
  }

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
  *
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

/**
  *
 * 页面模式配置下发：新页面 aboutToAppear 时按压栈顺序取走配置。
 * 替代 router.getParams——多次压栈同一页面时 getParams 可能返回旧参数，
 * 导致第二页（SOLO）显示成第一页（编辑器）。
 */
  consumePageConfig(): SubWindowConfig | null {
    const config: SubWindowConfig | undefined = this.pageHandoff.shift();
    if (config === undefined) return null;
    this.pageRetries.delete(config.key);
    return config;
  }

  /** 页面创建后登记配置更新回调（同 key 再次打开且 URL 变化时重载当前页） */
  registerPageReloader(key: string, reloader: (config: SubWindowConfig) => void): void {
    this.pageReloaders.set(key, reloader);
  }

  unregisterPageReloader(key: string): void {
    this.pageReloaders.delete(key);
  }

  private removeHandoff(key: string): void {
    for (let i = this.pageHandoff.length - 1; i >= 0; i--) {
      if (this.pageHandoff[i].key === key) {
        this.pageHandoff.splice(i, 1);
      }
    }
  }

  private getUiRouter(): Router | null {
    if (this.uiRouter === null && this.mainWindow !== null) {
      try {
        this.uiRouter = this.mainWindow.getUIContext().getRouter();
      } catch (_e) {
        this.uiRouter = null;
      }
    }
    return this.uiRouter;
  }

  /** 窗口/页面销毁时由页面回调，保持状态与 Web 侧窗口清单同步 */
  onWindowDestroyed(key: string, controller: webview.WebviewController | null = null): void {
    if (key.length === 0) return;
    this.windows.delete(key);
    // 页面模式：系统返回手势/返回条退出时同样要清栈（closePage 已退栈则此处幂等）
    const idx: number = this.pageStack.indexOf(key);
    if (idx >= 0) this.pageStack.splice(idx, 1);
    this.pageLive.delete(key);
    this.pageReloaders.delete(key);
    this.pageRetries.delete(key);
    WindowBus.get().unregister(key, controller);
    this.announceState(key, false);
    // 编辑器销毁时其内嵌的常驻 AI 覆盖层一并销毁，清掉存活标记避免按钮残留
    if (key === 'editor') {
      this.registerAiOverlayHost(null);
    }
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
/*
  * 页面模式：把功能窗口压入应用页面栈，占满主窗口，由页面内返回条退出。
 * 多次连续调用会进入串行队列，逐页间隔压栈，避免 router.pushUrl 并发/同帧
 * 调用被页面栈保护吞掉导致后一页丢失（点 SOLO 只见编辑器）。 */
  private openAsPage(config: SubWindowConfig): void {
    // NeoWarp AI 由编辑器打开：在编辑器页面内以常驻覆盖层呈现，
    // 返回编辑器时仅隐藏，AI 会话与进行中的任务继续保持（点「AI」可恢复）。
    if (config.key === 'ai-assistant' && this.hasEditorHostPage() &&
        this.aiOverlayHost !== null) {
      this.aiOverlayCreated = true;
      this.aiOverlayOpen = true;
      this.pageLive.set(config.key, config);
      this.announceState(config.key, true);
      this.aiOverlayHost(true);
      return;
    }
    if (this.pageStack.indexOf(config.key) >= 0) {
      // 已打开：同一 key 若 URL 变化（如编辑器已开时带协作参数重开）则通知该页重载；
      // 相同 URL 的重复打开直接忽略，避免重复压栈叠加页面。
      const live: SubWindowConfig | undefined = this.pageLive.get(config.key);
      if (live !== undefined && live.url !== config.url) {
        this.pageLive.set(config.key, config);
        const reload: ((config: SubWindowConfig) => void) | undefined =
          this.pageReloaders.get(config.key);
        if (reload !== undefined) {
          reload(config);
        }
      }
      return;
    }
    for (let i = 0; i < this.pageQueue.length; i++) {
      if (this.pageQueue[i].key === config.key) {
        // 排队中重复打开：以最新配置为准（例如连续切换发起/加入协作模式）
        this.pageQueue[i] = config;
        return;
      }
    }
    this.pageQueue.push(config);
    this.pumpPageQueue();
  }

  /** 压栈失败：撤销状态、按 key 清掉尚未被页面消费的配置，并延迟重试 */
  private handlePagePushError(key: string, config: SubWindowConfig): void {
    const idx: number = this.pageStack.indexOf(key);
    if (idx >= 0) {
      this.pageStack.splice(idx, 1);
    }
    if (this.pageLive.get(key) === config) {
      this.pageLive.delete(key);
    }
    this.removeHandoff(key);
    this.announceState(key, false);
    const count: number = this.pageRetries.get(key) ?? 0;
    if (count < 2) {
      this.pageRetries.set(key, count + 1);
      setTimeout((): void => {
        if (this.pageStack.indexOf(key) < 0) {
          this.pageQueue.unshift(config);
          this.pagePushing = false;
          this.pumpPageQueue();
        }
      }, 450);
    } else {
      this.pageRetries.delete(key);
    }
  }

  private pumpPageQueue(): void {
    if (this.pagePushing) {
      return;
    }
    const config: SubWindowConfig | undefined = this.pageQueue.shift();
    if (config === undefined) {
      return;
    }
    if (this.pageStack.indexOf(config.key) >= 0) {
      this.pumpPageQueue();
      return;
    }
    this.pagePushing = true;
    this.pageStack.push(config.key);
    this.pageLive.set(config.key, config);
    this.pageHandoff.push(config);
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
    const routeOptions = options as router.RouterOptions;
    const uiRouter: Router | null = this.getUiRouter();
    const key: string = config.key;
    const onResult = (err: BusinessError | undefined): void => {
      if (err) {
        this.handlePagePushError(key, config);
      }
    };
    // 华为开发者文档：RouterMode.Standard 多实例模式（同一页面可多次压栈，每次独立实例）
    try {
      if (uiRouter !== null) {
        uiRouter.pushUrl(routeOptions, router.RouterMode.Standard,
          (err: BusinessError): void => { onResult(err); });
      } else {
        // UIContext 尚未就绪时的兜底（通常在 attach 之后不会走到）
        router.pushUrl(routeOptions, router.RouterMode.Standard,
          (err: BusinessError): void => { onResult(err); });
      }
    } catch (_e) {
      this.handlePagePushError(key, config);
    }
    // 不等待 pushUrl 回调推进队列：ArkUI 的压栈回调在转场/创建期间可能晚于
    // 上一页就绪，同帧连续压栈会被页面栈保护静默忽略。留出页面创建/转场间隔后
    // 再压下一页（编辑器 → SOLO/协作），保证第二页稳定出现。
    setTimeout((): void => {
      this.pagePushing = false;
      this.pumpPageQueue();
    }, 300);
  }
/*
  * 页面模式返回：由页面返回条或 Web 侧 window.close 触发。
 * 返回 true 表示已从原生页面栈中移除；false 表示账本无此页（调用方兜底返回）。 */
  closePage(key: string): boolean {
    // AI 覆盖层退出：只隐藏编辑器内的 AI ArkWeb，不执行 router.back，
    // 保证 AI 会话与任务进程持续运行，点「AI」按钮即可重新显示。
    if (key === 'ai-assistant' && this.aiOverlayCreated) {
      this.aiOverlayOpen = false;
      this.pageLive.delete(key);
      this.announceState(key, false);
      if (this.aiOverlayHost !== null) {
        this.aiOverlayHost(false);
      }
      return true;
    }
    // SOLO 页面是主页连带编辑器一起压栈的（栈形如 Index→editor→solo）。对齐上游
    // 桌面版「关闭 SOLO 即 disposeEditor」的语义：退出 SOLO 把编辑器一并退掉，
    // 直接回到主页，而不是停在 Scratch 编辑器。
    const idx: number = this.pageStack.indexOf(key);
    if (key === 'solo' && idx >= 0 && this.pageStack.indexOf('editor') >= 0) {
      return this.closeSoloWithEditor(idx);
    }
    this.pageLive.delete(key);
    this.pageReloaders.delete(key);
    if (idx >= 0) {
      this.pageStack.splice(idx, 1);
    }
    this.announceState(key, false);
    if (idx < 0) {
      return false;
    }
    const uiRouter: Router | null = this.getUiRouter();
    if (uiRouter !== null) {
      uiRouter.back();
    } else {
      router.back();
    }
    return true;
  }
/*
  * 退出 SOLO 时连带退出其携带的编辑器页面：一次 back 到主页，编辑器与 SOLO
 * 页面同时出栈（各自 aboutToDisappear 完成清理，账本此处提前摘除保证幂等）。 */
  private closeSoloWithEditor(idx: number): boolean {
    this.pageLive.delete('solo');
    this.pageReloaders.delete('solo');
    this.pageStack.splice(idx);
    this.announceState('solo', false);
    const edIdx: number = this.pageStack.indexOf('editor');
    if (edIdx >= 0) {
      this.pageLive.delete('editor');
      this.pageReloaders.delete('editor');
      this.pageStack.splice(edIdx);
      this.announceState('editor', false);
    }
    const home: router.RouterOptions = { url: 'pages/Index' };
    const uiRouter: Router | null = this.getUiRouter();
    if (uiRouter !== null) {
      uiRouter.back(home);
    } else {
      router.back(home);
    }
    return true;
  }

  closeWindow(key: string): void {
    // 页面模式：退栈返回；页面 aboutToDisappear 会完成 WindowBus 清理
    if (this.pageStack.indexOf(key) >= 0) {
      this.closePage(key);
      return;
    }
    const sub: window.Window | undefined = this.windows.get(key);
    if (sub === undefined) return;
    const abilityCtx: common.UIAbilityContext | undefined = this.abilityCtx.get(key);
    this.windows.delete(key);
    this.abilityCtx.delete(key);
    this.pageLive.delete(key);
    this.pageReloaders.delete(key);
    WindowBus.get().unregister(key);
    this.announceState(key, false);
    if (abilityCtx !== undefined) {
      // PC 独立窗口（多实例 SubWindowAbility）：结束对应 Ability 实例即关闭其主窗口
      abilityCtx.terminateSelf().catch((_e: Object): void => {
        // 已被系统销毁
      });
    } else {
      sub.destroyWindow().catch((_e: Object): void => {
        // 已被系统销毁
      });
    }
    // 自由窗口（2in1 PC）模式下 SOLO 是独立窗口：关闭时连带关闭其携带的
    // 编辑器窗口，与页面模式「退出 SOLO 回主页」的行为保持一致。
    if (key === 'solo' && this.windows.has('editor')) {
      this.closeWindow('editor');
    }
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
  *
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

  /**
   * PC（2in1）打开功能窗口入口：优先以独立 SubWindowAbility（multiton 主窗口）承载，
   * 让窗口拥有系统标题栏完整三键（含最小化、可从 dock 恢复）并作为独立任务卡片
   * 显示在多任务中心；启动失败（设备/版本不支持多实例 Ability）时回退旧版子窗口路径。
   */
  private async doOpen(config: SubWindowConfig): Promise<void> {
    const opened: boolean = await this.openAsAbility(config);
    if (!opened) {
      await this.doOpenSubWindow(config);
    }
  }

  /** 启动独立主窗口（SubWindowAbility 新实例）；返回是否已接管（含已存在置前） */
  private async openAsAbility(config: SubWindowConfig): Promise<boolean> {
    if (this.windows.has(config.key) || this.abilityStarting.has(config.key)) {
      const live: SubWindowConfig | undefined = this.pageLive.get(config.key);
      if (live !== undefined && live.url !== config.url && !this.abilityStarting.has(config.key)) {
        this.pageLive.set(config.key, config);
        const reload: ((config: SubWindowConfig) => void) | undefined =
          this.pageReloaders.get(config.key);
        if (reload !== undefined) {
          reload(config);
        }
      }
      await this.bringToFront(config.key);
      return true;
    }
    if (this.context === null) {
      return false;
    }
    const rect: window.Rect = this.initialRect(config);
    const payload: SubWindowConfig = {
      key: config.key,
      title: config.title,
      url: config.url,
      width: rect.width,
      height: rect.height
    };
    const offset: number = (this.seq % 6) * 24;
    this.seq += 1;
    this.abilityStarting.add(config.key);
    const want: Want = {
      abilityName: 'SubWindowAbility',
      parameters: {
        'nwKey': config.key,
        'nwConfig': JSON.stringify(payload),
        'nwLeft': rect.left + offset,
        'nwTop': rect.top + offset
      }
    };
    try {
      await (this.context as common.UIAbilityContext).startAbility(want);
      return true;
    } catch (_e) {
      this.abilityStarting.delete(config.key);
      return false;
    }
  }

  /** 由 SubWindowAbility 在主窗口就绪后回调：登记窗口并把配置交给 pages/SubWindow */
  bindAbilityWindow(config: SubWindowConfig, abilityCtx: common.UIAbilityContext, mainWin: window.Window): void {
    this.abilityStarting.delete(config.key);
    this.abilityCtx.set(config.key, abilityCtx);
    this.windows.set(config.key, mainWin);
    this.pageLive.set(config.key, config);
    // 页面 aboutToAppear 走 consumeConfig()（pageMode=false，使用系统主窗口标题栏）
    this.pending.push(config);
    this.announceState(config.key, true);
  }

  /** SubWindowAbility 销毁时反登记（引用比对，旧窗口晚销毁不误删同 key 新实例） */
  unbindAbilityWindow(key: string, abilityCtx: common.UIAbilityContext): void {
    const current: common.UIAbilityContext | undefined = this.abilityCtx.get(key);
    if (current !== abilityCtx) {
      return;
    }
    this.abilityCtx.delete(key);
    this.windows.delete(key);
    this.pageLive.delete(key);
    this.pageReloaders.delete(key);
    this.removeHandoff(key);
    for (let i = this.pending.length - 1; i >= 0; i--) {
      if (this.pending[i].key === key) {
        this.pending.splice(i, 1);
      }
    }
    this.announceState(key, false);
  }

  /** 旧版路径：以应用子窗口承载功能窗口（独立 Ability 启动失败时的兜底） */
  private async doOpenSubWindow(config: SubWindowConfig): Promise<void> {
    if (this.windows.has(config.key)) {
      const live: SubWindowConfig | undefined = this.pageLive.get(config.key);
      if (live !== undefined && live.url !== config.url) {
        this.pageLive.set(config.key, config);
        const reload: ((config: SubWindowConfig) => void) | undefined =
          this.pageReloaders.get(config.key);
        if (reload !== undefined) {
          reload(config);
        }
      }
      await this.bringToFront(config.key);
      return;
    }
    if (this.stage === null) return;
    const safeName: string = 'nw_' + config.key.replace(/[^A-Za-z0-9_]/g, '_');
    // createSubWindow 创建的是沉浸式无装饰子窗口，setWindowDecorVisible(true) 对其无效。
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
    this.pageLive.set(config.key, config);
    this.announceState(config.key, true);
  }

  private async bringToFront(key: string): Promise<void> {
    if (this.abilityStarting.has(key)) {
      return;
    }
    const sub: window.Window | undefined = this.windows.get(key);
    if (sub === undefined) return;
    if (this.abilityCtx.has(key)) {
      // 独立主窗口：最小化时恢复到前台；已在前台时提升窗口层级（restore 语义见 SDK 文档）
      try {
        await sub.restore();
      } catch (_e) {
        // 窗口已关闭或形态不支持
      }
      return;
    }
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
