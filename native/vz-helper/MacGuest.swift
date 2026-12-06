import Foundation
import Virtualization

/// macOS guests (`kind: "macos"` in vm.json). The platform files written by `install-macos` live in
/// the box dir next to the disk: `hardware-model`, `aux.img` (the guest's NVRAM, paired with that
/// hardware model) and `machine-id` (a VZMacMachineIdentifier; a clone that drops it boots with a
/// new serial number and hardware UUID).

/// VZMacGuestProvisioningOptions, the only unattended first boot this helper offers, is macOS 27.
let macOSGuestMinimumHostMajor = 27

/// Apple's licence and VZ both cap running macOS guests per Mac at two.
let macOSSlotLimit = 2

extension BoxDir {
    var hardwareModel: URL { file("hardware-model") }
    var auxStorage: URL { file("aux.img") }
    /// Written after a provisioned first start succeeds, so later cold boots skip provisioning.
    var provisionedMarker: URL { file("provisioned") }
}

struct ProvisionSpec: Codable {
    /// The guest's admin user. Must differ from the host user: provisioning fails when they match.
    var username: String
    var fullName: String?
    /// File holding the user's password (absolute, or relative to the box dir). Read only at the
    /// provisioned first start.
    var passwordFile: String
}

struct DisplaySpec: Codable {
    var widthPixels: Int
    var heightPixels: Int
    var pixelsPerInch: Int?
}

func requireMacOSGuestHost() throws {
    let v = ProcessInfo.processInfo.operatingSystemVersion
    guard v.majorVersion >= macOSGuestMinimumHostMajor else {
        throw HelperError(
            "unsupported_host",
            "macOS guests need macOS \(macOSGuestMinimumHostMajor) or later on the host; this Mac runs \(v.majorVersion).\(v.minorVersion).\(v.patchVersion). The unattended first boot uses the macOS \(macOSGuestMinimumHostMajor) guest provisioning API.")
    }
}

/// VZErrorDomain 6 at start or restore: the Mac already runs as many macOS guests as it allows.
/// Other apps' VMs (UTM, tart, Parallels) count too, which is why the helper names it rather than
/// leaving it to the hub's own count.
func vmLimitError(_ error: Error) -> HelperError? {
    let ns = error as NSError
    guard ns.domain == VZErrorDomain && ns.code == VZError.Code.virtualMachineLimitExceeded.rawValue else { return nil }
    var msg = "this Mac already runs \(macOSSlotLimit) macOS virtual machines, the most macOS allows at once. Stop or save another macOS box, or quit a macOS VM in another app (UTM, tart, Parallels), and start again."
    if ProcessInfo.processInfo.operatingSystemVersion.majorVersion == 26 {
        msg += " On macOS 26 a slot can stay held after a guest shut itself down; only a host reboot frees it."
    }
    return HelperError("vm_limit_exceeded", "\(msg) (\(describe(error)))")
}

func loadMacHardwareModel(_ box: BoxDir) throws -> VZMacHardwareModel {
    guard let d = try? Data(contentsOf: box.hardwareModel) else {
        throw HelperError("identity_missing", "\(box.hardwareModel.path) is missing; a macOS box dir is made by `agentbox-vz install-macos`")
    }
    guard let hw = VZMacHardwareModel(dataRepresentation: d) else {
        throw HelperError("identity_invalid", "\(box.hardwareModel.path) is not a VZ hardware model")
    }
    guard hw.isSupported else {
        throw HelperError("unsupported_host", "this Mac cannot run the hardware model in \(box.hardwareModel.path)")
    }
    return hw
}

func macPlatformConfiguration(_ box: BoxDir) throws -> VZMacPlatformConfiguration {
    let p = VZMacPlatformConfiguration()
    p.hardwareModel = try loadMacHardwareModel(box)
    guard FileManager.default.fileExists(atPath: box.auxStorage.path) else {
        throw HelperError("identity_missing", "\(box.auxStorage.path) is missing; a macOS box dir is made by `agentbox-vz install-macos`")
    }
    p.auxiliaryStorage = VZMacAuxiliaryStorage(url: box.auxStorage)
    p.machineIdentifier = try loadOrCreateMacMachineIdentifier(box)
    return p
}

func loadOrCreateMacMachineIdentifier(_ box: BoxDir) throws -> VZMacMachineIdentifier {
    if let d = try? Data(contentsOf: box.machineId) {
        guard let id = VZMacMachineIdentifier(dataRepresentation: d) else {
            throw HelperError("identity_invalid", "\(box.machineId.path) is not a macOS machine identifier")
        }
        return id
    }
    return try writeNewMacMachineIdentifier(box)
}

func writeNewMacMachineIdentifier(_ box: BoxDir) throws -> VZMacMachineIdentifier {
    let id = VZMacMachineIdentifier()
    do { try id.dataRepresentation.write(to: box.machineId, options: .atomic) } catch {
        throw HelperError("identity_invalid", "write \(box.machineId.path): \(describe(error))")
    }
    return id
}

/// Display, keyboard and trackpad. macOS needs a graphics device even with no window open; the
/// guest draws into it and Screen Sharing serves it.
func addMacGraphicsAndInput(_ c: VZVirtualMachineConfiguration, display: DisplaySpec?) {
    let g = VZMacGraphicsDeviceConfiguration()
    g.displays = [VZMacGraphicsDisplayConfiguration(
        widthInPixels: display?.widthPixels ?? 1920,
        heightInPixels: display?.heightPixels ?? 1200,
        pixelsPerInch: display?.pixelsPerInch ?? 80)]
    c.graphicsDevices = [g]
    c.keyboards = [VZMacKeyboardConfiguration()]
    c.pointingDevices = [VZMacTrackpadConfiguration()]
}

/// Cold-start a macOS guest, provisioning the user on the first start when vm.json asks for it.
func startMacOSGuest(_ vm: VZVirtualMachine, box: BoxDir, config: VMConfig,
                     completion: @escaping (Result<Void, Error>) -> Void) {
    let opts = VZMacOSVirtualMachineStartOptions()
    var provisioning = false
    if let spec = config.provision, !FileManager.default.fileExists(atPath: box.provisionedMarker.path) {
        do {
            try applyProvisioning(spec, to: opts, box: box)
            provisioning = true
        } catch {
            completion(.failure(error))
            return
        }
    }
    vm.start(options: opts) { err in
        if let err {
            completion(.failure(err))
            return
        }
        if provisioning, let spec = config.provision {
            try? "\(Log.iso(Date())) \(spec.username)\n".write(to: box.provisionedMarker, atomically: true, encoding: .utf8)
            Log.line("started with guest provisioning for user \(spec.username)")
        }
        completion(.success(()))
    }
}

private func applyProvisioning(_ spec: ProvisionSpec, to opts: VZMacOSVirtualMachineStartOptions, box: BoxDir) throws {
    guard #available(macOS 27, *) else {
        try requireMacOSGuestHost()
        throw HelperError("unsupported_host", "macOS guest provisioning needs macOS \(macOSGuestMinimumHostMajor)")
    }
    let url = box.resolve(spec.passwordFile)
    guard let raw = try? String(contentsOf: url, encoding: .utf8) else {
        throw HelperError("provision_invalid", "cannot read the provisioning password file \(url.path)")
    }
    let password = raw.trimmingCharacters(in: .newlines)
    guard !password.isEmpty else {
        throw HelperError("provision_invalid", "the provisioning password file \(url.path) is empty")
    }
    let po = VZMacGuestProvisioningOptions()
    po.username = spec.username
    po.fullName = spec.fullName ?? spec.username
    po.password = password
    po.logsInAutomatically = true
    po.enablesRemoteLogin = true
    do { try opts.setGuestProvisioning(po) } catch {
        throw HelperError("provision_invalid", "VZ rejected the provisioning options: \(describe(error))")
    }
}

/// Checks that need no VZ objects; called from VMConfig.check().
func checkMacOSConfig(_ cfg: VMConfig) throws {
    try requireMacOSGuestHost()
    if let p = cfg.provision {
        guard !p.username.isEmpty, !p.passwordFile.isEmpty else {
            throw HelperError("provision_invalid", "provision needs a username and a passwordFile")
        }
        if p.username.lowercased() == NSUserName().lowercased() {
            throw HelperError("provision_invalid", "the guest user \"\(p.username)\" has the host user's name; macOS guest provisioning fails when they match")
        }
    }
    if let d = cfg.display, d.widthPixels <= 0 || d.heightPixels <= 0 || (d.pixelsPerInch ?? 80) <= 0 {
        throw HelperError("config_invalid", "display sizes must be positive")
    }
}
