import Foundation

/// The control socket: <boxDir>/helper.sock, mode 0600, one JSON object per line each way.
///
///   request:  {"id": 1, "op": "state", ...args}
///   response: {"id": 1, "ok": true, "result": {...}}
///             {"id": 1, "ok": false, "error": {"code": "...", "message": "..."}}
///
/// A connection may carry several requests; responses carry the request's id and can come
/// back out of order (an `ip` wait does not hold up a `state`). Everything runs on the main
/// queue, the same queue VZ calls back on, so handlers need no locking.
final class ControlServer {
    typealias Reply = (Result<[String: Any], HelperError>) -> Void
    typealias Handler = (_ op: String, _ args: [String: Any], _ reply: @escaping Reply) -> Void

    /// sun_path is 104 bytes on macOS, NUL included.
    static let maxPathBytes = 103
    private static let maxLineBytes = 64 * 1024

    private let path: String
    private let handler: Handler
    private var listenFD: Int32 = -1
    private var acceptSource: DispatchSourceRead?
    private var clients: [Int32: Client] = [:]

    private final class Client {
        let fd: Int32
        var buffer = Data()
        var source: DispatchSourceRead?
        var closed = false
        /// Requests still waiting on an async reply. A client that half-closes after sending
        /// (`nc -U`, or a script piping one line) still gets its answers.
        var pending = 0
        var eof = false
        var suspended = false
        init(fd: Int32) { self.fd = fd }
    }

    init(path: String, handler: @escaping Handler) {
        self.path = path
        self.handler = handler
    }

    func start() throws {
        let bytes = Array(path.utf8)
        guard bytes.count <= ControlServer.maxPathBytes else {
            throw HelperError("socket_path_too_long", "\(path) is \(bytes.count) bytes; a unix socket path is at most \(ControlServer.maxPathBytes)")
        }
        unlink(path)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw HelperError("socket_failed", "socket: \(String(cString: strerror(errno)))") }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            raw.copyBytes(from: bytes)
            raw[bytes.count] = 0
        }
        // umask around bind so the socket is never briefly reachable by others.
        let oldMask = umask(0o077)
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        umask(oldMask)
        guard rc == 0 else {
            let msg = String(cString: strerror(errno))
            close(fd)
            throw HelperError("socket_failed", "bind \(path): \(msg)")
        }
        chmod(path, 0o600)
        guard listen(fd, 16) == 0 else {
            let msg = String(cString: strerror(errno))
            close(fd)
            throw HelperError("socket_failed", "listen: \(msg)")
        }
        _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
        listenFD = fd
        let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        src.setEventHandler { [weak self] in self?.acceptAll() }
        src.resume()
        acceptSource = src
    }

    /// Unlink the socket path. Called on the way out; the fds die with the process.
    func remove() {
        acceptSource?.cancel()
        unlink(path)
    }

    private func acceptAll() {
        while true {
            let cfd = accept(listenFD, nil, nil)
            if cfd < 0 { return }
            var on: Int32 = 1
            setsockopt(cfd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
            _ = fcntl(cfd, F_SETFL, fcntl(cfd, F_GETFL) | O_NONBLOCK)
            let client = Client(fd: cfd)
            let src = DispatchSource.makeReadSource(fileDescriptor: cfd, queue: .main)
            src.setEventHandler { [weak self, weak client] in
                guard let self, let client else { return }
                self.readFrom(client)
            }
            src.setCancelHandler { close(cfd) }
            client.source = src
            clients[cfd] = client
            src.resume()
        }
    }

    private func readFrom(_ client: Client) {
        var chunk = [UInt8](repeating: 0, count: 4096)
        while true {
            let n = read(client.fd, &chunk, chunk.count)
            if n > 0 {
                client.buffer.append(contentsOf: chunk[0..<n])
                if client.buffer.count > ControlServer.maxLineBytes && !client.buffer.contains(0x0A) {
                    send(client, ["ok": false, "error": HelperError("bad_request", "request line too long").json])
                    drop(client)
                    return
                }
                continue
            }
            if n == 0 || errno != EAGAIN {
                processLines(client)
                if client.pending == 0 || n < 0 {
                    drop(client)
                } else if !client.suspended {
                    // An EOF fd stays readable forever; stop watching it until the replies are out.
                    client.eof = true
                    client.suspended = true
                    client.source?.suspend()
                }
                return
            }
            break
        }
        processLines(client)
    }

    private func processLines(_ client: Client) {
        while let nl = client.buffer.firstIndex(of: 0x0A) {
            let line = client.buffer[client.buffer.startIndex..<nl]
            client.buffer.removeSubrange(client.buffer.startIndex...nl)
            if line.allSatisfy({ $0 == 0x20 || $0 == 0x0D || $0 == 0x09 }) { continue }
            dispatch(client, Data(line))
        }
    }

    private func dispatch(_ client: Client, _ line: Data) {
        guard let obj = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else {
            send(client, ["ok": false, "error": HelperError("bad_request", "request is not a JSON object").json])
            return
        }
        let id = obj["id"]
        guard let op = obj["op"] as? String else {
            var resp: [String: Any] = ["ok": false, "error": HelperError("bad_request", "missing op").json]
            if let id { resp["id"] = id }
            send(client, resp)
            return
        }
        var args = obj
        args.removeValue(forKey: "id")
        args.removeValue(forKey: "op")
        client.pending += 1
        var answered = false
        handler(op, args) { [weak self, weak client] result in
            guard let self, let client, !answered else { return }
            answered = true
            client.pending -= 1
            defer { if client.eof && client.pending == 0 { self.drop(client) } }
            var resp: [String: Any]
            switch result {
            case .success(let r): resp = ["ok": true, "result": r]
            case .failure(let e): resp = ["ok": false, "error": e.json]
            }
            if let id { resp["id"] = id }
            self.send(client, resp)
        }
    }

    private func send(_ client: Client, _ obj: [String: Any]) {
        // isValidJSONObject first: JSONSerialization raises an ObjC exception, not a Swift error.
        guard !client.closed, JSONSerialization.isValidJSONObject(obj),
              var data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else { return }
        data.append(0x0A)
        data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            var off = 0
            while off < raw.count {
                let n = write(client.fd, raw.baseAddress! + off, raw.count - off)
                if n > 0 { off += n; continue }
                if n < 0 && errno == EAGAIN {
                    var pfd = pollfd(fd: client.fd, events: Int16(POLLOUT), revents: 0)
                    if poll(&pfd, 1, 1000) > 0 { continue }
                }
                return
            }
        }
    }

    private func drop(_ client: Client) {
        guard !client.closed else { return }
        client.closed = true
        client.source?.cancel()
        // A suspended source never runs its cancel handler (which closes the fd) until resumed.
        if client.suspended { client.suspended = false; client.source?.resume() }
        clients.removeValue(forKey: client.fd)
    }
}
