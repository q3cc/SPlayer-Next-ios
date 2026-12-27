import AudioStreaming
import Foundation
import Tauri

struct VocalRequest: Decodable {
  let action: String
  let balance: Float?
  let enabled: Bool?
  let keep: Bool?
}

/// 主线程管理调节面板及安装任务，模型与实时混音各自独立
final class VocalBalance {
  private let worker = VocalWorker()
  var mixer: VocalMixer { worker.mixer }
  private weak var player: AudioPlayer?
  private var enabled = false
  private var keep = true
  private var balance: Float = 0
  private var component = VocalModel.installed ? "ready" : "missing"
  private var status = "idle"
  private var received = 0
  private var removing = false
  private var revision = 0
  private var installID = 0
  private var download: Task<Void, Never>?
  private let emit: (JSObject) -> Void

  /// 将低频状态事件转交给原生插件
  init(emit: @escaping (JSObject) -> Void) {
    self.emit = emit
    if component == "ready" { received = VocalGraph.size }
  }

  private var snapshot: JSObject {
    ["component": component, "status": status, "balance": balance, "received": received, "total": VocalGraph.size]
  }

  /// 启用、换曲和拖动进度后重新按当前解码位置开始，忽略过期回调
  private func restart(fade: Bool = false) {
    revision += 1
    let current = revision
    if let player, enabled, balance != 0, component == "ready" {
      status = "preparing"
      worker.start(player: player, balance: balance) { [weak self] value in
        guard let self, current == self.revision, self.status != value else { return }
        self.status = value
        self.emit(self.snapshot)
      }
    } else {
      status = "idle"
      worker.stop(release: true, fade: fade)
    }
    emit(snapshot)
  }

  /// 原生播放源更新后应用用户的跨曲偏向设置
  func attach(_ player: AudioPlayer?, changed: Bool) {
    // 无缝接续共用同一播放器，继续使用已经预热的下一曲首窗
    if changed, keep, player != nil, self.player === player, status != "error" { return }
    self.player = player
    guard balance != 0 else { return }
    if changed && !keep { balance = 0 }
    restart()
  }

  /// 系统内存告急时优先让音频继续播放
  func relieveMemory() {
    if balance != 0 { worker.relieveMemory() }
  }

  /// 读取与修改面板状态，所有命令均在主队列串行应用
  func handle(_ request: VocalRequest, invoke: Invoke) {
    switch request.action {
    case "getState":
      invoke.resolve(snapshot)
      return
    case "configure":
      guard let enabled = request.enabled, let keep = request.keep else {
        invoke.reject("缺少人声分离设置"); return
      }
      self.enabled = enabled
      if self.keep != keep {
        self.keep = keep
        worker.setKeep(keep)
      }
      if !enabled { cancelInstall() }
      if !enabled && balance != 0 {
        balance = 0
        restart(fade: true)
      }
    case "setBalance":
      guard enabled, !removing, component == "ready", let value = request.balance,
            value.isFinite, (-1...1).contains(value) else {
        invoke.reject("人声分离组件未就绪或参数无效"); return
      }
      let start = balance == 0 || value == 0 || status == "error"
      balance = value
      if start { restart(fade: value == 0) }
      else { mixer.set(value); emit(snapshot) }
    case "install":
      guard enabled else { invoke.reject("请先开启人声分离"); return }
      guard !removing else { invoke.reject("正在删除人声分离组件"); return }
      if component != "ready" && download == nil {
        install(invoke)
        return
      }
    case "cancelInstall":
      cancelInstall()
    case "remove":
      guard !removing else { invoke.resolve(); return }
      removing = true
      cancelInstall()
      balance = 0
      restart()
      worker.queue.async {
        let result = Result { try VocalModel.remove() }
        DispatchQueue.main.async {
          self.removing = false
          self.component = VocalModel.installed ? "ready" : "missing"
          self.received = self.component == "ready" ? VocalGraph.size : 0
          self.emit(self.snapshot)
          switch result {
          case .success: invoke.resolve()
          case .failure(let error): invoke.reject(error.localizedDescription)
          }
        }
      }
      return
    default:
      invoke.reject("未知人声分离操作")
      return
    }
    invoke.resolve()
  }

  /// 让迟到的进度事件和下载结果失效
  private func cancelInstall() {
    guard let download else { return }
    installID += 1
    download.cancel()
    self.download = nil
    received = 0
    component = "missing"
    emit(snapshot)
  }

  /// 只在用户主动安装时联网，校验通过后原子移动并排除 iCloud 备份
  private func install(_ invoke: Invoke) {
    installID += 1
    let id = installID
    component = "downloading"
    received = 0
    emit(snapshot)
    download = Task { @MainActor in
      defer { if self.installID == id { self.download = nil; self.emit(self.snapshot) } }
      do {
        let file = try await VocalDownload.fetch { [weak self] bytes in
          DispatchQueue.main.async {
            guard let self, self.installID == id, self.component == "downloading" else { return }
            self.received = bytes
            self.emit(self.snapshot)
          }
        }
        defer { try? FileManager.default.removeItem(at: file) }
        try Task.checkCancellation()
        var directory = VocalModel.directory
        let manager = FileManager.default
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        try directory.setResourceValues(attributes)
        if manager.fileExists(atPath: VocalModel.source.path) {
          _ = try manager.replaceItemAt(VocalModel.source, withItemAt: file)
        } else {
          try manager.moveItem(at: file, to: VocalModel.source)
        }
        self.component = "ready"
        self.received = VocalGraph.size
        invoke.resolve()
      } catch {
        if self.installID != id || Task.isCancelled { invoke.resolve(); return }
        self.component = "error"
        invoke.reject(error.localizedDescription)
      }
    }
  }
}
