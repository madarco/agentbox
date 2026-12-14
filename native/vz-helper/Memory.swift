import Darwin
import Foundation

/// What the VM costs this Mac. VZ runs the guest in an XPC service process
/// (com.apple.Virtualization.VirtualMachine, a child of launchd, not of this helper), so this
/// helper's own footprint is only its socket and window (about 20 MB). The guest's memory is
/// that service's `phys_footprint`. Several VMs each get their own service process, and the
/// only link back to a box this helper can read is the box disk: the service holds it open.
enum VMProcess {
    private static let serviceName = "com.apple.Virtualization.VirtualMachine"

    /// The pid of the service process holding `disk` open, or nil while the VM has not started.
    static func find(holding disk: URL) -> pid_t? {
        var st = stat()
        guard stat(disk.path, &st) == 0 else { return nil }
        for pid in allPids() where isService(pid) && holdsFile(pid, dev: Int32(st.st_dev), ino: st.st_ino) {
            return pid
        }
        return nil
    }

    /// `proc_pid_rusage` needs no entitlement for a process of the same user.
    static func usage(_ pid: pid_t) -> rusage_info_v4? {
        var ri = rusage_info_v4()
        let rc = withUnsafeMutablePointer(to: &ri) {
            $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) {
                proc_pid_rusage(pid, RUSAGE_INFO_V4, $0)
            }
        }
        return rc == 0 ? ri : nil
    }

    static func isService(_ pid: pid_t) -> Bool {
        var buf = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
        guard proc_pidpath(pid, &buf, UInt32(buf.count)) > 0 else { return false }
        return String(cString: buf).hasSuffix("/" + serviceName)
    }

    private static func allPids() -> [pid_t] {
        let n = proc_listallpids(nil, 0)
        guard n > 0 else { return [] }
        var pids = [pid_t](repeating: 0, count: Int(n) + 64)
        let got = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
        return got > 0 ? Array(pids.prefix(Int(got))) : []
    }

    private static func holdsFile(_ pid: pid_t, dev: Int32, ino: UInt64) -> Bool {
        let size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, nil, 0)
        guard size > 0 else { return false }
        let count = Int(size) / MemoryLayout<proc_fdinfo>.stride
        var fds = [proc_fdinfo](repeating: proc_fdinfo(), count: count)
        let got = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, &fds, size)
        guard got > 0 else { return false }
        for fd in fds.prefix(Int(got) / MemoryLayout<proc_fdinfo>.stride) where fd.proc_fdtype == PROX_FDTYPE_VNODE {
            var vi = vnode_fdinfowithpath()
            let r = proc_pidfdinfo(pid, fd.proc_fd, PROC_PIDFDVNODEPATHINFO, &vi, Int32(MemoryLayout<vnode_fdinfowithpath>.size))
            if r > 0 && vi.pvip.vip_vi.vi_stat.vst_dev == dev && vi.pvip.vip_vi.vi_stat.vst_ino == ino {
                return true
            }
        }
        return false
    }
}
