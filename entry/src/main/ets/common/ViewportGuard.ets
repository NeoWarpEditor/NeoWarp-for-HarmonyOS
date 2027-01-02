/**
 * Viewport 视口守卫（折叠屏展开 / 分屏 / 窗口尺寸变化适配）
 *
 * 根因：ArkWeb 的 <meta name="viewport"> 是否解析取决于 User-Agent 是否含 "Mobile"。
 * 折叠屏展开内屏后 ArkWeb 默认 UA 去掉 Mobile（大屏桌面模式），meta viewport 被忽略，
 * 内核退回约 360 CSS px 的默认布局宽度，再按展开后的窗口宽度做整体缩放（实测约 1.92 倍），
 * 导致 Scratch 编辑器 UI 整体变大，同时 innerWidth 只有约 360px 而落入窄屏手机布局。
 *
 * 对策（双保险，零高频开销）：
 * 1. 组件侧统一显式 .metaViewport(true) + .initialScale(100)，强制解析 meta viewport。
 * 2. 页面加载完成及容器宽度变化（去抖 150ms）后做一次按需校准：
 *    仅当 visualViewport.scale 偏离 1 或 innerWidth 与容器 vp 宽明显不符时，重写 meta content
 *    触发内核重算 layout viewport；正常状态只读不写、不重排，绝不 reload 页面。
 */
import { webview } from '@kit.ArkWeb';

export class ViewportGuard {
  private controller: webview.WebviewController;
  private timerId: number = -1;
  private lastWidthVp: number = 0;

  constructor(controller: webview.WebviewController) {
    this.controller = controller;
  }

  public dispose(): void {
    if (this.timerId !== -1) {
      clearTimeout(this.timerId);
      this.timerId = -1;
    }
  }

  /** 容器尺寸变化回调：仅宽度发生有效变化（> 2vp）时去抖调度校准 */
  public onAreaChange(widthVp: number): void {
    if (!(widthVp > 0)) {
      return;
    }
    if (this.lastWidthVp > 0 && Math.abs(widthVp - this.lastWidthVp) < 2) {
      return;
    }
    this.lastWidthVp = widthVp;
    this.schedule(150, widthVp);
  }

  /** 页面加载完成：延迟 120ms 做一次轻量校准（覆盖窗口初始布局晚于 onPageEnd 的场景） */
  public onPageEnd(): void {
    this.schedule(120, this.lastWidthVp);
  }

  private schedule(delayMs: number, widthVp: number): void {
    if (this.timerId !== -1) {
      clearTimeout(this.timerId);
    }
    this.timerId = setTimeout((): void => {
      this.timerId = -1;
      this.calibrate(widthVp);
    }, delayMs);
  }

  private calibrate(widthVp: number): void {
    const expect: string = (widthVp > 0 ? widthVp : 0).toFixed(1);
    const script: string =
      "(function(){try{" +
      "var s=(window.visualViewport&&window.visualViewport.scale)?window.visualViewport.scale:1;" +
      "var w=window.innerWidth||0;" +
      "var expect=" + expect + ";" +
      "if(Math.abs(s-1)>0.05||(expect>0&&Math.abs(w-expect)>Math.max(32,expect*0.1))){" +
      "var m=document.querySelector('meta[name=viewport]');" +
      "if(!m){m=document.createElement('meta');m.setAttribute('name','viewport');(document.head||document.documentElement).appendChild(m);}" +
      "m.setAttribute('content','width=device-width, initial-scale=1.0, minimum-scale=1.0, maximum-scale=1.0, viewport-fit=cover');" +
      "}" +
      "}catch(e){}return true;})()";
    this.controller.runJavaScript(script).catch((_e: Object): void => {
      // 页面尚未就绪或控制器已销毁时忽略
    });
  }
}
