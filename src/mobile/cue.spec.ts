import { expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import { expandCueSheets, decodeCue } from "./cue";
const { readFile } = vi.hoisted(() => ({ readFile: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({ stat: async () => ({ size: 144 }), readFile }));
const audio: Track = {
  id: "a",
  title: "整轨",
  path: "file:///Music/AB%20C.flac",
  source: "local",
  duration: 125000,
  artists: [],
};
const expand = () => expandCueSheets(["file:///Music/cd.cue"], [audio], (id) => id);
it("CUE 兼容中文、相对路径和 75 帧时间，生成可播放的独立区间", async () => {
  readFile.mockResolvedValueOnce(
    new TextEncoder().encode(
      'TITLE "碟片"\nPERFORMER "作者"\nFILE "AB C.wav" WAVE\n TRACK 01 AUDIO\n TITLE "一"\n INDEX 01 00:00:00\n TRACK 02 AUDIO\n TITLE "二"\n INDEX 01 01:02:15',
    ),
  );
  const parts = await expand();
  expect(parts).toHaveLength(2);
  expect(parts[0]).toMatchObject({
    title: "一",
    artists: [{ name: "作者" }],
    album: { name: "碟片" },
    cueStartMs: 0,
    cueEndMs: 62200,
    duration: 62200,
  });
  expect(parts[1]).toMatchObject({
    cueAudioPath: audio.path,
    cueStartMs: 62200,
    cueEndMs: 125000,
    duration: 62800,
  });
  expect(decodeCue(new Uint8Array([0xd6, 0xd0]))).toBe("中");
});
it("外部路径和无效索引不会隐藏整轨", async () => {
  readFile.mockResolvedValueOnce(
    new TextEncoder().encode('FILE "../Music/AB C.flac" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00'),
  );
  expect(await expand()).toEqual([audio]);
  readFile.mockResolvedValueOnce(
    new TextEncoder().encode('FILE "AB C.flac" WAVE\nTRACK 01 AUDIO\nINDEX 01 04:00:00'),
  );
  expect(await expand()).toEqual([audio]);
});
