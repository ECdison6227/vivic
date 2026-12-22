import Darwin
import Foundation

// Network byte order UInt32 length (type + payload), UInt8 type, payload.
// A connection owns exactly one recording. A slow/closed reader releases it.
private struct Command: Decodable {
    let action: String
    let meetingId: String?
    let includeMic: Bool?
    let excludePids: [pid_t]?
}

final class Peer {
    let fd: Int32
    private let reader: DispatchSourceRead
    private let writer: DispatchSourceWrite
    private var writerSuspended = true
    private var buffer = Data()
    private var sendQueue = Data()
    private static let maxSendQueueBytes = 1_048_576 // ~32s of 16kHz Int16 mono PCM
    private var capture: Capture?
    private var closed = false
    private var disconnectAfterDrain = false
    private var meetingId: String?

    init(_ fd: Int32) {
        self.fd = fd
        var sndbuf: Int32 = 524_288
        setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &sndbuf, socklen_t(MemoryLayout<Int32>.size))
        let flags = fcntl(fd, F_GETFL, 0)
        if flags >= 0 { _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK) }
        reader = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        writer = DispatchSource.makeWriteSource(fileDescriptor: fd, queue: .main)
        let closeGroup = DispatchGroup()
        closeGroup.enter()
        closeGroup.enter()
        closeGroup.notify(queue: .main) { Darwin.close(fd) }
        reader.setEventHandler { [weak self] in self?.readCommands() }
        reader.setCancelHandler { closeGroup.leave() }
        writer.setEventHandler { [weak self] in self?.drainQueue() }
        writer.setCancelHandler { closeGroup.leave() }
        reader.resume()
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
            if self?.capture == nil { self?.disconnect() }
        }
    }

    func disconnect() {
        guard !closed else { return }
        closed = true
        sendQueue.removeAll(keepingCapacity: false)
        if writerSuspended { writer.resume(); writerSuspended = false }
        writer.cancel()
        reader.cancel()
        capture?.stop(flush: false)
        capture = nil
        if current === self { current = nil }
    }

    private func sendFrame(_ type: UInt8, _ body: Data) {
        guard !closed else { return }
        var length = UInt32(body.count + 1).bigEndian
        var frame = Data(bytes: &length, count: 4)
        frame.append(type)
        frame.append(body)
        if sendQueue.count + frame.count > Self.maxSendQueueBytes {
            disconnect()
            return
        }
        sendQueue.append(frame)
        drainQueue()
    }

    private func drainQueue() {
        guard !closed else { return }
        while !sendQueue.isEmpty {
            let sent = sendQueue.withUnsafeBytes { ptr -> Int in
                guard let base = ptr.baseAddress else { return 0 }
                return send(fd, base, sendQueue.count, MSG_DONTWAIT)
            }
            if sent > 0 {
                sendQueue.removeFirst(sent)
                continue
            }
            if sent < 0 && errno == EINTR { continue }
            if sent < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) {
                if writerSuspended { writer.resume(); writerSuspended = false }
                return
            }
            disconnect()
            return
        }
        if !writerSuspended {
            writer.suspend()
            writerSuspended = true
        }
        if disconnectAfterDrain { disconnect() }
    }

    private func event(_ values: [String: Any]) {
        var json = values
        json["meetingId"] = meetingId
        let terminal = (values["event"] as? String).map { ["error", "permission", "stopped"].contains($0) } ?? false
        if terminal { disconnectAfterDrain = true }
        if let data = try? JSONSerialization.data(withJSONObject: json) { sendFrame(1, data) }
        if terminal && sendQueue.isEmpty { disconnect() }
    }

    private func readCommands() {
        var chunk = [UInt8](repeating: 0, count: 4096)
        let n = recv(fd, &chunk, chunk.count, MSG_DONTWAIT)
        if n < 0 && (errno == EAGAIN || errno == EINTR) { return }
        guard n > 0 else { disconnect(); return }
        buffer.append(contentsOf: chunk.prefix(n))
        while !closed && buffer.count >= 5 {
            let length = Int(buffer.prefix(4).reduce(UInt32(0)) { ($0 << 8) | UInt32($1) })
            guard length >= 2, length <= 16385, buffer[buffer.startIndex + 4] == 1 else {
                event(["event": "error", "message": "收音指令帧无效"])
                return
            }
            guard buffer.count >= 4 + length else { return }
            let body = buffer.dropFirst(5).prefix(length - 1)
            buffer.removeFirst(4 + length)
            do { try execute(JSONDecoder().decode(Command.self, from: body)) }
            catch {
                let reason = error as? CaptureFailure
                event(["event": reason?.permission == true ? "permission" : "error",
                       "message": reason?.message ?? "收音指令无效"])
            }
        }
    }

    private func execute(_ command: Command) throws {
        if command.action == "start" {
            let pids = command.excludePids ?? []
            guard capture == nil, let id = command.meetingId, !id.isEmpty, id.utf8.count <= 64,
                  pids.count <= 128, pids.allSatisfy({ $0 > 0 }) else { throw CaptureFailure("收音参数无效") }
            meetingId = id
            let session = Capture(includeMic: command.includeMic ?? false, excludePids: pids,
                                  event: { [weak self] in self?.event($0) },
                                  audio: { [weak self] in self?.sendFrame(2, $0) })
            capture = session
            try session.start()
            return
        }
        guard let capture, command.meetingId == nil || command.meetingId == meetingId else {
            throw CaptureFailure("未在录制该会议")
        }
        switch command.action {
        case "pause": try capture.setPaused(true)
        case "resume": try capture.setPaused(false)
        case "stop":
            capture.stop(flush: true)
            event(["event": "stopped"])
        default: throw CaptureFailure("未知收音指令")
        }
    }
}

var current: Peer?

