import { z } from "zod/v4";
import { toRaw } from "vue";
import { callPluginApi } from "@shared/utils/pluginHost";
import { trackSchema, queueQuerySchema, onlineSearchSchema } from "@shared/utils/musicSchemas";
import type { HostCallMethod } from "@shared/types/plugin";
import type { Track } from "@shared/types/player";
import * as player from "@/core/player";
import { useStatusStore } from "@/stores/status";
import { queue } from "@/stores/queue";
import { toast } from "@/composables/useToast";

/**
 * 移动端只从曲库取回本地曲目的真实文件路径
 * @param track - 通过共享格式检查的插件曲目
 */
const resolvePluginTrack = async (track: Track): Promise<Track> => {
  if (track.source !== "local") return track;
  const { data } = await window.api.library.getTracksByIds([track.id]);
  const local = data?.find((item) => item.id === track.id);
  if (!local) throw new Error("本地曲目不存在");
  return local;
};

/**
 * 执行已授权的移动端播放、曲库和平台调用
 * @param method - 宿主方法名
 * @param args - 插件调用参数
 * @param name - 用于标记通知来源的插件名称
 */
export const callMobileHost = async (
  method: HostCallMethod,
  args: unknown[],
  name: string,
): Promise<unknown> => {
  switch (method) {
    case "player.play":
      return player.play();
    case "player.pause":
      return player.pause();
    case "player.next":
      return player.nextTrack();
    case "player.prev":
      return player.prevTrack();
    case "player.stop":
      return player.stop();
    case "player.seek":
      return player.seek(z.number().finite().nonnegative().parse(args[0]));
    case "player.setVolume":
      return player.setVolume(z.number().min(0).max(1).parse(args[0]));
    case "player.getPosition":
      return (await window.api.player.getStatus()).data?.position ?? 0;
    case "player.getStatus": {
      const status = useStatusStore();
      const { data } = await window.api.player.getStatus();
      return {
        state: data?.state ?? status.state,
        positionMs: data?.position ?? status.position,
        durationMs: data?.duration ?? status.duration,
        volume: data?.volume ?? status.volume,
        isFinished: data?.isFinished ?? false,
        currentIndex: status.currentIndex,
        repeat: status.repeatMode,
        shuffle: status.shuffleMode,
      };
    }
    case "player.getQueue": {
      const { offset, limit } = queueQuerySchema.parse(args[0] ?? {});
      const tracks = queue.value;
      return {
        tracks: tracks.slice(offset, offset + limit).map((item) => toRaw(item)),
        total: tracks.length,
        currentIndex: useStatusStore().currentIndex,
        offset,
      };
    }
    case "player.getNowPlaying": {
      const {
        track,
        lyric,
        source: _source,
        ...snapshot
      } = await window.api.nowPlaying.requestSnapshot();
      return {
        ...snapshot,
        track: toRaw(track),
        lyricAvailable: lyric.length > 0,
        lyricLineCount: lyric.length,
      };
    }
    case "player.playTrack": {
      const track = await resolvePluginTrack(trackSchema.parse(args[0]));
      await player.playNow(track);
      return { id: track.id, source: track.source };
    }
    case "player.addToQueue": {
      const input = z.array(trackSchema).min(1).max(50).parse(args[0]);
      const position = z.enum(["next", "end"]).parse(args[1] ?? "next");
      const tracks = await Promise.all(input.map(resolvePluginTrack));
      return { count: player.insertManyToQueue(tracks, position) };
    }
    case "player.setPlayMode": {
      const mode = z
        .strictObject({
          repeat: z.enum(["list", "one"]).optional(),
          shuffle: z.enum(["on", "off"]).optional(),
        })
        .refine((mode) => mode.repeat || mode.shuffle)
        .parse(args[0]);
      if (mode.repeat) player.setRepeatMode(mode.repeat);
      if (mode.shuffle) player.setShuffleMode(mode.shuffle);
      return;
    }
    case "music.searchOnline": {
      const { platform, query, page, limit } = onlineSearchSchema.parse(args[0]);
      const { searchSongs } = await import("@/apis/search");
      const { items, total, hasMore } = await searchSongs(
        platform,
        query,
        (page - 1) * limit,
        limit,
      );
      return { platform, page, total, hasMore, tracks: items };
    }
    case "music.searchLibrary": {
      const query = z.string().trim().min(1).max(200).parse(args[0]);
      const limit = z.number().int().min(1).max(100).default(20).parse(args[1]);
      const result = await window.api.library.searchTracks(query);
      if (!result.success) throw new Error(result.error);
      const tracks = result.data ?? [];
      return { total: tracks.length, tracks: tracks.slice(0, limit) };
    }
    case "api.call":
      return callPluginApi(window.api.apis.call, args);
    case "notify":
      toast.info(name + " · " + z.string().trim().min(1).max(1000).parse(args[0]));
      return;
    default:
      throw new Error("未知插件操作");
  }
};
