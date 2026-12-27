import { beforeEach, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
const fx = vi.hoisted(() => ({
  enabled: true,
  dirs: ["book"],
  resolve: vi.fn(),
  readDir: vi.fn(),
  close: vi.fn(),
  files: new Map<string, string>(),
}));
vi.mock("./shims/store", () => ({
  store: { get: (key: string) => (key.endsWith("repoDirs") ? fx.dirs : fx.enabled) },
}));
vi.mock("./directories", () => ({
  resolveGrantedFolder: fx.resolve,
  nativePath: (s: string) => s,
}));
vi.mock("@main/database/lyricMatchCache", () => ({
  buildFingerprint: () => "",
  getMatchedId: () => null,
}));
vi.mock("@tauri-apps/api/path", () => ({ join: async (...parts: string[]) => parts.join("/") }));
vi.mock("@tauri-apps/plugin-fs", () => ({
  readDir: fx.readDir,
  open: async (file: string) => {
    const bytes = new TextEncoder().encode(fx.files.get(file));
    let pos = 0;
    return {
      stat: async () => ({ size: bytes.length }),
      read: async (buffer: Uint8Array) => {
        const len = Math.min(buffer.length, bytes.length - pos, 5);
        buffer.set(bytes.subarray(pos, pos + len));
        pos += len;
        return len;
      },
      close: fx.close,
    };
  },
}));
const song: Track = {
  source: "local",
  id: "local",
  title: "校对",
  artists: [{ name: "样本" }],
  duration: 1000,
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.resetModules();
  fx.files.clear();
  fx.enabled = true;
  fx.dirs = ["book"];
  fx.resolve.mockResolvedValue("/root");
  fx.readDir.mockImplementation(async (dir: string) =>
    dir === "/root"
      ? [
          { name: "sub", isDirectory: true },
          { name: "ignored", isDirectory: true, isSymlink: true },
        ]
      : [...fx.files.keys()].map((path) => ({ name: path.split("/").pop(), isFile: true })),
  );
});
it("同名歌词按歌手、格式和路径自动匹配，支持短读和无标签的文件名", async () => {
  const { matchMobileLyrics } = await import("./localLyrics");
  fx.files.set("/root/sub/other.lrc", "[ti:校对]\n[ar:他人]\n[00:01] 其他");
  fx.files.set("/root/sub/样本 - 校对.lrc", "[00:00] 无标签");
  fx.files.set("/root/sub/校对.srt", "SRT");
  expect(await matchMobileLyrics(song, ["lrc", "srt"])).toBe("[00:00] 无标签");
  expect(await matchMobileLyrics({ ...song, title: "不存在" }, [])).toBeNull();
  expect(fx.readDir).toHaveBeenCalledTimes(2);
  expect(fx.readDir).not.toHaveBeenCalledWith("/root/ignored");
  expect(fx.close).toHaveBeenCalledTimes(3);
});
it("平台 ID 的优先级高于同名文件，重新进入前台时失效，关闭后不读文件", async () => {
  const { matchMobileLyrics } = await import("./localLyrics");
  const track = { ...song, source: "netease" as const, id: "120" };
  fx.files.set("/root/sub/校对.lrc", "[00:00] 按名");
  fx.files.set("/root/sub/120.ttml", "<tt>按编号</tt>");
  expect(await matchMobileLyrics(track, ["lrc", "ttml"])).toBe("<tt>按编号</tt>");
  fx.files.delete("/root/sub/120.ttml");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(await matchMobileLyrics(track, ["lrc"])).toBe("[00:00] 按名");
  fx.enabled = false;
  expect(await matchMobileLyrics(track, [])).toBeNull();
  expect(fx.resolve).toHaveBeenCalledTimes(2);
});
