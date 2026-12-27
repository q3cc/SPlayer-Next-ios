import AVFoundation
import XCTest

@testable import AudioStreaming

/// 合成定位脉冲测试对拍和跨块混音，不依赖外部曲目或音频设备。
final class TransitionTests: XCTestCase {
    private let rate = 44100

    /// 写入定位脉冲和逐帧变化的低幅度测试值。
    private func fixture(period: Int, phase: Int) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
        let format = AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 2)!
        let file = try AVAudioFile(forWriting: url, settings: format.settings)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: UInt32(12 * rate)))
        buffer.frameLength = buffer.frameCapacity
        let channels = try XCTUnwrap(buffer.floatChannelData)
        for i in 0..<Int(buffer.frameLength) {
            let impulse = period > 0 && ((i / 441) % period) == phase
            channels[0][i] = impulse ? 0.7 : Float(i % 53) / 2000
            channels[1][i] = impulse ? 0.6 : Float(i % 17) / 900
        }
        try file.write(from: buffer)
        return url
    }

    /// 第一帧续播与重叠区末尾严格连续。
    func testPhaseAlignmentAndExactContinuation() throws {
        let first = try fixture(period: 50, phase: 10)
        let next = try fixture(period: 50, phase: 29)
        defer {
            try? FileManager.default.removeItem(at: first)
            try? FileManager.default.removeItem(at: next)
        }
        let plan = try XCTUnwrap(
            SongTransition.prepare(
                outgoing: first, incoming: next, automatic: true,
                preference: "standard", speed: 1))
        XCTAssertTrue(plan.automatic)
        let frames = plan.samples.count / 2
        XCTAssertEqual((1200 - frames / 441 + 29) % 50, 10)
        XCTAssertEqual(plan.resumeAt, Double(frames) / 44100, accuracy: 0.00001)
        let reader = try XCTUnwrap(plan.reader)
        var samples = [Float](repeating: 0, count: 128)
        var count: UInt32 = 64
        try samples.withUnsafeMutableBytes { bytes in
            var output = AudioBufferList(
                mNumberBuffers: 1,
                mBuffers: AudioBuffer(
                    mNumberChannels: 2,
                    mDataByteSize: 512, mData: try XCTUnwrap(bytes.baseAddress)))
            XCTAssertEqual(reader.read(&count, &output), noErr)
        }
        XCTAssertEqual(samples[0], Float(frames % 53) / 2000, accuracy: 0.00001)
        XCTAssertEqual(samples[1], Float(frames % 17) / 900, accuracy: 0.00001)
    }

    /// 网络流仅使用真正到达结尾的解码窗口，截断缓冲不能冒充末拍。
    func testStreamTailAndCueWindow() throws {
        let next = try fixture(period: 50, phase: 15)
        defer { try? FileManager.default.removeItem(at: next) }
        let samples = (0..<800).flatMap { i in [Float](repeating: i % 50 == 15 ? 0.01 : 0, count: 882) }
        for eof in [true, false] {
            let tail = DecodedPCM(start: PCMPosition(stream: UUID(), frame: 0), samples: samples, isLast: eof)
            let mix = try XCTUnwrap(
                SongTransition.prepare(
                    outgoing: nil, incoming: next, automatic: true,
                    preference: "standard", speed: 1, incomingSegment: 2..<10, streamTail: tail))
            XCTAssertEqual(mix.automatic, eof)
            XCTAssertEqual(mix.reader?.length, Int64(8 * rate))
        }
    }

    /// 无法稳定对拍时回退到等功率过渡。
    func testUnstableOrIncompatibleBeatsFallBackToCrossfade() throws {
        let first = try fixture(period: 50, phase: 0)
        let second = try fixture(period: 70, phase: 4)
        let flat = try fixture(period: 0, phase: 0)
        defer { for url in [first, second, flat] { try? FileManager.default.removeItem(at: url) } }
        for url in [second, flat] {
            let plan = try XCTUnwrap(
                SongTransition.prepare(
                    outgoing: first, incoming: url, automatic: true,
                    preference: "standard", speed: 1))
            XCTAssertFalse(plan.automatic)
            XCTAssertEqual(plan.duration, 4, accuracy: 0.00001)
        }
    }

    /// 跨两个输出块验证左右声道与混音区边界。
    func testCrossfadeCoversOnlyOutgoingTailAndPreservesStereoAcrossBlocks() {
        let plan = SongTransition(samples: [0, 1, 0, 1, 0, 1, 0, 1, 0, 1], skip: 0, automatic: false, ratio: 1)
        var start: [Float] = [1, 0, 1, 0, 1, 0, 1, 0, 1, 0]
        var end: [Float] = [1, 0, 1, 0, 0.3, 0.6]
        start.withUnsafeMutableBufferPointer { plan.mix($0, remaining: 7) }
        end.withUnsafeMutableBufferPointer { plan.mix($0, remaining: 2) }
        XCTAssertEqual(Array(start.prefix(6)), [1, 0, 1, 0, 1, 0])
        XCTAssertEqual(start[8], 0.7071, accuracy: 0.0001)
        XCTAssertEqual(start[9], 0.7071, accuracy: 0.0001)
        XCTAssertEqual(end[2], 0, accuracy: 0.00001)
        XCTAssertEqual(end[3], 1, accuracy: 0.00001)
        XCTAssertEqual(Array(end.suffix(2)), [0.3, 0.6])
    }
}
