import AVFoundation

/// 只分析曲尾和下一曲开头的有限窗口，避免随歌曲时长增长的内存开销。
struct RhythmWindow {
    static let hop = 441
    let levels: [Double]
    let attacks: [Double]
    let period: Int?
    let phase: Int
    let energy: Double
    let firstSound: Int

    /// 每 10ms 记录均方根和高频变化，利用瞬态自相关估计 75 到 167 BPM 的节拍。
    init(_ samples: [Float]) {
        let size = Self.hop * 2
        var levels: [Double] = []
        var onsets: [Double] = []
        var lastEnergy = 0.0
        var lastEdge = 0.0
        var last: Float = 0
        for start in stride(from: 0, through: samples.count - size, by: size) {
            var energy: Float = 0
            var edge: Float = 0
            for i in stride(from: start, to: start + size, by: 2) {
                let value = (samples[i] + samples[i + 1]) * 0.5
                energy += samples[i] * samples[i] + samples[i + 1] * samples[i + 1]
                edge += abs(value - last)
                last = value
            }
            let rms = sqrt(Double(energy) / Double(size))
            let brightness = Double(edge) / Double(Self.hop)
            levels.append(rms)
            onsets.append(max(0, rms - lastEnergy) + 0.7 * max(0, brightness - lastEdge))
            lastEnergy = rms
            lastEdge = brightness
        }
        self.levels = levels
        let level = levels.reduce(0) { $0 + $1 * $1 }
        energy = sqrt(level / Double(max(1, levels.count)))
        let threshold = max(0.001, energy * 0.1)
        firstSound = levels.firstIndex { $0 > threshold } ?? 0
        let mean = onsets.reduce(0, +) / Double(max(1, onsets.count))
        let peaks = onsets.map { max(0, $0 - mean * 1.4) }
        attacks = peaks
        var best = 0.0
        var beat = 0
        if peaks.count >= 250, energy.isFinite, energy > 0.001 {
            for lag in 36...80 {
                var score = 0.0
                var a = 0.0
                var b = 0.0
                for i in lag..<peaks.count {
                    let x = peaks[i]
                    let y = peaks[i - lag] + 0.45 * (peaks[i - lag + 1] + (i > lag ? peaks[i - lag - 1] : 0))
                    score += x * y
                    a += x * x
                    b += y * y
                }
                let confidence = score / max(1e-12, sqrt(a * b))
                if confidence > best {
                    best = confidence
                    beat = lag
                }
            }
        }
        var origin = 0
        if best >= 0.26 {
            var bins = [Double](repeating: 0, count: beat)
            for (index, value) in peaks.enumerated() { bins[index % beat] += value }
            origin = bins.indices.max(by: { bins[$0] < bins[$1] }) ?? 0
            let repeats = stride(from: origin, to: peaks.count, by: beat).filter { peaks[$0] > mean }.count
            if repeats < 3 { beat = 0 }
        } else {
            beat = 0
        }
        period = beat == 0 ? nil : beat
        phase = origin
    }

    /// 选择能让交接中点落在双方实测节拍上的组合，不改变歌曲音高。
    func overlap(with next: RhythmWindow, desired: Double) -> (skip: Int, frames: Int, ratio: Float)? {
        guard let a = period, let b = next.period, abs(a - b) <= max(1, min(a, b) / 23) else { return nil }
        let skip = min(150, max(0, next.firstSound - 8))
        var cost = Double.infinity
        var length = 0
        let target = desired * 100
        for outBeat in stride(from: phase, to: levels.count, by: a) {
            let tail = levels.count - outBeat
            guard tail >= 35, Double(tail) < target, attacks[outBeat] > 0 else { continue }
            for inBeat in stride(from: next.phase, to: next.levels.count, by: b) {
                let intro = inBeat - skip
                let total = tail + intro
                guard intro >= 35, next.attacks[inBeat] > 0, total + skip < next.levels.count,
                    Double(total) >= target * 0.6, Double(total) <= target * 1.12
                else { continue }
                let score = abs(Double(total) - target) + 0.45 * Double(abs(tail - intro))
                if score < cost {
                    cost = score
                    length = total
                }
            }
        }
        guard length > 0 else { return nil }
        let tailEnergy = levels.suffix(length).reduce(0) { $0 + $1 * $1 }
        let headEnergy = next.levels.dropFirst(skip).prefix(length).reduce(0) { $0 + $1 * $1 }
        guard tailEnergy > 1e-6, headEnergy > 1e-6 else { return nil }
        let ratio = Float(min(1.5, max(0.67, sqrt(tailEnergy / headEnergy))))
        return (skip * Self.hop, length * Self.hop, ratio)
    }
}

/// 后台准备下一曲的混音片段，渲染线程只对已解码样本做逐帧混合。
public final class SongTransition {
    static let rate = 44100.0
    private static let format = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: rate,
        channels: 2, interleaved: true)!
    public let automatic: Bool
    public var duration: Double { Double(samples.count / 2) / Self.rate }
    let resumeAt: Double
    let samples: [Float]
    private let ratio: Float
    private var lowOut = SIMD2<Float>.zero
    private var lowIn = SIMD2<Float>.zero
    // 仅交接一次。沿用解码器在预读末尾的位置，避免 AAC 再次 seek 引入静音或重复帧。
    var reader: LocalPCMReader?

    /// 记录实际消耗的引子和重叠帧，供下一首接手时定位。
    init(samples: [Float], skip: Int, automatic: Bool, ratio: Float, reader: LocalPCMReader? = nil) {
        self.samples = samples
        self.resumeAt = Double(skip + samples.count / 2) / Self.rate
        self.automatic = automatic
        self.ratio = ratio
        self.reader = reader
    }

    /// 通过与播放器相同的解码器和采样率读取窗口，不涉及音频设备。
    private static func read(_ source: LocalPCMReader, frames: Int) -> [Float]? {
        guard frames > 0 else { return nil }
        var samples = [Float](repeating: 0, count: frames * 2)
        let count = samples.withUnsafeMutableBytes { raw -> Int in
            guard let base = raw.baseAddress else { return 0 }
            var offset = 0
            while offset < frames {
                var amount = UInt32(min(8192, frames - offset))
                var buffers = AudioBufferList(
                    mNumberBuffers: 1,
                    mBuffers: AudioBuffer(
                        mNumberChannels: 2, mDataByteSize: amount * 8, mData: base.advanced(by: offset * 8)))
                guard source.read(&amount, &buffers) == noErr, amount > 0 else { break }
                offset += Int(amount)
            }
            return offset
        }
        guard count > 0 else { return nil }
        if count < frames { samples.removeLast((frames - count) * 2) }
        return samples
    }

    /// 本地文件只解码末尾十二秒，网络流复用播放器已解码且已到达曲尾的缓冲。
    private static func outgoingSamples(_ url: URL?, segment: Range<Double>?, stream: DecodedPCM?) -> [Float]? {
        if let stream, stream.isLast { return stream.samples }
        guard let url, url.isFileURL,
            let tail = LocalPCMReader(url: url, output: format.streamDescription.pointee, segment: segment),
            tail.seek(to: max(0, Double(tail.length) / tail.format.mSampleRate - 12)) != nil
        else { return nil }
        return read(tail, frames: Int(12 * rate))
    }

    /// 失败时保留普通交叉过渡方案，是否允许回退由上层设置决定。
    public static func prepare(
        outgoing: URL?, incoming: URL, automatic: Bool,
        preference: String, speed: Float,
        outgoingSegment: Range<Double>? = nil, incomingSegment: Range<Double>? = nil,
        streamTail: DecodedPCM? = nil
    ) -> SongTransition? {
        let format = Self.format.streamDescription.pointee
        let requested = preference == "conservative" ? 2.5 : preference == "eager" ? 6.0 : 4.0
        guard let reader = LocalPCMReader(url: incoming, output: format, segment: incomingSegment) else {
            return nil
        }
        let available = Double(reader.length) / reader.format.mSampleRate
        let desired = min(requested * Double(speed), available * 0.42, 7)
        guard desired >= 0.6 else { return nil }
        var frames = Int(desired * rate)
        var skip = 0
        var ratio: Float = 1
        var aligned = false
        if automatic, speed == 1,
            let outData = outgoingSamples(outgoing, segment: outgoingSegment, stream: streamTail),
            let head = LocalPCMReader(url: incoming, output: format, segment: incomingSegment),
            let inData = read(head, frames: Int(12 * rate)),
            let plan = RhythmWindow(outData).overlap(with: RhythmWindow(inData), desired: desired),
            Double(plan.frames + plan.skip) < available * rate - rate / 2
        {
            aligned = true
            frames = plan.frames
            skip = plan.skip
            ratio = plan.ratio
        }
        if skip > 0, read(reader, frames: skip)?.count != skip * 2 { return nil }
        guard let samples = read(reader, frames: frames), samples.count == frames * 2 else { return nil }
        return SongTransition(samples: samples, skip: skip, automatic: aligned, ratio: ratio, reader: reader)
    }

    /// 根据渲染线程实际剩余帧数定位。跳转和暂停不会使混音跟随墙钟推进。
    func mix(_ output: UnsafeMutableBufferPointer<Float>, remaining: Int) {
        let total = samples.count / 2
        guard total > 1, remaining > 0, remaining - output.count / 2 < total else { return }
        let start = max(0, remaining - total)
        let end = min(output.count / 2, remaining)
        guard end > start else { return }
        let step = 1 / Float(total - 1)
        for i in start..<end {
            let j = total - remaining + i
            let t = min(1, Float(j) * step)
            let left = SIMD2(output[2 * i], output[2 * i + 1])
            let right = SIMD2(samples[2 * j], samples[2 * j + 1])
            let gain = SIMD2(cosf(t * .pi / 2), sinf(t * .pi / 2))
            var mixed = left * gain.x + right * gain.y
            if automatic {
                // 低频在中拍附近较快交接，抑制两组低鼓相叠；两端恢复原声。
                lowOut += (left - lowOut) * 0.024
                lowIn += (right - lowIn) * 0.024
                let bass = min(1, max(0, (t - 0.4) * 5))
                let weighted = 1 + (ratio - 1) * 4 * t * (1 - t)
                let high = (left - lowOut) * gain.x + (right - lowIn) * (weighted * gain.y)
                mixed = high + lowOut * (1 - bass) + lowIn * (bass * weighted)
            }
            output[i * 2] = min(1, max(-1, mixed.x))
            output[i * 2 + 1] = min(1, max(-1, mixed.y))
        }
    }
}
