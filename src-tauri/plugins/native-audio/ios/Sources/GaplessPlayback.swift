import AudioStreaming
import AVFoundation
import DirectoryAccess
import Tauri

struct GaplessRequest: Decodable {
  let action: String
  let id: String
  let source: String?
  let trackId: String?
  let mode: String?
  let preference: String?
  let cueStartMs: Double?
  let cueEndMs: Double?
}

/// 预读槽位独占目录访问权，直到取消或实际成为正在播放的曲目
final class GaplessSlot {
  let id: String
  let source: String
  let url: URL
  let lease: DirectoryLease?
  let segment: Range<Double>?
  var entry: AudioEntryId?
  var trackId: String?
  var transition: Invoke?
  var notified = false
  var mix: SongTransition?

  /// 只允许已落盘且可解码的本地、下载和缓存文件
  init?(_ request: GaplessRequest) {
    guard let source = request.source,
          let file = source.hasPrefix("/") ? URL(fileURLWithPath: source) : URL(string: source),
          file.isFileURL, let (url, lease) = try? DirectoryAccess.shared.source(file),
          let audio = try? AVAudioFile(forReading: url), audio.length > 0 else { return nil }
    if request.cueStartMs != nil || request.cueEndMs != nil {
      guard let start = request.cueStartMs, let end = request.cueEndMs, start.isFinite,
            end.isFinite, start >= 0, end > start, start / 1000 < Double(audio.length) / audio.fileFormat.sampleRate
      else { return nil }
      self.segment = (start / 1000)..<(end / 1000)
    } else { self.segment = nil }
    self.id = request.id
    self.source = source
    self.url = url
    self.lease = lease
  }
}

/// 只在主队列修改槽位。预检和打开文件在后台执行，不阻塞正在播放的歌曲
final class GaplessPlayback {
  private let queue = DispatchQueue(label: "splayer.audio.prepare", qos: .userInitiated)
  private var preparing: String?
  private var waiting: (GaplessRequest, Invoke)?
  private(set) var slot: GaplessSlot?

  /// 交接请求保持挂起，直到渲染线程真正越过曲尾
  func handle(_ request: GaplessRequest, player: AudioPlayer?, current: URL?, segment: Range<Double>?, invoke: Invoke) {
    guard !request.id.isEmpty else { invoke.reject("缺少预读标识"); return }
    switch request.action {
    case "prepare":
      guard let player, slot?.transition == nil else { invoke.resolve(["ready": false]); return }
      cancel(player)
      preparing = request.id
      if request.mode == "automix", current?.isFileURL == false, player.rate == 1 {
        // 流式音源不额外下载整首歌，等十秒环形缓冲包含曲尾后直接取样。
        waiting = (request, invoke)
        prepareStreamTail(player)
      } else {
        prepare(request, player: player, current: current, segment: segment, invoke: invoke)
      }
    case "transition":
      guard let slot, let player, slot.id == request.id, slot.source == request.source,
            slot.transition == nil, let trackId = request.trackId, !trackId.isEmpty,
            (request.mode ?? "gapless") == (slot.mix.map { $0.automatic ? "automix" : "crossfade" } ?? "gapless"),
            let entry = player.enqueueContinuation(url: slot.url, segment: slot.segment, mix: slot.mix) else {
        if slot?.id == request.id, slot?.transition == nil { reject() }
        invoke.resolve(["committed": false]); return
      }
      slot.trackId = trackId
      slot.entry = entry
      slot.transition = invoke
    case "cancel":
      if preparing == request.id || slot?.id == request.id { cancel(player) }
      invoke.resolve()
    default: invoke.reject("未知的无缝接续操作")
    }
  }

  /// 由原生播放时钟唤醒挂起的流式分析，暂停或撤销时不会留下轮询任务。
  func prepareStreamTail(_ player: AudioPlayer) {
    guard let (request, invoke) = waiting, player.duration > 0, player.duration - player.progress <= 9.5 else { return }
    waiting = nil
    prepare(request, player: player, current: nil, segment: nil, invoke: invoke)
  }

  /// 解码和节拍分析都放在串行工作队列，主线程只决定是否仍可接纳结果。
  private func prepare(_ request: GaplessRequest, player: AudioPlayer, current: URL?,
                       segment: Range<Double>?, invoke: Invoke) {
    let speed = player.rate
    queue.async { [weak player] in
      let candidate = GaplessSlot(request)
      if let candidate, request.mode == "crossfade" || request.mode == "automix" {
        let tail = current == nil ? player?.decodedPCM(from: nil, frames: 44100 * 10) : nil
        candidate.mix = SongTransition.prepare(outgoing: current, incoming: candidate.url,
          automatic: request.mode == "automix", preference: request.preference ?? "standard", speed: speed,
          outgoingSegment: segment, incomingSegment: candidate.segment, streamTail: tail)
      }
      DispatchQueue.main.async { [weak player] in
        guard self.preparing == request.id, let player else { invoke.resolve(["ready": false]); return }
        self.preparing = nil
        guard let candidate,
              request.mode == nil || request.mode == "gapless" || candidate.mix != nil else {
          invoke.resolve(["ready": false]); return
        }
        self.slot = candidate
        var result: JSObject = ["ready": true]
        if let mix = candidate.mix, mix.automatic {
          result["autoMixStartMs"] = max(0, (player.duration - mix.duration) * 1000)
        }
        invoke.resolve(result)
      }
    }
  }

  /// 仅撤销尚未越过曲尾的请求，保留已交接结果供前端同步
  func cancel(_ player: AudioPlayer?, replacing: Bool = false) {
    preparing = nil
    waiting?.1.resolve(["ready": false])
    waiting = nil
    if let id = slot?.entry, let player, !player.cancelContinuation(id), !replacing { return }
    reject()
  }

  /// 预读失败或曲目被替换时仍交还前端普通切歌逻辑
  func reject() {
    let pending = slot?.transition
    slot = nil
    pending?.resolve(["committed": false])
  }

  /// 必须使用本次入队标识匹配，同一文件也可能连续播放两次
  func take(_ entry: AudioEntryId) -> GaplessSlot? {
    guard let slot, slot.entry == entry else { return nil }
    self.slot = nil
    return slot
  }
}
