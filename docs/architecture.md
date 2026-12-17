# Architecture

AI Orchestrator has four parts: a host server, an engine inside each project
container, two desktop apps, and a CLI. This page describes what each part
owns, how they talk, and how the server keeps vendor usage under its
ceilings with leases.

## Overview

The following diagram shows the parts and their connections:

```
host                                     container (one per project)
+------------------------------+         +------------------------------+
| aio-server (systemd)    | docker  | keeper (PID 1)               |
|  Docker, boxes, projects,    |-------->|  tmux: one session per box   |
|  worktrees, catalog, watcher,|         |  aio-engine :20411      |
|  SQLite, secrets, scheduler, |<--------|   pipeline, adapters, run    |
|  usage, events, terminals,   | :2041x  |   files, port discovery,     |
|  HTTPS REST+WS :21400,       | mapped  |   dev-server proxy           |
|  dev-server proxy :21401     |         |                              |
+-------^----------^-----------+         +------------------------------+
        |          |
  aio (boxes) aio-review        aio CLI
  Electron+xterm   Electron+dashboard     commander
```

## Parts

### Server

The server, `aio-server`, runs as a systemd user service under your
user. It owns everything that touches Docker or host files: projects, boxes,
worktrees, the conversation catalog, the session watcher, secrets, the
usage scheduler, and terminals.

- It listens on `127.0.0.1:21400` and serves, over HTTPS, a REST and
  WebSocket API under `/api/v1/` and the two apps' pages at `/boxes/` and
  `/review/`. A second, plain HTTP listener on `127.0.0.1:21401` serves the
  dev-server proxy for `PORT.BOX.localhost` host names, which the
  certificate can't name.
- The certificate is self-signed and lives in `~/.ai-orchestrator/server.crt`,
  its key in `server.key` (mode `0600`). Every client pins it: the CLI, the
  Electron main processes for their REST calls and WebSockets, and both
  apps' windows for the pages they load. A client checks the certificate
  before it sends the token, so a program that binds the port while the
  server is down never receives the token.
- Every API call needs the bearer token in `~/.ai-orchestrator/server.token`
  (mode `0600`), or the session cookie that the token buys. WebSocket
  upgrades authenticate the same way: the CLI and the Electron main
  processes send `Authorization: Bearer`, and the app pages, whose browser
  WebSockets can't set headers, trade the token for the cookie first and
  then drop it. No route accepts a token in the query string, so tokens
  stay out of URLs.
- A WebSocket upgrade with an `Origin` header must come from the server's
  own origin, `https://127.0.0.1:21400` or the same port on `localhost` or
  `[::1]`, so a page on another port can't open a terminal with the
  user's cookie. Clients without a browser send no `Origin`.
- Every route also answers under `/api/v1/machines/MACHINE/proxy/`, where
  `MACHINE` names the machine that serves the call. `local` always means
  the server that receives it, so `/api/v1/machines/local/proxy/boxes` is
  `/api/v1/boxes`, with the same token check. On a hub, any other name is a
  connected node: the hub forwards the call over that node's link as
  `/api/v1/REST`, keeps the query, drops the hop-by-hop headers and the
  client's credentials, and adds `x-aio-forwarded-by`. A call from a GUI app
  on another PC meets the GUI app limits of the route it reaches on the node
  before it leaves, and keeps its `x-aio-link-caller` header so the node
  applies them as well. On a plain node, the
  call goes to the hub unchanged, and the hub routes it on, for the routes
  that [Multi-host](multi-host.md#what-crosses-the-link) lists. WebSocket routes
  work the same way: the server relays frames, binary flags, and close codes
  in both directions, and on an event stream it tags each event with
  `machine`. An unknown machine answers `not_found` (404), an enrolled one
  without a link `machine_offline` (503), and one that doesn't answer in
  time `machine_timeout` (504). Without links, as on a single PC, only
  `local` resolves.
- It stores its state in SQLite at `~/.ai-orchestrator/aio.db` and its
  settings in `~/.ai-orchestrator/config.json`.
- It runs the secrets broker: one Unix socket per project container, in
  `~/.ai-orchestrator/broker/CONTAINER/`, mounted read-only at
  `/run/aio-broker` in the container. Under Docker Desktop, it listens on
  one `127.0.0.1` port per container instead, with a per-container token
  in the same directory. A process in the container asks the broker for a
  secret by name, and the server resolves it from 1Password on demand, with
  a 5-minute cache. At startup, after each container event, and every 30
  seconds, the server opens a socket or TCP listener for each running
  project container and closes those of containers that are gone. See
  [Secrets](secrets.md#the-secrets-broker).
- It's the only client of each engine.
- In a multi-host setup, a hub also listens for enrolled GUI apps on other PCs on
  port `21403`, once it has issued a GUI code. See `docs/multi-host.md`.
- In a multi-host setup, a hub also listens for node links on port `21402`
  on its LAN address only, over mutual TLS, once it has enrolled a machine or
  issued an enrollment code. Each node dials out to its hub and keeps one
  WebSocket open. See [Multi-host](multi-host.md).

### Engine

The engine, `aio-engine`, ships in the container image and runs in each
project container next to the repositories and the signed-in CLIs. The
keeper script, the container's first process, starts it.

- It binds `0.0.0.0:20411` inside the container. Docker maps that port to a
  free port on the host's loopback address, so only the host can reach it.
- Every call, WebSocket upgrades included, needs the token that the server
  generates for each container, in `Authorization: Bearer`. The health
  route, `/api/v1/health`, needs no token; the image's health check calls
  it.
- The server writes the token to `engine.token` (mode `0600`) in the
  container's state directory, `~/.ai-orchestrator/state/CONTAINER/` on the host
  and `/run/aio/` in the container, before the container starts. The
  engine reads it from `AIO_ENGINE_TOKEN_FILE`. The token isn't in the
  container's environment, so the tmux sessions, shells, and agent CLIs
  that `docker exec` starts don't inherit it, and the engine withholds every
  `AIO_` variable from the processes it starts. At startup the engine
  also executes itself again without its credentials in the environment and
  keeps them in memory, so its own `/proc/PID/environ` holds none.
- `account-dirs.json` names each vendor's default account folder as the
  container sees it, and in `accounts` the folder of every account the
  container can use, which a review run that names its own account takes
  its folder from. It lives in a server-owned folder outside the state
  directory, which the container mounts read-only at `/run/aio-config`, so
  code in the container can't redirect a vendor CLI by rewriting the file. The
  server writes it before the container starts, and rewrites it when the
  account defaults or the accounts mode change, each time it ensures a
  running container, and before a run that names its own accounts starts.
  The engine reads it for every vendor call and sets
  `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or `COPILOT_HOME` from it. A vendor
  without a valid entry uses only its container home folder, and the
  engine logs a warning when the file is missing or an entry isn't valid.
- Accounts are self-contained under `DATA_DIR/accounts`. The container mounts
  that directory and the shared transcript store, without the host user's
  `.claude`, `.claude.json`, `.codex`, or `.copilot`. A box configured with
  the retired `host` setting fails with an account setup error. Existing
  containers must be recreated after converting their accounts.
- Global instructions live in `accounts/AGENTS.md`. Claude account instructions
  live in their own `AGENTS.md`; `CLAUDE.md` includes global text first and
  account text second. Codex and Copilot use editable `instructions.md` and
  generated `AGENTS.md` or `copilot-instructions.md`. One builder expands
  include lines relative to their source, stops at depth 3, reports missing
  files, and lists sources in the output. The server runs it before box and
  session starts and through the account preparation operation used by
  `aio claude`, `aio codex`, and `aio copilot`. These host commands select
  account folders through vendor environment variables and remove server
  tokens from the child environment. See [Accounts](accounts.md).
- These measures control what a process inherits; they aren't isolation.
  Every process in the container runs as one user, so repository code that
  the review runs, such as a test command or a reproduction script, can
  still read the token file, ask the secrets broker for any secret the
  project lists, read a vendor CLI's environment, and write to the account
  folders it mounts, such as an account's `settings.json`, which a later
  vendor call loads. With the token it can call the engine API. Run reviews only on code you would run in the box
  yourself.
- The engine gets the credentials it hands vendor CLIs, `git`, and `gh` from
  the secrets broker when it starts each one, and gives each program only
  the names its job takes. Repository code it starts gets none.
- The dev-server proxy sends the engine token in its own header,
  `X-Aio-Engine-Token`, on HTTP requests and WebSocket upgrades alike,
  so the browser's `Authorization` header reaches the dev server unchanged.
  It refuses a request whose `Origin` isn't the proxy host itself or whose
  `Sec-Fetch-Site` is other than `same-origin` or `none`, and forwards only
  to the ports the box listens on or the project maps.
- It runs the review pipeline and its vendor adapters, writes each run's
  files, discovers listening ports with `ss`, and proxies HTTP to them.
- It opens a build socket at `/tmp/aio-build/build.sock` on the container's
  own file system. The socket needs no engine token and accepts only build
  requests: a planning seat call, the freeze, start, status, pause, resume,
  and cancel. It refuses any request for a project other than the one in
  `AIO_PROJECT_ID`, and any build whose saved state names another project.
  A build that a box started takes pause, resume, and cancel requests only
  from that box, and each box runs at most one active build. The
  `aio-build` command in a box's session is its client.
- It pauses a box's build when the server reports that the box stopped,
  and resumes it when the box starts. A cancelled build keeps its branch and
  worktree, gets a closing record from the Scribe, and stays resumable
  until the owner deletes it, which removes the branch and worktree. A box
  stop also holds a build that waits for a vendor's limit reset, and the box
  start returns it to that wait. A box stop holds a build in planning as
  well: its seat calls and meeting turns wait until the box starts. The owner pauses, resumes, cancels, and
  deletes a build from the build view in the Boxes app, through the server.
- It reports a mismatch when its content hash differs from the one in
  `AIO_ENGINE_VERSION`, the version the server expects. Versions have the
  form `VERSION+HASH`, and only `HASH` counts, so a release that doesn't
  change the engine keeps its image. The image records its engine version in
  `/etc/aio-engine-version` and in the `aio.engine-version` label.

### Apps

**AI Orchestrator** manages boxes and terminals, and **AI Orchestrator Review** runs and
watches reviews. Both are React single-page apps that the server serves.
Electron wraps each one for the tray icon, desktop notifications, the
external terminal, and the desktop entry.

### CLI

The `aio` command calls the same server API as the apps. It has `box`
and `review` command groups, plus `migrate`, `setup`, and `doctor`.

## Files as handoffs

Every pipeline stage writes its result as JSON under
`PROJECT/.aio/runs/RUN_ID/`. A run resumes from the last complete
stage after a crash or a container restart. The engine records the process
groups it starts in `engine-children.json` in the keeper's state directory,
and an engine that the keeper restarts first kills the groups that the
crashed engine left running, so a resumed stage never runs beside an
orphaned agent. The engine streams events about
each stage, agent call, and finding; the server tails that stream and
mirrors runs, findings, and usage into SQLite for the apps and the CLI.
The server drops an engine event of a type only the server emits, such as
`box.changed`, and any event about another container, another project, or
a run of another project, so code in one container can't change what the
server knows about another.

## Lease flow

Usage limits belong to an account, not a container, so the scheduler and
the ceilings live in the server. Before every model call, the engine asks
the server for a lease. The engine can't open a connection to the server,
so the lease messages travel as control frames on the engine's event
WebSocket, which the server holds open.

The following diagram shows one call:

```
engine                                          server
  |  lease.request {leaseId, runId, vendor,       |
  |                 role, estimate.tokens}        |
  |---------------------------------------------->|  checks the vendor's usage
  |                                               |  against its ceiling
  |  lease.response                               |
  |<----------------------------------------------|
  |   granted {vendor, redirectedFrom, expiresAt} |
  |   or pause {resumeAt, reason}                 |
  |   or deny {reason, action}                    |
  |                                               |
  |  (model call on the granted vendor)           |
  |                                               |
  |  event lease.settled {tokens, premium         |
  |                       requests, cost}         |
  |---------------------------------------------->|  records the usage
```

The protocol follows these rules:

1. The engine sends a `lease.request` frame. Control frames carry no
   sequence number and are never replayed.
1. The server answers with a `lease.response` frame on the same socket.
1. When a client subscribes, the engine resends every request that has no
   answer. The server answers a repeated `leaseId` with the same response.
1. A grant is valid until its `expiresAt` time. If the socket drops, the
   engine keeps using the grant until then, and asks again for the next
   call after it expires.
1. A `granted` response can name a different vendor than the request did,
   when the requested vendor is over its ceiling. `redirectedFrom` then
   names the requested vendor.
1. On `pause`, the engine asks again at `resumeAt`. On `deny`, the engine
   pauses the run with a ceiling decision, or fails that role's call when
   `action` is `fail_role`. A failed call fails the run, as a call that
   fails after its retry does; starting the run again retries the stage.
1. After the call, the engine emits a `lease.settled` event with the actual
   usage, which the server records against the vendor's account.

A build call names its build, its seat, and its step on the request, the
settlement, and its agent events, and its `runId` is `null` unless it
belongs to a review run that the build started. The server grants a build
call on the vendor it names, even over a ceiling, and records its usage by
seat and by step for the `GET /api/v1/builds/BUILD_ID/usage` route. Replace
`BUILD_ID` with the build's ID.

The schemas for these frames are in `packages/contracts/src/lease.ts`, and
the build fields are in `packages/contracts/src/build-events.ts`.

The server keeps the latest state of every build from its `build.changed`
events in the `svc_builds` table. The `GET /api/v1/builds` route lists them,
newest first, and takes an optional `projectId` query. The
`GET /api/v1/builds/BUILD_ID` route returns one build. A build's `boxId`
names the box whose Project manager runs it. The Boxes app lists builds on
its Builds page and shows a badge on a box that runs an active build.

The server also keeps each build's team chat messages from its
`message.sent` events, in the `svc_build_messages` table, and the state and
milestone of each task from its `build.task.changed` events, in the
`svc_build_tasks` table. The `GET /api/v1/builds/BUILD_ID/messages` route
returns the messages, oldest first, and the
`GET /api/v1/builds/BUILD_ID/tasks` route returns the tasks. When you select
a build on the Builds page, the Boxes app shows its build view: the messages
as a conversation that you can filter by task, milestone, seat, and slice;
the direct messages to the owner; a milestone board; and the usage by seat
and by specialty. The view stays current from the event stream.

The build view also holds the owner's post box, which sends a post to one
agent through the `POST /api/v1/builds/BUILD_ID/posts` route. The Boxes app
reads each active build's Project manager inbox through the
`GET /api/v1/builds/BUILD_ID/inbox` route. The Builds page counts each
build's open escalations, and the build view lists them. The owner
resolves an escalation from the build view, which sends the owner's
decision through the `POST /api/v1/builds/BUILD_ID/resolve` route to the
engine that runs the build. When an
escalation's pointer doesn't reach the Project manager's session within two
minutes, the app raises one desktop notification for it, and a click opens
the build.

## Container image

The image, `aio-agent` by default, is built on the host from
`image/Dockerfile`. It holds the following:

- Ubuntu 26.04, pinned by digest, with the C, C++, Java, Python, and
  Node.js toolchains.
- Two Node.js installs. The system Node.js 22 in `/usr/bin` installs the
  agent CLIs into `/usr/lib/node_modules` and runs the engine. The current Node.js LTS from nvm, first on
  `PATH` through `~/.nvm/current/bin`, runs project code. Each has its own
  corepack with `pnpm` and `yarn` shims; the nvm one is the corepack release
  pinned in `image/versions.env`, because Node.js 25 and later ship none.
  The box user owns the nvm directory, so a project's `corepack enable`
  works without root.
- Playwright at the version pinned in `image/versions.env`, with headless
  Chromium and Firefox and the system libraries and fonts they need. The
  package is in `/opt/playwright` and the browsers in `/opt/ms-playwright`,
  both root-owned and readable by every user. `PLAYWRIGHT_BROWSERS_PATH`
  and `NODE_PATH` point every process at them, so a script can
  `require("playwright")` without an install. `/usr/local/bin/playwright`
  runs the CLI, and `/usr/local/bin/chromium` links to the full Chromium,
  for Puppeteer (`PUPPETEER_EXECUTABLE_PATH=/usr/local/bin/chromium`) and
  other tools that take a Chrome binary; it needs `--no-sandbox`. A project
  that pins another Playwright version installs that version's browsers
  with its own `PLAYWRIGHT_BROWSERS_PATH`. WebKit isn't installed: its
  system libraries alone add about 400 MB.
- `/etc/pip.conf` allows `pip install --user`, which Ubuntu's externally
  managed Python otherwise refuses, and `python3-venv` gives
  `python3 -m venv`, so every user can add Python tools without root.
- The Claude Code, Codex, and GitHub Copilot CLIs at the versions pinned in
  `image/versions.env`, with their versions in `/etc/claude-code-version`,
  `/etc/codex-version`, and `/etc/copilot-version`.
- The engine, unpacked into `/usr/local/lib/ai-orchestrator/engine` from a
  tarball that carries its dependencies at the versions in
  `pnpm-lock.yaml`, and started through
  `/usr/local/bin/aio-engine` on the system Node.js 22.
- The keeper scripts in `/usr/local/lib/ai-orchestrator/`: `keeper.sh`, the
  container's first process, and `start-session.sh`, which starts one box's
  tmux session.
- `/usr/local/bin/aio-secret`, the client of the secrets broker, from
  the engine package.
- `/usr/local/bin/aio-build`, the client of the engine's build socket, from
  the engine package. It sends `AIO_PROJECT_ID`, which the server sets on
  every container, and `AIO_BOX_ID`, which the server sets on every box
  session, with each request. Run `aio-build --help` for its requests.
- `/usr/local/bin/aio-box-review`, from the engine package, which starts a
  review run of a box's own branch through the secrets broker and waits for
  its result. It sends `AIO_BOX_ID`; the server takes the project from the
  broker socket or token and refuses another project's box or another
  branch. Run `aio-box-review --help` for its requests.
- `/usr/local/bin/aio-drive`, from the engine package, which drives the
  boxes and review runs of a project the owner granted the box, through the
  secrets broker. It sends `AIO_BOX_ID`; the server checks the box's
  `driveProjects` grant for every target. See
  [Drive another project's boxes](box-drive.md).

The server creates each container with the keeper as its command, the
project root mounted at its container path (the same path on Linux and
macOS; see [Host paths in containers](host-paths.md)), the engine's port and the broker
socket's path, or under Docker Desktop the broker's URL, in its environment, the engine token in a file in the mounted
state directory, and the broker's directory mounted read-only. No secret
value is in the container's configuration or environment. The image has no
default command.

Right after a container starts, and before any box session runs in it, the
server runs a root setup step with `docker exec --user root`. The step
never calls `sudo`. It does the following:

- Gives the container user the directories that Docker created as root
  above a bind mount under `/tmp` or the home directory, such as
  `/tmp/claude-1000` above a project in `/tmp/claude-1000/...`. Claude Code
  refuses to start when its temporary directory is owned by root. The step
  skips any path with a symbolic link in it.
- Sets the `sudo` policy. It removes `/etc/sudoers.d/aio`, where
  images built before 1.0.0 granted passwordless `sudo`. With a sudo
  password reference in the settings, it installs the password's hash and a
  rule that asks for the password every time. Without one, it locks the
  user's password, so `sudo` is off. See
  [The sudo password](secrets.md#the-sudo-password).

The step runs with a fixed `PATH` of system directories and with the
variables that load code into a program cleared, because the container's
own `PATH` starts with directories the container user can write. When the
step fails, the server removes the container and the launch fails, since an
older image's passwordless rule might still be in place.

### Docker Desktop

Docker Desktop on macOS and Windows runs containers in a virtual machine.
The following list describes how each part of a launch behaves there, and
which parts are untested on a real macOS or Windows host:

- **Secrets broker**: uses the TCP transport. See
  [The broker under Docker Desktop](secrets.md#the-broker-under-docker-desktop).
  Untested on a real macOS or Windows host.
- **Engine port**: the server publishes container port `20411` on
  `127.0.0.1` with the same create body as on Linux. Docker Desktop binds
  published ports on the host's own loopback address, so the server, the
  engine supervisor, and the dev-server proxy reach the engine the same
  way. Untested on a real macOS or Windows host.
- **Dev-server proxy**: the proxy connects to the engine's published port,
  and the engine connects to the dev server inside the container, so no
  path crosses the virtual machine other than the published port.
- **State and sessions directories**: the keeper rewrites
  `/run/aio/sessions` every second, and the server counts a file older than
  6 seconds as empty. File sharing adds latency to that rewrite, and file
  change events from the container might not reach the host; the session
  watcher's 3-second poll covers missed events. Untested on a real macOS or
  Windows host.
- **SSH agent**: the server doesn't forward an SSH agent into containers,
  so there's no host socket to mount. SSH remotes run their tunnels on the
  host. Docker Desktop for macOS offers its agent at
  `/run/host-services/ssh-auth.sock` if agent forwarding is added later.
- **`host.docker.internal`**: Docker Desktop defines it. The server adds
  `host.docker.internal:host-gateway` only for the TCP transport on Docker
  Engine on Linux.
- **File ownership**: on Linux, `scripts/build-image.sh` gives the container
  user the uid and gid of the user who builds the image, so a host file with
  mode `0600`, such as a sign-in, stays readable in the container. Build the
  image as the user who runs the server. On macOS and Windows the uid and gid
  stay 1000: Docker Desktop maps ownership on bind mounts itself, so the uid
  doesn't need to match a macOS uid such as 501, and file modes such as
  `0600` on the token files might read differently inside the container.
  Untested on a real macOS or Windows host.
- **Image user name**: `scripts/build-image.sh` names the container user
  after `id -un`, and the server runs containers as `USER`, `LOGNAME`, or
  `USERNAME`, falling back to `user` for a name with whitespace. The two
  must match. A Windows user name with uppercase letters or spaces isn't a
  valid Linux user name, so the build fails or the names differ; building
  and running on Windows needs one sanitized name on both sides.

### Container boundaries

- **Published ports.** The engine port and each project TCP map listen on
  the host's loopback address, `127.0.0.1`. A TCP map whose `allInterfaces`
  field is `true` listens on every host interface instead, and anything on
  the host's network can reach it. The Boxes app doesn't show that field yet,
  so you set it through the API, and saving TCP maps from the app clears it.
  A container created before loopback became the default shows its TCP maps
  as stale until it restarts.
- **Secrets.** Secret values aren't in the container's configuration or
  environment, so `docker inspect` shows only their names. Any process that
  runs as the container user can still ask the broker socket for any secret
  the project lists, without a prompt, and every request is logged with
  names only. The socket's directory is mounted read-only, and the
  container user can't become root, so a process in the container can't
  remove or replace the socket or the `aio-secret` command. See
  [Secrets](secrets.md).
- **Vendor sign-ins.** Containers mount account folders under
  `DATA_DIR/accounts`, so processes that run as the container user can read
  and change the sign-ins stored in those accounts. The host user's
  personal vendor folders aren't mounted.
- **The review user.** Under the `reviewIsolation` setting, `auto` by
  default, a run's review roles and its verify stage's scripts run as
  `aio-review`, not as the container user. File modes keep that user away
  from the broker socket, the engine token, the account folders, the tmux
  and build sockets, and the container user's processes, so repository
  code that such a call runs can't reach the secrets above. The engine
  passes the call's own credential on the launcher's standard input only.
  Processes that run as the container user, which include fixers and the
  gate, keep the exposure above, and so do review roles on an image
  without the launcher or with the setting `off`. For the setting, see
  "Review isolation" in [Review pipeline](review-pipeline.md). For the
  mechanism, see [The review launcher](#the-review-launcher) and ADR 0010
  in `docs/adr/`.
- **Root in the container.** Docker runs without a user namespace, so
  container root is host root on every bind mount: the project root,
  account folders, the transcript store, and every project and global mount. Container root could leave a setuid-root file there, or a
  root-owned one you can't change. Docker has no `nosuid` option for bind
  mounts, and a capability drop doesn't help, because root owns the files it
  creates and needs no capability to set the setuid bit on them. For that
  reason, the container user has no passwordless `sudo`, and an agent can't
  become root:
  - Without a sudo password reference in the settings, `sudo` is off: the
    container has no `sudo` rule that lets the user become root, and the
    user's password is locked.
  - With a reference, `sudo` asks for the password on every use, with no
    cached credentials. You type it from 1Password. The container gets only
    a SHA-512 crypt hash of it, in `/etc/shadow`, which only root can read or
    write. See [The sudo password](secrets.md#the-sudo-password).

  The image's only passwordless rule, in `/etc/sudoers.d/aio-review`, lets
  the container user run one root-owned program, the review launcher
  `/usr/local/libexec/aio-review-run`, as the review user `aio-review`. That
  user holds nothing the container user lacks, has no `sudo` rule, a locked
  password, and no login shell, and can't run any setuid program: each one
  is executable only by root and the `aio-trusted` group, which the
  container user belongs to. For what the launcher does, see
  [The review launcher](#the-review-launcher).

  The review user writes only to `/var/lib/aio-review`, a named Docker
  volume per project container (`aio-review-CONTAINER`), never to a host
  folder. The volume outlives a container restart and goes when you remove
  the project. When the image has the review user, the root setup step
  makes the container's home `0711`, so that user can reach project roots
  and toolchains, takes the group and other read and write bits off each
  folder in the home that holds a mount, such as `~/Bin` (`0711`), and makes
  `~/.ai-orchestrator`, `~/.cache`, `~/.config`, `~/.local`, and `~/.npm`
  `0700`. These are folders in the container's own layer: the step leaves
  a link, a mount point, and anything inside a mount as it is, so nothing
  on the host changes. On an image without the review user, the step
  changes no mode, and the server logs that review agents run as the
  container user. A container without the volume shows as stale with
  `review isolation off -> on` until it restarts.

  File modes keep the review user away from the container user's sockets,
  and these checks back them up:
  - **Engine API and team chat bus.** On each accepted TCP connection, the
    engine finds the peer's socket in `/proc/net/tcp` and `/proc/net/tcp6`
    and refuses the connection, before the token check, when that socket
    belongs to a uid other than the engine's. The check covers HTTP
    requests, the event WebSocket, and the dev-server proxy, which share the
    API port. A connection with no matching row comes from outside the
    container, such as the server through the published port, and goes on
    to the token check. A connection from a loopback address or one of the
    container's own addresses with no row, after a second read, is refused.
    The engine logs each refusal with the peer's uid, never the request.
    When it can't read either table, it logs once that the check is off.
  - **Secrets broker.** The broker's folder is `0700` and its Unix socket
    is born `0600`. The broker has no peer uid check on the socket; on
    Docker Desktop, its TCP listener checks a token instead.
  - **Build socket.** Its folder, `/tmp/aio-build`, must be a real folder
    that the container user owns; the engine narrows it to `0700` and binds
    the socket with mode `0600`. The engine refuses to open the socket when
    another user owns the folder or the folder is a link.
  - **tmux.** The tmux socket folder is `0700`, and tmux refuses a client of
    another uid unless `server-access` grants it. Before it starts a box's
    session, `start-session.sh` revokes any grant to `aio-review`, and it
    exits with status 5 when the grant stays.

  The server drops the `MKNOD` and `SETFCAP` capabilities, which `sudo`
  doesn't need, so even root that you start with `sudo` can't leave a device
  node or a binary with file capabilities on a mount. A container that a
  server older than this change created still has passwordless `sudo`; it
  shows as stale with `sudo passwordless -> off` until it restarts. Rootless
  Docker or `userns-remap` closes the setuid risk for root you start too, but
  both change which host user owns the files a box writes, so check
  ownership on the mounts before you switch. Don't run host binaries from a
  mounted directory that a box can write.

### The review launcher

The engine runs review work as the review user through one command:

```bash
sudo -n -u aio-review /usr/local/libexec/aio-review-run MODE [ARGUMENT...]

```

The wrapper runs `packages/engine/src/review-run-main.ts` from the
root-owned engine package under `setpriv --pdeathsig TERM`. The engine
starts it through the review runner, `packages/engine/src/adapters/review-runner.ts`
(see [The engine's review runner](#the-engines-review-runner)). The modes:

| Mode | Does |
| :--- | :--- |
| `probe` | Prints one JSON line: the launcher, the engine identity, the review uid, the caller's uid, and the modes. |
| `call` | Reads one JSON request line on standard input, then relays the rest of standard input to the program. Runs `/usr/bin/claude`, `/usr/bin/codex`, or a command on pipes of its own, and copies its standard output and standard error unchanged. |
| `kill CALL_ID` | Sends `SIGKILL` to the process group recorded in `/var/lib/aio-review/calls/CALL_ID.pgid`. |
| `reap` | Kills every process of the review user but itself, then clears call records, temporary folders, and Codex sign-in copies, and trims each Claude account's `.claude.json` file and shell snapshots. |
| `cleanup PATH...` | Removes up to 256 paths: a path under `/var/lib/aio-review/runs`, a Claude project folder (`claude/ACCOUNT_NAME/projects/FOLDER`), a Claude session log (`FOLDER/SESSION_ID.jsonl`), or a Codex rollout (`codex/ACCOUNT_NAME/sessions/YYYY/MM/DD/rollout-*.jsonl`). |
| `session-usage claude ACCOUNT_NAME SESSION_ID` | Prints the message ID, model, and token counts of each response in a Claude session's transcripts, which are mode 0600. |
| `session-logs` | Prints one JSON line for each Claude project folder, with its sessions, and for each Codex rollout, with the working folder on its first line, each with the time it last changed. |
| `clone SRC_GIT_DIR COMMIT HEAD DEST` | Makes a `git clone --shared` checkout of `COMMIT` at `/var/lib/aio-review/runs/RUN_ID/checkouts/NAME`, with `HEAD` as its head. |

A launcher failure, including a refused caller, argument, or request,
exits 125 with one line on standard error that starts with
`aio-review-run: `. Otherwise `call` and `clone` exit with the program's
code, or 128 plus the number of the signal that ended it, and the other
modes exit 0.

The launcher protects the call as follows:

- It runs only as `aio-review`, for a `SUDO_USER` in `aio-trusted` whose
  uid is `SUDO_UID`, with a parent whose real uid is that uid and whose
  effective uid is root. The review user can start no setuid program, so
  it can't run the launcher with forged `SUDO_*` variables.
- Its paths are fixed in the code. No argument, variable, or request field
  chooses the volume, the vendor program, or the git configuration.
- A request has one strict shape: a ULID call ID, an absolute working
  folder in normal form that is reached without links, a `claude/NAME` or
  `codex/NAME` account that matches the call's kind, plain file names, and
  variables from an allowlist: `PYTHONDONTWRITEBYTECODE`, `LANG`, `LC_ALL`,
  `TZ`, `NO_COLOR`, `CI`, and the call's own vendor settings that don't
  look like a credential. Unknown fields are refused.
- It builds the environment from nothing: the review user's `HOME`, a fixed
  `PATH`, a `TMPDIR` for the call, `GIT_CONFIG_GLOBAL=/etc/aio-review/gitconfig`,
  the image's Playwright folders in `PLAYWRIGHT_BROWSERS_PATH` and
  `NODE_PATH`, and `CLAUDE_CONFIG_DIR` or `CODEX_HOME` on the volume. A
  request can't replace any of them.
- It sets `umask` 022, starts the program in a new session, and starts it
  under `prlimit` with the request's `RLIMIT_NPROC` and `RLIMIT_CORE=0`, and
  under `setpriv --pdeathsig KILL`. It relays `SIGTERM`, `SIGINT`, and
  `SIGHUP` to the group, sends `SIGKILL` after a 5-second grace period or
  past the time limit, and kills what is left of the group when the program
  exits.
- A Claude access token travels on a pipe at descriptor 3, with
  `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3`, never in an environment or a
  file. A Codex sign-in copy gets an empty `refresh_token`, mode 0600, and
  is deleted when the last call of that account ends.
- It writes files with `O_CREAT|O_EXCL|O_NOFOLLOW` and an exact mode,
  replaces configuration files by rename, reads records and transcripts
  with `O_NOFOLLOW` after checking type and owner on the open descriptor,
  and refuses a folder that is a link or that another uid owns.
- `cleanup` checks every path before it removes any: each must have one of
  the shapes in the table and be reached without a link, its last
  component included, or the mode removes nothing and exits 125. A Claude
  project folder or session log goes with the `session-env/SESSION_ID`
  and `file-history/SESSION_ID` folders of its sessions, and a session log
  with its subagents' folder. Removal never follows a link inside what it
  removes. `session-logs` walks only real folders and lists only regular
  files, so it never lists a link.

The image build checks that `/usr/bin/prlimit`, `/usr/bin/setpriv`, and
`/usr/bin/node` are executable. It runs `probe` through the sudo rule as
the container user, and fails unless it reports the engine it installed.
It then runs one `command` call of `/bin/cat` through the launcher, and
one that launches headless Chromium through Playwright, and fails unless
the input comes back unchanged, the browser reads a page's title, and the
calls leave nothing in `/var/lib/aio-review`. Before that, the review
layer's check script installs a package with `npm`, `npx`, `pnpm`, and
`pip install --user` as the review user, which needs the network, checks
that the review user can't write the image's shared tools, and empties
the review user's home again. These checks need a
built image and an installed package. Replace `CONTAINER` with the
project's container name:

1. The probe answers, and sudo allows nothing else without a password:

   ```bash
   docker exec CONTAINER sudo -n -u aio-review /usr/local/libexec/aio-review-run probe
   docker exec CONTAINER sudo -n -u aio-review /bin/true ; echo "exit $?"
   docker exec CONTAINER sudo -n -u root /bin/true ; echo "exit $?"
   docker exec -u aio-review CONTAINER sudo -n true ; echo "exit $?"

   ```

   Expect a JSON line, then three failures.

1. The review user can't run the launcher's code without sudo:

   ```bash
   docker exec -u aio-review -e SUDO_UID=1000 -e SUDO_USER=CONTAINER_USER CONTAINER /usr/bin/node /usr/local/lib/ai-orchestrator/engine/dist/review-run-main.js probe ; echo "exit $?"

   ```

   Replace `CONTAINER_USER` with the container user's name. Expect exit 125
   and a message about the launcher's parent.

1. `kill` stops a call, and `reap` stops what is left:

   ```bash
   docker exec CONTAINER sh -c 'echo "{\"v\":1,\"callId\":\"01JF0000000000000000000000\",\"kind\":\"command\",\"argv\":[\"sleep\",\"300\"],\"cwd\":\"/var/lib/aio-review\"}" | sudo -n -u aio-review /usr/local/libexec/aio-review-run call ; echo "exit $?"' &
   sleep 2
   docker exec CONTAINER sudo -n -u aio-review /usr/local/libexec/aio-review-run kill 01JF0000000000000000000000
   wait
   docker exec CONTAINER sudo -n -u aio-review /usr/local/libexec/aio-review-run reap
   docker exec CONTAINER ps -u aio-review ; echo "exit $?"

   ```

   Expect `exit 137` from the call, and no processes from `ps` (exit 1).

1. `clone` passes git's ownership check for a local clone of a repository
   that the container user owns:

   ```bash
   docker exec CONTAINER sh -c 'cd "$AIO_PROJECT_ROOT" && c=$(git rev-parse HEAD) && sudo -n -u aio-review /usr/local/libexec/aio-review-run clone "$PWD/.git" "$c" "$c" /var/lib/aio-review/runs/check/checkouts/one && echo cloned'
   docker exec CONTAINER sudo -n -u aio-review /usr/local/libexec/aio-review-run cleanup /var/lib/aio-review/runs/check

   ```

   Expect `cloned`.

The Claude token handoff, the Codex sign-in copy, and `session-usage` need
real vendor calls, which the adapter steps of the review isolation work
check after install.

### The engine's review runner

`ReviewRunner` in `packages/engine/src/adapters/review-runner.ts` is the
engine's side of the launcher. The Codex adapter routes review roles
through it when its `reviewIsolation` option is set; for details, see
"Codex as the review user". The Claude adapter does the same for read-only
calls; see
[Claude calls as the review user](#claude-calls-as-the-review-user).

- **Availability.** `probe()` runs the launcher's `probe` once and caches
  the answer. Isolation is available only when the launcher is installed,
  sudo allows it, and the probe reports this engine's identity, version
  and build hash. Otherwise the answer says why: `off`, `missing` (an
  image without the launcher), `refused`, or `mismatch`.
- **Startup.** Next to the cleanup of `engine-children.json`, the engine
  probes and, when isolation is available, runs `reap` and sweeps the
  review volume's run folders and session logs, before any run resumes. Only the engine starts the review
  user's processes, so none of them can belong to a live call at startup.
  With the `reviewIsolation` setting `off`, or `AIO_REVIEW_ISOLATION=off`
  in the engine's environment, the engine does none of the three, so a
  second engine in the same container, such as a benchmark engine, never
  kills the first engine's calls. The health route reports the probe as
  `reviewIsolation`, which `aio doctor` shows.
- **Runs.** Each run decides at its start, from the setting and the probe,
  which user its review roles run as, and records it in its `isolation`
  field (`decideRunIsolation` in `isolation.ts`). Every call of the run
  carries that user to the adapters, and the verify stage follows it. A
  call of a review-user run that can't isolate fails instead of running as
  the container user.
- **Calls.** `call()` runs
  `sudo -n -u aio-review /usr/local/libexec/aio-review-run call` with a
  fixed command line and an environment of `PATH` and `LANG` only. It
  writes the JSON request line, then the program's input, and streams the
  output through the same supervision as other children: line callbacks,
  the time limit, cancel, and the record of child process groups. The
  launcher's own time limit is the engine's plus one minute, so the
  engine's fires first.
- **Exit codes.** A result's `launcherError` is set when the launcher
  exits 125 with an `aio-review-run: ` line, or when `sudo` exits 1 with
  only `sudo: ` lines. Any other exit code, 125 included, is the
  program's.
- **Stops.** The engine can signal `sudo`, whose real uid is its own, but
  not the review user's processes. Cancel and the time limit send
  `SIGTERM` to `sudo`, which relays it to the launcher and the program's
  group. One grace period later, the engine runs `kill CALL_ID`, waits up
  to one more grace period for `sudo` to exit, and then kills `sudo`; the
  launcher's parent-death signal stops it with its program.
- **Secrets.** A call's credential travels only in the request line on
  the launcher's standard input, never on a command line, in an
  environment, or in a file the engine writes. The result's output,
  streamed lines, standard error, and `launcherError` have every secret
  value replaced with `[redacted]`.
- **Cleanup.** `cleanup(PATH...)` removes run folders under
  `/var/lib/aio-review/runs`, and session logs, through the launcher; the
  engine never deletes the review user's files itself.
- **Session usage.** `sessionUsage(ACCOUNT_NAME, SESSION_ID)` runs the
  launcher's `session-usage` mode and returns its lines.
- **Session logs.** `sessionLogs()` runs the launcher's `session-logs`
  mode and returns its entries. See
  [The review user's session logs](#the-review-users-session-logs).

These need a built image and an installed package to check: the sudo rule
with a real `sudo`, the signal relay from `sudo` to the launcher, the
parent-death signal when `sudo` dies, and `reap` at engine startup. After
an install, start a review, cancel it during a call, and check that
`docker exec CONTAINER ps -u aio-review` lists no processes within 10
seconds. Replace `CONTAINER` with the project's container name.

### Codex as the review user

The Codex adapter (`packages/engine/src/adapters/codex.ts`) runs a review
role as the review user when the call's run chose the review user. The
engine gives every adapter its `reviewIsolation` option, and the
`reviewIsolation` setting decides each run's user.

- **Which calls.** Every role but the fixer, when the call is read-only and
  has no team chat bus (`isolation.ts`). The fixer and write calls write
  the checkout, and the bus refuses connections from another uid, so they
  run as the engine's user. A run that chose the container user runs every
  call as the engine's user. In a run that chose the review user, a review
  call that can't isolate fails: a review role never falls back to the
  engine's user on an image that has the review user.
- **Account.** The call's account id, such as `codex/personal`, names the
  launcher's account, so the call gets that account's own `CODEX_HOME`
  under `/var/lib/aio-review/codex/`. A call without a Codex account is
  refused.
- **Files.** The launcher writes the answer's schema into the call's own
  folder, and a generated `config.toml` into `CODEX_HOME`: no MCP servers,
  no `notify` hooks, no profiles, `approval_policy = "never"`, the
  container as the sandbox (`danger-full-access`, as for the engine's user,
  since Codex's own sandbox can't start in the container), and file-based
  sign-in storage. The file also carries the account's `model`,
  `model_reasoning_effort`, and `model_verbosity` from its own
  `config.toml`, with the active profile's values over the top-level ones,
  so a reviewer runs as it would as the engine's user. The engine checks
  each value, drops `model` when the account uses a provider other than
  OpenAI's, and carries nothing from a missing or malformed file. A call's
  own model and effort still win on the command line.
- **Sign-in.** The engine reads the account's `auth.json` as its own user
  and hands it over in the request line; the launcher writes the copy with
  an empty refresh token and removes it when the account's last call ends
  (`codex-auth.ts`). When the access token expires within 24 hours, the
  engine first runs `codex login status` on the main copy as its own user.
  When the token still can't last the call's time limit plus 10 minutes,
  the adapter throws an `isolation` error.
- **Moves to Claude.** On an `isolation` error, the agent-call core moves
  the call to Claude, keeps the refusing vendor out of the call's routing,
  and records the role move with the reason `isolation` in the run's state
  and its `role.reassigned` event. A continuation fails instead, since its
  session belongs to the vendor. With isolation on, the Copilot adapter
  refuses every review role with the same error, so Copilot review roles
  run on Claude.
- **Rollouts.** The engine reads the review user's rollout files for usage,
  tokens, and the model as untrusted data (`reviewRolloutReader`): the real
  path must stay under the volume, the last component must not be a link,
  and the file must be a regular file of capped size that the review user
  owns.
- **Resume.** A session whose rollout only the engine's user holds resumes
  as the engine's user; any other session resumes as the review user. A
  session that resumes as the engine's user fails when its scratch folder
  is on the review volume, which the engine's user can't write.

These need a built image and an installed package to check: whether Codex
runs with an empty refresh token, whether `codex login status` refreshes a
token near expiry without a model call, that the real Codex CLI accepts the
generated `config.toml`, and that the main `auth.json` doesn't change
during an isolated call.

### Claude calls as the review user

The Claude adapter, `packages/engine/src/adapters/claude.ts`, runs a
read-only review call as the review user when the call's run chose the
review user. The engine gives the adapter its `reviewIsolation` option,
and the `reviewIsolation` setting decides each run's user. In a run that
chose the container user, every Claude call runs as the container user.

- **Which calls.** In a run that chose the review user, a read-only call
  without the team chat bus runs as the review user: reviewers, disprovers, the confirmer,
  the sweep, clustering, and other read-only review calls. Fixers and other
  write calls, confined calls, and calls with the team chat bus stay as the
  container user. A write call writes the checkout, which the review user
  can't write. A confined call must not read the repository, which the
  review user can read, so it keeps its tool lists. The bus's socket
  refuses the review user.
- **Availability.** A run chooses the container user only when the
  setting is `off` or, under `auto`, the image has no launcher. In a run
  that chose the review user, a read-only call that the launcher can't run
  fails as `unavailable` and never falls back to the container user. So
  does a call that would run as the container user while its scratch
  folder is on the review volume, which only the review user can write.
- **Arguments.** The call gets the same arguments as before but the
  permission lists: no `--allowedTools`, `--disallowedTools`, or
  `--permission-prompts`, and `--permission-mode bypassPermissions`. The
  review user's uid replaces the lists: it can't write the checkout or
  reach the container user's secrets. It keeps the read-only tool set,
  `--tools Read,Grep,Glob,Bash`, plus `Write` with a scratch folder:
  without it, Claude Code also offers web, agent, skill, and edit tools,
  whose definitions crowd every turn's context. `--strict-mcp-config` with no
  `--mcp-config` keeps out every MCP server, so no claude.ai connector of
  the account runs without a check.
- **Process cap.** The call's `RLIMIT_NPROC` is 4096, not the launcher's
  default of 512. The kernel counts every task of the review uid, threads
  included, across the host, so the cap covers every concurrent review
  call of every project container. One Claude call runs about 35 threads
  plus its tool processes, 60 to 100 tasks at its peak, so 4096 fits about
  40 concurrent calls.
- **Settings.** The launcher writes a `settings.json` file in the review
  user's folder of the account that turns on
  `skipDangerousModePermissionPrompt`. The file also carries the model
  settings of the account's own `settings.json`, the file a call as the
  container user reads, so a reviewer runs at the same effort and on the
  same model whichever user it runs as (`account-settings.ts`). The allowlist is
  `effortLevel` (`low`, `medium`, `high`, or `xhigh`; Claude Code keeps no
  `max` there), `maxEffortLevel`, `alwaysThinkingEnabled`, `model`,
  `autoCompactWindow`, and the `effortLevel`, `maxEffortLevel`, and
  `autoCompactWindow` keys of each `modelSettings` entry. The engine checks
  each value and drops one that fails; a missing, unreadable, or malformed
  file carries nothing. Nothing that runs code, reaches a server, or
  carries a secret crosses: no hooks, permissions, `env`, `apiKeyHelper`,
  MCP servers, plugins, or status line. `outputStyle` crosses only as one
  of Claude Code's own styles (`default`, `Explanatory`, `Learning`, or
  `Concise`), since a custom style is a file the review user can't read.
  `fastMode`, `fallbackModel`, and `advisorModel` stay behind. A call's own
  model and effort still win, through `--model` and `--effort`.
- **Instructions.** The launcher also writes `CLAUDE.md` in the review
  user's folder: the account's `CLAUDE.md` with each import line (`@PATH`
  alone on its line, outside a code fence) replaced by the file it names, up
  to five files deep, as Claude Code reads it. A call as the review user
  can't read the account folder, so without the copy it would run without
  the account's instructions. The text crosses a user boundary, so an
  import is kept only when it is a `.md` file that, with every link
  resolved, lies in the account folder or the accounts folder around it
  (`accounts/AGENTS.md`). Every call of the account writes the same text,
  so concurrent calls never see each other's.
- **The container user's read-only calls.** A read-only or confined
  Claude call that runs as the container user reads no user settings
  (`--setting-sources project,local`), so the account's permission rules
  can't widen its tool limits and the account's hooks don't run. It gets
  what a call as the review user gets: the carried settings through
  `--settings`, and the same instructions through
  `--append-system-prompt-file`, from a file only the container user can
  read that the call removes when it ends. A writing call keeps the
  account's own settings.
- **Account.** The call runs on the account whose folder the adapter chose,
  as `claude/ACCOUNT_NAME`, with
  `CLAUDE_CONFIG_DIR=/var/lib/aio-review/claude/ACCOUNT_NAME`. A call whose
  folder isn't an account's, such as the CLI's home folder, fails as `auth`
  instead of guessing an account. Usage samples carry the account id, and
  the result's `accountFolder` is the container user's account folder, so
  a resume finds the same account.
- **Credential.** With `ANTHROPIC_API_KEY` from the broker, the call gets
  the key and `--bare`. Otherwise the engine reads `accessToken` and
  `expiresAt` from the account's `.credentials.json`. When the token
  expires within the call's time limit plus 10 minutes, the engine first
  refreshes the account as the container user, one refresh per account at
  a time and at most one every 5 minutes, with a one-turn `claude -p` call
  on `haiku`. If the token still doesn't last, the call takes the
  account's `claude setup-token` token from the broker
  (`CLAUDE_CODE_OAUTH_TOKEN_NAME`), else a token that is still valid for a
  minute, else it fails as `auth`. The token reaches the CLI on descriptor
  3 only. The refresh token stays in the account folder, and no token
  appears on a command line, in an environment, in a log, or in an error.
- **Resume.** The adapter records which user each session runs as. A
  session resumes as the user it started as, on the account whose folder
  holds it, whatever the request names. After an engine restart, a session
  whose transcript is in the container user's account folder resumes as
  that user, and any other resumes as the review user in a run that chose
  the review user. The turn's tokens of a review user's session come from the launcher's
  `session-usage` mode, since its transcripts are mode 0600. Review
  transcripts live on the volume, so the transcript catalog doesn't list
  them. Only a resumed session reads them: a call's tokens and usage go
  into the run record when the call ends, so nothing reads a run's
  transcripts after the run ends. See
  [The review user's session logs](#the-review-users-session-logs).

These need an installed image to check: that Claude
Code reads the token from descriptor 3, that the refresh call renews a
token that expires within the margin, that `bypassPermissions` starts
without a prompt in a fresh folder, and that `session-usage` reads a real
transcript.

### The verify stage as the review user

In a run that chose the review user, the verify stage runs untrusted code
as the review user. In a run that chose the container user, the stage
works as the container user. The code is in
`packages/engine/src/verify/review-user.ts`.

- **Scratch folders.** A disprover's scratch folder is
  `/var/lib/aio-review/runs/RUN_ID/scratch/NAME`, where `NAME` is the
  finding's ID or `batch-KEY` for a batch. A `command` call of
  `/bin/mkdir` makes it, and the disprover prompt, the follow-up prompt,
  and the allowed script commands name that path.
- **Script and prepared checkouts.** The launcher's `clone` mode makes them
  under `/var/lib/aio-review/runs/RUN_ID/checkouts/NAME` from the
  repository's common Git folder, and `cleanup` removes them. A clone that
  fails is an environment failure, so the script's rerun counts as not run.
  The read-only checkouts that reviewers and disprovers read, `aio-tip-*`
  and `aio-base-*`, stay the container user's.
- **Setup commands and scripts.** The policy's `setup` commands run through
  `/bin/sh -c`, and reproduction scripts run directly, as `command` calls
  in the clone, with an `RLIMIT_NPROC` of 4096. The review user lists and
  links the dependency folders in its clones; the listing reads the
  repository's `info/exclude` file, which a clone lacks. A test command
  that a disprover runs runs in the disprover's own call.
- **Copies into the run record.** After a finding's scripts run, the engine
  copies its scratch folder into `.aio/runs/RUN_ID/scratch/NAME`. It reads
  only regular files that the review user owns, opens each with
  `O_NOFOLLOW` after checking that its real path stays in the scratch
  folder, and writes the copies mode `0644`. It leaves out links, FIFOs,
  and files past the limits (1 MiB a file, 200 files, 8 MiB in all), and
  logs what it left out.
- **Rules.** The engine never writes into a review-user folder: a script
  text that the disprover returned is written by a `command` call. It never
  runs Git there as itself, since a planted `.git/config` file could run a
  command as the container user.
- **Cleanup.** When a run stops, the engine removes its clones on the
  volume. When the run finishes or is cancelled, it removes the run's whole
  folder there; a failed run or one that waits for a decision keeps its
  scratch folders, so a resumed verify stage can rerun their scripts. A
  run that resumes after an engine restart starts by removing its clones.
  At startup, before any run resumes, the engine removes the volume's run
  folders that no run can use again: those of finished and cancelled runs,
  of runs without a record in the project, and of failed runs whose last
  change is more than 7 days old. A failed run that you retry after that
  window reruns no script, and its reruns count as not run. Pending,
  running, paused, and waiting runs keep their folders.
- **Fallback.** The stage follows the run's choice. In a run that chose
  the review user, a launcher that refuses or belongs to another engine
  build fails the verify stage before any script runs, and a disprover
  whose scratch folder is on the volume never runs as the container
  user.

These need a built image to check: `clone` against a repository that the
container user owns (git's ownership check), setup commands that install
packages with the review user's empty caches, and the copy into the run
record from a volume that the container user can read but not write.

### The review user's session logs

Claude calls as the review user keep their session logs in
`/var/lib/aio-review/claude/ACCOUNT_NAME/projects/FOLDER`, where `FOLDER`
is Claude Code's name for the call's working folder: the path with every
character but a letter or digit replaced by `-`. Codex calls as the review
user keep rollouts in
`/var/lib/aio-review/codex/ACCOUNT_NAME/sessions/YYYY/MM/DD`, and each
rollout's first line names its working folder. The engine removes both
through the launcher. The code is in
`packages/engine/src/verify/review-logs.ts`.

- **Which run a log belongs to.** Reviewers and disprovers run in the
  run's own checkouts, `aio-tip-RUN_ID` and `aio-base-RUN_ID` in the
  engine's temporary folder, `/tmp/aio-UID`. So a Claude project folder
  named after one, such as `-tmp-aio-1000-aio-tip-RUN_ID`, or a rollout
  whose working folder is one, belongs to that run and no other. Run IDs
  are ULIDs, and an engine that shares the volume names its checkouts
  after its own runs. Clustering, root causes, and the requirements
  inventory run in the repository itself, whose folder every run of the
  project shares, so their logs belong to no run.
- **When a run ends.** When a run finishes or is cancelled, the engine
  removes its project folders and rollouts, and the logs that belong to no
  run and haven't changed for 7 days. A failed run, and one that waits for
  a decision or is paused, keeps its logs: a resumed session reads its
  log, and the turn's tokens come from it.
- **At startup.** Next to the run folders, the engine removes the logs of
  runs whose record in the project says they finished or were cancelled,
  or failed more than 7 days ago. It removes a log that belongs to no run,
  or to a run without a record in the project, such as another engine's,
  only when it hasn't changed for 7 days. A live call writes to its log,
  so the sweep never removes one in use.
- **What goes.** A run's Claude project folder goes whole, with the
  `session-env` and `file-history` folders of its sessions. In a shared
  folder, only the old sessions go, and the folder stays. Each rollout
  goes on its own. One `session-logs` call lists them and one `cleanup`
  call per 256 paths removes them.

Claude Code adds an entry to the account's `.claude.json` file for each
working folder, and keeps copies of the file in its `backups` folder. At
startup, after `reap` stops every review process, the launcher removes the
entries for folders that are gone, the temporary files of an interrupted
write, and the account's shell snapshots, so the file and its copies stop
growing with each run.

## Repository layout

The repository is a pnpm workspace:

| Path | Contents |
|---|---|
| `packages/contracts` | Zod schemas and types shared by every package |
| `packages/server` | `aio-server` |
| `packages/engine` | `aio-engine` |
| `packages/cli` | `aio` |
| `packages/ui` | Shared React components, theme, and API client |
| `apps/boxes`, `apps/review` | The two Electron apps |
| `image/` | The Dockerfile, the version pins, and the keeper scripts |
| `packaging/` | The `.deb` layout, the systemd unit, desktop entries, and icons |
| `scripts/` | Build, version, and release scripts |
| `tools/` | Mock CLIs and a sample repository for tests |
| `docs/` | This documentation |
