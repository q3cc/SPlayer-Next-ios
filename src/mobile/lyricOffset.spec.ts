import { it, expect, vi } from "vitest";
import type { LyricData } from "@shared/types/lyrics";
import { store } from "./shims/store";
import { lyricOffsetKey, readLyricOffset, saveLyricOffset } from "./lyricOffset";

it("歌词偏移按来源持久化，重载和切歌互不覆盖", async () => {
  store.clear();
  const first = lyricOffsetKey("1", { source: "online", platform: "netease" } as LyricData);
  const other = lyricOffsetKey("1", { source: "online", platform: "qqmusic" } as LyricData);
  expect(first).toBe("1|online:netease");
  expect(lyricOffsetKey("1", null)).toBe("1");
  saveLyricOffset(first, 321.4);
  saveLyricOffset(other, -90000);
  expect(readLyricOffset(other)).toBe(-60000);
  expect(readLyricOffset("2")).toBe(0);
  vi.resetModules();
  const loaded = await import("./lyricOffset");
  expect(loaded.readLyricOffset(first)).toBe(321);
  loaded.saveLyricOffset(first, NaN);
  expect(loaded.readLyricOffset(first)).toBe(0);
  expect(loaded.readLyricOffset(other)).toBe(-60000);
  loaded.saveLyricOffset(other, 0);
  expect((await import("./shims/store")).store.get("player.lyricOffsets")).toEqual({});
});
