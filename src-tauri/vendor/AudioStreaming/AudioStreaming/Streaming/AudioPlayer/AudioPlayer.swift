//
//  Created by Dimitrios Chatzieleftheriou on 01/06/2020.
//  Copyright © 2020 Decimal. All rights reserved.
//

import AVFoundation
import CoreAudio

open class AudioPlayer {
    public weak var delegate: AudioPlayerDelegate?

    public var muted: Bool {
        get { playerContext.muted.value }
        set { playerContext.muted.write { $0 = newValue } }
    }

    /// The volume of the audio
    ///
    /// Defaults to 1.0. Valid ranges are 0.0 to 1.0
    /// The value is restricted from 0.0 to 1.0
    public var volume: Float {
        get { audioEngine.mainMixerNode.outputVolume }
        set { audioEngine.mainMixerNode.outputVolume = min(1.0, max(0.0, newValue)) }
    }

    /// The playback rate of the player.
    ///
    /// The default value is 1.0. Valid ranges are 1/32 to 32.0
    ///
    /// **NOTE:** Setting this to a value of more than `1.0` while playing a live broadcast stream would
    /// result in the audio being exhausted before it could fetch new data.
    public var rate: Float {
        get { rateNode.rate }
        set { rateNode.rate = newValue }
    }

    /// The player's current state.
    public var state: AudioPlayerState {
        playerContext.state.value
    }

    /// Indicates the reason that the player stopped.
    public var stopReason: AudioPlayerStopReason {
        playerContext.stopReason.value
    }

    /// The duration of the audio, in seconds.
    ///
    /// **NOTE** In live audio playback this will be `0.0`
    ///
    /// - Returns: A `Double` value indicating the total duration.
    public var duration: Double {
        guard playerContext.internalState != .pendingNext else { return 0 }
        playerContext.entriesLock.lock()
        let playingEntry = playerContext.audioPlayingEntry
        playerContext.entriesLock.unlock()
        guard let entry = playingEntry else { return 0 }

        let entryDuration = entry.duration()
        let progress = self.progress
        if entryDuration < progress, entryDuration > 0 {
            return progress
        }
        return entryDuration
    }

    /// The progress of the audio playback, in seconds.
    public var progress: Double {
        guard playerContext.internalState != .pendingNext else { return 0 }
        playerContext.entriesLock.lock()
        let playingEntry = playerContext.audioPlayingEntry
        playerContext.entriesLock.unlock()
        guard let entry = playingEntry else { return 0 }
        entry.seekRequest.lock.lock()
        let seekRequested = entry.seekRequest.requested
        let seekTime = entry.seekRequest.time
        entry.seekRequest.lock.unlock()
        if seekRequested {
            return seekTime
        }
        return entry.progress
    }

    /// The number of audio frames that have been played
    public var framesPlayed: Int {
        guard playerContext.internalState != .pendingNext else { return 0 }
        playerContext.entriesLock.lock()
        let playingEntry = playerContext.audioPlayingEntry
        playerContext.entriesLock.unlock()
        guard let entry = playingEntry else { return 0 }
        return entry.framesPlayed
    }

    public private(set) var customAttachedNodes = [AVAudioNode]()

    /// The current configuration of the player.
    public let configuration: AudioPlayerConfiguration

    /// A Boolean value that indicates whether the audio engine is running.
    /// `true` if the engine is running, otherwise, `false`
    public var isEngineRunning: Bool { audioEngine.isRunning }

    /// The `AVAudioMixerNode` as created by the underlying audio engine
    public var mainMixerNode: AVAudioMixerNode {
        audioEngine.mainMixerNode
    }

    public var frameFiltering: FrameFiltering {
        frameFilterProcessor
    }

    /// An `AVAudioFormat` object for the canonical audio stream
    private var outputAudioFormat: AVAudioFormat = .init(commonFormat: .pcmFormatFloat32, sampleRate: 44100.0, channels: 2, interleaved: true)!

    /// Keeps track of the player's state before being paused.
    private var stateBeforePaused: InternalState = .initial

    /// The underlying `AVAudioEngine` object
    private let audioEngine: AVAudioEngine
    /// An `AVAudioUnit` object that represents the audio player
    private(set) var player = AVAudioUnit()
    /// An `AVAudioUnitTimePitch` that controls the playback rate of the audio engine
    private let rateNode = AVAudioUnitTimePitch()

    /// An object representing the context of the audio render.
    /// Holds the audio buffer and in/out lists as required by the audio rendering
    private let rendererContext: AudioRendererContext
    /// An object representing the context of the player.
    /// Holds the player's state, current playing and reading entries.
    private let playerContext: AudioPlayerContext

    private let fileStreamProcessor: AudioFileStreamProcessor
    private let playerRenderProcessor: AudioPlayerRenderProcessor
    private let frameFilterProcessor: FrameFilterProcessor

    private let serializationQueue: DispatchQueue
    public let sourceQueue: DispatchQueue

    private let entryProvider: AudioEntryProviding

    var entriesQueue: PlayerQueueEntries
    private var continuation: AudioEntry?

    /// 可选的 PCM 处理器在变速和音效之前运行
    public init(configuration: AudioPlayerConfiguration = .default, pcmProcessor: PCMProcessor? = nil) {
        self.configuration = configuration.normalizeValues()
        let engine = AVAudioEngine()
        audioEngine = engine
        rendererContext = AudioRendererContext(configuration: configuration, outputAudioFormat: outputAudioFormat)
        rendererContext.pcmProcessor = pcmProcessor
        playerContext = AudioPlayerContext()
        entriesQueue = PlayerQueueEntries()

        serializationQueue = DispatchQueue(label: "streaming.core.queue", qos: .userInitiated)
        sourceQueue = DispatchQueue(label: "source.queue", qos: .default)

        entryProvider = AudioEntryProvider(
            networkingClient: NetworkingClient(),
            underlyingQueue: sourceQueue,
            outputAudioFormat: outputAudioFormat
        )

        fileStreamProcessor = AudioFileStreamProcessor(
            playerContext: playerContext,
            rendererContext: rendererContext,
            outputAudioFormat: outputAudioFormat.basicStreamDescription
        )

        playerRenderProcessor = AudioPlayerRenderProcessor(
            playerContext: playerContext,
            rendererContext: rendererContext,
            outputAudioFormat: outputAudioFormat.basicStreamDescription
        )

        frameFilterProcessor = FrameFilterProcessor(
            mixerNodeProvider: {
                engine.mainMixerNode
            }
        )
        configPlayerContext()
        configPlayerNode()
        setupEngine()
    }

    deinit {
        playerContext.audioPlayingEntry?.close()
        clearQueue()
        rendererContext.clean()
    }

    /// 读取消费端的解码代次与采样位置，供后台工作线程丢弃过时结果
    public var pcmPosition: PCMPosition? {
        guard let entry = playerContext.entriesLock.withLock(body: { playerContext.audioPlayingEntry }),
              !entry.seekRequest.lock.withLock(body: { entry.seekRequest.requested }) else { return nil }
        return entry.lock.withLock { PCMPosition(stream: entry.pcmStream, frame: entry.framesState.played) }
    }

    /// 在后台获取当前曲的连续 PCM 窗口，不会额外打开文件或重复请求网络
    public func decodedPCM(from cursor: PCMPosition?, frames: Int) -> DecodedPCM? {
        guard let entry = playerContext.entriesLock.withLock(body: { playerContext.audioPlayingEntry }),
              !entry.seekRequest.lock.withLock(body: { entry.seekRequest.requested }) else { return nil }
        return rendererContext.snapshot(entry: entry, from: cursor, frames: frames)
    }

    /// 仅从已排队的续播项提取首窗，取消或实际交接后不再提供旧数据
    public func decodedContinuation(frames: Int, excluding stream: UUID? = nil) -> DecodedPCM? {
        guard let entry = serializationQueue.sync(execute: { continuation }),
              !entry.discarded.value,
              entry.lock.withLock(body: { entry.pcmStream != stream }) else { return nil }
        return rendererContext.snapshot(entry: entry, from: nil, frames: frames)
    }

    // MARK: Public

    /// Starts the audio playback for the given URL
    ///
    /// - parameter url: A `URL` specifying the audio context to be played
    public func play(url: URL) {
        play(url: url, headers: [:])
    }

    /// Starts the audio playback for the given URL
    ///
    /// - parameter url: A `URL` specifying the audio context to be played.
    /// - parameter headers: A `Dictionary` specifying any additional headers to be pass to the network request.
    public func play(url: URL, headers: [String: String]) {
        let audioEntry = entryProvider.provideAudioEntry(url: url, headers: headers)
        play(audioEntry: audioEntry)
    }
    
    /// Starts the audio playback for the given URL
    ///
    /// - parameter url: A `URL` specifying the audio context to be played.
    /// - parameter httpMethod: A `String` specifying the HTTP method to use (e.g. "GET", "POST").
    /// - parameter httpBody: A "Data" specifying the HTTP request body, if any.
    /// - parameter headers: A `Dictionary` specifying any additional headers to be pass to the network request.
    public func play(url: URL, httpMethod: String?, httpBody: Data?, headers: [String: String]) {
        let audioEntry = entryProvider.provideAudioEntry(url: url, httpMethod: httpMethod, httpBody: httpBody, headers: headers)
        play(audioEntry: audioEntry)
    }

    /// Starts the audio playback for the supplied stream
    ///
    /// - parameter source: A `CoreAudioStreamSource` that will providing streaming data
    /// - parameter entryId: A `String` that provides a unique id for this item
    /// - parameter format: An `AVAudioFormat` the format of this audio source
    public func play(source: CoreAudioStreamSource, entryId: String, format: AVAudioFormat) {
        let audioEntry = AudioEntry(source: source, entryId: AudioEntryId(id: entryId), outputAudioFormat: format)
        play(audioEntry: audioEntry)
    }

    /// 按指定区间解码本地文件，不复制整张专辑。
    public func play(url: URL, segment: Range<Double>) {
        let entry = entryProvider.provideAudioEntry(url: url)
        entry.segment = segment
        play(audioEntry: entry)
    }

    private func play(audioEntry: AudioEntry) {
        audioEntry.delegate = self

        checkRenderWaitingAndNotifyIfNeeded()
        serializationQueue.sync {
            if let continuation { discardContinuation(continuation) }
            clearQueue()
            entriesQueue.enqueue(item: audioEntry, type: .upcoming)
            playerContext.setInternalState(to: .pendingNext)
            do {
                try self.startEngineIfNeeded()
            } catch {
                self.raiseUnexpected(error: .audioSystemError(.engineFailure))
            }
        }

        sourceQueue.async { [weak self] in
            guard let self = self else { return }
            self.processSource()
        }
    }

    public func playNextInQueue() {
        checkRenderWaitingAndNotifyIfNeeded()
        serializationQueue.sync {
            if entriesQueue.count(for: .upcoming) > 0 {
                playerContext.setInternalState(to: .pendingNext)
            }
            do {
                try self.startEngineIfNeeded()
            } catch {
                self.raiseUnexpected(error: .audioSystemError(.engineFailure))
            }
        }

        sourceQueue.async { [weak self] in
            guard let self = self else { return }
            self.processSource()
        }
    }

    /// Queues the specified URL
    ///
    /// - Parameter url: A `URL` specifying the audio content to be played.
    public func queue(url: URL) {
        queue(url: url, headers: [:])
    }

    /// Queues the specified URLs
    ///
    /// - Parameter url: A `URL` specifying the audio content to be played.
    public func queue(urls: [URL]) {
        queue(urls: urls, headers: [:])
    }

    public func queue(url: URL, after afterUrl: URL) {
        queue(url: url, headers: [:], after: afterUrl)
    }

    /// Queues the specified audio stream
    ///
    /// - parameter source: A `CoreAudioStreamSource` that will providing streaming data
    /// - parameter entryId: A `String` that provides a unique id for this item
    /// - parameter format: An `AVAudioFormat` the format of this audio source
    public func queue(source: CoreAudioStreamSource, entryId: String, format: AVAudioFormat) {
        let audioEntry = AudioEntry(source: source, entryId: AudioEntryId(id: entryId), outputAudioFormat: format)
        queue(audioEntry: audioEntry)
    }

    /// 只允许在当前曲还在播放时追加一个本地续播项，返回本次入队的唯一标识
    public func enqueueContinuation(url: URL, segment: Range<Double>? = nil, mix: SongTransition? = nil) -> AudioEntryId? {
        guard url.isFileURL else { return nil }
        let entry = entryProvider.provideAudioEntry(url: url)
        entry.segment = segment
        let accepted = serializationQueue.sync { () -> Bool in
            guard continuation == nil, entriesQueue.isEmpty,
                  let playing = playerContext.entriesLock.withLock(body: { playerContext.audioPlayingEntry }),
                  playerContext.internalState.contains(.running) else { return false }
            if let mix {
                // 预读被延迟或用户拖进交接区间时不跳过下一首开头。
                guard playing.duration() - playing.progress >= mix.duration, let reader = mix.reader else {
                    return false
                }
                entry.primedReader = reader
                entry.resumeAt = mix.resumeAt
                mix.reader = nil
                playing.lock.withLock { playing.outgoingMix = mix }
            }
            continuation = entry
            entry.delegate = self
            entriesQueue.enqueue(item: entry, type: .upcoming)
            return true
        }
        guard accepted else { return nil }
        checkRenderWaitingAndNotifyIfNeeded()
        sourceQueue.async { [weak self] in self?.processSource() }
        return entry.id
    }

    /// 撤销指定的续播项，保留当前曲尚未输出的原始 PCM
    @discardableResult
    public func cancelContinuation(_ id: AudioEntryId) -> Bool {
        serializationQueue.sync {
            guard let entry = continuation, entry.id == id else { return false }
            discardContinuation(entry)
            return true
        }
    }

    /// 在序列化队列内裁掉尾部预读数据，再由音源队列关闭文件
    private func discardContinuation(_ entry: AudioEntry) {
        if let playing = playerContext.entriesLock.withLock(body: { playerContext.audioPlayingEntry }) {
            playing.lock.withLock { playing.outgoingMix = nil }
        }
        continuation = nil
        entry.discarded.write { $0 = true }
        entriesQueue.remove(item: entry, type: .upcoming)
        entriesQueue.remove(item: entry, type: .buffering)
        rendererContext.lock.withLock {
            if let origin = entry.lock.withLock(body: { entry.pcmOrigin }) {
                let keep = UInt32(max(0, origin - rendererContext.consumed))
                let buffer = rendererContext.bufferContext
                buffer.frameUsedCount = min(keep, buffer.frameUsedCount)
            }
        }
        checkRenderWaitingAndNotifyIfNeeded()
        sourceQueue.async { [weak self] in
            guard let self else { return }
            self.entriesQueue.remove(item: entry, type: .buffering)
            if self.playerContext.audioReadingEntry === entry {
                entry.delegate = nil
                entry.close()
                self.fileStreamProcessor.closeFileStreamIfNeeded()
                self.playerContext.entriesLock.withLock { self.playerContext.audioReadingEntry = nil }
            }
            asyncOnMain { [weak self] in
                guard let self else { return }
                self.delegate?.audioPlayerDidCancel(player: self, queuedItems: [entry.id])
            }
            self.processSource()
        }
    }

    /// 备用项失败只撤销续播，当前曲继续播放到自然结束
    private func rejectBufferedEntry(_ entry: AudioEntry) {
        sourceQueue.async { [weak self] in
            self?.cancelContinuation(entry.id)
        }
    }

    public func removeFromQueue(url: URL) {
        serializationQueue.sync {
            if let item = entriesQueue.items(type: .upcoming).first(where: { $0.id.id == url.absoluteString }) {
                entriesQueue.remove(item: item, type: .upcoming)

                if playerContext.audioPlayingEntry?.id.id == item.id.id {
                    stop(clearQueue: false)
                }
            }
        }
        checkRenderWaitingAndNotifyIfNeeded()
        sourceQueue.async { [weak self] in
            self?.processSource()
        }
    }

    /// Queues the specified URL
    ///
    /// - Parameter url: A `URL` specifying the audio content to be played.
    /// - parameter headers: A `Dictionary` specifying any additional headers to be pass to the network request.
    public func queue(url: URL, headers: [String: String], after afterUrl: URL? = nil) {
        let audioEntry = entryProvider.provideAudioEntry(url: url, headers: headers)
        queue(audioEntry: audioEntry, after: afterUrl)
    }

    /// Queues the specified URLs
    ///
    /// - Parameter url: A array of `URL`s specifying the audio content to be played.
    /// - parameter headers: A `Dictionary` specifying any additional headers to be pass to the network request.
    public func queue(urls: [URL], headers: [String: String]) {
        serializationQueue.sync {
            for url in urls {
                let audioEntry = entryProvider.provideAudioEntry(url: url, headers: headers)
                audioEntry.delegate = self
                entriesQueue.enqueue(item: audioEntry, type: .upcoming)
            }
        }
        checkRenderWaitingAndNotifyIfNeeded()
        sourceQueue.async { [weak self] in
            self?.processSource()
        }
    }

    private func queue(audioEntry: AudioEntry, after afterUrl: URL? = nil) {
        serializationQueue.sync {
            audioEntry.delegate = self
            if let afterUrl = afterUrl {
                if let afterUrlEntry = entriesQueue.items(type: .upcoming).first(where: { $0.id.id == afterUrl.absoluteString }) {
                    entriesQueue.insert(item: audioEntry, type: .upcoming, after: afterUrlEntry)
                }
            } else {
                entriesQueue.enqueue(item: audioEntry, type: .upcoming)
            }
        }
        checkRenderWaitingAndNotifyIfNeeded()
        sourceQueue.async { [weak self] in
            self?.processSource()
        }
    }

    /// Stops the audio playback
    public func stop(clearQueue: Bool = true) {
        guard playerContext.internalState != .stopped else { return }

        serializationQueue.sync {
            if let continuation { discardContinuation(continuation) }
            stopEngine(reason: .userAction)
        }
        checkRenderWaitingAndNotifyIfNeeded()
        sourceQueue.async { [weak self] in
            guard let self = self else { return }
            self.playerContext.audioReadingEntry?.delegate = nil
            self.playerContext.audioReadingEntry?.close()
            self.fileStreamProcessor.closeFileStreamIfNeeded()
            if let playingEntry = self.playerContext.audioPlayingEntry {
                self.processFinishPlaying(entry: playingEntry, with: nil)
            }

            if clearQueue {
                self.clearQueue()
            }
            self.playerContext.entriesLock.lock()
            self.playerContext.audioReadingEntry = nil
            self.playerContext.audioPlayingEntry = nil
            self.playerContext.entriesLock.unlock()

            self.processSource()
        }
    }

    /// Pauses the audio playback
    public func pause() {
        if playerContext.internalState != .paused, playerContext.internalState.contains(.running) {
            stateBeforePaused = playerContext.internalState
            playerContext.setInternalState(to: .paused)
            serializationQueue.sync {
                pauseEngine()
            }
            playerContext.audioPlayingEntry?.suspend()
            checkRenderWaitingAndNotifyIfNeeded()
            sourceQueue.async { [weak self] in
                self?.processSource()
            }
        }
    }

    /// Resumes the audio playback, if previous paused
    public func resume() {
        guard playerContext.internalState == .paused else { return }
        playerContext.setInternalState(to: stateBeforePaused)
        serializationQueue.sync {
            do {
                try startEngine()
            } catch {
                Logger.debug("resuming audio engine failed: %@", category: .generic, args: error.localizedDescription)
            }
            if let playingEntry = playerContext.audioReadingEntry {
                if playingEntry.seekRequest.requested {
                    rendererContext.resetBuffers()
                }
                playingEntry.resume()
            }
            startPlayer(resetBuffers: false)
        }
        // 本地文件暂停时会让出音源队列，恢复后从同一解码位置继续
        sourceQueue.async { [weak self] in self?.processSource() }
    }

    /// Seeks the audio to the specified time.
    /// - Parameter time: A `Double` value specifying the time of the requested seek in seconds
    public func seek(to time: Double) {
        guard let playingEntry = playerContext.audioPlayingEntry else {
            return
        }
        playingEntry.seekRequest.lock.lock()
        let alreadyRequestedToSeek = playingEntry.seekRequest.requested
        playingEntry.seekRequest.requested = true
        playingEntry.seekRequest.time = time
        playingEntry.seekRequest.lock.unlock()

        if !alreadyRequestedToSeek {
            playingEntry.seekRequest.version.write { version in
                version += 1
            }
            playingEntry.suspend()
            checkRenderWaitingAndNotifyIfNeeded()
            sourceQueue.async { [weak self] in
                self?.processSource()
            }
        }
    }

    /// Attaches the given `AVAudioNode` to the engine
    /// - Note: The node will be added after the default rate node
    /// - Parameter node: An instance of `AVAudioNode`
    public func attach(node: AVAudioNode) {
        attach(nodes: [node])
    }

    /// Attaches the given `AVAudioNode`s to the engine
    /// - Note: The nodes will be added after the default rate node
    /// - Parameter node: An array of `AVAudioNode` instances
    public func attach(nodes: [AVAudioNode]) {
        for node in nodes {
            customAttachedNodes.append(node)
        }
        nodes.forEach(audioEngine.attach)

        reattachCustomNodes()
    }

    /// Detaches the given `AVAudioNode` from the engine
    /// - Parameter node: An instance of `AVAudioNode`
    public func detach(node: AVAudioNode) {
        guard customAttachedNodes.contains(node) else {
            return
        }
        customAttachedNodes.removeAll(where: { $0 == node })
        audioEngine.detach(node)
        reattachCustomNodes()
    }

    /// Detaches the given `AVAudioNode`s from the engine
    /// - Parameter node: An array of `AVAudioNode` instances
    public func detachCustomAttachedNodes() {
        for node in customAttachedNodes {
            audioEngine.detach(node)
        }
        attachAndConnectDefaultNodes()
    }

    // MARK: Private

    /// Setups the audio engine with manual rendering mode.
    private func setupEngine() {
        do {
            // audio engine must be stop before enabling manualRendering mode.
            audioEngine.stop()
            playerRenderProcessor.renderBlock = audioEngine.manualRenderingBlock

            try audioEngine.enableManualRenderingMode(.realtime,
                                                      format: outputAudioFormat,
                                                      maximumFrameCount: maxFramesPerSlice)

            let inputBlock = { [playerRenderProcessor] frameCount -> UnsafePointer<AudioBufferList>? in
                playerRenderProcessor.inRender(inNumberFrames: frameCount)
            }

            let success = audioEngine.inputNode.setManualRenderingInputPCMFormat(outputAudioFormat,
                                                                                 inputBlock: inputBlock)
            guard success else {
                assertionFailure("failure setting manual rendering mode")
                return
            }
            attachAndConnectDefaultNodes()

            audioEngine.prepare()
            try audioEngine.start()
        } catch {
            Logger.error("⚠️ error setting up audio engine: %@", category: .generic, args: error.localizedDescription)
        }
    }

    /// Creates and configures an `AVAudioUnit` with an output configuration
    /// and assigns it to the `player` variable.
    private func configPlayerNode() {
        AVAudioUnit.createAudioUnit(with: UnitDescriptions.output) { [weak self] result in
            guard let self = self else { return }
            switch result {
            case let .success(unit):
                self.player = unit
                self.playerRenderProcessor.attachCallback(on: unit, audioFormat: self.outputAudioFormat)
            case let .failure(error):
                assertionFailure("couldn't create player unit: \(error)")
                self.raiseUnexpected(error: .audioSystemError(.playerNotFound))
            }
        }
    }

    /// Attaches callbacks to the `playerContext` and `renderProcessor`.
    private func configPlayerContext() {
        playerContext.stateChanged = { [weak self] oldValue, newValue in
            guard let self = self else { return }
            asyncOnMain {
                self.delegate?.audioPlayerStateChanged(player: self, with: newValue, previous: oldValue)
            }
        }

        playerRenderProcessor.audioFinishedPlaying = { [weak self] entry in
            guard let self = self else { return }
            self.serializationQueue.sync {
                var nextEntry = self.entriesQueue.dequeue(type: .buffering)
                if let pending = self.continuation {
                    if nextEntry === pending && pending.lock.withLock(body: { pending.framesState.queued > 0 }) {
                        self.continuation = nil
                    } else {
                        self.discardContinuation(pending)
                        nextEntry = nil
                    }
                }
                self.processFinishPlaying(entry: entry, with: nextEntry)
            }
            self.sourceQueue.async {
                self.processSource()
            }
        }

        fileStreamProcessor.fileStreamCallback = { [weak self] effect in
            guard let self = self else { return }
            switch effect {
            case .processSource:
                self.sourceQueue.async {
                    self.processSource()
                }
            case let .raiseError(error):
                if let entry = self.playerContext.audioReadingEntry, entry !== self.playerContext.audioPlayingEntry {
                    self.rejectBufferedEntry(entry)
                } else {
                    self.raiseUnexpected(error: error)
                }
            }
        }
    }

    /// Attaches and connect nodes to the `AudioEngine`.
    private func attachAndConnectDefaultNodes() {
        audioEngine.attach(rateNode)

        audioEngine.connect(audioEngine.inputNode, to: rateNode, format: nil)
        audioEngine.connect(rateNode, to: audioEngine.mainMixerNode, format: nil)
    }

    private func reattachCustomNodes() {
        audioEngine.connect(audioEngine.inputNode, to: rateNode, format: nil)

        if !customAttachedNodes.isEmpty {
            if let first = customAttachedNodes.first {
                audioEngine.connect(rateNode, to: first, format: nil)
            }
            for index in 0 ..< customAttachedNodes.count - 1 {
                let current = customAttachedNodes[index]
                let next = customAttachedNodes[index + 1]
                let format = current.inputFormat(forBus: 0)
                audioEngine.connect(current, to: next, format: format)
            }
            if let last = customAttachedNodes.last {
                audioEngine.connect(last, to: audioEngine.mainMixerNode, format: nil)
            }
        } else {
            audioEngine.connect(rateNode, to: audioEngine.mainMixerNode, format: nil)
        }
    }

    /// Starts the engine, if not already running.
    ///
    /// - Throws: An `Error` when failed to start the engine.
    private func startEngineIfNeeded() throws {
        guard !isEngineRunning else {
            Logger.debug("engine already running 🛵", category: .generic)
            return
        }
        try startEngine()
    }

    /// Force starts the engine
    ///
    /// - Throws: An `Error` when failed to start the engine.
    private func startEngine() throws {
        try audioEngine.start()
        Logger.debug("engine started 🛵", category: .generic)
    }

    /// Pauses the audio engine and stops the player's hardware
    private func pauseEngine() {
        guard isEngineRunning else { return }
        audioEngine.reset()
        audioEngine.pause()
        player.auAudioUnit.stopHardware()
        Logger.debug("engine paused ⏸", category: .generic)
    }

    /// Stops the audio engine and the player's hardware
    ///
    /// - parameter reason: A value of `AudioPlayerStopReason` indicating the reason the engine stopped.
    private func stopEngine(reason: AudioPlayerStopReason) {
        audioEngine.stop()
        player.auAudioUnit.stopHardware()
        rendererContext.resetBuffers()
        playerContext.setInternalState(to: .stopped)
        playerContext.stopReason.write { $0 = reason }
        Logger.debug("engine stopped 🛑", category: .generic)
    }

    /// Starts the audio player, resetting the buffers if requested
    ///
    /// - parameter resetBuffers: A `Bool` value indicating if the buffers should be reset, prior starting the player.
    private func startPlayer(resetBuffers: Bool) {
        if resetBuffers {
            rendererContext.resetBuffers()
        }
        do {
            try startEngineIfNeeded()
            try player.auAudioUnit.allocateRenderResources()
            try player.auAudioUnit.startHardware()
        } catch {
            stopEngine(reason: .error)
            raiseUnexpected(error: .audioSystemError(.playerStartError))
        }
    }

    /// Processing the `playerContext` state to ensure correct behavior of playing/stop/seek
    private func processSource() {
        dispatchPrecondition(condition: .onQueue(sourceQueue))

        guard playerContext.internalState != .paused else { return }

        let snapshot = playerContext.entriesLock.withLock {
            (reading: playerContext.audioReadingEntry, playing: playerContext.audioPlayingEntry)
        }

        if playerContext.internalState == .pendingNext {
            let entry = entriesQueue.dequeue(type: .upcoming)
            playerContext.setInternalState(to: .waitingForData)
            setCurrentReading(entry: entry, startPlaying: true, shouldClearQueue: true)
            rendererContext.resetBuffers()
        } else if let playingEntry = snapshot.playing,
                  playingEntry.seekRequest.requested,
                  playingEntry != snapshot.reading
        {
            playingEntry.audioStreamState.processedDataFormat = false
            playingEntry.reset()
            if let readingEntry = snapshot.reading {
                readingEntry.delegate = nil
                readingEntry.close()
            }
            if configuration.flushQueueOnSeek {
                playerContext.setInternalState(to: .waitingForDataAfterSeek)
                setCurrentReading(entry: playingEntry, startPlaying: true, shouldClearQueue: true)
            } else {
                entriesQueue.requeueBufferingEntries { audioEntry in
                    audioEntry.reset()
                }
                playerContext.setInternalState(to: .waitingForDataAfterSeek)
                setCurrentReading(entry: playingEntry, startPlaying: true, shouldClearQueue: false)
            }

        } else if snapshot.reading == nil {
            if entriesQueue.count(for: .upcoming) > 0 {
                let entry = entriesQueue.dequeue(type: .upcoming)
                let shouldStartPlaying = snapshot.playing == nil
                if shouldStartPlaying { playerContext.setInternalState(to: .waitingForData) }
                setCurrentReading(entry: entry, startPlaying: shouldStartPlaying, shouldClearQueue: false)
            } else if snapshot.playing == nil {
                if playerContext.internalState != .stopped {
                    stopEngine(reason: .eof)
                }
            }
        }

        if let playingEntry = snapshot.playing,
           playingEntry.audioStreamState.processedDataFormat,
           fileStreamProcessor.readingLocalFile || playingEntry.calculatedBitrate() > 0.0
        {
            let currSeekVersion = playingEntry.seekRequest.version.value
            playingEntry.seekRequest.lock.lock()
            let originalSeekToTimeRequested = playingEntry.seekRequest.requested
            playingEntry.seekRequest.lock.unlock()

            if originalSeekToTimeRequested, playerContext.audioReadingEntry === playingEntry {
                processSeekTime()

                let version = playingEntry.seekRequest.version.value
                if currSeekVersion == version {
                    playingEntry.seekRequest.lock.lock()
                    playingEntry.seekRequest.requested = false
                    playingEntry.seekRequest.lock.unlock()
                }
            }
        }
        if let reading = playerContext.audioReadingEntry, fileStreamProcessor.readLocalFile(reading) {
            finishBuffering(reading)
        }
    }

    private func processSeekTime() {
        assert(playerContext.audioReadingEntry === playerContext.audioPlayingEntry,
               "reading and playing entry must be the same")
        fileStreamProcessor.processSeek()
    }

    private func setCurrentReading(entry: AudioEntry?, startPlaying: Bool, shouldClearQueue: Bool) {
        guard let entry = entry, !entry.discarded.value else { return }
        Logger.debug("Setting current reading entry to: %@", category: .generic, args: entry.debugDescription)
        if startPlaying {
            rendererContext.fillSilenceAudioBuffer()
        }

        fileStreamProcessor.closeFileStreamIfNeeded()

        if let readingEntry = playerContext.audioReadingEntry {
            readingEntry.delegate = nil
            readingEntry.close()
        }

        entry.delegate = self
        playerContext.entriesLock.lock()
        playerContext.audioReadingEntry = entry
        playerContext.entriesLock.unlock()
        if !fileStreamProcessor.openLocalFile(entry) {
            if entry.segment != nil { raiseUnexpected(error: .codecError); return }
            entry.seek(at: 0)
        }

        if startPlaying {
            if shouldClearQueue {
                clearQueue()
            }
            processFinishPlaying(entry: playerContext.audioPlayingEntry, with: entry)
            startPlayer(resetBuffers: true)
        } else {
            entriesQueue.enqueue(item: entry, type: .buffering)
        }
    }

    private func processFinishPlaying(entry: AudioEntry?, with nextEntry: AudioEntry?) {
        let playingEntry = playerContext.entriesLock.withLock { playerContext.audioPlayingEntry }
        guard entry == playingEntry else { return }

        let isPlayingSameItemProbablySeek = playerContext.audioPlayingEntry === nextEntry

        if let nextEntry = nextEntry {
            if !isPlayingSameItemProbablySeek {
                nextEntry.lock.withLock {
                    nextEntry.seekTime = nextEntry.resumeAt
                }
                nextEntry.seekRequest.lock.withLock {
                    nextEntry.seekRequest.requested = false
                }
            }
            playerContext.entriesLock.lock()
            playerContext.audioPlayingEntry = nextEntry
            let playingQueueEntryId = playerContext.audioPlayingEntry?.id ?? AudioEntryId(id: "")
            playerContext.entriesLock.unlock()

            if let entry = entry, !isPlayingSameItemProbablySeek {
                let entryId = entry.id
                let progress = entry.progress
                let duration = entry.duration()
                let reason = stopReason
                asyncOnMain { [weak self] in
                    guard let self else { return }
                    self.delegate?.audioPlayerDidFinishPlaying(
                        player: self,
                        entryId: entryId,
                        stopReason: reason,
                        progress: progress,
                        duration: duration
                    )
                }
            }
            if !isPlayingSameItemProbablySeek {
                if entry == nil || nextEntry.lock.withLock(body: { nextEntry.framesState.queued == 0 }) {
                    playerContext.setInternalState(to: .waitingForData)
                }

                asyncOnMain { [weak self] in
                    guard let self = self else { return }
                    self.delegate?.audioPlayerDidStartPlaying(player: self, with: playingQueueEntryId)
                }
            }
        } else {
            playerContext.entriesLock.lock()
            playerContext.audioPlayingEntry = nil
            playerContext.entriesLock.unlock()
            if let entry = entry, !isPlayingSameItemProbablySeek {
                let entryId = entry.id
                let progress = entry.progress
                let duration = entry.duration()

                sourceQueue.async { [weak self] in
                    guard let self else { return }
                    self.processSource()
                    let reason = self.stopReason
                    asyncOnMain {
                        self.delegate?.audioPlayerDidFinishPlaying(
                            player: self,
                            entryId: entryId,
                            stopReason: reason,
                            progress: progress,
                            duration: duration
                        )
                    }
                }
            }
        }
        sourceQueue.async { [weak self] in
            self?.processSource()
        }
        checkRenderWaitingAndNotifyIfNeeded()
    }

    /// Clears pending queues and informs the delegate
    private func clearQueue() {
        let pendingItems = entriesQueue.pendingEntriesId()
        entriesQueue.removeAll()
        if !pendingItems.isEmpty {
            asyncOnMain { [weak self] in
                guard let self = self else { return }
                self.delegate?.audioPlayerDidCancel(player: self, queuedItems: pendingItems)
            }
        }
    }

    /// Signals the packet process
    private func checkRenderWaitingAndNotifyIfNeeded() {
        if rendererContext.waiting.value {
            rendererContext.packetsSemaphore.signal()
        }
    }

    private func raiseUnexpected(error: AudioPlayerError) {
        playerContext.setInternalState(to: .error)
        asyncOnMain { [weak self] in
            guard let self = self else { return }
            self.delegate?.audioPlayerUnexpectedError(player: self, error: error)
        }
        Logger.error("Error: %@", category: .generic, args: error.localizedDescription)
    }
}

extension AudioPlayer: AudioStreamSourceDelegate {
    public func dataAvailable(source: CoreAudioStreamSource, data: Data) {
        guard let readingEntry = playerContext.audioReadingEntry, readingEntry.has(same: source),
              !readingEntry.discarded.value else { return }

        if !fileStreamProcessor.isFileStreamOpen {
            let openFileStreamStatus = fileStreamProcessor.openFileStream(with: source.audioFileHint)
            guard openFileStreamStatus == noErr else {
                if readingEntry !== playerContext.audioPlayingEntry {
                    rejectBufferedEntry(readingEntry)
                    return
                }
                let streamError = AudioFileStreamError(status: openFileStreamStatus)
                raiseUnexpected(error: .audioSystemError(.fileStreamError(streamError)))
                return
            }
        }

        if fileStreamProcessor.isFileStreamOpen {
            let streamBytesStatus = fileStreamProcessor.parseFileStreamBytes(data: data)
            guard streamBytesStatus == noErr else {
                if let playingEntry = playerContext.audioPlayingEntry, playingEntry.has(same: source) {
                    let streamBytesError = AudioFileStreamError(status: streamBytesStatus)
                    raiseUnexpected(error: .streamParseBytesFailure(streamBytesError))
                } else {
                    rejectBufferedEntry(readingEntry)
                }
                return
            }

            if playerContext.audioReadingEntry == nil {
                source.close()
            }
        }
    }

    public func errorOccurred(source: CoreAudioStreamSource, error: Error) {
        guard let entry = playerContext.audioReadingEntry, entry.has(same: source) else { return }
        if entry !== playerContext.audioPlayingEntry { rejectBufferedEntry(entry); return }
        raiseUnexpected(error: .networkError(.failure(error)))
    }

    public func endOfFileOccurred(source: CoreAudioStreamSource) {
        let hasSameSource = playerContext.audioReadingEntry?.has(same: source) ?? false
        guard playerContext.audioReadingEntry == nil || hasSameSource else {
            source.delegate = nil
            source.close()
            return
        }
        guard let entry = playerContext.audioReadingEntry else {
            source.delegate = nil
            source.close()
            return
        }
        fileStreamProcessor.finishDecoding(entry)
        finishBuffering(entry)
    }

    /// 两种解码路径共用同一曲尾标记，只在所有有效帧已入队后通知上层
    private func finishBuffering(_ readingEntry: AudioEntry) {
        guard !readingEntry.discarded.value else { return }
        let itemId = readingEntry.id
        asyncOnMain { [weak self] in
            guard let self else { return }
            self.delegate?.audioPlayerDidFinishBuffering(player: self, with: itemId)
        }
        readingEntry.lock.lock()
        readingEntry.framesState.lastFrameQueued = readingEntry.framesState.queued
        let empty = readingEntry.framesState.queued == 0
        readingEntry.lock.unlock()
        if empty && readingEntry !== playerContext.audioPlayingEntry { rejectBufferedEntry(readingEntry) }

        readingEntry.delegate = nil
        readingEntry.close()

        playerContext.entriesLock.lock()
        playerContext.audioReadingEntry = nil
        playerContext.entriesLock.unlock()

        sourceQueue.async { [weak self] in
            guard let self = self else { return }
            self.processSource()
        }
    }

    public func metadataReceived(data: [String: String]) {
        asyncOnMain { [weak self] in
            guard let self = self else { return }
            self.delegate?.audioPlayerDidReadMetadata(player: self, metadata: data)
        }
    }
}
