import type { Track } from "@shared/types/player";
import { parseCueState, toCueTrackPath } from "@shared/utils/cue";
import { readFile, stat } from "@tauri-apps/plugin-fs";
import { nativePath } from "./directories";

/** 兼容带 BOM 的 Unicode 及传统中文唱片附带的 GBK 曲目表。 */
export const decodeCue = (bytes: Uint8Array): string => {
  if (bytes[0] === 255 && bytes[1] === 254) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 254 && bytes[1] === 255) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("gb18030").decode(bytes);
  }
};

const key = (path: string) => nativePath(path).normalize("NFC").toLowerCase();

/** 只引用本次扫描发现的文件，绝对路径和越级引用不会触发新文件访问。 */
export const expandCueSheets = async (
  sheets: string[],
  songs: Track[],
  idFor: (path: string) => string,
  signal?: AbortSignal,
): Promise<Track[]> => {
  const originals = new Map(songs.map((song) => [key(song.path!), song]));
  const replacements = new Map<Track, Track[]>();
  for (const sheet of sheets) {
    if (signal?.aborted) throw new DOMException("扫描已取消", "AbortError");
    try {
      if ((await stat(sheet)).size > 2 * 1024 * 1024) continue;
      const cue = parseCueState(decodeCue(await readFile(sheet)));
      const base = key(sheet).replace(/[^/]+$/, "");
      const numbers = new Set<number>();
      for (const file of cue.files) {
        const name = file.path
          .replaceAll("\\", "/")
          .replace(/^\.\//, "")
          .normalize("NFC")
          .toLowerCase();
        if (!name || name.startsWith("/") || name.includes(":") || name.split("/").includes(".."))
          continue;
        const audio =
          originals.get(base + name) ??
          (name.endsWith(".wav") ? originals.get(base + name.slice(0, -4) + ".flac") : undefined);
        if (!audio?.duration || replacements.has(audio)) continue;
        const tracks = file.tracks
          .filter(
            (item) => item.index01 != null && Number.isInteger(item.number) && item.number > 0,
          )
          .sort((a, b) => a.index01! - b.index01!);
        const parts: Track[] = [];
        for (const [i, part] of tracks.entries()) {
          const start = part.index01!;
          const end = Math.min(audio.duration, tracks[i + 1]?.index01 ?? audio.duration);
          if (end <= start || numbers.has(part.number)) continue;
          numbers.add(part.number);
          const singer = part.performer || cue.albumPerformer;
          const path = toCueTrackPath(sheet, part.number);
          parts.push({
            ...audio,
            path,
            id: idFor(path),
            cuePath: sheet,
            cueAudioPath: audio.path,
            cueStartMs: start,
            cueEndMs: end,
            duration: end - start,
            track: part.number,
            title: part.title || audio.title + " #" + part.number,
            artists: singer ? [{ name: singer }] : audio.artists,
            album: cue.albumTitle
              ? { ...audio.album, name: cue.albumTitle, artist: cue.albumPerformer }
              : audio.album,
          });
        }
        if (parts.length) replacements.set(audio, parts);
      }
    } catch (error) {
      console.warn("[library] 无法解析曲目表，保留原音频", error);
    }
  }
  return songs.flatMap((song) => replacements.get(song) ?? [song]);
};
