import { normalize } from "@main/apis/common/lyric/utils";
import { buildFingerprint, getMatchedId } from "@main/database/lyricMatchCache";
import { DEFAULT_LYRIC_FORMAT_ORDER } from "@shared/types/lyrics";
import type { LyricFormat } from "lyric-kit";
import type { Track } from "@shared/types/player";

export const formats: Record<string, LyricFormat> = {
  ".ttml": "ttml",
  ".lrc": "lrc",
  ".lys": "lys",
  ".ass": "ass",
  ".srt": "srt",
};

interface Candidate {
  file: string;
  format: LyricFormat;
  artist: string;
}

export type RepoIndex = Map<string, Candidate[]>;
interface TTMLMeta {
  name?: string;
  artist?: string;
  ncmIds: string[];
  qqIds: string[];
}

/** XML 预定义命名实体映射 */
const XML_NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/**
 * 解码 XML 属性值中的命名实体与数字字符引用（单次扫描避免双重解码）
 * @param text - 原始 XML 属性文本
 * @returns 解码后的纯文本
 */
const decodeXmlEntities = (text: string): string =>
  text.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/gi,
    (match, dec?: string, hex?: string, named?: string) => {
      if (named) return XML_NAMED_ENTITIES[named.toLowerCase()] ?? match;
      const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    },
  );

/**
 * 从 XML 标签文本中读取并解码指定属性（兼容双引号与单引号包裹）
 * @param tag - 单个标签文本
 * @param name - 属性名
 * @returns 解码后的属性值
 */
const readAttr = (tag: string, name: string): string | undefined => {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
  const raw = match?.[1] ?? match?.[2];
  return raw === undefined ? undefined : decodeXmlEntities(raw);
};

/**
 * 从 TTML 文本头部提取 AMLL 元信息
 * @param text - TTML 原文
 * @returns 提取出的标题、歌手与平台 ID
 */
const extractTtmlMeta = (text: string): TTMLMeta => {
  const bodyAt = text.indexOf("<body");
  const head = bodyAt > 0 ? text.slice(0, bodyAt) : text.slice(0, 8000);
  const meta: TTMLMeta = { ncmIds: [], qqIds: [] };
  for (const tag of head.matchAll(/<amll:meta\b[^>]*>/gi)) {
    const key = readAttr(tag[0], "key");
    const value = readAttr(tag[0], "value");
    if (!key || !value) continue;
    if (key === "musicName" && !meta.name) meta.name = value;
    else if (key === "artists" && !meta.artist) meta.artist = value;
    else if (key === "ncmMusicId") meta.ncmIds.push(value);
    else if (key === "qqMusicId") meta.qqIds.push(value);
  }
  return meta;
};

/** 从歌词头部读取匹配键，索引中不保留歌词全文。 */
export const addLyricCandidate = (
  index: RepoIndex,
  file: string,
  name: string,
  format: LyricFormat,
  text: string,
): void => {
  const keys: string[] = [];
  let title: string | undefined;
  let artist: string | undefined;
  if (format === "ttml" || format === "lrc" || format === "lys") {
    if (format === "ttml") {
      const meta = extractTtmlMeta(text);
      keys.push(
        ...meta.ncmIds.map((id) => "netease:" + id),
        ...meta.qqIds.map((id) => "qqmusic:" + id),
      );
      title = meta.name;
      artist = meta.artist;
    } else {
      const tags = text.slice(0, 4096).matchAll(/^[ \t]*\[(ti|ar):(.+?)\][ \t]*\r?$/gim);
      for (const [, key, value] of tags) {
        if (!value.trim()) continue;
        if (key.toLowerCase() === "ti") title = value;
        else artist = value;
      }
    }
  }
  // 带平台 ID 的 TTML 只按其声明的 ID 建索引，避免不同平台的数字 ID 串歌
  const fileId = name.match(/(?:^|\.)(\d+)\.[^.]+$/)?.[1];
  if (fileId && keys.length === 0) keys.push("file:" + fileId);
  // 标准同名歌词常没有元信息，兼容“歌手 - 歌名”和“歌名”两种导出方式。
  if (!title && keys.length === 0) {
    const base = name
      .replace(/\.[^.]+$/, "")
      .replace(/\.(?:m4a|aac|mp3|flac|wav|ogg|opus|alac|ape|aiff?)$/i, "");
    const parts = base.split(/\s+-\s+/);
    if (parts.length > 1) artist ||= parts.shift();
    title = parts.join(" - ");
  }
  const titleKey = normalize(title);
  if (titleKey) keys.push("title:" + titleKey);
  const candidate: Candidate = { file, format, artist: normalize(artist) };
  for (const key of keys) {
    const list = index.get(key);
    if (list) list.push(candidate);
    else index.set(key, [candidate]);
  }
};

/** 桌面与移动端按相同的歌曲 ID、歌手和歌词格式优先级选择。 */
export const matchLyricIndexes = async (
  track: Track,
  order: readonly LyricFormat[],
  indexes: RepoIndex[],
  readFileAutoEncoding: (file: string) => Promise<string>,
): Promise<string | null> => {
  if (indexes.every((index) => !index.size)) return null;
  const attempted = new Set<string>();

  /**
   * 同名时先比对歌手，再按格式和目录顺序尝试候选
   * @param keys - 歌曲对应的索引键
   * @param artist - 按标题匹配时的首位歌手
   * @returns 首个可读且非空的文件内容
   */
  const readMatch = async (keys: string[], artist = ""): Promise<string | null> => {
    const candidates: Candidate[] = [];
    for (const index of indexes) {
      for (const key of keys) {
        const files = index.get(key);
        if (files) candidates.push(...files);
      }
    }
    /**
     * 同名歌曲优先选择歌手完全匹配的文件，其次选择部分匹配
     * @param name - 候选文件中的歌手
     * @returns 歌手匹配顺序，数值越小越优先
     */
    const artistRank = (name: string): number => {
      if (!artist || name === artist) return 0;
      return name && (artist.includes(name) || name.includes(artist)) ? 1 : 2;
    };
    const ranks = order.length ? order : DEFAULT_LYRIC_FORMAT_ORDER;
    candidates.sort((a, b) => {
      const aRank = ranks.indexOf(a.format);
      const bRank = ranks.indexOf(b.format);
      return (
        artistRank(a.artist) - artistRank(b.artist) ||
        (aRank < 0 ? ranks.length : aRank) - (bRank < 0 ? ranks.length : bRank)
      );
    });
    for (const { file } of candidates) {
      if (attempted.has(file)) continue;
      attempted.add(file);
      const text = await readFileAutoEncoding(file).catch(() => "");
      if (text.trim()) return text;
    }
    return null;
  };

  /**
   * 在对应平台查 ID，纯数字歌曲 ID 同时兼容文件名匹配
   * @param platform - ID 所属平台
   * @param id - 歌曲主 ID
   * @param extraId - QM 的备用歌曲 ID
   * @returns 匹配到的歌词原文
   */
  const readById = (platform: "netease" | "qqmusic", id: string, extraId?: string) => {
    const keys = [platform + ":" + id];
    if (extraId) keys.push(platform + ":" + extraId);
    const numericId = platform === "qqmusic" && extraId && /^\d+$/.test(extraId) ? extraId : id;
    if (/^\d+$/.test(numericId)) keys.push("file:" + numericId);
    return readMatch(keys);
  };
  if (track.source === "netease" || track.source === "qqmusic") {
    const hit = await readById(
      track.source,
      track.id,
      track.source === "qqmusic" ? track.extId : undefined,
    );
    if (hit) return hit;
  }
  const titleHit = await readMatch(
    ["title:" + normalize(track.title)],
    normalize(track.artists[0]?.name),
  );
  if (titleHit) return titleHit;

  const fingerprint = buildFingerprint(track);
  for (const platform of ["netease", "qqmusic"] as const) {
    const match = getMatchedId(fingerprint, platform);
    if (!match) continue;
    const hit = await readById(platform, match.platformId, match.extra?.mid);
    if (hit) return hit;
  }
  return null;
};
