import {
  buildFingerprint,
  getMatchedId,
  setMatchedId,
  deleteMatchedId,
} from "./shims/lyricMatchCache";
import {
  getCandidateTags,
  pickBestCandidate,
  type LyricCandidate,
} from "@main/apis/common/lyric/utils";
import type { LyricSearchResponse, LyricMatchSource } from "@shared/types/lyrics";
/**
 * 按关键词取某来源的候选，extra 统一为可保存的 id
 * @param source 歌词来源
 * @param keyword 搜索关键词
 * @param track 歌曲信息
 * @returns 候选列表
 */
const searchSource = async (
  source: LyricMatchSource,
  keyword: string,
  track: Track,
): Promise<LyricCandidate<string>[]> => {
  switch (source) {
    case "netease":
      return (
        await (await import("@main/apis/common/lyric/netease")).searchCandidates(keyword)
      ).map((song) => ({
        ...song,
        extra: song.extra.id,
      }));
    case "qqmusic":
      return (
        await (await import("@main/apis/common/lyric/qqmusic")).searchCandidates(keyword)
      ).map((song) => ({
        ...song,
        extra: song.extra.id,
      }));
    case "kugou":
      return (await (await import("@main/apis/common/lyric/kugou")).searchCandidates(keyword)).map(
        (song) => ({
          ...song,
          extra: song.extra.hash,
        }),
      );
    case "ttml":
      return (await import("@main/apis/common/lyric/ttml")).searchTTMLCandidates(keyword, track);
  }
};

/**
 * 按关键词搜索候选，并标出它们与歌曲的吻合情况
 * @param platform 歌词来源
 * @param keyword 搜索关键词
 * @param track 歌曲信息
 * @returns 候选列表
 */
const resolveCandidates = async (
  platform: LyricMatchSource,
  keyword: string,
  track: Track,
): Promise<LyricSearchResponse> => {
  try {
    const candidates = await searchSource(platform, keyword, track);
    const best = pickBestCandidate(candidates, track);
    const autoIds =
      platform === "ttml"
        ? []
        : [
            getMatchedId(buildFingerprint(track), platform)?.platformId,
            ...(track.source === platform ? [track.id, track.extId] : []),
          ];
    return {
      ok: true,
      data: candidates.map((candidate) => {
        const { extra, ...song } = candidate;
        return {
          ...song,
          platform,
          id: extra,
          tags: getCandidateTags(candidate, track),
          best: candidate === best,
          // ponytail: 自动 TTML 不记录 AMLL id，按同一打分规则推断，同歌多条目时可能标错
          autoMatched: platform === "ttml" ? candidate === best : autoIds.includes(extra),
        };
      }),
    };
  } catch (err) {
    console.warn(`[lyrics] searchCandidates(${platform}, ${keyword}) failed:`, err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
};

import type { LyricsApi, LyricMatchResponse } from "@shared/types/lyrics";
import type { Platform } from "@shared/types/platform";
import type { Track } from "@shared/types/player";

const byId = async (platform: Platform, id: string): Promise<LyricMatchResponse> => {
  try {
    if (platform === "netease")
      return {
        ok: true,
        data: await (await import("@main/apis/common/lyric/netease")).getByPlatformId(id),
      };
    if (platform === "qqmusic")
      return {
        ok: true,
        data: await (await import("@main/apis/common/lyric/qqmusic")).getByPlatformId(id),
      };
    if (platform === "kugou")
      return {
        ok: true,
        data: await (await import("@main/apis/common/lyric/kugou")).getByPlatformId(id),
      };
    return { ok: false, error: `unsupported platform: ${platform}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

const byQuery = async (platform: Platform, track: Track): Promise<LyricMatchResponse> => {
  try {
    if (platform === "netease")
      return {
        ok: true,
        data: await (await import("@main/apis/common/lyric/netease")).getByQuery(track),
      };
    if (platform === "qqmusic")
      return {
        ok: true,
        data: await (await import("@main/apis/common/lyric/qqmusic")).getByQuery(track),
      };
    if (platform === "kugou")
      return {
        ok: true,
        data: await (await import("@main/apis/common/lyric/kugou")).getByQuery(track),
      };
    return { ok: false, error: `unsupported platform: ${platform}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

export const mobileLyrics: LyricsApi = {
  matchById: byId,
  matchByQuery: byQuery,
  fetchTTMLOverlay: async (track, platform) => {
    try {
      const ids = [platform === "qqmusic" ? track.extId : track.id, track.id].filter(
        (id): id is string => Boolean(id),
      );
      const { fetchTTML } = await import("@main/apis/common/lyric/ttml");
      return { ok: true, data: await fetchTTML(platform, [...new Set(ids)]) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  searchCandidates: resolveCandidates,
  rememberMatch: async (track, platform, id) => setMatchedId(buildFingerprint(track), platform, id),
  forgetMatch: async (track, platform) => deleteMatchedId(buildFingerprint(track), platform),
  getManualMatch: async (track) =>
    JSON.parse(localStorage.getItem("splayer.manualLyric." + buildFingerprint(track)) ?? "null"),
  setManualMatch: async (track, match) =>
    localStorage.setItem("splayer.manualLyric." + buildFingerprint(track), JSON.stringify(match)),
  clearManualMatch: async (track) =>
    localStorage.removeItem("splayer.manualLyric." + buildFingerprint(track)),
  fetchTTMLById: async (id) => ({
    ok: true,
    data: await (await import("@main/apis/common/lyric/ttml")).fetchTTMLById(id),
  }),
  searchTTML: async (track) => ({
    ok: true,
    data: await (await import("@main/apis/common/lyric/ttml")).searchTTML(track),
  }),
  matchLocalLyric: async (track, order) => {
    try {
      const { matchMobileLyrics } = await import("./localLyrics");
      return { ok: true, data: await matchMobileLyrics(track, order) };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  },
  pickLyricRepoDir: async () => (await import("./directories")).chooseLyricFolder(),
};
