import Foundation
import Virtualization

/// `install-macos` and `ipsw-latest` print one JSON object per line on stdout, for the caller to
/// parse; human-readable lines go to stderr as in `run`.
///
///   {"event":"image","build":"26B131","osVersion":"27.2.1","minimumCPUs":2,"minimumMemoryMiB":4096}
///   {"event":"progress","percent":42}
///   {"event":"done","ms":200123,"diskPath":"/…/disk.raw","diskBytes":26843545600,…}
///   {"event":"ipsw","url":"https://…","build":"26B131","osVersion":"27.2.1",…}
///   {"event":"error","code":"ipsw_unsupported","message":"…"}       then exit 1
enum Events {
    static func emit(_ obj: [String: Any]) {
        guard JSONSerialization.isValidJSONObject(obj),
              var d = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes]) else { return }
        d.append(0x0A)
        FileHandle.standardOutput.write(d)
    }

    static func fail(_ e: HelperError) -> Never {
        Log.line("FATAL \(e.code): \(e.message)")
        emit(["event": "error", "code": e.code, "message": e.message])
        exit(1)
    }
}

func osVersionString(_ v: OperatingSystemVersion) -> String {
    "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
}

private func imageFacts(_ img: VZMacOSRestoreImage) -> [String: Any] {
    var f: [String: Any] = ["build": img.buildVersion, "osVersion": osVersionString(img.operatingSystemVersion)]
    if let req = img.mostFeaturefulSupportedConfiguration {
        f["minimumCPUs"] = req.minimumSupportedCPUCount
        f["minimumMemoryMiB"] = Int(req.minimumSupportedMemorySize >> 20)
        f["supported"] = true
    } else {
        f["supported"] = false
    }
    return f
}

/// `agentbox-vz ipsw-latest`: the newest IPSW this Mac can install, from Apple's catalog. The
/// download itself is the TypeScript side's (resumable, about 25 GB).
func printLatestSupportedIpsw() -> Never {
    VZMacOSRestoreImage.fetchLatestSupported { r in
        switch r {
        case .success(let img):
            var ev = imageFacts(img)
            ev["event"] = "ipsw"
            ev["url"] = img.url.absoluteString
            Events.emit(ev)
            exit(0)
        case .failure(let e):
            Events.fail(HelperError("ipsw_fetch_failed", "cannot read Apple's restore image catalog: \(describe(e))"))
        }
    }
    dispatchMain()
}

/// `agentbox-vz install-macos <ipsw> <boxDir>`: write the platform files (hardware model, aux
/// storage, machine identifier), create a sparse disk and run VZMacOSInstaller onto it. It writes
/// no vm.json: the caller does, with `kind: "macos"` and a `provision` block for the first start.
final class MacInstaller {
    private let ipsw: URL
    private let box: BoxDir
    private let diskPath: String
    private let diskGiB: Int

    private var lockFD: Int32 = -1
    private var createdDisk: URL?
    private var vm: VZVirtualMachine?
    private var installer: VZMacOSInstaller?
    private var observation: NSKeyValueObservation?
    private var lastPercent = -1
    private var signalSources: [DispatchSourceSignal] = []
    private let startedAt = Date()

    init(ipsw: URL, box: BoxDir, diskPath: String, diskGiB: Int) {
        self.ipsw = ipsw
        self.box = box
        self.diskPath = diskPath
        self.diskGiB = diskGiB
    }

    func run() -> Never {
        do {
            try requireMacOSGuestHost()
            guard diskGiB >= 32 else { throw HelperError("config_invalid", "--disk-gib \(diskGiB): a macOS install needs at least 32 GiB") }
            guard FileManager.default.fileExists(atPath: ipsw.path) else {
                throw HelperError("ipsw_missing", "\(ipsw.path) does not exist")
            }
            try FileManager.default.createDirectory(at: box.url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try lock()
            if FileManager.default.fileExists(atPath: box.resolve(diskPath).path) {
                throw HelperError("box_exists", "\(box.resolve(diskPath).path) already exists; install into a fresh box dir")
            }
        } catch let e as HelperError {
            failAndExit(e)
        } catch {
            failAndExit(HelperError("internal", describe(error)))
        }
        installSignalHandlers()
        Log.line("agentbox-vz \(helperSourceHash) install-macos \(ipsw.path) into \(box.path)")
        VZMacOSRestoreImage.load(from: ipsw) { r in
            DispatchQueue.main.async { self.loaded(r) }
        }
        dispatchMain()
    }

    /// The same lock `run` takes, so a VM cannot boot a half-installed disk.
    private func lock() throws {
        let fd = open(box.pidFile.path, O_RDWR | O_CREAT, 0o600)
        guard fd >= 0 else { throw HelperError("pidfile_failed", "open \(box.pidFile.path): \(String(cString: strerror(errno)))") }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            close(fd)
            throw HelperError("already_running", "another agentbox-vz process owns \(box.path)")
        }
        ftruncate(fd, 0)
        let s = "\(getpid())\n"
        _ = s.withCString { write(fd, $0, strlen($0)) }
        lockFD = fd
    }

    private func loaded(_ r: Result<VZMacOSRestoreImage, Error>) {
        let img: VZMacOSRestoreImage
        switch r {
        case .success(let i): img = i
        case .failure(let e): failAndExit(HelperError("ipsw_invalid", "cannot load \(ipsw.path): \(describe(e))"))
        }
        var facts = imageFacts(img)
        guard let req = img.mostFeaturefulSupportedConfiguration else {
            failAndExit(HelperError("ipsw_unsupported", "this Mac cannot install macOS \(osVersionString(img.operatingSystemVersion)) (\(img.buildVersion)) from \(ipsw.path); the host may need a newer macOS"))
        }
        facts["event"] = "image"
        Events.emit(facts)
        Log.line("ipsw build \(img.buildVersion), macOS \(osVersionString(img.operatingSystemVersion))")

        do {
            let vm = try makeInstallVM(req)
            self.vm = vm
            let inst = VZMacOSInstaller(virtualMachine: vm, restoringFromImageAt: ipsw)
            installer = inst
            observation = inst.progress.observe(\.fractionCompleted, options: [.initial, .new]) { [weak self] p, _ in
                let pct = Int(p.fractionCompleted * 100)
                DispatchQueue.main.async { self?.progress(pct) }
            }
            inst.install { [self] r in
                DispatchQueue.main.async { self.installed(r, facts: facts) }
            }
        } catch let e as HelperError {
            failAndExit(e)
        } catch {
            failAndExit(HelperError("internal", describe(error)))
        }
    }

    private func makeInstallVM(_ req: VZMacOSConfigurationRequirements) throws -> VZVirtualMachine {
        let disk = box.resolve(diskPath)
        guard FileManager.default.createFile(atPath: disk.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
            throw HelperError("disk_invalid", "cannot create \(disk.path)")
        }
        createdDisk = disk
        do {
            let fh = try FileHandle(forWritingTo: disk)
            try fh.truncate(atOffset: UInt64(diskGiB) << 30)
            try fh.close()
        } catch {
            throw HelperError("disk_invalid", "size \(disk.path) to \(diskGiB) GiB: \(describe(error))")
        }

        let hw = req.hardwareModel
        do { try hw.dataRepresentation.write(to: box.hardwareModel, options: .atomic) } catch {
            throw HelperError("identity_invalid", "write \(box.hardwareModel.path): \(describe(error))")
        }
        let platform = VZMacPlatformConfiguration()
        platform.hardwareModel = hw
        do {
            platform.auxiliaryStorage = try VZMacAuxiliaryStorage(creatingStorageAt: box.auxStorage, hardwareModel: hw, options: [.allowOverwrite])
        } catch {
            throw HelperError("identity_invalid", "create \(box.auxStorage.path): \(describe(error))")
        }
        platform.machineIdentifier = try writeNewMacMachineIdentifier(box)

        let c = VZVirtualMachineConfiguration()
        c.platform = platform
        c.bootLoader = VZMacOSBootLoader()
        c.cpuCount = min(max(4, req.minimumSupportedCPUCount), VZVirtualMachineConfiguration.maximumAllowedCPUCount)
        c.memorySize = max(UInt64(8) << 30, req.minimumSupportedMemorySize)
        let att: VZDiskImageStorageDeviceAttachment
        do { att = try VZDiskImageStorageDeviceAttachment(url: disk, readOnly: false) } catch {
            throw HelperError("disk_invalid", "disk \(disk.path): \(describe(error))")
        }
        c.storageDevices = [VZVirtioBlockDeviceConfiguration(attachment: att)]
        let net = VZVirtioNetworkDeviceConfiguration()
        net.attachment = VZNATNetworkDeviceAttachment()
        c.networkDevices = [net]
        addMacGraphicsAndInput(c, display: nil)
        do { try c.validate() } catch {
            throw HelperError("config_invalid", "VZ rejected the install configuration: \(describe(error))")
        }
        return VZVirtualMachine(configuration: c)
    }

    private func progress(_ pct: Int) {
        guard pct > lastPercent else { return }
        lastPercent = pct
        Events.emit(["event": "progress", "percent": pct])
    }

    private func installed(_ r: Result<Void, Error>, facts: [String: Any]) {
        observation?.invalidate()
        if case .failure(let e) = r {
            failAndExit(HelperError("install_failed", "VZMacOSInstaller: \(describe(e))"))
        }
        let disk = box.resolve(diskPath)
        var st = stat()
        let allocated = stat(disk.path, &st) == 0 ? Int64(st.st_blocks) * 512 : 0
        var ev = facts
        ev["event"] = "done"
        ev["ms"] = ms(since: startedAt)
        ev["diskPath"] = disk.path
        ev["diskBytes"] = allocated
        ev["diskGiB"] = diskGiB
        Events.emit(ev)
        Log.line("installed in \(ms(since: startedAt)) ms, \(allocated >> 20) MiB allocated")
        unlock()
        exit(0)
    }

    private func installSignalHandlers() {
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let s = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            s.setEventHandler { [self] in failAndExit(HelperError("cancelled", "install interrupted by signal \(sig)")) }
            s.resume()
            signalSources.append(s)
        }
    }

    /// A failed install leaves no disk behind, so the same box dir can be retried.
    private func failAndExit(_ e: HelperError) -> Never {
        if let d = createdDisk { try? FileManager.default.removeItem(at: d) }
        unlock()
        Events.fail(e)
    }

    private func unlock() {
        if lockFD >= 0 { unlink(box.pidFile.path) }
    }
}
