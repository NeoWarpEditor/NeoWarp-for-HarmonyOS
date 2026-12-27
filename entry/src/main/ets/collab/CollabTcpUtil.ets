/**
 * CollabTcpUtil —— 按华为 Network Kit 官方文档封装的 TCP 发送与 socket 参数工具
 *
 * 官方文档依据（@ohos.net.socket）：
 *  - TCPSendOptions.data 类型为 string | ArrayBuffer（不接受 Uint8Array，传入会在真机报 401 Parameter error）
 *  - TCPExtraOptions（继承 ExtraOptionsBase）：默认 TCPNoDelay=false、sendBufferSize/receiveBufferSize=8192，
 *    且必须在 connect 或 listen 成功后调用 setExtraOptions
 *  - 同一 socket 并发调用 send 底层多线程异步执行，需应用侧串行化以保证 WebSocket 帧边界字节序
 */
import { socket } from '@kit.NetworkKit';

/** 把任意 Uint8Array（含 subarray 视图）精确拷贝为独立 ArrayBuffer（byteOffset=0，长度严格相等） */
export function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out: Uint8Array = new Uint8Array(bytes.byteLength);
  out.set(bytes, 0);
  return out.buffer;
}

export function tcpExtraOptions(): socket.TCPExtraOptions {
  const extra: socket.TCPExtraOptions = {
    TCPNoDelay: true,
    keepAlive: true,
    receiveBufferSize: 262144,
    sendBufferSize: 262144
  };
  return extra;
}

/** 客户端 TCPSocket：connect 成功后调用，失败不影响主流程 */
export function applyTcpClientOptions(sock: socket.TCPSocket): void {
  try {
    sock.setExtraOptions(tcpExtraOptions()).catch((_e: Object) => { /* 忽略 */ });
  } catch (_e) { /* 同步异常忽略 */ }
}

/** 服务端 TCPSocketServer：listen 成功后调用，失败不影响主流程 */
export function applyTcpServerOptions(srv: socket.TCPSocketServer): void {
  try {
    srv.setExtraOptions(tcpExtraOptions()).catch((_e: Object) => { /* 忽略 */ });
  } catch (_e) { /* 同步异常忽略 */ }
}

/** 串行发送队列：同一 socket 的所有 send/close 严格按入队顺序执行，避免 WS 帧交错或尾包被 close 截断 */
export class TcpSendQueue {
  private tail: Promise<void> = Promise.resolve();

  enqueue(sendTask: () => Promise<void>): void {
    this.tail = this.tail.then((): Promise<void> => {
      return sendTask();
    }).catch((_e: Object) => { /* 单次失败不断链 */ });
  }
}
