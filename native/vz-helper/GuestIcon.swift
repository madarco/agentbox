import AppKit

/// The Dock icon of a guest kind's helper bundle: a monitor whose screen has the guest OS's
/// color, with the AgentBox logo (apps/hub/public/logo.svg) on it. Drawn in code, so the source
/// hash covers it; the build renders it with `render-icon` into each bundle's AppIcon.icns.
enum GuestIcon {
    static func screenColor(_ flavor: String) -> NSColor {
        switch flavor {
        case "vz-omarchy": return rgb(0x1A1B26)
        case "vz-macos": return rgb(0xD9DCE1)
        default: return rgb(0xE95420)  // vz: Ubuntu orange
        }
    }

    static func image(_ flavor: String) -> NSImage {
        NSImage(size: NSSize(width: 1024, height: 1024), flipped: true) { _ in
            draw(flavor)
            return true
        }
    }

    /// Write a PNG of the icon (`agentbox-vz render-icon`), for docs and checks.
    static func writePNG(_ flavor: String, to url: URL, pixels: Int = 1024) throws {
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8,
            samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0)
        else { throw HelperError("render_failed", "cannot allocate a bitmap") }
        rep.size = NSSize(width: 1024, height: 1024)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        image(flavor).draw(in: NSRect(x: 0, y: 0, width: 1024, height: 1024))
        NSGraphicsContext.restoreGraphicsState()
        guard let data = rep.representation(using: .png, properties: [:]) else {
            throw HelperError("render_failed", "cannot encode the PNG")
        }
        try data.write(to: url)
    }

    private static let ink = rgb(0x161A20)

    /// 1024-point canvas, y down. The monitor sits on the macOS icon grid (about 824 wide).
    private static func draw(_ flavor: String) {
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.35)
        shadow.shadowBlurRadius = 24
        shadow.shadowOffset = NSSize(width: 0, height: -10)

        NSGraphicsContext.saveGraphicsState()
        shadow.set()
        ink.setFill()
        // Stand: a neck widening to the foot, then the foot.
        let neck = NSBezierPath()
        neck.move(to: NSPoint(x: 452, y: 740))
        neck.line(to: NSPoint(x: 572, y: 740))
        neck.line(to: NSPoint(x: 600, y: 846))
        neck.line(to: NSPoint(x: 424, y: 846))
        neck.close()
        neck.fill()
        NSBezierPath(roundedRect: NSRect(x: 332, y: 836, width: 360, height: 44), xRadius: 22, yRadius: 22).fill()
        // Bezel.
        NSBezierPath(roundedRect: NSRect(x: 100, y: 176, width: 824, height: 584), xRadius: 60, yRadius: 60).fill()
        NSGraphicsContext.restoreGraphicsState()

        // Screen.
        let screen = NSRect(x: 136, y: 212, width: 752, height: 512)
        screenColor(flavor).setFill()
        let glass = NSBezierPath(roundedRect: screen, xRadius: 28, yRadius: 28)
        glass.fill()
        // A faint edge, so a dark screen (Omarchy) still reads apart from the bezel.
        NSColor.white.withAlphaComponent(0.18).setStroke()
        glass.lineWidth = 8
        glass.stroke()

        // The logo, its 385x382 viewBox scaled to 300 points and centered on the screen.
        let scale: CGFloat = 300 / 385
        let ox = screen.midX - 385 * scale / 2
        let oy = screen.midY - 382 * scale / 2
        func r(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> NSRect {
            NSRect(x: ox + x * scale, y: oy + y * scale, width: w * scale, height: h * scale)
        }
        let outer = NSBezierPath(roundedRect: r(17, 16, 350, 350), xRadius: 42 * scale, yRadius: 42 * scale)
        rgb(0xF6F6F3).setFill()
        outer.fill()
        ink.setStroke()
        outer.lineWidth = 31 * scale
        outer.stroke()
        let inner = NSBezierPath(rect: r(129, 191, 126, 126))
        inner.lineWidth = 10 * scale
        inner.stroke()
        rgb(0x0C6B3D).setFill()
        NSBezierPath(rect: r(148, 210, 88, 88)).fill()
    }

    private static func rgb(_ hex: Int) -> NSColor {
        NSColor(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}
