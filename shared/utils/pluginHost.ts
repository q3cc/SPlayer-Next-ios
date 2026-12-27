import { z } from "zod/v4";
import type { ApisApi } from "@shared/types/apis";
import type { HostCallMethod, PluginGrant } from "@shared/types/plugin";

const AUTH_RESPONSE_FIELDS = new Set([
  "cookie",
  "cookies",
  "setcookie",
  "authorization",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "viptoken",
  "musicu",
  "musica",
  "musickey",
  "skey",
  "pskey",
  "pt4token",
  "sessionkey",
]);

/**
 * 桌面与移动端共用相同的宿主方法授权规则
 * @param method - 插件调用的方法
 * @returns 每次调用需要检查的权限
 */
export const requiredPluginGrant = (method: HostCallMethod): PluginGrant | undefined =>
  method === "request" || method === "music.searchOnline"
    ? "network"
    : method === "music.searchLibrary"
      ? "library"
      : method === "api.call"
        ? "api"
        : method === "notify"
          ? "ui"
          : method.startsWith("player.")
            ? "control"
            : undefined;

/**
 * 校验插件接口参数并从返回数据中剔除登录凭据
 * @param call - 当前平台的业务请求实现
 * @param args - 插件传入的音乐平台、接口名与请求参数
 */
export const callPluginApi = async (call: ApisApi["call"], args: unknown[]): Promise<unknown> => {
  const platform = z.enum(["netease", "qqmusic", "kugou"]).parse(args[0]);
  const name = z.string().min(1).max(256).parse(args[1]);
  const params = z.record(z.string(), z.unknown()).parse(args[2] ?? {});
  // 业务接口完整复用，但不能把宿主登录态发送到插件指定的服务器。
  for (const key of ["cookie", "domain", "proxy", "headers"]) {
    if (Object.hasOwn(params, key)) throw new Error(`Host API does not accept ${key}`);
  }
  /**
   * 递归移除插件接口响应中的认证凭据
   * @param value - 原始响应或嵌套字段
   * @returns 保留业务数据的响应副本
   */
  const omitCredentials = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(omitCredentials);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !AUTH_RESPONSE_FIELDS.has(key.replace(/[-_]/g, "").toLowerCase()))
        .map(([key, item]) => [key, omitCredentials(item)]),
    );
  };
  return omitCredentials(await call(platform, name, params));
};
