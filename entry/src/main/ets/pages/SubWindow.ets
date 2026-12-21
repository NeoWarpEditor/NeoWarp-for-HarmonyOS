/**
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
import { BRIDGE_OBJECT_NAME, VIRTUAL_ORIGIN } from '../common/Constants';
import { SubWindowManager, SubWindowConfig } from '../window/SubWindowManager';
import { HandoffManager } from '../handoff/HandoffManager';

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
    let config: SubWindowConfig | null = null;
    // 【0.0.37】页面模式配置优先从原生按顺序下发的队列取：多次压栈同一页面时
    // router.getParams() 可能返回上一次残留参数（第二页 SOLO 显示成编辑器），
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
    // 【0.0.19】编辑器内点「接续」没反应的根因：原生弹窗绑的是主窗口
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
  }

  /**
   * 顶部安全区（vp）。非 2in1 主窗口已设 setWindowSystemBarEnable([]) 隐藏
   * 状态栏/导航条，系统栏不占位，返回条直接贴顶即可，无需额外避让。
   */
  private readTopAvoid(): number {
    return 0;
  }

  /**
   * 仅这三类「可编辑内容」的窗口在返回前需要未保存提示：
   *  - Scratch 编辑器：key=editor / url=gui/gui.html 或 gui/index.html
   *  - 扩展编辑器：key=extension-editor / extension-from-handoff / blocks-preview
   *  - 图片编辑器：key=image-editor / url=image-editor/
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
   * 应用内返回：有未保存更改时先弹确认框。
   * dirty 标记由 Web 侧维护（编辑器 setChanged / 通用输入监听；保存成功自动清除）。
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
    // 非编辑器页面（设置/接续/协作/任务管理器等）没有"未保存"概念，直接返回，
    // 不跑 dirty 检测、更不弹确认框。
    if (!this.isEditorWindow) {
      close();
      return;
    }
    // 未保存时弹确认框。检测脚本可能失败，失败一律按「可能有未保存内容」处理，
    // 绝不因检测异常而直接关闭页面导致代码丢失。
    const confirmAndMaybeClose = (dirty: boolean): void => {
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
      // 华为文档：showDialog 需经 UIContext.getPromptAction() 获取对象再调用，
      // 全局 promptAction.showDialog 在异步回调链中可能无法追踪 UIContext。
      this.getUIContext().getPromptAction().showDialog(options).then((response: promptAction.ShowDialogSuccessResponse) => {
        if (response.index === 1) {
          // 放弃并返回
          close();
        } else if (response.index === 0) {
          // 保存并返回【0.0.17 修复】：
          // 旧实现派发保存后 600ms 无条件 close，异步写盘 / 新项目保存位置选择器
          // 来不及完成 → 表现为"点了保存并返回，实际没保存就返回了"。
          // 新实现：Web 侧 __NW_SAVE_AND_RETURN() 负责在真正保存落盘后自行关闭窗口
          // （新项目会先弹原生保存位置选择器）。原生此处不再强制关闭，避免中断写入；
          // 若 Web 侧未能关闭（保存被取消/异常），页面保留、不丢代码。
          self.controller.runJavaScript(
            'if (window.__NW_SAVE_AND_RETURN) { window.__NW_SAVE_AND_RETURN(); true; } else { false; }'
          ).catch((_e: Object) => { /* 保存不可用时保留页面 */ });
        }
        // index===2（继续编辑）：不关闭
      }).catch((_e: Object) => { /* 取消则留在页面 */ });
    };
    try {
      // 明确返回字符串，避免 JSValue 类型判断的不确定性
      this.controller.runJavaScriptExt(
        'String(typeof window.__NW_HAS_UNSAVED === "function" ? ' +
        'window.__NW_HAS_UNSAVED() : (window.__NW_DIRTY === true))'
      ).then((res) => {
        let dirty: boolean = true; // 解析失败时保守处理
        try {
          const raw: string = res.getString();
          dirty = raw !== 'false'; // 只有明确返回 "false" 才视为无未保存内容
        } catch (_e) {
          dirty = true;
        }
        confirmAndMaybeClose(dirty);
      }).catch((_e: Object) => {
        // 检测失败：保守弹框，绝不直接关闭丢代码
        confirmAndMaybeClose(true);
      });
    } catch (_e) {
      confirmAndMaybeClose(true);
    }
  }

  aboutToDisappear(): void {
    if (this.topColorSink !== null) {
      SubWindowManager.get().unregisterTopColorSink(this.busId);
      this.topColorSink = null;
    }
    SubWindowManager.get().unregisterPageReloader(this.busId);
    WindowBus.get().unregister(this.busId);
    SubWindowManager.get().onWindowDestroyed(this.busId);
    HandoffManager.get().resetActiveUIContext();
  }

  /** 系统返回键/手势：有未保存更改时同样走确认框（goBack 内处理），消费本次返回 */
  onBackPress(): boolean {
    if (!this.pageMode) {
      return false;
    }
    this.goBack();
    return true;
  }

  build() {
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
