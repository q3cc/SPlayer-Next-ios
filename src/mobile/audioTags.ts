import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { appCacheDir, join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { mkdir, remove, stat } from "@tauri-apps/plugin-fs";
import type { TagEditRequest, TagWriteOutcome, TrackTags } from "@shared/types/tagEditor";
import type { Track } from "@shared/types/player";
import type { LibraryApi } from "@shared/types/library";
import { nativePath, resolveGrantedFolder } from "./directories";
import { saveCover, updateDownloadTags } from "./downloadMedia";

/** 先恢复文件提供商的目录授权。单独导入的文件由应用沙盒管理。 */
const restoreFile = async (path: string): Promise<string> => {
  if (!path.startsWith("file:")) return path;
  const { directoryGrants } = await import("./directories");
  const grant = (await directoryGrants())
    .filter((item) => path.startsWith(item.directory.replace(/\/$/, "") + "/"))
    .sort((a, b) => b.directory.length - a.directory.length)[0];
  return grant
    ? (await resolveGrantedFolder(grant.directory)).replace(/\/$/, "") +
        "/" +
        path.slice(grant.directory.replace(/\/$/, "").length + 1)
    : path;
};

/** null 表示仅读取，空字段不会覆盖文件中的其他标签。 */
export const audioTags = async (
  path: string,
  edit?: Omit<TagEditRequest, "path" | "coverUrl">,
): Promise<TrackTags> => {
  const result = await invoke<TrackTags>("mobile_audio_tags", {
    path: await restoreFile(path),
    edit: edit ?? null,
  });
  return Object.fromEntries(
    Object.entries(result).filter(([, value]) => value != null),
  ) as unknown as TrackTags;
};

export const readTags: LibraryApi["readTags"] = async (path) => {
  try {
    return { success: true, data: await audioTags(path) };
  } catch (error) {
    return { success: false, error: String(error) };
  }
};

export const pickCoverImage: LibraryApi["pickCoverImage"] = async () => {
  try {
    const path = await open({
      multiple: false,
      directory: false,
      filters: [{ name: "Image", extensions: ["jpg", "jpeg", "png"] }],
    });
    if (!path) return { success: false, error: "canceled" };
    const location = nativePath(path);
    const info = await stat(location);
    if (!info.isFile || info.size > 12 * 1024 * 1024) throw new Error("请选择小于 12 MB 的图片");
    return { success: true, data: { path: location, dataUrl: convertFileSrc(location) } };
  } catch (error) {
    return { success: false, error: String(error) };
  }
};

/** 批量编辑依次执行，避免同时复制多个大音频。在线封面失败仍可保存已修改的文本。 */
export const editLocalTracks = async (
  edits: TagEditRequest[],
  tracks: Track[],
): Promise<TagWriteOutcome[]> => {
  const results: TagWriteOutcome[] = [];
  for (const { path, coverUrl, ...fields } of edits) {
    let temporary: string | undefined;
    try {
      const original = tracks.find((item) => item.path === path && !item.cuePath);
      if (!original) throw new Error("请先将音频文件加入曲库");
      if (coverUrl && !fields.coverPath && /^https?:\/\//i.test(coverUrl)) {
        const dir = await join(await appCacheDir(), "tag-images");
        await mkdir(dir, { recursive: true });
        temporary = await saveCover(coverUrl, await join(dir, crypto.randomUUID())).catch(
          () => undefined,
        );
        if (!temporary && !Object.values(fields).some((value) => value != null))
          throw new Error("无法读取封面");
        fields.coverPath = temporary;
      }
      const tags = await audioTags(path, fields);
      const info = await stat(path).catch(() => null);
      const file = await restoreFile(path);
      const metadata = await invoke<{ coverPath?: string }>("plugin:native-audio|read_metadata", {
        source: file,
        autoPlay: false,
      }).catch(() => null);
      const cover = metadata?.coverPath ? convertFileSrc(metadata.coverPath) : original.cover;
      const track: Track = {
        ...original,
        title:
          tags.title ||
          nativePath(path)
            .split("/")
            .pop()!
            .replace(/\.[^.]+$/, ""),
        artists: [{ name: tags.artist || "Unknown Artist" }],
        album: tags.album ? { name: tags.album, artist: tags.albumArtist } : undefined,
        year: tags.year,
        genre: tags.genre,
        track: tags.trackNumber,
        disc: tags.discNumber,
        cover,
        coverOriginal: cover,
        fileSize: info?.size ?? original.fileSize,
        mtime: info?.mtime?.getTime() ?? Date.now(),
      };
      await updateDownloadTags(nativePath(file), track, metadata?.coverPath, fields.lyrics).catch(
        (error) => console.warn("[tags] 更新离线信息失败", error),
      );
      results.push({ path, success: true, track });
    } catch (error) {
      results.push({ path, success: false, error: String(error) });
    } finally {
      if (temporary) await remove(temporary).catch(() => undefined);
    }
  }
  return results;
};
