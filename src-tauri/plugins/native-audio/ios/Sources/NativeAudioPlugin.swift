import AVFoundation
import AudioToolbox
import AudioStreaming
import DirectoryAccess
import CryptoKit
import MediaPlayer
import ImageIO
import Tauri
import UIKit
import WebKit

private struct SourceRequest: Decodable {
  let source: String
  let autoPlay: Bool
  let trackId: String?
  let cueStartMs: Double?
  let cueEndMs: Double?
}
private struct LyricFileRequest: Decodable {
  let path: String
}
private struct ControlRequest: Decodable {
  let action: String
  let position: Double?
}
private struct MetadataRequest: Decodable {
  let title: String
  let artist: String
  let album: String
  let cover: String
  let enabled: Bool
  let dynamic: Bool?
  let offset: Double?
  let lines: [ControlLyric]?
}
private struct ControlLyric: Decodable {
  let start: Double
  let end: Double
  let text: String
}
private struct ProcessingRequest: Decodable {
  let fadeDuration: Double
  let normalization: Bool
  let fftEnabled: Bool
}
private struct VisibilityRequest: Decodable { let visible: Bool }
private struct SiriRequest: Decodable { let request: String }
private struct OutputRouteRequest: Decodable { let pauseOnSwitch: Bool? }
private struct SystemVolumeRequest: Decodable {
  let show: Bool?
  let x: Double?
  let y: Double?
  let value: Float?
  let viewportWidth: Double?
  let viewportHeight: Double?
}

private struct PlaybackCompletion {
  let callback: (Result<JSObject, Error>) -> Void
  func resolve(_ value: JSObject) { callback(.success(value)) }
  func reject(_ message: String) { callback(.failure(NSError(domain: "SPlayer", code: 1, userInfo: [NSLocalizedDescriptionKey: message]))) }
}

final class NativeAudioPlugin: Plugin, AudioPlayerDelegate {
  let systemRecognition = SystemRecognition()
  static let shared = NativeAudioPlugin()
  private var player: AudioPlayer?
  private let gaplessPlayback = GaplessPlayback()
  private lazy var vocals = VocalBalance { [weak self] state in
    self?.trigger("vocalBalanceState", data: state)
  }
  private var audioEffects = AudioEffects()
  private var analysis = AudioAnalysis()
  private var normalizationNode = AVAudioUnitEQ(numberOfBands: 0)
  private var processing = ProcessingRequest(fadeDuration: 0, normalization: false, fftEnabled: false)
  private var analysisTimer: Timer?
  private var analysisTapInstalled = false
  private var fadeTimer: Timer?
  private var lastSpectrum: JSObject = ["ldata": Array(repeating: 0.0, count: 64), "rdata": Array(repeating: 0.0, count: 64)]

  /// 命令入口保留在主类中，直接引用实现，避免静态链接遗漏仅由运行时查找的扩展。
  @objc func lastfmCredentials(_ invoke: Invoke) throws {
    try handleLastfmCredentials(invoke)
  }

  @objc func audioProcessing(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(ProcessingRequest.self)
    guard request.fadeDuration.isFinite, (0...2000).contains(request.fadeDuration) else { invoke.reject("淡入淡出时长无效"); return }
    DispatchQueue.main.async {
      self.processing = request
      if !request.normalization { self.normalizationNode.globalGain = 0 }
      self.updateAnalysis()
      invoke.resolve()
    }
  }

  @objc func fftData(_ invoke: Invoke) {
    DispatchQueue.main.async { invoke.resolve(self.lastSpectrum) }
  }

  private func updateAnalysis() {
    analysis.configure(spectrum: processing.fftEnabled && visible, normalize: processing.normalization)
    analysisTimer?.invalidate()
    analysisTimer = nil
    guard let player = player else { return }
    if analysisTapInstalled {
      audioEffects.timePitch.removeTap(onBus: 0)
      analysisTapInstalled = false
    }
    guard processing.normalization || (processing.fftEnabled && visible) else { return }
    let currentAnalysis = analysis
    // 在标准化节点之前取样，不受标准化和淡入淡出音量影响。
    audioEffects.timePitch.installTap(onBus: 0, bufferSize: 1024, format: nil) { buffer, _ in currentAnalysis.process(buffer) }
    analysisTapInstalled = true
    let timer = Timer(timeInterval: processing.fftEnabled && visible ? 1.0 / 30 : 0.2, repeats: true) { [weak self, weak player] _ in
      guard let self = self, self.player === player, player?.state == .playing,
            let result = self.analysis.consume() else { return }
      self.normalizationNode.globalGain = self.processing.normalization ? 20 * log10(max(result.gain, 0.001)) : 0
      if self.visible && self.processing.fftEnabled {
        self.lastSpectrum = ["ldata": result.left.map(Double.init), "rdata": result.right.map(Double.init)]
        self.trigger("fftData", data: self.lastSpectrum)
      }
    }
    analysisTimer = timer
    RunLoop.main.add(timer, forMode: .common)
  }

  private func fade(to target: Float, completion: (() -> Void)? = nil) {
    fadeTimer?.invalidate(); fadeTimer = nil
    guard let player = player else { return }
    let duration = processing.fadeDuration / 1000
    guard duration > 0 else { player.volume = target; completion?(); return }
    let start = Date()
    let initial = player.volume
    let timer = Timer(timeInterval: 0.01, repeats: true) { [weak self, weak player] timer in
      guard let self = self, let player = player, self.player === player else { timer.invalidate(); return }
      let progress = min(1, Float(Date().timeIntervalSince(start) / duration))
      player.volume = initial + (target - initial) * progress
      if progress >= 1 { timer.invalidate(); self.fadeTimer = nil; completion?() }
    }
    fadeTimer = timer
    RunLoop.main.add(timer, forMode: .common)
  }

  private var effects: EffectRequest = {
    if let data = UserDefaults.standard.data(forKey: "splayer.native.audio-effects"),
       let value = try? JSONDecoder().decode(EffectRequest.self, from: data) { return value }
    return EffectRequest(volume: 1, speed: 1, pitch: 0, pitchSync: true,
      enabled: false, bands: Array(repeating: 0, count: 10), preamp: 0)
  }()
  private var pendingLoad: PlaybackCompletion?
  private var loadTimeout: DispatchWorkItem?
  private var autoPlay = true
  private var sourceURL: URL?
  private var sourceSegment: Range<Double>?
  private var directoryLease: DirectoryLease?
  private(set) var currentTrackId: String?
  private var visible = false
  private var timer: Timer?
  private var remoteTargets: [(MPRemoteCommand, Any)] = []
  private var observers: [NSObjectProtocol] = []
  private var resumeAfterInterruption = false
  private var artworkTask: URLSessionDataTask?
  private let artworkQueue = DispatchQueue(label: "splayer.media-artwork", qos: .utility)
  private var artworkURL = ""
  private var mediaEnabled = true
  private var airPlayPlaybackPrepared = false
  private var pauseOnOutputSwitch = UserDefaults.standard.bool(forKey: "splayer.pause-on-output-switch")
  private var metadataValue: MetadataRequest?
  private var lastPlaybackCheckpoint = Date.distantPast
  private lazy var volumeView = MPVolumeView(frame: CGRect(x: 16, y: 10, width: 208, height: 32))
  private lazy var volumeLabel = UILabel(frame: CGRect(x: 16, y: 44, width: 208, height: 22))
  private lazy var volumeOverlay = UIControl()
  private lazy var volumePanel = UIVisualEffectView(effect: UIBlurEffect(style: .systemMaterial))
  private var volumeObservation: NSKeyValueObservation?
  private var volumeDismiss: DispatchWorkItem?
  private weak var volumeWebView: WKWebView?
  private lazy var airPlayRoutes: AirPlayRouteController = {
    let routes = AirPlayRouteController()
    routes.willPresent = { [weak self] in
      self?.dismissSystemVolume()
      self?.updatePosition()
      self?.reportAirPlaySession("presenting")
    }
    routes.didDismiss = { [weak self] in self?.reportAirPlaySession("dismissed") }
    return routes
  }()

  /// 由系统处理设备发现和音频路由，不创建第二个播放器。
  @objc func airplay(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(AirPlayRouteRequest.self)
    DispatchQueue.main.async {
      guard let webview = self.volumeWebView else {
        invoke.reject("播放器尚未显示"); return
      }
      do { invoke.resolve(["visible": try self.airPlayRoutes.update(request, in: webview)]) }
      catch { invoke.reject(error.localizedDescription) }
    }
  }

  /// 只返回系统当前的音频输出，可用设备列表由系统路由选择器维护。
  @objc func outputRoute(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(OutputRouteRequest.self)
    DispatchQueue.main.async {
      if let enabled = request.pauseOnSwitch {
        self.pauseOnOutputSwitch = enabled
        UserDefaults.standard.set(enabled, forKey: "splayer.pause-on-output-switch")
      }
      let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
      let devices = outputs.enumerated().map { index, port -> JSObject in
        ["id": port.uid, "name": port.portName, "isDefault": index == 0]
      }
      invoke.resolve(["devices": devices])
    }
  }

  /// 拔出耳机时始终暂停，其他路由仅在用户开启选项且实际输出变化时暂停。
  private func handleOutputChange(_ notification: Notification) {
    let previous = notification.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription
    let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
    let disconnected = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt ==
      AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue
    let changed = previous.map { !$0.outputs.isEmpty && Set($0.outputs.map(\.uid)) != Set(outputs.map(\.uid)) } ?? false
    if disconnected || (pauseOnOutputSwitch && changed) {
      resumeAfterInterruption = false
      player?.pause()
    }
    var payload: JSObject = ["defaultDevice": NSNull()]
    if let first = outputs.first { payload["defaultDevice"] = first.uid }
    trigger("deviceChanged", data: payload)
  }

  private func reportAirPlaySession(_ phase: String) {
    let session = AVAudioSession.sharedInstance()
    let info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
    trigger("airplaySession", data: [
      "phase": phase, "routePicker": "AVRoutePickerView",
      "systemVersion": UIDevice.current.systemVersion,
      "initialRoutePolicy": Bundle.main.object(forInfoDictionaryKey: "AVInitialRouteSharingPolicy") as? String ?? "missing",
      "playbackPrepared": airPlayPlaybackPrepared,
      "state": snapshot()["state"] ?? "unknown", "mediaEnabled": mediaEnabled,
      "hasTitle": !(info[MPMediaItemPropertyTitle] as? String ?? "").isEmpty,
      "hasArtist": !(info[MPMediaItemPropertyArtist] as? String ?? "").isEmpty,
      "hasArtwork": info[MPMediaItemPropertyArtwork] != nil,
      "rate": (info[MPNowPlayingInfoPropertyPlaybackRate] as? NSNumber)?.doubleValue ?? 0,
      "category": session.category.rawValue,
      "routePolicy": Int(session.routeSharingPolicy.rawValue),
      "outputs": session.currentRoute.outputs.map { $0.portType.rawValue }
    ])
  }

  override func load(webview: WKWebView) {
    super.load(webview: webview)
    systemRecognition.webView = webview
    volumeWebView = webview
    DispatchQueue.main.async {
      // 在音量和路由控件创建前声明长音频用途，但启动应用时不抢占其他应用的音频。
      do {
        try AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, policy: .longFormAudio)
      } catch {
        NSLog("[SPlayer AirPlay] 初始化音频路由失败: %@", error.localizedDescription)
      }
      self.visible = true; self.installControls()
      self.volumeView.showsRouteButton = false
      self.volumePanel.layer.cornerRadius = 18
      self.volumePanel.clipsToBounds = true
      self.volumePanel.accessibilityIdentifier = "splayer-system-volume"
      self.volumeLabel.textAlignment = .center
      self.volumeLabel.font = .monospacedDigitSystemFont(ofSize: 13, weight: .medium)
      self.volumePanel.contentView.addSubview(self.volumeView)
      self.volumePanel.contentView.addSubview(self.volumeLabel)
      self.volumeOverlay.addSubview(self.volumePanel)
      self.volumeOverlay.addTarget(self, action: #selector(self.dismissSystemVolume), for: .touchUpInside)
      self.volumeObservation = AVAudioSession.sharedInstance().observe(\.outputVolume, options: [.new]) { [weak self] session, _ in
        DispatchQueue.main.async {
          guard let self = self else { return }
          self.volumeLabel.text = "\(Int((session.outputVolume * 100).rounded()))%"
          if self.visible { self.trigger("systemVolume", data: ["volume": Double(session.outputVolume)]) }
        }
      }
    }
    Task { @MainActor in
      SiriService.shared.changed = { [weak self] json in self?.trigger("siriQueue", data: ["json": json]) }
      SiriMediaHandler.install()
    }
  }

  @objc private func dismissSystemVolume() {
    volumeDismiss?.cancel()
    volumeOverlay.removeFromSuperview()
  }

  /// 使用系统原生音量控件，不修改系统音量浮层的私有接口。
  // Tauri 将前端 snake_case 命令转换为 camelCase 后查找 Objective-C 方法。
  @objc func systemVolume(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(SystemVolumeRequest.self)
    DispatchQueue.main.async {
      if request.show == false { self.dismissSystemVolume() }
      if request.show == true || request.value != nil {
        guard self.visible, let webview = self.volumeWebView, let window = webview.window else { invoke.reject("播放器尚未显示"); return }
        let temporaryOverlay = request.show != true && request.value != nil && self.volumeOverlay.superview == nil
        if temporaryOverlay {
          // MPVolumeView 在窗口中接收设值事件，透明挂载避免拖动网页滑块时弹出第二条音量条。
          self.volumeOverlay.alpha = 0
          self.volumeOverlay.frame = window.bounds
          self.volumePanel.frame = CGRect(x: 0, y: 0, width: 240, height: 76)
          window.addSubview(self.volumeOverlay)
          self.volumePanel.layoutIfNeeded()
        }
        defer {
          if temporaryOverlay {
            self.volumeOverlay.removeFromSuperview()
            self.volumeOverlay.alpha = 1
          }
        }
        if request.show == true {
          // 只有用户主动打开系统音量控件时，才把浮层挂到窗口顶层。
          self.volumeOverlay.frame = window.bounds
          self.volumeOverlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
          let inset = window.safeAreaInsets
          let scaleX = webview.bounds.width / CGFloat(max(1, request.viewportWidth ?? Double(webview.bounds.width)))
          let scaleY = webview.bounds.height / CGFloat(max(1, request.viewportHeight ?? Double(webview.bounds.height)))
          let anchor = webview.convert(CGPoint(x: CGFloat(request.x ?? Double(webview.bounds.midX)) * scaleX,
            y: CGFloat(request.y ?? Double(webview.bounds.midY)) * scaleY), to: window)
          let width = min(240, window.bounds.width - inset.left - inset.right - 24)
          let x = min(max(anchor.x - width / 2, inset.left + 12), window.bounds.width - inset.right - width - 12)
          let y = min(max(anchor.y - 88, inset.top + 12), window.bounds.height - inset.bottom - 88)
          self.volumePanel.frame = CGRect(x: x, y: y, width: width, height: 76)
          self.volumeView.frame.size.width = width - 32
          self.volumeLabel.frame.size.width = width - 32
          window.addSubview(self.volumeOverlay)
          self.volumePanel.layoutIfNeeded()
        }
        if let value = request.value {
          self.volumeView.layoutIfNeeded()
          guard value.isFinite, (0...1).contains(value),
                let slider = self.volumeView.subviews.compactMap({ $0 as? UISlider }).first else { invoke.reject("系统音量控件不可用"); return }
          slider.setValue(value, animated: false)
          slider.sendActions(for: .valueChanged)
        }
        if request.show == true {
          self.volumeLabel.text = "\(Int((AVAudioSession.sharedInstance().outputVolume * 100).rounded()))%"
          self.volumeDismiss?.cancel()
          let dismiss = DispatchWorkItem { [weak self] in self?.dismissSystemVolume() }
          self.volumeDismiss = dismiss
          DispatchQueue.main.asyncAfter(deadline: .now() + 3, execute: dismiss)
        }
      }
      invoke.resolve(["volume": Double(AVAudioSession.sharedInstance().outputVolume)])
    }
  }

  @objc func siri(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(SiriRequest.self)
    guard let value = try JSONSerialization.jsonObject(with: Data(request.request.utf8)) as? [String: Any] else {
      invoke.reject("无效的 Siri 请求"); return
    }
    Task { @MainActor in
      do {
        let result = try await SiriService.shared.command(value)
        let text = String(data: try JSONSerialization.data(withJSONObject: result), encoding: .utf8)!
        invoke.resolve(["json": text])
      } catch { invoke.reject(error.localizedDescription) }
    }
  }

  /// 仅返回字体家族名称，让界面直接使用当前系统已安装的字体。
  @objc func listFonts(_ invoke: Invoke) {
    DispatchQueue.main.async {
      invoke.resolve(["families": UIFont.familyNames.sorted { $0.localizedStandardCompare($1) == .orderedAscending }])
    }
  }

  /// 限制封面解码尺寸，缩略图放入可清理的缓存，不将整张原图塞入曲库或 IPC。
  private static func cacheArtwork(_ data: Data) -> String? {
    guard !data.isEmpty, data.count <= 16 * 1024 * 1024,
          let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
          let bundle = Bundle.main.bundleIdentifier else { return nil }
    let folder = caches.appendingPathComponent(bundle).appendingPathComponent("embedded-art")
    let id = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    let url = folder.appendingPathComponent(id + ".jpg")
    if FileManager.default.fileExists(atPath: url.path) { return url.path }
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 600
          ] as CFDictionary),
          let jpeg = UIImage(cgImage: image).jpegData(compressionQuality: 0.87) else { return nil }
    do {
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      try jpeg.write(to: url, options: .atomic)
      return url.path
    } catch { return nil }
  }

  /// AVURLAsset 对 FLAC 往往只返回时长，改用系统 AudioFile 读取评论字段及原始图片块。
  private static func supplementFLAC(_ url: URL, metadata: inout JSObject) {
    var file: AudioFileID?
    guard AudioFileOpenURL(url as CFURL, .readPermission, 0, &file) == noErr, let file else { return }
    defer { AudioFileClose(file) }
    var info: Unmanaged<CFDictionary>?
    var length = UInt32(MemoryLayout<CFDictionary?>.size)
    if AudioFileGetProperty(file, kAudioFilePropertyInfoDictionary, &length, &info) == noErr,
       let fields = info?.takeRetainedValue() as? [String: Any] {
      for key in ["title", "artist", "album"] where metadata[key] == nil {
        if let text = fields[key] as? String, !text.isEmpty { metadata[key] = text }
      }
    }
    guard metadata["coverPath"] == nil else { return }
    var artwork: Unmanaged<CFData>?
    length = UInt32(MemoryLayout<CFData?>.size)
    if AudioFileGetProperty(file, kAudioFilePropertyAlbumArtwork, &length, &artwork) == noErr,
       let bytes = artwork?.takeRetainedValue(), let path = cacheArtwork(bytes as Data) {
      metadata["coverPath"] = path
    }
  }

  /// 在目录授权有效期间读取曲库和播放页共用的标签、封面、歌词及文件时长。
  @objc func readMetadata(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(SourceRequest.self)
    guard let url = request.source.hasPrefix("/") ? URL(fileURLWithPath: request.source) : URL(string: request.source), url.isFileURL else {
      invoke.reject("只读取用户导入的本地音频标签"); return
    }
    Task {
      do {
        let (resolved, lease) = try DirectoryAccess.shared.source(url)
        let directAccess = lease == nil && resolved.startAccessingSecurityScopedResource()
        defer {
          if directAccess { resolved.stopAccessingSecurityScopedResource() }
          withExtendedLifetime(lease) {}
        }
        let asset = AVURLAsset(url: resolved)
        let items = (try? await asset.load(.commonMetadata)) ?? []
        var value: JSObject = [:]
        var embeddedLyric: String?
        for item in items {
          if item.commonKey == .commonKeyArtwork {
            if let bytes = try? await item.load(.dataValue), let path = Self.cacheArtwork(bytes) {
              value["coverPath"] = path
            }
            continue
          }
          if let text = try? await item.load(.stringValue) {
            switch item.commonKey {
            case .commonKeyTitle: value["title"] = text
            case .commonKeyArtist: value["artist"] = text
            case .commonKeyAlbumName: value["album"] = text
            default: break
            }
            let identifier = item.identifier?.rawValue.lowercased() ?? ""
            if identifier.contains("lyrics") || identifier.contains("unsyncedlyrics") {
              if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { embeddedLyric = text }
            }
          }
        }
        if resolved.pathExtension.lowercased() == "flac" {
          Self.supplementFLAC(resolved, metadata: &value)
        }
        if embeddedLyric == nil { embeddedLyric = try? await asset.load(.lyrics) }
        if let embeddedLyric { value["embeddedLyric"] = embeddedLyric }
        value["externalLyrics"] = Self.externalLyrics(for: resolved)
        if let duration = try? await asset.load(.duration), duration.seconds.isFinite {
          value["duration"] = max(0, duration.seconds * 1000)
        }
        invoke.resolve(value)
      } catch { invoke.reject("音频标签读取失败") }
    }
  }

  /** 扫描与音频同名的歌词文件，路径保持原位置以便后续按授权读取。 */
  private static func externalLyrics(for audioURL: URL) -> [[String: String]] {
    let extensions = ["ttml", "lys", "qrc", "krc", "yrc", "lrc", "ass", "srt"]
    let directory = audioURL.deletingLastPathComponent()
    let stem = audioURL.deletingPathExtension().lastPathComponent
    guard let urls = try? FileManager.default.contentsOfDirectory(
      at: directory,
      includingPropertiesForKeys: [.isRegularFileKey],
      options: [.skipsHiddenFiles]) else { return [] }
    return urls.compactMap { url in
      guard url.deletingPathExtension().lastPathComponent.caseInsensitiveCompare(stem) == .orderedSame,
            extensions.contains(url.pathExtension.lowercased()) else { return nil }
      return ["format": url.pathExtension.lowercased(), "path": url.absoluteString]
    }
  }

  @objc func readLyricFile(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(LyricFileRequest.self)
    guard let url = request.path.hasPrefix("/") ? URL(fileURLWithPath: request.path) : URL(string: request.path), url.isFileURL else {
      invoke.reject("只读取用户选择的本地歌词文件"); return
    }
    Task {
      do {
        let (resolved, lease) = try DirectoryAccess.shared.source(url)
        let directAccess = lease == nil && resolved.startAccessingSecurityScopedResource()
        defer {
          if directAccess { resolved.stopAccessingSecurityScopedResource() }
          withExtendedLifetime(lease) {}
        }
        let data = try Data(contentsOf: resolved)
        let text = String(data: data, encoding: .utf8)
          ?? String(data: data, encoding: .utf16)
          ?? String(data: data, encoding: .utf16LittleEndian)
          ?? String(data: data, encoding: .utf16BigEndian)
        guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
          invoke.reject("歌词文件为空或编码不受支持"); return
        }
        invoke.resolve(text)
      } catch { invoke.reject("歌词文件读取失败") }
    }
  }

  deinit {
    timer?.invalidate()
    loadTimeout?.cancel()
    artworkTask?.cancel()
    for (command, target) in remoteTargets { command.removeTarget(target) }
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    player?.delegate = nil
    player?.stop()
  }

  /// 预检下一曲、提交接续或撤销预读
  @objc func gapless(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(GaplessRequest.self)
    DispatchQueue.main.async {
      self.gaplessPlayback.handle(request, player: self.player, current: self.sourceURL, segment: self.sourceSegment, invoke: invoke)
    }
  }

  /// 在主线程同步模型下载与人声偏向，推理留在工作队列
  @objc func vocalBalance(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(VocalRequest.self)
    DispatchQueue.main.async { self.vocals.handle(request, invoke: invoke) }
  }

  /** 创建单个流式播放器，切歌后释放旧解码器与网络连接。 */
  @objc func load(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(SourceRequest.self)
    var segment: Range<Double>?
    if request.cueStartMs != nil || request.cueEndMs != nil {
      guard let start = request.cueStartMs, let end = request.cueEndMs,
            start.isFinite, end.isFinite, start >= 0, end > start else { invoke.reject("无效的 CUE 区间"); return }
      segment = (start / 1000)..<(end / 1000)
    }
    startSource(request.source, autoPlay: request.autoPlay, trackId: request.trackId, segment: segment) { result in
      switch result {
      case .success(let value): invoke.resolve(value)
      case .failure(let error): invoke.reject(error.localizedDescription)
      }
    }
  }

  /// 普通换曲或 Siri 播放时清除上一代未提交的预读和分离结果
  func startSource(_ source: String, autoPlay: Bool, trackId: String?, segment: Range<Double>? = nil, completion: @escaping (Result<JSObject, Error>) -> Void) {
    let invoke = PlaybackCompletion(callback: completion)
    DispatchQueue.main.async {
      self.installControls()
      guard let url = source.hasPrefix("/") ? URL(fileURLWithPath: source) : URL(string: source),
            ["https", "http", "file"].contains(url.scheme ?? "") else {
        invoke.reject("原生播放器不支持该音源地址"); return
      }
      self.loadTimeout?.cancel()
      self.pendingLoad?.reject("已切换歌曲")
      self.pendingLoad = nil
      self.fadeTimer?.invalidate(); self.fadeTimer = nil
      self.analysisTimer?.invalidate(); self.analysisTimer = nil
      if self.analysisTapInstalled { self.audioEffects.timePitch.removeTap(onBus: 0); self.analysisTapInstalled = false }
      self.gaplessPlayback.cancel(self.player, replacing: true)
      self.vocals.attach(nil, changed: self.player != nil)
      self.player?.delegate = nil
      self.player?.stop()
      self.player = nil
      self.directoryLease = nil
      do {
        let (resolved, lease) = try DirectoryAccess.shared.source(url)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .default, policy: .longFormAudio)
        try session.setActive(true)
        let config = AudioPlayerConfiguration(flushQueueOnSeek: true, secondsRequiredToStartPlayingAfterBufferUnderrun: 7)
        let player = AudioPlayer(configuration: config, pcmProcessor: self.vocals.mixer)
        self.audioEffects = AudioEffects()
        self.analysis = AudioAnalysis()
        self.normalizationNode = AVAudioUnitEQ(numberOfBands: 0)
        player.attach(nodes: [self.audioEffects.equalizer, self.audioEffects.timePitch, self.normalizationNode])
        self.player = player
        self.sourceURL = resolved
        self.sourceSegment = segment
        self.directoryLease = lease
        self.currentTrackId = trackId
        self.autoPlay = autoPlay
        self.applyEffects()
        self.updateAnalysis()
        // 预载不应短暂漏出声音，缓冲完成后再恢复目标音量。
        if !autoPlay || self.processing.fadeDuration > 0 { player.volume = 0 }
        self.pendingLoad = invoke
        player.delegate = self
        if let segment { player.play(url: resolved, segment: segment) }
        else { player.play(url: resolved) }
        self.vocals.attach(player, changed: false)
        let timeout = DispatchWorkItem { [weak self, weak player] in
          guard let self = self, self.player === player, let pending = self.pendingLoad else { return }
          self.pendingLoad = nil
          player?.stop()
          pending.reject("原生音频加载超时")
        }
        self.loadTimeout = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + 25, execute: timeout)
      } catch { invoke.reject(error.localizedDescription) }
    }
  }

  /// 锁屏和应用内重播都保留当前分轨的起止点。
  private func replay(_ player: AudioPlayer, url: URL) {
    if let sourceSegment { player.play(url: url, segment: sourceSegment) }
    else { player.play(url: url) }
  }

  private func applyEffects() {
    guard let player = player else { return }
    audioEffects.apply(effects)
    player.volume = pendingLoad != nil && !autoPlay ? 0 : 1
    player.rate = effects.speed
    updatePosition()
  }

  @objc func configure(_ invoke: Invoke) throws {
    let value = try invoke.parseArgs(EffectRequest.self)
    guard value.bands.count == 10,
          value.bands.allSatisfy({ $0.isFinite && abs($0) <= 15 }),
          value.volume.isFinite, (0...1).contains(value.volume),
          value.speed.isFinite, (0.5...2).contains(value.speed),
          value.pitch.isFinite, abs(value.pitch) <= 12,
          value.preamp.isFinite, abs(value.preamp) <= 12 else {
      invoke.reject("音效参数超出范围"); return
    }
    DispatchQueue.main.async {
      self.effects = value
      if let data = try? JSONEncoder().encode(value) {
        UserDefaults.standard.set(data, forKey: "splayer.native.audio-effects")
      }
      self.applyEffects()
      invoke.resolve()
    }
  }

  @objc func control(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(ControlRequest.self)
    DispatchQueue.main.async {
      do { invoke.resolve(try self.performControl(request.action, position: request.position)) }
      catch { invoke.reject(error.localizedDescription) }
    }
  }

  /// 系统控制与页面控制共用同一套撤销和进度同步逻辑
  func performControl(_ action: String, position: Double? = nil) throws -> JSObject {
      guard let player = self.player else { throw SiriFailure("请先选择一首歌曲") }
      switch action {
      case "play":
        do {
          let session = AVAudioSession.sharedInstance()
          try session.setCategory(.playback, mode: .default, policy: .longFormAudio)
          try session.setActive(true)
        }
        catch { throw error }
        self.autoPlay = true
        if player.state == .stopped, let url = self.sourceURL {
          self.replay(player, url: url)
          self.vocals.attach(player, changed: false)
        }
        else {
          if player.state != .playing { player.volume = 0 }
          player.resume()
        }
        fade(to: 1)
      case "pause":
        self.resumeAfterInterruption = false
        fade(to: 0) { [weak self, weak player] in
          player?.pause()
          player?.volume = 1
          if let self = self { self.trigger("state", data: self.snapshot()) }
        }
      case "stop":
        self.gaplessPlayback.cancel(player, replacing: true)
        self.vocals.attach(nil, changed: false)
        self.fadeTimer?.invalidate(); self.fadeTimer = nil
        self.pendingLoad?.reject("播放已停止")
        self.pendingLoad = nil
        self.loadTimeout?.cancel()
        player.stop()
      case "seek":
        guard let ms = position, ms.isFinite, player.duration > 0 else {
          throw SiriFailure("当前音源暂不支持跳转")
        }
        if self.gaplessPlayback.slot?.transition != nil { self.gaplessPlayback.cancel(player) }
        player.seek(to: max(0, min(ms / 1000, player.duration)))
        self.vocals.attach(player, changed: false)
        Task { @MainActor in SiriService.shared.checkpoint() }
      default: throw SiriFailure("未知播放操作")
      }
      self.updatePosition()
      return self.snapshot()
  }

  func snapshot() -> JSObject {
    let state: String
    switch player?.state {
    case .playing, .running: state = "playing"
    case .paused: state = "paused"
    case .bufferring: state = "loading"
    case .stopped: state = "stopped"
    default: state = "idle"
    }
    return ["state": state, "position": (player?.progress ?? 0) * 1000,
      "duration": (player?.duration ?? 0) * 1000, "volume": Double(AVAudioSession.sharedInstance().outputVolume),
      "speed": Double(effects.speed), "isFinished": player?.stopReason == .eof]
  }

  @objc func status(_ invoke: Invoke) {
    DispatchQueue.main.async {
      var value = self.snapshot()
      let info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
      value["nowPlaying"] = [
        "title": info[MPMediaItemPropertyTitle] as? String ?? "",
        "artist": info[MPMediaItemPropertyArtist] as? String ?? ""
      ] as JSObject
      value["equalizer"] = [
        "enabled": self.audioEffects.equalizer.bands.allSatisfy { !$0.bypass },
        "bands": self.audioEffects.equalizer.bands.map { Double($0.gain) },
        "preamp": Double(self.audioEffects.equalizer.globalGain)
      ] as JSObject
      invoke.resolve(value)
    }
  }
  @objc func visibility(_ invoke: Invoke) throws {
    let request = try invoke.parseArgs(VisibilityRequest.self)
    DispatchQueue.main.async {
      self.visible = request.visible
      self.updateAnalysis()
      self.airPlayRoutes.setVisible(request.visible)
      if !request.visible {
        Task { @MainActor in SiriService.shared.checkpoint() }
        self.dismissSystemVolume()
      }
      invoke.resolve()
    }
  }

  private func updatePosition(onlyIfLyricsChanged: Bool = false) {
    guard mediaEnabled else { return }
    var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
    if let value = metadataValue {
      let time = (player?.progress ?? 0) * 1000 + (value.offset ?? 0)
      let line = value.dynamic == true ? value.lines?.last(where: { $0.start <= time }) : nil
      let text = line.flatMap { time < $0.end + 3000 ? $0.text : nil } ?? ""
      let title = text.isEmpty ? value.title : text
      let artist = text.isEmpty ? value.artist : "\(value.title) - \(value.artist)"
      // 每个原生时钟周期检查歌词边界，但只有换行时才提交系统元数据。
      if onlyIfLyricsChanged && info[MPMediaItemPropertyTitle] as? String == title
          && info[MPMediaItemPropertyArtist] as? String == artist { return }
      info[MPMediaItemPropertyTitle] = title
      info[MPMediaItemPropertyArtist] = artist
    }
    info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = player?.progress ?? 0
    info[MPNowPlayingInfoPropertyMediaType] = MPNowPlayingInfoMediaType.audio.rawValue
    info[MPNowPlayingInfoPropertyIsLiveStream] = false
    info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = 1.0
    info[MPMediaItemPropertyPlaybackDuration] = player?.duration ?? 0
    info[MPNowPlayingInfoPropertyPlaybackRate] = player?.state == .playing ? effects.speed : 0
    MPNowPlayingInfoCenter.default().nowPlayingInfo = info
  }

  @objc func metadata(_ invoke: Invoke) throws {
    let value = try invoke.parseArgs(MetadataRequest.self)
    DispatchQueue.main.async {
      self.setMetadata(value)
      invoke.resolve()
    }
  }

  func setSiriMetadata(_ track: [String: Any], enabled: Bool) {
    setMetadata(MetadataRequest(title: track["title"] as? String ?? "",
      artist: (track["artists"] as? [[String: Any]] ?? []).compactMap { $0["name"] as? String }.joined(separator: " / "),
      album: (track["album"] as? [String: Any])?["name"] as? String ?? "",
      cover: track["coverOriginal"] as? String ?? track["cover"] as? String ?? "",
      enabled: enabled, dynamic: false, offset: nil, lines: nil))
  }

  private func setMetadata(_ value: MetadataRequest) {
      self.mediaEnabled = value.enabled
      self.metadataValue = value
      guard value.enabled else {
        self.artworkTask?.cancel()
        self.artworkURL = ""
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        return
      }
      var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
      info[MPMediaItemPropertyTitle] = value.title
      info[MPMediaItemPropertyArtist] = value.artist
      info[MPMediaItemPropertyAlbumTitle] = value.album
      if value.cover != self.artworkURL {
        self.artworkTask?.cancel()
        self.artworkURL = value.cover
        info.removeValue(forKey: MPMediaItemPropertyArtwork)
        if #available(iOS 26.0, *) { StillArtwork.clear(from: &info) }
        var coverURL = value.cover.hasPrefix("/") ? URL(fileURLWithPath: value.cover) : URL(string: value.cover)
        if let url = coverURL, url.scheme == "asset", url.host == "localhost",
           let encoded = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath,
           let path = String(encoded.dropFirst()).removingPercentEncoding {
          coverURL = URL(fileURLWithPath: path)
        }
        if let url = coverURL, url.isFileURL {
          artworkQueue.async { [weak self] in
            guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
                  let image = Self.artworkThumbnail(source) else { return }
            DispatchQueue.main.async { self?.installArtwork(image, cover: value.cover) }
          }
        } else if let url = coverURL, ["https", "http"].contains(url.scheme ?? "") {
          self.artworkTask = URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let data, let source = CGImageSourceCreateWithData(data as CFData, nil),
                  let image = Self.artworkThumbnail(source) else { return }
            DispatchQueue.main.async { self?.installArtwork(image, cover: value.cover) }
          }
          self.artworkTask?.resume()
        }
      }
      MPNowPlayingInfoCenter.default().nowPlayingInfo = info
      self.updatePosition()
  }

  /** 系统卡片只解码缩略图，避免原始封面常驻播放进程。 */
  private static func artworkThumbnail(_ source: CGImageSource) -> UIImage? {
    let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 1024]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
    return UIImage(cgImage: image)
  }

  private func installArtwork(_ image: UIImage, cover: String) {
    guard artworkURL == cover, mediaEnabled else { return }
    var current = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
    current[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
    if #available(iOS 26.0, *) { StillArtwork.install(image: image, id: cover, into: &current) }
    MPNowPlayingInfoCenter.default().nowPlayingInfo = current
  }

  private func installControls() {
    guard timer == nil else { return }
    let center = MPRemoteCommandCenter.shared()
    for (command, action) in [(center.playCommand, "play"), (center.pauseCommand, "pause"),
                             (center.togglePlayPauseCommand, "toggle"),
                             (center.nextTrackCommand, "next"), (center.previousTrackCommand, "prev")] {
      command.isEnabled = true
      let target = command.addTarget { [weak self] _ in
        guard let self = self, let player = self.player else { return .noSuchContent }
        DispatchQueue.main.async {
          if action == "play" || (action == "toggle" && player.state != .playing) {
            do {
              let session = AVAudioSession.sharedInstance()
              try session.setCategory(.playback, mode: .default, policy: .longFormAudio)
              try session.setActive(true)
            }
            catch { self.trigger("error", data: ["message": error.localizedDescription]); return }
            self.autoPlay = true
            if player.state == .stopped, let url = self.sourceURL {
              self.replay(player, url: url)
              self.vocals.attach(player, changed: false)
            } else {
              if player.state != .playing { player.volume = 0 }
              player.resume()
            }
            self.fade(to: 1)
          }
          else if action == "pause" || action == "toggle" { self.resumeAfterInterruption = false; player.pause() }
          else {
            Task { @MainActor in
              if (!self.visible || SiriService.shared.managesCollection) && SiriService.shared.enabled && !SiriService.shared.queue.tracks.isEmpty {
                do { try await SiriService.shared.advance(action == "next" ? 1 : -1) }
                catch { self.trigger("error", data: ["message": error.localizedDescription]) }
              } else { self.trigger("action", data: ["type": action]) }
            }
          }
          self.updatePosition()
        }
        return .success
      }
      remoteTargets.append((command, target))
    }
    let seek = center.changePlaybackPositionCommand
    seek.isEnabled = true
    remoteTargets.append((seek, seek.addTarget { [weak self] event in
      guard let self = self, let event = event as? MPChangePlaybackPositionCommandEvent,
            let player = self.player, player.duration > 0 else { return .commandFailed }
      DispatchQueue.main.async {
        guard self.player === player else { return }
        // 锁屏进度条也须清除本次交接，并让分离器从新的解码代次开始
        _ = try? self.performControl("seek", position: event.positionTime * 1000)
      }
      return .success
    }))
    observers.append(NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { [weak self] _ in
      self?.vocals.relieveMemory()
    })
    observers.append(NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] notification in
      guard let self = self, let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
      if type == .began {
        self.resumeAfterInterruption = self.player?.state == .playing
        self.player?.pause()
      } else {
        let rawOptions = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
        if self.resumeAfterInterruption && AVAudioSession.InterruptionOptions(rawValue: rawOptions).contains(.shouldResume) {
          do { try AVAudioSession.sharedInstance().setActive(true); self.player?.resume() }
          catch { self.trigger("error", data: ["message": error.localizedDescription]) }
        }
        self.resumeAfterInterruption = false
      }
    })
    observers.append(NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] notification in
      self?.handleOutputChange(notification)
    })
    timer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
      guard let self = self, self.player?.state == .playing else { return }
      // 后台动态歌词由原生时钟更新，不依赖 WebView 的定时器继续运行。
      if self.metadataValue?.dynamic == true {
        self.updatePosition(onlyIfLyricsChanged: true)
      }
      if self.visible { self.trigger("position", data: self.snapshot()) }
      if let player = self.player { self.gaplessPlayback.prepareStreamTail(player) }
      if !self.visible, let slot = self.gaplessPlayback.slot, slot.entry == nil, !slot.notified,
                let player = self.player, player.duration > 0,
                player.duration - player.progress <= (slot.mix?.duration ?? (3.8 * Double(player.rate))) + 1.5 * Double(player.rate) {
        slot.notified = true
        self.trigger("transitionReady", data: ["id": slot.id, "position": player.progress * 1000])
      }
      if Date().timeIntervalSince(self.lastPlaybackCheckpoint) >= 5 {
        self.lastPlaybackCheckpoint = Date()
        Task { @MainActor in SiriService.shared.checkpoint() }
      }
    }
    // 系统面板交互期间也继续检查歌词，不受默认 RunLoop 模式暂停影响。
    if let timer = timer { RunLoop.main.add(timer, forMode: .common) }
  }

  /// 仅在预读项真正变为当前项后提交代次，不重启音频引擎
  func audioPlayerDidStartPlaying(player: AudioPlayer, with entryId: AudioEntryId) {
    guard self.player === player, let slot = gaplessPlayback.take(entryId) else { return }
    sourceURL = slot.url
    sourceSegment = slot.segment
    directoryLease = slot.lease
    currentTrackId = slot.trackId
    vocals.attach(player, changed: true)
    autoPlay = true
    slot.transition?.resolve(["committed": true, "status": snapshot()] as JSObject)
    if let trackId = slot.trackId {
      Task { @MainActor in
        guard self.player === player, self.currentTrackId == trackId else { return }
        SiriService.shared.didContinue(trackId: trackId)
      }
    }
  }
  func audioPlayerStateChanged(player: AudioPlayer, with newState: AudioPlayerState, previous: AudioPlayerState) {
    DispatchQueue.main.async {
      guard self.player === player else { return }
      if newState == .playing, player.state == .playing, let pending = self.pendingLoad {
        self.loadTimeout?.cancel()
        if !self.autoPlay { player.pause(); player.volume = 1 }
        else { self.fade(to: 1) }
        self.pendingLoad = nil
        pending.resolve(self.snapshot())
      }
      if newState == .playing, player.state == .playing, !self.airPlayPlaybackPrepared {
        self.airPlayPlaybackPrepared = true
        self.updatePosition()
        self.airPlayRoutes.refreshForPlayback()
        self.reportAirPlaySession("playbackPrepared")
      }
      self.updatePosition()
      self.trigger("state", data: self.snapshot())
      if newState == .paused {
        Task { @MainActor in SiriService.shared.checkpoint() }
      }
    }
  }
  /// 交接已由新条目的开始事件处理，只有真正的队尾才上报结束
  func audioPlayerDidFinishPlaying(player: AudioPlayer, entryId: AudioEntryId, stopReason: AudioPlayerStopReason, progress: Double, duration: Double) {
    guard self.player === player, stopReason == .eof else { return }
    if gaplessPlayback.slot?.entry != nil, gaplessPlayback.slot?.entry != entryId { return }
    vocals.attach(nil, changed: false)
    DispatchQueue.main.async {
      if self.player === player {
        Task { @MainActor in
          if (!self.visible || SiriService.shared.managesCollection) && SiriService.shared.enabled && !SiriService.shared.queue.tracks.isEmpty {
            do { try await SiriService.shared.advance(1, ended: true) }
            catch { self.trigger("error", data: ["message": error.localizedDescription]) }
          } else { self.trigger("ended", data: [:]) }
        }
      }
    }
  }
  /// 发生播放错误时释放所有挂起的请求
  func audioPlayerUnexpectedError(player: AudioPlayer, error: AudioPlayerError) {
    DispatchQueue.main.async {
      guard self.player === player else { return }
      self.gaplessPlayback.cancel(player, replacing: true)
      self.vocals.attach(nil, changed: false)
      self.loadTimeout?.cancel()
      if let pending = self.pendingLoad { pending.reject(error.localizedDescription); self.pendingLoad = nil }
      else { self.trigger("error", data: ["message": error.localizedDescription]) }
    }
  }
  func audioPlayerDidFinishBuffering(player: AudioPlayer, with entryId: AudioEntryId) {}
  /// 只处理当前播放器的匹配撤销事件
  func audioPlayerDidCancel(player: AudioPlayer, queuedItems: [AudioEntryId]) {
    if self.player === player, let entry = gaplessPlayback.slot?.entry, queuedItems.contains(entry) {
      gaplessPlayback.reject()
    }
  }
  func audioPlayerDidReadMetadata(player: AudioPlayer, metadata: [String: String]) {}
}

@_cdecl("init_plugin_native_audio")
func initNativeAudioPlugin() -> Plugin {
  Task { @MainActor in SiriMediaHandler.install() }
  return NativeAudioPlugin.shared
}
