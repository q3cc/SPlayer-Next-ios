import { readDir, open } from "@tauri-apps/plugin-fs";
import { join } from "@tauri-apps/api/path";
import type { Track } from "@shared/types/player";
import type { LyricFormat } from "@shared/types/lyrics";
import {
  addLyricCandidate,
  formats,
  matchLyricIndexes,
  type RepoIndex,
} from "@main/services/localLyricMatcher";
import { resolveGrantedFolder, nativePath } from "./directories";
import { decodeCue } from "./cue";
import { store } from "./shims/store";

const indexes = new Map<string, { time: number; index: Promise<RepoIndex> }>();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) indexes.clear();
});

/** 建索引仅取文件头，读取命中项才加载正文。 */
const readLyric = async (path: string, header = false): Promise<string> => {
  const handle = await open(path, { read: true });
  try {
    const { size } = await handle.stat();
    if (size > 4 * 1024 * 1024) return "";
    const bytes = new Uint8Array(Math.min(size, header ? 32768 : size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = await handle.read(bytes.subarray(offset));
      if (!n) break;
      offset += n;
    }
    return decodeCue(bytes.subarray(0, offset));
  } finally {
    await handle.close();
  }
};

/** 只扫描已通过系统书签恢复的目录，不跟随符号链接。 */
const buildIndex = async (root: string): Promise<RepoIndex> => {
  const index: RepoIndex = new Map();
  const stack = [nativePath(await resolveGrantedFolder(root))];
  while (stack.length) {
    const dir = stack.pop()!;
    const entries = await readDir(dir).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymlink || entry.name.startsWith(".")) continue;
      if (entry.isDirectory) {
        stack.push(await join(dir, entry.name));
        continue;
      }
      const format = formats[entry.name.slice(entry.name.lastIndexOf(".")).toLowerCase()];
      if (!entry.isFile || !format) continue;
      const file = await join(dir, entry.name);
      const text = ["ttml", "lrc", "lys"].includes(format)
        ? await readLyric(file, true).catch(() => "")
        : "";
      addLyricCandidate(index, file, entry.name, format, text);
    }
  }
  return index;
};

/** 复用播放与预载请求的进行中索引，返回前台或目录变化时可重新索引。 */
export const matchMobileLyrics = async (
  track: Track,
  order: readonly LyricFormat[],
): Promise<string | null> => {
  const dirs = store.get("localLyric.enableLocalLyricOverride")
    ? store.get("localLyric.repoDirs")
    : [];
  for (const dir of indexes.keys()) if (!dirs.includes(dir)) indexes.delete(dir);
  const active: RepoIndex[] = [];
  for (const dir of dirs) {
    let record = indexes.get(dir);
    if (!record || Date.now() - record.time > 300000) {
      record = { time: Date.now(), index: buildIndex(dir) };
      indexes.set(dir, record);
    }
    try {
      active.push(await record.index);
    } catch (error) {
      indexes.delete(dir);
      console.warn("[lyrics] 歌词库目录不可用", error);
    }
  }
  if (!active.length) return null;
  return matchLyricIndexes(track, order, active, readLyric);
};
