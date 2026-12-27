import AudioStreaming
import Foundation

/// 工作队列裁剪上下文，拼接相邻窗口的预测结果
struct VocalSlice {
  let start: PCMPosition
  let samples: [Float]
  let tail: [Float]
  var end: PCMPosition { start.advanced(by: samples.count / 2) }

  /// 只有连续、同代的预测才可重叠，首窗和拖动后的首窗从当前可用位置开始
  init(pcm: DecodedPCM, predicted: [Float], window: VocalWindow, previous: VocalSlice?) {
    let offset = previous?.end == pcm.start.advanced(by: window.context) ? window.context : 0
    start = pcm.start.advanced(by: offset)
    let limit = pcm.isLast ? predicted.count : (offset + window.segment) * 2
    var section = Array(predicted[(offset * 2)..<limit])
    if let previous, previous.end == start {
      let frames = min(previous.tail.count, section.count) / 2
      for frame in 0..<frames {
        let gain = Float(frame + 1) / Float(frames)
        for i in (frame * 2)...(frame * 2 + 1) {
          section[i] = previous.tail[i] + (section[i] - previous.tail[i]) * gain
        }
      }
    }
    samples = section
    tail = Array(predicted[limit..<min(limit + window.blend * 2, predicted.count)])
  }
}

/// 只在工作线程更换分片。渲染线程遇到锁竞争或欠载时保持原声
final class VocalMixer: PCMProcessor {
  private let lock = NSLock()
  private var slices: [VocalSlice] = []
  private var primedStream: UUID?
  private var keep = true
  private var target: Float = 0
  private var gain: Float = 0
  private static let ramp = 441

  /// 更新偏向，不重启推理
  func set(_ balance: Float) {
    lock.withLock { target = balance }
  }

  /// 切换、跳转或停用时释放旧代缓存
  func reset() {
    lock.withLock {
      slices.removeAll()
      primedStream = nil
      gain = 0
    }
  }

  /// 关闭跨曲保留时立即丢弃预热结果，即使当前还有推理在执行
  func setKeep(_ enabled: Bool) {
    lock.withLock {
      keep = enabled
      if !enabled, let primedStream {
        slices.removeAll { $0.start.stream == primedStream }
        self.primedStream = nil
      }
    }
  }

  /// 最多缓存下一曲的一个首窗，曲目取消后同 URL 的新请求也有独立标识
  func prime(_ slice: VocalSlice) {
    lock.withLock {
      guard keep else { return }
      if let primedStream { slices.removeAll { $0.start.stream == primedStream } }
      primedStream = slice.start.stream
      slices.append(slice)
    }
  }

  /// 淘汰已播放部分，额外的数量上限防止异常时钟导致无界增长
  func publish(_ slice: VocalSlice, played: PCMPosition) {
    lock.withLock {
      primedStream = nil
      slices.removeAll { $0.start.stream != played.stream || $0.end.frame <= played.frame }
      if slices.count >= 8 { slices.removeFirst() }
      slices.append(slice)
    }
  }

  /// 混合实时原声与同相位人声，人声负偏移得到伴奏，首尾和调节都做短淡变
  func mix(_ samples: UnsafeMutableBufferPointer<Float>, at position: PCMPosition) {
    guard lock.try() else { return }
    defer { lock.unlock() }
    guard !slices.isEmpty, target != 0 || gain != 0 else { return }
    let end = position.frame + samples.count / 2
    let step = 1 / Float(Self.ramp)
    var cursor = position.frame
    for index in slices.indices {
      let slice = slices[index]
      guard slice.start.stream == position.stream else { continue }
      let first = max(cursor, slice.start.frame), last = min(end, slice.end.frame)
      guard last > first else { continue }
      if first > cursor { gain = 0 }
      let connected = index + 1 < slices.count && slices[index + 1].start == slice.end
      let boundary = slice.end.frame
      for frame in first..<last {
        let limit = connected ? 1 : min(1, Float(boundary - frame) * step)
        let desired = min(limit, max(-limit, target))
        gain += max(-step, min(step, desired - gain))
        let i = (frame - position.frame) * 2, j = (frame - slice.start.frame) * 2
        for ch in 0..<2 {
          let original = samples[i + ch], vocal = slice.samples[j + ch]
          let delta = gain > 0 ? vocal - original : vocal
          samples[i + ch] = original + gain * delta
        }
      }
      cursor = last
      if cursor == end { break }
    }
    if cursor < end { gain = 0 }
  }
}
