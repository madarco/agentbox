// agentbox-vz: owns one Virtualization.framework VM for its whole life.
//
//   agentbox-vz version              print the source hash this binary was built from
//   agentbox-vz run <boxDir> [--cold]
//
// `run` reads <boxDir>/vm.json, boots (or restores <boxDir>/state.vzvmsave), and serves
// line-delimited JSON on <boxDir>/helper.sock until the VM stops. VZ ties a VM to the
// process that created it, so this process must outlive every client: the TypeScript
// backend spawns it detached and reconnects through the pid file and the socket.
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)
setvbuf(stderr, nil, _IOLBF, 0)

func usage() -> Never {
    FileHandle.standardError.write("usage: agentbox-vz version | run <boxDir> [--cold]\n".data(using: .utf8)!)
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
default:
    usage()
}
