// agentbox-vz: owns one Virtualization.framework VM for its whole life.
//
//   agentbox-vz version              print the source hash this binary was built from
//   agentbox-vz run <boxDir> [--cold]
//   agentbox-vz install-macos <ipsw> <boxDir> [--disk <path>] [--disk-gib N]
//   agentbox-vz ipsw-latest          print the newest IPSW this Mac can install (JSON)
//   agentbox-vz render-icon <flavor> <out.png>   the Dock icon of a box of that provider
//
// `run` reads <boxDir>/vm.json, boots (or restores <boxDir>/state.vzvmsave), and serves
// line-delimited JSON on <boxDir>/helper.sock until the VM stops. VZ ties a VM to the
// process that created it, so this process must outlive every client: the TypeScript
// backend spawns it detached and reconnects through the pid file and the socket.
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)
setvbuf(stderr, nil, _IOLBF, 0)

func usage() -> Never {
    FileHandle.standardError.write("usage: agentbox-vz version | run <boxDir> [--cold] | install-macos <ipsw> <boxDir> [--disk <path>] [--disk-gib N] | ipsw-latest | render-icon <flavor> <out.png>\n".data(using: .utf8)!)
    exit(64)
}

var args = Array(CommandLine.arguments.dropFirst())
guard let command = args.first else { usage() }
args.removeFirst()

switch command {
case "version":
    print(helperSourceHash)
    exit(0)
case "run":
    guard let dirArg = args.first else { usage() }
    args.removeFirst()
    var cold = false
    for a in args {
        switch a {
        case "--cold": cold = true
        default: usage()
        }
    }
    let box = BoxDir(URL(fileURLWithPath: dirArg).standardizedFileURL)
    Helper(box: box).run(cold: cold)
case "install-macos":
    guard args.count >= 2 else { usage() }
    let ipsw = URL(fileURLWithPath: args.removeFirst()).standardizedFileURL
    let box = BoxDir(URL(fileURLWithPath: args.removeFirst()).standardizedFileURL)
    var diskPath = "disk.raw"
    var diskGiB = 64
    while let a = args.first {
        args.removeFirst()
        switch a {
        case "--disk":
            guard let v = args.first else { usage() }
            args.removeFirst()
            diskPath = v
        case "--disk-gib":
            guard let v = args.first, let n = Int(v) else { usage() }
            args.removeFirst()
            diskGiB = n
        default: usage()
        }
    }
    MacInstaller(ipsw: ipsw, box: box, diskPath: diskPath, diskGiB: diskGiB).run()
case "ipsw-latest":
    printLatestSupportedIpsw()
case "render-icon":
    guard args.count == 2 else { usage() }
    do {
        try GuestIcon.writePNG(args[0], to: URL(fileURLWithPath: args[1]))
    } catch {
        FileHandle.standardError.write("render-icon: \(error)\n".data(using: .utf8)!)
        exit(1)
    }
    exit(0)
default:
    usage()
}
