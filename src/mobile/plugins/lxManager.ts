import { z } from "zod/v4";
import { PLATFORM_SHORT_NAME } from "@shared/types/platform";
import type {
  LxSourceSummary,
  PluginInfo,
  PluginManifest,
  PluginQuality,
} from "@shared/types/plugin";

const labels = {
  wy: PLATFORM_SHORT_NAME.netease,
  tx: PLATFORM_SHORT_NAME.qqmusic,
  kg: PLATFORM_SHORT_NAME.kugou,
};
const qualities: PluginQuality[] = ["lq", "sq", "hq", "lossless", "hi-res"];

/** 仅用于未执行脚本的预览和旧版禁用记录，运行后以协议注册结果为准 */
export const looksLikeLx = (source: string, manifest: PluginManifest): boolean => {
  if (manifest.type !== "source" || manifest.marketSource || manifest.id.startsWith("q3cc."))
    return false;
  const code = source.replace(/^\s*\/\*[\s\S]*?\*\//, "");
  return (
    !/\bsplayer\s*\.\s*(register|on)\s*\(/.test(code) &&
    /\blx\s*(?:\.\s*(?:on|send|request|EVENT_NAMES|utils)\b|\[)|\b(?:window|globalThis|self)\s*(?:\.\s*lx\b|\[\s*["']lx["']\s*\])|\}\s*=\s*lx\b/.test(
      code,
    )
  );
};

/** 不向管理器传递音源名称、标识、地址、源码、用户设置或原始错误文本 */
export const summarizeLxSource = (info: PluginInfo): LxSourceSummary => {
  const { status } = info;
  const summary: LxSourceSummary = {
    state: info.enabled ? status.state : "disabled",
    network: info.permissions?.network === true,
    sources: [],
  };
  if (status.state !== "ready") return summary;
  for (const key of ["wy", "tx", "kg"] as const) {
    const source = status.sources[key];
    if (!Array.isArray(source?.actions) || !source.actions.includes("musicUrl")) continue;
    summary.sources.push({
      key,
      label: labels[key],
      qualities: qualities.filter(
        (quality) => Array.isArray(source.qualities) && source.qualities.includes(quality),
      ),
    });
  }
  // 只标出额外平台的存在，不外发用户脚本自定义的 key。
  if (Object.keys(status.sources).length > summary.sources.length)
    summary.sources.push({ key: "other", label: "", qualities: [] });
  return summary;
};

export const reportsSchema = z.array(
  z.object({
    status: z.enum([
      "compatible",
      "partial",
      "noQuality",
      "unsupported",
      "blocked",
      "disabled",
      "error",
      "loading",
    ]),
    details: z.string().max(512),
  }),
);
