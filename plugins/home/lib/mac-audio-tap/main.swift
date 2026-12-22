import Darwin
import Foundation

private func listenForGateway() throws -> DispatchSourceRead {
    umask(0o077)
    let home = ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()
    let dir = home + "/.openclaw"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true,
                                            attributes: [.posixPermissions: 0o700])
    let path = dir + "/vivic-audio-tap.sock"
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    guard path.utf8.count < MemoryLayout.size(ofValue: addr.sun_path) else { throw CaptureFailure("本地路径过长") }
    withUnsafeMutableBytes(of: &addr.sun_path) { path.utf8CString.withUnsafeBytes($0.copyMemory) }
    // Only the lock owner can remove a stale socket after an unclean exit.
    let lock = open(path + ".lock", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard lock >= 0, flock(lock, LOCK_EX | LOCK_NB) == 0 else { throw CaptureFailure("无法独占收音服务") }
    var info = stat()
    if lstat(path, &info) == 0 {
        guard (info.st_mode & S_IFMT) == S_IFSOCK, info.st_uid == getuid(), unlink(path) == 0
        else { throw CaptureFailure("收音服务路径已占用") }
    }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    let result = withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    guard fd >= 0, result == 0, chmod(path, 0o600) == 0, listen(fd, 4) == 0,
          fcntl(fd, F_SETFL, O_NONBLOCK) == 0 else { throw CaptureFailure("无法监听本地收音连接（\(errno)）") }
    let server = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
    server.setEventHandler {
        let peer = accept(fd, nil, nil)
        guard peer >= 0 else { return }
        var uid: uid_t = 0, gid: gid_t = 0
        guard getpeereid(peer, &uid, &gid) == 0, uid == getuid(), current == nil else { close(peer); return }
        current = Peer(peer)
    }
    server.resume()
    return server
}

signal(SIGPIPE, SIG_IGN)
do {
    let server = try listenForGateway()
    withExtendedLifetime(server) { dispatchMain() }
} catch {
    fputs("VivicAudioTap: \(error)\n", stderr)
    exit(1)
}
