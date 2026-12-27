import { invoke } from "@tauri-apps/api/core";
import { appCacheDir, documentDir, join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { mkdir, remove, writeFile } from "@tauri-apps/plugin-fs";
import { isAndroid } from "./platform";

type Role = "cache" | "download";
type Grant = { directory: string; path: string | null; error: string | null };
type Folder = { id: string; directory: string; role: Role | "lyrics" };
const recordsKey = "splayer.mobile.storageFolders";
const activeKey = (role: Role) => "splayer.mobile.active." + role;
let pending: Promise<Grant[]> | undefined;
const roots = new Map<string, Promise<string>>();
const folderId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

/** 目录书签属于设备，不从其他设备导入的设置中获取文件写权限。 */
const folders = (): Folder[] => {
  try {
    const data = JSON.parse(localStorage.getItem(recordsKey) || "[]");
    return Array.isArray(data)
      ? data.filter(
          (item) =>
            item &&
            folderId.test(item.id) &&
            typeof item.directory === "string" &&
            ["lyrics", "cache", "download"].includes(item.role),
        )
      : [];
  } catch {
    return [];
  }
};

/** 文件选择器返回 file URL，文件系统 API 需要解码后的绝对路径。 */
export const nativePath = (path: string): string =>
  path.startsWith("file:") ? decodeURIComponent(new URL(path).pathname) : path;

/** 各模块共用书签恢复结果，不会将所有授权目录都加入曲库。 */
export const directoryGrants = (refresh = false): Promise<Grant[]> => {
  if (isAndroid) return Promise.resolve([]);
  if (refresh) {
    pending = undefined;
    roots.clear();
  }
  return (pending ??= invoke<{ directories: Grant[] }>("plugin:dialog|directory_access", {
    options: { directory: null },
  })
    .then(({ directories }) => directories ?? [])
    .catch((error) => {
      pending = undefined;
      throw error;
    }));
};

/** 已用于歌词或文件存储的目录保留书签，不自动加入曲库。 */
export const usedOutsideLibrary = (directory: string): boolean =>
  folders().some((item) => item.directory === directory);

/** 书签会随文件提供商重新定位，使用原授权标识而非临时路径。 */
export const resolveGrantedFolder = async (directory: string): Promise<string> => {
  const grant = (await directoryGrants()).find(
    (item) => item.directory === directory || item.path === directory,
  );
  if (!grant?.path) throw new Error(grant?.error || "目录授权已失效，请重新选择文件夹");
  return grant.path;
};

const subdir = (role: Role) => (role === "cache" ? "SPlayer-Cache" : "SPlayer-Downloads");
export const selectedFolder = (role: Role): string => localStorage.getItem(activeKey(role)) || "";
/** 只根据已登记的本机授权计算读写路径。 */
const findRoot = async (role: Role, id: string): Promise<string> => {
  if (!id)
    return role === "download"
      ? join(await documentDir(), "Downloads")
      : join(await appCacheDir(), "splayer-song-cache");
  const folder = folders().find((item) => item.role === role && item.id === id);
  if (!folder) throw new Error("请重新选择存储目录");
  return join(nativePath(await resolveGrantedFolder(folder.directory)), subdir(role));
};

/** 恢复下载记录时同一目录只查找一次，重新授权会清理旧路径。 */
export const storageRoot = (role: Role, id: string): Promise<string> => {
  const key = role + "/" + id;
  const known = roots.get(key);
  if (known) return known;
  const result = findRoot(role, id).catch((error) => {
    if (roots.get(key) === result) roots.delete(key);
    throw error;
  });
  if (roots.size >= 96) roots.clear();
  roots.set(key, result);
  return result;
};

/** 避免扫描应用专用缓存目录，不按目录名字忽略用户自己的音乐。 */
export const cacheRoots = async (): Promise<Set<string>> => {
  const records = folders().filter((folder) => folder.role === "cache");
  const entries = await Promise.all(
    records.map((item) => storageRoot("cache", item.id).catch(() => null)),
  );
  return new Set(entries.filter((path): path is string => !!path));
};

/** 当前选择只影响新任务。 */
export const currentRoot = (role: Role): Promise<string> => storageRoot(role, selectedFolder(role));

/** 记录不同目录的用途，多种用途可以共享同一个书签。 */
const choose = async (role: Folder["role"]): Promise<Folder | null> => {
  if (isAndroid) return null;
  const picked = await open({
    directory: true,
    multiple: false,
    recursive: true,
    fileAccessMode: "scoped",
  });
  if (!picked) return null;
  const grant = (await directoryGrants(true)).find(
    (item) => item.path === picked || item.directory === picked,
  );
  if (!grant?.path) throw new Error("无法保存目录授权，请重新选择");
  const list = folders();
  const record = list.find((item) => item.role === role && item.directory === grant.directory);
  if (record) return record;
  const next = { id: crypto.randomUUID(), directory: grant.directory, role };
  localStorage.setItem(recordsKey, JSON.stringify([...list, next]));
  return next;
};
/** 仅保存歌词目录授权标识。 */
export const chooseLyricFolder = async (): Promise<string | null> =>
  (await choose("lyrics"))?.directory ?? null;

/** 仅使用专属子目录，测试可写后切换，不搬移或清空已有文件。 */
export const pickStorage = async (role: Role) => {
  const folder = await choose(role);
  if (!folder)
    return {
      ok: false as const,
      reason: "canceled" as const,
      dir: await currentRoot(role).catch(() => ""),
    };
  const dir = await storageRoot(role, folder.id);
  await mkdir(dir, { recursive: true });
  const probe = await join(dir, crypto.randomUUID() + ".tmp");
  await writeFile(probe, new Uint8Array([0]), { createNew: true });
  await remove(probe);
  localStorage.setItem(activeKey(role), folder.id);
  return { ok: true as const, dir };
};

/** 恢复应用默认目录，保留其他授权供旧文件读取。 */
export const resetStorage = (role: Role): Promise<string> => {
  localStorage.removeItem(activeKey(role));
  return currentRoot(role);
};

/** 默认目录延用旧版相对路径；自定义目录只持久化本机书签编号和相对路径。 */
export const downloadLocation = async (
  path: string,
): Promise<{ root: string; ref: string } | null> => {
  const ids = [
    ...folders()
      .filter((item) => item.role === "download")
      .map((item) => item.id),
    "",
  ];
  let best: { root: string; ref: string } | null = null;
  for (const id of ids) {
    const root = await storageRoot("download", id).catch(() => null);
    if (root && path.startsWith(root + "/") && (!best || root.length > best.root.length)) {
      const part = path.slice(root.length + 1);
      if (
        !part ||
        part.includes("\\") ||
        part.split("/").some((segment) => !segment || segment === ".." || segment === ".")
      )
        return null;
      best = { root, ref: (id ? "@" + id + "/" : "") + part };
    }
  }
  return best;
};

/** 旧任务和离线索引均按创建时的目录读取，防止切换后删除其他目录的同名文件。 */
export const resolveDownloadRef = async (ref: string): Promise<string | null> => {
  const match = /^@([a-f0-9-]{36})\/(.*)$/i.exec(ref);
  if (match && !folderId.test(match[1])) return null;
  const relative = match?.[2] ?? ref;
  if (
    !relative ||
    relative.includes("\\") ||
    relative.split("/").some((part) => !part || part === ".." || part === ".")
  )
    return null;
  const root = await storageRoot("download", match?.[1] ?? "").catch(() => null);
  return root ? join(root, relative) : null;
};
