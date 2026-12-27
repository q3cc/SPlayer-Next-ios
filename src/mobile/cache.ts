import { clearLyricStorage } from "./shims/lyricStorage";
import localforage from "localforage";
import type { TrackSource } from "@shared/types/player";
import { isTauri } from "@tauri-apps/api/core";
import { isAndroid } from "./platform";
import { selectedFolder, storageRoot, currentRoot, pickStorage, resetStorage } from "./directories";
import { join } from "@tauri-apps/api/path";
import { exists, mkdir, remove, rename, writeFile } from "@tauri-apps/plugin-fs";
import { fetchWithProxy } from "./shims/proxy";
import { store } from "./shims/store";

const categories = [
  { id: "lyric", prefix: "splayer.mobile.lyric." },
  { id: "lyricTTML", prefix: "splayer.mobile.ttml." },
  { id: "lyricMatch", prefix: "splayer.mobile.lyric-match." },
];
const SONG_CACHE_NAME = "splayer-mobile-songs-v1";
const AUDIO_EXTENSION = /^(aac|ape|flac|m4a|mp3|ogg|opus|wav)$/;
const songMeta = localforage.createInstance({ name: "splayer", storeName: "song-cache" });
interface SongMeta {
  key: string;
  source: TrackSource;
  size: number;
  lastUsedAt: number;
  /** 仅存文件名，读取时兼容旧版的沙盒绝对路径 */
  filePath?: string;
  folderId?: string;
}

const cacheRequest = (key: string): Request =>
  new Request(`https://splayer.invalid/mobile-cache/${encodeURIComponent(key)}`);
const cacheStorage = (): CacheStorage | null =>
  typeof globalThis.caches === "undefined" ? null : globalThis.caches;

const keyFingerprint = (value: string): string => {
  let first = 2166136261;
  let second = 2246822519;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 16777619);
    second = Math.imul(second ^ code, 3267000013);
  }
  return `${(first >>> 0).toString(16).padStart(8, "0")}-${(second >>> 0).toString(16).padStart(8, "0")}`;
};

const nativeAudioExtension = (url: string, mimeType: string | null, data?: Uint8Array): string => {
  const mime = mimeType?.split(";", 1)[0].toLowerCase();
  const byMime: Record<string, string> = {
    "audio/aac": "aac",
    "audio/flac": "flac",
    "audio/mp4": "m4a",
    "audio/mpeg": "mp3",
    "audio/ogg": "ogg",
    "audio/opus": "opus",
    "audio/wav": "wav",
    "audio/x-m4a": "m4a",
    "audio/x-wav": "wav",
  };
  if (mime && byMime[mime]) return byMime[mime];
  try {
    const extension = new URL(url).pathname.split(".").pop()?.toLowerCase();
    if (extension && AUDIO_EXTENSION.test(extension)) return extension;
  } catch {}
  if (data) {
    const text = (offset: number, length: number): string =>
      String.fromCharCode(...data.slice(offset, offset + length));
    if (text(0, 4) === "fLaC") return "flac";
    if (text(0, 4) === "OggS") return "ogg";
    if (text(0, 4) === "RIFF" && text(8, 4) === "WAVE") return "wav";
    if (text(4, 4) === "ftyp") return "m4a";
    if (text(0, 3) === "ID3" || (data[0] === 0xff && (data[1] & 0xe0) === 0xe0)) return "mp3";
  }
  return "mp3";
};

const nativeSongDirectory = async (folderId: string): Promise<string> => {
  const directory = await storageRoot("cache", folderId);
  await mkdir(directory, { recursive: true });
  return directory;
};

const fileUrl = (path: string): string =>
  `file://${path
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/")}`;

/**
 * 只接受当前缓存键生成的文件名，旧沙盒的目录不能用于文件操作
 * @param key - 曲目及音质对应的缓存键
 * @param value - 缓存索引
 * @returns 当前缓存目录中的文件名
 */
const nativeSongName = (key: string, value?: SongMeta | null): string | null => {
  if (value?.key !== key || typeof value.filePath !== "string") return null;
  const name = value.filePath.split("/").at(-1);
  const prefix = `${keyFingerprint(key)}.`;
  return name?.startsWith(prefix) && AUDIO_EXTENSION.test(name.slice(prefix.length)) ? name : null;
};

/**
 * 从当前应用目录定位缓存，覆盖安装后 iOS 会重新分配沙盒路径
 * @param name - 已验证的缓存文件名
 */
const nativeSongPath = async (name: string, folderId = ""): Promise<string> =>
  join(await storageRoot("cache", folderId), name);

/**
 * 清理当前目录中的旧缓存，保留刚写入的同名文件
 * @param key - 曲目缓存键
 * @param value - 旧缓存索引
 * @param keep - 本轮写入的文件名
 */
const removeNativeSong = async (
  key: string,
  value: SongMeta | null,
  keep?: string,
): Promise<void> => {
  const name = nativeSongName(key, value);
  if (name)
    await nativeSongPath(name, value?.folderId)
      .then((path) => (path === keep ? undefined : remove(path)))
      .catch(() => undefined);
};

let pendingPreload: { id: string; key: string; controller: AbortController } | undefined;

/** 取消预读只终止对应的网络请求，正在播放的曲目不受影响 */
export const cancelMobilePreload = (id: string): void => {
  if (pendingPreload?.id === id) pendingPreload.controller.abort();
};

/** 兼容未提供 throwIfAborted 的旧版 WebKit */
const checkPreload = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw new DOMException("预读已取消", "AbortError");
};

/** 分块将音频流落盘，整首写完前不让播放器读到半成品 */
const writeNativeSong = async (
  key: string,
  url: string,
  response: Response,
  value: SongMeta | null,
  signal?: AbortSignal,
): Promise<{ path: string; name: string; size: number; folderId: string }> => {
  const folderId = selectedFolder("cache");
  const directory = await nativeSongDirectory(folderId);
  const temporary = await join(directory, crypto.randomUUID() + ".part");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("歌曲缓存缺少数据流");
  const block = new Uint8Array(256 * 1024);
  const header = new Uint8Array(12);
  let used = 0;
  let size = 0;
  try {
    while (true) {
      checkPreload(signal);
      const { done, value: bytes } = await reader.read();
      if (done) break;
      let offset = 0;
      while (offset < bytes.byteLength) {
        const count = Math.min(block.length - used, bytes.byteLength - offset);
        block.set(bytes.subarray(offset, offset + count), used);
        used += count;
        offset += count;
        if (used === block.length) {
          if (!size) header.set(block.subarray(0, header.length));
          await writeFile(temporary, block, { append: size > 0 });
          size += used;
          used = 0;
          checkPreload(signal);
        }
      }
    }
    if (used) {
      if (!size) header.set(block.subarray(0, Math.min(used, header.length)));
      await writeFile(temporary, block.subarray(0, used), { append: size > 0 });
      size += used;
    }
    const expected = Number(response.headers.get("content-length"));
    if (!size || (expected > 0 && !response.headers.get("content-encoding") && expected !== size))
      throw new Error("歌曲缓存数据不完整");
    const extension = nativeAudioExtension(url, response.headers.get("content-type"), header);
    const name = `${keyFingerprint(key)}.${extension}`;
    const path = await join(directory, name);
    checkPreload(signal);
    await rename(temporary, path);
    await removeNativeSong(key, value, path);
    return { path, name, size, folderId };
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    await remove(temporary).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
};

const songLimit = (): number => {
  const gb = Number(store.get("cache.songCache.sizeLimitGb"));
  return Number.isFinite(gb) && gb > 0 ? gb * 1024 ** 3 : Infinity;
};

const evictSongs = async (): Promise<void> => {
  const storage = cacheStorage();
  const cache = storage ? await storage.open(SONG_CACHE_NAME) : null;
  const keys = await songMeta.keys();
  const entries = (
    await Promise.all(
      keys.map(async (key) => ({ key, value: await songMeta.getItem<SongMeta>(key) })),
    )
  ).filter((item): item is { key: string; value: SongMeta } => Boolean(item.value));
  let total = entries.reduce((sum, item) => sum + item.value.size, 0);
  for (const item of entries.sort((a, b) => a.value.lastUsedAt - b.value.lastUsedAt)) {
    if (total <= songLimit()) break;
    await cache?.delete(cacheRequest(item.value.key));
    await removeNativeSong(item.key, item.value);
    await songMeta.removeItem(item.key);
    total -= item.value.size;
  }
};

/** 统计可重新获取的歌词与歌曲缓存，不包含账号、歌单与下载文件。 */
export const mobileCache = {
  getStats: async () => {
    const stats = await Promise.all(
      categories.map(async ({ id, prefix }) => {
        let size = 0;
        for (let index = 0; index < localStorage.length; index++) {
          const key = localStorage.key(index);
          if (key?.startsWith(prefix))
            size += (key.length + (localStorage.getItem(key)?.length ?? 0)) * 2;
        }
        return { id, kind: "db" as const, path: "localStorage", size };
      }),
    );
    const keys = await songMeta.keys();
    const values = await Promise.all(keys.map((key) => songMeta.getItem<SongMeta>(key)));
    const songSize = values.reduce((sum, value) => sum + (value?.size ?? 0), 0);
    const physical = isTauri() && !isAndroid;
    return songSize > 0 || physical
      ? [
          ...stats,
          {
            id: "songs",
            kind: physical ? ("file" as const) : ("db" as const),
            path: physical
              ? await currentRoot("cache").catch(() => "")
              : isTauri()
                ? "App Cache"
                : "Cache Storage",
            size: songSize,
          },
        ]
      : stats;
  },
  clear: async (id: string) => {
    if (id === "songs") {
      const storage = cacheStorage();
      if (storage) {
        const cache = await storage.open(SONG_CACHE_NAME);
        await Promise.all((await cache.keys()).map((request) => cache.delete(request)));
      }
      const keys = await songMeta.keys();
      await Promise.all(
        keys.map(async (key) => removeNativeSong(key, await songMeta.getItem<SongMeta>(key))),
      );
      await songMeta.clear();
      return;
    }
    const category = categories.find((item) => item.id === id);
    if (!category) throw new Error("未知的缓存分类");
    clearLyricStorage(category.prefix);
  },
  clearAllByKind: async (kind: "file" | "db") => {
    if (kind === "db") categories.forEach(({ prefix }) => clearLyricStorage(prefix));
    if (kind === (isTauri() && !isAndroid ? "file" : "db")) await mobileCache.clear("songs");
  },
  getDir: () => (isTauri() ? currentRoot("cache").catch(() => "") : Promise.resolve("")),
  pickDir: () => pickStorage("cache"),
  resetDir: () => resetStorage("cache"),
  song: {
    lookup: async (key: string) => {
      if (!store.get("cache.songCache.enabled")) return null;
      const value = await songMeta.getItem<SongMeta>(key);
      const name = isTauri() ? nativeSongName(key, value) : null;
      if (name && value) {
        const path = await nativeSongPath(name, value.folderId).catch(() => null);
        if (path && (await exists(path).catch(() => false))) {
          // 最近使用时间写入失败时，仍可播放已确认存在的文件
          await songMeta
            .setItem(key, { ...value, filePath: name, lastUsedAt: Date.now() })
            .catch((err) => console.warn("[cache] 更新歌曲缓存索引失败", err));
          return fileUrl(path);
        }
      }
      const storage = cacheStorage();
      if (!storage) return null;
      const response = await (await storage.open(SONG_CACHE_NAME)).match(cacheRequest(key));
      if (!response) return null;
      if (isTauri()) {
        try {
          const native = await writeNativeSong(key, key, response, value);
          const next = value
            ? {
                ...value,
                filePath: native.name,
                folderId: native.folderId || undefined,
                size: value.size || native.size,
                lastUsedAt: Date.now(),
              }
            : {
                key,
                source: "netease" as TrackSource,
                size: native.size,
                filePath: native.name,
                folderId: native.folderId || undefined,
                lastUsedAt: Date.now(),
              };
          await songMeta.setItem(key, next);
          return fileUrl(native.path);
        } catch {
          return null;
        }
      }
      if (value) await songMeta.setItem(key, { ...value, lastUsedAt: Date.now() });
      return URL.createObjectURL(await response.blob());
    },
    /** 在线预载使用单独的取消句柄，新一代不再保留上一首的网络流 */
    fetch: async (key: string, source: TrackSource, streamUrl: string, preloadId?: string) => {
      if (!store.get("cache.songCache.enabled")) return null;
      const pending = preloadId
        ? { id: preloadId, key, controller: new AbortController() }
        : undefined;
      if (pending) {
        pendingPreload?.controller.abort();
        pendingPreload = pending;
      }
      const signal = pending?.controller.signal;
      try {
        const response = await fetchWithProxy(streamUrl, { signal });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          return null;
        }
        const storage = cacheStorage();
        if (!storage && !isTauri()) return null;
        const value = await songMeta.getItem<SongMeta>(key);
        const native = isTauri()
          ? await writeNativeSong(key, streamUrl, response, value, signal)
          : null;
        if (!native && storage)
          await (await storage.open(SONG_CACHE_NAME)).put(cacheRequest(key), response);
        await songMeta.setItem(key, {
          key,
          source,
          size: native?.size ?? (Number(response.headers.get("content-length")) || 0),
          lastUsedAt: Date.now(),
          ...(native
            ? { filePath: native.name, ...(native.folderId ? { folderId: native.folderId } : {}) }
            : {}),
        });
        await evictSongs();
        return await mobileCache.song.lookup(key);
      } catch (error) {
        if (signal?.aborted) return null;
        throw error;
      } finally {
        if (pendingPreload === pending) pendingPreload = undefined;
      }
    },
    /** 只撤销同一缓存键的预读 */
    cancel: async (key: string) => {
      if (pendingPreload?.key === key) pendingPreload.controller.abort();
    },
  },
};
