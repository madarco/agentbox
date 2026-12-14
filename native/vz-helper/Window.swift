import AppKit
import ImageIO
import UniformTypeIdentifiers
import Virtualization

/// The VM's window (`show`, `hide`, `screenshot`). The helper is an accessory app, so it has no
/// Dock icon or menu bar until a window opens, and goes back to accessory when the window closes.
/// Closing the window only detaches the view: the VM keeps running.
///
/// The chrome follows the product's "Screen" window: a unified toolbar with the box title and a
/// LIVE badge, Control / View only, Fit / 100%, copy, system keys, screenshot, full screen and Open
/// Web, then the VM's screen on a dark stage and a status bar with its size, scale and an input hint.
final class VMWindow: NSObject, NSWindowDelegate, NSToolbarDelegate {
    private var window: NSWindow?
    private var screen: ScreenView?
    private var stage: ScreenStage?
    private var scroll: NSScrollView?
    private var document: FlippedView?
    private var titleLabel: NSTextField?
    private var sizeLabel: NSTextField?
    private var hintLabel: NSTextField?
    private var keysButton: NSButton?
    private var flagsMonitor: Any?
    private var notice: DispatchWorkItem?

    private var displayPixels = CGSize(width: 1920, height: 1080)
    private var boxTitle = ""
    private var webURL: URL?
    private var viewOnly = false
    private var actualSize = false

    private let stageMargin: CGFloat = 10
    private let statusHeight: CGFloat = 30

    /// Called with true when the window becomes the key window, false when it stops being key or
    /// closes. Clipboard sharing follows it; View only counts as not key.
    var onKeyChange: ((Bool) -> Void)?

    var isOpen: Bool { window != nil }
    var isKey: Bool { window?.isKeyWindow ?? false }
    var windowNumber: Int? { window?.windowNumber }

    /// The VM object can be replaced (a cold boot after a failed restore); an open window follows it.
    func attach(_ vm: VZVirtualMachine) {
        screen?.virtualMachine = vm
    }

    /// Open the window, or bring the open one to the front. `title` renames an open window; nil
    /// keeps its title, or uses `defaultTitle` for a new one. `webUrl` sets the Open Web target
    /// (an empty string clears it, nil keeps it); the button shows only while there is one.
    func show(vm: VZVirtualMachine, title: String?, defaultTitle: String, webUrl: String?,
              displayPixels: CGSize) -> [String: Any] {
        if let webUrl { webURL = Self.webTarget(webUrl) }
        if let w = window {
            if let title {
                boxTitle = title
                w.title = title
                titleLabel?.attributedStringValue = titleString()
            }
            syncWebItem()
            if w.isMiniaturized { w.deminiaturize(nil) }
            front(w)
            return result(w, opened: false)
        }
        self.displayPixels = displayPixels
        boxTitle = title ?? defaultTitle
        viewOnly = false
        actualSize = false

        let v = ScreenView()
        v.virtualMachine = vm
        v.capturesSystemKeys = true
        if #available(macOS 14, *) { v.automaticallyReconfiguresDisplay = false }
        v.onFocusChange = { [weak self] in self?.updateStatus() }

        let w = NSWindow(contentRect: NSRect(origin: .zero, size: initialContentSize()),
                         styleMask: [.titled, .closable, .miniaturizable, .resizable],
                         backing: .buffered, defer: false)
        w.isReleasedWhenClosed = false
        w.title = boxTitle
        w.titleVisibility = .hidden
        w.appearance = NSAppearance(named: .darkAqua)
        w.backgroundColor = Palette.chrome
        w.collectionBehavior.insert(.fullScreenPrimary)
        w.contentMinSize = NSSize(width: 640, height: 360)
        w.contentView = makeContent(screen: v)
        w.delegate = self
        let toolbar = NSToolbar(identifier: "agentbox.screen")
        toolbar.delegate = self
        toolbar.displayMode = .iconOnly
        toolbar.allowsUserCustomization = false
        w.toolbar = toolbar
        w.toolbarStyle = .unified
        w.center()
        window = w
        screen = v
        syncWebItem()
        watchReleaseChord(w)
        NSApp.setActivationPolicy(.regular)
        front(w)
        w.makeFirstResponder(v)
        updateStatus()
        Log.line("window \(w.windowNumber) open: \(w.title)")
        return result(w, opened: true)
    }

    /// Close the window if one is open. The VM is not touched.
    func hide() -> [String: Any] {
        guard let w = window else { return ["closed": false] }
        w.close()
        return ["closed": true]
    }

    /// Capture the VM's screen as shown in the window (the visible part at 100%) to a PNG.
    func screenshot(to path: String, _ reply: @escaping ControlServer.Reply) {
        guard path.hasPrefix("/") else {
            reply(.failure(HelperError("bad_request", "screenshot needs an absolute \"path\"")))
            return
        }
        capture { r in
            switch r {
            case .failure(let e): reply(.failure(e))
            case .success(let shot):
                guard let data = pngData(shot.image) else {
                    reply(.failure(HelperError("screenshot_failed", "cannot encode the capture as PNG")))
                    return
                }
                do { try data.write(to: URL(fileURLWithPath: path)) } catch {
                    reply(.failure(HelperError("screenshot_failed", "cannot write \(path): \(describe(error))")))
                    return
                }
                reply(.success(["path": path, "bytes": data.count, "windowId": shot.windowId,
                                "width": shot.image.width, "height": shot.image.height]))
            }
        }
    }

    // MARK: window delegate

    func windowDidBecomeKey(_ notification: Notification) {
        guard notification.object as? NSWindow === window else { return }
        onKeyChange?(!viewOnly)
    }

    func windowDidResignKey(_ notification: Notification) {
        guard notification.object as? NSWindow === window else { return }
        onKeyChange?(false)
    }

    func windowWillClose(_ notification: Notification) {
        guard let w = notification.object as? NSWindow, w === window else { return }
        onKeyChange?(false)
        Log.line("window \(w.windowNumber) closed; the VM keeps running")
        if let m = flagsMonitor { NSEvent.removeMonitor(m) }
        flagsMonitor = nil
        notice?.cancel()
        screen?.virtualMachine = nil
        window = nil
        screen = nil
        stage = nil
        scroll = nil
        document = nil
        titleLabel = nil
        sizeLabel = nil
        hintLabel = nil
        keysButton = nil
        NSApp.setActivationPolicy(.accessory)
    }

    // MARK: toolbar

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [.boxTitle, .flexibleSpace, .input, .scale, .copyShot, .systemKeys, .saveShot, .fullScreen]
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        toolbarDefaultItemIdentifiers(toolbar) + [.openWeb]
    }

    func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier id: NSToolbarItem.Identifier,
                 willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
        let item = NSToolbarItem(itemIdentifier: id)
        switch id {
        case .boxTitle:
            item.label = "Box"
            item.view = makeTitleView()
        case .input:
            item.label = "Input"
            let c = NSSegmentedControl(labels: ["Control", "View only"], trackingMode: .selectOne,
                                       target: self, action: #selector(inputChanged(_:)))
            c.selectedSegment = viewOnly ? 1 : 0
            c.setToolTip("Your keyboard and mouse go to the box", forSegment: 0)
            c.setToolTip("Watch the box; your keyboard and mouse stay on this Mac", forSegment: 1)
            item.view = c
        case .scale:
            item.label = "Scale"
            let c = NSSegmentedControl(labels: ["Fit", "100%"], trackingMode: .selectOne,
                                       target: self, action: #selector(scaleChanged(_:)))
            c.selectedSegment = actualSize ? 1 : 0
            c.setToolTip("Scale the screen to the window", forSegment: 0)
            c.setToolTip("One box pixel per point; scroll when it is larger than the window", forSegment: 1)
            item.view = c
        case .copyShot:
            item.label = "Copy"
            item.view = iconButton("doc.on.doc", "Copy a screenshot to the clipboard", #selector(copyShot))
        case .systemKeys:
            item.label = "System keys"
            let b = iconButton("command", "Send system shortcuts (Command-Tab, Command-Space) to the box",
                               #selector(toggleSystemKeys(_:)))
            b.setButtonType(.pushOnPushOff)
            b.state = (screen?.capturesSystemKeys ?? true) ? .on : .off
            b.isEnabled = !viewOnly
            keysButton = b
            item.view = b
        case .saveShot:
            item.label = "Screenshot"
            item.view = iconButton("camera", "Save a screenshot to the Desktop", #selector(saveShot))
        case .fullScreen:
            item.label = "Full Screen"
            item.view = iconButton("arrow.up.left.and.arrow.down.right", "Full screen", #selector(toggleFullScreen))
        case .openWeb:
            item.label = "Open Web"
            item.toolTip = webURL?.absoluteString
            if #available(macOS 26, *) {
                // A custom view's bezel color is lost in the glass toolbar; a prominent item keeps it.
                item.image = NSImage(systemSymbolName: "globe", accessibilityDescription: nil)
                item.title = "Open Web"
                item.isBordered = true
                item.style = .prominent
                item.backgroundTintColor = .systemGreen
                item.target = self
                item.action = #selector(openWeb)
            } else {
                item.view = makeWebButton()
            }
        default:
            return nil
        }
        return item
    }

    // MARK: actions

    @objc private func inputChanged(_ c: NSSegmentedControl) {
        viewOnly = c.selectedSegment == 1
        screen?.inputEnabled = !viewOnly
        keysButton?.isEnabled = !viewOnly
        if let w = window {
            w.makeFirstResponder(viewOnly ? stage : screen)
            onKeyChange?(w.isKeyWindow && !viewOnly)
        }
        updateStatus()
    }

    @objc private func scaleChanged(_ c: NSSegmentedControl) {
        actualSize = c.selectedSegment == 1
        scroll?.hasHorizontalScroller = actualSize
        scroll?.hasVerticalScroller = actualSize
        layoutScreen()
    }

    @objc private func toggleSystemKeys(_ b: NSButton) {
        screen?.capturesSystemKeys = b.state == .on
        updateStatus()
    }

    @objc private func toggleFullScreen() {
        window?.toggleFullScreen(nil)
    }

    @objc private func openWeb() {
        guard let url = webURL else { return }
        NSWorkspace.shared.open(url)
    }

    @objc private func copyShot() {
        capture { [weak self] r in
            switch r {
            case .failure(let e): self?.flash("Copy failed: \(e.message)")
            case .success(let shot):
                guard let png = pngData(shot.image) else { return }
                let item = NSPasteboardItem()
                item.setData(png, forType: .png)
                if let tiff = NSBitmapImageRep(cgImage: shot.image).tiffRepresentation {
                    item.setData(tiff, forType: .tiff)
                }
                NSPasteboard.general.clearContents()
                NSPasteboard.general.writeObjects([item])
                self?.flash("Screenshot copied to the clipboard")
            }
        }
    }

    @objc private func saveShot() {
        capture { [weak self] r in
            guard let self else { return }
            switch r {
            case .failure(let e): self.flash("Screenshot failed: \(e.message)")
            case .success(let shot):
                guard let png = pngData(shot.image) else { return }
                let url = self.desktopShotURL()
                do {
                    try png.write(to: url)
                    Log.line("screenshot saved to \(url.path)")
                    self.flash("Saved \(url.lastPathComponent) to the Desktop")
                } catch {
                    self.flash("Screenshot failed: \(describe(error))")
                }
            }
        }
    }

    // MARK: layout

    private func makeContent(screen v: ScreenView) -> NSView {
        let content = NSView()

        let doc = FlippedView()
        doc.addSubview(v)
        let sc = NSScrollView()
        sc.drawsBackground = false
        sc.borderType = .noBorder
        sc.hasHorizontalScroller = false
        sc.hasVerticalScroller = false
        sc.autohidesScrollers = true
        sc.scrollerStyle = .overlay
        sc.documentView = doc
        sc.translatesAutoresizingMaskIntoConstraints = false

        let st = ScreenStage()
        st.wantsLayer = true
        st.layer?.backgroundColor = Palette.stage.cgColor
        st.translatesAutoresizingMaskIntoConstraints = false
        st.addSubview(sc)
        st.onLayout = { [weak self] in self?.layoutScreen() }

        let bar = NSView()
        bar.wantsLayer = true
        bar.layer?.backgroundColor = Palette.chrome.cgColor
        bar.translatesAutoresizingMaskIntoConstraints = false
        let rule = NSBox()
        rule.boxType = .separator
        rule.translatesAutoresizingMaskIntoConstraints = false
        let size = label("")
        size.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        let hint = label("")
        hint.alignment = .right
        hint.lineBreakMode = .byTruncatingHead
        hint.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        for s in [rule, size, hint] { bar.addSubview(s) }

        content.addSubview(st)
        content.addSubview(bar)
        NSLayoutConstraint.activate([
            st.topAnchor.constraint(equalTo: content.topAnchor),
            st.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            st.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            st.bottomAnchor.constraint(equalTo: bar.topAnchor),
            sc.topAnchor.constraint(equalTo: st.topAnchor),
            sc.leadingAnchor.constraint(equalTo: st.leadingAnchor),
            sc.trailingAnchor.constraint(equalTo: st.trailingAnchor),
            sc.bottomAnchor.constraint(equalTo: st.bottomAnchor),
            bar.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            bar.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            bar.heightAnchor.constraint(equalToConstant: statusHeight),
            rule.topAnchor.constraint(equalTo: bar.topAnchor),
            rule.leadingAnchor.constraint(equalTo: bar.leadingAnchor),
            rule.trailingAnchor.constraint(equalTo: bar.trailingAnchor),
            size.leadingAnchor.constraint(equalTo: bar.leadingAnchor, constant: 14),
            size.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
            hint.leadingAnchor.constraint(greaterThanOrEqualTo: size.trailingAnchor, constant: 16),
            hint.trailingAnchor.constraint(equalTo: bar.trailingAnchor, constant: -14),
            hint.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
        ])
        stage = st
        scroll = sc
        document = doc
        sizeLabel = size
        hintLabel = hint
        return content
    }

    /// Fit: the largest aspect-correct size inside the stage. 100%: one guest pixel per point (the
    /// guests run at 1x, so this is the size a plain monitor would show), centered while it fits and
    /// scrollable once it does not.
    private func layoutScreen() {
        guard let sc = scroll, let doc = document, let v = screen else { return }
        let clip = sc.contentView.bounds.size
        let px = displayPixels
        guard clip.width > 0, clip.height > 0, px.width > 0, px.height > 0 else { return }
        let shown: CGSize
        let docSize: CGSize
        if actualSize {
            shown = px
            docSize = CGSize(width: max(clip.width, px.width), height: max(clip.height, px.height))
        } else {
            let s = min((clip.width - 2 * stageMargin) / px.width, (clip.height - 2 * stageMargin) / px.height)
            shown = CGSize(width: max(1, (px.width * s).rounded(.down)), height: max(1, (px.height * s).rounded(.down)))
            docSize = clip
        }
        if doc.frame.size != docSize { doc.setFrameSize(docSize) }
        let frame = CGRect(x: ((docSize.width - shown.width) / 2).rounded(.down),
                           y: ((docSize.height - shown.height) / 2).rounded(.down),
                           width: shown.width, height: shown.height)
        if v.frame != frame { v.frame = frame }
        updateStatus()
    }

    private func updateStatus() {
        guard let v = screen else { return }
        let px = displayPixels
        let pct = Int((v.frame.width / max(1, px.width) * 100).rounded())
        let scale = actualSize ? "100%" : "scaled \(pct)%"
        sizeLabel?.stringValue = "\(Int(px.width)) \u{00D7} \(Int(px.height)) \u{00B7} \(scale)"
        guard notice == nil else { return }
        hintLabel?.attributedStringValue = hintString()
    }

    private func hintString() -> NSAttributedString {
        if viewOnly { return plain("View only \u{00B7} your keyboard and mouse stay on this Mac") }
        guard let w = window, w.firstResponder === screen else {
            return plain("Click the screen to give the box your keyboard")
        }
        let s = NSMutableAttributedString(attributedString: plain("Your keyboard and mouse go to the box \u{00B7} "))
        s.append(NSAttributedString(string: " \u{2303}\u{2318} ", attributes: [
            .font: NSFont.systemFont(ofSize: 11, weight: .medium),
            .foregroundColor: NSColor.secondaryLabelColor,
            .backgroundColor: NSColor(white: 1, alpha: 0.1),
        ]))
        s.append(plain(" to release"))
        return s
    }

    /// A short message in place of the input hint, then the hint again.
    private func flash(_ text: String) {
        notice?.cancel()
        hintLabel?.attributedStringValue = plain(text)
        let work = DispatchWorkItem { [weak self] in
            self?.notice = nil
            self?.updateStatus()
        }
        notice = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5, execute: work)
    }

    /// The window's first size: the screen at one pixel per point plus the chrome, shrunk with the
    /// guest's aspect ratio to fit this Mac's screen.
    private func initialContentSize() -> CGSize {
        let px = displayPixels
        let toolbarAllowance: CGFloat = 52
        let extraH = 2 * stageMargin + statusHeight
        let extraW = 2 * stageMargin
        guard let main = NSScreen.main else { return CGSize(width: px.width + extraW, height: px.height + extraH) }
        let room = main.visibleFrame.insetBy(dx: 40, dy: 40).size
        let s = min(1, (room.width - extraW) / px.width, (room.height - extraH - toolbarAllowance) / px.height)
        return CGSize(width: max(860, (px.width * s).rounded() + extraW), height: (px.height * s).rounded() + extraH)
    }

    /// ⌃⌘ pressed together, with the screen holding the keyboard, gives the keyboard back to this
    /// Mac; a click on the screen gives it back to the box.
    private func watchReleaseChord(_ w: NSWindow) {
        flagsMonitor = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] e in
            guard let self, e.window === self.window, w.firstResponder === self.screen else { return e }
            let mods = e.modifierFlags.intersection([.control, .option, .shift, .command])
            if mods == [.control, .command] {
                w.makeFirstResponder(self.stage)
                self.updateStatus()
            }
            return e
        }
    }

    // MARK: toolbar views

    private func titleString() -> NSAttributedString {
        let s = NSMutableAttributedString(string: boxTitle, attributes: [
            .font: NSFont.systemFont(ofSize: 13, weight: .semibold),
            .foregroundColor: NSColor.labelColor,
        ])
        s.append(NSAttributedString(string: " \u{2014} Screen", attributes: [
            .font: NSFont.systemFont(ofSize: 13, weight: .regular),
            .foregroundColor: NSColor.secondaryLabelColor,
        ]))
        return s
    }

    private func makeTitleView() -> NSView {
        let t = NSTextField(labelWithAttributedString: titleString())
        t.lineBreakMode = .byTruncatingTail
        t.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        t.widthAnchor.constraint(lessThanOrEqualToConstant: 380).isActive = true
        titleLabel = t
        let stack = NSStackView(views: [t, LiveBadge()])
        stack.orientation = .horizontal
        stack.alignment = .centerY
        stack.spacing = 10
        // On macOS 26 a toolbar item's view sits in a glass capsule: inset it off the capsule's edge.
        stack.edgeInsets = NSEdgeInsets(top: 0, left: 14, bottom: 0, right: 4)
        return stack
    }

    private func iconButton(_ symbol: String, _ tip: String, _ action: Selector) -> NSButton {
        let img = NSImage(systemSymbolName: symbol, accessibilityDescription: tip) ?? NSImage()
        let b = NSButton(image: img, target: self, action: action)
        b.bezelStyle = .toolbar
        b.toolTip = tip
        b.widthAnchor.constraint(equalToConstant: 34).isActive = true
        return b
    }

    private func makeWebButton() -> NSButton {
        let globe = NSImage(systemSymbolName: "globe", accessibilityDescription: nil) ?? NSImage()
        let b = NSButton(title: "Open Web", image: globe, target: self, action: #selector(openWeb))
        b.imagePosition = .imageLeading
        b.bezelStyle = .push
        b.bezelColor = .systemGreen
        b.contentTintColor = .white
        b.attributedTitle = NSAttributedString(string: "Open Web", attributes: [
            .font: NSFont.systemFont(ofSize: 13, weight: .semibold),
            .foregroundColor: NSColor.white,
        ])
        b.toolTip = webURL?.absoluteString
        return b
    }

    /// Open Web is in the toolbar only while there is a web URL (NSToolbarItem.isHidden is macOS 15).
    private func syncWebItem() {
        guard let toolbar = window?.toolbar else { return }
        let at = toolbar.items.firstIndex { $0.itemIdentifier == .openWeb }
        switch (webURL, at) {
        case (nil, let i?): toolbar.removeItem(at: i)
        case (.some, nil): toolbar.insertItem(withItemIdentifier: .openWeb, at: toolbar.items.count)
        case (.some(let url), let i?):
            toolbar.items[i].toolTip = url.absoluteString
            (toolbar.items[i].view as? NSButton)?.toolTip = url.absoluteString
        case (nil, nil): break
        }
    }

    private static func webTarget(_ s: String) -> URL? {
        guard let u = URL(string: s), let scheme = u.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return nil
        }
        return u
    }

    // MARK: capture

    private struct Shot {
        let image: CGImage
        let windowId: Int
    }

    /// The window server's picture of the window, cut down to the screen's visible part.
    /// `cacheDisplay` on a VZVirtualMachineView draws black (the guest frame is a GPU surface), so
    /// `screencapture -l` takes the window and the crop drops the chrome.
    private func capture(_ done: @escaping (Result<Shot, HelperError>) -> Void) {
        guard let w = window, let v = screen else {
            done(.failure(HelperError("no_window", "no window is open; call show first")))
            return
        }
        let id = w.windowNumber
        let frame = w.frame.size
        let visible = v.convert(v.visibleRect, to: nil)
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("agentbox-vz-\(getpid())-\(UUID().uuidString).png")
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        p.arguments = ["-x", "-o", "-t", "png", "-l", String(id), tmp.path]
        let err = Pipe()
        p.standardError = err
        p.standardOutput = FileHandle.nullDevice
        p.terminationHandler = { proc in
            let stderr = String(data: err.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            DispatchQueue.main.async {
                defer { try? FileManager.default.removeItem(at: tmp) }
                guard proc.terminationStatus == 0,
                      let src = CGImageSourceCreateWithURL(tmp as CFURL, nil),
                      let full = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
                    let why = stderr.isEmpty ? "no image written" : stderr
                    done(.failure(HelperError("screenshot_failed", "screencapture -l \(id) exited \(proc.terminationStatus): \(why)")))
                    return
                }
                let k = CGFloat(full.width) / max(1, frame.width)
                let crop = CGRect(x: visible.minX * k, y: (frame.height - visible.maxY) * k,
                                  width: visible.width * k, height: visible.height * k).integral
                done(.success(Shot(image: full.cropping(to: crop) ?? full, windowId: id)))
            }
        }
        do { try p.run() } catch {
            done(.failure(HelperError("screenshot_failed", "cannot run screencapture: \(describe(error))")))
        }
    }

    /// `~/Desktop/<box> <date> at <time>.png`, the way macOS names its own screenshots.
    private func desktopShotURL() -> URL {
        let desktop = FileManager.default.urls(for: .desktopDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Desktop")
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd 'at' HH.mm.ss"
        let name = boxTitle.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: ":", with: "-")
        let base = "\(name) \(f.string(from: Date()))"
        var url = desktop.appendingPathComponent("\(base).png")
        var n = 2
        while FileManager.default.fileExists(atPath: url.path) {
            url = desktop.appendingPathComponent("\(base) \(n).png")
            n += 1
        }
        return url
    }

    // MARK: misc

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
}

private extension NSToolbarItem.Identifier {
    static let boxTitle = Self("agentbox.title")
    static let input = Self("agentbox.input")
    static let scale = Self("agentbox.scale")
    static let copyShot = Self("agentbox.copy")
    static let systemKeys = Self("agentbox.systemKeys")
    static let saveShot = Self("agentbox.screenshot")
    static let fullScreen = Self("agentbox.fullScreen")
    static let openWeb = Self("agentbox.openWeb")
}

private enum Palette {
    static let chrome = NSColor(srgbRed: 0.13, green: 0.13, blue: 0.14, alpha: 1)
    static let stage = NSColor(srgbRed: 0.07, green: 0.07, blue: 0.08, alpha: 1)
}

private func label(_ s: String) -> NSTextField {
    let t = NSTextField(labelWithString: s)
    t.font = .systemFont(ofSize: 12)
    t.textColor = .secondaryLabelColor
    t.translatesAutoresizingMaskIntoConstraints = false
    return t
}

private func plain(_ s: String) -> NSAttributedString {
    NSAttributedString(string: s, attributes: [
        .font: NSFont.systemFont(ofSize: 12),
        .foregroundColor: NSColor.secondaryLabelColor,
    ])
}

private func pngData(_ image: CGImage) -> Data? {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(dest, image, nil)
    return CGImageDestinationFinalize(dest) ? data as Data : nil
}

/// The VM view with a switch for View only: while off, no mouse or keyboard event reaches the VM
/// (the overrides drop them, including hover, which VZ tracks itself) and it refuses the keyboard.
final class ScreenView: VZVirtualMachineView {
    var inputEnabled = true
    var onFocusChange: (() -> Void)?

    override var acceptsFirstResponder: Bool { inputEnabled && super.acceptsFirstResponder }
    override func hitTest(_ point: NSPoint) -> NSView? { inputEnabled ? super.hitTest(point) : nil }

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        DispatchQueue.main.async { [weak self] in self?.onFocusChange?() }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        DispatchQueue.main.async { [weak self] in self?.onFocusChange?() }
        return ok
    }

    override func mouseDown(with e: NSEvent) { if inputEnabled { super.mouseDown(with: e) } }
    override func mouseUp(with e: NSEvent) { if inputEnabled { super.mouseUp(with: e) } }
    override func mouseDragged(with e: NSEvent) { if inputEnabled { super.mouseDragged(with: e) } }
    override func mouseMoved(with e: NSEvent) { if inputEnabled { super.mouseMoved(with: e) } }
    override func mouseEntered(with e: NSEvent) { if inputEnabled { super.mouseEntered(with: e) } }
    override func mouseExited(with e: NSEvent) { if inputEnabled { super.mouseExited(with: e) } }
    override func rightMouseDown(with e: NSEvent) { if inputEnabled { super.rightMouseDown(with: e) } }
    override func rightMouseUp(with e: NSEvent) { if inputEnabled { super.rightMouseUp(with: e) } }
    override func rightMouseDragged(with e: NSEvent) { if inputEnabled { super.rightMouseDragged(with: e) } }
    override func otherMouseDown(with e: NSEvent) { if inputEnabled { super.otherMouseDown(with: e) } }
    override func otherMouseUp(with e: NSEvent) { if inputEnabled { super.otherMouseUp(with: e) } }
    override func otherMouseDragged(with e: NSEvent) { if inputEnabled { super.otherMouseDragged(with: e) } }
    override func keyDown(with e: NSEvent) { if inputEnabled { super.keyDown(with: e) } }
    override func keyUp(with e: NSEvent) { if inputEnabled { super.keyUp(with: e) } }
    override func flagsChanged(with e: NSEvent) { if inputEnabled { super.flagsChanged(with: e) } }
    override func magnify(with e: NSEvent) { if inputEnabled { super.magnify(with: e) } }
    override func rotate(with e: NSEvent) { if inputEnabled { super.rotate(with: e) } }
    override func scrollWheel(with e: NSEvent) {
        if inputEnabled { super.scrollWheel(with: e) } else { nextResponder?.scrollWheel(with: e) }
    }
}

/// The dark area around the screen. It takes the keyboard when the screen gives it up (View only,
/// ⌃⌘) and drops the keys quietly instead of beeping.
final class ScreenStage: NSView {
    var onLayout: (() -> Void)?
    override var acceptsFirstResponder: Bool { true }
    override func layout() {
        super.layout()
        onLayout?()
    }
    override func keyDown(with event: NSEvent) {}
    override func keyUp(with event: NSEvent) {}
}

final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

/// The red-dot LIVE pill beside the title.
final class LiveBadge: NSView {
    init() {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = NSColor(white: 1, alpha: 0.08).cgColor
        layer?.cornerRadius = 10
        let dot = NSView()
        dot.wantsLayer = true
        dot.layer?.backgroundColor = NSColor.systemGreen.cgColor
        dot.layer?.cornerRadius = 3.5
        let text = NSTextField(labelWithAttributedString: NSAttributedString(string: "LIVE", attributes: [
            .font: NSFont.systemFont(ofSize: 11, weight: .bold),
            .foregroundColor: NSColor.labelColor,
            .kern: 1.0,
        ]))
        for v in [dot, text] {
            v.translatesAutoresizingMaskIntoConstraints = false
            addSubview(v)
        }
        translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            heightAnchor.constraint(equalToConstant: 20),
            dot.widthAnchor.constraint(equalToConstant: 7),
            dot.heightAnchor.constraint(equalToConstant: 7),
            dot.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 9),
            dot.centerYAnchor.constraint(equalTo: centerYAnchor),
            text.leadingAnchor.constraint(equalTo: dot.trailingAnchor, constant: 6),
            text.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -9),
            text.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }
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
