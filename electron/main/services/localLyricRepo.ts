import { watch, type FSWatcher } from "node:fs";
import { readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { readFileAutoEncoding } from "@main/utils/encoding";
import { store } from "@main/store";
import { addLyricCandidate, formats, matchLyricIndexes, type RepoIndex } from "./localLyricMatcher";
import { DEFAULT_LYRIC_FORMAT_ORDER } from "@shared/types/lyrics";
import type { LyricFormat } from "lyric-kit";
import type { Track } from "@shared/types/player";

interface Repository {
  watcher: FSWatcher;
  index?: Promise<RepoIndex>;
}
const repositories = new Map<string, Repository>();

/**
 * 递归索引一个歌词目录，仅保存匹配键和文件位置
 * @param root - 歌词库根目录
 * @returns 平台 ID、文件名 ID 和标题对应的候选文件
 */
const buildIndex = async (root: string): Promise<RepoIndex> => {
  const index: RepoIndex = new Map();

  /**
   * 扫描当前目录，跳过不可读的子目录和符号链接
   * @param dir - 当前目录
   */
  const visit = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(file);
        continue;
      }
      const format = formats[extname(entry.name).toLowerCase()];
      if (!entry.isFile() || !format) continue;

      const text = ["ttml", "lrc", "lys"].includes(format)
        ? await readFileAutoEncoding(file).catch(() => "")
        : "";
      addLyricCandidate(index, file, entry.name, format, text);
    }
  };
  await visit(root);
  return index;
};

/** 释放已移除或停用目录的监听器与索引 */
export const pruneLocalLyricRepos = (): void => {
  const dirs = store.get("localLyric.enableLocalLyricOverride")
    ? store.get("localLyric.repoDirs")
    : [];
  for (const [dir, repo] of repositories) {
    if (dirs.includes(dir)) continue;
    repo.watcher.close();
    repositories.delete(dir);
  }
};

/**
 * 复用目录索引及进行中的扫描，文件变化后交给下次匹配重建
 * @param dir - 歌词库根目录
 * @returns 当前目录的索引
 */
const getIndex = (dir: string): Promise<RepoIndex> => {
  let repo = repositories.get(dir);
  if (!repo) {
    try {
      const watcher = watch(dir, { recursive: true, persistent: false }, (event, name) => {
        if (event !== "rename" && name && !formats[extname(name).toLowerCase()]) return;
        // 持续监听同一目录，只丢弃索引，避免原地更新时丢失紧邻的第二次变动。
        const current = repositories.get(dir);
        if (current?.watcher === watcher) current.index = undefined;
      });
      watcher.once("error", () => {
        if (repositories.get(dir)?.watcher === watcher) repositories.delete(dir);
        watcher.close();
      });
      repo = { watcher };
      repositories.set(dir, repo);
    } catch {
      return buildIndex(dir);
    }
  }
  if (repo.index) return repo.index;
  const current = repo;
  const index = buildIndex(dir).catch((error) => {
    if (current.index === index) current.index = undefined;
    throw error;
  });
  current.index = index;
  return index;
};

/**
 * 按平台 ID、标题和已匹配的平台记录依次查找可读歌词
 * @param track - 当前歌曲
 * @param order - 用户设置的歌词格式优先级
 * @returns 首份可用的歌词原文，未命中返回 null
 */
export const matchLocalLyric = async (
  track: Track,
  order: readonly LyricFormat[] = DEFAULT_LYRIC_FORMAT_ORDER,
): Promise<string | null> => {
  const dirs = store.get("localLyric.repoDirs");
  if (!store.get("localLyric.enableLocalLyricOverride") || !dirs.length) return null;
  const indexes = await Promise.all(dirs.map(getIndex));
  return matchLyricIndexes(track, order, indexes, readFileAutoEncoding);
};
