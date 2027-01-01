/**
*
 * 跨窗口消息总线（原生侧）
 *
 * Windows 版各 BrowserWindow 通过主进程 IPC 互通；HarmonyOS 上每个子窗口是
 * 独立的 ArkWeb 实例，BroadcastChannel 不跨 WebView 共享，因此由原生层把
 * Web 侧 RPC 消息镜像转发给所有窗口，保证与桌面版等价的功能联动
 * （设置改主题、AI 面板取编辑器代码、扩展编辑器回传结果等）。
 */

import { webview } from '@kit.ArkWeb';

/** ArkWeb 会把前端回传的 string 再包一层 JSON 编码（"false"→"\"false\""）；剥掉外层引号还原原始文本 */
function unwrapQuotedJson(text: string): string {
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const decoded: string = JSON.parse(text) as string;
      return typeof decoded === 'string' ? decoded : text;
    } catch (_e) {
      return text;
    }
  }
  return text;
}

export class WindowBus {
  private static instance: WindowBus = new WindowBus();
  private controllers: Map<string, webview.WebviewController> = new Map<string, webview.WebviewController>();

  private constructor() {}

  static get(): WindowBus {
    return WindowBus.instance;
  }

  register(id: string, controller: webview.WebviewController): void {
    this.controllers.set(id, controller);
  }

  /** 注销窗口；传入 controller 时仅当仍是当前注册的实例才删除，避免旧页面晚销毁误删新页面 */
  unregister(id: string, controller: webview.WebviewController | null = null): void {
    if (controller !== null && this.controllers.get(id) !== controller) {
      return;
    }
    this.controllers.delete(id);
  }

  /** 向全部已注册窗口注入脚本；excludeId 用于跳过发起方 */
  broadcast(script: string, excludeId: string = ''): void {
    this.controllers.forEach((controller: webview.WebviewController, id: string): void => {
      if (id === excludeId) {
        return;
      }
      controller.runJavaScript(script).catch((_e: Object): void => {
        // 页面尚未就绪时丢弃，下一次事件会补偿
      });
    });
  }

  /** 定向注入：只发给指定窗口（如编辑器保存后只清自己的 dirty 标记） */
  sendTo(id: string, script: string): void {
    const controller = this.controllers.get(id);
    if (controller === undefined) {
      return;
    }
    controller.runJavaScript(script).catch((_e: Object): void => {
      // 页面尚未就绪时丢弃
    });
  }

  /**
   * 执行指定窗口的 JS 表达式并取回字符串结果；失败/无结果返回空串。
   * 双路取值：runJavaScriptExt 失败或拿不到结果时回退经典 runJavaScript——
   * 真机上 Ext 路径存在返回空的情况，而经典路径是全项目广播
   * （broadcast/sendTo）一直在用的通道。配合页面端统一返回
   * JSON.stringify(...) 的约定，调用方拿到的就是干净的 JSON 文本。
   */
  runForResult(id: string, script: string): Promise<string> {
    const controller = this.controllers.get(id);
    if (controller === undefined) {
      return Promise.resolve('');
    }
    return this.evalViaExt(controller, script).then((value: string): Promise<string> => {
      if (value.length > 0) {
        return Promise.resolve(value);
      }
      return this.evalViaClassic(controller, script);
    });
  }

  private evalViaExt(controller: webview.WebviewController, script: string): Promise<string> {
    return controller.runJavaScriptExt(script).then((res: webview.JsMessageExt): string => {
      const errDesc: string | null = res.getErrorDescription();
      if (errDesc !== null && errDesc.length > 0) {
        return '';
      }
      if (res.getType() !== webview.JsMessageType.STRING) {
        return '';
      }
      return unwrapQuotedJson(res.getString());
    }).catch((_e: Object): string => {
      return '';
    });
  }

  private evalViaClassic(controller: webview.WebviewController, script: string): Promise<string> {
    return controller.runJavaScript(script).then((raw: string): string => {
      if (raw === null || raw === undefined) {
        return '';
      }
      const text: string = String(raw);
      if (text.length === 0 || text === 'null' || text === 'undefined') {
        return '';
      }
      return unwrapQuotedJson(text);
    }).catch((_e: Object): string => {
      return '';
    });
  }
}
