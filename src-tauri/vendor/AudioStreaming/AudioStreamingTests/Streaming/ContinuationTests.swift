import AVFoundation
import XCTest
@testable import AudioStreaming

/// 离线驱动渲染回调，不需要音频设备或网络
final class ContinuationTests: XCTestCase {
    private let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 44100,
                                       channels: 2, interleaved: true)!

    private final class Probe: PCMProcessor {
        var positions: [PCMPosition] = []
        var frames: [Int] = []

        /// 记录每段实际交给混音器的解码代次和长度
        func mix(_ samples: UnsafeMutableBufferPointer<Float>, at position: PCMPosition) {
            positions.append(position)
            frames.append(samples.count / 2)
        }
    }

    /// 两个连续队列项可以使用同一 URL，必须依靠唯一标识区分
    private func entry() -> AudioEntry {
        let file = FileAudioSource(url: URL(fileURLWithPath: "/fixture.wav"),
                                   underlyingQueue: DispatchQueue(label: "fixture"))
        return AudioEntry(source: file, entryId: AudioEntryId(id: "same"), outputAudioFormat: format)
    }

    /// 尾部三帧与下一首的五帧横跨环形缓冲边界，单次渲染必须先后完整输出
    func testContinuousRenderAcrossRingBoundary() throws {
        let renderer = AudioRendererContext(configuration: .default, outputAudioFormat: format)
        defer { renderer.clean() }
        let player = AudioPlayerContext()
        let probe = Probe()
        renderer.pcmProcessor = probe
        let processor = AudioPlayerRenderProcessor(playerContext: player, rendererContext: renderer,
                                                   outputAudioFormat: format.streamDescription.pointee)
        let first = entry(), next = entry()
        XCTAssertNotEqual(first.id, next.id)
        first.framesState.queued = 3
        first.framesState.lastFrameQueued = 3
        first.pcmOrigin = 0
        next.framesState.queued = 5
        next.framesState.lastFrameQueued = 5
        next.pcmOrigin = 3
        player.audioPlayingEntry = first
        player.setInternalState(to: .playing)
        var finished: [AudioEntryId] = []
        processor.audioFinishedPlaying = { item in
            if let item { finished.append(item.id) }
            player.audioPlayingEntry = item === first ? next : nil
        }
        let capacity = Int(renderer.bufferContext.totalFrameCount)
        renderer.bufferContext.frameStartIndex = UInt32(capacity - 4)
        renderer.bufferContext.frameUsedCount = 8
        let signal = (0..<16).map { Float($0 + 1) / 32 }
        let pointer = try XCTUnwrap(renderer.audioBuffer.mData).assumingMemoryBound(to: Float.self)
        for i in signal.indices { pointer[(capacity * 2 - 8 + i) % (capacity * 2)] = signal[i] }
        let lookahead = try XCTUnwrap(renderer.snapshot(entry: first, from: nil, frames: 16))
        XCTAssertEqual(lookahead.samples, Array(signal.prefix(6)))
        XCTAssertTrue(lookahead.isLast)
        let preview = try XCTUnwrap(renderer.snapshot(entry: next, from: nil, frames: 16))
        XCTAssertEqual(preview.start.frame, 0)
        XCTAssertEqual(preview.samples, Array(signal.suffix(10)))
        XCTAssertNotEqual(lookahead.start.stream, preview.start.stream)
        var output = [Float](repeating: -1, count: 16)
        output.withUnsafeMutableBytes { bytes in
            renderer.inOutAudioBufferList[0].mBuffers.mData = bytes.baseAddress
            _ = processor.inRender(inNumberFrames: 6)
        }
        XCTAssertEqual(Array(output.prefix(12)), Array(signal.prefix(12)))
        XCTAssertEqual(first.framesState.played, 3)
        XCTAssertEqual(next.framesState.played, 3)
        XCTAssertEqual(finished, [first.id])
        XCTAssertEqual(renderer.bufferContext.frameUsedCount, 2)
        let rest = try XCTUnwrap(renderer.snapshot(entry: next, from: lookahead.start, frames: 16))
        XCTAssertEqual(rest.start.frame, 3)
        XCTAssertEqual(rest.samples, Array(signal.suffix(4)))
        output.withUnsafeMutableBytes { bytes in
            renderer.inOutAudioBufferList[0].mBuffers.mData = bytes.baseAddress
            _ = processor.inRender(inNumberFrames: 2)
        }
        XCTAssertEqual(Array(output.prefix(4)), Array(signal.suffix(4)))
        XCTAssertEqual(finished, [first.id, next.id])
        XCTAssertEqual(renderer.consumed, 8)
        XCTAssertEqual(probe.frames, [3, 3, 2])
        XCTAssertEqual(probe.positions, [lookahead.start, preview.start, preview.start.advanced(by: 3)])
    }

    /// 构造恰好两秒的测试信号，关闭文件后让系统写出压缩包表
    private func writeFixture(_ url: URL, formatID: AudioFormatID, rate: Double) throws {
        var settings: [String: Any] = [
            AVFormatIDKey: formatID, AVSampleRateKey: rate, AVNumberOfChannelsKey: 2
        ]
        if formatID == kAudioFormatFLAC { settings[AVEncoderBitDepthHintKey] = 16 }
        if formatID == kAudioFormatLinearPCM { settings[AVLinearPCMBitDepthKey] = 16 }
        let file = try AVAudioFile(forWriting: url, settings: settings)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: UInt32(rate)))
        buffer.frameLength = buffer.frameCapacity
        let channels = try XCTUnwrap(buffer.floatChannelData)
        for i in 0..<Int(rate) {
            channels[0][i] = Float(i % 20) / 256
            channels[1][i] = -channels[0][i]
        }
        try file.write(from: buffer)
        try file.write(from: buffer)
    }

    /// 用真实系统解码器验证 AAC 包表、FLAC 尾帧和采样率转换
    private func checkFile(_ ext: String, _ formatID: AudioFormatID, rate: Double, seek: Bool = false,
                           stream: Bool = false, segment: Range<Double>? = nil) throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + "." + ext)
        defer { try? FileManager.default.removeItem(at: url) }
        try writeFixture(url, formatID: formatID, rate: rate)
        let player = AudioPlayerContext()
        let renderer = AudioRendererContext(configuration: .default, outputAudioFormat: format)
        defer { renderer.clean() }
        let decoder = AudioFileStreamProcessor(playerContext: player, rendererContext: renderer,
                                               outputAudioFormat: format.streamDescription.pointee)
        let source = FileAudioSource(url: url, underlyingQueue: DispatchQueue(label: "test.local"))
        let current = AudioEntry(source: source, entryId: AudioEntryId(id: url.path), outputAudioFormat: format)
        current.segment = segment
        player.audioPlayingEntry = current
        player.audioReadingEntry = current
        player.setInternalState(to: .playing)
        if stream {
            let data = try Data(contentsOf: url)
            XCTAssertEqual(decoder.openFileStream(with: source.audioFileHint), noErr)
            for start in stride(from: 0, to: data.count, by: 3103) {
                let part = data.subdata(in: start..<min(start + 3103, data.count))
                XCTAssertEqual(decoder.parseFileStreamBytes(data: part), noErr)
            }
            decoder.finishDecoding(current)
            XCTAssertEqual(current.framesState.queued, 88200)
            XCTAssertEqual(current.duration(), 2, accuracy: 0.0001)
            return
        }
        XCTAssertTrue(decoder.openLocalFile(current))
        let duration = segment.map { $0.upperBound - $0.lowerBound } ?? 2
        XCTAssertEqual(current.duration(), duration, accuracy: 0.0001)
        if seek {
            current.seekRequest.time = 1
            decoder.processSeek()
            XCTAssertEqual(current.progress, 1, accuracy: 0.0001)
        }
        player.setInternalState(to: .paused)
        XCTAssertFalse(decoder.readLocalFile(current))
        XCTAssertEqual(current.framesState.queued, 0)
        player.setInternalState(to: .playing)
        XCTAssertTrue(decoder.readLocalFile(current))
        XCTAssertEqual(current.framesState.queued, Int((duration - (seek ? 1 : 0)) * 44100))
        XCTAssertEqual(Int(renderer.bufferContext.frameUsedCount), current.framesState.queued)
    }

    /// 模拟网络分包，EOF 后保留最后的有效音频并去掉有包表的编码填充
    func testCueSegmentLimitsOutputAndUsesRelativeSeek() throws {
        try checkFile("wav", kAudioFormatLinearPCM, rate: 48000, segment: 0.25 ..< 1.75)
        try checkFile("flac", kAudioFormatFLAC, rate: 44100, seek: true, segment: 0.25 ..< 1.75)
    }

    func testStreamingFLACAndAAC() throws {
        try checkFile("flac", kAudioFormatFLAC, rate: 44100, stream: true)
        try checkFile("m4a", kAudioFormatMPEG4AAC, rate: 44100, stream: true)
    }

    /// AAC 转码附带的前后填充不应成为额外的静音
    func testAACPacketTable() throws {
        try checkFile("m4a", kAudioFormatMPEG4AAC, rate: 44100, seek: false)
    }

    /// FLAC 最后的不完整压缩块及跳转后的帧数都要完整保留
    func testFLACTailAndSeek() throws {
        try checkFile("flac", kAudioFormatFLAC, rate: 44100, seek: false)
        try checkFile("flac", kAudioFormatFLAC, rate: 44100, seek: true)
    }

    /// 不同采样率的文件在输出端共享同一时间轴
    func testResampledWAVAndSeek() throws {
        try checkFile("wav", kAudioFormatLinearPCM, rate: 48000, seek: false)
        try checkFile("wav", kAudioFormatLinearPCM, rate: 48000, seek: true)
    }

    /// 未解码完整的片段只在真实 EOF 时允许缩短，跳转使之前的采样游标失效
    func testSnapshotWaitsForInputAndDropsOldStream() throws {
        let renderer = AudioRendererContext(configuration: .default, outputAudioFormat: format)
        defer { renderer.clean() }
        let current = entry()
        current.framesState.queued = 64
        current.pcmOrigin = 0
        renderer.bufferContext.frameUsedCount = 64
        renderer.fillSilenceAudioBuffer()
        XCTAssertNil(renderer.snapshot(entry: current, from: nil, frames: 96))
        let first = try XCTUnwrap(renderer.snapshot(entry: current, from: nil, frames: 32))
        XCTAssertFalse(first.isLast)
        current.reset()
        renderer.resetBuffers()
        XCTAssertNil(renderer.snapshot(entry: current, from: first.start, frames: 32))
        current.framesState.queued = 64
        current.pcmOrigin = 64
        renderer.bufferContext.frameUsedCount = 64
        let after = try XCTUnwrap(renderer.snapshot(entry: current, from: first.start.advanced(by: 50), frames: 32))
        XCTAssertNotEqual(first.start.stream, after.start.stream)
        XCTAssertEqual(after.start.frame, 0)
    }
}
