import { beforeEach, expect, it, vi } from "vitest";
const fx = vi.hoisted(() => ({
  entries: new Map<string, unknown>(),
  fetch: vi.fn(),
  search: vi.fn(),
  save: vi.fn(),
  enabled: true,
}));
vi.mock("@/apis/search", () => ({ searchArtists: fx.search }));
vi.mock("@/stores/status", () => ({ useStatusStore: () => ({ searchPlatform: "netease" }) }));
vi.mock("localforage", () => ({
  default: {
    createInstance: () => ({
      getItem: async (name: string) => fx.entries.get(name),
      setItem: async (name: string, entry: unknown) => fx.entries.set(name, entry),
    }),
  },
}));
vi.mock("./shims/proxy", () => ({ fetchWithProxy: fx.fetch }));
vi.mock("./shims/store", () => ({ store: { get: () => fx.enabled } }));
vi.mock("./downloadMedia", () => ({ saveCover: fx.save }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (s: string) => "asset:" + s }));
vi.mock("@tauri-apps/api/path", () => ({
  join: async (...parts: string[]) => parts.join("/"),
  appCacheDir: async () => "/cache",
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  exists: async () => true,
  mkdir: async () => undefined,
}));
beforeEach(() => {
  vi.resetAllMocks();
  vi.resetModules();
  fx.entries.clear();
  fx.enabled = true;
  fx.search.mockResolvedValue({ items: [] });
  vi.stubGlobal("__APP_VERSION__", "test");
});
it("同一歌手并发合并、按需从缓存获取头像，关闭后不联网", async () => {
  const { artistAvatar } = await import("./artistAvatar");
  fx.fetch
    .mockResolvedValueOnce(Response.json({ artists: [{ score: 96, id: crypto.randomUUID() }] }))
    .mockResolvedValueOnce(
      Response.json({ artists: [{ strArtistThumb: "https://example.test/artist.jpg" }] }),
    );
  fx.save.mockImplementation(async (_url, stem) => stem + ".cover.jpg");
  const [first, second] = await Promise.all([artistAvatar("example"), artistAvatar(" Example ")]);
  expect(first).toMatch(/^asset:\/cache\/artist-images\//);
  expect(first).toBe(second);
  expect(await artistAvatar("Example")).toBe(first);
  fx.enabled = false;
  expect(await artistAvatar("another")).toBeNull();
  expect(fx.fetch).toHaveBeenCalledTimes(2);
  expect(fx.save).toHaveBeenCalledOnce();
});
it("低置信度结果短期内不再查询，网络故障不写入未匹配记录", async () => {
  const { artistAvatar } = await import("./artistAvatar");
  fx.fetch.mockResolvedValueOnce(
    Response.json({ artists: [{ score: 30, id: crypto.randomUUID() }] }),
  );
  expect(await artistAvatar("no-match")).toBeNull();
  expect(await artistAvatar("no-match")).toBeNull();
  expect(fx.fetch).toHaveBeenCalledOnce();
  vi.resetModules();
  fx.fetch.mockRejectedValueOnce(new Error("offline"));
  expect(await (await import("./artistAvatar")).artistAvatar("offline")).toBeNull();
  expect(fx.entries.has("offline")).toBe(false);
});

it("当前平台同名唯一时直接缓存头像，其余相近姓名不采纳", async () => {
  const { artistAvatar } = await import("./artistAvatar");
  fx.search.mockResolvedValueOnce({
    items: [
      { title: "Example Crew", cover: "https://example.test/other.jpg" },
      { title: "EXAMPLE", cover: "https://example.test/right.jpg" },
    ],
  });
  fx.save.mockImplementation(async (_url, stem) => stem + ".cover.jpg");
  expect(await artistAvatar("Example")).toMatch(/^asset:/);
  expect(fx.search).toHaveBeenCalledWith("netease", "Example", 0, 5);
  expect(fx.save.mock.calls[0][0]).toBe("https://example.test/right.jpg");
  expect(fx.fetch).not.toHaveBeenCalled();
});
it("重名歌手不自动选图，关闭后停止查询", async () => {
  const { artistAvatar } = await import("./artistAvatar");
  fx.search.mockResolvedValueOnce({
    items: [
      { title: "Same", cover: "https://example.test/one.jpg" },
      { title: "Same", cover: "https://example.test/two.jpg" },
    ],
  });
  expect(await artistAvatar("Same")).toBeNull();
  fx.enabled = false;
  expect(await artistAvatar("Different")).toBeNull();
  expect(fx.save).not.toHaveBeenCalled();
  expect(fx.search).toHaveBeenCalledOnce();
  expect(fx.fetch).not.toHaveBeenCalled();
});
