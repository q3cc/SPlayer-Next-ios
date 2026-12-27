import type { LyricData } from "@shared/types/lyrics";
import { store } from "./shims/store";

/** 跟随桌面版的曲目、来源与在线平台分组，切换歌词时保留各自的时间轴。 */
export const lyricOffsetKey = (id: string, source: LyricData): string => {
  if (!id || !source) return id;
  return (
    id +
    "|" +
    (source.source === "online" && source.platform ? "online:" + source.platform : source.source)
  );
};

/** 限制备份导入或调用方给出的偏移，避免无效数字进入歌词时钟。 */
const normalize = (value: number): number =>
  Number.isFinite(value) ? Math.max(-60000, Math.min(60000, Math.trunc(value))) : 0;

/** 仅读取当前歌曲对应的偏移。 */
export const readLyricOffset = (key: string): number =>
  key ? normalize(store.get("player.lyricOffsets")?.[key]) : 0;

/** 零偏移删除对应记录，避免为从未调整的歌曲积累数据。 */
export const saveLyricOffset = (key: string, offset: number): void => {
  if (!key) return;
  const value = normalize(offset);
  const offsets = { ...store.get("player.lyricOffsets") };
  if (value === 0) delete offsets[key];
  else
    Object.defineProperty(offsets, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  store.set("player.lyricOffsets", offsets);
};
