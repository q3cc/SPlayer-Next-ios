import AVFoundation
@testable import AudioStreaming
import CoreML
import Foundation

/// 老款设备、低电量、可用内存不足时不应无条件使用大窗口
func checkBudgets() {
  precondition(VocalWindow.select(memoryMB: 8192, availableMB: 300, lowPower: false) == nil)
  precondition(VocalWindow.select(memoryMB: 8192, availableMB: 420, lowPower: false) == 64)
  precondition(VocalWindow.select(memoryMB: 8192, availableMB: 1600, lowPower: true) == 64)
  for (memory, size) in [(2048, 64), (3072, 64), (4096, 96), (6144, 128), (8192, 192)] {
    precondition(VocalWindow.select(memoryMB: memory, availableMB: 1800, lowPower: false) == size)
  }
}

/// 在相同输入上检查伴奏、人声、原声、旧代丢弃以及跨曲首窗
func checkMixer() {
  let window = VocalWindow(steps: 64)
  let mixer = VocalMixer()
  let original = [Float](repeating: 0.75, count: 4096)

  /// 构造同一首内的恒定预测，检查首尾淡变之间的稳定值
  func fixture(_ value: Float) -> VocalSlice {
    let start = PCMPosition(stream: UUID(), frame: 0)
    let pcm = DecodedPCM(start: start, samples: original, isLast: true)
    return VocalSlice(pcm: pcm, predicted: Array(repeating: value, count: original.count),
                      window: window, previous: nil)
  }

  /// 验证两声道均按源采样位置混音，过期的数据不能影响原声
  func check(_ slice: VocalSlice, balance: Float, expected: Float) {
    var samples = original
    mixer.set(balance)
    samples.withUnsafeMutableBufferPointer { mixer.mix($0, at: slice.start) }
    precondition(samples[1200] == expected && samples[1201] == expected)
    precondition(abs(samples.last! - original.last!) < 0.003)
  }

  let current = fixture(0.25), next = fixture(0.5)
  mixer.publish(current, played: current.start)
  check(current, balance: 0, expected: 0.75)
  check(current, balance: 1, expected: 0.25)
  check(current, balance: -1, expected: 0.5)
  check(next, balance: 1, expected: 0.75)
  mixer.prime(next)
  check(next, balance: 1, expected: 0.5)
  mixer.setKeep(false)
  check(next, balance: -1, expected: 0.75)
  mixer.reset()
  check(current, balance: 1, expected: 0.75)
}

/// 以系统合成的单声道语音为参考，加入左右独立的固定干扰信号
func checkModel(source: URL, speech: URL, steps: Int) throws {
  let file = try AVAudioFile(forReading: speech)
  let window = VocalWindow(steps: steps)
  precondition(file.processingFormat.sampleRate == 44100 && file.length >= window.frames)
  let audio = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: UInt32(window.frames))!
  try file.read(into: audio)
  let clean = audio.floatChannelData![0]
  var input = [Float](repeating: 0, count: window.frames * 2)
  for i in 0..<window.frames {
    let t = Double(i) * (2 * .pi / 44100)
    input[i * 2] = clean[i] + Float(0.07 * sin(t * 460) + 0.04 * cos(t * 1781))
    input[i * 2 + 1] = clean[i] + Float(0.07 * cos(t * 320) + 0.04 * sin(t * 810))
  }
  let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mlmodel")
  defer { try? FileManager.default.removeItem(at: temp) }
  try VocalModel.export(source: source, to: temp, steps: steps)
  let compiled = try MLModel.compileModel(at: temp)
  defer { try? FileManager.default.removeItem(at: compiled) }
  let config = MLModelConfiguration()
  config.computeUnits = .cpuAndNeuralEngine
  let model = try MLModel(contentsOf: compiled, configuration: config)
  let separator = try VocalSeparator(model: model, steps: steps)
  let start = ProcessInfo.processInfo.systemUptime
  let predicted = try separator.predict(input)
  let elapsed = ProcessInfo.processInfo.systemUptime - start
  precondition(predicted.count == input.count)
  var before = 0.0, after = 0.0, voice = 0.0, predictedEnergy = 0.0, product = 0.0
  for i in input.indices {
    let reference = Double(clean[i / 2])
    let estimate = Double(predicted[i])
    before += pow(Double(input[i]) - reference, 2)
    after += pow(estimate - reference, 2)
    voice += reference * reference
    predictedEnergy += estimate * estimate
    product += reference * estimate
  }
  let correlation = product / sqrt(voice * predictedEnergy)
  let gain = 10 * log10(before / after)
  print(String(format: "%d 步，单窗 %.3f 秒，语音相关度 %.3f，信噪比提升 %.2f dB", steps, elapsed, correlation, gain))
  precondition(correlation > 0.9 && gain > 3)
}

checkBudgets()
checkMixer()
print("设备预算、原声、伴奏、人声、跨曲与撤销检查通过")
if CommandLine.arguments.count == 3 {
  for steps in [64, 96, 128, 192] {
    try autoreleasepool {
      try checkModel(source: URL(fileURLWithPath: CommandLine.arguments[1]),
                     speech: URL(fileURLWithPath: CommandLine.arguments[2]), steps: steps)
    }
  }
}
