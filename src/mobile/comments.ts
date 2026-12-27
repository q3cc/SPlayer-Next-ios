import type { KGSong } from "@shared/types/platform/kugou";
import { pickBestCandidate, type LyricCandidate } from "@main/apis/common/lyric/utils";
import {
  normalizeKugouCommentPage,
  normalizeNeteaseCommentPage,
  normalizeNeteaseCommentReplies,
  buildCommentSources,
  normalizeQQMusicCommentPage,
  type KugouCommentBody,
  type QQMusicCommentBody,
} from "@main/services/comments/data";
import type { CommentsApi, MusicCommentPage, MusicCommentQuery } from "@shared/types/comment";
import type { Track } from "@shared/types/player";

const EMPTY = (query: MusicCommentQuery): MusicCommentPage => ({
  list: [],
  total: 0,
  page: query.page,
  limit: query.limit,
});

const parsePluginSource = (sourceId: string): { pluginId: string; source: string } | null => {
  if (!sourceId.startsWith("plugin:")) return null;
  const rest = sourceId.slice("plugin:".length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return null;
  return { pluginId: rest.slice(0, separator), source: rest.slice(separator + 1) };
};

const callNetease = async (name: string, params: Record<string, unknown>) =>
  (await import("@main/apis/netease")).callNetease(name, params);
const callQQMusic = async (name: string, params: Record<string, unknown>) =>
  (await import("@main/apis/qqmusic")).callQQMusic(name, params);
const callKugou = async <T>(name: string, params: Record<string, unknown>) =>
  (await import("@main/apis/kugou")).callKugou<T>(name, params);

const keywordFor = (track: Track): string =>
  `${track.title} ${track.artists.map((artist) => artist.name).join(" ")}`.trim();

const findNeteaseId = async (track: Track): Promise<string | null> => {
  if (track.source === "netease" && track.id) return track.id;
  const { body } = await callNetease("search", {
    keywords: keywordFor(track),
    type: 1,
    limit: 20,
  });
  const candidates: LyricCandidate<{ id: string }>[] = (body.result?.songs ?? []).map(
    (song: {
      id: string | number;
      name?: string;
      artists?: { name: string }[];
      album?: { name?: string };
      duration?: number;
    }) => ({
      name: song.name ?? "",
      artist: (song.artists ?? []).map((artist) => artist.name).join(" / "),
      album: song.album?.name,
      duration: song.duration,
      extra: { id: String(song.id) },
    }),
  );
  return pickBestCandidate(candidates, track)?.extra.id ?? null;
};

const findQQMusicId = async (track: Track): Promise<string | null> => {
  if (track.source === "qqmusic") return track.extId || (/^\d+$/.test(track.id) ? track.id : null);
  const body = await callQQMusic("search", {
    keywords: keywordFor(track),
    type: 0,
    page: 1,
    limit: 20,
  });
  const candidates: LyricCandidate<{ id: string }>[] = (body.songs ?? []).map(
    (song: { id?: string; name?: string; artist?: string; album?: string; duration?: number }) => ({
      name: song.name ?? "",
      artist: song.artist ?? "",
      album: song.album,
      duration: song.duration,
      extra: { id: song.id ?? "" },
    }),
  );
  return pickBestCandidate(candidates, track)?.extra.id || null;
};

const findKugouId = async (track: Track): Promise<string | null> => {
  if (track.source === "kugou" && track.extId) return track.extId;
  const body = await callKugou<{ songs?: KGSong[] }>("search", {
    keywords: keywordFor(track),
    type: 0,
    page: 1,
    limit: 20,
  });
  const candidates: LyricCandidate<{ id: string }>[] = (body.songs ?? []).map((song) => ({
    name: song.name,
    artist: song.artist,
    album: song.album,
    duration: song.duration,
    extra: { id: song.albumAudioId ? String(song.albumAudioId) : "" },
  }));
  return pickBestCandidate(candidates, track)?.extra.id || null;
};

const get = async (
  raw: MusicCommentQuery,
): Promise<{ ok: true; data: MusicCommentPage } | { ok: false; error: string }> => {
  const query = {
    ...raw,
    type: raw.sort === "hot" ? ("hot" as const) : ("new" as const),
    page: Math.max(1, Math.floor(Number(raw.page) || 1)),
    limit: Math.min(50, Math.max(1, Math.floor(Number(raw.limit) || 20))),
  };
  try {
    if (query.sourceId === "builtin:netease") {
      const id = await findNeteaseId(query.track);
      if (!id) return { ok: true, data: EMPTY(query) };
      const { body } = await callNetease("comment_music", {
        id,
        type: "R_SO_4_",
        pageNo: query.page,
        pageSize: query.limit,
        sortType: query.sort === "new" ? 3 : query.sort === "hot" ? 2 : 1,
        cursor: query.cursor || "-1",
      });
      if (body.code !== 200) throw new Error(body.message || body.msg || "NCM 评论请求失败");
      return {
        ok: true,
        data: normalizeNeteaseCommentPage(body, "R_SO_4_" + id, query.page, query.limit),
      };
    }
    if (query.sourceId === "builtin:qqmusic") {
      const id = await findQQMusicId(query.track);
      if (!id) return { ok: true, data: EMPTY(query) };
      const body = await callQQMusic("comment", {
        id,
        type: query.type,
        page: query.page,
        limit: query.limit,
        cursor: query.cursor,
      });
      return {
        ok: true,
        data: normalizeQQMusicCommentPage(body as QQMusicCommentBody, query.page, query.limit),
      };
    }
    if (query.sourceId === "builtin:kugou") {
      if (query.type !== "hot") return { ok: true, data: EMPTY(query) };
      const id = await findKugouId(query.track);
      if (!id) return { ok: true, data: EMPTY(query) };
      const body = await callKugou<KugouCommentBody>("comment", {
        id,
        page: query.page,
        limit: query.limit,
      });
      return {
        ok: true,
        data: normalizeKugouCommentPage(body, query.page, query.limit),
      };
    }
    const plugin = parsePluginSource(query.sourceId);
    if (plugin) {
      const { mobilePlugins } = await import("./plugins");
      const result = await mobilePlugins.matchComment({
        ...plugin,
        track: query.track,
        type: query.type,
        page: query.page,
        limit: query.limit,
        cursor: query.cursor,
      });
      if (!result.ok) return { ok: false, error: result.error ?? "插件评论请求失败" };
      return { ok: true, data: result.data ?? EMPTY(query) };
    }
    return { ok: false, error: `unknown comment source: ${query.sourceId}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

export const mobileComments: CommentsApi = {
  sources: async () => {
    const { mobilePlugins } = await import("./plugins");
    return buildCommentSources(await mobilePlugins.list());
  },
  get,
  replies: async (args) => {
    try {
      const empty = { ok: true as const, data: { list: [], total: 0, hasMore: false } };
      if (args.sourceId !== "builtin:netease" || !args.commentId) return empty;
      const id =
        /^R_SO_4_(\d+)$/.exec(args.threadId ?? "")?.[1] ?? (await findNeteaseId(args.track));
      if (!id) return empty;
      const cursor = Number(args.cursor);
      const { body } = await callNetease("comment_floor", {
        id,
        type: "R_SO_4_",
        parentCommentId: args.commentId,
        time: Number.isFinite(cursor) && cursor > 0 ? cursor : -1,
        limit: Math.min(50, Math.max(1, Math.floor(Number(args.limit) || 20))),
      });
      if (body.code !== 200) throw new Error(body.message || body.msg || "NCM 评论回复请求失败");
      return { ok: true, data: normalizeNeteaseCommentReplies(body) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
};
