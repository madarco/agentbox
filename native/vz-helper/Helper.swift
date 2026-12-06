import AppKit
import Virtualization

/// One VM, its control socket, and the files that let a later process find it.
final class Helper: NSObject, VZVirtualMachineDelegate {
    enum Phase: String {
        case starting, restoring, running, paused, saving, stopping
    }

    private let box: BoxDir
    private var config: VMConfig!
    private var vzConfig: VZVirtualMachineConfiguration!
    private var vm: VZVirtualMachine!
    private var server: ControlServer!
    private var resolver: AddressResolver!
    private var ipListener: IpReportListener!
    private var macAddress = ""

    private var phase: Phase = .starting
    private var bootedFrom: String?
    private var restoreError: String?
    private var saveSupport: String?
    private let startedAt = Date()
    private var runningSince: Date?
    private var pidFD: Int32 = -1
    private var consoleFD: Int32 = -1

    private var stopRequestedAt: Date?
    private var stopWaiters: [ControlServer.Reply] = []
    private var signalSources: [DispatchSourceSignal] = []
    private var finished = false
    private let window = VMWindow()
    private var appDelegate: HelperAppDelegate?
    private var activity: NSObjectProtocol?

    init(box: BoxDir) {
        self.box = box
    }

    // MARK: startup

    func run(cold: Bool) -> Never {
        signal(SIGPIPE, SIG_IGN)
        // An accessory app: no Dock icon or menu bar until `show` opens a window. AppKit's run loop
        // serves the main queue, so the socket, the signal sources and VZ's callbacks run on it
        // exactly as they did under dispatchMain().
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        // An AppKit process with no window is a candidate for App Nap, which would throttle the
        // main queue (socket replies, stop timeouts); the dispatchMain() daemon never was.
        activity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep], reason: "agentbox-vz owns a running VM")
        do {
            try acquirePidFile()
            try? FileManager.default.removeItem(at: box.exitRecord)
            Log.line("agentbox-vz \(helperSourceHash) pid \(getpid()) box \(box.path)")
            config = try VMConfig.load(box)
            vzConfig = try buildConfiguration()
            do {
                try vzConfig.validateSaveRestoreSupport()
            } catch {
                saveSupport = describe(error)
                Log.line("this configuration cannot save/restore: \(saveSupport!)")
            }
            resolver = AddressResolver(hostname: config.hostname, mac: macAddress)
            ipListener = IpReportListener { [weak self] ip in self?.resolver.report(ip) }
            server = ControlServer(path: box.socket.path) { [weak self] op, args, reply in
                self?.handle(op, args, reply)
            }
            try server.start()
        } catch let e as HelperError {
            fail(e)
        } catch {
            fail(HelperError("internal", describe(error)))
        }
        installSignalHandlers()
        window.onKeyChange = { [weak self] key in self?.shareClipboard(key) }
        let delegate = HelperAppDelegate(
            closeWindow: { [weak self] in _ = self?.window.hide() },
            systemQuit: { [weak self] in self?.stopForExit() })
        appDelegate = delegate
        app.delegate = delegate
        boot(cold: cold)
        app.run()
        // run() returns only after NSApp.stop(_:), which nothing calls; the process ends in finish().
        exit(0)
    }

    /// The pid file is also the lock: a second helper for the same box dir refuses to start
    /// instead of booting the same disk twice.
    private func acquirePidFile() throws {
        var fd: Int32 = -1
        for _ in 0..<5 {
            fd = open(box.pidFile.path, O_RDWR | O_CREAT, 0o600)
            guard fd >= 0 else { throw HelperError("pidfile_failed", "open \(box.pidFile.path): \(String(cString: strerror(errno)))") }
            if flock(fd, LOCK_EX | LOCK_NB) != 0 {
                let other = (try? String(contentsOf: box.pidFile, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "?"
                close(fd)
                // Not fail(): that would overwrite the running helper's files.
                Log.line("FATAL already_running: another helper (pid \(other)) owns \(box.path)")
                exit(3)
            }
            // A helper exiting unlinks the file it locked; holding the lock on that orphaned
            // inode would let a third helper lock a fresh file. Retry until the path is ours.
            var held = stat(), named = stat()
            if fstat(fd, &held) == 0 && stat(box.pidFile.path, &named) == 0 && held.st_ino == named.st_ino {
                break
            }
            close(fd)
            fd = -1
        }
        guard fd >= 0 else { throw HelperError("pidfile_failed", "\(box.pidFile.path) kept changing under the lock") }
        ftruncate(fd, 0)
        let s = "\(getpid())\n"
        _ = s.withCString { write(fd, $0, strlen($0)) }
        pidFD = fd
    }

    private func buildConfiguration() throws -> VZVirtualMachineConfiguration {
        let c = VZVirtualMachineConfiguration()
        c.cpuCount = config.cpus
        c.memorySize = UInt64(config.memoryMiB) << 20

        if config.kind == "macos" {
            c.platform = try macPlatformConfiguration(box)
            c.bootLoader = VZMacOSBootLoader()
            addMacGraphicsAndInput(c, display: config.display)
        } else {
            let platform = VZGenericPlatformConfiguration()
            platform.machineIdentifier = try loadOrCreateMachineIdentifier()
            c.platform = platform

            let boot = VZEFIBootLoader()
            boot.variableStore = try loadOrCreateEFIStore()
            c.bootLoader = boot
            c.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
            if let d = config.display {
                // Opt-in: a Linux box stays headless unless vm.json asks for a screen to `show`.
                let g = VZVirtioGraphicsDeviceConfiguration()
                g.scanouts = [VZVirtioGraphicsScanoutConfiguration(widthInPixels: d.widthPixels, heightInPixels: d.heightPixels)]
                c.graphicsDevices = [g]
                c.keyboards = [VZUSBKeyboardConfiguration()]
                c.pointingDevices = [VZUSBScreenCoordinatePointingDeviceConfiguration()]
            }
        }

        c.storageDevices = try config.disks.map(storageDevice)

        let net = VZVirtioNetworkDeviceConfiguration()
        net.attachment = VZNATNetworkDeviceAttachment()
        let mac = try loadOrCreateMAC()
        net.macAddress = mac
        macAddress = mac.string
        c.networkDevices = [net]

        c.memoryBalloonDevices = [VZVirtioTraditionalMemoryBalloonDeviceConfiguration()]
        c.socketDevices = [VZVirtioSocketDeviceConfiguration()]
        if config.console ?? (config.kind == "linux") { c.serialPorts = [try serialPort()] }
        if config.clipboard == true { c.consoleDevices = [spiceAgentConsole()] }

        var shares: [VZDirectorySharingDeviceConfiguration] = []
        for s in config.shares ?? [] {
            do { try VZVirtioFileSystemDeviceConfiguration.validateTag(s.tag) } catch {
                throw HelperError("config_invalid", "share tag \"\(s.tag)\": \(describe(error))")
            }
            let dir = box.resolve(s.path)
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: dir.path, isDirectory: &isDir), isDir.boolValue else {
                throw HelperError("config_invalid", "share \(s.tag): \(dir.path) is not a directory")
            }
            let fs = VZVirtioFileSystemDeviceConfiguration(tag: s.tag)
            fs.share = VZSingleDirectoryShare(directory: VZSharedDirectory(url: dir, readOnly: s.readOnly ?? false))
            shares.append(fs)
        }
        c.directorySharingDevices = shares

        do { try c.validate() } catch {
            throw HelperError("config_invalid", "VZ rejected the configuration: \(describe(error))")
        }
        return c
    }

    private func loadOrCreateMachineIdentifier() throws -> VZGenericMachineIdentifier {
        if let d = try? Data(contentsOf: box.machineId) {
            guard let id = VZGenericMachineIdentifier(dataRepresentation: d) else {
                throw HelperError("identity_invalid", "\(box.machineId.path) is not a VZ machine identifier")
            }
            return id
        }
        let id = VZGenericMachineIdentifier()
        do { try id.dataRepresentation.write(to: box.machineId, options: .atomic) } catch {
            throw HelperError("identity_invalid", "write \(box.machineId.path): \(describe(error))")
        }
        return id
    }

    private func loadOrCreateEFIStore() throws -> VZEFIVariableStore {
        if FileManager.default.fileExists(atPath: box.efiVars.path) {
            return VZEFIVariableStore(url: box.efiVars)
        }
        do { return try VZEFIVariableStore(creatingVariableStoreAt: box.efiVars) } catch {
            throw HelperError("identity_invalid", "create \(box.efiVars.path): \(describe(error))")
        }
    }

    private func loadOrCreateMAC() throws -> VZMACAddress {
        if let s = try? String(contentsOf: box.mac, encoding: .utf8) {
            guard let m = VZMACAddress(string: s.trimmingCharacters(in: .whitespacesAndNewlines)) else {
                throw HelperError("identity_invalid", "\(box.mac.path) does not hold a MAC address")
            }
            return m
        }
        let m = VZMACAddress.randomLocallyAdministered()
        do { try (m.string + "\n").write(to: box.mac, atomically: true, encoding: .utf8) } catch {
            throw HelperError("identity_invalid", "write \(box.mac.path): \(describe(error))")
        }
        return m
    }

    private func storageDevice(_ d: DiskSpec) throws -> VZStorageDeviceConfiguration {
        let url = box.resolve(d.path)
        guard FileManager.default.fileExists(atPath: url.path) else {
            throw HelperError("disk_missing", "disk \(url.path) does not exist")
        }
        let cache: VZDiskImageCachingMode = d.cache == "cached" ? .cached : d.cache == "uncached" ? .uncached : .automatic
        let sync: VZDiskImageSynchronizationMode = d.sync == "full" ? .full : d.sync == "none" ? .none : .fsync
        let att: VZDiskImageStorageDeviceAttachment
        do {
            att = try VZDiskImageStorageDeviceAttachment(url: url, readOnly: d.readOnly ?? false, cachingMode: cache, synchronizationMode: sync)
        } catch {
            throw HelperError("disk_invalid", "disk \(url.path): \(describe(error))")
        }
        switch d.bus ?? "virtio" {
        case "nvme": return VZNVMExpressControllerDeviceConfiguration(attachment: att)
        case "usb": return VZUSBMassStorageDeviceConfiguration(attachment: att)
        default: return VZVirtioBlockDeviceConfiguration(attachment: att)
        }
    }

    /// hvc0 goes to console.log; console.in is a FIFO whose bytes reach the guest's console, so a
    /// bake can type into a live ISO's root shell (`printf 'cmd\n' > console.in`, or the `console` op).
    private func serialPort() throws -> VZSerialPortConfiguration {
        let fm = FileManager.default
        if let attrs = try? fm.attributesOfItem(atPath: box.consoleLog.path),
           let size = attrs[.size] as? UInt64, size > 8 << 20 {
            let prev = box.file("console.log.prev")
            try? fm.removeItem(at: prev)
            try? fm.moveItem(at: box.consoleLog, to: prev)
        }
        if !fm.fileExists(atPath: box.consoleLog.path) { fm.createFile(atPath: box.consoleLog.path, contents: nil) }
        guard let out = FileHandle(forWritingAtPath: box.consoleLog.path) else {
            throw HelperError("console_failed", "open \(box.consoleLog.path)")
        }
        out.seekToEndOfFile()

        var st = stat()
        if lstat(box.consoleIn.path, &st) == 0 && (st.st_mode & S_IFMT) != S_IFIFO {
            unlink(box.consoleIn.path)
        }
        if lstat(box.consoleIn.path, &st) != 0 && mkfifo(box.consoleIn.path, 0o600) != 0 {
            throw HelperError("console_failed", "mkfifo \(box.consoleIn.path): \(String(cString: strerror(errno)))")
        }
        // O_RDWR keeps a writer open ourselves, so the guest never sees EOF when an outside
        // writer closes, and the `console` op can write to the same fd.
        let fd = open(box.consoleIn.path, O_RDWR)
        guard fd >= 0 else { throw HelperError("console_failed", "open \(box.consoleIn.path): \(String(cString: strerror(errno)))") }
        consoleFD = fd
        let port = VZVirtioConsoleDeviceSerialPortConfiguration()
        port.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: FileHandle(fileDescriptor: fd), fileHandleForWriting: out)
        return port
    }

    /// The host side of clipboard sharing: VZ speaks the SPICE agent protocol on a virtio console
    /// port named com.redhat.spice.0, and the guest's spice-vdagent answers it. Text only; VZ
    /// advertises no file transfer. Once plugged, the guest can read and replace the Mac's
    /// clipboard whenever it likes, window or not, so `shareClipboard` keeps the attachment
    /// unplugged except while the box's window is the key window.
    private func spiceAgentConsole() -> VZVirtioConsoleDeviceConfiguration {
        let spice = VZSpiceAgentPortAttachment()
        spice.sharesClipboard = true
        let port = VZVirtioConsolePortConfiguration()
        port.name = VZSpiceAgentPortAttachment.spiceAgentPortName
        port.attachment = spice
        let dev = VZVirtioConsoleDeviceConfiguration()
        dev.ports[0] = port
        return dev
    }

    /// The live attachment VZ built from the configuration. Only this instance can be plugged
    /// back in: setting a freshly made VZSpiceAgentPortAttachment on a running VM's port crashes
    /// inside VZ (EXC_BAD_ACCESS in -[VZSpiceAgentPortAttachment _attachment], macOS 27.2).
    private var spiceAttachment: VZSerialPortAttachment?

    private var spicePort: VZVirtioConsolePort? {
        (vm?.consoleDevices.first as? VZVirtioConsoleDevice)?.ports[0]
    }

    private func shareClipboard(_ on: Bool) {
        guard let port = spicePort, let spice = spiceAttachment, (port.attachment != nil) != on else { return }
        port.attachment = on ? spice : nil
        Log.line("clipboard sharing \(on ? "on (window is key)" : "off")")
    }

    private func makeVM() {
        vm = VZVirtualMachine(configuration: vzConfig)
        vm.delegate = self
        window.attach(vm)
        spiceAttachment = spicePort?.attachment
        if let port = spicePort, !window.isKey { port.attachment = nil }
        if let dev = vm.socketDevices.first as? VZVirtioSocketDevice {
            let l = VZVirtioSocketListener()
            l.delegate = ipListener
            dev.setSocketListener(l, forPort: config.ipReportPort ?? VMConfig.defaultIpReportPort)
        }
    }

    // MARK: boot

    private func boot(cold: Bool) {
        makeVM()
        let hasSave = FileManager.default.fileExists(atPath: box.saveFile.path)
        if hasSave && cold {
            restoreError = "cold boot requested; the save file is discarded once the guest runs"
            Log.line(restoreError!)
        }
        if hasSave && !cold {
            restore()
        } else {
            coldBoot()
        }
    }

    /// The save file lives until a guest runs from this boot, and no longer. Until then the disk
    /// still matches it, so a start that fails (a refused restore, then a refused cold boot) keeps
    /// the box's saved state for the next start. Once a guest runs the disk moves on: restoring the
    /// old image would corrupt it, and VZ will not save over the file (code 11).
    private func discardSaveFile() {
        let fm = FileManager.default
        guard fm.fileExists(atPath: box.saveFile.path) else { return }
        do { try fm.removeItem(at: box.saveFile) } catch {
            Log.line("could not remove \(box.saveFile.path) after the guest started: \(describe(error)); it must not be restored")
        }
    }

    private func restore() {
        phase = .restoring
        let t = Date()
        vm.restoreMachineStateFrom(url: box.saveFile) { [self] err in
            if let err {
                // Refused for want of a slot, nothing was restored: the save file is still good.
                if let limit = vmLimitError(err) { fail(limit) }
                restoreError = describe(err)
                Log.line("restore failed, cold booting instead; the save file stays until the cold boot starts: \(restoreError!)")
                makeVM()
                coldBoot()
                return
            }
            vm.resume { [self] r in
                switch r {
                case .success:
                    discardSaveFile()
                    bootedFrom = "restore"
                    phase = .running
                    runningSince = Date()
                    Log.line("restored and resumed in \(ms(since: t)) ms")
                case .failure(let e):
                    restoreError = "resume after restore: \(describe(e))"
                    Log.line("\(restoreError!); force stopping and cold booting")
                    vm.stop { [self] _ in
                        makeVM()
                        coldBoot()
                    }
                }
            }
        }
    }

    private func coldBoot() {
        phase = .starting
        let t = Date()
        let started: (Result<Void, Error>) -> Void = { [self] r in
            switch r {
            case .success:
                discardSaveFile()
                bootedFrom = "cold"
                phase = .running
                runningSince = Date()
                Log.line("started in \(ms(since: t)) ms")
            case .failure(let e):
                var he = (e as? HelperError) ?? vmLimitError(e) ?? HelperError("start_failed", describe(e))
                if FileManager.default.fileExists(atPath: box.saveFile.path) {
                    he = HelperError(he.code, "\(he.message) The save file \(box.saveFile.path) was kept for the next start.")
                }
                fail(he)
            }
        }
        if config.kind == "macos" {
            startMacOSGuest(vm, box: box, config: config, completion: started)
        } else {
            vm.start(completionHandler: started)
        }
    }

    // MARK: requests

    private func handle(_ op: String, _ args: [String: Any], _ reply: @escaping ControlServer.Reply) {
        switch op {
        case "state": reply(.success(stateJSON()))
        case "ip": ip(waitMs: intArg(args["waitMs"]) ?? 0, reply)
        case "pause": pause(reply)
        case "resume": resume(reply)
        case "save": save(reply)
        case "stop":
            stop(force: (args["force"] as? Bool) ?? false,
                 timeoutMs: intArg(args["timeoutMs"]) ?? 30_000, reply: reply)
        case "slots":
            reply(.success(["kind": config.kind, "holdsMacOSSlot": config.kind == "macos", "macOSSlotLimit": macOSSlotLimit]))
        case "console": console(args["data"] as? String, reply)
        case "memory": reply(.success(memoryJSON()))
        case "balloon": balloon(args["targetMiB"], reply)
        case "show": show(title: args["title"] as? String, reply)
        case "hide": reply(.success(window.hide()))
        case "screenshot":
            guard let path = args["path"] as? String else {
                reply(.failure(HelperError("bad_request", "screenshot needs a string \"path\"")))
                return
            }
            window.screenshot(to: path, reply)
        default:
            reply(.failure(HelperError("unknown_op", "unknown op \"\(op)\"")))
        }
    }

    private func intArg(_ v: Any?) -> Int? {
        if let n = v as? NSNumber { return n.intValue }
        return nil
    }

    private func stateJSON() -> [String: Any] {
        var s: [String: Any] = [
            "pid": Int(getpid()),
            "helperVersion": helperSourceHash,
            "kind": config.kind,
            "phase": phase.rawValue,
            "vmState": vmStateName(vm.state),
            "startedAt": Log.iso(startedAt),
            "cpus": config.cpus,
            "memoryMiB": config.memoryMiB,
            "mac": macAddress,
            "saveSupported": saveSupport == nil,
            "hasDisplay": !vzConfig.graphicsDevices.isEmpty,
            "clipboard": !vzConfig.consoleDevices.isEmpty,
            "clipboardShared": spicePort?.attachment != nil,
            "windowOpen": window.isOpen,
        ]
        if let b = bootedFrom { s["bootedFrom"] = b }
        if let r = restoreError { s["restoreError"] = r }
        if let r = saveSupport { s["saveUnsupportedReason"] = r }
        if let r = runningSince { s["runningSince"] = Log.iso(r) }
        if let h = config.hostname { s["hostname"] = h }
        if config.kind == "macos" { s["provisioned"] = FileManager.default.fileExists(atPath: box.provisionedMarker.path) }
        if let a = resolver.resolve() {
            s["ip"] = a.ip
            s["ipSource"] = a.source
        }
        return s
    }

    private func vmStateName(_ st: VZVirtualMachine.State) -> String {
        switch st {
        case .stopped: return "stopped"
        case .running: return "running"
        case .paused: return "paused"
        case .error: return "error"
        case .starting: return "starting"
        case .pausing: return "pausing"
        case .resuming: return "resuming"
        case .stopping: return "stopping"
        case .saving: return "saving"
        case .restoring: return "restoring"
        @unknown default: return "unknown"
        }
    }

    private func ip(waitMs: Int, _ reply: @escaping ControlServer.Reply) {
        let deadline = Date().addingTimeInterval(Double(max(0, min(waitMs, 600_000))) / 1000)
        func attempt() {
            if let a = resolver.resolve() {
                reply(.success(["ip": a.ip, "source": a.source]))
            } else if Date() >= deadline || finished {
                reply(.success(["ip": NSNull(), "source": NSNull()]))
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { attempt() }
            }
        }
        attempt()
    }

    private func show(title: String?, _ reply: @escaping ControlServer.Reply) {
        guard !vzConfig.graphicsDevices.isEmpty else {
            reply(.failure(HelperError("no_display", "this VM has no display; a Linux box needs \"display\" in vm.json")))
            return
        }
        let d = config.display
        let px = CGSize(width: d?.widthPixels ?? macDefaultDisplayWidth, height: d?.heightPixels ?? macDefaultDisplayHeight)
        let given = title.flatMap { $0.isEmpty ? nil : $0 }
        reply(.success(window.show(vm: vm, title: given, defaultTitle: config.hostname ?? box.url.lastPathComponent,
                                   displayPixels: px)))
    }

    // MARK: memory

    private var vmPid: pid_t?

    private var balloonDevice: VZVirtioTraditionalMemoryBalloonDevice? {
        vm?.memoryBalloonDevices.first as? VZVirtioTraditionalMemoryBalloonDevice
    }

    /// The VM's service process, found once by the box disk it holds and re-found if it changed
    /// (a restore that fell back to a cold boot makes a new VZVirtualMachine).
    private func vmProcess() -> pid_t? {
        if let p = vmPid, VMProcess.isService(p), VMProcess.usage(p) != nil { return p }
        guard let disk = config.disks.first else { return nil }
        vmPid = VMProcess.find(holding: box.resolve(disk.path))
        return vmPid
    }

    /// What the VM really holds: the service process's `phys_footprint` (compressed pages count at
    /// their compressed size), its resident size, and the balloon's target.
    private func memoryJSON() -> [String: Any] {
        var m: [String: Any] = ["configuredMiB": config.memoryMiB]
        if let t = balloonDevice?.targetVirtualMachineMemorySize { m["balloonTargetMiB"] = Int(t >> 20) }
        if let p = vmProcess(), let u = VMProcess.usage(p) {
            m["vmPid"] = Int(p)
            m["footprintMiB"] = Int(u.ri_phys_footprint >> 20)
            m["residentMiB"] = Int(u.ri_resident_size >> 20)
            m["peakFootprintMiB"] = Int(u.ri_lifetime_max_phys_footprint >> 20)
        }
        if let u = VMProcess.usage(getpid()) { m["helperFootprintMiB"] = Int(u.ri_phys_footprint >> 20) }
        return m
    }

    /// Set the balloon's target: the guest gives back everything above it. Clamped to what VZ
    /// allows and to the configured size; a policy floor is the caller's.
    private func balloon(_ arg: Any?, _ reply: @escaping ControlServer.Reply) {
        guard let n = arg as? NSNumber, n.intValue > 0 else {
            reply(.failure(HelperError("bad_request", "balloon needs a positive number \"targetMiB\"")))
            return
        }
        guard phase == .running || phase == .paused else { reply(.failure(busy("set the balloon"))); return }
        guard let dev = balloonDevice else {
            reply(.failure(HelperError("unsupported", "this VM has no memory balloon device")))
            return
        }
        let minMiB = Int(VZVirtualMachineConfiguration.minimumAllowedMemorySize >> 20)
        let mib = min(max(n.intValue, minMiB), config.memoryMiB)
        dev.targetVirtualMachineMemorySize = UInt64(mib) << 20
        Log.line("balloon target \(mib) MiB of \(config.memoryMiB)")
        reply(.success(memoryJSON()))
    }

    private func busy(_ what: String) -> HelperError {
        HelperError("busy", "cannot \(what) while the VM is \(phase.rawValue)")
    }

    private func pause(_ reply: @escaping ControlServer.Reply) {
        if phase == .paused { reply(.success(["phase": "paused", "ms": 0])); return }
        guard phase == .running, vm.canPause else { reply(.failure(busy("pause"))); return }
        let t = Date()
        vm.pause { [self] r in
            switch r {
            case .success:
                phase = .paused
                reply(.success(["phase": "paused", "ms": ms(since: t)]))
            case .failure(let e):
                reply(.failure(HelperError("pause_failed", describe(e))))
            }
        }
    }

    private func resume(_ reply: @escaping ControlServer.Reply) {
        if phase == .running { reply(.success(["phase": "running", "ms": 0])); return }
        guard phase == .paused, vm.canResume else { reply(.failure(busy("resume"))); return }
        let t = Date()
        vm.resume { [self] r in
            switch r {
            case .success:
                phase = .running
                reply(.success(["phase": "running", "ms": ms(since: t)]))
            case .failure(let e):
                reply(.failure(HelperError("resume_failed", describe(e))))
            }
        }
    }

    /// Pause, write the save file, exit. The reply goes out before the process ends.
    private func save(_ reply: @escaping ControlServer.Reply) {
        if let why = saveSupport {
            reply(.failure(HelperError("save_unsupported", why)))
            return
        }
        guard phase == .running || phase == .paused else { reply(.failure(busy("save"))); return }
        let wasRunning = phase == .running
        phase = .saving
        let t = Date()
        let writeState = { [self] in
            // Saved straight to its final name: a save file renamed after the fact fails to
            // restore ("permission denied", VZErrorDomain 12). A crash mid-save leaves a file
            // that fails to restore, which boot() already treats as "consume and cold boot".
            // Any file already there is a leftover (a restore consumes its file) and VZ refuses
            // to overwrite it.
            try? FileManager.default.removeItem(at: box.saveFile)
            vm.saveMachineStateTo(url: box.saveFile) { [self] err in
                if let err {
                    try? FileManager.default.removeItem(at: box.saveFile)
                    reply(.failure(HelperError("save_failed", describe(err))))
                    if wasRunning {
                        vm.resume { [self] _ in phase = vm.state == .running ? .running : .paused }
                    } else {
                        phase = .paused
                    }
                    return
                }
                let bytes = ((try? FileManager.default.attributesOfItem(atPath: box.saveFile.path))?[.size] as? NSNumber)?.int64Value ?? 0
                let took = ms(since: t)
                Log.line("saved \(bytes) bytes in \(took) ms")
                reply(.success(["path": box.saveFile.path, "bytes": bytes, "ms": took]))
                finish(reason: "saved", how: nil)
            }
        }
        if wasRunning {
            vm.pause { [self] r in
                if case .failure(let e) = r {
                    phase = .running
                    reply(.failure(HelperError("save_failed", "pause before save: \(describe(e))")))
                    return
                }
                writeState()
            }
        } else {
            writeState()
        }
    }

    /// The guest shutdown over SSH is the caller's first step; this is the fallback: VZ's stop
    /// request (Ubuntu honours it, macOS and Omarchy guests ignore it), then a forced stop.
    private func stop(force: Bool, timeoutMs: Int, reply: ControlServer.Reply?) {
        if phase == .stopping {
            if let reply { stopWaiters.append(reply) }
            if force { forceStop() }
            return
        }
        guard phase == .running || phase == .paused else {
            reply?(.failure(busy("stop")))
            return
        }
        if let reply { stopWaiters.append(reply) }
        phase = .stopping
        stopRequestedAt = Date()
        // macOS guests ignore VZ's stop request (Phase 0): asking would only add the timeout.
        if !force && config.kind != "macos" && vm.canRequestStop {
            do {
                try vm.requestStop()
                Log.line("requested a guest stop; forcing in \(timeoutMs) ms")
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(max(0, timeoutMs))) { [self] in
                    if !finished { forceStop() }
                }
                return
            } catch {
                Log.line("requestStop failed: \(describe(error))")
            }
        }
        forceStop()
    }

    private var forcing = false
    private func forceStop() {
        guard !forcing, !finished else { return }
        forcing = true
        Log.line("force stopping the VM")
        vm.stop { [self] err in
            if let err { Log.line("force stop reported: \(describe(err))") }
            finish(reason: "stopped", how: "force")
        }
    }

    private func console(_ data: String?, _ reply: @escaping ControlServer.Reply) {
        guard let data else { reply(.failure(HelperError("bad_request", "console needs a string \"data\""))); return }
        guard consoleFD >= 0 else { reply(.failure(HelperError("unsupported", "this VM has no serial console"))); return }
        let bytes = Array(data.utf8)
        var off = 0
        while off < bytes.count {
            let n = bytes[off...].withUnsafeBytes { write(consoleFD, $0.baseAddress!, $0.count) }
            if n <= 0 {
                reply(.failure(HelperError("console_failed", String(cString: strerror(errno)))))
                return
            }
            off += n
        }
        reply(.success(["bytes": bytes.count]))
    }

    // MARK: VZVirtualMachineDelegate

    func guestDidStop(_ virtualMachine: VZVirtualMachine) {
        finish(reason: phase == .stopping ? "stopped" : "guest_stopped",
               how: phase == .stopping ? "requestStop" : "guest")
    }

    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
        fail(HelperError("vm_error", describe(error)))
    }

    // MARK: exit

    private func installSignalHandlers() {
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let s = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            s.setEventHandler { [self] in
                Log.line("signal \(sig): stopping")
                stopForExit()
            }
            s.resume()
            signalSources.append(s)
        }
    }

    /// SIGTERM, SIGINT and a system quit: stop the VM and exit.
    private func stopForExit() {
        if phase == .starting || phase == .restoring || phase == .saving {
            forceStop()
        } else {
            stop(force: phase == .stopping, timeoutMs: 30_000, reply: nil)
        }
    }

    /// Answer stop waiters, leave helper.exit.json for whoever looks next, remove the socket and
    /// the pid file, exit.
    private func finish(reason: String, how: String?) -> Never {
        finished = true
        var result: [String: Any] = ["reason": reason]
        if let how { result["how"] = how }
        if let t = stopRequestedAt { result["ms"] = ms(since: t) }
        for w in stopWaiters { w(.success(result)) }
        stopWaiters = []
        writeExit(reason: reason, how: how, error: nil)
        Log.line("exiting: \(reason)\(how.map { " (\($0))" } ?? "")")
        cleanupAndExit(0)
    }

    private func fail(_ e: HelperError) -> Never {
        finished = true
        Log.line("FATAL \(e.code): \(e.message)")
        for w in stopWaiters { w(.failure(e)) }
        stopWaiters = []
        writeExit(reason: "error", how: nil, error: e)
        cleanupAndExit(1)
    }

    private func writeExit(reason: String, how: String?, error: HelperError?) {
        var rec: [String: Any] = [
            "pid": Int(getpid()),
            "reason": reason,
            "at": Log.iso(Date()),
            "helperVersion": helperSourceHash,
        ]
        if let how { rec["how"] = how }
        if let error { rec["error"] = error.json }
        if let b = bootedFrom { rec["bootedFrom"] = b }
        if let r = restoreError { rec["restoreError"] = r }
        writeJSONAtomically(rec, to: box.exitRecord)
    }

    private func cleanupAndExit(_ code: Int32) -> Never {
        server?.remove()
        if pidFD >= 0 { unlink(box.pidFile.path) }
        exit(code)
    }
}
