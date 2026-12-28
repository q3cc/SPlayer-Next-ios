import { ALL_PLATFORMS, PLATFORM_SHORT_NAME, type Platform } from "@shared/types/platform";
import type { Track } from "@shared/types/player";
import type { PluginInfo } from "@shared/types/plugin";

/** 在线平台 source → 插件 source key */
export const PLATFORM_TO_PLUGIN_SOURCE: Record<Platform, string> = {
  netease: "wy",
  qqmusic: "tx",
  kugou: "kg",
};

/** 识别宿主可提供曲库检索的平台，忽略不支持的平台键 */
export const pluginPlatform = (source: string): Platform | undefined =>
  ALL_PLATFORMS.find((platform) => PLATFORM_TO_PLUGIN_SOURCE[platform] === source);

/**
 * 保持插件原生搜索优先，仅为已授权的 LX 音源提供对应平台的单曲搜索
 * @param info - 当前插件记录
 * @param source - 插件内部的平台键
 * @returns 原生搜索、对应曲库或不可用
 */
export const pluginSearchMode = (
  info: PluginInfo | undefined,
  source: string,
): "native" | Platform | undefined => {
  if (!info?.enabled || info.status.state !== "ready") return;
  const actions = info.status.sources[source]?.actions;
  if (!Array.isArray(actions)) return;
  if (actions.includes("musicSearch")) return "native";
  if (info.manifest.protocol === "lx" && info.permissions?.network && actions.includes("musicUrl"))
    return pluginPlatform(source);
  return undefined;
};

/**
 * 只用已就绪音源生成选择项，重复名称以实际插件标识区分
 * @param plugins - 宿主的实时插件列表
 */
export const pluginSearchSources = (plugins: PluginInfo[]) => {
  const entries = plugins.flatMap((info) => {
    if (!info.enabled || info.status.state !== "ready") return [];
    const { id, name } = info.manifest;
    const shortName = name.replace(/\s*(?:音乐源|音源)$/u, "").trim() || name;
    return Object.entries(info.status.sources).flatMap(([source, capability]) => {
      const mode = pluginSearchMode(info, source);
      if (!mode) return [];
      const platform = pluginPlatform(source);
      const label = platform ? PLATFORM_SHORT_NAME[platform] : capability.name || source;
      return [
        {
          pluginId: id,
          source,
          mode,
          value: JSON.stringify([id, source]),
          label: shortName + "：" + label,
        },
      ];
    });
  });
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.label, (counts.get(entry.label) ?? 0) + 1);
  for (const entry of entries) {
    if (counts.get(entry.label)! > 1)
      entry.label += " (" + entry.pluginId + "/" + entry.source + ")";
  }
  return entries;
};

/**
 * 统一普通平台与 LX 搜索结果的播放参数，保留 QM 媒体标识和 KG 哈希
 * @param track - 平台返回的原始曲目
 * @param pluginSource - 目标插件内部的平台键
 */
export const pluginMusicInfo = (track: Track, pluginSource: string) => {
  const totalSec = track.duration > 0 ? Math.round(track.duration / 1000) : 0;
  const interval =
    totalSec > 0
      ? `${Math.floor(totalSec / 60)
          .toString()
          .padStart(2, "0")}:${(totalSec % 60).toString().padStart(2, "0")}`
      : null;
  const singer = track.artists.map((artist) => artist.name).join("/");
  const songId = track.id;
  const isHash =
    typeof songId === "string" && songId.length === 32 && /^[0-9a-fA-F]{32}$/.test(songId);
  const hash = isHash || track.source === "kugou" ? songId : undefined;
  return {
    id: songId,
    songmid: songId,
    songId,
    name: track.title,
    singer,
    source: pluginSource,
    interval,
    img: track.cover ?? null,
    ...(track.mediaId ? { strMediaMid: track.mediaId } : {}),
    ...(hash ? { hash } : {}),
    albumId: track.album?.id ?? "",
    albumName: track.album?.name ?? "",
    meta: {
      songId,
      albumName: track.album?.name ?? "",
      albumId: track.album?.id ?? "",
      picUrl: track.cover ?? null,
      ...(track.mediaId ? { strMediaMid: track.mediaId } : {}),
      ...(hash ? { hash } : {}),
    },
  };
};
