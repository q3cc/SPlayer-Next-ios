import { createHash } from "node:crypto";
import { fetchPluginScript, requestPlugin } from "./network";
import { z } from "zod/v4";
import { PLATFORM_SHORT_NAME } from "@shared/types/platform";
import type {
  LxSourceSummary,
  LxPreset,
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

const presetSchema = z.strictObject({
  key: z.string().regex(/^[a-z0-9_-]{1,32}$/),
  name: z.string().trim().min(1).max(64),
  version: z.string().trim().min(1).max(36),
  platforms: z
    .array(z.enum(["netease", "qqmusic", "kugou"]))
    .min(1)
    .max(3),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

/** 只有通过市场校验的管理器才能声明预置目录，脚本无法传入任意 URL 或开关值 */
export const verifiedPresets = (manifest: PluginManifest, presets: unknown): LxPreset[] => {
  if (
    manifest.id !== "q3cc.lx-manager" ||
    manifest.marketSource !== "q3cc" ||
    manifest.type !== "control" ||
    !manifest.grant.includes("ui")
  )
    return [];
  const result = z.array(presetSchema).max(12).safeParse(presets);
  if (!result.success || new Set(result.data.map((item) => item.key)).size !== result.data.length)
    return [];
  return result.data;
};

/** 首次开启时下载指定提交；主站不可达时使用同一仓库的 GitHub Contents 接口 */
export const fetchPreset = async (preset: LxPreset): Promise<string> => {
  const path = preset.key + "/latest.js";
  let raw: string;
  try {
    raw = await fetchPluginScript(
      "https://raw.githubusercontent.com/pdone/lx-music-source/" + preset.revision + "/" + path,
      "error",
    );
  } catch {
    const result = await requestPlugin(
      "https://api.github.com/repos/pdone/lx-music-source/contents/" +
        path +
        "?ref=" +
        preset.revision,
      { headers: { Accept: "application/vnd.github.raw+json" }, timeout: 8000 },
      undefined,
      "error",
    );
    if (result.status !== 200 || typeof result.body !== "string")
      throw new Error("暂时无法下载预置音源，请稍后重试");
    raw = result.body;
  }
  if (createHash("sha256").update(raw).digest("hex") !== preset.sha256)
    throw new Error("预置音源完整性校验失败，已停止导入");
  return raw;
};

/** 对预置音源只向下匹配已声明的音质，避免直接请求不存在的档位 */
export const presetQuality = (
  selected: PluginQuality,
  supported?: PluginQuality[],
): PluginQuality => {
  if (!supported?.length) return selected;
  return (
    qualities
      .slice(0, qualities.indexOf(selected) + 1)
      .reverse()
      .find((q) => supported.includes(q)) ?? selected
  );
};
