/**
 * 独立功能窗口页面 —— 等价 Windows 版的一个 BrowserWindow。
 * 页面内只有一个铺满的 ArkWeb，所有可见内容均由离线站点渲染，
 * 标题栏/边框/按钮交给系统窗口装饰，不叠加任何 ArkUI 界面元素。
 */

import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { router } from '@kit.ArkUI';
import { HarmonyBridge } from '../bridge/HarmonyBridge';
import { NativeServices } from '../bridge/NativeServices';
import { Runtime } from '../common/Runtime';
import { WindowBus } from '../common/WindowBus';
import { BRIDGE_OBJECT_NAME, VIRTUAL_ORIGIN } from '../common/Constants';
import { SubWindowManager, SubWindowConfig } from '../window/SubWindowManager';

@Entry
@Component
struct SubWindow {
  private controller: webview.WebviewController = new webview.WebviewController();
  private bridge: HarmonyBridge | null = null;
  private busId: string = '';
  // 页面模式（平板/手机）：由 router params 驱动，展示应用内返回条；
  // 子窗口模式（2in1 PC）：由 pending 队列驱动，无返回条（用系统标题栏）。
  private pageMode: boolean = false;
  @State private src: string = '';
  @State private barTitle: string = '';
  @State private topSafe: number = 0;

  aboutToAppear(): void {
    let config: SubWindowConfig | null = null;
    // 优先页面模式：从 router 参数取配置（平板/手机应用内全屏页面）
    const params: object | undefined = router.getParams() as object | undefined;
    if (params !== undefined && params !== null && (params as Record<string, Object>)['pageMode'] === true) {
      this.pageMode = true;
      const p: Record<string, Object> = params as Record<string, Object>;
      config = {
        key: String(p['key'] ?? ''),
        title: String(p['title'] ?? ''),
        url: String(p['url'] ?? ''),
        width: Number(p['width'] ?? 0),
        height: Number(p['height'] ?? 0)
      };
      this.barTitle = config.title;
      // 沉浸式隐藏系统栏后，给返回条留出顶部安全区，避免与状态栏手势重叠
      this.topSafe = this.readTopAvoid();
    } else {
      // 子窗口模式：从管理器 pending 队列取配置（2in1 PC 自由窗口）
      config = SubWindowManager.get().consumeConfig();
    }
    if (config === null) {
      return;
    }
    this.busId = config.key;
    // fragment 不影响 rawfile 路径解析，同时把窗口 key 交给 Web 侧桥接层
    this.src = VIRTUAL_ORIGIN + '/' + config.url + '#nwwin=' + encodeURIComponent(config.key);
    const ctx = getContext(this) as common.UIAbilityContext;
    const services: NativeServices | null = Runtime.get().services;
    if (services !== null) {
      this.bridge = new HarmonyBridge(this.controller, ctx, services, Runtime.get().perf);
    }
    WindowBus.get().register(this.busId, this.controller);
  }

  /**
   * 顶部安全区（vp）。非 2in1 主窗口已设 setWindowSystemBarEnable([]) 隐藏
   * 状态栏/导航条，系统栏不占位，返回条直接贴顶即可，无需额外避让。
   */
  private readTopAvoid(): number {
    return 0;
  }

  /** 应用内返回：页面模式退栈；子窗口模式是否由系统装饰处理 */
  private goBack(): void {
    if (this.pageMode) {
      SubWindowManager.get().closePage(this.busId);
    } else {
      router.back();
    }
  }

  aboutToDisappear(): void {
    WindowBus.get().unregister(this.busId);
    SubWindowManager.get().onWindowDestroyed(this.busId);
  }

  build() {
    Column() {
      // 页面模式（平板/手机）：应用内返回条，替代非 2in1 形态缺失的系统标题栏三键
      if (this.pageMode) {
        Row() {
          Row() {
            Text('‹')
              .fontSize(30)
              .fontColor('#ffffff')
              .margin({ right: 6, bottom: 3 })
            Text('返回')
              .fontSize(16)
              .fontColor('#ffffff')
          }
          .onClick((): void => { this.goBack(); })
          .padding({ left: 8, right: 12, top: 4, bottom: 4 })
          .borderRadius(16)

          Text(this.barTitle)
            .fontSize(16)
            .fontWeight(FontWeight.Medium)
            .fontColor('#ffffff')
            .layoutWeight(1)
            .textAlign(TextAlign.Center)
            .margin({ right: 64 })
        }
        .width('100%')
        .height(44 + this.topSafe)
        .padding({ top: this.topSafe, left: 8, right: 8 })
        .backgroundColor('#f5483b')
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
          .width('100%')
          .layoutWeight(1)
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(Color.White)
    .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
}
