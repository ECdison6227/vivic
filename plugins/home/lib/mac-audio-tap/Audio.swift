import AVFoundation
import CoreAudio
import IOKit.pwr_mgt

struct CaptureFailure: Error {
    let message: String
    let permission: Bool
    init(_ message: String, permission: Bool = false) {
        self.message = message
        self.permission = permission
    }
}

private let hardware = AudioObjectID(kAudioObjectSystemObject)

private func address(_ selector: AudioObjectPropertySelector,
                     _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

private func check(_ status: OSStatus, _ message: String, permission: Bool = false) throws {
    if status != noErr { throw CaptureFailure("\(message)（\(status)）", permission: permission) }
}

private func processObject(_ pid: pid_t) -> AudioObjectID? {
    var id: AudioObjectID = 0, size = UInt32(MemoryLayout<AudioObjectID>.size), pid = pid
    var property = address(kAudioHardwarePropertyTranslatePIDToProcessObject)
    let status = AudioObjectGetPropertyData(hardware, &property, UInt32(MemoryLayout<pid_t>.size), &pid, &size, &id)
    return status == noErr && id != 0 ? id : nil
}

private func defaultMic() -> AudioObjectID? {
    var id: AudioObjectID = 0, size = UInt32(MemoryLayout<AudioObjectID>.size)
    var property = address(kAudioHardwarePropertyDefaultInputDevice)
    return AudioObjectGetPropertyData(hardware, &property, 0, nil, &size, &id) == noErr && id != 0 ? id : nil
}

// AudioConverter runs off the HAL thread. Preserve its filter state between reads.
final class Input {
    private var device: AudioDeviceID = 0
    let ring: UnsafeMutablePointer<SampleRing>
    private var proc: AudioDeviceIOProcID?
    private let input: AVAudioPCMBuffer
    private let output: AVAudioPCMBuffer
    private let converter: AVAudioConverter
    var samples = [Float]()

    convenience init(_ device: AudioDeviceID) throws {
        var property = address(kAudioDevicePropertyStreamFormat, kAudioObjectPropertyScopeInput)
        var format = AudioStreamBasicDescription(), size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        try check(AudioObjectGetPropertyData(device, &property, 0, nil, &size, &format), "无法读取收音格式")
        guard format.mFormatID == kAudioFormatLinearPCM, format.mBitsPerChannel == 32,
              format.mFormatFlags & kAudioFormatFlagIsFloat != 0 else { throw CaptureFailure("不支持当前收音格式") }
        try self.init(rate: format.mSampleRate)
        self.device = device
        try check(ringAttach(device, ring, &proc), "无法建立收音回调")
        try check(AudioDeviceStart(device, proc), "无法启动收音设备，请检查录音权限", permission: true)
    }

    init(rate: Double) throws {
        guard (8000...384000).contains(rate),
              let from = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1),
              let to = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1),
              let converter = AVAudioConverter(from: from, to: to),
              let input = AVAudioPCMBuffer(pcmFormat: from, frameCapacity: 8192),
              let output = AVAudioPCMBuffer(pcmFormat: to, frameCapacity: 16640),
              let ring = ringCreate() else { throw CaptureFailure("不支持当前收音格式") }
        self.ring = ring
        self.converter = converter
        self.input = input
        self.output = output
    }

    deinit {
        if let proc {
            AudioDeviceStop(device, proc)
            AudioDeviceDestroyIOProcID(device, proc)
        }
        free(ring)
    }

    func trimBacklog() {
        if samples.count > 3200 { samples.removeFirst(samples.count - 3200) }
    }

    func read(final: Bool = false) throws -> Bool {
        if final, let proc {
            AudioDeviceStop(device, proc)
            AudioDeviceDestroyIOProcID(device, proc)
            self.proc = nil
        }
        var hadOverrun = false
        while true {
            let count = ringRead(ring, input.floatChannelData![0], input.frameCapacity)
            if count < 0 {
                hadOverrun = true
                continue
            }
            if count == 0 && !final { return hadOverrun }
            input.frameLength = AVAudioFrameCount(count)
            var supplied = false
            var error: NSError?
            let status = converter.convert(to: output, error: &error) { [input] _, state in
                if count == 0 { state.pointee = .endOfStream; return nil }
                if supplied { state.pointee = .noDataNow; return nil }
                supplied = true
                state.pointee = .haveData
                return input
            }
            guard status != .error else { throw CaptureFailure("电脑声音重采样失败") }
            samples.append(contentsOf: UnsafeBufferPointer(start: output.floatChannelData![0],
                                                          count: Int(output.frameLength)))
            if count == 0 { return hadOverrun }
        }
    }
}

struct Mixer {
    private var silentFrames = 0
    private var meterFrames = 0
    private var peak: Float = 0

    mutating func mix(_ system: Input, mic: Input?, count: Int, event: ([String: Any]) -> Void) -> Data {
        var pcm = [Int16](repeating: 0, count: count)
        let local = mic?.samples ?? []
        for i in 0..<count {
            let s = i < system.samples.count ? system.samples[i] : 0
            let m = i < local.count ? local[i] : 0
            silentFrames = s == 0 ? silentFrames + 1 : 0
            if silentFrames == 96000 {
                event(["event": "no_system_audio", "message": "电脑当前暂无声音"])
            }
            let mixed = (s + m).isFinite ? tanhf(s + m) : 0
            peak = max(peak, abs(mixed))
            pcm[i] = Int16(mixed * 32767).littleEndian
            meterFrames += 1
            if meterFrames == 3200 {
                event(["event": "level", "level": peak])
                meterFrames = 0
                peak = 0
            }
        }
        system.samples.removeFirst(min(count, system.samples.count))
        if let mic { mic.samples.removeFirst(min(count, mic.samples.count)) }
        return pcm.withUnsafeBytes { Data($0) }
    }
}

private final class SystemTap {
    private var tap: AudioObjectID = 0
    private var aggregate: AudioDeviceID = 0
    var input: Input?

    init(excluding: [pid_t]) throws {
        // HAL expects process object IDs, not Unix PIDs. A tap-only aggregate
        // avoids accidentally including the input of a duplex output device.
        let description = CATapDescription(stereoGlobalTapButExcludeProcesses: excluding.compactMap(processObject))
        description.name = "Vivic"
        description.uuid = UUID()
        description.isPrivate = true
        description.muteBehavior = .unmuted
        try check(AudioHardwareCreateProcessTap(description, &tap),
                  "无法启动系统收音，请检查系统音频录制权限", permission: true)
        let spec: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Vivic",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceTapAutoStartKey: false,
            kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: description.uuid.uuidString,
                                              kAudioSubTapDriftCompensationKey: true]]
        ]
        try check(AudioHardwareCreateAggregateDevice(spec as CFDictionary, &aggregate), "无法建立电脑收音设备")
        input = try Input(aggregate)
    }

    deinit {
        input = nil
        if aggregate != 0 { AudioHardwareDestroyAggregateDevice(aggregate) }
        if tap != 0 { AudioHardwareDestroyProcessTap(tap) }
    }
}

final class Capture {
    private let excludePids: [pid_t]
    private let includeMic: Bool
    private let event: ([String: Any]) -> Void
    private let audio: (Data) -> Void
    private var system: SystemTap?
    private var mic: Input?
    private var assertion: IOPMAssertionID = 0
    private var outputProperty = address(kAudioHardwarePropertyDefaultOutputDevice)
    private var listener: AudioObjectPropertyListenerBlock?
    private var reconnectWork: DispatchWorkItem?
    private let timer = DispatchSource.makeTimerSource(queue: .main)
    private var mixer = Mixer()
    private var epoch: UInt64 = 0
    private var rendered = 0
    private var closed = false
    private(set) var paused = false

    init(includeMic: Bool, excludePids: [pid_t], event: @escaping ([String: Any]) -> Void,
         audio: @escaping (Data) -> Void) {
        self.includeMic = includeMic
        self.excludePids = excludePids
        self.event = event
        self.audio = audio
        timer.setEventHandler { [weak self] in self?.tick() }
        timer.schedule(deadline: .now(), repeating: .milliseconds(20), leeway: .milliseconds(3))
        timer.resume()
    }

    func start() throws {
        guard IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
                IOPMAssertionLevel(kIOPMAssertionLevelOn), "Vivic 会议录音" as CFString, &assertion) == kIOReturnSuccess
        else { throw CaptureFailure("无法保持电脑唤醒") }
        let changed: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            guard let self, !self.closed, !self.paused else { return }
            self.reconnectWork?.cancel()
            let work = DispatchWorkItem { [weak self] in
                guard let self, !self.closed, !self.paused else { return }
                do {
                    try self.render(final: true)
                    guard !self.closed else { return }
                    try self.rebuild()
                    self.event(["event": "device_reconnected", "includeMic": self.mic != nil])
                } catch { self.fail(error) }
            }
            self.reconnectWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(250), execute: work)
        }
        try check(AudioObjectAddPropertyListenerBlock(hardware, &outputProperty, .main, changed), "无法监听输出设备")
        listener = changed
        try rebuild()
        event(["event": "ready", "includeMic": mic != nil])
        if !closed, includeMic, defaultMic() != nil, AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                DispatchQueue.main.async { [weak self] in
                    guard let self, granted, !self.closed, !self.paused, self.mic == nil else { return }
                    self.openMic()
                    self.event(["event": "device_reconnected", "includeMic": self.mic != nil])
                }
            }
        }
    }

    private func openMic() {
        if includeMic, AVCaptureDevice.authorizationStatus(for: .audio) == .authorized, let id = defaultMic() {
            mic = try? Input(id)
        }
    }

    private func rebuild() throws {
        system = nil
        mic = nil
        system = try SystemTap(excluding: excludePids)
        openMic()
        epoch = DispatchTime.now().uptimeNanoseconds
        rendered = 0
        mixer = Mixer()
    }

    func setPaused(_ value: Bool) throws {
        if paused != value {
            if value {
                try render(final: true)
                system = nil
                mic = nil
            } else { try rebuild() }
            paused = value
        }
        event(["event": paused ? "paused" : "resumed", "includeMic": mic != nil])
    }

    private func tick() {
        guard !closed, !paused else { return }
        do { try render(final: false) } catch { fail(error) }
    }

    // Use a shared clock and a short jitter buffer so different native sample
    // rates and callbacks never advance the meeting timeline twice.
    private func render(final: Bool) throws {
        guard let input = system?.input else { return }
        let sysOverrun = try input.read(final: final)
        let micOverrun = try mic?.read(final: final) ?? false
        if sysOverrun || micOverrun {
            event(["event": "warning", "message": "电脑收音短暂抖动，已自动恢复继续录制"])
        }
        let elapsed = Int((DispatchTime.now().uptimeNanoseconds - epoch) / 62500)
        var remaining = final ? max(input.samples.count, mic?.samples.count ?? 0) : min(elapsed - rendered - 960, 16000)
        if !final && elapsed - rendered - 960 > 16000 {
            rendered = elapsed - 960 - 16000
        }
        while remaining > 0 {
            let n = min(remaining, 1600)
            let pcm = mixer.mix(input, mic: mic, count: n, event: event)
            rendered += n
            remaining -= n
            audio(pcm)
            if !final && closed { return }
        }
        // Bound drift between independent USB and output device clocks.
        input.trimBacklog()
        mic?.trimBacklog()
    }

    private func fail(_ error: Error) {
        let reason = error as? CaptureFailure
        event(["event": reason?.permission == true ? "permission" : "error",
               "message": reason?.message ?? "电脑收音发生错误"])
        stop(flush: false)
    }

    func stop(flush: Bool) {
        guard !closed else { return }
        closed = true
        reconnectWork?.cancel()
        reconnectWork = nil
        timer.cancel()
        if let listener { AudioObjectRemovePropertyListenerBlock(hardware, &outputProperty, .main, listener) }
        if flush {
            do { try render(final: true) }
            catch { event(["event": "error", "message": "录音尾帧处理失败"]) }
        }
        system = nil
        mic = nil
        if assertion != 0 { IOPMAssertionRelease(assertion) }
    }
}
