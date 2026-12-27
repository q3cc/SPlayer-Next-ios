//
//  Created by Dimitrios Chatzieleftheriou on 16/06/2020.
//  Copyright © 2020 Decimal. All rights reserved.
//
//  Inspired by Thong Nguyen's StreamingKit. All rights reserved.
//

import AVFoundation
import CoreAudio

enum AudioConvertStatus: Int32 {
    case done = 100
    case processed = 0
}

struct AudioConvertInfo {
    var done: Bool
    let numberOfPackets: UInt32
    var audioBuffer = AudioBuffer()
    let packDescription: UnsafeMutablePointer<AudioStreamPacketDescription>?
}

enum FileStreamProcessorEffect {
    case processSource
    case raiseError(AudioPlayerError)
}

/// An object that handles the processing of AudioFileStream, its packets etc.
final class AudioFileStreamProcessor {
    private let maxCompressedPacketForBitrate = 4096
    private var flacSeekTable = FlacSeekTable()
    private var seekFramesToDiscard: Int64 = 0
    private var validOutputFrames: Int?
    private var primingFrames: Int64 = 0
    private var localReader: LocalPCMReader?
    var readingLocalFile: Bool { localReader != nil }

    var fileStreamCallback: ((FileStreamProcessorEffect) -> Void)?

    private let playerContext: AudioPlayerContext
    private let rendererContext: AudioRendererContext
    private let outputAudioFormat: AudioStreamBasicDescription

    var audioFileStream: AudioFileStreamID?
    var audioConverter: AudioConverterRef?
    var discontinuous: Bool = false
    var inputFormat = AudioStreamBasicDescription()

    var currentFileFormat: String = ""
    let fileFormatsForDelayedConverterCreation: Set = ["fa4m", "f4pm"]

    var isFileStreamOpen: Bool {
        audioFileStream != nil
    }

    init(playerContext: AudioPlayerContext,
         rendererContext: AudioRendererContext,
         outputAudioFormat: AudioStreamBasicDescription)
    {
        self.playerContext = playerContext
        self.rendererContext = rendererContext
        self.outputAudioFormat = outputAudioFormat
    }

    deinit {
        closeFileStreamIfNeeded()
        disposeAudioConverter()
    }

    /// Opens the `AudioFileStream`
    ///
    /// - parameter fileHint: An `AudioFileTypeID` value indicating the file type.
    ///
    /// - Returns: An `OSStatus` value indicating if an error occurred or not.

    func openFileStream(with fileHint: AudioFileTypeID) -> OSStatus {
        flacSeekTable = FlacSeekTable()
        seekFramesToDiscard = 0
        validOutputFrames = nil
        primingFrames = 0
        discontinuous = false
        let data = UnsafeMutableRawPointer.from(object: self)
        return AudioFileStreamOpen(data, _propertyListenerProc, _propertyPacketsProc, fileHint, &audioFileStream)
    }

    /// Closes the currently open `AudioFileStream` instance, if opened.
    func closeFileStreamIfNeeded() {
        localReader = nil
        validOutputFrames = nil
        guard let fileStream = audioFileStream else {
            Logger.debug("audio file stream not opened", category: .generic)
            return
        }
        AudioFileStreamClose(fileStream)
        audioFileStream = nil
    }

    /// Parses the given data using `AudioFileStreamParseBytes`
    ///
    /// - parameter data: A `Data` object containing the audio data to be parsed.
    ///
    /// - Returns: An `OSStatus` value indicating if an error occurred or not.
    func parseFileStreamBytes(data: Data) -> OSStatus {
        guard let stream = audioFileStream else { return 0 }
        guard !data.isEmpty else { return 0 }
        if !flacSeekTable.complete {
            flacSeekTable.consume(data)
            if let duration = flacSeekTable.duration, let entry = playerContext.audioReadingEntry {
                entry.lock.withLock { entry.exactDuration = duration }
            }
        }
        let flags: AudioFileStreamParseFlags = discontinuous ? .discontinuity : .init()
        return data.withUnsafeBytes { buffer -> OSStatus in
            AudioFileStreamParseBytes(stream, UInt32(buffer.count), buffer.baseAddress, flags)
        }
    }

    func processSeek() {
        if let localReader, let entry = playerContext.audioReadingEntry {
            let requested = entry.seekRequest.lock.withLock { entry.seekRequest.time }
            guard let position = localReader.seek(to: requested) else {
                fileStreamCallback?(.raiseError(.codecError))
                return
            }
            playerContext.setInternalState(to: .waitingForDataAfterSeek)
            rendererContext.resetBuffers()
            entry.reset()
            entry.lock.withLock { entry.seekTime = position }
            return
        }
        guard let stream = audioFileStream else { return }
        guard let readingEntry = playerContext.audioReadingEntry else {
            return
        }

        guard readingEntry.calculatedBitrate() > 0.0 || (playerContext.audioPlayingEntry?.length ?? 0) > 0 else {
            return
        }

        let dataOffset = Double(readingEntry.audioStreamState.dataOffset)
        let dataLengthInBytes = Double(readingEntry.audioDataLengthBytes())
        let entryDuration = readingEntry.duration()
        let duration = entryDuration < readingEntry.progress && entryDuration > 0 ? readingEntry.progress : entryDuration
      
        guard duration > 0.0 else { return }

        var seekByteOffset = Int64(dataOffset + (readingEntry.seekRequest.time / duration) * dataLengthInBytes)

        seekFramesToDiscard = 0
        if let plan = flacSeekTable.plan(time: readingEntry.seekRequest.time,
                                         outputSampleRate: outputAudioFormat.mSampleRate,
                                         fileLength: readingEntry.length) {
            seekByteOffset = plan.byteOffset
            seekFramesToDiscard = plan.framesToDiscard
            readingEntry.lock.withLock { readingEntry.seekTime = plan.time }
            discontinuous = true
        } else {
            if seekByteOffset > readingEntry.length - (2 * Int(readingEntry.processedPacketsState.bufferSize)) {
                seekByteOffset = Int64(readingEntry.length - (2 * Int(readingEntry.processedPacketsState.bufferSize)))
            }

            readingEntry.lock.lock()
            readingEntry.seekTime = readingEntry.seekRequest.time
            readingEntry.lock.unlock()

            let bitrate = readingEntry.calculatedBitrate()
            if readingEntry.packetDuration > 0, bitrate > 0 {
                var ioFlags = AudioFileStreamSeekFlags(rawValue: 0)
                var packetsAlignedByteOffset: Int64 = 0
                let seekPacket = Int64(floor(readingEntry.seekRequest.time / readingEntry.packetDuration))

                let seekStatus = AudioFileStreamSeek(stream, seekPacket, &packetsAlignedByteOffset, &ioFlags)
                let dataOffset = Int64(readingEntry.audioStreamState.dataOffset)
                if seekStatus == noErr, !ioFlags.contains(.offsetIsEstimated) {
                    let delta = Double((seekByteOffset - dataOffset) - packetsAlignedByteOffset) / (bitrate * 8)
                    readingEntry.lock.lock()
                    readingEntry.seekTime -= delta
                    readingEntry.lock.unlock()
                    seekByteOffset = packetsAlignedByteOffset + dataOffset
                }
            }
        }

        if primingFrames > 0, seekByteOffset == Int64(dataOffset) {
            seekFramesToDiscard = primingFrames
        }
        if let converted = audioConverter {
            AudioConverterReset(converted)
        }

        readingEntry.reset()
        readingEntry.seek(at: Int(seekByteOffset))
        rendererContext.waitingForDataAfterSeekFrameCount.write { $0 = 0 }
        playerContext.setInternalState(to: .waitingForDataAfterSeek)
        rendererContext.resetBuffers()
    }

    /// Creates an `AudioConverter` instance to be used for converting the remote audio data to the canonical audio format
    ///
    /// - parameter fromFormat: An `AudioStreamBasicDescription` indicating the format of the remote audio
    /// - parameter toFormat: An `AudioStreamBasicDescription` indicating the local format in which the fromFormat will be converted to.
    func createAudioConverter(from fromFormat: AudioStreamBasicDescription, to toFormat: AudioStreamBasicDescription) {
        var inputFormat = fromFormat
        if let converter = audioConverter {
            if memcmp(&inputFormat, &self.inputFormat, MemoryLayout<AudioStreamBasicDescription>.size) == 0 {
                AudioConverterReset(converter)
                return
            }
        }
        disposeAudioConverter()

        var classDesc = AudioClassDescription()
        var outputFormat = toFormat
        if getHardwareCodecClassDescription(formatId: inputFormat.mFormatID, classDesc: &classDesc) {
            AudioConverterNewSpecific(&inputFormat, &outputFormat, 1, &classDesc, &audioConverter)
        }

        if audioConverter == nil {
            let audioConverterStatus = AudioConverterNew(&inputFormat, &outputFormat, &audioConverter)
            guard audioConverterStatus == noErr else {
                let audioConverterError = AudioConverterError(osstatus: audioConverterStatus)
                fileStreamCallback?(.raiseError(.audioSystemError(.converterError(audioConverterError))))
                return
            }
        }
        self.inputFormat = inputFormat
        assignMagicCookieToConverterIfNeeded()
    }

    private func assignMagicCookieToConverterIfNeeded() {
        // magic cookie info
        if let fileStream = audioFileStream {
            var cookieSize: UInt32 = 0
            guard AudioFileStreamGetPropertyInfo(fileStream, kAudioFileStreamProperty_MagicCookieData, &cookieSize, nil) == noErr else {
                return
            }
            var cookie: [UInt8] = Array(repeating: 0, count: Int(cookieSize))
            guard AudioFileStreamGetProperty(fileStream, kAudioFileStreamProperty_MagicCookieData, &cookieSize, &cookie) == noErr else {
                return
            }
            guard let converter = audioConverter else {
                fileStreamCallback?(.raiseError(.audioSystemError(.fileStreamError(.unknownError))))
                return
            }
            guard AudioConverterSetProperty(converter, kAudioConverterDecompressionMagicCookie, cookieSize, cookie) == noErr else {
                fileStreamCallback?(.raiseError(.audioSystemError(.fileStreamError(.unknownError))))
                return
            }
        }
    }

    /// Disposes the `AudioConverter` instance, if any.
    private func disposeAudioConverter() {
        guard let converter = audioConverter else { return }
        AudioConverterDispose(converter)
        audioConverter = nil
    }

    /// Parses any relevant properties as received by the opened `AudioFileStream`
    ///
    /// - parameter fileStream: An instance of `AudioFileStreamID` that is used to get information from.
    /// - parameter propertyId: A value of `AudioFileStreamPropertyID` indicating the file stream property.
    /// - parameter flags: A value of `UnsafeMutablePointer<AudioFileStreamPropertyFlags>`

    func propertyListenerProc(fileStream: AudioFileStreamID,
                              propertyId: AudioFileStreamPropertyID,
                              flags _: UnsafeMutablePointer<AudioFileStreamPropertyFlags>)
    {
        guard let entry = playerContext.audioReadingEntry else { return }
        switch propertyId {
        case kAudioFileStreamProperty_DataOffset:
            processDataOffset(entry: entry, fileStream: fileStream)
        case kAudioFileStreamProperty_FileFormat:
            processFileFormat(fileStream: fileStream)
        case kAudioFileStreamProperty_DataFormat:
            processDataFormat(entry: entry, fileStream: fileStream)
        case kAudioFileStreamProperty_AudioDataByteCount:
            processDataByteCount(entry: entry, fileStream: fileStream)
        case kAudioFileStreamProperty_AudioDataPacketCount:
            processAudioDataPacketCount(entry: entry, fileStream: fileStream)
        case kAudioFileStreamProperty_BitRate:
            processBitRate(entry: entry, fileStream: fileStream)
        case kAudioFileStreamProperty_ReadyToProducePackets:
            // check converter for discontinuous stream
            assignMagicCookieToConverterIfNeeded()
            processPacketUpperBoundAndMaxPacketSize(entry: entry, fileStream: fileStream)
            processReadyToProducePackets(entry: entry, fileStream: fileStream)
        case kAudioFileStreamProperty_FormatList:
            processFormatList(entry: entry, fileStream: fileStream)
        case kAudioFileStreamProperty_PacketTableInfo:
            processPacketTableInfo(entry: entry, fileStream: fileStream)
        default:
            break
        }
    }

    // MARK: AudioFileStream properties Processing

    private func processDataOffset(entry: AudioEntry, fileStream: AudioFileStreamID) {
        var offset: UInt64 = 0
        fileStreamGetProperty(value: &offset, fileStream: fileStream, propertyId: kAudioFileStreamProperty_DataOffset)
        entry.lock.lock(); defer { entry.lock.unlock() }
        entry.audioStreamState.processedDataFormat = true
        entry.audioStreamState.dataOffset = offset
    }

    private func processReadyToProducePackets(entry: AudioEntry, fileStream: AudioFileStreamID) {
        var packetCount: UInt64 = 0
        var packetCountSize = UInt32(MemoryLayout.size(ofValue: packetCount))
        AudioFileStreamGetProperty(fileStream, kAudioFileStreamProperty_AudioDataPacketCount, &packetCountSize, &packetCount)
        entry.lock.lock(); defer { entry.lock.unlock() }
        entry.audioStreamState.dataPacketCount = Double(packetCount)
        let entryFormatID = entry.audioStreamFormat.mFormatID
        let isFLAC = entryFormatID == kAudioFormatFLAC
        if entryFormatID != kAudioFormatLinearPCM && !isFLAC {
            discontinuous = true
        }
    }

    private func processFileFormat(fileStream: AudioFileStreamID) {
        var fileFormat: [UInt8] = Array(repeating: 0, count: 4)
        var size = UInt32(4)
        AudioFileStreamGetProperty(fileStream, kAudioFileStreamProperty_FileFormat, &size, &fileFormat)
        if let stringFileFormat = String(data: Data(fileFormat), encoding: .utf8) {
            currentFileFormat = stringFileFormat
        }
    }

    private func processDataFormat(entry: AudioEntry, fileStream: AudioFileStreamID) {
        var audioStreamFormat = AudioStreamBasicDescription()
        entry.lock.lock(); defer { entry.lock.unlock() }
        if !entry.audioStreamState.processedDataFormat {
            fileStreamGetProperty(value: &audioStreamFormat, fileStream: fileStream, propertyId: kAudioFileStreamProperty_DataFormat)

            if entry.audioStreamFormat.mFormatID == 0 {
                entry.audioStreamFormat = audioStreamFormat
            }

            entry.sampleRate = Float(audioStreamFormat.mSampleRate)
            entry.packetDuration = Double(audioStreamFormat.mFramesPerPacket) / Double(entry.sampleRate)

            var packetBufferSize: UInt32 = 0
            var status = fileStreamGetProperty(value: &packetBufferSize,
                                               fileStream: fileStream,
                                               propertyId: kAudioFileStreamProperty_PacketSizeUpperBound)
            if status != 0 || packetBufferSize == 0 {
                status = fileStreamGetProperty(value: &packetBufferSize,
                                               fileStream: fileStream,
                                               propertyId: kAudioFileStreamProperty_MaximumPacketSize)
                if status != 0 || packetBufferSize == 0 {
                    packetBufferSize = 2048 // default value
                }
            }

            entry.processedPacketsState.bufferSize = packetBufferSize

            if !fileFormatsForDelayedConverterCreation.contains(currentFileFormat) {
                createAudioConverter(from: entry.audioStreamFormat, to: outputAudioFormat)
            }
        }
    }

    private func processPacketUpperBoundAndMaxPacketSize(entry: AudioEntry, fileStream: AudioFileStreamID) {
        var packetBufferSize: UInt32 = 0
        var status = fileStreamGetProperty(value: &packetBufferSize,
                                           fileStream: fileStream,
                                           propertyId: kAudioFileStreamProperty_PacketSizeUpperBound)
        if status != 0 || packetBufferSize == 0 {
            status = fileStreamGetProperty(value: &packetBufferSize,
                                           fileStream: fileStream,
                                           propertyId: kAudioFileStreamProperty_MaximumPacketSize)
            if status != 0 || packetBufferSize == 0 {
                packetBufferSize = 2048 // default value
            }
        }
        entry.lock.withLock {
            entry.processedPacketsState.bufferSize = packetBufferSize
        }
    }

    private func processDataByteCount(entry: AudioEntry, fileStream: AudioFileStreamID) {
        var audioDataByteCount: UInt64 = 0
        fileStreamGetProperty(value: &audioDataByteCount, fileStream: fileStream, propertyId: kAudioFileStreamProperty_AudioDataByteCount)
        entry.lock.lock(); defer { entry.lock.unlock() }
        entry.audioStreamState.dataByteCount = audioDataByteCount
    }

    private func processAudioDataPacketCount(entry: AudioEntry, fileStream: AudioFileStreamID) {
        var audioDataPacketCount: UInt64 = 0
        fileStreamGetProperty(value: &audioDataPacketCount, fileStream: fileStream, propertyId: kAudioFileStreamProperty_AudioDataPacketCount)
        entry.lock.lock(); defer { entry.lock.unlock() }
        entry.audioStreamState.dataPacketOffset = audioDataPacketCount
    }

    private func processBitRate(entry: AudioEntry, fileStream: AudioFileStreamID) {
        var bitRate: UInt32 = 0
        let status = fileStreamGetProperty(value: &bitRate, fileStream: fileStream, propertyId: kAudioFileStreamProperty_BitRate)
        guard status == noErr else { return }
        entry.lock.lock(); defer { entry.lock.unlock() }
        entry.audioStreamState.bitRate = Double(bitRate)
    }

    private func processPacketTableInfo(entry: AudioEntry, fileStream: AudioFileStreamID) {
        var pti = AudioFilePacketTableInfo(mNumberValidFrames: 0,
                                           mPrimingFrames: 0,
                                           mRemainderFrames: 0)
        let status = fileStreamGetProperty(value: &pti, fileStream: fileStream, propertyId: kAudioFileStreamProperty_PacketTableInfo)
        guard status == noErr else { return }
        // AAC 容器的包表区分编码器预卷和有效音频，不能把首尾填充当作音乐
        guard pti.mNumberValidFrames > 0 else { return }
        entry.lock.lock(); defer { entry.lock.unlock() }
        let format = entry.audioStreamFormat
        entry.audioStreamState.dataPacketCount = Double(pti.mNumberValidFrames) / Double(max(1, format.mFramesPerPacket))
        guard format.mFormatID == kAudioFormatMPEG4AAC, format.mSampleRate > 0,
              pti.mPrimingFrames >= 0, pti.mRemainderFrames >= 0,
              entry.framesState.queued == 0, entry.seekTime == 0 else { return }
        let ratio = outputAudioFormat.mSampleRate / format.mSampleRate
        guard let length = Int(exactly: (Double(pti.mNumberValidFrames) * ratio).rounded()), length > 0,
              let leading = Int64(exactly: (Double(pti.mPrimingFrames) * ratio).rounded()) else { return }
        entry.exactDuration = Double(pti.mNumberValidFrames) / format.mSampleRate
        validOutputFrames = length
        primingFrames = leading
        seekFramesToDiscard = leading
    }

    private func processFormatList(entry: AudioEntry, fileStream: AudioFileStreamID) {
        let info = fileStreamGetPropertyInfo(fileStream: fileStream, propertyId: kAudioFileStreamProperty_FormatList)
        guard info.status == noErr, info.size > 0 else { return }

        let itemStride = MemoryLayout<AudioFormatListItem>.stride
        let itemCount = Int(info.size) / itemStride
        guard itemCount > 0 else { return }

        var list = [AudioFormatListItem](repeating: AudioFormatListItem(), count: itemCount)
        var size = UInt32(itemCount * itemStride)
        AudioFileStreamGetProperty(fileStream, kAudioFileStreamProperty_FormatList, &size, &list)

        var chosenASBD: AudioStreamBasicDescription?
        for i in 0..<itemCount {
            let asbd = list[i].mASBD
            let formatId = asbd.mFormatID
            if formatId == kAudioFormatMPEG4AAC_HE || formatId == kAudioFormatMPEG4AAC_HE_V2 {
                chosenASBD = asbd
                break
            }
            if chosenASBD == nil {
                chosenASBD = asbd
            }
        }

        if let asbd = chosenASBD {
            entry.lock.withLock { entry.audioStreamFormat = asbd }
            if fileFormatsForDelayedConverterCreation.contains(currentFileFormat) {
                createAudioConverter(from: asbd, to: outputAudioFormat)
            }
        }
    }

    // MARK: Packets Proc

    func propertyPacketsProc(
        inNumberBytes: UInt32,
        inNumberPackets: UInt32,
        inInputData: UnsafeRawPointer,
        inPacketDescriptions: UnsafeMutablePointer<AudioStreamPacketDescription>?
    ) {
        guard let entry = playerContext.audioReadingEntry else { return }
        guard entry.audioStreamState.processedDataFormat else { return }

        guard let converter = audioConverter else {
            Logger.error("Couldn't find audio converter", category: .audioRendering)
            return
        }

        if let playingEntry = playerContext.audioPlayingEntry,
           playingEntry.seekRequest.requested, playingEntry.calculatedBitrate() > 0
        {
            fileStreamCallback?(.processSource)
            if rendererContext.waiting.value {
                rendererContext.packetsSemaphore.signal()
            }
            return
        }

        // reset discontinuity
        discontinuous = false

        var convertInfo = AudioConvertInfo(
            done: false,
            numberOfPackets: inNumberPackets,
            packDescription: inPacketDescriptions
        )
        convertInfo.audioBuffer.mData = UnsafeMutableRawPointer(mutating: inInputData)
        convertInfo.audioBuffer.mDataByteSize = inNumberBytes
        // 预读下一曲时它与正在播放的曲目可能具有不同的声道数
        convertInfo.audioBuffer.mNumberChannels = entry.audioStreamFormat.mChannelsPerFrame

        updateProcessedPackets(
            inPacketDescriptions: inPacketDescriptions,
            inNumberPackets: inNumberPackets
        )

        // 从最近定位点到目标之间的 PCM 只解码不播放，也不计入播放进度。
        if seekFramesToDiscard > 0 {
            let capacity = 4096
            let bytesPerFrame = Int(outputAudioFormat.mBytesPerFrame)
            let scratch = UnsafeMutableRawPointer.allocate(byteCount: capacity * bytesPerFrame,
                                                           alignment: MemoryLayout<Float>.alignment)
            defer { scratch.deallocate() }
            while seekFramesToDiscard > 0 {
                if entry.seekRequest.requested || playerContext.internalState == .disposed ||
                    playerContext.internalState == .pendingNext || playerContext.internalState == .stopped {
                    return
                }
                var frames = UInt32(min(Int64(capacity), seekFramesToDiscard))
                var buffers = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
                    mNumberChannels: outputAudioFormat.mChannelsPerFrame,
                    mDataByteSize: frames * outputAudioFormat.mBytesPerFrame, mData: scratch))
                let result = AudioConverterFillComplexBuffer(converter, _converterCallback,
                    &convertInfo, &frames, &buffers, nil)
                seekFramesToDiscard -= Int64(frames)
                if result == AudioConvertStatus.done.rawValue { return }
                guard result == noErr else {
                    fileStreamCallback?(.raiseError(.codecError))
                    return
                }
                if frames == 0 { return }
            }
        }

        decode(entry, converter: converter, input: &convertInfo)
    }

    /// 真实 EOF 先让流解析器交出 FLAC 等格式的最后一包，再排空转换器
    func finishDecoding(_ entry: AudioEntry) {
        guard let stream = audioFileStream, !entry.discarded.value,
              !entry.seekRequest.lock.withLock(body: { entry.seekRequest.requested }) else { return }
        AudioFileStreamParseBytes(stream, 0, nil, [])
        guard entry.audioStreamState.processedDataFormat, let converter = audioConverter,
              seekFramesToDiscard == 0 else { return }
        var eof = AudioConvertInfo(done: true, numberOfPackets: 0, packDescription: nil)
        decode(entry, converter: converter, input: &eof)
    }

    /// 从完整文件的包表读取精确时长，避免压缩数据按平均码率估算
    func openLocalFile(_ entry: AudioEntry) -> Bool {
        guard let url = entry.localURL, let reader = entry.primedReader ?? LocalPCMReader(url: url, output: outputAudioFormat, segment: entry.segment) else {
            return false
        }
        entry.primedReader = nil
        localReader = reader
        entry.lock.withLock {
            entry.audioStreamFormat = reader.format
            entry.sampleRate = Float(reader.format.mSampleRate)
            entry.exactDuration = Double(reader.length) / reader.format.mSampleRate
            entry.audioStreamState.processedDataFormat = true
        }
        return true
    }

    /// 解码本地或缓存文件，返回值区分自然读完与暂停、跳转和取消
    func readLocalFile(_ entry: AudioEntry) -> Bool {
        guard let reader = localReader else { return false }
        let finished = writePCM(entry) { count, output in
            reader.read(&count, &output)
        }
        if finished { localReader = nil }
        return finished
    }

    /// 网络分包用短返回值表示当前数据耗尽，直到真实 EOF 才排空转换器
    private func decode(_ entry: AudioEntry, converter: AudioConverterRef, input: inout AudioConvertInfo) {
        _ = writePCM(entry) { count, output in
            AudioConverterFillComplexBuffer(converter, _converterCallback, &input, &count, &output, nil)
        }
    }

    /// 每次仅写入连续空闲区，环形回绕后再次计算指针，兼容文件尾部的短输出
    private func writePCM(_ entry: AudioEntry, read: (inout UInt32, inout AudioBufferList) -> OSStatus) -> Bool {
        let buffer = rendererContext.bufferContext
        while !entry.discarded.value {
            let state = playerContext.internalState
            guard state != .disposed, state != .pendingNext, state != .stopped else { return false }
            if readingLocalFile && state == .paused { return false }
            if let playing = playerContext.entriesLock.withLock(body: { playerContext.audioPlayingEntry }),
               playing.seekRequest.lock.withLock(body: { playing.seekRequest.requested }),
               readingLocalFile || playing.calculatedBitrate() > 0 {
                fileStreamCallback?(.processSource)
                return false
            }
            let (end, free) = rendererContext.lock.withLock {
                let end = (buffer.frameStartIndex + buffer.frameUsedCount) % buffer.totalFrameCount
                let free = min(buffer.totalFrameCount - end, buffer.totalFrameCount - buffer.frameUsedCount)
                if free == 0 { rendererContext.waiting.write { $0 = true } }
                return (end, free)
            }
            if free == 0 {
                if !entry.discarded.value && playerContext.internalState != .stopped {
                    _ = rendererContext.packetsSemaphore.wait(timeout: .now() + .milliseconds(250))
                }
                rendererContext.waiting.write { $0 = false }
                continue
            }
            guard let source = rendererContext.audioBuffer.mData else { return false }
            var output = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
                mNumberChannels: outputAudioFormat.mChannelsPerFrame,
                mDataByteSize: free * buffer.sizeInBytes,
                mData: source.advanced(by: Int(end * buffer.sizeInBytes))))
            var frames = min(free, 8192)
            output.mBuffers.mDataByteSize = frames * buffer.sizeInBytes
            let status = read(&frames, &output)
            guard status == noErr || status == AudioConvertStatus.done.rawValue else {
                fileStreamCallback?(.raiseError(.codecError))
                return false
            }
            fillUsedFrames(framesCount: frames)
            if status != noErr || frames == 0 { return status == noErr }
        }
        return false
    }

    /// 同步发布已解码帧与所属曲目的位置，避免后台分离读取到下一首
    @inline(__always)
    private func fillUsedFrames(framesCount: UInt32) {
        guard framesCount > 0, let entry = playerContext.audioReadingEntry else { return }
        rendererContext.lock.withLock {
            guard !entry.discarded.value else { return }
            entry.lock.withLock {
                var accepted = Int(framesCount)
                if let validOutputFrames {
                    let skipped = Int((entry.seekTime * outputAudioFormat.mSampleRate).rounded())
                    accepted = min(accepted, max(0, validOutputFrames - skipped - entry.framesState.queued))
                }
                guard accepted > 0 else { return }
                if entry.pcmOrigin == nil {
                    entry.pcmOrigin = rendererContext.consumed + Int(rendererContext.bufferContext.frameUsedCount)
                }
                entry.framesState.queued += accepted
                rendererContext.bufferContext.frameUsedCount += UInt32(accepted)
            }
        }
    }

    @inline(__always)
    private func updateProcessedPackets(
        inPacketDescriptions: UnsafeMutablePointer<AudioStreamPacketDescription>?,
        inNumberPackets: UInt32
    ) {
        guard let inPacketDescriptions = inPacketDescriptions else { return }
        guard let readingEntry = playerContext.audioReadingEntry else { return }
        let processedPackCount = readingEntry.processedPacketsState.count
        if processedPackCount < maxCompressedPacketForBitrate {
            let count = min(Int(inNumberPackets), maxCompressedPacketForBitrate - Int(processedPackCount))
            for i in 0 ..< count {
                let packet = inPacketDescriptions[i]
                let packetSize: UInt32 = packet.mDataByteSize
                readingEntry.lock.lock()
                readingEntry.processedPacketsState.sizeTotal += packetSize
                readingEntry.processedPacketsState.count += 1
                readingEntry.lock.unlock()
            }
        }
    }
}

// MARK: - AudioFileStream proc method

private func _propertyListenerProc(
    clientData: UnsafeMutableRawPointer,
    fileStream: AudioFileStreamID,
    propertyId: AudioFileStreamPropertyID,
    flags: UnsafeMutablePointer<AudioFileStreamPropertyFlags>
) {
    let processor = clientData.to(type: AudioFileStreamProcessor.self)
    processor.propertyListenerProc(fileStream: fileStream,
                                   propertyId: propertyId,
                                   flags: flags)
}

private func _propertyPacketsProc(
    clientData: UnsafeMutableRawPointer,
    inNumberBytes: UInt32,
    inNumberPackets: UInt32,
    inInputData: UnsafeRawPointer,
    inPacketDescriptions: UnsafeMutablePointer<AudioStreamPacketDescription>?
) {
    let processor = clientData.to(type: AudioFileStreamProcessor.self)
    processor.propertyPacketsProc(inNumberBytes: inNumberBytes,
                                  inNumberPackets: inNumberPackets,
                                  inInputData: inInputData,
                                  inPacketDescriptions: inPacketDescriptions)
}

// MARK: - AudioConverterFillComplexBuffer callback method

private func _converterCallback(
    inAudioConverter _: AudioConverterRef,
    ioNumberDataPackets: UnsafeMutablePointer<UInt32>,
    ioData: UnsafeMutablePointer<AudioBufferList>,
    outDataPacketDescription: UnsafeMutablePointer<UnsafeMutablePointer<AudioStreamPacketDescription>?>?,
    inUserData: UnsafeMutableRawPointer?
) -> OSStatus {
    guard let convertInfo = inUserData?.assumingMemoryBound(to: AudioConvertInfo.self) else { return 0 }

    // we need to tell the converter to stop converting after it should stop converting
    if convertInfo.pointee.done {
        ioNumberDataPackets.pointee = 0
        return convertInfo.pointee.numberOfPackets == 0 ? noErr : AudioConvertStatus.done.rawValue
    }
    // calculate the input buffer
    ioData.pointee.mNumberBuffers = 1
    ioData.pointee.mBuffers = convertInfo.pointee.audioBuffer

    // output the packet descriptions
    if outDataPacketDescription != nil {
        outDataPacketDescription?.pointee = convertInfo.pointee.packDescription
    }

    ioNumberDataPackets.pointee = convertInfo.pointee.numberOfPackets
    convertInfo.pointee.done = true

    return AudioConvertStatus.processed.rawValue
}

// MARK: HardwareCodedClass method

private func getHardwareCodecClassDescription(formatId: UInt32, classDesc: UnsafeMutablePointer<AudioClassDescription>) -> Bool {
    #if os(iOS)
        var size: UInt32 = 0
        let formatIdSize = UInt32(MemoryLayout.size(ofValue: formatId))
        var id = formatId
        if AudioFormatGetPropertyInfo(kAudioFormatProperty_Decoders, formatIdSize, &id, &size) != noErr {
            return false
        }
        let count = Int(size) / MemoryLayout<AudioClassDescription>.size
        var encoderDescriptions = Array(repeating: AudioClassDescription(), count: count)
        if AudioFormatGetProperty(kAudioFormatProperty_Decoders, formatIdSize, &id, &size, &encoderDescriptions) != noErr {
            return false
        }

        for item in encoderDescriptions where item.mManufacturer == kAppleHardwareAudioCodecManufacturer {
            classDesc.pointee = item
            return true
        }
    #endif
    return false
}
