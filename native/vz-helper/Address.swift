import Foundation
import Virtualization

/// Finds the guest's IPv4 on the shared VZ NAT (192.168.64.0/24). Sources, best first:
/// the guest's own report over vsock, the lease named after the box's unique host name,
/// then the lease keyed by the MAC. Ubuntu's DHCP client identifies itself by DUID, so a
/// MAC-only lookup never matches it; the MAC source only works for guests set to
/// `dhcp-identifier: mac`.
final class AddressResolver {
    let hostname: String?
    let mac: String
    private(set) var reported: String?
    private let leasesPath: String

    init(hostname: String?, mac: String) {
        self.hostname = hostname
        self.mac = AddressResolver.normalizeMAC(mac) ?? mac.lowercased()
        leasesPath = ProcessInfo.processInfo.environment["AGENTBOX_VZ_LEASES"] ?? "/var/db/dhcpd_leases"
    }

    func report(_ ip: String) {
        if reported != ip { Log.line("guest reported its address over vsock: \(ip)") }
        reported = ip
    }

    func resolve() -> (ip: String, source: String)? {
        if let r = reported { return (r, "vsock") }
        guard let text = try? String(contentsOfFile: leasesPath, encoding: .utf8) else { return nil }
        let leases = AddressResolver.parseLeases(text)
        if let h = hostname, !h.isEmpty,
           let l = newest(leases.filter { $0.name == h }) {
            return (l.ip, "lease-name")
        }
        if let l = newest(leases.filter { $0.mac == mac }) {
            return (l.ip, "lease-mac")
        }
        return nil
    }

    private func newest(_ ls: [Lease]) -> Lease? { ls.max { $0.expires < $1.expires } }

    struct Lease {
        var name: String?
        var ip: String
        var mac: String?
        var expires: UInt64
    }

    /// bootpd's lease file: `{ key=value ... }` blocks. hw_address is `<type>,<bytes>`; type 1
    /// is an Ethernet MAC written without leading zeros (`1,16:8b:75:64:b:61`), type ff a DUID.
    static func parseLeases(_ text: String) -> [Lease] {
        var out: [Lease] = []
        var cur: [String: String] = [:]
        for raw in text.split(whereSeparator: \.isNewline) {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line == "{" { cur = [:]; continue }
            if line == "}" {
                if let ip = cur["ip_address"], isIPv4(ip) {
                    var mac: String? = nil
                    if let hw = cur["hw_address"], hw.hasPrefix("1,") { mac = normalizeMAC(String(hw.dropFirst(2))) }
                    let exp = cur["lease"].flatMap { UInt64($0.replacingOccurrences(of: "0x", with: ""), radix: 16) } ?? 0
                    out.append(Lease(name: cur["name"], ip: ip, mac: mac, expires: exp))
                }
                cur = [:]
                continue
            }
            if let eq = line.firstIndex(of: "=") {
                cur[String(line[..<eq])] = String(line[line.index(after: eq)...])
            }
        }
        return out
    }

    static func normalizeMAC(_ s: String) -> String? {
        let parts = s.split(separator: ":")
        guard parts.count == 6 else { return nil }
        var bytes: [String] = []
        for p in parts {
            guard let v = UInt8(p, radix: 16) else { return nil }
            bytes.append(String(format: "%02x", v))
        }
        return bytes.joined(separator: ":")
    }

    static func isIPv4(_ s: String) -> Bool {
        var addr = in_addr()
        return inet_pton(AF_INET, s, &addr) == 1
    }

    /// The first dotted quad in a guest's report line, which may be bare (`192.168.64.5`)
    /// or JSON (`{"ip":"192.168.64.5"}`).
    static func extractIPv4(_ line: String) -> String? {
        let re = try! NSRegularExpression(pattern: #"\b(?:\d{1,3}\.){3}\d{1,3}\b"#)
        let range = NSRange(line.startIndex..., in: line)
        for m in re.matches(in: line, range: range) {
            guard let r = Range(m.range, in: line) else { continue }
            let ip = String(line[r])
            if isIPv4(ip) && !ip.hasPrefix("127.") { return ip }
        }
        return nil
    }
}

/// Accepts the guest's address report on a vsock port: one short line, then close.
final class IpReportListener: NSObject, VZVirtioSocketListenerDelegate {
    private let onReport: (String) -> Void
    private var open: [ObjectIdentifier: (VZVirtioSocketConnection, DispatchSourceRead)] = [:]

    init(onReport: @escaping (String) -> Void) {
        self.onReport = onReport
    }

    func listener(_ listener: VZVirtioSocketListener,
                  shouldAcceptNewConnection connection: VZVirtioSocketConnection,
                  from socketDevice: VZVirtioSocketDevice) -> Bool {
        let fd = connection.fileDescriptor
        _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
        let key = ObjectIdentifier(connection)
        var buf = Data()
        let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        // Close only once the source is cancelled: closing the fd under a live source is undefined.
        src.setCancelHandler { connection.close() }
        src.setEventHandler { [weak self] in
            var chunk = [UInt8](repeating: 0, count: 512)
            let n = read(fd, &chunk, chunk.count)
            if n > 0 { buf.append(contentsOf: chunk[0..<n]) }
            let done = n == 0 || (n < 0 && errno != EAGAIN) || buf.contains(0x0A) || buf.count > 4096
            if done { self?.finish(key, buf) }
        }
        open[key] = (connection, src)
        src.resume()
        // A guest that connects and never writes must not pin the connection.
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in self?.finish(key, nil) }
        return true
    }

    private func finish(_ key: ObjectIdentifier, _ data: Data?) {
        guard let (_, src) = open.removeValue(forKey: key) else { return }
        src.cancel()
        if let data, let line = String(data: data, encoding: .utf8), let ip = AddressResolver.extractIPv4(line) {
            onReport(ip)
        }
    }
}
