import { addPluginListener, convertFileSrc, invoke } from "@tauri-apps/api/core";
import type {
  AudioDevice,
  FftData,
  IpcResponse,
  LoadOptions,
  LoadResult,
  PlayerApi,
  PlayerEvent,
  PlayerStatus,
} from "@shared/types/player";
import { mobileMediaSession } from "./mediaSession";
import { mobileLyricPip } from "./lyricPip";
import { isAndroid } from "./platform";
import { neteaseCdnUrl } from "@shared/utils/neteaseCdnUrl";
import { downloadFileUrl, findDownloadMedia, readDownloadMedia } from "./downloadMedia";

/** 移动端使用系统音频引擎，浏览器预览保留原播放器。 */
export const createNativePlayer = (fallback: PlayerApi): PlayerApi => {
  const listeners = new Set<(event: PlayerEvent) => void>();
  let status: PlayerStatus = {
    state: "idle",
    position: 0,
    duration: 0,
    volume: 1,
    speed: 1,
    isFinished: false,
  };
  let generation = 0;
  let cover: string | null = null;
  let configuring: Promise<IpcResponse> = Promise.resolve({ success: true });
  let effects = {
    volume: 1,
    speed: 1,
    pitch: 0,
    pitchSync: true,
    enabled: false,
    bands: Array(10).fill(0) as number[],
    preamp: 0,
  };
  let ready: Promise<void> | undefined;
  let processing = { fadeDuration: 0, normalization: false, fftEnabled: false };
  let processingQueue: Promise<IpcResponse> = Promise.resolve({ success: true });
  const configureProcessing = (patch: Partial<typeof processing>): Promise<IpcResponse> => {
    processingQueue = processingQueue.then(async () => {
      const next = { ...processing, ...patch };
      try {
        await initialize();
        await invoke("plugin:native-audio|audio_processing", next);
        processing = next;
        return { success: true };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    });
    return processingQueue;
  };

  const emit = (event: PlayerEvent): void => {
    for (const listener of listeners) listener(event);
  };
  const update = (value: PlayerStatus, positionOnly = false): void => {
    status = value;
    mobileMediaSession.setPosition(value.position);
    mobileLyricPip.sync(value);
    emit(
      positionOnly
        ? { type: "position", data: { position: value.position, duration: value.duration } }
        : { type: "status", data: value, terminal: value.isFinished },
    );
  };
  const initialize = (): Promise<void> => {
    ready ??= (async () => {
      const subscriptions: Awaited<ReturnType<typeof addPluginListener>>[] = [];
      try {
        subscriptions.push(
          await addPluginListener<FftData>("native-audio", "fftData", (data) => {
            if (!document.hidden && processing.fftEnabled) emit({ type: "fftData", data });
          }),
        );
        subscriptions.push(
          await addPluginListener<PlayerStatus>("native-audio", "position", (value) =>
            update(value, true),
          ),
        );
        subscriptions.push(
          await addPluginListener<PlayerStatus>("native-audio", "state", (value) => update(value)),
        );
        subscriptions.push(
          await addPluginListener<{ volume: number }>(
            "native-audio",
            "systemVolume",
            ({ volume }) => {
              window.dispatchEvent(new CustomEvent("splayer:system-volume", { detail: volume }));
            },
          ),
        );
        subscriptions.push(
          await addPluginListener("native-audio", "ended", () =>
            emit({ type: "ended", generation }),
          ),
        );
        if (import.meta.env.VITE_MOBILE_TARGET !== "android" && !isAndroid)
          subscriptions.push(
            await addPluginListener<{ id: string; position: number }>(
              "native-audio",
              "transitionReady",
              (data) => emit({ type: "transitionReady", data }),
            ),
            await addPluginListener<{ defaultDevice: string | null }>(
              "native-audio",
              "deviceChanged",
              (data) => emit({ type: "deviceChanged", data }),
            ),
            await addPluginListener("native-audio", "airplaySession", (value) =>
              console.info("[airplay] native-session", value),
            ),
          );
        subscriptions.push(
          await addPluginListener<{ message: string }>("native-audio", "error", (value) => {
            console.warn("[native-audio] 播放失败", value.message);
            emit({
              type: "sourceError",
              data: { error: value.message, position: status.position, generation },
            });
          }),
        );
        subscriptions.push(
          await addPluginListener<{ type: "next" | "prev" | "toggleLike" }>(
            "native-audio",
            "action",
            (value) => emit({ type: value.type }),
          ),
        );
        await invoke("plugin:native-audio|visibility", { visible: !document.hidden });
      } catch (error) {
        await Promise.all(subscriptions.map((subscription) => subscription.unregister()));
        ready = undefined;
        throw error;
      }
    })();
    return ready;
  };

  document.addEventListener("visibilitychange", () => {
    if (!ready) return;
    void ready
      .then(async () => {
        await invoke("plugin:native-audio|visibility", { visible: !document.hidden });
        if (!document.hidden) update(await invoke<PlayerStatus>("plugin:native-audio|status"));
      })
      .catch((error) => console.warn("[native-audio] 前后台同步失败", error));
  });

  /** iOS 由系统选择输出端口，读取设备时不改动输出或系统音量。 */
  const outputRoute = async (pauseOnSwitch?: boolean): Promise<IpcResponse<AudioDevice[]>> => {
    try {
      const { devices } = await invoke<{ devices: AudioDevice[] }>(
        "plugin:native-audio|output_route",
        pauseOnSwitch === undefined ? {} : { pauseOnSwitch },
      );
      return { success: true, data: devices };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  };

  /** 所有音效参数统一下发，避免调频段时覆盖其他设置。 */
  const configure = (patch: Partial<typeof effects>): Promise<IpcResponse> => {
    configuring = configuring.then(async () => {
      const next = { ...effects, ...patch };
      try {
        await invoke("plugin:native-audio|configure", next);
        effects = next;
        return { success: true };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    });
    return configuring;
  };
  const control = async (action: string, position?: number): Promise<IpcResponse> => {
    try {
      await initialize();
      update(
        await invoke<PlayerStatus>("plugin:native-audio|control", {
          action,
          position: position ?? null,
        }),
      );
      return { success: true };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  };

  /** 普通加载和无缝交接共用元数据与系统播放卡片，后者只在原生确认后推进代次 */
  const openTrack = async (
    source: string,
    options: LoadOptions = {},
    transitionId?: string,
    mode: "gapless" | "crossfade" | "automix" = "gapless",
  ): Promise<IpcResponse<LoadResult>> => {
    let current = transitionId ? generation : ++generation;
    const playbackSource = neteaseCdnUrl(source);
    const sourceType = /^(https?):/i.test(source)
      ? "http"
      : source.startsWith("content:")
        ? "content"
        : source.startsWith("file:")
          ? "file"
          : "path";
    console.info("[native-audio] load-start", {
      sourceType,
      autoPlay: options.autoPlay !== false,
    });
    try {
      await initialize();
      const downloaded =
        !transitionId && options.meta
          ? await findDownloadMedia(options.meta).catch(() => null)
          : await readDownloadMedia(playbackSource).catch(() => null);
      if (current !== generation) return { success: false, error: "已切换歌曲" };
      const baseMeta = options.meta ?? downloaded?.track;
      const meta =
        baseMeta && downloaded?.coverPath
          ? {
              ...baseMeta,
              cover: convertFileSrc(downloaded.coverPath),
              coverOriginal: downloadFileUrl(downloaded.coverPath),
            }
          : baseMeta;
      const trackId = options.meta ? `${options.meta.source}:${options.meta.id}` : null;
      let value: PlayerStatus;
      let playback: LoadResult["playback"];
      if (transitionId) {
        const result = await invoke<{ committed: boolean; status?: PlayerStatus }>(
          "plugin:native-audio|gapless",
          {
            action: "transition",
            id: transitionId,
            source,
            trackId,
            ...(mode === "gapless" ? {} : { mode }),
          },
        );
        if (current !== generation || !result.committed || !result.status)
          return { success: false };
        current = ++generation;
        value = result.status;
        playback = {
          position: value.position,
          speed: value.speed,
          state: value.state,
          timestamp: Date.now(),
        };
      } else {
        if (import.meta.env.VITE_MOBILE_TARGET !== "android" && !isAndroid) {
          await invoke("plugin:native-audio|siri", {
            request: JSON.stringify({ action: "interrupt" }),
          });
          // 等待 Siri 交还播放控制期间，用户可能已切换到另一首歌
          if (current !== generation) return { success: false, error: "已切换歌曲" };
        }
        value = await invoke<PlayerStatus>("plugin:native-audio|load", {
          source: downloaded ? downloadFileUrl(downloaded.audioPath) : playbackSource,
          ...(meta?.cueStartMs != null && meta.cueEndMs != null
            ? { cueStartMs: meta.cueStartMs, cueEndMs: meta.cueEndMs }
            : {}),
          autoPlay: options.autoPlay !== false,
          trackId,
        });
        if (current !== generation) return { success: false, error: "已切换歌曲" };
      }
      cover = meta?.coverOriginal ?? meta?.cover ?? null;
      mobileMediaSession.setTrack(meta ?? null);
      update(value);
      if (!transitionId && options.startPosition && options.startPosition > 0) {
        const seek = await control("seek", options.startPosition);
        if (!seek.success) console.warn("[native-audio] 恢复进度失败", seek.error);
      }
      console.info("[native-audio] load-ready", { sourceType, duration: value.duration });
      const quality = options.meta?.quality ?? {
        sampleRate: 0,
        channels: 2,
        bitsPerSample: 0,
        bitRate: 0,
        codec: "Audio",
      };
      const metadata: {
        title?: string;
        artist?: string;
        album?: string;
        duration?: number;
        embeddedLyric?: string;
        externalLyrics?: {
          format: import("@shared/types/lyrics").LyricFormat;
          path: string;
        }[];
      } =
        options.meta?.source === "local"
          ? await invoke<{
              title?: string;
              artist?: string;
              album?: string;
              duration?: number;
              embeddedLyric?: string;
              externalLyrics?: {
                format: import("@shared/types/lyrics").LyricFormat;
                path: string;
              }[];
            }>("plugin:native-audio|read_metadata", {
              source: playbackSource,
              autoPlay: false,
              trackId: null,
            }).catch(() => ({}))
          : {};
      // AVFoundation 在部分 WAV、FLAC 上不返回内嵌歌词，用与写入相同的标签解析器补读。
      if (
        !isAndroid &&
        meta?.source === "local" &&
        !meta.cueAudioPath &&
        !metadata.embeddedLyric &&
        !downloaded?.externalLyrics.length &&
        /^(?:file:|\/)/i.test(playbackSource)
      ) {
        const { audioTags } = await import("./audioTags");
        metadata.embeddedLyric = (await audioTags(playbackSource).catch(() => null))?.lyrics;
      }
      if (current !== generation) return { success: false, error: "已切换歌曲" };
      return {
        success: true,
        data: {
          generation: current,
          ...(playback ? { playback } : {}),
          detail: {
            quality,
            downloaded: Boolean(downloaded),
            embeddedLyric: metadata.embeddedLyric,
            externalLyrics: downloaded?.externalLyrics.length
              ? downloaded.externalLyrics
              : (metadata.externalLyrics ?? []),
          },
          mediaInfo: {
            title: options.meta?.title ?? metadata.title,
            artists:
              options.meta?.artists ?? (metadata.artist ? [{ name: metadata.artist }] : undefined),
            album: options.meta?.album ?? (metadata.album ? { name: metadata.album } : undefined),
            cover: meta?.cover,
            coverOriginal: downloaded?.coverPath
              ? convertFileSrc(downloaded.coverPath)
              : meta?.coverOriginal,
            duration: value.duration || options.meta?.duration || metadata.duration || 0,
            quality,
          },
        },
      };
    } catch (error) {
      if (transitionId) {
        console.warn("[native-audio] 无缝接续未完成，保留普通切歌", error);
        return { success: false };
      }
      console.error("[native-audio] load-failed", { sourceType }, error);
      if (current === generation) {
        status = { ...status, state: "idle" };
        mobileMediaSession.setTrack(null);
      }
      return { success: false, error: String(error) };
    }
  };

  return {
    ...fallback,
    setFadeDuration: (fadeDuration) => configureProcessing({ fadeDuration }),
    getFadeDuration: async () => ({ success: true, data: processing.fadeDuration }),
    setNormalizationEnabled: (normalization) => configureProcessing({ normalization }),
    setFftEnabled: (fftEnabled) => configureProcessing({ fftEnabled }),
    getFftData: async () => {
      try {
        return { success: true, data: await invoke<FftData>("plugin:native-audio|fft_data") };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
    load: (source, options) => openTrack(source, options),
    ...(isAndroid || import.meta.env.VITE_MOBILE_TARGET === "android"
      ? {}
      : ({
          /** 返回系统当前使用的输出端口 */
          getOutputDevices: () => outputRoute(),
          /** 显示系统正在使用的首个端口名称 */
          getDefaultDeviceName: async () => {
            const route = await outputRoute();
            return { ...route, data: route.data?.[0]?.name ?? null };
          },
          /** 输出始终跟随系统，不保存硬件 ID */
          getSelectedDeviceName: async () => ({ success: true, data: null }),
          /** 具体设备只能在原生路由选择器中切换 */
          setOutputDevice: async (id) => ({ success: id == null }),
          /** 将切换暂停偏好同步给后台音频会话 */
          setPauseOnDeviceSwitch: async (enabled) => {
            const { success, error } = await outputRoute(enabled);
            return { success, error };
          },
          /** 按分轨边界预读本地、下载和缓存文件，拒绝不完整的区间 */
          prepareNext: async (id, source, startMs, preference, options) => {
            if (
              (options?.endMs == null
                ? (startMs ?? 0) !== 0
                : !Number.isFinite(options.endMs) ||
                  !Number.isFinite(startMs ?? 0) ||
                  (startMs ?? 0) < 0 ||
                  options.endMs <= (startMs ?? 0)) ||
              !/^(?:file:\/\/|\/)/i.test(source)
            )
              return { ready: false };
            await initialize();
            // 非原速或升降调时不对拍，交叉过渡是否启用由预载服务按回退设置决定。
            const mode =
              options?.mode === "automix" && (effects.pitch !== 0 || effects.speed !== 1)
                ? "crossfade"
                : (options?.mode ?? "crossfade");
            return invoke<{ ready: boolean; autoMixStartMs?: number }>(
              "plugin:native-audio|gapless",
              {
                ...(mode === "gapless" ? {} : { mode, preference: preference ?? "standard" }),
                ...(options?.endMs != null
                  ? { cueStartMs: startMs ?? 0, cueEndMs: options.endMs }
                  : {}),
                action: "prepare",
                id,
                source,
              },
            );
          },
          /** 按槽位标识撤回未提交的交接 */
          cancelPrepared: (id) =>
            invoke<void>("plugin:native-audio|gapless", { action: "cancel", id }),
          /** 等待曲尾真正切换后再采纳原生进度 */
          transitionPrepared: async (id, source, _remainingMs, _preference, options, mode) => {
            if (!options.meta || options.autoPlay === false) return { success: false };
            const effective = mode ?? "crossfade";
            emit({ type: "transition", data: { active: true, mode: effective } });
            try {
              return await openTrack(source, options, id, effective);
            } finally {
              emit({ type: "transition", data: { active: false, mode: effective } });
            }
          },
        } satisfies Pick<
          PlayerApi,
          | "prepareNext"
          | "cancelPrepared"
          | "transitionPrepared"
          | "getOutputDevices"
          | "getDefaultDeviceName"
          | "getSelectedDeviceName"
          | "setOutputDevice"
          | "setPauseOnDeviceSwitch"
        >)),
    play: () => control("play"),
    syncLikeState: (liked, supported) => mobileMediaSession.setLikeState(liked, supported),
    pause: () => control("pause"),
    stop: () => {
      generation++;
      return control("stop");
    },
    seek: (position) => control("seek", position),
    getStatus: async () => {
      try {
        return { success: true, data: await invoke<PlayerStatus>("plugin:native-audio|status") };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
    getVolume: async () => {
      try {
        const result = await invoke<{ volume: number }>("plugin:native-audio|system_volume", {});
        return { success: true, data: result.volume };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
    getCoverRaw: async () => ({ success: true, data: cover }),
    readLyricFile: async (filePath) => {
      const fallbackResult = await fallback.readLyricFile(filePath);
      if (fallbackResult.success && fallbackResult.data != null) return fallbackResult;
      try {
        return {
          success: true,
          data: await invoke<string>("plugin:native-audio|read_lyric_file", { path: filePath }),
        };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
    setVolume: async (volume) => {
      try {
        await invoke("plugin:native-audio|system_volume", { value: volume });
        return { success: true };
      } catch (error) {
        return { success: false, error: String(error) };
      }
    },
    setSpeed: (speed) => configure({ speed }),
    setPitch: (pitch) => configure({ pitch }),
    setPitchSync: (pitchSync) => configure({ pitchSync }),
    setEqualizerEnabled: (enabled) => configure({ enabled }),
    setEqualizerBands: (bands) => configure({ bands: [...bands] }),
    setPreampGain: (preamp) => configure({ preamp }),
    dispatch: (type) => emit({ type } as PlayerEvent),
    onEvent: (callback) => {
      listeners.add(callback);
      void initialize().catch((error) => console.warn("[native-audio] 初始化失败", error));
      return () => listeners.delete(callback);
    },
  };
};
