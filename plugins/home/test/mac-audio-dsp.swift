// From lib/mac-audio-tap after build.sh --build-only:
// swiftc -target arm64-apple-macosx14.2 -module-cache-path build/cache -import-objc-header Ring.h Audio.swift Peer.swift ../../test/mac-audio-dsp.swift -o build/dsp-test && build/dsp-test
import AVFoundation

@main
enum AudioChecks {
    static func main() throws {
        // Four seconds of a 500 Hz stereo sine. Cross the physical ring end
        // multiple times without opening any device or requesting permissions.
        for rate in [8000, 16000, 44100, 48000, 96000] {
            let stream = try Input(rate: Double(rate))
            var wave = [Float]()
            for offset in stride(from: 0, to: 4 * rate, by: 512) {
                var chunk = [Float]()
                for i in offset..<min(offset + 512, 4 * rate) {
                    let value = Float(sin(2 * .pi * 500 * Double(i) / Double(rate)))
                    chunk.append(value)
                    chunk.append(value * 0.5)
                }
                chunk.withUnsafeMutableBytes { data in
                    let buffer = AudioBuffer(mNumberChannels: 2, mDataByteSize: UInt32(data.count), mData: data.baseAddress)
                    var list = AudioBufferList(mNumberBuffers: 1, mBuffers: buffer)
                    precondition(ringInput(0, nil, &list, nil, nil, nil, stream.ring) == noErr)
                }
                try stream.read()
                wave.append(contentsOf: stream.samples)
                stream.samples.removeAll(keepingCapacity: true)
            }
            try stream.read(final: true)
            wave.append(contentsOf: stream.samples)
            let crossings = zip(wave, wave.dropFirst()).filter { $0 < 0 && $1 >= 0 }.count
            print("0–4s, input", rate, "output frames", wave.count, "upward crossings", crossings)
            precondition(abs(wave.count - 64000) <= 16 && abs(crossings - 2000) <= 2)
            precondition(abs(wave[1000...2000].max()! - 0.75) < 0.02)
        }
        let system = try Input(rate: 48000)
        let mic = try Input(rate: 44100)
        var mixer = Mixer()
        var levels = 0, warnings = 0
        func event(_ message: [String: Any]) {
            switch message["event"] as? String {
            case "level":
                levels += 1
                precondition((0...1).contains(message["level"] as! Float))
            case "no_system_audio":
                precondition(message["message"] as? String == "电脑当前暂无声音")
                warnings += 1
            default: preconditionFailure("Unexpected event")
            }
        }
        for i in 0..<301 {
            mic.samples = [Float](repeating: 0.6, count: 320)
            let pcm = mixer.mix(system, mic: mic, count: 320, event: event)
            precondition(pcm.count == 640 && pcm[0] | pcm[1] != 0)
            precondition(warnings == (i >= 299 ? 1 : 0))
        }
        precondition(levels == 30)
        system.samples = [1, -1, .nan]
        mic.samples = [1, -1, 0]
        let data = mixer.mix(system, mic: mic, count: 3, event: event)
        let values = data.withUnsafeBytes { bytes in (0..<3).map { i in bytes.loadUnaligned(fromByteOffset: i * 2, as: Int16.self) } }
        precondition(values[0] > 30000 && values[0] < 32767 && values[1] == -values[0] && values[2] == 0)
        print("0–6.02s: mic-only, 30 levels, one silence warning at 6.00s; limiter OK")
        // Test the actual Swift command parser / writer over a local socket
        // pair, with no launchd, listener or live capture.
        var sockets = [Int32](repeating: -1, count: 2)
        precondition(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
        current = Peer(sockets[0])
        let fd = sockets[1]
        DispatchQueue.global().async {
            let command = Data(#"{"action":"pause"}"#.utf8)
            var wire = Data([0, 0, 0, UInt8(command.count + 1), 1])
            wire.append(command)
            wire.withUnsafeBytes { raw in
                precondition(send(fd, raw.baseAddress, 2, 0) == 2)
                usleep(10000)
                precondition(send(fd, raw.baseAddress! + 2, raw.count - 2, 0) == raw.count - 2)
            }
            var reply = [UInt8](repeating: 0, count: 512)
            let n = recv(fd, &reply, reply.count, MSG_WAITALL)
            precondition(n > 5 && reply[4] == 1 && Int(reply[3]) + 4 == n)
            let body = try! JSONDecoder().decode([String: String].self, from: Data(reply[5..<n]))
            precondition(body == ["event": "error", "message": "未在录制该会议"])
            close(fd)
            DispatchQueue.main.async {
                precondition(current == nil)
                print("Unix socketpair: split frame, JSON rejection and automatic disconnection OK")
                exit(0)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { exit(2) }
        dispatchMain()
    }
}
