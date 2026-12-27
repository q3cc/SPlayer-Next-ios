import path from "node:path";
import {
  parseCueState as parseState,
  toCueTrackPath,
  type CueTrackInfo,
} from "../../../shared/utils/cue";
export { toCueTrackPath, extractCuePath, type CueTrackInfo } from "../../../shared/utils/cue";

/**
 * 读取单文件 CUE 指向的真实音频路径。
 * @param content - CUE 文件内容
 * @param cuePath - CUE 文件路径
 */
export const getCueAudioPath = (content: string, cuePath: string): string | null => {
  const state = parseState(content);
  if (state.files.length !== 1) return null;
  return path.resolve(path.dirname(cuePath), state.files[0].path);
};

/**
 * 解析单文件 CUE。
 * @param content - CUE 文件内容
 * @param cuePath - CUE 文件路径
 * @param audioDurationMs - 真实音频总时长
 */
export const parseCueSheet = (
  content: string,
  cuePath: string,
  audioDurationMs: number,
): CueTrackInfo[] => {
  const state = parseState(content);
  if (state.files.length !== 1 || audioDurationMs <= 0) return [];
  const file = state.files[0];
  const audioPath = path.resolve(path.dirname(cuePath), file.path);
  const indexedTracks = file.tracks
    .filter((track) => track.index01 != null)
    .sort((a, b) => (a.index01 ?? 0) - (b.index01 ?? 0));

  return indexedTracks
    .map((track, index): CueTrackInfo | null => {
      const start = track.index01 ?? 0;
      const nextStart = indexedTracks[index + 1]?.index01 ?? audioDurationMs;
      const end = Math.min(audioDurationMs, nextStart);
      if (end <= start) return null;
      const performer = track.performer || state.albumPerformer || "";
      const artists = performer ? [{ name: performer }] : [];
      const album = state.albumTitle
        ? { name: state.albumTitle, artist: state.albumPerformer }
        : undefined;
      return {
        title: track.title || `${path.basename(cuePath, path.extname(cuePath))} #${track.number}`,
        artists,
        album,
        track: track.number,
        path: toCueTrackPath(cuePath, track.number),
        cuePath,
        cueAudioPath: audioPath,
        cueStartMs: start,
        cueEndMs: end,
        duration: end - start,
      };
    })
    .filter((track): track is CueTrackInfo => track !== null);
};
