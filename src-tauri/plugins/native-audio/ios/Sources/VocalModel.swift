import Accelerate
import CoreML
import CryptoKit
import Foundation

enum VocalModelError: Error {
  case invalidModel, invalidSpectrum
}

/// 仅保存已验证的原版权重，编译缓存可随系统清理后重建
enum VocalModel {
  static let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("SPlayer/VocalBalance", isDirectory: true)
  static let source = directory.appendingPathComponent("UVR_MDXNET_9482.onnx")
  static let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("SPlayer/VocalBalance", isDirectory: true)

  /// 仅查询文件长度，实际安装或编译前再校验完整摘要
  static var installed: Bool {
    (try? source.resourceValues(forKeys: [.fileSizeKey]).fileSize) == VocalGraph.size
  }

  /// 图索引只匹配固定版本，拒绝截断、替换或其他版本的 ONNX
  static func verified(_ url: URL) throws -> Data {
    guard try url.resourceValues(forKeys: [.fileSizeKey]).fileSize == VocalGraph.size else {
      throw VocalModelError.invalidModel
    }
    let data = try Data(contentsOf: url, options: .mappedIfSafe)
    guard SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined() == VocalGraph.sha256
    else { throw VocalModelError.invalidModel }
    return data
  }

  /// 按张量流式导出 Core ML，避免在低内存设备上同时持有两份完整模型
  static func export(source: URL, to target: URL, steps: Int) throws {
    let weights = try verified(source)
    guard let header = VocalGraph.headers[steps], let first = Data(base64Encoded: header),
          let last = Data(base64Encoded: VocalGraph.tail) else { throw VocalModelError.invalidModel }
    try first.write(to: target)
    let file = try FileHandle(forWritingTo: target)
    defer { try? file.close() }
    try file.seekToEnd()
    for (prefix, offset, count, rows) in VocalGraph.tensors {
      guard let data = Data(base64Encoded: prefix), offset >= 0, offset + count <= weights.count else {
        throw VocalModelError.invalidModel
      }
      try file.write(contentsOf: data)
      let bytes = weights[offset..<(offset + count)]
      if rows == 0 {
        try file.write(contentsOf: bytes)
      } else {
        // ONNX 初始值可能非对齐，复制到对齐内存后按 Core ML 的列顺序转置
        let size = count / MemoryLayout<Float>.size
        guard size % rows == 0 else { throw VocalModelError.invalidModel }
        var input = [Float](repeating: 0, count: size)
        _ = input.withUnsafeMutableBytes { bytes.copyBytes(to: $0) }
        var output = [Float](repeating: 0, count: size)
        vDSP_mtrans(input, 1, &output, 1, vDSP_Length(size / rows), vDSP_Length(rows))
        try output.withUnsafeBytes { try file.write(contentsOf: $0) }
      }
    }
    try file.write(contentsOf: last)
  }

  /// 只在分离工作队列上创建模型，后台播放也能使用 CPU 和神经网络引擎
  static func load(steps: Int) throws -> MLModel {
    let manager = FileManager.default
    let compiled = cache.appendingPathComponent("mdx-9482-v1-\(steps).mlmodelc")
    let config = MLModelConfiguration()
    config.computeUnits = .cpuAndNeuralEngine
    if manager.fileExists(atPath: compiled.path),
       let model = try? MLModel(contentsOf: compiled, configuration: config) { return model }
    try manager.createDirectory(at: cache, withIntermediateDirectories: true)
    let temp = cache.appendingPathComponent(UUID().uuidString + ".mlmodel")
    defer { try? manager.removeItem(at: temp) }
    try export(source: source, to: temp, steps: steps)
    let built = try MLModel.compileModel(at: temp)
    defer { try? manager.removeItem(at: built) }
    if manager.fileExists(atPath: compiled.path) { try manager.removeItem(at: compiled) }
    try manager.moveItem(at: built, to: compiled)
    return try MLModel(contentsOf: compiled, configuration: config)
  }

  /// 清除磁盘上的编译产物与用户已下载的权重
  static func remove() throws {
    for url in [cache, directory] where FileManager.default.fileExists(atPath: url.path) {
      try FileManager.default.removeItem(at: url)
    }
  }
}
