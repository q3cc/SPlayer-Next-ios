import Foundation

/// 与桌面端固定到同一模型和摘要。只下载权重，不下载或执行任何运行库
final class VocalDownload: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
  private let progress: (Int) -> Void
  private var lastUpdate: TimeInterval = 0
  private var result: Result<URL, Error>?
  private var completion: CheckedContinuation<URL, Error>?
  private let callbacks = OperationQueue()

  /// 由 URLSession 的串行代理队列汇报进度
  init(progress: @escaping (Int) -> Void) {
    self.progress = progress
  }

  /// 限制响应大小与事件频率，防止错误的镜像耗尽磁盘
  func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                  didWriteData bytesWritten: Int64, totalBytesWritten: Int64,
                  totalBytesExpectedToWrite: Int64) {
    if totalBytesWritten > VocalGraph.size || totalBytesExpectedToWrite > VocalGraph.size {
      downloadTask.cancel()
      return
    }
    let now = ProcessInfo.processInfo.systemUptime
    if now - lastUpdate > 0.25 || totalBytesWritten == VocalGraph.size {
      lastUpdate = now
      progress(Int(totalBytesWritten))
    }
  }

  /// 在代理回调返回前保留已校验的临时文件，失败的下载交给 URLSession 清理
  func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                  didFinishDownloadingTo location: URL) {
    result = Result {
      guard (downloadTask.response as? HTTPURLResponse)?.statusCode == 200 else {
        throw VocalModelError.invalidModel
      }
      _ = try VocalModel.verified(location)
      let saved = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      try FileManager.default.moveItem(at: location, to: saved)
      return saved
    }
  }

  /// 无论成功、失败或取消，只在任务结束时恢复一次等待者
  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    completion?.resume(with: result ?? .failure(error ?? VocalModelError.invalidModel))
    completion = nil
  }

  /// 显式使用下载代理，保证不同 iOS 版本均能收到进度和取消回调
  private func download(_ url: URL) async throws -> URL {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 40
    config.timeoutIntervalForResource = 120
    callbacks.maxConcurrentOperationCount = 1
    let session = URLSession(configuration: config, delegate: self, delegateQueue: callbacks)
    defer { session.finishTasksAndInvalidate() }
    // 先建立任务再注册取消回调，避免取消与创建任务同时发生
    callbacks.isSuspended = true
    let task = session.downloadTask(with: url)
    return try await withTaskCancellationHandler(operation: {
      try await withCheckedThrowingContinuation { continuation in
        self.completion = continuation
        task.resume()
        callbacks.isSuspended = false
      }
    }, onCancel: { task.cancel() })
  }

  /// 逐一尝试受信任的镜像，取消后不再切换下载地址
  static func fetch(progress: @escaping (Int) -> Void) async throws -> URL {
    let path = "nomadkaraoke/public_uvr_models/resolve/f47f33a33c05035e6829432e3063c2e37a99263f/UVR_MDXNET_9482.onnx"
    let locations = [
      "https://huggingface.co/" + path,
      "https://hf-mirror.com/" + path,
      "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR_MDXNET_9482.onnx"
    ]
    for location in locations {
      try Task.checkCancellation()
      guard let url = URL(string: location) else { continue }
      do {
        return try await VocalDownload(progress: progress).download(url)
      } catch {
        try Task.checkCancellation()
        progress(0)
      }
    }
    throw VocalModelError.invalidModel
  }
}
