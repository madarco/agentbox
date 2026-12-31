# Heaven

Run your agents in Heaven sandboxes, a community provider with in-box Docker, a browser, public preview URLs and pause and resume that keeps memory

Run your agents in a [Heaven](https://heaven.dev) sandbox, a Linux VM with its own kernel, using the same `agentbox` commands as a local box. You get in-box Docker, a browser, a public HTTPS preview URL per port, pause and resume that keeps running programs, and checkpoints, with no local Docker needed. Heaven is a community provider: a [plugin](build-a-provider.md) published as its own package (`@heavendotdev/agentbox-provider`), not bundled with AgentBox.

Use it with `--provider heaven`. To compare, see the built-in [local-docker](local-docker.md), [hetzner](hetzner.md), [daytona](daytona.md), [vercel](vercel.md) and [e2b](e2b.md).

> **Community provider**
>
> Maintained outside AgentBox at [`heavendotdev/agentbox-provider`](https://github.com/heavendotdev/agentbox-provider). Report bugs at the [issue tracker](https://github.com/heavendotdev/agentbox-provider/issues).

## Install

You need AgentBox 0.31.4 or later, Node.js 22.18 or later and OpenSSH. Install and register the plugin:

```bash
curl -fsSLO https://github.com/heavendotdev/agentbox-provider/releases/latest/download/agentbox-provider.tgz
npm i -g ./agentbox-provider.tgz
agentbox plugin add @heavendotdev/agentbox-provider
```

To update it, run these commands again. `agentbox self-update` updates only plugins published on npm.

A plugin runs with full access to your machine and credentials, so only add plugins you trust. See [build-a-provider](build-a-provider.md).

## Credentials

Create a project API key with **Full access** at [heaven.dev/projects](https://heaven.dev/projects). On a terminal, AgentBox asks for it the first time and saves it to `~/.agentbox/secrets.env`. Or set it yourself:

```bash
export HEAVEN_API_KEY=your_heaven_key_here
agentbox doctor
```

AgentBox never reads your project `.env` files for it. See [environment](environment.md).

## Base image

Heaven boots boxes from a snapshot, so bake one once. It takes about a minute:

```bash
agentbox prepare --provider heaven
```

The snapshot has the AgentBox runtime, Docker, a browser and your agent settings. To add an agent too, so its boxes start sooner, also run `agentbox prepare --provider heaven --agents claude`. Credentials aren't baked in: AgentBox adds them to each box at create.

## Use it

```bash
agentbox heaven claude
```

AgentBox copies your repo, stash and untracked files into the box (see [teleport-a-project](teleport-a-project.md)), on branch `agentbox/<box-name>`. Then [run an agent](run-an-agent.md) and [access your box](access-your-box.md) as usual.

## Pause / resume

`pause` saves the box's memory and stops its charges. `start` carries on with the same programs. `stop` keeps only the files.

```bash
agentbox pause <box>
agentbox start <box>
```

AgentBox pauses a box when its agent has been idle for 45 minutes. Create it with `--persistent` to keep it running.

## Checkpoints

A checkpoint is a Heaven snapshot of the box's disk. The box pauses for a few seconds while it's made, then its programs carry on. Boot a new box from it to skip setup:

```bash
agentbox checkpoint create --name setup
agentbox create --provider heaven --snapshot setup
```

## Specs

| Spec             |                                                      |
| ---------------- | ---------------------------------------------------- |
| Box              | One Linux VM per box                                 |
| Base image       | Snapshot baked by `agentbox prepare`                 |
| Docker-in-Docker | Yes, with Docker Compose                             |
| Live snapshots   | Pause and resume keep memory; checkpoints keep files |
| Preview URL      | Public HTTPS per port; web proxy on 80               |

## Configuration

| Setting | Where                | Notes                                                                                                                                      |
| ------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| VM size | `--size` on `prepare` | `small` (2 vCPU, 4 GiB, 25 GiB disk), `medium` (4 vCPU, 8 GiB, 50 GiB disk, the default) or `large` (8 vCPU, 16 GiB, 100 GiB disk) |

A box has the size of its snapshot. To change it, run `agentbox prepare --provider heaven --size large`.

## Caveats

Keep these in mind on Heaven:

- **Public preview URLs**: anyone who has a box's URL can open what listens on that port. Each URL has a random 32-character ID in it.
- **No `agentbox code` or `agentbox open`**: to use an editor, install Heaven's [`hvn` CLI](https://heaven.dev/docs/cli), run `hvn sandbox ssh --setup` and connect to `<box>.hvn`. You sign in as `root`.
- **No live stats**: `agentbox top` and `dashboard` show no usage numbers for cloud boxes.
- **No project default**: `box.provider` accepts only built-in providers, so pass `--provider heaven` each time.

## Related

- [core-concepts](core-concepts.md): boxes, branches and worktrees
- [web-apps-and-tunnels](web-apps-and-tunnels.md): preview URLs and exposed ports
- [checkpoints-and-pausing](checkpoints-and-pausing.md): pause, resume and checkpoints
- [build-a-provider](build-a-provider.md): how provider plugins work
