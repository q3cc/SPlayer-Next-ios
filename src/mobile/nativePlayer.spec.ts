import { beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { PlayerApi, PlayerStatus } from "@shared/types/player";
import { createNativePlayer } from "./nativePlayer";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listener: vi.fn(),
  sync: vi.fn(),
  track: vi.fn(),
  download: vi.fn(),
  like: vi.fn(),
}));
vi.mock("./downloadMedia", () => ({
  findDownloadMedia: mocks.download,
  readDownloadMedia: mocks.download,
  downloadFileUrl: (path: string) => `file://${path}`,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  addPluginListener: mocks.listener,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("./lyricPip", () => ({ mobileLyricPip: { sync: mocks.sync } }));
vi.mock("./mediaSession", () => ({
  mobileMediaSession: { setTrack: mocks.track, setPosition: vi.fn(), setLikeState: mocks.like },
}));
const status: PlayerStatus = {
  state: "playing",
  position: 1500,
  duration: 200000,
  volume: 1,
  speed: 1,
  isFinished: false,
};

beforeEach(() => {
  mocks.invoke.mockReset().mockResolvedValue(status);
  mocks.listener.mockReset().mockResolvedValue({ unregister: vi.fn() });
  mocks.download.mockReset().mockResolvedValue(null);
});

it("系统音量命令已注册且默认向移动端开放", () => {
  const build = readFileSync("src-tauri/plugins/native-audio/build.rs", "utf8");
  const permissions = readFileSync(
    "src-tauri/plugins/native-audio/permissions/default.toml",
    "utf8",
  );
  expect(build).toContain('"system_volume"');
  expect(permissions).toContain('"allow-system-volume"');
});

it("音量读取与用户调节走系统音量接口，不修改音效增益", async () => {
  const player = createNativePlayer({} as PlayerApi);
  mocks.invoke.mockResolvedValue({ volume: 0.42 });
  expect(await player.getVolume()).toEqual({ success: true, data: 0.42 });
  expect(mocks.invoke).toHaveBeenLastCalledWith("plugin:native-audio|system_volume", {});
  expect((await player.setVolume(0.6)).success).toBe(true);
  expect(mocks.invoke).toHaveBeenLastCalledWith("plugin:native-audio|system_volume", {
    value: 0.6,
  });
  expect(
    mocks.invoke.mock.calls.some(([command]) => command === "plugin:native-audio|configure"),
  ).toBe(false);
});

it("实体音量键的变化单独通知 UI，不覆盖 Siri 的播放状态", async () => {
  const player = createNativePlayer({} as PlayerApi);
  const listener = vi.fn();
  window.addEventListener("splayer:system-volume", listener);
  const events = vi.fn();
  player.onEvent(events);
  await vi.waitFor(() =>
    expect(mocks.listener.mock.calls.some(([, event]) => event === "systemVolume")).toBe(true),
  );
  const callback = mocks.listener.mock.calls.find(([, event]) => event === "systemVolume")![2];
  callback({ volume: 0.35 });
  expect(listener).toHaveBeenCalledWith(expect.objectContaining({ detail: 0.35 }));
  expect(events).not.toHaveBeenCalled();
  window.removeEventListener("splayer:system-volume", listener);
});

it("均衡器、前级与升降调调用原生节点，不调用 WebView 占位实现", async () => {
  const fallback = { setEqualizerBands: vi.fn() } as unknown as PlayerApi;
  const player = createNativePlayer(fallback);
  const bands = [0, 0, 0, 0, 0, 6, 0, 0, 0, 0];
  await Promise.all([
    player.setEqualizerBands(bands),
    player.setPreampGain(-3),
    player.setEqualizerEnabled(true),
    player.setPitch(2),
    player.setSpeed(1.5),
  ]);
  expect(mocks.invoke).toHaveBeenLastCalledWith(
    "plugin:native-audio|configure",
    expect.objectContaining({ bands, preamp: -3, enabled: true, pitch: 2, speed: 1.5 }),
  );
  expect(fallback.setEqualizerBands).not.toHaveBeenCalled();
});

it("原生失败不能返回设置成功，也不覆盖上次有效音效", async () => {
  const player = createNativePlayer({} as PlayerApi);
  mocks.invoke.mockRejectedValueOnce(new Error("invalid bands"));
  expect((await player.setEqualizerBands([999])).success).toBe(false);
  await player.setPreampGain(-2);
  expect(mocks.invoke).toHaveBeenLastCalledWith(
    "plugin:native-audio|configure",
    expect.objectContaining({ bands: Array(10).fill(0), preamp: -2 }),
  );
});

it("加载前安装原生事件，返回真实进度并同步歌词小窗", async () => {
  const player = createNativePlayer({} as PlayerApi);
  expect((await player.load("https://example.com/song.mp3", { autoPlay: false })).success).toBe(
    true,
  );
  expect(mocks.listener).toHaveBeenCalledTimes(10);
  expect(mocks.invoke).toHaveBeenCalledWith("plugin:native-audio|load", {
    source: "https://example.com/song.mp3",
    autoPlay: false,
    trackId: null,
  });
  expect(mocks.sync).toHaveBeenCalledWith(status);
  await player.seek(10000);
  expect(mocks.invoke).toHaveBeenLastCalledWith("plugin:native-audio|control", {
    action: "seek",
    position: 10000,
  });
});

it("等待 Siri 释放控制时切歌，旧请求不能覆盖新播放或触发旧进度恢复", async () => {
  const player = createNativePlayer({} as PlayerApi);
  let release!: () => void;
  const interrupted = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pending = true;
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "plugin:native-audio|siri" && pending) {
      pending = false;
      await interrupted;
    }
    return status;
  });
  const previous = player.load("file:///old.wav", { startPosition: 5000 });
  await vi.waitFor(() => expect(pending).toBe(false));
  const latest = await player.load("file:///new.wav", { startPosition: 16000 });
  release();
  expect(await previous).toMatchObject({ success: false, error: "已切换歌曲" });
  expect(latest.data?.generation).toBe(2);
  const commands = mocks.invoke.mock.calls.filter(([name]) =>
    ["plugin:native-audio|load", "plugin:native-audio|control"].includes(name),
  );
  expect(commands).toEqual([
    ["plugin:native-audio|load", expect.objectContaining({ source: "file:///new.wav" })],
    ["plugin:native-audio|control", { action: "seek", position: 16000 }],
  ]);
});

it("原生播放结束和音源异常事件带上当前歌曲的加载代次", async () => {
  const player = createNativePlayer({} as PlayerApi);
  const events = vi.fn();
  player.onEvent(events);
  await player.load("file:///old.wav");
  const result = await player.load("file:///new.wav");
  const generation = result.data?.generation;
  expect(generation).toBe(2);
  mocks.listener.mock.calls.find(([, name]) => name === "error")![2]({ message: "读取失败" });
  expect(events).toHaveBeenLastCalledWith({
    type: "sourceError",
    data: { error: "读取失败", position: status.position, generation },
  });
  mocks.listener.mock.calls.find(([, name]) => name === "ended")![2]();
  expect(events).toHaveBeenLastCalledWith({ type: "ended", generation });
});

it("加载时将歌曲身份与音源一起下发，避免后台把进度记到另一首歌", async () => {
  const player = createNativePlayer({} as PlayerApi);
  await player.load("https://example.com/song.mp3", {
    meta: { source: "netease", id: "resume", title: "断点测试", artists: [], duration: 200000 },
  });
  expect(mocks.invoke).toHaveBeenCalledWith("plugin:native-audio|load", {
    source: "https://example.com/song.mp3",
    autoPlay: true,
    trackId: "netease:resume",
  });
});

it("断网播放下载文件时向原生卡片传本地封面并返回本地歌词", async () => {
  const media = {
    audioPath: "/Documents/Downloads/song.flac",
    coverPath: "/Documents/Downloads/song.flac.cover.jpg",
    externalLyrics: [{ format: "ttml", path: "/Documents/Downloads/song.flac.ttml" }],
  };
  mocks.download.mockResolvedValue(media);
  const player = createNativePlayer({} as PlayerApi);
  const result = await player.load("file:///Documents/Downloads/song.flac", {
    meta: {
      source: "netease",
      id: "offline",
      title: "离线歌曲",
      artists: [],
      duration: 200000,
      cover: "https://example.com/remote.jpg",
    },
  });
  expect(mocks.invoke).toHaveBeenCalledWith("plugin:native-audio|load", {
    source: "file:///Documents/Downloads/song.flac",
    autoPlay: true,
    trackId: "netease:offline",
  });
  expect(mocks.track).toHaveBeenLastCalledWith(
    expect.objectContaining({ coverOriginal: "file:///Documents/Downloads/song.flac.cover.jpg" }),
  );
  expect(result.data?.detail).toMatchObject({
    downloaded: true,
    externalLyrics: media.externalLyrics,
  });
});

it("安卓系统收藏操作进入播放器事件并同步按钮状态", async () => {
  const player = createNativePlayer({} as PlayerApi);
  const events = vi.fn();
  player.onEvent(events);
  await vi.waitFor(() =>
    expect(mocks.listener.mock.calls.some(([, event]) => event === "action")).toBe(true),
  );
  const callback = mocks.listener.mock.calls.find(([, event]) => event === "action")![2];
  callback({ type: "toggleLike" });
  expect(events).toHaveBeenCalledWith({ type: "toggleLike" });
  player.syncLikeState(true, true);
  expect(mocks.like).toHaveBeenCalledWith(true, true);
});

it("安卓把旧的网易云 HTTP 音源升级为 HTTPS，不改动签名参数", async () => {
  const player = createNativePlayer({} as PlayerApi);
  await player.load("http://m10.music.126.net/song.mp3?token=a%2Fb");
  expect(mocks.invoke).toHaveBeenCalledWith("plugin:native-audio|load", {
    source: "https://m10.music.126.net/song.mp3?token=a%2Fb",
    autoPlay: true,
    trackId: null,
  });
});

it("原生加载等实际播放态再完成，等待数据回调不能提前暂停或取消超时", () => {
  const swift = readFileSync(
    "src-tauri/plugins/native-audio/ios/Sources/NativeAudioPlugin.swift",
    "utf8",
  );
  const started = swift
    .split("func audioPlayerDidStartPlaying(")[1]
    .split("func audioPlayerStateChanged(")[0];
  expect(started).not.toContain("pending.resolve");
  expect(started).not.toContain("player.pause()");
  expect(started).not.toContain("loadTimeout?.cancel()");
  const changed = swift
    .split("func audioPlayerStateChanged(")[1]
    .split("func audioPlayerDidFinishPlaying(")[0];
  expect(changed).toContain(
    "newState == .playing, player.state == .playing, let pending = self.pendingLoad",
  );
  expect(changed).toContain("pending.resolve(self.snapshot())");
});

it("后台定期存档、暂停和退后台保存进度均不依赖 Siri 开关", () => {
  const swift = readFileSync(
    "src-tauri/plugins/native-audio/ios/Sources/NativeAudioPlugin.swift",
    "utf8",
  );
  expect(swift).not.toContain("if SiriService.shared.enabled { SiriService.shared.checkpoint()");
  const visibility = swift
    .split("@objc func visibility(")[1]
    .split("private func updatePosition(")[0];
  expect(visibility).toContain("if !request.visible");
  expect(visibility).toContain("SiriService.shared.checkpoint()");
  const timer = swift
    .split("timer = Timer.scheduledTimer")[1]
    .split("func audioPlayerDidStartPlaying")[0];
  expect(timer).toContain('if self.visible { self.trigger("position", data: self.snapshot()) }');
  expect(timer).toContain("SiriService.shared.checkpoint()");
});

it("淡入淡出、标准化与频谱合并参数，失败不伪造成功状态", async () => {
  const player = createNativePlayer({} as PlayerApi);
  await Promise.all([
    player.setFadeDuration(300),
    player.setNormalizationEnabled(true),
    player.setFftEnabled(true),
  ]);
  expect(mocks.invoke).toHaveBeenLastCalledWith("plugin:native-audio|audio_processing", {
    fadeDuration: 300,
    normalization: true,
    fftEnabled: true,
  });
  mocks.invoke.mockRejectedValueOnce(new Error("permission denied"));
  expect((await player.setFadeDuration(500)).success).toBe(false);
  expect(await player.getFadeDuration()).toEqual({ success: true, data: 300 });
});
it("只有开启频谱且页面可见时转发真实频谱", async () => {
  const player = createNativePlayer({} as PlayerApi);
  const event = vi.fn();
  player.onEvent(event);
  await player.setFftEnabled(true);
  const callback = mocks.listener.mock.calls.find(([, name]) => name === "fftData")![2];
  const data = { ldata: [0.4], rdata: [0.6] };
  callback(data);
  expect(event).toHaveBeenLastCalledWith({ type: "fftData", data });
  await player.setFftEnabled(false);
  event.mockClear();
  callback(data);
  expect(event).not.toHaveBeenCalled();
});

it("iOS 无缝接续拒绝网络地址和不完整区间并按代次撤回", async () => {
  const player = createNativePlayer({} as PlayerApi);
  const source = "file:///Library/cache/song.flac";
  mocks.invoke.mockResolvedValue({ ready: true });
  for (const [url, start, end] of [
    ["https://example.com/stream", 0, undefined],
    [source, 42, undefined],
    [source, 42000, 42000],
    [source, -1, 42000],
  ] as const) {
    expect(
      await player.prepareNext("old", url, start, undefined, { mode: "gapless", endMs: end }),
    ).toEqual({ ready: false });
  }
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(await player.prepareNext("next", source, 0, undefined, { mode: "gapless" })).toEqual({
    ready: true,
  });
  expect(mocks.invoke).toHaveBeenCalledWith("plugin:native-audio|gapless", {
    action: "prepare",
    id: "next",
    source,
  });
  await player.cancelPrepared("old");
  expect(mocks.invoke).toHaveBeenLastCalledWith("plugin:native-audio|gapless", {
    action: "cancel",
    id: "old",
  });
});

it("当前曲与下一曲可以位于同一文件的不同 CUE 区间", async () => {
  const player = createNativePlayer({} as PlayerApi);
  const meta = {
    source: "local" as const,
    id: "cue",
    title: "CUE",
    artists: [],
    duration: 12000,
    cueAudioPath: "/album.flac",
    cueStartMs: 0,
    cueEndMs: 12000,
  };
  await player.load(meta.cueAudioPath, { meta });
  expect(mocks.invoke).toHaveBeenCalledWith(
    "plugin:native-audio|load",
    expect.objectContaining({
      cueStartMs: 0,
      cueEndMs: 12000,
      source: meta.cueAudioPath,
    }),
  );
  mocks.invoke.mockResolvedValue({ ready: true });
  const result = await player.prepareNext("slot", meta.cueAudioPath, 12000, undefined, {
    mode: "gapless",
    endMs: 42000,
  });
  expect(result).toEqual({ ready: true });
  expect(mocks.invoke).toHaveBeenCalledWith("plugin:native-audio|gapless", {
    action: "prepare",
    source: meta.cueAudioPath,
    id: "slot",
    cueStartMs: 12000,
    cueEndMs: 42000,
  });
});

it.each(["crossfade", "automix"] as const)(
  "iOS %s 会传递过渡偏好并从已混合的帧继续",
  async (mode) => {
    const player = createNativePlayer({} as PlayerApi);
    const meta = {
      source: "local" as const,
      id: "track2",
      title: "续播",
      duration: 12000,
      artists: [],
    };
    const listener = vi.fn();
    player.onEvent(listener);
    mocks.invoke.mockResolvedValue({
      ready: true,
      ...(mode === "automix" ? { autoMixStartMs: 7800 } : {}),
    });
    const result = await player.prepareNext(
      "mix",
      "/2.wav",
      0,
      "standard",
      mode === "automix" ? { mode } : undefined,
    );
    expect(result.ready).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("plugin:native-audio|gapless", {
      action: "prepare",
      source: "/2.wav",
      id: "mix",
      mode,
      preference: "standard",
    });
    mocks.invoke.mockResolvedValue({ committed: true, status: { ...status, position: 4123 } });
    const loaded = await player.transitionPrepared(
      "mix",
      "/2.wav",
      5800,
      "standard",
      { meta },
      mode,
    );
    expect(loaded.data?.playback?.position).toBe(4123);
    expect(mocks.invoke).toHaveBeenCalledWith("plugin:native-audio|gapless", {
      action: "transition",
      source: "/2.wav",
      id: "mix",
      trackId: "local:track2",
      mode,
    });
    for (const active of [true, false])
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ type: "transition", data: { active, mode } }),
      );
  },
);

it("只在原生跨过曲尾后更新卡片和进度，不重启引擎或中断 Siri", async () => {
  const player = createNativePlayer({} as PlayerApi);
  const meta = {
    source: "local" as const,
    id: "next",
    title: "下一曲",
    duration: 22000,
    artists: [],
  };
  let commit!: () => void;
  mocks.invoke.mockImplementation(async (command: string, payload: { action?: string }) => {
    if (command === "plugin:native-audio|gapless" && payload.action === "transition") {
      await new Promise<void>((resolve) => {
        commit = resolve;
      });
      return { committed: true, status: { ...status, position: 38, duration: 22000 } };
    }
    return {};
  });
  mocks.track.mockClear();
  const pending = player.transitionPrepared(
    "slot",
    "file:///next.flac",
    3200,
    "standard",
    { meta },
    "gapless",
  );
  await vi.waitFor(() => expect(commit).toBeTypeOf("function"));
  expect(mocks.track).not.toHaveBeenCalled();
  commit();
  expect(await pending).toMatchObject({
    success: true,
    data: {
      generation: 1,
      mediaInfo: { title: "下一曲", duration: 22000 },
      playback: { position: 38, state: "playing", speed: 1 },
    },
  });
  expect(mocks.track).toHaveBeenLastCalledWith(meta);
  expect(mocks.invoke.mock.calls.map(([command]) => command)).not.toContain(
    "plugin:native-audio|load",
  );
  expect(mocks.invoke.mock.calls.map(([command]) => command)).not.toContain(
    "plugin:native-audio|siri",
  );
});

it("撤回预读不携带强制跳曲错误，手动停止后丢弃迟到的交接", async () => {
  const player = createNativePlayer({} as PlayerApi);
  const meta = {
    source: "local" as const,
    id: "next",
    title: "下一曲",
    duration: 22000,
    artists: [],
  };
  mocks.invoke.mockResolvedValue({ committed: false });
  const transition = () =>
    player.transitionPrepared("slot", "file:///next.flac", 3200, "standard", { meta }, "gapless");
  expect(await transition()).toEqual({ success: false });
  mocks.track.mockClear();
  let commit!: () => void;
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command !== "plugin:native-audio|gapless") return status;
    await new Promise<void>((resolve) => {
      commit = resolve;
    });
    return { committed: true, status };
  });
  const pending = transition();
  await vi.waitFor(() => expect(commit).toBeTypeOf("function"));
  await player.stop();
  commit();
  expect(await pending).toEqual({ success: false });
  expect(mocks.track).not.toHaveBeenCalled();
});

it("iOS 当前输出和切换暂停走系统路由，设备变化不写入音量", async () => {
  const player = createNativePlayer({} as PlayerApi);
  const devices = [{ id: "air-1", name: "Living Room", isDefault: true }];
  mocks.invoke.mockResolvedValue({ devices });
  expect(await player.getOutputDevices()).toEqual({ success: true, data: devices });
  expect((await player.getDefaultDeviceName()).data).toBe("Living Room");
  expect((await player.getSelectedDeviceName()).data).toBeNull();
  expect((await player.setOutputDevice("unavailable")).success).toBe(false);
  expect((await player.setPauseOnDeviceSwitch(true)).success).toBe(true);
  expect(mocks.invoke).toHaveBeenLastCalledWith("plugin:native-audio|output_route", {
    pauseOnSwitch: true,
  });
  const events = vi.fn();
  const off = player.onEvent(events);
  await vi.waitFor(() =>
    expect(mocks.listener.mock.calls.some(([, event]) => event === "deviceChanged")).toBe(true),
  );
  const change = mocks.listener.mock.calls.find(([, event]) => event === "deviceChanged")![2];
  change({ defaultDevice: "air-1" });
  expect(events).toHaveBeenCalledWith({ type: "deviceChanged", data: { defaultDevice: "air-1" } });
  expect(
    mocks.invoke.mock.calls.some(([name]) => name === "plugin:native-audio|system_volume"),
  ).toBe(false);
  off();
  change({ defaultDevice: null });
  expect(events).toHaveBeenCalledTimes(1);
});

it.each([
  [1.5, 0],
  [1, 2],
])("倍速 %s 或升调 %s 时预读交叉过渡，避免提交会被拒绝的对拍计划", async (speed, pitch) => {
  const player = createNativePlayer({} as PlayerApi);
  await player.setSpeed(speed);
  await player.setPitch(pitch);
  await player.prepareNext("slot", "/song.wav", 0, "standard", { mode: "automix" });
  expect(mocks.invoke).toHaveBeenLastCalledWith(
    "plugin:native-audio|gapless",
    expect.objectContaining({ mode: "crossfade" }),
  );
});
