import AVFoundation

/// 整文件解码能利用包表去除 AAC 编码器延迟，也能取到 FLAC 的最后一个变长帧
final class LocalPCMReader {
    let format: AudioStreamBasicDescription
    let length: Int64
    let file: ExtAudioFileRef
    private let firstFrame: Int64
    private let outputRate: Double
    private var remaining: Int64?

    /// 仅打开系统能完整识别的本地文件，其他来源继续使用流式解析器
    init?(url: URL, output: AudioStreamBasicDescription, segment: Range<Double>? = nil) {
        var handle: ExtAudioFileRef?
        guard ExtAudioFileOpenURL(url as CFURL, &handle) == noErr, let handle else { return nil }
        var source = AudioStreamBasicDescription()
        var sourceSize = UInt32(MemoryLayout.size(ofValue: source))
        var frames: Int64 = 0
        var size = UInt32(MemoryLayout.size(ofValue: frames))
        var target = output
        guard ExtAudioFileGetProperty(handle, kExtAudioFileProperty_FileDataFormat, &sourceSize, &source) == noErr,
              source.mSampleRate > 0, source.mSampleRate.isFinite,
              ExtAudioFileGetProperty(handle, kExtAudioFileProperty_FileLengthFrames, &size, &frames) == noErr,
              frames > 0, ExtAudioFileSetProperty(handle, kExtAudioFileProperty_ClientDataFormat,
                                                  UInt32(MemoryLayout.size(ofValue: target)), &target) == noErr else {
            ExtAudioFileDispose(handle)
            return nil
        }
        let rate = source.mSampleRate
        let start = segment.map { Int64(min(Double(frames),max(0,$0.lowerBound * rate)).rounded()) } ?? 0
        let end = segment.map { Int64(min(Double(frames),max(0,$0.upperBound * rate)).rounded()) } ?? frames
        guard start < end, start == 0 || ExtAudioFileSeek(handle, start) == noErr else {
            ExtAudioFileDispose(handle)
            return nil
        }
        file = handle
        format = source
        firstFrame = start
        length = end - start
        outputRate = target.mSampleRate
        if segment != nil { remaining = Int64((Double(length) * outputRate / rate).rounded()) }
    }

    deinit { ExtAudioFileDispose(file) }

    /// 限制末次读取帧数，避免将下一轨的开头送入环形缓冲。
    func read(_ count: inout UInt32, _ output: inout AudioBufferList) -> OSStatus {
        if let remaining { count = UInt32(min(Int64(count), remaining)) }
        guard count > 0 else { return noErr }
        let status = ExtAudioFileRead(file, &count, &output)
        if status == noErr, let remaining { self.remaining = max(0, remaining - Int64(count)) }
        return status
    }

    /// 文件跳转按源采样率计算，后续播放进度按输出采样率累计
    func seek(to seconds: Double) -> Double? {
        guard seconds.isFinite else { return nil }
        let target = Int64(max(0, min(Double(length - 1), (seconds * format.mSampleRate).rounded())))
        guard ExtAudioFileSeek(file, firstFrame + target) == noErr else { return nil }
        if remaining != nil { remaining = Int64((Double(length-target) * outputRate / format.mSampleRate).rounded()) }
        return Double(target) / format.mSampleRate
    }
}
