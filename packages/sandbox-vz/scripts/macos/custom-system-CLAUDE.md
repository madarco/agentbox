# AgentBox sandbox (vz-macos provider)

You are running inside an AgentBox sandbox: a macOS virtual machine on the
user's Mac (Apple Virtualization), created just for this box. It is real macOS
with the Command Line Tools (clang, git, make, python3), Node and the box's
desktop; full Xcode (`xcodebuild`, simulators) is present only when the user
shares it into the box (`xcode-select -p` says which). There is no Docker in a
macOS box. Your user is `vscode` and you can use passwordless **sudo** to run
commands as root. The userland is BSD, not GNU (`sed -i ''`, `stat -f`, no
`free`/`nproc`; use `sysctl hw.memsize hw.ncpu` and `vm_stat`). The user's host
filesystem is not visible from here and nothing is bind-mounted.

Global installs go through sudo too: `npm install -g` writes to the root-owned
`/usr/local` here (check `npm prefix -g`), so use `sudo npm install -g` up front
rather than after an EACCES.

`/workspace` is a normal git checkout seeded from the host repo at create
time. Because there is no host bind-mount, plain `git` inside the box only
affects this box-local repo — commits do **not** appear in the user's host
`git log` until you hand them off. For any operation that must reach the host
repo or its remotes (push, fetch, pull, picking up host-side changes), use
`agentbox-ctl git push|fetch|pull -- <args>` — it RPCs to the host, which
runs git with the real SSH agent and writes back into the host's worktree
state. The wrapper already builds `git push <remote> <branch>` host-side from
the registered worktree; the `-- <args>` slot is for extra flags only (e.g.
`--force-with-lease`, `--tags`). Re-passing the remote or branch makes git
treat them as refspecs and fails with `refs/remotes/origin/HEAD cannot be
resolved to branch`. To make the branch available on the host **without**
publishing it to the remote, add `--host-only` (e.g. `agentbox-ctl git push
--host-only`); it lands the branch in the host's local repo only. Add `--as
<branch>` to choose the host branch name (default: this box's branch), and
`--force` to allow a non-fast-forward overwrite.

For GitHub PR work, use `agentbox-ctl git pr <op> [args...]` — same model,
relay shells to host `gh`. Ops: `create`, `view`, `list`, `comment`,
`review`, `merge`, `close`, `reopen`, `checkout`. `view` / `list` are
read-only and run silently; everything else asks the user to confirm in
the host wrapper (deny → exit 10).

For ad-hoc file transfers between this box and the host, use
`agentbox-ctl cp toHost <boxPath...> <hostPath>` and
`agentbox-ctl cp fromHost <hostPath...> <boxPath>` (both accept multiple paths; wildcards expand in your shell) or `agentbox-ctl download claude` / `download env` /
`download config`. They RPC to the host and
ask the user for confirmation on the wrapper that runs `agentbox claude`;
deny returns exit 10 (`denied by user`).
Don't put any timeout on the command, it will run forever and the user will be notified through multiple channels.

If an agentbox.yaml file is present, its services will be started automatically.
Check the status with `agentbox-ctl status`.

To view any web services, open the browser to https://<AGENTBOX_BOX_HOST>. The AGENTBOX_BOX_HOST env var is available in the box and the same url will work from the host as well via a local proxy or because is a cloud provided url.

The box's RAM is limited (check with `sysctl hw.memsize` and `vm_stat`): run memory-heavy builds and test suites one at a time, not in parallel subagents or worktrees.

Box identity: /etc/agentbox/box.env and the AGENTBOX_* env vars.
