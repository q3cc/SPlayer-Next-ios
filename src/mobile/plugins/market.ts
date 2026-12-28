import { createHash } from "node:crypto";
import { z } from "zod/v4";
import { INSTALL_URL_MAX_SIZE, PLUGIN_REGISTRY_URL } from "@shared/defaults/plugin-api";
import type { MarketPlugin, PluginMarketSource } from "@shared/types/plugin";
import { parsePluginScript, type LoadedScript } from "@shared/utils/pluginScript";
import { fetchPluginScript, requestPlugin } from "./network";
import registry from "./bundled/registry.json";
import bundledManager from "./bundled/q3cc.lx-manager.js.txt?raw";

const personalRoot = "https://raw.githubusercontent.com/q3cc/SPlayer-Plugins/main/";
const officialRoot = "https://raw.githubusercontent.com/SPlayer-Dev/plugins/main/";
const marketEntry = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i),
  version: z.string().min(1).max(36),
  name: z.string().max(128).optional(),
  author: z.string().max(128).optional(),
  description: z.string().max(1024).optional(),
  homepage: z.string().max(2048).optional(),
  updateUrl: z.string(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const marketSchema = z.object({
  schema: z.unknown().optional(),
  count: z.number().int().optional(),
  plugins: z.array(marketEntry).max(512),
});

/** 解析用户选择的脚本，解压前后均检查移动端大小限制 */
export const parseMobileScript = (raw: string): LoadedScript => {
  if (new TextEncoder().encode(raw).length > INSTALL_URL_MAX_SIZE) throw new Error("插件文件过大");
  const script = parsePluginScript(raw);
  if (script.decompressed && new TextEncoder().encode(script.source).length > INSTALL_URL_MAX_SIZE)
    throw new Error("插件解压后过大");
  return script;
};

/** 将插件 ID 限定在各自的仓库路径内，拒绝重复、跨源或不完整的个人索引 */
const validateMarket = (body: unknown, market: PluginMarketSource): MarketPlugin[] => {
  const result = marketSchema.safeParse(body);
  if (!result.success) throw new Error("插件列表格式无效");
  const { plugins, schema, count } = result.data;
  const personal = market === "q3cc";
  if (personal && (schema !== 1 || count !== plugins.length || plugins.length > 128))
    throw new Error("个人市场索引无效");
  const seen = new Set<string>();
  return plugins.map((item) => {
    const id = item.id.toLowerCase();
    const base = personal ? personalRoot : officialRoot;
    if (
      seen.has(id) ||
      id.startsWith("q3cc.") !== personal ||
      item.updateUrl !== base + "plugins/" + item.id + ".js" ||
      (personal &&
        (!/^q3cc\.[a-z0-9][a-z0-9._-]*$/.test(item.id) ||
          !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(item.version) ||
          !item.name ||
          !item.author ||
          !item.sha256))
    )
      throw new Error("插件市场条目无效");
    seen.add(id);
    return {
      ...item,
      name: item.name || item.id,
      author: item.author ?? "",
      description: item.description ?? "",
      homepage: item.homepage ?? "",
    };
  });
};

/** 只有个人源网络不可用时可以展示随包快照，畸形索引不能触发离线替代 */
export const readMarket = async (market: PluginMarketSource, allowBundled = true) => {
  if (market !== "official" && market !== "q3cc") throw new Error("未知插件市场");
  const personal = market === "q3cc";
  let response;
  try {
    response = await requestPlugin(
      personal ? personalRoot + "registry.json" : PLUGIN_REGISTRY_URL,
      { responseType: "json", ...(personal && { timeout: 5000 }) },
      undefined,
      "error",
    );
    if (response.status === 403 || response.status === 429 || response.status >= 500)
      throw new Error("HTTP " + response.status);
  } catch (error) {
    if (!personal || !allowBundled) throw error;
    return { plugins: validateMarket(registry, "q3cc"), bundled: true };
  }
  if (response.status !== 200) throw new Error("HTTP " + response.status);
  return { plugins: validateMarket(response.body, market), bundled: false };
};

/** 安装和更新均重新核对选中版本、摘要与更新地址，离线时仅允许匹配的内置文件 */
export const findMarketEntry = async (
  market: PluginMarketSource,
  id: string,
  version?: string,
  sha256?: string,
): Promise<MarketPlugin> => {
  const { plugins } = await readMarket(market, version !== undefined);
  const entry = plugins.find((item) => item.id.toLowerCase() === id.toLowerCase());
  if (
    !entry ||
    (version !== undefined && entry.version !== version) ||
    (sha256 !== undefined && sha256 !== entry.sha256)
  )
    throw new Error("插件市场条目已变更，请刷新后重试");
  return entry;
};

/** 仅在用户选择安装或索引存在新版本时读取脚本并核验内容 */
export const loadMarketScript = async (
  market: PluginMarketSource,
  entry: MarketPlugin,
): Promise<LoadedScript> => {
  const local = registry.plugins.find(
    (item) => item.id === entry.id && item.sha256 === entry.sha256,
  );
  const raw =
    market === "q3cc" && local?.id === "q3cc.lx-manager"
      ? bundledManager
      : await fetchPluginScript(entry.updateUrl, "error");
  if (entry.sha256 && createHash("sha256").update(raw).digest("hex") !== entry.sha256)
    throw new Error("插件文件完整性校验失败");
  const script = parseMobileScript(raw);
  const { manifest } = script;
  if (
    manifest.id !== entry.id.toLowerCase() ||
    manifest.version !== entry.version ||
    (market === "q3cc" &&
      (manifest.updateUrl !== entry.updateUrl ||
        manifest.name !== entry.name ||
        manifest.author !== entry.author))
  )
    throw new Error("插件文件与市场条目不匹配");
  manifest.installSource = "market";
  manifest.marketSource = market;
  manifest.updateUrl = entry.updateUrl;
  return script;
};
