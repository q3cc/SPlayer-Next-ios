import { clearLyricStorage, readLyricStorage, writeLyricStorage } from "./lyricStorage";
import type { LyricMatchResult } from "@shared/types/lyrics";
import type { Platform } from "@shared/types/platform";

const PREFIX = "splayer.mobile.lyric.";

export const getCachedLyric = (platform: Platform, id: string): LyricMatchResult | null => {
  try {
    const raw = readLyricStorage(`${PREFIX}${platform}.${id}`);
    return raw ? (JSON.parse(raw) as LyricMatchResult) : null;
  } catch {
    return null;
  }
};

export const setCachedLyric = (platform: Platform, id: string, value: LyricMatchResult): void => {
  writeLyricStorage(`${PREFIX}${platform}.${id}`, JSON.stringify(value));
};

export const clearLyricCache = (): void => {
  clearLyricStorage(PREFIX);
};

/** 优先复用移动端歌词缓存，未命中时写入成功结果 */
export const withLyricCache = async (
  platform: Platform,
  id: string,
  fetcher: () => Promise<LyricMatchResult | null>,
): Promise<LyricMatchResult | null> => {
  const cached = getCachedLyric(platform, id);
  if (cached) return cached;
  const result = await fetcher();
  if (result) setCachedLyric(platform, id, result);
  return result;
};
