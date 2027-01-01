import { util } from '@kit.ArkTS';

export interface StageFramePayload {
  jpeg?: string;
  w?: number;
  h?: number;
}

export interface StageFrameSnapshot {
  bytes: ArrayBuffer;
  seq: number;
  width: number;
  height: number;
}

/**
 * SOLO 放大舞台最新帧内存缓存（单例）。
 *
 * 背景：旧链路把每帧 JPEG base64 塞进 RPC evt 经 ch.postMessage 镜像 →
 * invoke('bus','publish') → WindowBus.broadcast 把所有窗口 runJavaScript 注入大字符串脚本，
 * UI 线程排队积压导致「几秒才一帧」。
 * 现改为拉取模型：编辑器只把编码好的 JPEG base64 单向提交进来（无 runJavaScript 回执），
 * 原生解码后仅存这里；SOLO 弹层经同源拦截端点 /__nw-stage-frame/ 按需拉字节，
 * 上一张画完才拉下一张，帧永不积压。
 */
export class StageFrameStore {
  private static instance: StageFrameStore | null = null;
  private bytes: ArrayBuffer = new ArrayBuffer(0);
  private seq: number = 0;
  private width: number = 0;
  private height: number = 0;

  private constructor() {
  }

  static get(): StageFrameStore {
    if (StageFrameStore.instance === null) {
      StageFrameStore.instance = new StageFrameStore();
    }
    return StageFrameStore.instance;
  }

  /** 提交最新一帧 JPEG（base64 正文，不含 data: 前缀）；成功返回新序号 */
  submit(jpegBase64: string, width: number, height: number): number {
    if (jpegBase64.length === 0 || jpegBase64.length > 8 * 1024 * 1024) {
      return this.seq;
    }
    try {
      const bytes: Uint8Array = new util.Base64Helper().decodeSync(jpegBase64);
      if (bytes.length <= 0) {
        return this.seq;
      }
      // 独立 ArrayBuffer 拷贝：与桥入参解耦，缓存读出不持有临时缓冲
      const copy: ArrayBuffer = new ArrayBuffer(bytes.length);
      new Uint8Array(copy).set(bytes);
      this.bytes = copy;
      this.width = width > 0 ? width : 0;
      this.height = height > 0 ? height : 0;
      this.seq++;
      return this.seq;
    } catch (_e) {
      return this.seq;
    }
  }

  getSnapshot(): StageFrameSnapshot {
    return {
      bytes: this.bytes,
      seq: this.seq,
      width: this.width,
      height: this.height
    };
  }
}
