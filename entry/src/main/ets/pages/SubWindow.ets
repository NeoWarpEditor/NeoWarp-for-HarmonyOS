/**
*
 * 独立功能窗口页面 —— 等价 Windows 版的一个 BrowserWindow。
 * 页面内只有一个铺满的 ArkWeb，所有可见内容均由离线站点渲染，
 * 标题栏/边框/按钮交给系统窗口装饰，不叠加任何 ArkUI 界面元素。
 */

import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { promptAction } from '@kit.ArkUI';
import { router } from '@kit.ArkUI';
import { HarmonyBridge } from '../bridge/HarmonyBridge';
import { NativeServices } from '../bridge/NativeServices';
import { Runtime } from '../common/Runtime';
import { WindowBus } from '../common/WindowBus';
import { PhonePageServer } from '../phone/PhonePageServer';
import { BRIDGE_OBJECT_NAME, VIRTUAL_ORIGIN } from '../common/Constants';
import { SubWindowManager, SubWindowConfig } from '../window/SubWindowManager';
import { HandoffManager } from '../handoff/HandoffManager';
import { ViewportGuard } from '../common/ViewportGuard';

/**
*
 * 网页 alert/confirm/prompt 事件载荷：与 Web 组件 onAlert/onConfirm/onPrompt
 * 回调参数形状一致（url / message / prompt 的 value / 通知内核的 JsResult）。
 */
interface WebDialogEvent {
  url?: string;
  message?: string;
  value?: string;
  result?: JsResult;
}

@Entry
@Component
struct SubWindow {
  private controller: webview.WebviewController = new webview.WebviewController();
  private bridge: HarmonyBridge | null = null;
  private busId: string = '';
  // 页面模式（平板/手机）：由 router params 驱动，展示应用内返回条；
  // 子窗口模式（2in1 PC）：由 pending 队列驱动，无返回条（用系统标题栏）。
  private pageMode: boolean = false;
  // 是否是可编辑内容的窗口：仅 Scratch 编辑器 / 扩展编辑器 / 图片编辑器需要在
  // 返回前提示未保存。设置、接续、协作、任务管理器等查看类页面一律直接返回。
  private isEditorWindow: boolean = false;
  @State private src: string = '';
  @State private barTitle: string = '';
  @State private topSafe: number = 0;
  // 返回条颜色跟随当页主题：Web 上报纯黑（深色）/纯白（浅色）后由原生回调染色
  @State private barColor: string = '#000000';
  // 前景色改为独立 @State：ArkUI 对普通 getter 内 parseInt/字符串切片的依赖追踪
  // 不可靠，浅色模式下背景变白但字色不刷新，导致白底白字。改由染色回调一次性
  // 计算背景+前景两个 @State，确保同帧刷新。
  @State private barForegroundColor: string = '#ffffff';
  // 编辑器内常驻的 NeoWarp AI 覆盖层：隐藏而不销毁，保持 AI 会话与任务进程
  @State private aiVisible: boolean = false;
  @State private aiBarColor: string = '#000000';
  @State private aiBarForegroundColor: string = '#ffffff';
  // 华为文档《@State：组件内状态》：普通类成员变量变化不会触发 UI 重新渲染，
  // 只有 @State 状态变量改变才会驱动 build/if 分支重建。aiSrc 必须是 @State。
  @State private aiSrc: string = '';
  private aiController: webview.WebviewController = new webview.WebviewController();
  private aiBridge: HarmonyBridge | null = null;
  private aiTopColorSink: ((color: string) => void) | null = null;
  private isAiOverlayHostPage: boolean = false;
  private mainViewportGuard: ViewportGuard | null = null;
  private aiViewportGuard: ViewportGuard | null = null;

  /** 依据背景色计算对比色：浅色底用深色字，深色底用白字 */
  private computeForeground(color: string): string {
    let r: number = 255;
    let g: number = 255;
    let b: number = 255;
    const rgb = /^rgba?\(\s*(\d+)\D+(\d+)\D+(\d+)/i.exec(color);
    if (rgb !== null) {
      r = Number(rgb[1]); g = Number(rgb[2]); b = Number(rgb[3]);
    } else {
      const c: string = color.replace('#', '');
      if (c.length >= 6) {
        r = parseInt(c.substring(0, 2), 16);
        g = parseInt(c.substring(2, 4), 16);
        b = parseInt(c.substring(4, 6), 16);
      }
    }
    // 相对亮度 > 0.5 视为浅色底 → 深色字
    return (0.299 * r + 0.587 * g + 0.114 * b) > 128 ? '#1c1c1e' : '#ffffff';
  }

  private topColorSink: ((color: string) => void) | null = null;

  aboutToAppear(): void {
    this.mainViewportGuard = new ViewportGuard(this.controller);
    this.aiViewportGuard = new ViewportGuard(this.aiController);
    let config: SubWindowConfig | null = null;
    // 页面模式配置优先从原生按顺序下发的队列取：多次压栈同一页面时
    // router.getParams 可能返回上一次残留参数（第二页 SOLO 显示成编辑器），
    // 原生队列与串行压栈一一对应，确保每页拿到自己的配置。
    const queued: SubWindowConfig | null = SubWindowManager.get().consumePageConfig();
    const params: object | undefined = router.getParams() as object | undefined;
    const isPageParam: boolean = params !== undefined && params !== null &&
      (params as Record<string, Object>)['pageMode'] === true;
    if (queued !== null) {
      this.pageMode = true;
      config = queued;
    } else if (isPageParam) {
      this.pageMode = true;
      const p: Record<string, Object> = params as Record<string, Object>;
      config = {
        key: String(p['key'] ?? ''),
        title: String(p['title'] ?? ''),
        url: String(p['url'] ?? ''),
        width: Number(p['width'] ?? 0),
        height: Number(p['height'] ?? 0)
      };
    } else {
      // 子窗口模式：从管理器 pending 队列取配置（2in1 PC 自由窗口）
      config = SubWindowManager.get().consumeConfig();
    }
    if (config === null) {
      return;
    }
    this.busId = config.key;
    if (this.pageMode) {
      this.barTitle = config.title;
      // 沉浸式隐藏系统栏后，给返回条留出顶部安全区，避免与状态栏手势重叠
      this.topSafe = this.readTopAvoid();
    }
    // 编辑器内点「接续」没反应的根因：原生弹窗绑的是主窗口
    // UIContext，独立窗口/应用内页面上弹框落在主窗口背后。这里登记当前页
    // 自己的 UIContext，接续方向选择就能出现在编辑器上方。
    HandoffManager.get().setActiveUIContext(this.getUIContext());
    this.isEditorWindow = SubWindow.isEditor(config.key, config.url);
    // fragment 不影响 rawfile 路径解析，同时把窗口 key 交给 Web 侧桥接层
    this.src = VIRTUAL_ORIGIN + '/' + config.url + '#nwwin=' + encodeURIComponent(config.key);
    // 同 key 再次打开且 URL 变化（如编辑器已开时带协作参数）：由管理器回调重载
    const reloadKey: string = config.key;
    SubWindowManager.get().registerPageReloader(reloadKey, (next: SubWindowConfig): void => {
      this.barTitle = next.title;
      this.isEditorWindow = SubWindow.isEditor(next.key, next.url);
      this.src = VIRTUAL_ORIGIN + '/' + next.url + '#nwwin=' + encodeURIComponent(next.key);
    });
    const ctx = getContext(this) as common.UIAbilityContext;
    const services: NativeServices | null = Runtime.get().services;
    if (services !== null) {
      this.bridge = new HarmonyBridge(this.controller, ctx, services, Runtime.get().perf);
    }
    WindowBus.get().register(this.busId, this.controller);
    // 页面模式：注册返回条颜色回调（Web 上报当页顶部颜色时染色）
    if (this.pageMode) {
      const sink = (color: string): void => {
        this.barColor = color;
        this.barForegroundColor = this.computeForeground(color);
      };
      this.topColorSink = sink;
      SubWindowManager.get().registerTopColorSink(this.busId, sink);
    }
    // 编辑器页面承载常驻 AI 覆盖层：打开 AI 时显示、返回编辑器时仅隐藏。
    // 按 URL 含 gui/ 一并识别，兼容非 'editor' key 打开编辑器的情况。
    if (this.pageMode && (this.busId === 'editor' || this.src.indexOf('/gui/') >= 0)) {
      this.isAiOverlayHostPage = true;
      const self = this;
      SubWindowManager.get().registerAiOverlayHost((visible: boolean): void => {
        if (visible) {
          self.ensureAiOverlay();
          // 每次显示都重新登记：若本会话先后出现过多个 AI 实例（编辑器覆盖层 /
          // SOLO 覆盖层），手机编程的取数与命令必须落到「此刻可见」的这个实例上
          WindowBus.get().register('ai-assistant', self.aiController);
        }
        self.aiVisible = visible;
      });
    }
  }

  /** 首次打开 AI 时创建常驻覆盖层的 Web 实例（之后只切显隐，不销毁） */
  private ensureAiOverlay(): void {
    if (this.aiSrc.length > 0) {
      return;
    }
    // 先准备好桥接与总线注册，再最后写入 @State aiSrc 触发 UI 创建 AI Web，
    // 保证 Web 首次渲染时 this.aiBridge 已非空、javaScriptProxy 绑定有效实例。
    const ctx = getContext(this) as common.UIAbilityContext;
    const services: NativeServices | null = Runtime.get().services;
    if (services !== null) {
      this.aiBridge = new HarmonyBridge(this.aiController, ctx, services, Runtime.get().perf);
    }
    WindowBus.get().register('ai-assistant', this.aiController);
    const sink = (color: string): void => {
      this.aiBarColor = color;
      this.aiBarForegroundColor = this.computeForeground(color);
    };
    this.aiTopColorSink = sink;
    SubWindowManager.get().registerTopColorSink('ai-assistant', sink);
    this.aiSrc = VIRTUAL_ORIGIN + '/ai/ai-assistant.html#nwwin=ai-assistant';
  }

/**
  *
 * 顶部安全区（vp）。非 2in1 主窗口已设 setWindowSystemBarEnable([]) 隐藏
 * 状态栏/导航条，系统栏不占位，返回条直接贴顶即可，无需额外避让。
 */
  private readTopAvoid(): number {
    return 0;
  }

/**
  *
 * 仅这三类「可编辑内容」的窗口在返回前需要未保存提示：
 * - Scratch 编辑器：key=editor / url=gui/gui.html 或 gui/index.html
 * - 扩展编辑器：key=extension-editor / extension-from-handoff / blocks-preview
 * - 图片编辑器：key=image-editor / url=image-editor/
 * 其余（设置、接续、协作、任务管理器、素材库等）一律不弹。
 */
  private static isEditor(key: string, url: string): boolean {
    const k: string = key.toLowerCase();
    const u: string = url.toLowerCase();
    // Scratch 编辑器
    if (k === 'editor' || u.indexOf('gui/gui.html') >= 0 || u.indexOf('gui/index.html') >= 0) {
      return true;
    }
    // 扩展编辑器（含接收历史打开、积木预览、AI 面板）
    if (k === 'extension-editor' || k === 'extension-from-handoff' ||
        k === 'blocks-preview' || u.indexOf('extension-editor/') >= 0) {
      return true;
    }
    // 图片编辑器
    if (k === 'image-editor' || u.indexOf('image-editor/') >= 0) {
      return true;
    }
    return false;
  }

/**
  *
 * 执行 Web 侧布尔探针并严格解析。
 * 华为 ArkWeb 文档规定：前端传到应用侧的 string 会被视为 JSON 格式数据
 * （JS 返回 "false"，getString 实际得到 "\"false\""）。旧实现直接拿
 * getString 与 'false' 比较，导致三类编辑器无修改退出也必弹保存框，
 * 且异常时保守弹框进一步放大误报。按华为弹出框规范，弹出框是强干扰控件，
 * 仅在明确读到 true 时使用；结果为 false 或未就绪一律直接返回。
 */
  private evalBool(script: string, done: (value: boolean) => void): void {
    try {
      this.controller.runJavaScriptExt(script).then((res: webview.JsMessageExt) => {
        const errDesc: string | null = res.getErrorDescription();
        if (errDesc !== null && errDesc.length > 0) {
          done(false);
          return;
        }
        const type: webview.JsMessageType = res.getType();
        if (type === webview.JsMessageType.BOOLEAN) {
          done(res.getBoolean() === true);
          return;
        }
        if (type === webview.JsMessageType.STRING) {
          const raw: string = res.getString();
          done(raw === 'true' || raw === '"true"');
          return;
        }
        done(false);
      }).catch((_e: Object) => { done(false); });
    } catch (_e) {
      done(false);
    }
  }

/**
  *
 * 承接网页 alert/confirm。
 * 华为开发者文档明确：ArkWeb 不提供默认网页对话框，页面调用 alert/confirm/prompt 时
 * 必须由应用侧 onAlert/onConfirm/onPrompt 自行弹窗并回传 JsResult；否则内核按
 * 「用户取消」处理——window.confirm 恒为 false。
 * TurboWarp 扩展库的「添加」逻辑为
 * item.incompatibleWithScratch && !confirm(msg) || loadExtensionURL(url)
 * 内置画廊 100 个扩展里 97 个标 incompatibleWithScratch，confirm 恒 false 导致
 * 短路，loadExtensionURL 永不执行——点「添加」毫无反应，且 catch 里的 alert(e)
 * 同样静默，用户看不到任何错误。
 * 这里用 UIContext.getPromptAction.showDialog 承接（同 confirmSoloTaskRunning），
 * resolve 为按钮下标；弹窗失败时按「取消」处理，与内核默认行为一致。
 */
  private showWebDialog(message: string, cancelText: string, okText: string): Promise<number> {
    const cancel: promptAction.Button = { text: cancelText, color: '#8e8e93' };
    const ok: promptAction.Button = { text: okText, color: '#0a84ff' };
    const options: promptAction.ShowDialogOptions = {
      message: message.length > 0 ? message : ' ',
      buttons: cancelText.length > 0 ? [cancel, ok] : [ok]
    };
    return this.getUIContext().getPromptAction().showDialog(options)
      .then((response: promptAction.ShowDialogSuccessResponse): number => response.index)
      .catch((_e: Object): number => -1);
  }

  /** 网页 alert：仅需用户知晓；确认或关闭都视为已处理 */
  private handleWebAlert(event: WebDialogEvent | null | undefined): boolean {
    if (event && event.result) {
      const result: JsResult = event.result;
      this.showWebDialog(event.message ? event.message : '', '', '确定').then((): void => {
        try { result.handleConfirm(); } catch (_e) { /* 已关闭 */ }
      });
      return true;
    }
    return false;
  }

  /** 网页 confirm：按用户所选按钮回传 true/false */
  private handleWebConfirm(event: WebDialogEvent | null | undefined): boolean {
    if (event && event.result) {
      const result: JsResult = event.result;
      this.showWebDialog(event.message ? event.message : '', '取消', '确定').then((index: number): void => {
        try {
          if (index === 1) {
            result.handleConfirm();
          } else {
            result.handleCancel();
          }
        } catch (_e) { /* 已关闭 */ }
      });
      return true;
    }
    return false;
  }

/**
  *
 * 网页 prompt：ArkUI 内置 showDialog 不带输入框，这里直接回传默认值，
 * 保证调用方拿到字符串而不是挂起（Scratch GUI 几乎不使用 prompt）。
 */
  private handleWebPrompt(event: WebDialogEvent | null | undefined): boolean {
    if (event && event.result) {
      try { event.result.handlePromptConfirm(event.value ? event.value : ''); } catch (_e) { /* 已关闭 */ }
      return true;
    }
    return false;
  }

  /** SOLO 的 AI 任务尚未结束时，按华为「操作影响 + 二次确定」规范弹确认框 */
  private confirmSoloTaskRunning(close: () => void): void {
    const stay: promptAction.Button = { text: '继续等待', color: '#8e8e93' };
    const back: promptAction.Button = { text: '确定返回', color: '#0a84ff' };
    const options: promptAction.ShowDialogOptions = {
      message: '任务仍在进行中，确定要返回么？',
      buttons: [stay, back]
    };
    // 华为文档：showDialog 需经 UIContext.getPromptAction 获取对象再调用
    this.getUIContext().getPromptAction().showDialog(options)
      .then((response: promptAction.ShowDialogSuccessResponse): void => {
        if (response.index === 1) {
          close();
        }
      }).catch((_e: Object): void => { /* 取消则留在页面 */ });
  }

/**
  *
 * 应用内返回：仅确有未保存更改时弹确认框；SOLO 任务未结束时弹任务确认框。
 */
  private goBack(): void {
    if (!this.pageMode) {
      router.back();
      return;
    }
    const self = this;
    const close = (): void => {
      const removed: boolean = SubWindowManager.get().closePage(self.busId);
      if (!removed) {
        // 原生页面栈账本已无此页（自愈场景）：仍返回上一页，避免用户卡在当前页
        try {
          self.getUIContext().getRouter().back();
        } catch (_e) {
          router.back();
        }
      }
    };
    // SOLO 退出后后台任务会终止：AI 任务进行中时先确认
    if (self.busId === 'solo') {
      this.evalBool(
        'Boolean(typeof window.__NW_AI_TASK_RUNNING === "function" ? window.__NW_AI_TASK_RUNNING() : false)',
        (running: boolean): void => {
          if (!running) {
            close();
          } else {
            self.confirmSoloTaskRunning(close);
          }
        }
      );
      return;
    }
    // 非编辑器页面（设置/接续/协作/任务管理器等）没有"未保存"概念，直接返回
    if (!this.isEditorWindow) {
      close();
      return;
    }
    // 编辑器：权威脏标记由 Web 页面维护（GUI projectChanged / tab.dirty / docDirty）
    this.evalBool(
      'Boolean(typeof window.__NW_HAS_UNSAVED === "function" ? ' +
      'window.__NW_HAS_UNSAVED() : (window.__NW_DIRTY === true))',
      (dirty: boolean): void => {
        if (!dirty) {
          close();
          return;
        }
        const save: promptAction.Button = { text: '保存并返回', color: '#0a84ff' };
        const discard: promptAction.Button = { text: '放弃并返回', color: '#ff453a' };
        const stay: promptAction.Button = { text: '继续编辑', color: '#8e8e93' };
        const options: promptAction.ShowDialogOptions = {
          title: '有未保存的更改',
          message: '当前内容尚未保存。保存后再返回，或放弃更改直接返回？',
          buttons: [save, discard, stay]
        };
        // 华为文档：showDialog 需经 UIContext.getPromptAction 获取对象再调用，
        // 全局 promptAction.showDialog 在异步回调链中可能无法追踪 UIContext。
        self.getUIContext().getPromptAction().showDialog(options).then((response: promptAction.ShowDialogSuccessResponse) => {
          if (response.index === 1) {
            // 放弃并返回
            close();
          } else if (response.index === 0) {
            // 保存并返回：Web 侧 __NW_SAVE_AND_RETURN 在真正落盘后自行关闭窗口
            // （新项目会先弹原生保存位置选择器），原生不再强制关闭以免中断写入。
            self.controller.runJavaScript(
              'if (window.__NW_SAVE_AND_RETURN) { window.__NW_SAVE_AND_RETURN(); true; } else { false; }'
            ).catch((_e: Object) => { /* 保存不可用时保留页面 */ });
          }
          // index===2（继续编辑）：不关闭
        }).catch((_e: Object) => { /* 取消则留在页面 */ });
      }
    );
  }

  aboutToDisappear(): void {
    if (this.mainViewportGuard !== null) {
      this.mainViewportGuard.dispose();
      this.mainViewportGuard = null;
    }
    if (this.aiViewportGuard !== null) {
      this.aiViewportGuard.dispose();
      this.aiViewportGuard = null;
    }
    if (this.topColorSink !== null) {
      SubWindowManager.get().unregisterTopColorSink(this.busId);
      this.topColorSink = null;
    }
    if (this.isAiOverlayHostPage) {
      SubWindowManager.get().registerAiOverlayHost(null);
      this.isAiOverlayHostPage = false;
    }
    if (this.aiTopColorSink !== null) {
      SubWindowManager.get().unregisterTopColorSink('ai-assistant');
      this.aiTopColorSink = null;
    }
    if (this.aiSrc.length > 0) {
      WindowBus.get().unregister('ai-assistant', this.aiController);
      // AI 窗口销毁：手机编程的 SSE 全部广播 bye 并作废配对码（桌面版 phone-sync 同语义）
      PhonePageServer.get().aiClosed();
    }
    this.aiBridge = null;
    SubWindowManager.get().unregisterPageReloader(this.busId);
    WindowBus.get().unregister(this.busId, this.controller);
    SubWindowManager.get().onWindowDestroyed(this.busId, this.controller);
    HandoffManager.get().resetActiveUIContext();
  }

  /** 系统返回键/手势：AI 覆盖层打开时先收起 AI（进程保持），否则走 goBack */
  onBackPress(): boolean {
    if (!this.pageMode) {
      return false;
    }
    if (this.aiVisible) {
      SubWindowManager.get().closePage('ai-assistant');
      return true;
    }
    this.goBack();
    return true;
  }

  build() {
    Stack() {
      Column() {
      // 页面模式（平板/手机）：应用内返回条，替代非 2in1 形态缺失的系统标题栏三键
      if (this.pageMode) {
        Row() {
          Row() {
            Text('‹')
              .fontSize(30)
              .fontColor(this.barForegroundColor)
              .margin({ right: 6, bottom: 3 })
            Text('返回')
              .fontSize(16)
              .fontColor(this.barForegroundColor)
          }
          .onClick((): void => { this.goBack(); })
          .padding({ left: 8, right: 12, top: 4, bottom: 4 })
          .borderRadius(16)

          Text(this.barTitle)
            .fontSize(16)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.barForegroundColor)
            .layoutWeight(1)
            .textAlign(TextAlign.Center)
            .margin({ right: 64 })
        }
        .width('100%')
        .height(44 + this.topSafe)
        .padding({ top: this.topSafe, left: 8, right: 8 })
        // 颜色跟随当页顶部（Web 上报实际渲染的背景色），不再是固定品牌红
        .backgroundColor(this.barColor)
      }

      if (this.src.length > 0) {
        Web({ src: this.src, controller: this.controller })
          .javaScriptAccess(true)
          .domStorageAccess(true)
          .fileAccess(true)
          .imageAccess(true)
          // 虚拟域名下图片是 HTTP(S) 资源，必须为 true 才会进入 onInterceptRequest
          // 映射到 rawfile；false 会让 SOLO/AI/扩展页的 Logo 与图标全部破图。
          .onlineImageAccess(true)
          .mixedMode(MixedMode.None)
          // 与主页一致：Web 组件扩展到系统安全区上下边缘，彻底消除平板黑边
          .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
          .zoomAccess(false)
          // 同主页：锁定文本缩放 100%，避免系统字号放大导致「偶尔打开页面 UI 过大」
          .textZoomRatio(100)
          // 折叠屏展开内屏后 UA 去掉 Mobile 会导致 meta viewport 被忽略、页面被整体放大。
          // 强制开启 metaViewport(true) 并按窗口宽度做 initial-scale=1 布局，配合守卫处理动态折叠/展开。
          .metaViewport(true)
          .initialScale(100)
          .horizontalScrollBarAccess(false)
          .verticalScrollBarAccess(false)
          .backgroundColor(Color.White)
          .javaScriptProxy({
            object: this.bridge as HarmonyBridge,
            name: BRIDGE_OBJECT_NAME,
            methodList: [],
            asyncMethodList: ['invoke'],
            controller: this.controller
          })
          .onInterceptRequest((event) => {
            if (this.bridge !== null && event.request !== undefined) {
              return this.bridge.intercept(event.request);
            }
            return null;
          })
          // 网页 alert/confirm/prompt 由原生弹窗承接（详见 handleWebAlert）。
          // 不注册时 ArkWeb 自动取消 confirm，扩展库「添加」按钮对 97% 的扩展无反应。
          .onAlert((event: WebDialogEvent | undefined): boolean => this.handleWebAlert(event))
          .onConfirm((event: WebDialogEvent | undefined): boolean => this.handleWebConfirm(event))
          .onPrompt((event: WebDialogEvent | undefined): boolean => this.handleWebPrompt(event))
          .onPageEnd((): void => {
            if (this.mainViewportGuard !== null) {
              this.mainViewportGuard.onPageEnd();
            }
          })
          .onAreaChange((oldValue: Area, newValue: Area): void => {
            if (this.mainViewportGuard !== null && typeof newValue.width === 'number') {
              this.mainViewportGuard.onAreaChange(newValue.width);
            }
          })
          .width('100%')
          .layoutWeight(1)
      }
      }
      .width('100%')
      .height('100%')
      .backgroundColor(Color.White)
      .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])

      // NeoWarp AI 常驻覆盖层：Visibility.Hidden 保留 ArkWeb 实例，
      // 返回编辑器时仅隐藏，AI 会话与任务进程不中断；点「AI」按钮恢复显示。
      if (this.aiSrc.length > 0) {
        Column() {
          Row() {
            Row() {
              Text('‹')
                .fontSize(30)
                .fontColor(this.aiBarForegroundColor)
                .margin({ right: 6, bottom: 3 })
              Text('返回')
                .fontSize(16)
                .fontColor(this.aiBarForegroundColor)
            }
            .onClick((): void => { SubWindowManager.get().closePage('ai-assistant'); })
            .padding({ left: 8, right: 12, top: 4, bottom: 4 })
            .borderRadius(16)

            Text('NeoWarp AI')
              .fontSize(16)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.aiBarForegroundColor)
              .layoutWeight(1)
              .textAlign(TextAlign.Center)
              .margin({ right: 64 })
          }
          .width('100%')
          .height(44 + this.topSafe)
          .padding({ top: this.topSafe, left: 8, right: 8 })
          .backgroundColor(this.aiBarColor)

          Web({ src: this.aiSrc, controller: this.aiController })
            .javaScriptAccess(true)
            .domStorageAccess(true)
            .fileAccess(true)
            .imageAccess(true)
            .onlineImageAccess(true)
            .mixedMode(MixedMode.None)
            .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
            .zoomAccess(false)
            .textZoomRatio(100)
            .metaViewport(true)
            .initialScale(100)
            .horizontalScrollBarAccess(false)
            .verticalScrollBarAccess(false)
            .backgroundColor(Color.White)
            .javaScriptProxy({
              object: this.aiBridge as HarmonyBridge,
              name: BRIDGE_OBJECT_NAME,
              methodList: [],
              asyncMethodList: ['invoke'],
              controller: this.aiController
            })
            .onInterceptRequest((event) => {
              if (this.aiBridge !== null && event.request !== undefined) {
                return this.aiBridge.intercept(event.request);
              }
              return null;
            })
            // AI 助手页面同样承接网页对话框，避免 alert/confirm 静默丢失
            .onAlert((event: WebDialogEvent | undefined): boolean => this.handleWebAlert(event))
            .onConfirm((event: WebDialogEvent | undefined): boolean => this.handleWebConfirm(event))
            .onPrompt((event: WebDialogEvent | undefined): boolean => this.handleWebPrompt(event))
            .onPageEnd((): void => {
              if (this.aiViewportGuard !== null) {
                this.aiViewportGuard.onPageEnd();
              }
            })
            .onAreaChange((oldValue: Area, newValue: Area): void => {
              if (this.aiViewportGuard !== null && typeof newValue.width === 'number') {
                this.aiViewportGuard.onAreaChange(newValue.width);
              }
            })
            .width('100%')
            .layoutWeight(1)
        }
        .width('100%')
        .height('100%')
        .backgroundColor(Color.White)
        .visibility(this.aiVisible ? Visibility.Visible : Visibility.Hidden)
        .zIndex(10)
      }
    }
    .width('100%')
    .height('100%')
  }
}
