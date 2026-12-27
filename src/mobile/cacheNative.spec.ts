import { beforeEach, expect, it, vi } from "vitest";

const { files, exists, meta, fetchWithProxy, writeFile, remove } = vi.hoisted(() => {
  const files = new Map<string, Uint8Array>();
  const values = new Map<string, unknown>();
  return {
    files,
    exists: vi.fn(async (path: string) => {
      if (!path.startsWith("/app/cache/")) throw new Error("forbidden path");
      return files.has(path);
    }),
    meta: {
      keys: vi.fn(async () => [...values.keys()]),
      getItem: vi.fn(async (key: string) => values.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: unknown) => {
        values.set(key, value);
        return value;
      }),
      removeItem: vi.fn(async (key: string) => values.delete(key)),
      clear: vi.fn(async () => values.clear()),
    },
    fetchWithProxy: vi.fn(),
    writeFile: vi.fn(async (path: string, data: Uint8Array, options?: { append?: boolean }) => {
      const prior = options?.append ? files.get(path) : undefined;
      files.set(path, prior ? new Uint8Array([...prior, ...data]) : data.slice());
    }),
    remove: vi.fn(async (path: string) => files.delete(path)),
  };
});

vi.mock("localforage", () => ({ default: { createInstance: () => meta } }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true }));
vi.mock("@tauri-apps/api/path", () => ({
  appCacheDir: async () => "/app/cache",
  join: async (...parts: string[]) => parts.join("/"),
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  exists,
  mkdir: vi.fn(),
  remove,
  rename: async (from: string, to: string) => {
    files.set(to, files.get(from)!);
    files.delete(from);
  },
  writeFile,
}));
vi.mock("./shims/proxy", () => ({ fetchWithProxy }));
vi.mock("./shims/store", () => ({
  store: { get: (key: string) => (key === "cache.songCache.enabled" ? true : 10) },
}));

beforeEach(async () => {
  files.clear();
  exists.mockClear();
  await meta.clear();
  meta.keys.mockClear();
  meta.getItem.mockClear();
  meta.setItem.mockClear();
  meta.removeItem.mockClear();
  meta.clear.mockClear();
  fetchWithProxy.mockReset();
  writeFile.mockClear();
  remove.mockClear();
  localStorage.clear();
});

it("iOS 歌曲缓存写入 AppCache 并返回原生播放器可读取的文件 URL", async () => {
  fetchWithProxy.mockResolvedValue(
    new Response(new Uint8Array([1, 2, 3]), {
      headers: { "content-type": "audio/mp4", "content-length": "3" },
    }),
  );
  const { mobileCache } = await import("./cache");

  const source = await mobileCache.song.fetch(
    "o:netease:42:hq",
    "netease",
    "https://music.example/song.m4a",
  );

  expect(source).toMatch(/^file:\/\/\/app\/cache\/splayer-song-cache\/[\da-f-]+\.m4a$/);
  expect(writeFile).toHaveBeenCalledOnce();
  expect(await mobileCache.getStats()).toContainEqual(
    expect.objectContaining({
      id: "songs",
      kind: "file",
      path: "/app/cache/splayer-song-cache",
      size: 3,
    }),
  );

  await mobileCache.clearAllByKind("db");
  expect(files.size).toBe(1);
  await mobileCache.clearAllByKind("file");
  expect(remove).toHaveBeenCalledOnce();
  expect(files.size).toBe(0);
});

it("无损预载分块写盘，不把整首音频拼进 WebView 内存", async () => {
  const input = new Uint8Array(550000);
  input.set([102, 76, 97, 67]);
  input[262144] = 19;
  input[input.length - 1] = 21;
  const response = new Response(input);
  const full = vi.spyOn(response, "arrayBuffer");
  fetchWithProxy.mockResolvedValue(response);
  const { mobileCache } = await import("./cache");
  const url = await mobileCache.song.fetch(
    "test:stream",
    "local",
    "https://example.com/file",
    "slot",
  );
  expect(full).not.toHaveBeenCalled();
  expect(writeFile).toHaveBeenCalledTimes(3);
  expect(writeFile.mock.calls.every(([, chunk]) => chunk.byteLength <= 262144)).toBe(true);
  expect(url).toMatch(/\.flac$/);
  const result = files.get(url!.slice(7))!;
  expect([result.length, result[262144], result.at(-1)]).toEqual([550000, 19, 21]);
  expect([...files.keys()].some((key) => key.endsWith(".part"))).toBe(false);
});

it("过期预读撤回不影响新一代，取消后没有半首缓存", async () => {
  const { mobileCache, cancelMobilePreload } = await import("./cache");
  const response = new Response(new Uint8Array(300000));
  fetchWithProxy.mockResolvedValue(response);
  writeFile.mockImplementationOnce(async (path, chunk) => {
    files.set(path, chunk);
    cancelMobilePreload("old");
    expect(fetchWithProxy.mock.calls[0][1].signal.aborted).toBe(false);
    cancelMobilePreload("new");
  });
  expect(
    await mobileCache.song.fetch("test:cancel", "local", "https://example.com/file", "new"),
  ).toBeNull();
  expect(files.size).toBe(0);
  expect(meta.setItem).not.toHaveBeenCalled();
});

/** 用旧版绝对路径模拟 iOS 覆盖安装，文件已随数据目录移到新路径 */
const seedPreviousCache = async () => {
  const { mobileCache } = await import("./cache");
  const key = "o:netease:42:hq";
  const url = "https://example.test/silent.wav";
  fetchWithProxy.mockResolvedValueOnce(
    new Response(new Uint8Array([1, 2]), { headers: { "content-type": "audio/wav" } }),
  );
  const source = await mobileCache.song.fetch(key, "netease", url);
  const path = source!.slice(7);
  const name = path.split("/").at(-1)!;
  await meta.setItem(key, {
    key,
    filePath: "/previous/cache/splayer-song-cache/" + name,
    size: 2,
    lastUsedAt: 1,
    source: "netease",
  });
  exists.mockClear();
  return { mobileCache, key, name, path, source, url };
};

it("覆盖安装后按当前目录恢复旧缓存，后续只保存相对文件名", async () => {
  const { mobileCache, key, name, path, source } = await seedPreviousCache();
  expect(await mobileCache.song.lookup(key)).toBe(source);
  expect(exists).toHaveBeenCalledExactlyOnceWith(path);
  expect(await meta.getItem(key)).toMatchObject({ filePath: name });
  expect(await mobileCache.song.lookup(key)).toBe(source);
  expect(fetchWithProxy).toHaveBeenCalledOnce();
});

it("迁移前清理歌曲也能删除新目录中的缓存文件", async () => {
  const { mobileCache, path } = await seedPreviousCache();
  await mobileCache.clear("songs");
  expect(remove).toHaveBeenCalledExactlyOnceWith(path);
  expect(files.size).toBe(0);
});

it("覆盖安装后重写同名缓存不会把刚写好的文件删除", async () => {
  const { mobileCache, key, name, path, source, url } = await seedPreviousCache();
  fetchWithProxy.mockResolvedValueOnce(new Response(new Uint8Array([3, 4, 5])));
  expect(await mobileCache.song.fetch(key, "netease", url)).toBe(source);
  expect(await meta.getItem(key)).toMatchObject({ filePath: name });
  expect(files.get(path)).toEqual(new Uint8Array([3, 4, 5]));
  expect(remove).not.toHaveBeenCalled();
});

it("旧缓存换格式时只清理当前目录中的旧文件", async () => {
  const { mobileCache, key, path } = await seedPreviousCache();
  fetchWithProxy.mockResolvedValueOnce(new Response(new Uint8Array([6])));
  const next = await mobileCache.song.fetch(key, "netease", "https://example.test/silent.flac");
  expect(next).toMatch(/\.flac$/);
  expect(remove).toHaveBeenCalledExactlyOnceWith(path);
  expect(files.size).toBe(1);
});

it("拒绝读取或清理不属于当前歌曲的路径", async () => {
  const { mobileCache, key } = await seedPreviousCache();
  await meta.setItem(key, { key, filePath: "/app/cache/splayer-song-cache/00000000-00000000.wav" });
  expect(await mobileCache.song.lookup(key)).toBeNull();
  await mobileCache.clear("songs");
  expect(exists).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it("写回缓存记录失败时仍可播放，并在下次查找时重新迁移", async () => {
  const { mobileCache, key, source, name } = await seedPreviousCache();
  meta.setItem.mockRejectedValueOnce(new Error("quota exceeded"));
  expect(await mobileCache.song.lookup(key)).toBe(source);
  expect(await mobileCache.song.lookup(key)).toBe(source);
  expect(await meta.getItem(key)).toMatchObject({ filePath: name });
  expect(fetchWithProxy).toHaveBeenCalledOnce();
});

it("系统清理掉缓存文件后，不使用旧路径也不返回失效地址", async () => {
  const { mobileCache, key, path } = await seedPreviousCache();
  files.clear();
  expect(await mobileCache.song.lookup(key)).toBeNull();
  expect(exists).toHaveBeenCalledExactlyOnceWith(path);
});
