import Foundation

/// 标识一次连续解码。跳转后即使来源相同也不能复用旧的分离结果
public struct PCMPosition: Equatable {
    public let stream: UUID
    public let frame: Int

    /// 以原始采样帧而非墙钟时间移动，变速时依旧逐帧对齐
    public func advanced(by delta: Int) -> PCMPosition {
        PCMPosition(stream: stream, frame: frame + delta)
    }
}

/// 工作线程获取的只读快照，格式为 44.1 kHz 交错双声道 Float32
public struct DecodedPCM {
    public let start: PCMPosition
    public let samples: [Float]
    public let isLast: Bool
}

/// 实时线程仅混合已就绪的数据，不在回调里等待推理
public protocol PCMProcessor: AnyObject {
    func mix(_ samples: UnsafeMutableBufferPointer<Float>, at position: PCMPosition)
}

extension AudioRendererContext {
    /// 在环形缓冲中定位当前曲，曲尾以后的下一曲 PCM 不参与本次推理
    func snapshot(entry: AudioEntry, from cursor: PCMPosition?, frames: Int) -> DecodedPCM? {
        guard frames > 0, frames <= Int(bufferContext.totalFrameCount), let data = audioBuffer.mData else {
            return nil
        }
        let bounds: (PCMPosition, Int, Bool, Int)? = lock.withLock {
            entry.lock.withLock {
                guard let origin = entry.pcmOrigin else { return nil }
                let played = max(0, consumed - origin)
                let first = cursor?.stream == entry.pcmStream ? max(played, cursor?.frame ?? 0) : played
                let available = entry.framesState.queued - first
                let eof = entry.framesState.lastFrameQueued >= 0
                guard !entry.discarded.value, available > 0, available >= frames || eof else { return nil }
                return (PCMPosition(stream: entry.pcmStream, frame: first), min(frames, available),
                        eof && available <= frames, origin + first)
            }
        }
        guard let (start, count, last, absolute) = bounds else { return nil }
        var samples = [Float](repeating: 0, count: count * 2)
        // 小块复制减少音频线程等待时间。读指针追上本次快照时直接废弃
        let copied = samples.withUnsafeMutableBufferPointer { output -> Bool in
            guard let base = output.baseAddress else { return false }
            var offset = 0
            while offset < count {
                let size: Int = lock.withLock {
                    let skip = absolute + offset - consumed
                    guard skip >= 0, skip + (count - offset) <= Int(bufferContext.frameUsedCount) else { return 0 }
                    let capacity = Int(bufferContext.totalFrameCount)
                    let index = (Int(bufferContext.frameStartIndex) + skip) % capacity
                    let size = min(8192, count - offset, capacity - index)
                    base.advanced(by: offset * 2).update(from: data.assumingMemoryBound(to: Float.self) + index * 2,
                                                       count: size * 2)
                    return size
                }
                guard size > 0 else { return false }
                offset += size
            }
            return true
        }
        guard copied, !entry.discarded.value, entry.lock.withLock(body: { entry.pcmStream == start.stream }) else { return nil }
        return DecodedPCM(start: start, samples: samples, isLast: last)
    }
}
