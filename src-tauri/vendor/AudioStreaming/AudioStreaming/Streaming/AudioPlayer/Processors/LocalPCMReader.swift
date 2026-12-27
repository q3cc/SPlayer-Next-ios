import AVFoundation

/// 整文件解码能利用包表去除 AAC 编码器延迟，也能取到 FLAC 的最后一个变长帧
final class LocalPCMReader {
    let format: AudioStreamBasicDescription
    let length: Int64
    let file: ExtAudioFileRef

    /// 仅打开系统能完整识别的本地文件，其他来源继续使用流式解析器
    init?(url: URL, output: AudioStreamBasicDescription) {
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
        file = handle
        format = source
        length = frames
    }

    deinit { ExtAudioFileDispose(file) }

    /// 文件跳转按源采样率计算，后续播放进度按输出采样率累计
    func seek(to seconds: Double) -> Double? {
        guard seconds.isFinite else { return nil }
        let target = Int64(max(0, min(Double(length - 1), (seconds * format.mSampleRate).rounded())))
        guard ExtAudioFileSeek(file, target) == noErr else { return nil }
        return Double(target) / format.mSampleRate
    }
}
