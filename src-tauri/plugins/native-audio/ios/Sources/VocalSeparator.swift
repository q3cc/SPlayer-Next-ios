import Accelerate
import CoreML
import Foundation

/// 每片均保留左右上下文，步长与模型的五次二倍下采样对齐
struct VocalWindow {
  let steps: Int
  let segment: Int
  let context: Int
  let blend: Int
  var frames: Int { segment + context * 2 + blend }

  /// 按物理内存、运行余量及低电量模式选取静态输入大小，不依赖机型白名单
  static func select(memoryMB: Int, availableMB: Int, lowPower: Bool) -> Int? {
    guard availableMB >= 350 else { return nil }
    if memoryMB < 3500 || availableMB < 480 || lowPower { return 64 }
    if memoryMB < 5500 || availableMB < 700 { return 96 }
    if memoryMB < 7000 || availableMB < 1000 { return 128 }
    return 192
  }

  /// 采样率为 44.1 kHz，末端预留零填充和窗口拼接区
  init(steps: Int) {
    self.steps = steps
    segment = (steps == 64 ? 32 : steps == 192 ? 128 : 64) * 1024
    context = (steps <= 96 ? 9 : 23) * 1024
    blend = (steps <= 96 ? 4 : 8) * 1024
  }
}

/// 独占一个串行工作队列，跨分片复用 DFT 计划、窗函数及频谱缓冲
final class VocalSeparator {
  private static let fft = 6144
  private static let bins = 2048
  private static let pad = 7168
  private let forward: vDSP_DFT_Setup
  private let inverse: vDSP_DFT_Setup
  private let model: MLModel
  private let input: MLMultiArray
  private let provider: MLDictionaryFeatureProvider
  private let hann: [Float]
  private var real = [Float](repeating: 0, count: fft)
  private var imag = [Float](repeating: 0, count: fft)
  private var re = [Float](repeating: 0, count: fft)
  private var im = [Float](repeating: 0, count: fft)
  let window: VocalWindow

  /// 创建固定大小的双声道实部与虚部频谱
  init(model: MLModel, steps: Int) throws {
    self.model = model
    window = VocalWindow(steps: steps)
    input = try MLMultiArray(shape: [1, 4, 2048, NSNumber(value: steps)], dataType: .float32)
    provider = try MLDictionaryFeatureProvider(dictionary: ["input": input])
    hann = (0..<Self.fft).map { Float(0.5 - 0.5 * cos(2 * .pi * Double($0) / Double(Self.fft))) }
    guard let forward = vDSP_DFT_zop_CreateSetup(nil, vDSP_Length(Self.fft), .FORWARD) else {
      throw VocalModelError.invalidSpectrum
    }
    guard let inverse = vDSP_DFT_zop_CreateSetup(nil, vDSP_Length(Self.fft), .INVERSE) else {
      vDSP_DFT_DestroySetup(forward)
      throw VocalModelError.invalidSpectrum
    }
    self.forward = forward
    self.inverse = inverse
  }

  deinit {
    vDSP_DFT_DestroySetup(forward)
    vDSP_DFT_DestroySetup(inverse)
  }

  /// 将解码后的交错立体声转换为与桌面端相同的周期 Hann 窗频谱
  private func analyze(_ samples: [Float]) {
    let steps = window.steps
    let plane = Self.bins * steps
    let spectrum = input.dataPointer.assumingMemoryBound(to: Float.self)
    for channel in 0..<2 {
      for t in 0..<steps {
        let start = t * 1024 - Self.pad
        for i in 0..<Self.fft {
          let frame = start + i
          real[i] = frame >= 0 && frame < samples.count / 2 ? samples[frame * 2 + channel] * hann[i] : 0
          imag[i] = 0
        }
        vDSP_DFT_Execute(forward, real, imag, &re, &im)
        let base = channel * 2 * plane + t
        for k in 0..<Self.bins {
          spectrum[base + k * steps] = re[k]
          spectrum[base + k * steps + plane] = im[k]
        }
      }
    }
  }

  /// 补全共轭频谱、逆变换和重叠相加，保留与原音逐帧对齐的双声道人声
  private func synthesize(_ output: MLMultiArray, count: Int) throws -> [Float] {
    guard output.dataType == .float32, output.shape == input.shape else {
      throw VocalModelError.invalidSpectrum
    }
    let strides = output.strides.map(\.intValue)
    let spectrum = output.dataPointer.assumingMemoryBound(to: Float.self)
    var vocals = [Float](repeating: 0, count: count)
    // 六倍重叠的 Hann 窗平方和为 2.25，1.035 为 UVR 模型补偿
    let gain: Float = 1.035 / Float(Self.fft) / 2.25
    for channel in 0..<2 {
      for t in 0..<window.steps {
        let base = channel * 2 * strides[1] + t * strides[3]
        for k in 0..<Self.bins {
          let index = base + k * strides[2]
          let r = spectrum[index], i = spectrum[index + strides[1]]
          guard r.isFinite, i.isFinite else { throw VocalModelError.invalidSpectrum }
          re[k] = r
          im[k] = i
          if k > 0 {
            re[Self.fft - k] = r
            im[Self.fft - k] = -i
          }
        }
        for k in Self.bins...(Self.fft - Self.bins) { re[k] = 0; im[k] = 0 }
        vDSP_DFT_Execute(inverse, re, im, &real, &imag)
        let start = t * 1024 - Self.pad
        let first = max(0, -start), end = min(Self.fft, count / 2 - start)
        if end > first {
          for i in first..<end {
            vocals[(start + i) * 2 + channel] += real[i] * hann[i] * gain
          }
        }
      }
    }
    return vocals
  }

  /// 单次预测，长度不足时仅补零，不改变源音频时间轴
  func predict(_ samples: [Float]) throws -> [Float] {
    guard !samples.isEmpty, samples.count % 2 == 0, samples.count <= window.frames * 2 else {
      throw VocalModelError.invalidSpectrum
    }
    analyze(samples)
    guard let output = try model.prediction(from: provider).featureValue(for: "output")?.multiArrayValue else {
      throw VocalModelError.invalidSpectrum
    }
    return try synthesize(output, count: samples.count)
  }
}
