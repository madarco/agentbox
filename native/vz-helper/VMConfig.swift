import Foundation
import Virtualization

/// <boxDir>/vm.json, written by the TypeScript backend before every start. Field names and
/// defaults mirror `VmConfig` in packages/sandbox-vz/src/vm-config.ts.
struct DiskSpec: Codable {
    var path: String
    var readOnly: Bool?
    /// "virtio" (default), "nvme", or "usb" (installer ISOs).
    var bus: String?
    /// "automatic" (default), "cached", "uncached".
    var cache: String?
    /// "fsync" (default), "full", "none".
    var sync: String?
}

struct ShareSpec: Codable {
    var tag: String
    var path: String
    var readOnly: Bool?
}

struct VMConfig: Codable {
    var version: Int
    /// "linux" or "macos". A macOS box dir also holds the platform files `install-macos` wrote.
    var kind: String
    var cpus: Int
    var memoryMiB: Int
    var disks: [DiskSpec]
    var shares: [ShareSpec]?
    /// The guest's DHCP host name, unique per box: the lease lookup matches on it.
    var hostname: String?
    /// vsock port the guest reports its IPv4 on.
    var ipReportPort: UInt32?
    /// Serial console to console.log plus the console.in input pipe. Default on for Linux, off for macOS.
    var console: Bool?
    /// macOS only: the user VZMacGuestProvisioningOptions creates at the first start.
    var provision: ProvisionSpec?
    /// The guest display. macOS: always present, default 1920x1200 at 80 ppi. Linux: absent means
    /// headless; set it to add a virtio-gpu display (plus USB keyboard and pointer) for `show`.
    /// pixelsPerInch is macOS only.
    var display: DisplaySpec?
    /// A SPICE agent port with clipboard sharing, for a guest running spice-vdagent. Absent means
    /// off: it is part of the device set a save file records, so a box keeps what it was created with.
    var clipboard: Bool?

    static let currentVersion = 1
    static let defaultIpReportPort: UInt32 = 7700

    static func load(_ box: BoxDir) throws -> VMConfig {
        let data: Data
        do { data = try Data(contentsOf: box.config) } catch {
            throw HelperError("config_missing", "cannot read \(box.config.path): \(describe(error))")
        }
        let cfg: VMConfig
        do { cfg = try JSONDecoder().decode(VMConfig.self, from: data) } catch {
            throw HelperError("config_invalid", "vm.json: \(error)")
        }
        try cfg.check()
        return cfg
    }

    func check() throws {
        guard version == VMConfig.currentVersion else {
            throw HelperError("config_invalid", "vm.json version \(version), this helper reads \(VMConfig.currentVersion)")
        }
        guard kind == "linux" || kind == "macos" else {
            throw HelperError("unsupported_kind", "guest kind \"\(kind)\" is not supported by this helper")
        }
        if kind == "macos" { try checkMacOSConfig(self) }
        let minCPU = VZVirtualMachineConfiguration.minimumAllowedCPUCount
        let maxCPU = VZVirtualMachineConfiguration.maximumAllowedCPUCount
        guard cpus >= minCPU && cpus <= maxCPU else {
            throw HelperError("config_invalid", "cpus \(cpus) outside \(minCPU)...\(maxCPU)")
        }
        let mem = UInt64(max(memoryMiB, 0)) << 20
        let minMem = VZVirtualMachineConfiguration.minimumAllowedMemorySize
        let maxMem = VZVirtualMachineConfiguration.maximumAllowedMemorySize
        guard mem >= minMem && mem <= maxMem else {
            throw HelperError("config_invalid", "memoryMiB \(memoryMiB) outside \(minMem >> 20)...\(maxMem >> 20)")
        }
        if let d = display, d.widthPixels <= 0 || d.heightPixels <= 0 || (d.pixelsPerInch ?? 80) <= 0 {
            throw HelperError("config_invalid", "display sizes must be positive")
        }
        guard !disks.isEmpty else { throw HelperError("config_invalid", "vm.json has no disks") }
        for d in disks {
            if let b = d.bus, !["virtio", "nvme", "usb"].contains(b) {
                throw HelperError("config_invalid", "disk \(d.path): unknown bus \(b)")
            }
            if let c = d.cache, !["automatic", "cached", "uncached"].contains(c) {
                throw HelperError("config_invalid", "disk \(d.path): unknown cache \(c)")
            }
            if let s = d.sync, !["fsync", "full", "none"].contains(s) {
                throw HelperError("config_invalid", "disk \(d.path): unknown sync \(s)")
            }
        }
    }
}
