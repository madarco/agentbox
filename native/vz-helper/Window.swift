import AppKit
import Virtualization

/// The VM's window (`show`, `hide`, `screenshot`). The helper is an accessory app, so it has no
/// Dock icon or menu bar until a window opens, and goes back to accessory when the window closes.
/// Closing the window only detaches the view: the VM keeps running.
final class VMWindow: NSObject, NSWindowDelegate {
    private var window: NSWindow?
    private var view: VZVirtualMachineView?

    /// Called with true when the window becomes the key window, false when it stops being key or
    /// closes. Clipboard sharing follows it.
    var onKeyChange: ((Bool) -> Void)?

    var isOpen: Bool { window != nil }
    var isKey: Bool { window?.isKeyWindow ?? false }
    var windowNumber: Int? { window?.windowNumber }

    /// The VM object can be replaced (a cold boot after a failed restore); an open window follows it.
    func attach(_ vm: VZVirtualMachine) {
        view?.virtualMachine = vm
    }

    /// Open the window, or bring the open one to the front. `title` renames an open window; nil
    /// keeps its title, or uses `defaultTitle` for a new one.
    func show(vm: VZVirtualMachine, title: String?, defaultTitle: String, displayPixels: CGSize) -> [String: Any] {
        if let w = window {
            if let title { w.title = title }
            if w.isMiniaturized { w.deminiaturize(nil) }
            front(w)
            return result(w, opened: false)
        }
        let v = VZVirtualMachineView()
        v.virtualMachine = vm
        v.capturesSystemKeys = true
        if #available(macOS 14, *) { v.automaticallyReconfiguresDisplay = false }

        let size = fittedSize(displayPixels)
        let w = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                         styleMask: [.titled, .closable, .miniaturizable, .resizable],
                         backing: .buffered, defer: false)
        w.isReleasedWhenClosed = false
        w.title = title ?? defaultTitle
        w.contentView = v
        w.contentAspectRatio = displayPixels
        w.delegate = self
        w.center()
        window = w
        view = v
        NSApp.setActivationPolicy(.regular)
        front(w)
        w.makeFirstResponder(v)
        Log.line("window \(w.windowNumber) open: \(w.title)")
        return result(w, opened: true)
    }

    /// Close the window if one is open. The VM is not touched.
    func hide() -> [String: Any] {
        guard let w = window else { return ["closed": false] }
        w.close()
        return ["closed": true]
    }

    /// Capture the window's content to a PNG. `cacheDisplay` on a VZVirtualMachineView draws black
    /// (the guest frame is a GPU surface), so the window server captures it instead.
    func screenshot(to path: String, _ reply: @escaping ControlServer.Reply) {
        guard let w = window else {
            reply(.failure(HelperError("no_window", "no window is open; call show first")))
            return
        }
        guard path.hasPrefix("/") else {
            reply(.failure(HelperError("bad_request", "screenshot needs an absolute \"path\"")))
            return
        }
        let id = w.windowNumber
        try? FileManager.default.removeItem(atPath: path)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        p.arguments = ["-x", "-o", "-t", "png", "-l", String(id), path]
        let err = Pipe()
        p.standardError = err
        p.standardOutput = FileHandle.nullDevice
        p.terminationHandler = { proc in
            let stderr = String(data: err.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            DispatchQueue.main.async {
                let data = try? Data(contentsOf: URL(fileURLWithPath: path))
                guard proc.terminationStatus == 0, let data, !data.isEmpty else {
                    let why = stderr.isEmpty ? "no image written" : stderr
                    reply(.failure(HelperError("screenshot_failed", "screencapture -l \(id) exited \(proc.terminationStatus): \(why)")))
                    return
                }
                var r: [String: Any] = ["path": path, "bytes": data.count, "windowId": id]
                if let (wd, ht) = pngSize(data) {
                    r["width"] = wd
                    r["height"] = ht
                }
                reply(.success(r))
            }
        }
        do { try p.run() } catch {
            reply(.failure(HelperError("screenshot_failed", "cannot run screencapture: \(describe(error))")))
        }
    }

    func windowDidBecomeKey(_ notification: Notification) {
        guard notification.object as? NSWindow === window else { return }
        onKeyChange?(true)
    }

    func windowDidResignKey(_ notification: Notification) {
        guard notification.object as? NSWindow === window else { return }
        onKeyChange?(false)
    }

    func windowWillClose(_ notification: Notification) {
        guard let w = notification.object as? NSWindow, w === window else { return }
        onKeyChange?(false)
        Log.line("window \(w.windowNumber) closed; the VM keeps running")
        view?.virtualMachine = nil
        window = nil
        view = nil
        NSApp.setActivationPolicy(.accessory)
    }

    private func front(_ w: NSWindow) {
        NSApp.activate()
        w.makeKeyAndOrderFront(nil)
        // Activation is cooperative since macOS 14 and a background helper may be refused focus;
        // the window still has to come up.
        w.orderFrontRegardless()
    }

    private func result(_ w: NSWindow, opened: Bool) -> [String: Any] {
        ["windowId": w.windowNumber, "opened": opened]
    }

    /// One point per guest pixel, shrunk to fit the screen with the guest's aspect ratio.
    private func fittedSize(_ px: CGSize) -> CGSize {
        guard let screen = NSScreen.main else { return px }
        let room = screen.visibleFrame.insetBy(dx: 40, dy: 40).size
        let scale = min(1, room.width / px.width, room.height / px.height)
        return CGSize(width: (px.width * scale).rounded(), height: (px.height * scale).rounded())
    }
}

/// Width and height from a PNG's IHDR chunk.
private func pngSize(_ d: Data) -> (Int, Int)? {
    guard d.count >= 24, d.prefix(8) == Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) else { return nil }
    func be32(_ at: Int) -> Int {
        d[d.startIndex + at..<d.startIndex + at + 4].reduce(0) { $0 << 8 | Int($1) }
    }
    return (be32(16), be32(20))
}

/// The app delegate. A user Quit (Cmd-Q, the Dock menu) closes the window and leaves the VM
/// running; a logout, restart or shutdown stops the VM the way SIGTERM does.
final class HelperAppDelegate: NSObject, NSApplicationDelegate {
    let closeWindow: () -> Void
    let systemQuit: () -> Void

    init(closeWindow: @escaping () -> Void, systemQuit: @escaping () -> Void) {
        self.closeWindow = closeWindow
        self.systemQuit = systemQuit
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let ev = NSAppleEventManager.shared().currentAppleEvent
        if ev?.attributeDescriptor(forKeyword: AEKeyword(kAEQuitReason)) != nil {
            Log.line("system quit (logout, restart or shutdown): stopping the VM")
            systemQuit()
            // The helper exits on its own once the VM is down; the logout waits for that.
            return .terminateLater
        }
        Log.line("quit requested from the app: closing the window, the VM keeps running")
        closeWindow()
        return .terminateCancel
    }
}
