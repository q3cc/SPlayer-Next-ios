import { beforeEach, expect, it, vi } from "vitest";

const { files, meta, fetchWithProxy, writeFile, remove } = vi.hoisted(() => {
  const files = new Map<string, Uint8Array>();
  const values = new Map<string, unknown>();
  return {
    files,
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
  exists: async (path: string) => files.has(path),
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

beforeEach(() => {
  files.clear();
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
    expect.objectContaining({ id: "songs", path: "App Cache", size: 3 }),
  );

  await mobileCache.clear("songs");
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
