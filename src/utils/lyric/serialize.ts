/**
 * 歌词序列化
 *
 * 把解析后的 LyricLine[] 重新序列化为标准歌词文本，用于下载保存 / 内嵌
 * 走 parse → 重序列化，[ti:]/[ar:] 等信息头天然被丢弃，内容只剩歌词
 */

import type { LyricFormat, LyricInput } from "lyric-kit";

import type { DownloadLyricFormat } from "@shared/types/download";
import { applyTimestampOffset, parseLyric, toEnhancedLRC, toLRC, toTTML } from "lyric-kit";

/**
 * 把下载到的歌词序列化为指定格式
 * - lrc / enhanced-lrc：丢弃信息头，双语写主 + 翻译
 * - ttml：完整含原文 + 翻译 + 音译 + 背景 / 对唱
 * @param input - 主歌词 + 可选翻译 / 音译
 * @param mainFormat - 主歌词源格式
 * @param target - 目标格式
 * @returns 歌词文本；无有效内容返回 null
 */
export const buildDownloadLyric = (
  input: LyricInput & { timeShiftMs?: number },
  mainFormat: LyricFormat,
  target: DownloadLyricFormat | "ttml",
): string | null => {
  const result = parseLyric({
    content: input.content,
    format: mainFormat,
    translation: input.translation,
    translationFormat: input.translationFormat,
    romaji: input.romaji,
    romajiFormat: input.romajiFormat,
  });
  if (result.lines.length === 0) return null;
  if (input.timeShiftMs) applyTimestampOffset(result.lines, input.timeShiftMs);
  if (target === "ttml") {
    return mainFormat === "ttml" ? input.content.trim() : toTTML(result);
  }
  // 下载歌词会再次载入，保留辅助行归属及逐字时间边界
  const content =
    target === "enhanced-lrc"
      ? toEnhancedLRC(result.lines, { roundTrip: true })
      : toLRC(result.lines, { roundTrip: true });
  return content.trim() ? content : null;
};
