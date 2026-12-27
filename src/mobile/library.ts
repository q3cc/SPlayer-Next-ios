import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { readDir, remove, stat } from "@tauri-apps/plugin-fs";
import type {
  ScannedFolder,
  AlbumSummary,
  ArtistSummary,
  LibraryApi,
  ScanProgress,
} from "@shared/types/library";
import type { Track } from "@shared/types/player";
import { startFolderTrace } from "./folderTrace";
import { isAndroid } from "./platform";
import {
  directoryGrants as restoreGrants,
  usedOutsideLibrary,
  cacheRoots,
  nativePath,
} from "./directories";
import { expandCueSheets } from "./cue";
import { readDownloadMedia } from "./downloadMedia";

const TRACKS_STORAGE_KEY = "splayer.mobile.library";
const DIRECTORIES_STORAGE_KEY = "splayer.mobile.scanDirs";
const AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "aac", "wav", "flac", "ogg", "opus", "ape"]);
if (!isAndroid) for (const extension of ["aif", "aiff", "alac"]) AUDIO_EXTENSIONS.add(extension);
const AUDIO_FILTER_EXTENSIONS = [...AUDIO_EXTENSIONS];
const listeners = new Set<(progress: ScanProgress) => void>();

const readJson = <T>(key: string, fallback: T): T => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "") as T;
  } catch {
    return fallback;
  }
};

let tracks = readJson<Track[]>(TRACKS_STORAGE_KEY, []);
let scanDirs = readJson<string[]>(DIRECTORIES_STORAGE_KEY, []);
let addingDirectory = false;
let grantsReady: Promise<void> | undefined;
let directoryGrants: DirectoryGrant[] = [];

type DirectoryGrant = { directory: string; path: string | null; error: string | null };

const restoreDirectoryGrants = async (): Promise<void> => {
  if (!isTauri() || isAndroid) return;
  const grants = (await restoreGrants(true)).filter(
    (grant) =>
      !usedOutsideLibrary(grant.directory) ||
      scanDirs.includes(grant.directory) ||
      (!!grant.path && scanDirs.includes(grant.path)),
  );
  directoryGrants = grants;
  const restored = grants.filter((grant) => grant.path).map((grant) => grant.path as string);
  const failed = grants.filter((grant) => grant.error);
  if (restored.length || failed.length) {
    const grantDirectories = new Set(grants.map((grant) => grant.directory));
    const preserved = scanDirs.filter(
      (directory) => !grantDirectories.has(directory) && !restored.includes(directory),
    );
    scanDirs = [...new Set([...preserved, ...restored, ...failed.map((grant) => grant.directory)])];
    persist();
  }
};

const ensureDirectoryGrants = (): Promise<void> =>
  (grantsReady ??= restoreDirectoryGrants().catch((error) => {
    grantsReady = undefined;
    throw error;
  }));

const persist = (): void => {
  localStorage.setItem(TRACKS_STORAGE_KEY, JSON.stringify(tracks));
  localStorage.setItem(DIRECTORIES_STORAGE_KEY, JSON.stringify(scanDirs));
  window.dispatchEvent(new Event("splayer:siri-data-changed"));
};
const success = <T>(data?: T) => ({ success: true as const, data });
const announce = (progress: ScanProgress): void =>
  listeners.forEach((listener) => listener(progress));

/** 系统文件地址需要解码；普通路径中的百分号是合法文件名字符。 */
const pathName = (path: string): string => {
  const name = path.split("/").pop() ?? path;
  return path.startsWith("file:") ? decodeURIComponent(name) : name;
};
const withoutExtension = (name: string): string => name.replace(/\.[^.]+$/, "");
const extensionOf = (path: string): string => path.split(".").pop()?.toLocaleLowerCase() ?? "";
const idFor = (path: string): string => {
  let hash = 2166136261;
  for (let index = 0; index < path.length; index += 1) {
    hash = Math.imul(hash ^ path.charCodeAt(index), 16777619);
  }
  return `mobile-${(hash >>> 0).toString(16)}`;
};

const childPath = async (parent: string, name: string): Promise<string> => {
  if (parent.startsWith("file:")) {
    const base = parent.endsWith("/") ? parent : `${parent}/`;
    return new URL(encodeURIComponent(name), base).toString();
  }
  return join(parent, name);
};

const listAudioFiles = async (
  root: string,
  trace: ReturnType<typeof startFolderTrace>,
  signal?: AbortSignal,
): Promise<string[]> => {
  const files: string[] = [];
  const ignored = await cacheRoots();
  const pending = [root];
  let visited = 0;
  while (pending.length) {
    if (signal?.aborted) throw new DOMException("扫描已取消", "AbortError");
    const current = pending.pop();
    if (!current || ignored.has(nativePath(current).replace(/\/+$/, ""))) continue;
    const sampled = visited < 10 || visited % 100 === 0;
    if (sampled) trace.log("read-dir-begin", { index: visited });
    const entries = await readDir(current);
    if (sampled) trace.log("read-dir-end", { index: visited, count: entries.length });
    visited++;
    for (const entry of entries) {
      const path = await childPath(current, entry.name);
      if (entry.isSymlink) continue;
      if (entry.isDirectory) pending.push(path);
      else if (
        entry.isFile &&
        (AUDIO_EXTENSIONS.has(extensionOf(entry.name)) ||
          (!isAndroid && extensionOf(entry.name) === "cue"))
      )
        files.push(path);
    }
  }
  return files;
};

const trackFromFile = async (path: string): Promise<Track> => {
  const info = await stat(path);
  const downloaded = isTauri() ? await readDownloadMedia(path).catch(() => null) : null;
  const tags = isTauri()
    ? await invoke<{
        title?: string;
        artist?: string;
        album?: string;
        duration?: number;
        coverPath?: string;
      }>("plugin:native-audio|read_metadata", { source: path, autoPlay: false }).catch(
        () =>
          ({}) as {
            title?: string;
            artist?: string;
            album?: string;
            duration?: number;
            coverPath?: string;
          },
      )
    : {};
  const fallbackTime = Date.now();
  const artwork = tags.coverPath ?? downloaded?.coverPath;
  return {
    id: idFor(path),
    source: "local",
    path,
    title: downloaded?.track.title || tags.title || withoutExtension(pathName(path)),
    artists: downloaded?.track.artists ?? [{ name: tags.artist || "Unknown Artist" }],
    album: downloaded?.track.album ?? (tags.album ? { name: tags.album } : undefined),
    duration: tags.duration || downloaded?.track.duration || 0,
    cover: artwork ? convertFileSrc(artwork) : undefined,
    coverOriginal: artwork ? convertFileSrc(artwork) : undefined,
    fileSize: info.size,
    mtime: info.mtime?.getTime() ?? fallbackTime,
    ctime: info.birthtime?.getTime() ?? fallbackTime,
  };
};

/**
 * 扫描移动端系统目录并转换为公共曲目结构
 * @param directories - 系统文件选择器返回的目录
 * @returns 可直接交给公共曲库 store 的曲目
 */
export const scanMobileDirectories = async (
  directories: readonly string[],
  signal?: AbortSignal,
): Promise<Track[]> => {
  const trace = startFolderTrace();
  trace.log("scan-begin", { directories: directories.length });
  const paths = [
    ...new Set(
      (await Promise.all(directories.map((dir) => listAudioFiles(dir, trace, signal)))).flat(),
    ),
  ];
  const sheets: string[] = [];
  trace.log("enumerate-end", { audioFiles: paths.length });
  const next: Track[] = [];
  announce({ phase: "scanning", total: paths.length, scanned: 0 });
  for (const [index, path] of paths.entries()) {
    if (index < 10 || index % 100 === 0) trace.log("track-read-begin", { index });
    if (signal?.aborted) throw new DOMException("扫描已取消", "AbortError");
    if (extensionOf(path) === "cue") sheets.push(path);
    else next.push(await trackFromFile(path));
    if (index < 10 || index % 100 === 0) trace.log("track-read-end", { index });
    announce({
      phase: "scanning",
      total: paths.length,
      scanned: index + 1,
      current: pathName(path),
    });
  }
  trace.log("scan-end", { tracks: next.length });
  return sheets.length ? expandCueSheets(sheets, next, idFor, signal) : next;
};

let scanController: AbortController | undefined;
const scanDirectories = async (signal: AbortSignal): Promise<void> => {
  if (isTauri()) {
    await ensureDirectoryGrants();
    const failed = directoryGrants.find((grant) => grant.error);
    if (failed) throw new Error(failed.error!);
  }
  const scanned = await scanMobileDirectories(scanDirs, signal);
  if (signal.aborted) throw new DOMException("扫描已取消", "AbortError");
  const scannedDirectories = scanDirs;
  const imported = tracks.filter(
    (track) =>
      !track.path ||
      !scannedDirectories.some((directory) => isWithin(track.cuePath ?? track.path!, directory)),
  );
  tracks = [...imported, ...scanned];
  persist();
  announce({ phase: "done", total: tracks.length, scanned: tracks.length });
};

const isWithin = (path: string, directory: string): boolean => {
  const prefix = directory.endsWith("/") ? directory : `${directory}/`;
  return path === directory || path.startsWith(prefix);
};

export const resolveMobileAudioSource = (source: string): string => {
  if (source.startsWith("file:")) {
    return convertFileSrc(decodeURIComponent(new URL(source).pathname));
  }
  if (/^(https?|blob|data|asset|content):/i.test(source)) return source;
  return convertFileSrc(source);
};

export const getMobileTrack = (id: string): Track | undefined =>
  tracks.find((track) => track.id === id);

const importFiles = async (paths: string[]): Promise<number> => {
  const known = new Set(tracks.map((track) => track.path));
  const now = Date.now();
  const additions = paths
    .filter((path) => {
      if (!AUDIO_EXTENSIONS.has(extensionOf(path)) || known.has(path)) return false;
      known.add(path);
      return true;
    })
    .map<Track>((path) => ({
      id: idFor(path),
      source: "local",
      path,
      title: withoutExtension(pathName(path)),
      artists: [{ name: "Unknown Artist" }],
      duration: 0,
      mtime: now,
      ctime: now,
    }));
  if (!additions.length) return 0;
  if (!isAndroid && isTauri()) {
    for (const [index, track] of additions.entries()) {
      additions[index] = await trackFromFile(track.path!).catch(() => track);
    }
  }
  tracks = [...tracks, ...additions];
  persist();
  return additions.length;
};

export const mobileLibrary: LibraryApi = {
  scan: async () => {
    const trace = startFolderTrace();
    try {
      if (scanController) return { success: false, error: "已有扫描正在进行" };
      const controller = new AbortController();
      scanController = controller;
      try {
        await scanDirectories(controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        announce({
          phase: "done",
          total: tracks.length,
          scanned: tracks.length,
          hasChanges: false,
        });
        return { success: false, error: "canceled" };
      } finally {
        scanController = undefined;
      }
      trace.log("scan-persisted");
      return success();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      trace.log("scan-error", { errorType: error instanceof Error ? error.name : typeof error });
      announce({ phase: "error", total: 0, scanned: 0, error: message });
      return { success: false, error: message };
    }
  },
  cancelScan: async () => {
    scanController?.abort();
    return success();
  },
  getTracks: async () => success(tracks),
  quickSearch: async (keyword) => {
    const query = keyword.trim().toLocaleLowerCase();
    const [songs, albums, artists] = await Promise.all([
      mobileLibrary.searchTracks(query),
      mobileLibrary.getAlbums(),
      mobileLibrary.getArtists(),
    ]);
    return success({
      tracks: (songs.data ?? []).slice(0, 20),
      albums: (albums.data ?? [])
        .filter((album) => album.name.toLocaleLowerCase().includes(query))
        .slice(0, 10),
      artists: (artists.data ?? [])
        .filter((artist) => artist.name.toLocaleLowerCase().includes(query))
        .slice(0, 10),
    });
  },
  getScannedFolders: async () => {
    const roots: ScannedFolder[] = [];
    const folders = new Map<string, ScannedFolder>();
    for (const directory of scanDirs) {
      const root = { name: pathName(directory), path: directory };
      roots.push(root);
      folders.set(directory, root);
    }
    for (const track of tracks) {
      const file = track.cuePath ?? track.path;
      if (!file) continue;
      const directory = scanDirs.find((dir) => isWithin(file, dir));
      if (!directory) continue;
      let parent = folders.get(directory)!;
      for (const name of file.slice(directory.length).split("/").slice(0, -1).filter(Boolean)) {
        const path = parent.path.replace(/\/$/, "") + "/" + name;
        let folder = folders.get(path);
        if (!folder) {
          folder = { name: pathName(path), path };
          (parent.children ??= []).push(folder);
          folders.set(path, folder);
        }
        parent = folder;
      }
    }
    return success(roots);
  },
  getAlbums: async () => {
    const groups = new Map<string, AlbumSummary>();
    for (const track of tracks) {
      const name = track.album?.name || "Unknown Album";
      const item = groups.get(name) ?? {
        name,
        artist: track.album?.artist || track.artists.map((artist) => artist.name).join(" / "),
        cover: track.cover,
        trackCount: 0,
      };
      item.trackCount++;
      groups.set(name, item);
    }
    return success([...groups.values()]);
  },
  getArtists: async () => {
    const groups = new Map<string, ArtistSummary>();
    for (const track of tracks) {
      for (const artist of track.artists) {
        const item = groups.get(artist.name) ?? {
          name: artist.name,
          cover: track.cover,
          trackCount: 0,
        };
        item.trackCount++;
        groups.set(artist.name, item);
      }
    }
    return success([...groups.values()]);
  },
  getAlbumTracks: async (name) => success(tracks.filter((track) => track.album?.name === name)),
  getArtistTracks: async (name) =>
    success(tracks.filter((track) => track.artists.some((artist) => artist.name === name))),
  getTracksByIds: async (ids) => {
    const wanted = new Set(ids);
    return success(tracks.filter((track) => wanted.has(track.id)));
  },
  searchTracks: async (query) => {
    const normalized = query.trim().toLocaleLowerCase();
    return success(
      tracks.filter((track) =>
        [track.title, track.album?.name, ...track.artists.map((artist) => artist.name)].some(
          (value) => value?.toLocaleLowerCase().includes(normalized),
        ),
      ),
    );
  },
  getTrackCount: async () => success(tracks.length),
  getRandomTrack: async () =>
    success(tracks.length ? tracks[Math.floor(Math.random() * tracks.length)] : null),
  getRandomTracks: async (limit) =>
    success([...tracks].sort(() => Math.random() - 0.5).slice(0, limit)),
  isScanning: async () => success(Boolean(scanController)),
  addTracksFromFiles: async () => {
    if (addingDirectory) return { success: false, error: "文件选择或导入正在进行中" };
    addingDirectory = true;
    try {
      const selected = await open({
        multiple: true,
        directory: false,
        ...(isAndroid ? { fileAccessMode: "copy" as const } : {}),
        filters: [{ name: "Audio", extensions: AUDIO_FILTER_EXTENSIONS }],
      });
      const paths = selected == null ? [] : Array.isArray(selected) ? selected : [selected];
      if (!paths.length) return { success: false, error: "canceled" };
      const added = await importFiles(paths);
      announce({ phase: "done", total: added, scanned: added });
      return success(added);
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      addingDirectory = false;
    }
  },
  addScanDir: async () => {
    if (isAndroid) return { success: false, error: "请使用添加歌曲导入音频文件" };
    const trace = startFolderTrace();
    trace.log("add-enter", { busy: addingDirectory, directories: scanDirs.length });
    if (addingDirectory) return { success: false, error: "文件夹选择或导入正在进行中" };
    addingDirectory = true;
    let stage = "open-pending";
    const pendingTimer = trace.id
      ? setTimeout(() => trace.log("still-pending", { waitingFor: stage }), 15000)
      : undefined;
    try {
      if (isTauri()) await ensureDirectoryGrants();
      const options = {
        directory: true,
        multiple: false as const,
        recursive: true,
        fileAccessMode: "scoped" as const,
        ...(trace.id ? { diagnosticId: trace.id } : {}),
      };
      trace.log("open-call", { build: __COMMIT_HASH__, visibility: document.visibilityState });
      const selected = await open(options);
      trace.log("open-return", { selected: Boolean(selected) });
      if (!selected) return { success: false, error: "canceled" };
      if (isTauri()) {
        grantsReady = undefined;
        await ensureDirectoryGrants();
      }
      stage = "stat-pending";
      trace.log("stat-begin");
      if (!(await stat(selected)).isDirectory) {
        trace.log("stat-not-directory");
        return { success: false, error: "请选择文件夹，而不是音频文件" };
      }
      trace.log("stat-end");
      if (!scanDirs.includes(selected)) {
        scanDirs = [...scanDirs, selected];
        stage = "persist-pending";
        trace.log("persist-begin");
        persist();
        trace.log("persist-end");
      }
      trace.log("add-success");
      return success(selected);
    } catch (error) {
      trace.log("add-error", {
        waitingFor: stage,
        errorType: error instanceof Error ? error.name : typeof error,
      });
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(pendingTimer);
      addingDirectory = false;
      trace.log("add-finished");
    }
  },
  removeScanDir: async (directory) => {
    if (isTauri() && !isAndroid) {
      await ensureDirectoryGrants();
      const original =
        directoryGrants.find((grant) => grant.path === directory)?.directory ?? directory;
      if (!usedOutsideLibrary(original)) {
        await invoke("plugin:dialog|directory_access", { options: { directory } });
        await restoreGrants(true);
      }
      directoryGrants = directoryGrants.filter(
        (grant) => grant.directory !== directory && grant.path !== directory,
      );
    }
    scanDirs = scanDirs.filter((item) => item !== directory);
    tracks = tracks.filter(
      (track) => !track.path || !isWithin(track.cuePath ?? track.path, directory),
    );
    persist();
    return success();
  },
  getScanDirs: async () => {
    if (isTauri() && !isAndroid) await ensureDirectoryGrants();
    return success(scanDirs);
  },
  deleteTracks: async (paths) => {
    const deletedPaths = new Set<string>();
    for (const path of paths) {
      if (path.startsWith("cue://")) continue;
      try {
        await remove(path);
        deletedPaths.add(path);
      } catch {}
    }
    const deleted = deletedPaths.size;
    tracks = tracks.filter((track) => !track.path || !deletedPaths.has(track.path));
    persist();
    return success({ deleted, failed: paths.length - deleted });
  },
  readTags: async (path) =>
    isAndroid
      ? { success: false, error: "Android 暂不支持编辑标签" }
      : (await import("./audioTags")).readTags(path),
  writeTags: async (edits) => {
    if (isAndroid) return { success: false, error: "Android 暂不支持编辑标签" };
    const { editLocalTracks } = await import("./audioTags");
    const results = await editLocalTracks(edits, tracks);
    for (const result of results) {
      const index = tracks.findIndex((item) => item.path === result.path);
      if (result.track && index >= 0) tracks[index] = result.track;
    }
    if (results.some((item) => item.success)) persist();
    return success(results);
  },
  pickCoverImage: async () =>
    isAndroid
      ? { success: false, error: "Android 暂不支持编辑标签" }
      : (await import("./audioTags")).pickCoverImage(),
  fetchArtistAvatar: async (name) =>
    success(isAndroid ? null : await (await import("./artistAvatar")).artistAvatar(name)),
  prefetchArtistAvatars: async (names) =>
    success(isAndroid ? {} : await (await import("./artistAvatar")).prefetchAvatars(names)),
  onScanProgress: (callback) => {
    listeners.add(callback);
    return () => listeners.delete(callback);
  },
};
