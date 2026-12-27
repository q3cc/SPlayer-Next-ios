import { createRequest } from "@main/apis/netease/core/request";
/** 移动端通过原生网络桥发送请求，无 Electron 会话 */
export const requestWithWebClient: typeof createRequest = (uri, data, options) =>
  createRequest(uri, data, { ...options, client: undefined });
/** 移动端使用统一的会话存储 */
export const resetWebClientSession = (): void => {};
