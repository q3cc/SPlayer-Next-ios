import { beforeEach, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  invoke: vi.fn(),
  open: vi.fn(),
  writeFile: vi.fn(),
  remove: vi.fn(),
  mkdir: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mock.invoke }));
vi.mock("@tauri-apps/api/path", () => ({
  documentDir: async () => "/Documents",
  appCacheDir: async () => "/Cache",
  join: async (...parts: string[]) => parts.join("/").replace(/\/+/g, "/"),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mock.open }));
vi.mock("@tauri-apps/plugin-fs", () => ({
  mkdir: mock.mkdir,
  writeFile: mock.writeFile,
  remove: mock.remove,
}));
const dir = "file:///Volumes/Media%20files/";
beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  localStorage.clear();
  mock.open.mockResolvedValue(dir);
  mock.invoke.mockResolvedValue({ directories: [{ directory: dir, path: dir }] });
});
it("同一授权可分开存放歌词、下载和缓存，目录切换不重定位旧任务", async () => {
  const api = await import("./directories");
  expect(await api.chooseLyricFolder()).toBe(dir);
  expect(api.usedOutsideLibrary(dir)).toBe(true);
  expect(await api.pickStorage("download")).toEqual({
    ok: true,
    dir: "/Volumes/Media files/SPlayer-Downloads",
  });
  expect(await api.pickStorage("cache")).toEqual({
    ok: true,
    dir: "/Volumes/Media files/SPlayer-Cache",
  });
  expect(mock.open).toHaveBeenCalledWith({
    directory: true,
    multiple: false,
    fileAccessMode: "scoped",
    recursive: true,
  });
  const location = await api.downloadLocation(
    "/Volumes/Media files/SPlayer-Downloads/Artist/title.flac",
  );
  expect(location?.ref).toMatch(/^@[0-9a-f-]{36}\/Artist\/title.flac$/);
  expect(await api.resetStorage("download")).toBe("/Documents/Downloads");
  expect(await api.currentRoot("cache")).toBe("/Volumes/Media files/SPlayer-Cache");
  expect(await api.resolveDownloadRef("title.flac")).toBe("/Documents/Downloads/title.flac");
  vi.resetModules();
  mock.invoke.mockResolvedValue({ directories: [{ directory: dir, path: "file:///Relocated/" }] });
  const restored = await import("./directories");
  expect(await restored.resolveDownloadRef(location!.ref)).toBe(
    "/Relocated/SPlayer-Downloads/Artist/title.flac",
  );
  expect(await restored.cacheRoots()).toEqual(new Set(["/Relocated/SPlayer-Cache"]));
  expect(await restored.currentRoot("download")).toBe("/Documents/Downloads");
  expect(mock.remove).toHaveBeenCalledTimes(2);
  expect(mock.remove.mock.calls.every(([path]) => path.endsWith(".tmp"))).toBe(true);
});
it("失效授权不回退到默认目录的同名文件，用户取消或只读时不切换", async () => {
  const api = await import("./directories");
  mock.open.mockResolvedValueOnce(null);
  expect((await api.pickStorage("cache")).ok).toBe(false);
  mock.writeFile.mockRejectedValueOnce(new Error("read only"));
  await expect(api.pickStorage("cache")).rejects.toThrow("read only");
  expect(await api.currentRoot("cache")).toBe("/Cache/splayer-song-cache");
  const { dir: root } = await api.pickStorage("download");
  const loc = await api.downloadLocation(root + "/test.flac");
  mock.invoke.mockResolvedValue({
    directories: [{ directory: dir, path: null, error: "lost grant" }],
  });
  await api.directoryGrants(true);
  expect(await api.resolveDownloadRef(loc!.ref)).toBeNull();
  await expect(api.currentRoot("download")).rejects.toThrow("lost grant");
  expect(await api.resetStorage("download")).toBe("/Documents/Downloads");
});
it("相对下载路径禁止越界和空路径分量", async () => {
  const api = await import("./directories");
  for (const path of ["/file", "a/../b", "a//b", "a/./b", "x\\y", "../b", ""]) {
    expect(await api.downloadLocation("/Documents/Downloads/" + path)).toBeNull();
    expect(await api.resolveDownloadRef(path)).toBeNull();
  }
  expect(await api.downloadLocation("/Documents/Downloads-old/other.mp3")).toBeNull();
});
