/**
*
 * 主窗口 · 纯 ArkWeb 全屏容器
 *
 * 界面 100% 由离线 Web 站点渲染，与 Windows 版完全一致。
 * 原生侧不叠加标题栏、侧栏、任务面板、骨架屏、快捷键层等任何装饰；
 * 独立功能窗口由 SubWindowManager 以 OS 级子窗口承载。
 */

import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { promptAction } from '@kit.ArkUI';
import { HarmonyBridge } from '../bridge/HarmonyBridge';
import { NativeServices } from '../bridge/NativeServices';
import { Runtime } from '../common/Runtime';
import { WindowBus } from '../common/WindowBus';
import { BRIDGE_OBJECT_NAME, VIRTUAL_ORIGIN } from '../common/Constants';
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
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  private bridge: HarmonyBridge | null = null;
  private runtime: Runtime = Runtime.get();
  private viewportGuard: ViewportGuard | null = null;

  aboutToAppear(): void {
    this.viewportGuard = new ViewportGuard(this.controller);
    const ctx = getContext(this) as common.UIAbilityContext;
    let services: NativeServices | null = this.runtime.services;
    if (services === null) {
      services = new NativeServices(ctx, this.runtime.perf);
      this.runtime.services = services;
      services.initialize().catch((_e: Object): void => {
        // 目录创建失败由后续 IO 报错
      });
    }
    this.bridge = new HarmonyBridge(this.controller, ctx, services, this.runtime.perf);
    this.runtime.bridge = this.bridge;
    WindowBus.get().register('main', this.controller);
    this.bridge.warmup().catch((_e: Object): void => {
      // 预热失败不影响正常请求拦截
    });
    // 接续弹窗必须跟随当前可见页面：主页重新可见时把上下文切回主窗口
    HandoffManager.get().setActiveUIContext(this.getUIContext());
  }

  aboutToDisappear(): void {
    if (this.viewportGuard !== null) {
      this.viewportGuard.dispose();
      this.viewportGuard = null;
    }
    WindowBus.get().unregister('main', this.controller);
    this.runtime.webReady = false;
  }

/**
  *
 * 承接网页 alert/confirm。
 * 华为开发者文档明确：ArkWeb 不提供默认网页对话框，页面调用 alert/confirm/prompt 时
 * 必须由应用侧 onAlert/onConfirm/onPrompt 自行弹窗并回传 JsResult；否则内核按
 * 「用户取消」处理——window.confirm 恒为 false。主页若不承接，主页脚本里的
 * confirm 同样会被静默取消。弹窗必须经 UIContext.getPromptAction（全局 API 在
 * Web 回调链中无法追踪 UIContext）。弹窗失败时按「取消」处理。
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
 * 保证调用方拿到字符串而不是挂起。
 */
  private handleWebPrompt(event: WebDialogEvent | null | undefined): boolean {
    if (event && event.result) {
      try { event.result.handlePromptConfirm(event.value ? event.value : ''); } catch (_e) { /* 已关闭 */ }
      return true;
    }
    return false;
  }

  build() {
    Stack() {
      Web({ src: VIRTUAL_ORIGIN + '/index.html', controller: this.controller })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(true)
        .imageAccess(true)
        // 虚拟域名 https://neowarp.local 下的相对路径图片（svg/png/webp）属于
        // HTTP(S) 图片；若设为 false，ArkWeb 会在请求到达 onInterceptRequest
        // 之前直接拒载，导致编辑器工具栏图标/控制按钮/扩展图片全部破图。
        // 离线保证不受影响：任何外部请求仍由 HarmonyBridge.intercept 返回空响应。
        .onlineImageAccess(true)
        .mixedMode(MixedMode.None)
        .zoomAccess(false)
        // 固定文本缩放为 100%：ArkWeb 默认跟随系统「字体大小/显示大小」辅助设置，
        // 用户在系统上调大字号后某些页面整体 UI（Scratch GUI 大量用 rem/em）会被放大，
        // 表现为「偶尔打开页面 UI 过大」。锁定 100 保证与 Windows 版一致的视觉尺寸。
        .textZoomRatio(100)
        // 折叠屏展开内屏后 ArkWeb UA 可能不含 Mobile，默认会忽略 meta viewport 导致页面整体放大。
        // 显式 metaViewport(true) 强制解析 width=device-width, initial-scale=1，initialScale(100) 固定 100%。
        .metaViewport(true)
        .initialScale(100)
        .horizontalScrollBarAccess(false)
        .verticalScrollBarAccess(false)
        .backgroundColor(Color.White)
        // 华为文档《加速Web页面的访问 · 预编译JavaScript生成字节码缓存》：
        // controller 绑定后异步预编译热 JS（编辑器主包/运行时），后台执行不阻塞
        // 页面加载；E-Tag 与 intercept 响应一致，缓存命中后省去解析编译时间。
        .onControllerAttached((): void => {
          if (this.bridge !== null) {
            this.bridge.precompileHotScripts(this.controller);
          }
        })
        // 沉浸式（华为开发者文档·方案三）：仅靠窗口级 setWindowLayoutFullScreen
        // 只会把布局范围扩到全屏，Web 组件仍默认避让状态栏/导航条，上下留黑边。
        // 必须让 Web 组件本身扩展到 SYSTEM 安全区的 TOP/BOTTOM，页面才会真正铺满。
        .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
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
        // 网页 alert/confirm/prompt 由原生弹窗承接（详见 handleWebAlert）
        .onAlert((event: WebDialogEvent | undefined): boolean => this.handleWebAlert(event))
        .onConfirm((event: WebDialogEvent | undefined): boolean => this.handleWebConfirm(event))
        .onPrompt((event: WebDialogEvent | undefined): boolean => this.handleWebPrompt(event))
        .onPageBegin(() => {
          this.runtime.webReady = false;
        })
        .onPageEnd(() => {
          this.runtime.webReady = true;
          // 文件关联（华为文档 viewData + FileOpen）：冷启动由 EntryAbility
          // 保存 want.uri，页面就绪后复制进沙箱并用对应编辑器打开。
          if (this.runtime.pendingOpenUri.length > 0) {
            const uri: string = this.runtime.pendingOpenUri;
            this.runtime.pendingOpenUri = '';
            HandoffManager.get().importExternalFile(uri);
          }
          if (this.viewportGuard !== null) {
            this.viewportGuard.onPageEnd();
          }
        })
        .onAreaChange((oldValue: Area, newValue: Area): void => {
          if (this.viewportGuard !== null && typeof newValue.width === 'number') {
            this.viewportGuard.onAreaChange(newValue.width);
          }
        })
        .width('100%')
        .height('100%')
    }
    .width('100%')
    .height('100%')
    // 根节点同步扩展，保证 Web 背后的容器底色也铺到安全区，避免边角透出黑底
    .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
    .backgroundColor(Color.White)
  }
}
