/**
*
 * NeoWarp EntryAbility · HarmonyOS 7 / API 26 · Stage 模型
 *
 * 职责：
 * - 预初始化 ArkWeb 引擎（冷启动优化）
 * - 建立原生服务与偏好存储目录
 * - 监听折叠状态 / 窗口尺寸 / 前后台 / 内存水位
 * - 文件关联（.sb3 / .sb2 / .sb / .np1 / .npnp / .viewsb3）拉起
 * - 折叠切换只更新 Runtime.snapshot，不重建任何 Web 组件
 */

import { UIAbility, Want, AbilityConstant, Configuration } from '@kit.AbilityKit';
import { window, display } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { common } from '@kit.AbilityKit';
import { NativeServices } from '../bridge/NativeServices';
import { HarmonyBridge } from '../bridge/HarmonyBridge';
import { Runtime } from '../common/Runtime';
import { DeviceProfile } from '../common/DeviceProfile';
import { SubWindowManager } from '../window/SubWindowManager';
import { HandoffManager } from '../handoff/HandoffManager';
import { NearShareManager } from '../share/NearShareManager';
import { VIRTUAL_ORIGIN } from '../common/Constants';

export default class EntryAbility extends UIAbility {
  private runtime: Runtime = Runtime.get();
  private mainWindow: window.Window | null = null;
  private foldListenerRegistered: boolean = false;

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    // 冷启动关键路径：在 UI 首帧之前把 Web 引擎拉起来
    // 华为开发者文档《加速Web页面的访问》：先 initializeWebEngine 初始化内核，
    // 再 prepareForPageLoad 对首页做预解析/预连接（第 2 参 true=预连接，
    // 第 3 参 numSockets 1~6）。首页为虚拟域名 + 本地 rawfile 拦截，预连接
    // 不会真实出网，但按文档完成内核级预热，缩短首次 onPageEnd 时延。
    // 多渲染子进程模式（官方 RenderProcessMode.MULTIPLE）：移动设备默认单进程共享渲染，
    // 编辑器窗口做舞台抓帧/编码时会连带冻住 SOLO 页；多进程后各 Web 组件独立渲染子进程，
    // 编辑器主线程再忙也不会传染 SOLO 页（需在 Web 组件初始化前设置，全局生效）。
    try {
      webview.WebviewController.setRenderProcessMode(webview.RenderProcessMode.MULTIPLE);
    } catch (_e) { /* 设备/版本不支持时保持默认模式 */ }
    try {
      webview.WebviewController.initializeWebEngine();
    } catch (_e) { /* 引擎已初始化 */ }
    try {
      webview.WebviewController.prepareForPageLoad(VIRTUAL_ORIGIN + '/index.html', true, 2);
    } catch (_e) { /* 预连接失败不影响加载 */ }

    DeviceProfile.probeInputDevices().catch((_e: Object) => { /* 探测失败按无键鼠处理 */ });
    const services = new NativeServices(this.context as common.UIAbilityContext, this.runtime.perf);
    this.runtime.services = services;
    services.initialize().catch((_e: Object) => { /* 目录创建失败由后续 IO 报错 */ });

    if (want.uri !== undefined && want.uri.length > 0) {
      this.runtime.pendingOpenUri = want.uri;
    }
  }

  onNewWant(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    if (want.uri !== undefined && want.uri.length > 0) {
      this.runtime.pendingOpenUri = want.uri;
      if (this.runtime.webReady) {
        // 热启动：文件管理器再次打开文件时直接导入并打开对应编辑器
        const uri: string = want.uri;
        this.runtime.pendingOpenUri = '';
        HandoffManager.get().importExternalFile(uri);
      }
    }
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    // 原生服务把窗口能力委托给真实子窗口管理器
    const services: NativeServices | null = this.runtime.services;
    if (services !== null) {
      services.attachHost(SubWindowManager.get());
    }
    windowStage.loadContent('pages/Index').then(() => {
      this.setupWindow(windowStage);
    }).catch((_e: Object) => { /* 加载失败由 Web 层错误回调兜底 */ });
  }

  private setupWindow(windowStage: window.WindowStage): void {
    try {
      const win: window.Window = windowStage.getMainWindowSync();
      this.mainWindow = win;
      // 保留系统窗口装饰（标题栏/关闭/最大化按钮），等价 Windows 版默认 frame
      try {
        win.setWindowDecorVisible(true);
      } catch (_e) { /* 手机/平板形态无系统装饰 */ }

      // 非 2in1（平板/手机/折叠屏）：沉浸式铺满，隐藏顶部状态栏与底部导航条，
      // 消除截图中的上下黑边。功能窗口改用应用内全屏页面 + 返回条（见
      // SubWindowManager），因此隐藏系统栏后仍可正常退出。
      // 2in1 PC：保留系统栏与自由窗口装饰，与桌面版一致。
      if (!SubWindowManager.get().isPcForm()) {
        // 华为开发者文档·窗口沉浸式：setWindowLayoutFullScreen 只扩展窗口布局范围，
        // 系统栏仍需单独处理。先隐藏状态栏/导航条；部分平板形态不允许隐藏时，
        // 下面的透明系统栏属性作为兜底，避免露出黑色系统栏造成上下黑边。
        try {
          win.setWindowLayoutFullScreen(true);
        } catch (_e) { /* 形态不支持沉浸式 */ }
        try {
          win.setWindowSystemBarEnable([]);
        } catch (_e) { /* 形态不支持隐藏系统栏 */ }
        try {
          const props: window.SystemBarProperties = {
            statusBarColor: '#00000000',
            navigationBarColor: '#00000000',
            statusBarContentColor: '#FF000000',
            navigationBarContentColor: '#FF000000'
          };
          win.setWindowSystemBarProperties(props);
        } catch (_e) { /* 形态不支持设置系统栏属性 */ }
      }

      SubWindowManager.get().attach(windowStage, this.context as common.UIAbilityContext, win);

      // 接续管理器：应用版本随全局版本更新；UIContext 用于原生确认框
      const handoff: HandoffManager = HandoffManager.get();
      handoff.attach(this.context as common.UIAbilityContext, win.getUIContext(), '1.0.0');

      // 鸿蒙专属碰一碰/隔空传送：绑定主窗口 id 后立即常驻注册监听。
      // 用户无需进入任何页面或点击按钮，应用运行期间始终可触发分享。
      NearShareManager.get().attach(
        this.context as common.UIAbilityContext, win.getWindowProperties().id);
      NearShareManager.get().enable('both');

      const rect = win.getWindowProperties().windowRect;
      this.refreshSnapshot(px2vp(rect.width), px2vp(rect.height));

      win.on('windowSizeChange', (size: window.Size) => {
        this.refreshSnapshot(px2vp(size.width), px2vp(size.height));
      });

      if (!this.foldListenerRegistered) {
        display.on('foldStatusChange', (_status: number) => {
          if (this.mainWindow !== null) {
            const r = this.mainWindow.getWindowProperties().windowRect;
            this.refreshSnapshot(px2vp(r.width), px2vp(r.height));
          }
        });
        this.foldListenerRegistered = true;
      }
    } catch (_e) {
      // 窗口能力不可用时退化为静态断点
      this.refreshSnapshot(840, 600);
    }
  }

  /** 形态仅用于原生性能调度；界面完全由 Web 响应式布局，不注入任何原生 UI */
  private refreshSnapshot(widthVp: number, heightVp: number): void {
    const snapshot = DeviceProfile.snapshot(widthVp, heightVp, display.getDefaultDisplaySync().densityDPI / 160);
    this.runtime.snapshot = snapshot;
    this.runtime.perf.applyForm(snapshot.form);
    // 不向 Web 注入形态/主题事件，保持与 Windows 版一致的界面来源
  }

/**
  *
 * 系统深浅色变化（用户切系统主题 / 定时自动切换）：当应用颜色模式为跟随系统
 * （COLOR_MODE_NOT_SET）时，把实际值广播给所有 ArkWeb，使「跟随系统」实时生效。
 */
  onConfigurationUpdate(config: Configuration): void {
    const services: NativeServices | null = this.runtime.services;
    if (services !== null) {
      services.notifySystemColorChanged(config);
    }
  }

  onForeground(): void {
    this.runtime.perf.onForeground();
    if (this.runtime.bridge !== null) {
      this.runtime.bridge.notifyVisibility(true);
    }
  }

  onBackground(): void {
    this.runtime.perf.onBackground();
    if (this.runtime.bridge !== null) {
      this.runtime.bridge.notifyVisibility(false);
    }
  }

  onMemoryLevel(level: AbilityConstant.MemoryLevel): void {
    this.runtime.perf.onMemoryLevel(Number(level));
  }

  onWindowStageDestroy(): void {
    // 常驻监听只在应用真正销毁时注销；窗口重建（折叠/配置变更）不中断分享。
    if (this.foldListenerRegistered) {
      try { display.off('foldStatusChange'); } catch (_e) { /* no-op */ }
      this.foldListenerRegistered = false;
    }
    this.mainWindow = null;
  }

  onDestroy(): void {
    NearShareManager.get().disable();
    this.runtime.webReady = false;
  }
}
