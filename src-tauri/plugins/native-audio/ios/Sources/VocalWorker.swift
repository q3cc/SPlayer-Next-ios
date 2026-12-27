import AudioStreaming
import Foundation
import os

/// 在解码和音频输出之外串行执行模型，最多保留约四秒的预读
final class VocalWorker {
  let mixer = VocalMixer()
  let queue = DispatchQueue(label: "splayer.audio.vocal", qos: .userInitiated)
  private var separator: VocalSeparator?
  private var previous: VocalSlice?
  private var finished = false
  private var keep = true
  private var primed: (slice: VocalSlice, last: Bool)?
  private var idleSince: TimeInterval?
  private var epoch = 0
  private var lastState = ""
  private var resumeAfter: TimeInterval = 0
  private var misses = 0

  /// 以系统进程余量为准，模拟器和离线测试仅按物理内存分档
  private var availableMB: Int {
    #if os(iOS) && !targetEnvironment(simulator)
    return Int(os_proc_available_memory()) / 1_048_576
    #else
    return Int(ProcessInfo.processInfo.physicalMemory / 1_048_576)
    #endif
  }

  /// 预热仅在保留偏向时启用，关闭时无需等待正在执行的预测
  func setKeep(_ enabled: Bool) {
    mixer.setKeep(enabled)
    queue.async {
      self.keep = enabled
      if !enabled { self.primed = nil }
    }
  }

  /// 清理当前曲和预读曲目的引用，必要时一并释放模型
  private func clear(release: Bool) {
    previous = nil
    primed = nil
    finished = false
    idleSince = nil
    if release { separator = nil }
  }

  /// 跳转和切歌使未完成的请求过期，只在停用后销毁模型
  func stop(release: Bool, fade: Bool = false) {
    mixer.set(0)
    if !fade { mixer.reset() }
    queue.async {
      self.epoch += 1
      self.clear(release: release && !fade)
      let epoch = self.epoch
      if fade {
        self.queue.asyncAfter(deadline: .now() + 0.05) {
          if self.epoch == epoch { self.mixer.reset() }
        }
      }
      // 快速拖动经过中点时复用模型，停在原声档则自动释放
      if release && fade {
        self.queue.asyncAfter(deadline: .now() + 1) {
          if self.epoch == epoch { self.separator = nil }
        }
      }
    }
  }

  /// 收到系统内存警告时停止预读，释放模型和预测结果并给系统留出恢复时间
  func relieveMemory() {
    queue.async {
      self.clear(release: true)
      self.mixer.reset()
      self.resumeAfter = ProcessInfo.processInfo.systemUptime + 15
    }
  }

  /// 每次开始分离都建立新代次，同一首内拖动滑块只需更新混合器
  func start(player: AudioPlayer, balance: Float, state: @escaping (String) -> Void) {
    mixer.set(balance)
    queue.async { [weak player] in
      self.epoch += 1
      self.clear(release: false)
      self.lastState = ""
      self.misses = 0
      self.mixer.reset()
      guard let player else { return }
      self.run(player, epoch: self.epoch, state: state)
    }
  }

  /// 串行调度并合并重复状态，避免逐帧向 WebView 推送
  private func run(_ player: AudioPlayer, epoch: Int, state: @escaping (String) -> Void) {
    guard epoch == self.epoch else { return }
    do {
      let (delay, status) = try autoreleasepool { try process(player) }
      if let status, lastState != status {
        lastState = status
        DispatchQueue.main.async { state(status) }
      }
      guard let delay else { return }
      queue.asyncAfter(deadline: .now() + delay) { [weak self, weak player] in
        guard let player else { return }
        self?.run(player, epoch: epoch, state: state)
      }
    } catch {
      clear(release: true)
      mixer.reset()
      DispatchQueue.main.async { state("error") }
    }
  }

  /// 按当前解码进度预测，过热、内存不足及推理落后时直接播放原声
  private func process(_ player: AudioPlayer) throws -> (TimeInterval?, String?) {
    let system = ProcessInfo.processInfo
    let available = availableMB
    guard system.thermalState.rawValue < ProcessInfo.ThermalState.serious.rawValue,
          system.systemUptime >= resumeAfter, available >= 160 else {
      clear(release: true)
      mixer.reset()
      return (3, "slow")
    }
    guard player.state == .playing, let played = player.pcmPosition else {
      if player.state == .stopped || player.state == .error {
        clear(release: true)
        mixer.reset()
        return (nil, "idle")
      }
      if idleSince == nil { idleSince = system.systemUptime }
      if let idleSince, system.systemUptime - idleSince > 12, separator != nil {
        clear(release: true)
        mixer.reset()
      }
      return (separator == nil ? 0.6 : 0.4, nil)
    }
    idleSince = nil
    if let last = previous, last.start.stream != played.stream {
      if let primed, primed.slice.start.stream == played.stream {
        previous = primed.slice
        finished = primed.last
        self.primed = nil
      } else {
        clear(release: false)
        mixer.reset()
      }
    }
    if system.isLowPowerModeEnabled, let separator, separator.window.steps > 64 {
      clear(release: true)
      mixer.reset()
      return (0.1, "preparing")
    }
    if finished, let separator {
      if keep, let pcm = player.decodedContinuation(frames: separator.window.frames, excluding: primed?.slice.start.stream) {
        let predicted = try separator.predict(pcm.samples)
        let slice = VocalSlice(pcm: pcm, predicted: predicted, window: separator.window, previous: nil)
        primed = (slice, pcm.isLast)
        mixer.prime(slice)
      }
      return (0.15, nil)
    }
    if let previous, previous.end.frame - played.frame > 3 * 44_100 {
      return (0.3, nil)
    }
    if separator == nil {
      guard let steps = VocalWindow.select(memoryMB: Int(system.physicalMemory / 1_048_576),
                                           availableMB: available, lowPower: system.isLowPowerModeEnabled)
      else { return (3, "slow") }
      let model = try VocalModel.load(steps: steps)
      // 首次编译可能改变系统余量，首次预测前重新检查
      guard availableMB >= 200, system.thermalState.rawValue < ProcessInfo.ThermalState.serious.rawValue else {
        resumeAfter = system.systemUptime + 15
        return (3, "slow")
      }
      separator = try VocalSeparator(model: model, steps: steps)
    }
    guard let separator else { return (nil, "error") }
    let window = separator.window
    let cursor = previous?.end.advanced(by: -window.context)
    guard let pcm = player.decodedPCM(from: cursor, frames: window.frames) else {
      guard let previous else { return (0.12, "preparing") }
      return (0.12, previous.end.frame <= played.frame ? "slow" : nil)
    }
    let predicted = try separator.predict(pcm.samples)
    guard let current = player.pcmPosition, current.stream == pcm.start.stream else {
      previous = nil
      return (0.1, "preparing")
    }
    let slice = VocalSlice(pcm: pcm, predicted: predicted, window: window, previous: previous)
    guard slice.end.frame > current.frame else {
      previous = nil
      misses += 1
      if misses >= 3 {
        self.separator = nil
        resumeAfter = system.systemUptime + 8
      }
      return (0.1, "slow")
    }
    misses = 0
    mixer.publish(slice, played: current)
    previous = slice
    finished = pcm.isLast
    return (0, "ready")
  }
}
