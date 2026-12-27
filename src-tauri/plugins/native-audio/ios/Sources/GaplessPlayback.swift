import AudioStreaming
import AVFoundation
import DirectoryAccess
import Tauri

struct GaplessRequest: Decodable {
  let action: String
  let id: String
  let source: String?
  let trackId: String?
}

/// 预读槽位独占目录访问权，直到取消或实际成为正在播放的曲目
final class GaplessSlot {
  let id: String
  let source: String
  let url: URL
  let lease: DirectoryLease?
  var entry: AudioEntryId?
  var trackId: String?
  var transition: Invoke?
  var notified = false

  /// 只允许已落盘且可解码的本地、下载和缓存文件
  init?(_ request: GaplessRequest) {
    guard let source = request.source,
          let file = source.hasPrefix("/") ? URL(fileURLWithPath: source) : URL(string: source),
          file.isFileURL, let (url, lease) = try? DirectoryAccess.shared.source(file),
          let audio = try? AVAudioFile(forReading: url), audio.length > 0 else { return nil }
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
  private(set) var slot: GaplessSlot?

  /// 交接请求保持挂起，直到渲染线程真正越过曲尾
  func handle(_ request: GaplessRequest, player: AudioPlayer?, invoke: Invoke) {
    guard !request.id.isEmpty else { invoke.reject("缺少预读标识"); return }
    switch request.action {
    case "prepare":
      guard let player, slot?.transition == nil else { invoke.resolve(["ready": false]); return }
      cancel(player)
      preparing = request.id
      queue.async {
        let candidate = GaplessSlot(request)
        DispatchQueue.main.async { [weak player] in
          guard self.preparing == request.id, player != nil else {
            invoke.resolve(["ready": false]); return
          }
          self.preparing = nil
          self.slot = candidate
          invoke.resolve(["ready": candidate != nil])
        }
      }
    case "transition":
      guard let slot, let player, slot.id == request.id, slot.source == request.source,
            slot.transition == nil, let trackId = request.trackId, !trackId.isEmpty,
            let entry = player.enqueueContinuation(url: slot.url) else {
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

  /// 仅撤销尚未越过曲尾的请求，保留已交接结果供前端同步
  func cancel(_ player: AudioPlayer?, replacing: Bool = false) {
    preparing = nil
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
