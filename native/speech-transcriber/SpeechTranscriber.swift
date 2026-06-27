import AVFoundation
import Foundation

enum TranscriberError: LocalizedError {
    case missingLiveArguments
    case missingRealtimeClientSecret
    case microphoneDenied
    case realtimeConnectionFailed
    case liveFailed(String)

    var errorDescription: String? {
        switch self {
        case .missingLiveArguments:
            return "Missing live transcription arguments."
        case .missingRealtimeClientSecret:
            return "Realtime transcription client secret is not configured."
        case .microphoneDenied:
            return "Microphone access is blocked in System Settings."
        case .realtimeConnectionFailed:
            return "Could not connect to OpenAI realtime transcription."
        case .liveFailed(let message):
            return message
        }
    }
}

struct ErrorPayload: Encodable {
    let error: String
}

struct LiveEvent: Encodable {
    let type: String
    let transcript: String?
    let level: Double?
    let error: String?
    let recordingStartedAt: String?
    let recordingStoppedAt: String?
    let recordingDurationMs: Int?
    let recordingSizeBytes: Int?
    let recordingMimeType: String?

    init(
        type: String,
        transcript: String? = nil,
        level: Double? = nil,
        error: String? = nil,
        recordingStartedAt: String? = nil,
        recordingStoppedAt: String? = nil,
        recordingDurationMs: Int? = nil,
        recordingSizeBytes: Int? = nil,
        recordingMimeType: String? = nil
    ) {
        self.type = type
        self.transcript = transcript
        self.level = level
        self.error = error
        self.recordingStartedAt = recordingStartedAt
        self.recordingStoppedAt = recordingStoppedAt
        self.recordingDurationMs = recordingDurationMs
        self.recordingSizeBytes = recordingSizeBytes
        self.recordingMimeType = recordingMimeType
    }
}

final class EventWriter: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.speakeasy.speech-transcriber.events")
    private let encoder = JSONEncoder()
    private let handle: FileHandle

    init(url: URL) throws {
        FileManager.default.createFile(atPath: url.path, contents: nil)
        self.handle = try FileHandle(forWritingTo: url)
    }

    func emit(_ event: LiveEvent) {
        queue.async {
            do {
                let data = try self.encoder.encode(event)
                self.handle.write(data)
                self.handle.write(Data([0x0A]))
            } catch {
                let fallback = #"{"type":"error","error":"Could not encode transcription event."}"#
                self.handle.write(Data(fallback.utf8))
                self.handle.write(Data([0x0A]))
            }
        }
    }

    func close() {
        queue.sync {
            try? self.handle.close()
        }
    }
}

final class LiveState: @unchecked Sendable {
    private let lock = NSLock()
    private var latestTranscript = ""
    private var finalResultSeen = false
    private var errorMessage: String?
    private var lastLevelEmission = Date.distantPast

    func appendDelta(_ delta: String) -> String {
        lock.lock()
        latestTranscript += delta
        let transcript = latestTranscript
        lock.unlock()
        return transcript
    }

    func setFinalTranscript(_ transcript: String) {
        lock.lock()
        latestTranscript = transcript
        finalResultSeen = true
        lock.unlock()
    }

    func transcript() -> String {
        lock.lock()
        defer { lock.unlock() }
        return latestTranscript
    }

    func hasFinalResult() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return finalResultSeen
    }

    func setError(_ message: String) {
        lock.lock()
        if errorMessage == nil {
            errorMessage = message
        }
        lock.unlock()
    }

    func error() -> String? {
        lock.lock()
        defer { lock.unlock() }
        return errorMessage
    }

    func shouldEmitLevel() -> Bool {
        lock.lock()
        defer { lock.unlock() }

        let now = Date()
        if now.timeIntervalSince(lastLevelEmission) >= 0.075 {
            lastLevelEmission = now
            return true
        }

        return false
    }

    func waitForFinalResult(timeoutSeconds: TimeInterval) async throws {
        let deadline = Date().addingTimeInterval(timeoutSeconds)

        while Date() < deadline, !hasFinalResult(), error() == nil {
            try await Task.sleep(nanoseconds: 100_000_000)
        }
    }
}

final class OpenAIRealtimeTranscriptionClient: @unchecked Sendable {
    private static let pcmSampleRate = 24_000
    private static let pcmBytesPerFrame = MemoryLayout<Int16>.size
    private static let minimumCommitAudioMs = 100
    private static let minimumCommitAudioBytes = pcmSampleRate * pcmBytesPerFrame * minimumCommitAudioMs / 1000
    private static let maxPendingAudioBytes = pcmSampleRate * pcmBytesPerFrame * 10
    private static let transcriptionModel = "gpt-realtime-whisper"

    private let webSocket: URLSessionWebSocketTask
    private let sendQueue = DispatchQueue(label: "com.speakeasy.openai-realtime.send")
    private let writer: EventWriter
    private let state: LiveState
    private var receiveTask: Task<Void, Never>?
    private var audioStreamingEnabled = false
    private var appendedAudioBytes = 0
    private var pendingAudioChunks: [(audio: String, byteCount: Int)] = []
    private var pendingAudioByteCount = 0

    init(clientSecret: String, writer: EventWriter, state: LiveState) throws {
        guard let url = URL(string: "wss://api.openai.com/v1/realtime?intent=transcription") else {
            throw TranscriberError.realtimeConnectionFailed
        }

        var request = URLRequest(url: url)
        request.addValue("Bearer \(clientSecret)", forHTTPHeaderField: "Authorization")

        self.webSocket = URLSession(configuration: .ephemeral).webSocketTask(with: request)
        self.writer = writer
        self.state = state
    }

    func connect(languageCode: String) async {
        webSocket.resume()
        startReceiving()
        let sessionUpdate: [String: Any] = [
            "type": "session.update",
            "session": [
                "type": "transcription",
                "audio": [
                    "input": [
                        "format": [
                            "type": "audio/pcm",
                            "rate": 24000
                        ],
                        "transcription": [
                            "model": Self.transcriptionModel,
                            "language": languageCode,
                            "delay": "low"
                        ]
                    ]
                ]
            ]
        ]

        await withCheckedContinuation { continuation in
            sendQueue.async {
                self.sendEvent(sessionUpdate)
                self.audioStreamingEnabled = true
                self.drainPendingAudio()
                continuation.resume()
            }
        }
    }

    func enqueueAudio(_ pcm16Data: Data) {
        guard !pcm16Data.isEmpty else {
            return
        }

        let audio = pcm16Data.base64EncodedString()
        let byteCount = pcm16Data.count
        sendQueue.async {
            if self.audioStreamingEnabled {
                self.sendAudioAppend(audio: audio, byteCount: byteCount)
            } else {
                self.pendingAudioChunks.append((audio: audio, byteCount: byteCount))
                self.pendingAudioByteCount += byteCount
                self.trimPendingAudioIfNeeded()
            }
        }
    }

    func commitAudioIfReady() async -> Bool {
        await withCheckedContinuation { continuation in
            sendQueue.async {
                guard self.appendedAudioBytes > 0 else {
                    continuation.resume(returning: false)
                    return
                }

                if self.appendedAudioBytes < Self.minimumCommitAudioBytes {
                    self.appendSilence(byteCount: Self.minimumCommitAudioBytes - self.appendedAudioBytes)
                }

                self.sendEvent(["type": "input_audio_buffer.commit"])
                continuation.resume(returning: true)
            }
        }
    }

    func close() {
        receiveTask?.cancel()
        webSocket.cancel(with: .goingAway, reason: nil)
    }

    func flush() async {
        await withCheckedContinuation { continuation in
            sendQueue.async {
                continuation.resume()
            }
        }
    }

    private func sendAudioAppend(audio: String, byteCount: Int) {
        appendedAudioBytes += byteCount
        sendEvent([
            "type": "input_audio_buffer.append",
            "audio": audio
        ])
    }

    private func appendSilence(byteCount: Int) {
        guard byteCount > 0 else {
            return
        }

        sendAudioAppend(
            audio: Data(repeating: 0, count: byteCount).base64EncodedString(),
            byteCount: byteCount
        )
    }

    private func drainPendingAudio() {
        for chunk in pendingAudioChunks {
            sendAudioAppend(audio: chunk.audio, byteCount: chunk.byteCount)
        }

        pendingAudioChunks.removeAll(keepingCapacity: true)
        pendingAudioByteCount = 0
    }

    private func trimPendingAudioIfNeeded() {
        while pendingAudioByteCount > Self.maxPendingAudioBytes, !pendingAudioChunks.isEmpty {
            let removed = pendingAudioChunks.removeFirst()
            pendingAudioByteCount -= removed.byteCount
        }
    }

    private func sendEvent(_ payload: [String: Any]) {
        do {
            let data = try JSONSerialization.data(withJSONObject: payload)
            guard let message = String(data: data, encoding: .utf8) else {
                throw TranscriberError.liveFailed("Could not encode OpenAI realtime event.")
            }

            let semaphore = DispatchSemaphore(value: 0)
            webSocket.send(.string(message)) { error in
                if let error {
                    let message = error.localizedDescription
                    self.state.setError(message)
                    self.writer.emit(LiveEvent(type: "error", error: message))
                }
                semaphore.signal()
            }
            semaphore.wait()
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            state.setError(message)
            writer.emit(LiveEvent(type: "error", error: message))
        }
    }

    private func startReceiving() {
        receiveTask = Task { [webSocket, writer, state] in
            while !Task.isCancelled {
                do {
                    let message = try await webSocket.receive()
                    switch message {
                    case .string(let text):
                        Self.handleServerEvent(text, writer: writer, state: state)
                    case .data(let data):
                        if let text = String(data: data, encoding: .utf8) {
                            Self.handleServerEvent(text, writer: writer, state: state)
                        }
                    @unknown default:
                        break
                    }
                } catch {
                    if !Task.isCancelled, state.error() == nil, !state.hasFinalResult() {
                        let message = error.localizedDescription
                        state.setError(message)
                        writer.emit(LiveEvent(type: "error", error: message))
                    }
                    break
                }
            }
        }
    }

    private static func handleServerEvent(_ text: String, writer: EventWriter, state: LiveState) {
        guard
            let data = text.data(using: .utf8),
            let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let type = event["type"] as? String
        else {
            return
        }

        switch type {
        case "conversation.item.input_audio_transcription.delta":
            guard let delta = event["delta"] as? String, !delta.isEmpty else {
                return
            }
            let transcript = state.appendDelta(delta)
            writer.emit(LiveEvent(type: "partial", transcript: transcript))

        case "conversation.item.input_audio_transcription.completed":
            let transcript = event["transcript"] as? String ?? state.transcript()
            state.setFinalTranscript(transcript)
            writer.emit(LiveEvent(type: "final", transcript: transcript))

        case "conversation.item.input_audio_transcription.failed":
            let message = serverErrorMessage(from: event) ?? "OpenAI realtime transcription failed."
            state.setError(message)
            writer.emit(LiveEvent(type: "error", error: message))

        case "error":
            let message = serverErrorMessage(from: event) ?? "OpenAI realtime transcription failed."
            state.setError(message)
            writer.emit(LiveEvent(type: "error", error: message))

        default:
            break
        }
    }

    private static func serverErrorMessage(from event: [String: Any]) -> String? {
        if let error = event["error"] as? [String: Any] {
            return error["message"] as? String
        }

        return event["message"] as? String
    }
}

@main
struct SpeechTranscriberCLI {
    static func main() async {
        do {
            if CommandLine.arguments.count >= 2, CommandLine.arguments[1] == "stream" {
                guard CommandLine.arguments.count >= 7 else {
                    throw TranscriberError.missingLiveArguments
                }

                try await streamLiveTranscription(
                    eventsURL: URL(fileURLWithPath: CommandLine.arguments[2]),
                    stopURL: URL(fileURLWithPath: CommandLine.arguments[3]),
                    localeIdentifier: CommandLine.arguments[4],
                    recordingURL: URL(fileURLWithPath: CommandLine.arguments[5]),
                    clientSecretURL: URL(fileURLWithPath: CommandLine.arguments[6])
                )
                return
            }

            throw TranscriberError.missingLiveArguments
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            let outputURL = CommandLine.arguments.count >= 4 && CommandLine.arguments[1] != "stream"
                ? URL(fileURLWithPath: CommandLine.arguments[3])
                : nil
            try? writeJSON(ErrorPayload(error: message), to: outputURL)
            exit(1)
        }
    }

    static func requestMicrophoneAccess() async -> Bool {
        await withCheckedContinuation { continuation in
            AVCaptureDevice.requestAccess(for: .audio) { granted in
                continuation.resume(returning: granted)
            }
        }
    }

    static func assertPermissions() async throws {
        let microphoneAllowed = await requestMicrophoneAccess()
        guard microphoneAllowed else {
            throw TranscriberError.microphoneDenied
        }
    }

    static func streamLiveTranscription(
        eventsURL: URL,
        stopURL: URL,
        localeIdentifier: String,
        recordingURL: URL,
        clientSecretURL: URL
    ) async throws {
        let writer = try EventWriter(url: eventsURL)
        defer { writer.close() }

        let clientSecret = try readRealtimeClientSecret(from: clientSecretURL)
        let languageCode = openAILanguageCode(from: localeIdentifier)

        do {
            try await assertPermissions()

            let state = LiveState()
            let client = try OpenAIRealtimeTranscriptionClient(
                clientSecret: clientSecret,
                writer: writer,
                state: state
            )

            let audioEngine = AVAudioEngine()
            let inputNode = audioEngine.inputNode
            let inputFormat = inputNode.outputFormat(forBus: 0)
            let recordingFile = try AVAudioFile(forWriting: recordingURL, settings: inputFormat.settings)
            let tapBufferFrameCount: AVAudioFrameCount = 1024
            let startedAt = Date()
            let startedAtString = isoString(startedAt)
            var isAudioCaptureActive = false

            func stopAudioCapture() {
                guard isAudioCaptureActive else {
                    return
                }

                inputNode.removeTap(onBus: 0)
                audioEngine.stop()
                isAudioCaptureActive = false
            }

            inputNode.installTap(onBus: 0, bufferSize: tapBufferFrameCount, format: inputFormat) { buffer, _ in
                if let pcmData = pcm16Mono24kData(from: buffer) {
                    client.enqueueAudio(pcmData)
                }
                try? recordingFile.write(from: buffer)

                if state.shouldEmitLevel(), let level = audioLevel(buffer: buffer) {
                    writer.emit(LiveEvent(type: "level", level: level))
                }
            }
            isAudioCaptureActive = true
            defer {
                stopAudioCapture()
            }

            audioEngine.prepare()
            try audioEngine.start()
            writer.emit(LiveEvent(type: "ready", recordingStartedAt: startedAtString))
            await client.connect(languageCode: languageCode)

            while !FileManager.default.fileExists(atPath: stopURL.path), state.error() == nil {
                try await Task.sleep(nanoseconds: 100_000_000)
            }

            stopAudioCapture()
            try await Task.sleep(nanoseconds: 200_000_000)
            await client.flush()

            if let error = state.error() {
                client.close()
                throw TranscriberError.liveFailed(error)
            }

            let didCommitAudio = await client.commitAudioIfReady()
            if didCommitAudio {
                try await state.waitForFinalResult(timeoutSeconds: 8.0)
            }
            client.close()

            if let error = state.error() {
                throw TranscriberError.liveFailed(error)
            }

            let stoppedAt = Date()
            let attributes = try? FileManager.default.attributesOfItem(atPath: recordingURL.path)
            let size = attributes?[.size] as? Int ?? 0
            writer.emit(LiveEvent(
                type: "complete",
                transcript: state.transcript(),
                recordingStartedAt: startedAtString,
                recordingStoppedAt: isoString(stoppedAt),
                recordingDurationMs: Int(stoppedAt.timeIntervalSince(startedAt) * 1000),
                recordingSizeBytes: size,
                recordingMimeType: "audio/wav"
            ))
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            writer.emit(LiveEvent(type: "error", error: message))
            throw error
        }
    }

    static func readRealtimeClientSecret(from url: URL) throws -> String {
        defer {
            try? FileManager.default.removeItem(at: url)
        }

        let clientSecret = try String(contentsOf: url, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)

        guard !clientSecret.isEmpty else {
            throw TranscriberError.missingRealtimeClientSecret
        }

        return clientSecret
    }

    static func openAILanguageCode(from localeIdentifier: String) -> String {
        let normalized = localeIdentifier.replacingOccurrences(of: "_", with: "-")
        return normalized.split(separator: "-").first.map(String.init) ?? "en"
    }

    static func pcm16Mono24kData(from buffer: AVAudioPCMBuffer) -> Data? {
        guard
            let outputFormat = AVAudioFormat(
                commonFormat: .pcmFormatInt16,
                sampleRate: 24_000,
                channels: 1,
                interleaved: true
            ),
            let converter = AVAudioConverter(from: buffer.format, to: outputFormat)
        else {
            return nil
        }

        let ratio = 24_000 / buffer.format.sampleRate
        let frameCapacity = max(1, AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 16)
        guard let outputBuffer = AVAudioPCMBuffer(
            pcmFormat: outputFormat,
            frameCapacity: frameCapacity
        ) else {
            return nil
        }

        var didProvideInput = false
        var conversionError: NSError?
        converter.convert(to: outputBuffer, error: &conversionError) { _, status in
            if didProvideInput {
                status.pointee = .noDataNow
                return nil
            }

            didProvideInput = true
            status.pointee = .haveData
            return buffer
        }

        guard conversionError == nil, let channelData = outputBuffer.int16ChannelData?[0] else {
            return nil
        }

        return Data(bytes: channelData, count: Int(outputBuffer.frameLength) * MemoryLayout<Int16>.size)
    }

    static func audioLevel(buffer: AVAudioPCMBuffer) -> Double? {
        guard let channelData = buffer.floatChannelData else {
            return nil
        }

        let frameLength = Int(buffer.frameLength)
        guard frameLength > 0 else {
            return nil
        }

        let samples = channelData[0]
        var sumSquares: Float = 0
        for index in 0..<frameLength {
            let sample = samples[index]
            sumSquares += sample * sample
        }

        let rms = sqrt(sumSquares / Float(frameLength))
        return min(1, Double(rms) * 6)
    }

    static func isoString(_ date: Date) -> String {
        ISO8601DateFormatter().string(from: date)
    }

    static func writeJSON<T: Encodable>(_ payload: T, to outputURL: URL?) throws {
        let data = try JSONEncoder().encode(payload)

        if let outputURL {
            try data.write(to: outputURL)
        } else {
            FileHandle.standardOutput.write(data)
            FileHandle.standardOutput.write(Data([0x0A]))
        }
    }
}
