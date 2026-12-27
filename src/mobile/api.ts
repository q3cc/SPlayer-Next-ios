import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { save, open } from "@tauri-apps/plugin-dialog";
import { readTextFile, writeFile } from "@tauri-apps/plugin-fs";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { defaultHotkeyConfig } from "@shared/defaults/hotkeys";
import { mobileLastfm, lastfmPlayerEvent, lastfmTrackLoaded } from "./lastfm";
import { mobileRecognition } from "./recognition";
import {
  mobileMcp,
  mobileExternalApi,
  restartControlServices,
  publishControlEvent,
} from "./controlServices";
import { mobileAiModel } from "./aiModels";
import { mobileOpencc } from "./opencc";
import { mobileCloud } from "./cloud";
import { mobileDownload } from "./download";
import type { HotkeyConfig } from "@shared/types/hotkey";
import type { NowPlayingSnapshot, NowPlayingUpdatePayload } from "@shared/types/nowPlaying";
import type { PlayerApi, PlayerEvent, Track } from "@shared/types/player";
import type { StreamingApi } from "@shared/types/streaming";
import { store } from "./shims/store";
import { lyricOffsetKey, readLyricOffset, saveLyricOffset } from "./lyricOffset";
import { setDiagnosticsEnabled } from "./diagnostics";
import { testNetworkProxy } from "./shims/proxy";
import { mobileLibrary } from "./library";
import { mobileComments } from "./comments";
import { mobileLyrics } from "./lyrics";
import { mobilePlaylist } from "./playlist";
import { mobileProviders } from "./providers";
import { mobileStats } from "./stats";
import { mobileMediaSession } from "./mediaSession";
import { mobileLyricPip } from "./lyricPip";
import { mobileUpdate } from "./update";
import { isAndroid, mobileInstallType, mobilePlatform } from "./platform";
import { cancelMobilePreload, mobileCache } from "./cache";
import { mobileVocalBalance, syncVocalSettings } from "./vocalBalance";
import type { PluginsApi, PluginInfo, PlaybackEventKind } from "@shared/types/plugin";

let pluginsPromise: Promise<typeof import("./plugins")> | undefined;
const pluginListeners = new Set<(info: PluginInfo) => void>();
const loadPlugins = () =>
  (pluginsPromise ??= import("./plugins").then((module) => {
    module.setPluginPlaybackSnapshotProvider(snapshot);
    module.mobilePlugins.onStatus((info) => pluginListeners.forEach((listener) => listener(info)));
    return module;
  }));
const emitPluginPlayback = (event: PlaybackEventKind, data: unknown): void => {
  if (pluginsPromise) void pluginsPromise.then((module) => module.emitPluginPlayback(event, data));
};
const mobilePlugins = new Proxy(
  {},
  {
    get: (_, property: keyof PluginsApi) => {
      if (property === "onStatus")
        return (listener: (info: PluginInfo) => void) => {
          pluginListeners.add(listener);
          return () => pluginListeners.delete(listener);
        };
      return (...args: unknown[]) =>
        loadPlugins().then(({ mobilePlugins }) =>
          Reflect.apply(mobilePlugins[property], mobilePlugins, args),
        );
    },
  },
) as PluginsApi;

let playerPromise: Promise<PlayerApi> | undefined;
const playerEventListeners = new Set<(event: PlayerEvent) => void>();
let playerEventsInstalled = false;
let lastPluginState: "playing" | "paused" | "stopped" = "paused";
let lastPluginLine = -1;

const pluginStateOf = (state: string): "playing" | "paused" | "stopped" =>
  state === "playing" ? "playing" : state === "stopped" ? "stopped" : "paused";

const emitPluginState = (state: string, position: number): void => {
  const next = pluginStateOf(state);
  if (next === lastPluginState) return;
  lastPluginState = next;
  emitPluginPlayback("playStateChange", { state: next, position });
};

const emitPluginLine = (value: NowPlayingSnapshot): void => {
  const offset = value.lyricOffsetMs;
  let next = -1;
  for (let index = 0; index < value.lyric.length; index++) {
    if (value.lyric[index].startTime <= value.position + offset) next = index;
    else break;
  }
  if (next === lastPluginLine) return;
  lastPluginLine = next;
  emitPluginPlayback("lineChange", { index: next, position: value.position });
};

/** 首次创建原生播放器时恢复暂停和继续的淡入淡出时长。 */
const loadPlayer = async (): Promise<PlayerApi> => {
  playerPromise ??= import("./player").then(async ({ mobilePlayer }) => {
    if (!isAndroid) {
      const result = await mobilePlayer.setFadeDuration(
        store.get("player.fadeEnabled") ? store.get("player.fadeDuration") : 0,
      );
      if (!result.success) console.warn("[player] 恢复淡入淡出失败", result.error);
    }
    return mobilePlayer;
  });
  const player = await playerPromise;
  if (!playerEventsInstalled) {
    playerEventsInstalled = true;
    player.onEvent((event) => {
      playerEventListeners.forEach((listener) => listener(event));
      lastfmPlayerEvent(event);
      if (["position", "status", "transition", "ended", "fftData"].includes(event.type))
        publishControlEvent(event.type, "data" in event ? event.data : undefined);
      if (event.type === "status") {
        emitPluginState(event.data.state, event.data.position);
      } else if (event.type === "ended") {
        void snapshot().then((value) => emitPluginState("stopped", value.position));
      } else if (event.type === "position") {
        void snapshot().then(emitPluginLine);
      }
    });
  }
  return player;
};

/** 设置、恢复备份与重置都同步当前播放中的音效。 */
const syncMobileAudioSettings = async (): Promise<void> => {
  const player = await loadPlayer();
  await syncVocalSettings();
  const equalizer = store.get("player.equalizer");
  const results = [
    await player.setEqualizerBands([...equalizer.bands]),
    await player.setPreampGain(equalizer.preamp),
    await player.setEqualizerEnabled(equalizer.enabled),
    await player.setFadeDuration(
      store.get("player.fadeEnabled") ? store.get("player.fadeDuration") : 0,
    ),
    await player.setNormalizationEnabled(store.get("player.loudnessNormalization")),
  ];
  const failed = results.find((result) => !result.success);
  if (failed) throw new Error(failed.error || "音效设置失败");
};

const mobilePlayer = new Proxy(
  {},
  {
    get: (_, property: string) => {
      if (property === "onEvent") {
        return (listener: (event: PlayerEvent) => void) => {
          playerEventListeners.add(listener);
          void loadPlayer();
          return () => playerEventListeners.delete(listener);
        };
      }
      if (property === "cancelPrepared") {
        return async (id: string) => {
          cancelMobilePreload(id);
          const player = await loadPlayer();
          await player.cancelPrepared(id);
        };
      }
      if (property === "transitionPrepared") {
        return async (...args: Parameters<PlayerApi["transitionPrepared"]>) => {
          const player = await loadPlayer();
          const result = await player.transitionPrepared(...args);
          if (result.success) {
            const meta = args[4].meta;
            await lastfmTrackLoaded(
              meta,
              result.data?.mediaInfo?.duration ?? meta?.duration ?? 0,
              true,
            );
          }
          return result;
        };
      }
      if (property === "load") {
        return async (...args: Parameters<PlayerApi["load"]>) => {
          const player = await loadPlayer();
          const result = await player.load(...args);
          if (result.success)
            await lastfmTrackLoaded(
              args[1]?.meta,
              result.data?.mediaInfo?.duration ?? args[1]?.meta?.duration ?? 0,
              args[1]?.autoPlay !== false,
            );
          return result;
        };
      }
      if (property === "syncPlayMode" || property === "syncLikeState") {
        return (...args: unknown[]) => {
          if (property === "syncLikeState")
            publishControlEvent("likeStateChanged", { liked: args[0] });
          void loadPlayer().then((player) =>
            Reflect.apply(
              player[property as keyof PlayerApi] as (...values: unknown[]) => unknown,
              player,
              args,
            ),
          );
        };
      }
      return (...args: unknown[]) =>
        loadPlayer().then((player) =>
          Reflect.apply(
            player[property as keyof PlayerApi] as (...values: unknown[]) => unknown,
            player,
            args,
          ),
        );
    },
  },
) as PlayerApi;

let streamingPromise: Promise<StreamingApi> | undefined;
const streamingListeners = new Set<(serverId: string) => void>();
let streamingEventsInstalled = false;

const loadStreaming = async (): Promise<StreamingApi> => {
  streamingPromise ??= import("./streaming").then(({ mobileStreaming }) => mobileStreaming);
  const streaming = await streamingPromise;
  if (!streamingEventsInstalled) {
    streamingEventsInstalled = true;
    streaming.onLibraryUpdated((serverId) =>
      streamingListeners.forEach((listener) => listener(serverId)),
    );
  }
  return streaming;
};

const mobileStreaming = new Proxy(
  {},
  {
    get: (_, property: string) => {
      if (property === "onSyncState" || property === "onFavoriteChanged") {
        return (listener: (value: never) => void) => {
          let active = true;
          let stop: (() => void) | undefined;
          void loadStreaming().then((streaming) => {
            if (active)
              stop = streaming[property](
                listener as Parameters<StreamingApi["onSyncState"]>[0] &
                  Parameters<StreamingApi["onFavoriteChanged"]>[0],
              );
          });
          return () => {
            active = false;
            stop?.();
          };
        };
      }
      if (property === "onLibraryUpdated") {
        return (listener: (serverId: string) => void) => {
          streamingListeners.add(listener);
          void loadStreaming();
          return () => streamingListeners.delete(listener);
        };
      }
      return (...args: unknown[]) =>
        loadStreaming().then((streaming) =>
          Reflect.apply(
            streaming[property as keyof StreamingApi] as (...values: unknown[]) => unknown,
            streaming,
            args,
          ),
        );
    },
  },
) as StreamingApi;

const noop = (): void => undefined;
const unsubscribe = (): (() => void) => noop;

let pendingProtocolUrl: string | null = null;
let pendingAudioFiles: string[] = [];
const protocolListeners = new Set<(url: string) => void>();
const openFileListeners = new Set<(paths: string[]) => void>();

const routeIncomingUrls = (urls: string[]): void => {
  const files: string[] = [];
  for (const url of urls) {
    if (url.startsWith("file://")) {
      try {
        files.push(decodeURIComponent(new URL(url).pathname));
      } catch {
        // 忽略系统传入的无效 URL。
      }
    } else if (url.startsWith("orpheus://")) {
      pendingProtocolUrl = url;
      protocolListeners.forEach((listener) => listener(url));
    }
  }
  if (files.length) {
    pendingAudioFiles = files;
    openFileListeners.forEach((listener) => listener(files));
  }
};

const initializeDeepLinks = (): void => {
  void getCurrent().then((urls) => urls && routeIncomingUrls(urls));
  void onOpenUrl(routeIncomingUrls);
};

let nowPlaying: NowPlayingUpdatePayload = { track: null, lyric: [], source: null };
let offsetKey = "";
let lyricOffsetMs = 0;
const offsetListeners = new Set<(value: { trackId: string | null; offsetMs: number }) => void>();
const trackListeners = new Set<(value: { track: Track | null }) => void>();
const lyricListeners = new Set<(value: NowPlayingSnapshot) => void>();

/** 曲目、歌词来源或设置变化时，统一通知播放页、系统媒体卡片和已授权的远程客户端。 */
const syncLyricOffset = (): void => {
  const trackId = nowPlaying.track?.id ?? null;
  offsetKey = lyricOffsetKey(trackId ?? "", nowPlaying.source);
  lyricOffsetMs = readLyricOffset(offsetKey);
  if (trackId) mobileMediaSession.setOffset(trackId, lyricOffsetMs);
  const change = { trackId, offsetMs: lyricOffsetMs };
  publishControlEvent("lyricOffset", change);
  offsetListeners.forEach((listener) => listener(change));
};

const snapshot = async (): Promise<NowPlayingSnapshot> => {
  const result = await mobilePlayer.getStatus();
  const status = result.data ?? {
    state: "idle" as const,
    position: 0,
    duration: 0,
    volume: 1,
    speed: 1,
    isFinished: false,
  };
  return {
    ...nowPlaying,
    position: status.position,
    playing: status.state === "playing",
    state: status.state,
    speed: status.speed,
    lyricOffsetMs,
    sendTimestamp: Date.now(),
  };
};

let hotkeys: HotkeyConfig = structuredClone(defaultHotkeyConfig);

mobileLyricPip.configure(snapshot, (playing) => {
  void loadPlayer().then((player) => player.dispatch(playing ? "play" : "pause"));
});

const api = {
  config: {
    get: async (key: string) => store.get(key as never),
    set: async (key: string, value: unknown) => {
      if (key === "system.diagnosticLogging") await setDiagnosticsEnabled(value === true);
      if (key === "player.loudnessNormalization") {
        const result = await mobilePlayer.setNormalizationEnabled(value === true);
        if (!result.success) throw new Error(result.error);
      }
      if (!isAndroid && (key === "player.fadeEnabled" || key === "player.fadeDuration")) {
        const enabled =
          key === "player.fadeEnabled" ? value === true : store.get("player.fadeEnabled");
        const duration =
          key === "player.fadeDuration" ? Number(value) : store.get("player.fadeDuration");
        const result = await mobilePlayer.setFadeDuration(enabled ? duration : 0);
        if (!result.success) throw new Error(result.error);
      }
      store.set(key, value);
      if (key === "player.lyricOffsets") syncLyricOffset();
      if (key === "system.vocalSeparationEnabled" || key === "system.keepVocalBalanceOnTrackChange")
        await syncVocalSettings();
      if (
        key === "mcp" ||
        key === "externalApi" ||
        key.startsWith("mcp.") ||
        key.startsWith("externalApi.")
      )
        await restartControlServices();
      if (!store.get("download.enabled")) await mobileDownload.cancelAll();
      if (key === "player.equalizer" || key.startsWith("player.equalizer.")) {
        await syncMobileAudioSettings();
      }
      if (key === "update.channel") void mobileUpdate.check(true);
      if (key.startsWith("media.")) mobileMediaSession.refresh();
      if (key === "desktopLyric" || key.startsWith("desktopLyric.")) await mobileLyricPip.update();
    },
    getAll: async () => store.store,
    reset: async () => {
      await setDiagnosticsEnabled(false);
      store.clear();
      await restartControlServices();
      await mobileDownload.cancelAll();
      await syncMobileAudioSettings();
      syncLyricOffset();
      mobileMediaSession.refresh();
      await mobileLyricPip.update();
      return structuredClone(store.store);
    },
    replaceAll: async (value: unknown) => {
      store.replaceAll(value);
      await restartControlServices();
      if (!store.get("download.enabled")) await mobileDownload.cancelAll();
      await syncMobileAudioSettings();
      await setDiagnosticsEnabled(store.get("system.diagnosticLogging") === true);
      syncLyricOffset();
      mobileMediaSession.refresh();
      await mobileLyricPip.update();
      return structuredClone(store.store);
    },
    exportToFile: async (value: unknown) => {
      const path = await save({ defaultPath: "splayer-settings.json" });
      if (!path) return { ok: false, reason: "canceled" as const };
      try {
        const exported = JSON.stringify(
          value,
          (key, entry) => (key === "accessKey" ? undefined : entry),
          2,
        );
        await writeFile(path, new TextEncoder().encode(exported));
        return { ok: true };
      } catch {
        return { ok: false, reason: "writeFailed" as const };
      }
    },
    importFromFile: async () => {
      const path = await open({
        multiple: false,
        directory: false,
        ...(isAndroid ? { fileAccessMode: "copy" as const } : {}),
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!path || Array.isArray(path)) return { ok: false as const, reason: "canceled" as const };
      try {
        return { ok: true as const, data: JSON.parse(await readTextFile(path)) as unknown };
      } catch {
        return { ok: false as const, reason: "parseFailed" as const };
      }
    },
  },
  player: mobilePlayer,
  vocalBalance: mobileVocalBalance,
  system: {
    installType: mobileInstallType,
    platform: mobilePlatform,
    osInfo: { type: isAndroid ? "Android" : "iOS", arch: "arm64", release: "" },
    toggleDevTools: async () => undefined,
    showInExplorer: async () => undefined,
    openLogsDir: async () => {
      if (!isAndroid) return "";
      const path = await invoke<string>("prepare_diagnostic_log_share");
      await invoke("plugin:native-audio|share_log", { path });
      return path;
    },
    setLocale: noop,
    focusMainWindow: async () => undefined,
    openSettings: async () => undefined,
    onOpenSettings: unsubscribe,
    listFonts: async () =>
      isAndroid
        ? ["system-ui"]
        : invoke<{ families: string[] }>("plugin:native-audio|list_fonts")
            .then(({ families }) => ["system-ui", ...families])
            .catch(() => ["system-ui"]),
    fetchRemoteBytes: async (url: string) => {
      try {
        const response = await tauriFetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return {
          success: true,
          data: new Uint8Array(await response.arrayBuffer()) as unknown as Buffer,
        };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    saveFile: async (data: ArrayBuffer, name: string) => {
      try {
        const path = await save({ defaultPath: name });
        if (!path) return { success: false, error: "canceled" };
        await writeFile(path, new Uint8Array(data));
        return { success: true, path };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    relaunch: async () => location.reload(),
    testNetworkProxy,
    onProtocolUrl: (callback: (url: string) => void) => {
      protocolListeners.add(callback);
      return () => protocolListeners.delete(callback);
    },
    consumePendingProtocolUrl: async () => {
      const url = pendingProtocolUrl;
      pendingProtocolUrl = null;
      return url;
    },
    onOpenFiles: (callback: (paths: string[]) => void) => {
      openFileListeners.add(callback);
      return () => openFileListeners.delete(callback);
    },
    consumePendingAudioFiles: async () => {
      const paths = pendingAudioFiles;
      pendingAudioFiles = [];
      return paths;
    },
    getPathForFile: (file: File) => URL.createObjectURL(file),
  },
  library: mobileLibrary,
  playlist: mobilePlaylist,
  window: {
    toggleDesktopLyric: mobileLyricPip.toggle,
    closeDesktopLyric: mobileLyricPip.close,
    isDesktopLyricOpen: mobileLyricPip.isOpen,
    onDesktopLyricVisibilityChange: mobileLyricPip.onVisibility,
    toggleDynamicIsland: async () => undefined,
    closeDynamicIsland: async () => undefined,
    isDynamicIslandOpen: async () => false,
    onDynamicIslandVisibilityChange: unsubscribe,
    toggleTaskbarLyric: async () => undefined,
    closeTaskbarLyric: async () => undefined,
    isTaskbarLyricOpen: async () => false,
    onTaskbarLyricVisibilityChange: unsubscribe,
    minimize: noop,
    toggleMaximize: noop,
    isMaximized: async () => false,
    onMaximizeChange: unsubscribe,
    toggleFullscreen: noop,
    isFullscreen: async () => false,
    onFullscreenChange: unsubscribe,
    hide: noop,
    quit: noop,
  },
  desktopLyric: {
    onConfigChange: unsubscribe,
    setHeight: async () => undefined,
    setUnlockButtonBounds: noop,
    move: noop,
    saveState: noop,
    onCursorInside: unsubscribe,
  },
  dynamicIsland: {
    onConfigChange: unsubscribe,
    move: noop,
    saveState: noop,
    resize: noop,
    setShape: noop,
    setHeight: noop,
    getMode: async () => "snapped",
    onModeChange: unsubscribe,
    onCursorInside: unsubscribe,
  },
  taskbarLyric: { setContentWidth: noop, onLayout: unsubscribe, onConfigChange: unsubscribe },
  plugins: mobilePlugins,
  apis: mobileProviders,
  cloud: mobileCloud,
  lyrics: mobileLyrics,
  opencc: mobileOpencc,
  comments: mobileComments,
  download: mobileDownload,
  nowPlaying: {
    update: (value: NowPlayingUpdatePayload) => {
      const changed = value.track?.id !== nowPlaying.track?.id;
      nowPlaying = value;
      if (changed || offsetKey !== lyricOffsetKey(value.track?.id ?? "", value.source))
        syncLyricOffset();
      if (changed) {
        const track = value.track;
        publishControlEvent("track", {
          track: track && {
            id: track.id,
            title: track.title,
            artists: track.artists.map(({ name }) => ({ name })),
            album: track.album && { name: track.album.name },
            duration: track.duration,
            source: track.source,
          },
        });
      }
      publishControlEvent("lyric", { source: value.source?.source, lyric: value.lyric });
      void mobileLyricPip
        .update()
        .catch((error) => console.warn("[lyric-pip] 歌词同步失败", error));
      mobileMediaSession.setLyrics(value, lyricOffsetMs);
      if (changed) trackListeners.forEach((listener) => listener({ track: value.track }));
      if (changed) emitPluginPlayback("trackChange", { track: value.track });
      emitPluginPlayback("lyricChange", { lines: value.lyric });
      lastPluginLine = -1;
      void snapshot().then((snapshotValue) => {
        emitPluginLine(snapshotValue);
        lyricListeners.forEach((listener) => listener(snapshotValue));
      });
    },
    requestSnapshot: snapshot,
    setLyricOffset: (id: string, offset: number) => {
      if (!id) return;
      saveLyricOffset(lyricOffsetKey(id, nowPlaying.source), offset);
      if (nowPlaying.track?.id !== id) return;
      syncLyricOffset();
      void mobileLyricPip
        .update()
        .catch((error) => console.warn("[lyric-pip] 偏移同步失败", error));
      void snapshot().then(emitPluginLine);
    },
    onTrackChange: (callback: (value: { track: Track | null }) => void) => {
      trackListeners.add(callback);
      return () => trackListeners.delete(callback);
    },
    onLyricChange: (callback: (value: NowPlayingSnapshot) => void) => {
      lyricListeners.add(callback);
      return () => lyricListeners.delete(callback);
    },
    onPositionSync: (callback: (value: unknown) => void) =>
      mobilePlayer.onEvent((event: PlayerEvent) => {
        if (event.type !== "position") return;
        void snapshot().then(callback);
      }),
    onLyricOffsetChange: (
      callback: (value: { trackId: string | null; offsetMs: number }) => void,
    ) => {
      offsetListeners.add(callback);
      return () => offsetListeners.delete(callback);
    },
  },
  theme: {
    pickBackgroundImage: async () => {
      const path = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }],
      });
      return typeof path === "string" ? convertFileSrc(path) : null;
    },
    clearBackgroundImages: async () => undefined,
  },
  cache: mobileCache,
  streaming: mobileStreaming,
  recognition: mobileRecognition,
  lastfm: mobileLastfm,
  externalApi: mobileExternalApi,
  mcp: mobileMcp,
  aiModel: mobileAiModel,
  update: mobileUpdate,
  stats: mobileStats,
  hotkey: {
    getAll: async () => hotkeys,
    set: async (
      id: keyof HotkeyConfig["bindings"],
      binding: HotkeyConfig["bindings"][typeof id],
    ) => {
      hotkeys.bindings[id] = binding;
      return hotkeys;
    },
    reset: async () => {
      hotkeys = structuredClone(defaultHotkeyConfig);
      return hotkeys;
    },
    setGlobalEnabled: async (enabled: boolean) => {
      hotkeys.globalEnabled = enabled;
      return hotkeys;
    },
    probe: async () => false,
    getConflicts: async () => [],
    onTrigger: unsubscribe,
    onConflicts: unsubscribe,
  },
};

export const installMobileApi = (): void => {
  window.api = api as unknown as Window["api"];
  document.documentElement.classList.add("mobile", isAndroid ? "android" : "ios");
  // WKWebView 解析首屏模块时调用 deep-link 插件可能阻塞渲染，延后注册原生监听。
  window.setTimeout(initializeDeepLinks, 1_000);
};
