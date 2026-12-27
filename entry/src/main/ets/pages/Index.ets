/**
 * 主窗口 · 纯 ArkWeb 全屏容器
 *
 * 界面 100% 由离线 Web 站点渲染，与 Windows 版完全一致。
 * 原生侧不叠加标题栏、侧栏、任务面板、骨架屏、快捷键层等任何装饰；
 * 独立功能窗口由 SubWindowManager 以 OS 级子窗口承载。
 */

import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { HarmonyBridge } from '../bridge/HarmonyBridge';
import { NativeServices } from '../bridge/NativeServices';
import { Runtime } from '../common/Runtime';
import { WindowBus } from '../common/WindowBus';
import { BRIDGE_OBJECT_NAME, VIRTUAL_ORIGIN } from '../common/Constants';
import { HandoffManager } from '../handoff/HandoffManager';

@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  private bridge: HarmonyBridge | null = null;
  private runtime: Runtime = Runtime.get();

  aboutToAppear(): void {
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
    WindowBus.get().unregister('main', this.controller);
    this.runtime.webReady = false;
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
