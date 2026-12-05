import Foundation

/// Every file the helper reads or writes lives in the box dir, under a fixed name, so the
/// TypeScript side can find them without asking the helper.
struct BoxDir {
    let url: URL
    init(_ url: URL) { self.url = url }

    func file(_ name: String) -> URL { url.appendingPathComponent(name) }
    var path: String { url.path }

    var config: URL { file("vm.json") }
    var socket: URL { file("helper.sock") }
    var pidFile: URL { file("helper.pid") }
    var exitRecord: URL { file("helper.exit.json") }
    var saveFile: URL { file("state.vzvmsave") }
    var machineId: URL { file("machine-id") }
    var efiVars: URL { file("efi-vars") }
    var mac: URL { file("mac") }
    var consoleLog: URL { file("console.log") }
    var consoleIn: URL { file("console.in") }

    /// Resolve a path from vm.json: absolute as given, relative against the box dir.
    func resolve(_ p: String) -> URL {
        p.hasPrefix("/") ? URL(fileURLWithPath: p) : file(p)
    }
}

struct HelperError: Error {
    let code: String
    let message: String
    init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }
    var json: [String: Any] { ["code": code, "message": message] }
}

enum Log {
    private static let formatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    static func line(_ s: String) {
        FileHandle.standardError.write("[\(formatter.string(from: Date()))] \(s)\n".data(using: .utf8)!)
    }

    static func iso(_ d: Date) -> String { formatter.string(from: d) }
}

func ms(since t: Date) -> Int { Int((Date().timeIntervalSince(t) * 1000).rounded()) }

/// NSError descriptions from VZ are long; keep the domain and code, which is what a caller matches on.
func describe(_ error: Error) -> String {
    let e = error as NSError
    return "\(e.localizedDescription) (\(e.domain) \(e.code))"
}

func writeJSONAtomically(_ obj: [String: Any], to url: URL) {
    guard JSONSerialization.isValidJSONObject(obj),
          let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else { return }
    try? data.write(to: url, options: [.atomic])
}
