import { neteaseCdnUrl } from "@shared/utils/neteaseCdnUrl";
import { convertFileSrc } from "@tauri-apps/api/core";
import { appCacheDir, join } from "@tauri-apps/api/path";
import { exists, mkdir } from "@tauri-apps/plugin-fs";
import localforage from "localforage";
import { fetchWithProxy } from "./shims/proxy";
import { store } from "./shims/store";
import { saveCover } from "./downloadMedia";

const index = localforage.createInstance({ name: "splayer", storeName: "artist-images" });
const inflight = new Map<string, Promise<string | null>>();
let queue = Promise.resolve();
let lastRequest = 0;

/** 只使用当前搜索平台唯一的同名歌手。遇到重名时拒绝猜测。 */
const searchPhoto = async (name: string): Promise<string | undefined | null> => {
  const { searchArtists } = await import("@/apis/search");
  const { useStatusStore } = await import("@/stores/status");
  const platform = useStatusStore().searchPlatform;
  if (document.hidden || !store.get("library.artistAvatars")) return;
  const { items } = await searchArtists(platform, name, 0, 5);
  const key = name.normalize("NFKC").toLowerCase();
  const matches = items.filter((item) => item.title.trim().normalize("NFKC").toLowerCase() === key);
  if (matches.length > 1) return null;
  const url = neteaseCdnUrl(matches[0]?.cover ?? "");
  return /^https:\/\//i.test(url) ? url : undefined;
};

/** 优先复用当前平台的头像，再查公开资料库。限制请求速率，单个错误不会使整批中断。 */
const lookup = async (name: string): Promise<string | null> => {
  const key = name.toLowerCase();
  const folder = await join(await appCacheDir(), "artist-images");
  const entry = await index.getItem<{ time: number; file: string | null }>(key);
  if (entry?.file && /^[a-f0-9-]+\.cover\.(jpg|png|webp)$/.test(entry.file)) {
    const path = await join(folder, entry.file);
    if (await exists(path)) return convertFileSrc(path);
  } else if (entry && Date.now() - entry.time < 7 * 86400000) return null;
  /** 仅缓存明确的无匹配结果，网络中断下次仍可重试。 */
  const missing = async () => {
    await index.setItem(key, { time: Date.now(), file: null });
    return null;
  };
  const delay = lastRequest + 1100 - Date.now();
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  if (document.hidden || !store.get("library.artistAvatars")) return null;
  lastRequest = Date.now();
  let searchFailed = false;
  const photo = await searchPhoto(name).catch(() => {
    searchFailed = true;
    return undefined;
  });
  if (document.hidden || !store.get("library.artistAvatars")) return null;
  if (photo === null) return missing();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    /** 仅在前台且开关保持开启时保存图片，写入成功后才更新索引。 */
    const cachePhoto = async (url: string) => {
      if (document.hidden || !store.get("library.artistAvatars")) return null;
      await mkdir(folder, { recursive: true });
      const saved = await saveCover(
        url,
        await join(folder, crypto.randomUUID()),
        controller.signal,
      );
      await index.setItem(key, { time: Date.now(), file: saved.split("/").pop() });
      return convertFileSrc(saved);
    };
    if (photo) return await cachePhoto(photo);
    const opts = {
      headers: {
        "User-Agent":
          "SPlayer-Next/" + __APP_VERSION__ + " (https://github.com/SPlayer-Dev/SPlayer-Next)",
      },
      signal: controller.signal,
    };
    const search = await fetchWithProxy(
      "https://musicbrainz.org/ws/2/artist/?fmt=json&limit=3&query=" +
        encodeURIComponent('artist:"' + name.replace(/["\\]/g, " ") + '"'),
      opts,
    );
    if (!search.ok) return null;
    const list = (await search.json()).artists as { score: number; id: string }[] | undefined;
    const matches = list?.filter((item) => item.score >= 90 && /^[0-9a-f-]{36}$/i.test(item.id));
    if (matches?.length !== 1) return searchFailed ? null : missing();
    const artist = matches[0];
    if (document.hidden || !store.get("library.artistAvatars")) return null;
    const info = await fetchWithProxy(
      "https://www.theaudiodb.com/api/v1/json/2/artist-mb.php?i=" + artist.id,
      opts,
    );
    if (!info.ok) return null;
    const detail = (await info.json()).artists?.[0];
    const url = detail?.strArtistThumb || detail?.strArtistFanart;
    if (!url || !/^https:\/\//i.test(url)) return searchFailed ? null : missing();
    return await cachePhoto(url);
  } finally {
    clearTimeout(timer);
  }
};

/** 合并同一歌手的请求。网络失败不写入“未找到”标记。 */
export const artistAvatar = (artist: string): Promise<string | null> => {
  const name = artist.trim();
  const key = name.toLowerCase();
  if (
    !store.get("library.artistAvatars") ||
    !name ||
    name.length > 200 ||
    /^(unknown( artist)?|未知歌手|未知艺术家|various artists)$/i.test(key)
  )
    return Promise.resolve(null);
  const existing = inflight.get(key);
  if (existing) return existing;
  if (inflight.size >= 32) return Promise.resolve(null);
  const task = queue
    .then(() => lookup(name))
    .catch(() => null)
    .finally(() => inflight.delete(key));
  queue = task.then(() => undefined);
  inflight.set(key, task);
  return task;
};

/** 逐个更新已加载的歌手页，不等整座曲库查询完毕才显示第一张头像。 */
export const prefetchAvatars = async (names: string[]): Promise<Record<string, string>> => {
  const result: Record<string, string> = Object.create(null);
  for (const name of new Set(names)) {
    if (document.hidden || !store.get("library.artistAvatars")) break;
    const avatar = await artistAvatar(name);
    if (!avatar) continue;
    result[name.trim().toLowerCase()] = avatar;
    const { useLibraryStore } = await import("@/stores/library");
    useLibraryStore().setArtistAvatar(name, avatar);
  }
  return result;
};
