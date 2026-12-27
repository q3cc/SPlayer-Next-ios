//
//  Created by Dimitrios Chatzieleftheriou on 18/06/2020.
//  Copyright © 2020 Decimal. All rights reserved.
//
//  Inspired by Thong Nguyen's StreamingKit. All rights reserved.
//

import AVFoundation

final class AudioPlayerRenderProcessor: NSObject {
    /// The AVAudioEngine's `AVAudioEngineManualRenderingBlock` render block from manual rendering
    var renderBlock: AVAudioEngineManualRenderingBlock?

    /// A block that notifies if the audio entry has finished playing
    var audioFinishedPlaying: ((_ entry: AudioEntry?) -> Void)?

    private let playerContext: AudioPlayerContext
    private let rendererContext: AudioRendererContext
    private let outputAudioFormat: AudioStreamBasicDescription

    init(playerContext: AudioPlayerContext,
         rendererContext: AudioRendererContext,
         outputAudioFormat: AudioStreamBasicDescription)
    {
        self.playerContext = playerContext
        self.rendererContext = rendererContext
        self.outputAudioFormat = outputAudioFormat
    }

    func attachCallback(on player: AVAudioUnit, audioFormat: AVAudioFormat) {
        if player.auAudioUnit.inputBusses.count > 0 {
            do {
                try player.auAudioUnit.inputBusses[0].setFormat(audioFormat)
            } catch {
                Logger.error("Player auAudioUnit inputbus failure %@",
                             category: .audioRendering,
                             args: error.localizedDescription)
            }
        }
        // set the max frames to render
        player.auAudioUnit.maximumFramesToRender = maxFramesPerSlice

        // sets the render provider callback
        player.auAudioUnit.outputProvider = renderProvider
    }

    /// Provides data to the audio engine
    ///
    /// - parameter inNumberFrames: An `AVAudioFrameCount` provided by the `AudioEngine` instance
    /// - returns An optional `UnsafePointer` of `AudioBufferList`
    func inRender(inNumberFrames: AVAudioFrameCount) -> UnsafePointer<AudioBufferList>? {
        playerContext.entriesLock.lock()
        let playingEntry = playerContext.audioPlayingEntry
        let readingEntry = playerContext.audioReadingEntry
        playerContext.entriesLock.unlock()
        let isMuted = playerContext.muted.value
        let state = playerContext.internalState

        rendererContext.lock.lock()
        var waitForBuffer = false
        let audioBuffer = rendererContext.audioBuffer
        var bufferList = rendererContext.inOutAudioBufferList[0]
        let bufferContext = rendererContext.bufferContext
        let frameSizeInBytes = bufferContext.sizeInBytes
        let used = bufferContext.frameUsedCount
        let start = bufferContext.frameStartIndex
        let signal = rendererContext.waiting.value && used < bufferContext.totalFrameCount / 2

        if let playingEntry = playingEntry {
            playingEntry.lock.lock()
            let framesState = (queued: playingEntry.framesState.queued,
                               lastFrameQueued: playingEntry.framesState.lastFrameQueued)
            playingEntry.lock.unlock()

            if state == .waitingForData {
                var requiredFramesToStart = rendererContext.framesRequiredToStartPlaying
                if framesState.lastFrameQueued >= 0 {
                    requiredFramesToStart = min(requiredFramesToStart, Double(framesState.lastFrameQueued))
                }

                if readingEntry === playingEntry, framesState.queued < Int(requiredFramesToStart)
                {
                    waitForBuffer = true
                }
            } else if state == .rebuffering {
                var requiredFramesToStart = rendererContext.framesRequiredAfterRebuffering
                if framesState.lastFrameQueued >= 0 {
                    requiredFramesToStart = min(requiredFramesToStart, Double(framesState.lastFrameQueued - framesState.queued))
                }
                if used < Int(requiredFramesToStart) {
                    waitForBuffer = true
                }
            } else if state == .waitingForDataAfterSeek {
                var requiredFramesToStart = 1024
                if framesState.lastFrameQueued >= 0 {
                    requiredFramesToStart = min(requiredFramesToStart, framesState.lastFrameQueued - framesState.queued)
                }
                if used < requiredFramesToStart {
                    waitForBuffer = true
                }
            }
        }
        // 读取与推进指针在同一临界区完成，取消预读时不能越过当前曲的尾部
        var totalFramesCopied: UInt32 = 0
        if used > 0 && !waitForBuffer && playingEntry != nil && state.contains(.running) && state != .paused,
           let target = bufferList.mBuffers.mData, let source = audioBuffer.mData {
            totalFramesCopied = min(inNumberFrames, used)
            let first = min(totalFramesCopied, bufferContext.totalFrameCount - start)
            let bytes = Int(first * frameSizeInBytes)
            if isMuted {
                memset(target, 0, Int(totalFramesCopied * frameSizeInBytes))
            } else {
                memcpy(target, source + Int(start * frameSizeInBytes), bytes)
                if first < totalFramesCopied {
                    memcpy(target + bytes, source, Int((totalFramesCopied - first) * frameSizeInBytes))
                }
            }
            bufferContext.frameStartIndex = (start + totalFramesCopied) % bufferContext.totalFrameCount
            bufferContext.frameUsedCount -= totalFramesCopied
            rendererContext.consumed += Int(totalFramesCopied)
        }
        rendererContext.lock.unlock()
        bufferList.mBuffers.mDataByteSize = inNumberFrames * frameSizeInBytes

        if totalFramesCopied > 0 {
            if playerContext.internalState != .playing {
                playerContext.setInternalState(to: .playing, when: { state -> Bool in
                    state.contains(.running) && state != .paused
                })
            }
        }

        if totalFramesCopied < inNumberFrames {
            let delta = inNumberFrames - totalFramesCopied
            if let mData = bufferList.mBuffers.mData {
                memset(mData + Int(totalFramesCopied * frameSizeInBytes), 0, Int(delta * frameSizeInBytes))
            }

            if !(playingEntry == nil || state == .waitingForDataAfterSeek || state == .waitingForData || state == .rebuffering) {
                if playerContext.internalState != .rebuffering {
                    playerContext.setInternalState(to: .rebuffering, when: { state -> Bool in
                        state.contains(.running) && state != .paused
                    })
                }
            } else if state == .waitingForDataAfterSeek {
                if totalFramesCopied == 0 {
                    rendererContext.waitingForDataAfterSeekFrameCount.write { $0 += Int32(inNumberFrames - totalFramesCopied) }
                    if rendererContext.waitingForDataAfterSeekFrameCount.value > Int(rendererContext.framesRequiredForDataAfterSeekPlaying) {
                        if playerContext.internalState != .playing {
                            playerContext.setInternalState(to: .playing) { state -> Bool in
                                state.contains(.running) && state != .playing
                            }
                        }
                    }
                } else {
                    rendererContext.waitingForDataAfterSeekFrameCount.write { $0 = 0 }
                }
            }
        }

        guard let playingEntry else { return nil }

        // 同一次回调可能横跨曲尾。按所属曲目分别混音和记账，避免漏掉下一曲的头几帧
        var current = playingEntry
        var offset = 0
        var finished = false
        repeat {
            current.lock.lock()
            let frames = current.framesState
            let position = PCMPosition(stream: current.pcmStream, frame: frames.played)
            let remaining = Int(totalFramesCopied) - offset
            let count = frames.lastFrameQueued < 0 ? remaining : min(remaining, max(0, frames.lastFrameQueued - frames.played))
            frames.played += count
            let mix = current.outgoingMix
            let untilEnd = frames.lastFrameQueued - position.frame
            let lastFramePlayed = frames.played == frames.lastFrameQueued
            current.lock.unlock()

            if !isMuted, count > 0, let pointer = bufferList.mBuffers.mData {
                let samples = UnsafeMutableBufferPointer(start: pointer.assumingMemoryBound(to: Float.self) + offset * 2,
                                                         count: count * 2)
                rendererContext.pcmProcessor?.mix(samples, at: position)
                mix?.mix(samples, remaining: untilEnd)
            }
            offset += count
            guard lastFramePlayed,
                  playerContext.entriesLock.withLock(body: { playerContext.audioPlayingEntry === current }) else { break }
            finished = true
            audioFinishedPlaying?(current)
            guard offset < Int(totalFramesCopied),
                  let next = playerContext.entriesLock.withLock(body: { playerContext.audioPlayingEntry }),
                  next !== current else { break }
            current = next
        } while offset < Int(totalFramesCopied)

        if (signal || finished) && rendererContext.waiting.value {
            rendererContext.packetsSemaphore.signal()
        }

        rendererContext.inOutAudioBufferList[0].mBuffers.mData = bufferList.mBuffers.mData
        rendererContext.inOutAudioBufferList[0].mBuffers.mDataByteSize = bufferList.mBuffers.mDataByteSize
        rendererContext.inOutAudioBufferList[0].mBuffers.mNumberChannels = outputAudioFormat.mChannelsPerFrame

        return UnsafePointer(rendererContext.inOutAudioBufferList)
    }

    func render(
        inNumberFrames: UInt32,
        ioData: UnsafeMutablePointer<AudioBufferList>,
        flags _: UnsafeMutablePointer<AudioUnitRenderActionFlags>
    ) -> OSStatus {
        var status = noErr

        rendererContext.inOutAudioBufferList[0].mBuffers.mData = ioData.pointee.mBuffers.mData
        rendererContext.inOutAudioBufferList[0].mBuffers.mDataByteSize = ioData.pointee.mBuffers.mDataByteSize
        rendererContext.inOutAudioBufferList[0].mBuffers.mNumberChannels = outputAudioFormat.mChannelsPerFrame

        let renderStatus = renderBlock?(inNumberFrames, rendererContext.inOutAudioBufferList, &status)

        // Regardless of the returned status code, the output buffer's
        // `mDataByteSize` field will indicate the amount of PCM data bytes
        // rendered by the engine
        let bytesTotal = rendererContext.inOutAudioBufferList[0].mBuffers.mDataByteSize

        if bytesTotal == 0 {
            guard let renderStatus = renderStatus else { return noErr }
            switch renderStatus {
            case .success:
                return noErr
            case .insufficientDataFromInputNode:
                return noErr
            case .cannotDoInCurrentContext:
                Logger.error("cannotDoInCurrentContext", category: .audioRendering)
                return 0
            case .error:
                Logger.error("generic error", category: .audioRendering)
                return 0
            @unknown default:
                Logger.error("unknown error", category: .audioRendering)
                return 0
            }
        }
        return status
    }

    func renderProvider(
        flags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
        timeStamp _: UnsafePointer<AudioTimeStamp>,
        inNumberFrames: AUAudioFrameCount,
        inputBusNumber: Int,
        inputData: UnsafeMutablePointer<AudioBufferList>
    ) -> AUAudioUnitStatus {
        guard inputBusNumber == 0 else { return noErr }
        return render(
            inNumberFrames: inNumberFrames,
            ioData: inputData,
            flags: flags
        )
    }
}
