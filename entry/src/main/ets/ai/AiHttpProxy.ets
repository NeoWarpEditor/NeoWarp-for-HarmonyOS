/**
*
 * AI HTTP 转发（设置页「获取可用模型 / 测试连接」的出网通道）
 *
 * 桌面版这类请求经 tw-ai-proxy 由主进程转发（无跨域限制）；鸿蒙 ArkWeb
 * 没有该自定义协议的处理器，页面直连 fetch 又受同源策略约束 —— 自建 /
 * 中转端点普遍不返回 Access-Control-Allow-Origin，获取模型列表与测试
 * 连接会以 network error 静默失败（预置大厂 API 因响应自带跨域许可而
 * 正常，正是「预置可用、自定义不可用」的成因）。
 * 这里用 Network Kit 的 http 能力在原生侧转发一次：原生 HTTP 不受 ArkWeb
 * 同源策略约束，Authorization 等请求头原样携带，密钥不出本机。
 */

import { http } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';

/** 结构化结果：网络层失败时 ok=false 并给出原因，HTTP 状态码原样透传 */
export interface AiHttpProxyResult {
  ok: boolean;
  status: number;
  contentType: string;
  body: string;
  error: string;
}

export interface AiHttpProxyArgs {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export class AiHttpProxy {
  /**
   * 转发一次 HTTP 请求：GET 取模型列表、POST 做连通性测试。
   * headers 为键值对（含 Authorization / x-api-key 等）；body 仅 POST 携带；
   * 超时毫秒数作用于连接与读取两阶段。返回结果供页面伪 Response 直接消费。
   */
  static async request(args: AiHttpProxyArgs): Promise<AiHttpProxyResult> {
    const url: string = typeof args.url === 'string' ? args.url : '';
    if (url.length === 0 || !/^https?:\/\//i.test(url)) {
      const bad: AiHttpProxyResult = { ok: false, status: 0, contentType: '', body: '', error: '无效的请求地址' };
      return bad;
    }
    const isPost: boolean = typeof args.method === 'string' && args.method.toUpperCase() === 'POST';
    const timeout: number = args.timeoutMs !== undefined && args.timeoutMs > 0 && args.timeoutMs <= 60000
      ? args.timeoutMs : 15000;
    const req: http.HttpRequest = http.createHttp();
    const emptyHeaders: Record<string, string> = {};
    try {
      const options: http.HttpRequestOptions = {
        method: isPost ? http.RequestMethod.POST : http.RequestMethod.GET,
        header: args.headers !== undefined ? args.headers : emptyHeaders,
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: timeout,
        readTimeout: timeout,
        usingCache: false
      };
      if (isPost && typeof args.body === 'string' && args.body.length > 0) {
        options.extraData = args.body;
      }
      const resp: http.HttpResponse = await req.request(url, options);
      const done: AiHttpProxyResult = {
        ok: true,
        status: resp.responseCode,
        contentType: AiHttpProxy.pickContentType(resp.header),
        body: typeof resp.result === 'string' ? resp.result : '',
        error: ''
      };
      return done;
    } catch (e) {
      const err = e as BusinessError;
      const failed: AiHttpProxyResult = {
        ok: false,
        status: 0,
        contentType: '',
        body: '',
        error: `网络请求失败（code ${err.code}）：${err.message}`
      };
      return failed;
    } finally {
      req.destroy();
    }
  }

  /** 从响应头里找 content-type（键大小写不保证，逐键比较；找不到按空处理） */
  private static pickContentType(header: Object): string {
    try {
      const keys: string[] = Object.keys(header);
      const map = header as Record<string, string>;
      for (const k of keys) {
        if (k.toLowerCase() === 'content-type') {
          const v: string | undefined = map[k];
          return typeof v === 'string' ? v : '';
        }
      }
    } catch (_e) {
      // 头部形状异常时按无类型处理
    }
    return '';
  }
}
