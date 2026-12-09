# Multi-host

AI Orchestrator can manage boxes on several machines. One machine runs the
*hub*: the machine registry, the certificate authority, and the link that
every other machine keeps open to it. Each other machine runs a *node*,
which owns its own Docker, containers, transcripts, and accounts. The apps
and the CLI on a machine talk to the server on that machine, unless you
[enroll the apps with a hub](#control-a-hub-from-another-pc).

This page describes roles, how to set up a hub and add a machine to it,
review runs on other machines, the hub's link port, and what crosses the
link.

## Roles

Every `aio-server` has one of the following roles:

| Role | Does | Use it on |
|---|---|---|
| `both` | Runs boxes and can act as a hub, whose nodes can see its boxes. The default, which behaves like a single machine until you issue an enrollment code. | A single machine, or the machine that hosts the hub |
| `hub` | Acts as a hub and never joins another hub. Nodes can't see or reach boxes on it. | An always-on machine that serves only as the hub |
| `node` | Runs boxes and links to a hub. | Every other machine |

The server stores the role in its settings. To change it for one run, start
the server with `--role ROLE` or set `AIO_ROLE=ROLE`, where `ROLE` is `hub`,
`node`, or `both`. A machine that joins a hub stores the `node` role. While
an override is in effect, the setup wizard doesn't store a role.

A machine with the `hub` role and no enrolled machines can become a node when
you choose **Node: join a hub with an enrollment code** in the setup wizard. It
keeps the `hub` role until the join succeeds.

To see a machine's role and its link, run the following command:

```bash
aio node status
```

## Set up a hub

Multi-host is tested on Linux machines. For macOS and Windows, see
[macOS and Windows](platforms.md#multi-host).

To set up the hub, do the following on the machine that hosts it:

1.  Install the package and start the server, as
    [Install AI Orchestrator](install.md) describes. Run the setup wizard
    and keep **Single machine** selected. A single machine has the role
    `both`, so it runs its own boxes and acts as the hub.

1.  Optional: To make the machine a hub only, whose boxes nodes can't see,
    choose **Hub** in the setup wizard and click **Done**, or store the role
    `hub` with the following command:

    ```bash
    curl --cacert ~/.ai-orchestrator/server.crt \
        -H "Authorization: Bearer $(cat ~/.ai-orchestrator/server.token)" \
        -H "Content-Type: application/json" \
        -X PATCH -d '{"role": "hub"}' \
        https://127.0.0.1:21400/api/v1/settings
    ```

    A role change in the settings applies at once, without a restart. A
    joined machine drops its link to a hub when its role becomes `hub`, and
    starts it when its role stops being `hub`. To pin the role in the
    service instead, run `systemctl --user edit aio-server`, add
    the following lines, and restart the server:

    ```ini
    [Service]
    Environment=AIO_ROLE=hub
    ```

1.  If the hub has more than one LAN address, or nodes reach it by a host
    name, set the `linkHost` or `linkAddress` setting. For more
    information, see [The link port](#the-link-port).

1.  If the hub runs a firewall, allow the link port. For more information,
    see [Open the link port in a firewall](#open-the-link-port-in-a-firewall).

## Add a machine to a hub

To add a machine, issue a one-time code on the hub and use it on the
machine:

1.  On the hub, issue an enrollment code. In AI Orchestrator, open the
    **Machines** tab (Ctrl+Shift+M) and click **Add Machine**, or run the
    following command:

    ```bash
    aio machines enroll
    ```

    The output is similar to the following:

    ```
    Enrollment code: 7K2Q-M9XD-4HPA-R3TB
    It works once, until 2026-11-01T10:10:00.000Z. On the machine to add, run the following command, and then enter the code when the command asks for it:

      aio node join https://hub.example.com:21402
    ```

    The code works once and expires after 10 minutes. Issuing the first code
    creates the hub's certificate authority and starts the link listener.

1.  On the machine to add, install the package and start the server, as
    [Install AI Orchestrator](install.md) describes. Then join the hub in
    one of the following ways:

    - In the setup wizard, choose **Node: join a hub with an enrollment
      code**. Paste the `aio node join` command from the hub into **Hub
      URL**, and enter the code in **Enrollment code**. Optionally, enter a
      **Machine name**, then click **Done**.
    - In a terminal, run the following command:

      ```bash
      aio node join HUB_URL --name NAME

      ```

      The command asks for the enrollment code and hides what you type. To
      script the join, pipe the code to its standard input. The command
      doesn't take the code as an argument, because the process list and the
      shell history would show it.

    Replace the following:

    - `HUB_URL`: the hub URL from the enrollment code
    - `NAME`: the name the machine shows under, such as `build-server`.
      Optional; the default is the machine's host name. Names are unique
      among the hub's machines.

    The machine creates its own key, which never leaves it, and receives a
    client certificate that the hub's authority signs. It pins the hub's
    certificate and connects.

1.  On either machine, list the machines:

    ```bash
    aio machines list
    ```

    The machine you run the command on comes first, with the ID `local`. On
    a node, the hub has the ID `hub`.

The hub puts the address its link listener binds in the hub URL. If nodes
reach the hub by a host name instead, set the `linkAddress` setting on the
hub:

```bash
curl --cacert ~/.ai-orchestrator/server.crt \
    -H "Authorization: Bearer $(cat ~/.ai-orchestrator/server.token)" \
    -H "Content-Type: application/json" \
    -X PATCH -d '{"linkAddress": "hub.example.com"}' \
    https://127.0.0.1:21400/api/v1/settings

```

The name must resolve to the address the hub listens on. For more
information, see [The link port](#the-link-port).

### How enrollment stays safe

The node connects to the hub before it knows the hub's certificate. To keep
a program between the two from posing as the hub, the node proves that it
knows the code with a keyed hash over the certificate it sees, and the hub
proves that it knows the code too. A program in the middle presents another
certificate, so the hub refuses the proof, and it can't make a new proof
without the code. Each code is 80 random bits and works once.

## Check a machine's health

To see each machine's health, open the **Machines** page in the Boxes app.
For every machine, the page shows the following:

- The status (online, offline, enrolling, or revoked) and when the hub last
  saw it.
- The server version, the link protocol, and the capabilities.
- The engine version in the machine's image, and the image state: ready,
  not built, engine mismatch, or unknown when Docker doesn't answer. Hold
  the pointer over the state to see the expected engine version.
- The free disk space where the machine keeps its data directory.

Each machine measures its own health. The hub asks each linked node for its
health at most every 30 seconds. While a machine is offline, the hub shows
the last health it heard since its own server started. A machine whose server lacks the `health.v1`
capability shows a dash.

To read a machine's own health, call `GET /api/v1/node/health` on that
machine.

## Work with another machine's boxes

The apps and the CLI on any machine reach another machine's boxes through
the server on their own machine, which relays each call through the hub.

On the hub, the apps and the CLI operate every machine's boxes. A node controls
only its own boxes: it can see another machine's boxes, projects, runs, and
findings, but can't start, stop, or restart those boxes, open their terminals,
browse their directories, or follow their event stream.

In the Boxes app, each other machine has its own tab. On the hub, the tab has
that machine's boxes, projects, events, and terminals, **Browse** lists its
directories, and the box dialogs use its projects.

In the CLI, the `--machine` option sends a command to another machine. It
takes a machine ID or name from `aio machines list`:

```bash
aio --machine build-server box list
aio --machine build-server box start BOX_ID
aio --machine build-server events

```

Replace `BOX_ID` with the box ID from the first command.

A box argument of the form `MACHINE/BOX` names its machine too, so the
following command stops the same box:

```bash
aio box stop build-server/BOX_ID

```

To see the boxes or the events of every online machine at once, add the
`--all-machines` option:

```bash
aio box list --all-machines
aio events --all-machines

```

The box list shows another machine's boxes as `MACHINE/BOX`, and it warns
about each machine that is offline. Each event from another machine carries
that machine's ID in its `machine` field. When another machine's event stream
ends before the command does, `aio events --all-machines` warns about that
machine, keeps printing the other machines' events, and exits with status 1.

The following rules apply to the CLI on another machine:

- A path, such as the directory of `aio box new`, must be absolute on that
  machine, because the current directory exists only on this machine.
- `aio box open` refuses another machine's box, because it opens the box
  in a program on this machine. On the hub, `aio box attach` and
  `aio box shell` work on another machine's box; see "Terminals on other
  machines".
- `aio machines`, `aio node`, and `aio doctor` work on this machine only.

## Control a hub from another PC

The Boxes and Review apps on any PC can control every box and machine through
the path app, hub, node, box. The PC needs no server of its own and no link. The
hub's API stays on `127.0.0.1`, so the app connects to a separate listener on the
hub, which accepts only a client certificate that the hub signed for that app.

To enroll an app, do the following:

1.  On the hub, issue a GUI code. In the Boxes app, open the **Machines** tab
    (Ctrl+Shift+M) and click **Add GUI App**, or run the following command:

    ```bash
    aio gui code

    ```

    The code works once and expires after 10 minutes. Issuing the first code
    starts the GUI listener.

1.  If the hub runs a firewall, allow the GUI port. For more information, see
    [Open the link port in a firewall](#open-the-link-port-in-a-firewall).

1.  On the other PC, start the Boxes or Review app. On a PC with no local server,
    the **Connection** window opens by itself. Otherwise, choose **Connection**
    from the tray menu, or run the following command:

    ```bash
    aio-boxes --connection

    ```

1.  Enter the hub URL, the code, and a name for this PC, and then click **Enroll**.
    The app restarts and connects to the hub.

One enrollment serves both apps on the PC. To use the local server again, open the
**Connection** window and click **Use Local Server**. The enrollment stays until
you click **Remove Enrollment**.

An installer can enroll the PC without the window. Write the following file, and
then start an app:

```json
{"hubUrl": "HUB_URL", "code": "CODE", "name": "NAME"}
```

Save the file as `enrollment.json`, with mode `0600`, in the
`ai-orchestrator-hub-client` folder of the OS's application data folder, such as
`~/.config/ai-orchestrator-hub-client/enrollment.json` on Linux. Replace the
following:

- `HUB_URL`: the hub URL that came with the code
- `CODE`: the GUI code, which authorizes only this exchange
- `NAME`: the name the PC shows under on the hub. Optional; the default is the
  PC's host name.

The app removes the file when it reads it, whether the enrollment works or not.

### What an enrolled app can do

An enrolled app gets the same API, event streams, and terminals as the app on the
hub, including every machine's boxes. **Treat its key as an administrator's
credential**: it can open a shell in any box, and change most settings.

The following stay on the hub and on each node. The hub refuses them with status
403, in every path form, on its own routes and on a call that it forwards to a node
through `/api/v1/machines/ID/proxy/`:

- Enrolling and revoking machines and GUI apps, and listing GUI apps. A stolen key
  can't enroll another client, or remove the record of itself.
- `POST /api/v1/auth/session` and every other way to get the hub's token or
  session cookie. No route returns the token.
- Joining another hub.
- The settings that decide what a machine trusts and where it listens: `role`,
  `nodeGrants`, `linkPort`, `guiPort`, `linkHost`, and `linkAddress`. The hub
  also refuses a forwarded settings change whose body isn't a JSON object, since
  it can't check it.

The hub checks a forwarded call against the route that it reaches on the node,
after it resolves dot segments, escapes, and further machine prefixes the way the
node does. The forwarded call also keeps the app's `x-aio-link-caller` header, and
the node keeps it in place of the hub's, so the node applies the same limits to
its own routes. A node that predates this header still gets the hub's check.

On a remote hub, the app treats the hub's machine as it treats any other machine:
terminals open in tabs and **Browse** lists the hub's directories.

### How the app keeps its key

The app generates its private key, and only the public key and a proof of the code
leave the PC. As with a node, the proof binds the code to the certificate that the
app saw, so a program in the middle can't enroll or pose as the hub. The app pins
the hub's certificate and authority.

Chromium can't present a client certificate from a file, so the Electron main
process holds the key and runs a small proxy on a random `127.0.0.1` port. The
window loads its page from that proxy. The renderer never holds the key. It gets a
token that works only on the proxy and only until the app quits, and it trades that
token for a session cookie. The proxy refuses a call without the token or the
cookie, a request for another host name, and a socket from another origin.

### Revoke a GUI app

To see the enrolled apps and revoke one, use the **GUI apps on other PCs** section
of the **Machines** page on the hub, or run the following commands on the hub:

```bash
aio gui list
aio gui revoke CLIENT_ID

```

Replace `CLIENT_ID` with the client's ID from `aio gui list`.

A revocation applies to the app's next request, and it closes the app's open
connections and terminals with the WebSocket close code `4403`. When the last
enrolled app is revoked and no code is live, the GUI listener stops.

## Remove a machine

To revoke a machine, run the following command on the hub:

```bash
aio machines revoke MACHINE_ID
```

Replace `MACHINE_ID` with the machine's ID from `aio machines list`.

The hub closes the machine's link and refuses its certificate from then on.
The node shows the link as `revoked` and stops reconnecting. To add the
machine again, issue a code and join again.

## Move a machine to another hub

A machine that has joined a hub refuses another join with a `conflict` error,
and the join doesn't spend the code. The refusal also covers a retry against
the same hub. To move the machine, do one of the following:

- While the old hub is reachable, revoke the machine on the old hub, wait for
  the node to show the link as `revoked`, and then join the other hub.
- When the old hub is gone or its certificate changed, run the following
  command on the machine:

  ```bash
  aio node join HUB_URL --replace-hub

  ```

  Replace `HUB_URL` with the hub URL that came with the code. The old hub
  lists the machine until you revoke it there.

## Review runs on other machines

A review run executes on the machine that holds the box or repository it
reviews, and stays in that machine's records. From any machine, the Review
app and the CLI reach another machine's runs through the hub.

In the Review app:

- The **Machine** list in the navigation picks the machine that the
  screens show: its runs, findings, launcher, policy, and settings. A run's
  view follows the run live over that machine's event stream.
- The **Dashboard** lists the runs of every online machine, with a
  **Machine** column. A machine that the hub reports offline, or that
  doesn't answer, shows as offline with no runs; the other machines' runs
  still show. To see an offline machine's last runs and the time they were
  listed, select **Show offline machines' last runs**. The app keeps the
  choice for you, and it's off by default. Click a run to open it on its
  machine.
- The tray icon counts the active runs on this machine and on every other
  online machine. Desktop notifications, such as **Decision needed**, also
  come from every online machine, and each one names its machine. Click
  one to open the run on its machine. A machine that goes offline drops
  out of the count until it's back.
- In the Boxes app, **Start Review** on another machine's tab opens the
  Review app on that machine, with the box filled in.

In the CLI, the global `--machine MACHINE` option sends any `aio review`
command, and `aio events`, to another machine, as it does for the other
commands. Replace `MACHINE` with the machine's ID or name from
`aio machines list`. A `MACHINE/BOX` value for `--box` names the machine
too. For example, to start a review of a box on another machine and follow
its events, run the following commands:

```bash
aio review start --machine MACHINE --box BOX_ID
aio events --machine MACHINE --types run.changed,stage.changed

```

Replace `BOX_ID` with the box's ID on that machine. With `--machine`, give
`--repo` as an absolute path on that machine, or give `--box`. On a Windows
machine, give the host path, such as `C:\src\example`, or its container
path under `/mnt/host`.

To list the runs of every machine, run the following command:

```bash
aio review status --all-machines

```

The output is a table with a `MACHINE` column, followed by a line for each
machine that has no current list, such as `laptop: offline`. The command
succeeds while any machine is offline. The command exits with code 1 when
another machine answers with any other error, and prints no list when this
machine's own server fails or can't be reached.

## The link port

A hub listens for node links on port `21402`, over TLS, on its LAN address
only. Nodes dial out to the hub, so only the hub needs a reachable port.
The local API stays on `127.0.0.1:21400` on every machine.

By default, the hub binds its primary LAN IPv4 address: the private
address (in `10.0.0.0/8`, `172.16.0.0/12`, or `192.168.0.0/16`) of the
network interface that holds the default route. Loopback, Docker bridges
(`docker*`, `br-*`, and `veth*` interfaces), Tailscale (`tailscale*`
interfaces and `100.64.0.0/10`), and VPN tunnels never count, even with a
private address. A VPN tunnel is an interface named `tun*`, `tap*`, `wg*`,
`ppp*`, `ipsec*`, `utun*`, or `zt*`, or one that the kernel reports as a
TUN or TAP device or as a link type other than Ethernet. If the default
route has no LAN address, such as when it goes through a VPN, the hub binds
the machine's only LAN address. The hub never listens on every interface. If it
finds no LAN address, or several and none on the default route, it doesn't
start the link listener, logs why, and refuses to issue enrollment codes.

To choose the address, set the `linkHost` setting on the hub:

```bash
curl --cacert ~/.ai-orchestrator/server.crt \
    -H "Authorization: Bearer $(cat ~/.ai-orchestrator/server.token)" \
    -H "Content-Type: application/json" \
    -X PATCH -d '{"linkHost": "192.0.2.10"}' \
    https://127.0.0.1:21400/api/v1/settings

```

Replace `192.0.2.10` with the hub's address on the network your nodes are
on. To go back to the detected address, send `{"linkHost": null}`.

The hub checks the address every minute. When the address changes, the hub
closes its links and listens on the new address. If the hub finds no address,
it stops listening until it finds one. A node keeps the hub URL that it
joined with, so if the hub's address can change, set the `linkAddress`
setting to a host name before you enroll machines.

The hub opens the port only when its role is `hub` or `both` and it has
enrolled a machine or issued a code. A machine on its own never opens it.
To use another port, set the `linkPort` setting on the hub; the change
applies the next time the listener starts.

The GUI listener uses port `21403` and the same address as the link. It runs only
when the role is `hub` or `both` and a GUI code is live or a GUI app is enrolled. To
use another port, set the `guiPort` setting on the hub; the change applies the next
time the listener starts.

**Warning**: Keep the hub on your LAN or on a VPN such as Tailscale. Don't
expose the link port or the GUI port to the internet.

### Open the link port in a firewall

The packages don't change a firewall, because most machines never become a
hub. Nodes need no inbound rule. On a hub that runs a firewall, allow TCP
port `21402` only from the networks your nodes are on.

The `.deb` package installs a `ufw` application profile, `aio-hub`, for TCP
port `21402` in `/etc/ufw/applications.d/aio-hub`. It doesn't enable the
profile or open the port. To allow your LAN with `ufw` on Ubuntu, run the
following command:

```bash
sudo ufw allow from LAN_CIDR to any app aio-hub

```

Replace `LAN_CIDR` with your LAN's range, such as `192.0.2.0/24`.

To see the profile, run `sudo ufw app info aio-hub`. If you set the
`linkPort` setting, the profile doesn't match; allow that port instead:

```bash
sudo ufw allow from LAN_CIDR to any port PORT proto tcp

```

Replace `PORT` with the `linkPort` value.

For GUI apps on other PCs, the package also installs the `aio-hub-gui` profile for
TCP port `21403`. To allow your LAN with `ufw`, run the following command:

```bash
sudo ufw allow from LAN_CIDR to any app aio-hub-gui

```

If you set the `guiPort` setting, allow that port instead.

The link uses mutual TLS. The hub serves a certificate that its authority
signs, and every node pins that exact certificate. Each node presents a
client certificate that the same authority signs, and the hub accepts it
only for a machine that it enrolled and didn't revoke.

When both ends connect, they exchange the link protocol version and a list
of capabilities. The ends must speak the same protocol major version; the
hub refuses a link otherwise, and the node's `aio node status` command says
which machine to update. A feature that needs the other end's help checks
its capabilities first, so an older machine keeps working without that
feature. A node reconnects on its own when the link drops, waiting longer
between attempts, up to one minute.

## What crosses the link

Each machine keeps its own database, transcripts, accounts, image, and
secrets broker. The following data crosses the link:

- **Machine information**: names, versions, platforms, and capabilities.
- **Requests between machines**: the hub can call a node's API. A node can
  call the hub's machine list, its health, and the routes that relay to
  other machines. Through the hub, a node can only read another node's
  boxes, projects, runs, and findings. When the hub's role is `both`, a node
  can also read the hub's boxes and projects. A node controls only its own
  boxes: it can't start, stop, or restart another machine's boxes, open its
  terminals, list its directories, open its event stream, or create, edit, or
  remove anything there. A node can't reach the hub's settings, accounts, machine enrollment or
  revocation, or node
  routes through the API, and can't create, edit, or remove anything on the
  hub through it. With the role `hub`, a node can reach only the machine
  list, health, and relay routes.
- **Secret values**: only the hub holds the 1Password service account
  token. A node's secrets broker asks the hub for each value and keeps it in
  memory for the same 5 minutes as on a hub. The hub serves only the `op://`
  references and vaults in that machine's grant, so a node starts with none;
  see [Grant a machine secrets and sign-ins](#grant-a-machine-secrets-and-sign-ins).
  A compromised node can read only what its grant names. While the hub is
  unreachable, a node can't read a secret that it hasn't cached.
- **Agent sign-ins**: by default, nothing. A node signs in by itself, as
  [Sign in on a node](#sign-in-on-a-node) describes, and never sends a sign-in
  to the hub. As an option, the hub copies its Claude and Codex sign-in files,
  from account folders only, for the keys in that machine's grant. Host
  vendor folders aren't read or synchronized.

## Sign in on a node

A node signs in by itself: run the agent CLI's sign-in on the node, as you do
on a single machine. Sign-ins flow only from the hub to the nodes, so a node
can't change a sign-in on the hub or on another node.

To copy a sign-in from the hub instead, list its key in the machine's
`signInCopies` grant. For more information, see
[Grant a machine secrets and sign-ins](#grant-a-machine-secrets-and-sign-ins).

**Warning**: A provider can rotate its refresh token each time an agent CLI
uses it. When two machines use copies of one sign-in, a refresh on one machine
can sign out the other. Prefer a separate sign-in on each machine.

A copy works as follows:

- A node copies the files that its grant lists when its link comes up. The hub
  also checks its own files every 30 seconds, and sends a changed file to the
  linked nodes whose grant lists it.
- A copy replaces a node's file only when the file is missing, or when it's
  still the last copy from the hub. A copy never replaces a sign-in the node
  had when it joined, a sign-in made on the node, or a file that the node's agent CLI
  refreshed. That file stays, and stops following the hub.
- To take the hub's copy again, remove the file on the node and restart the
  server on the node.
- The hub and nodes refuse a file that isn't a non-empty JSON object.
- A file arrives only where its folder exists, so create the same accounts on
  each node.
- Sign-outs don't sync. If you sign out or delete a sign-in file on the hub,
  the nodes keep their copies, and a node that deleted its copy gets the
  hub's file again at the next pull. To remove a sign-in everywhere, sign out
  or delete the file on the hub and on each node.
- Revoking a machine closes its link but doesn't delete the sign-in files that
  it already copied, and the machine keeps working with them. After you
  revoke a machine, or when one leaves, rotate the sign-ins by hand: sign
  in again on the hub and on each remaining machine, or sign out at the
  provider, so the old copies stop working.
- GitHub Copilot keeps its token beside its settings, so its sign-in isn't
  copied.

## Grant a machine secrets and sign-ins

A hub gives an enrolled machine no secrets and no sign-ins until you grant
them. To grant them, set the `nodeGrants` setting on the hub. Keep each grant
to what the machine's projects use: a machine can read everything that its
grant names, and a compromised machine can pass it on.

```bash
curl --cacert ~/.ai-orchestrator/server.crt \
    -H "Authorization: Bearer $(cat ~/.ai-orchestrator/server.token)" \
    -H "Content-Type: application/json" \
    -X PATCH -d '{"nodeGrants": {"MACHINE_ID": {
        "opRefs": ["op://VAULT/ITEM/FIELD"],
        "opVaults": ["VAULT"],
        "signInCopies": ["account/claude/work/.credentials.json"]
    }}}' \
    https://127.0.0.1:21400/api/v1/settings

```

Replace the following:

- `MACHINE_ID`: the machine's ID, from `aio machines list`
- `VAULT`, `ITEM`, and `FIELD`: the parts of a 1Password reference

Each field is optional and defaults to an empty list:

- `opRefs`: the exact references that the machine can read. List every
  reference that its projects and global settings use.
- `opVaults`: the vaults whose item and field names the machine's secrets
  picker can list. This field doesn't grant any value.
- `signInCopies`: the sign-in files that the hub copies to the machine. Leave
  it empty when the machine signs in by itself. For the risk of a shared
  sign-in, see [Sign in on a node](#sign-in-on-a-node).

A sign-in key is `account/claude/NAME/.credentials.json` or
`account/codex/NAME/auth.json`, where `NAME` is the account's name.
Legacy `host/…` keys no longer read or write any host vendor file.

The request replaces every machine's grant, so send the whole setting. To
remove every grant, send `{"nodeGrants": null}`. The hub applies a change to
its next request, but a node keeps a value that it already read in memory for
up to 5 minutes, and keeps the sign-in files that it already copied. A node
copies sign-ins only when its link comes up, so to copy a file that you just
granted, restart the server on the node:

```bash
systemctl --user restart aio-server

```

When a grant leaves out a reference that a project on the machine uses, the
project's box doesn't start, and the error names the reference.

## Terminals on other machines

Only the hub opens terminals on other machines. A node opens terminals only on
its own boxes.

A terminal on a box that runs on another machine travels through the hub:
the hub relays it to the machine that runs the box. Keys, output, and terminal size changes
cross the link; the box's container never leaves its machine.

- **Boxes app**: open the machine's tab and attach to the box as you do on
  your own machine. **Open Shell in Container** and the side session
  commands open a tab instead of an external terminal, because a terminal
  on your machine can't reach a container on another one.
- **CLI**: name the box as `MACHINE/BOX`:

  ```bash
  aio box attach MACHINE/BOX
  ```

  Replace the following:

  - `MACHINE`: the machine's ID or name, from `aio machines list`
  - `BOX`: the box ID on that machine

  `aio box shell MACHINE/BOX` and `aio box attach MACHINE/BOX --side
  PLATFORM` work the same way. To detach and leave the box running, press
  **Ctrl+]** twice. In a session, the tmux detach key, **Ctrl+B** then
  **D**, also works.

Each terminal can have up to 1 MiB in flight on the link. When your
terminal reads more slowly than the box prints, the hub holds the box's
machine back, which pauses the box's output instead of dropping your
terminal, and other calls on the link keep going.

If the link to the box's machine drops, the terminal closes with the
WebSocket close code `1014` and a reason that names the machine. The box
keeps running; attach again once the machine is back online.

The `aio box attach` and `aio box shell` commands ping the server every 15
seconds. When the server stops answering, the command ends with an error
within 30 seconds and restores your terminal.

## Files

The hub keeps its certificate authority in `DATA_DIR/hub/`, where
`DATA_DIR` is the data directory, `~/.ai-orchestrator` by default:

- `ca.key` and `ca.crt`: the authority. The key has mode `0600`.
- `link.key` and `link.crt`: the certificate the link listener serves.

A node keeps its side in `DATA_DIR/link/`:

- `client.key` and `client.crt`: the node's client certificate. The key has
  mode `0600`.
- `hub-ca.crt` and `hub.crt`: the hub's authority and its pinned
  certificate.
- `node.json`: the hub URL, the machine ID, and the name.

An app enrolled with a hub keeps its side in the `ai-orchestrator-hub-client`
folder of the OS's application data folder, such as
`~/.config/ai-orchestrator-hub-client/` on Linux. The folder has mode `0700`:

- `client.key` and `client.crt`: the app's client certificate. The key has mode
  `0600`. The apps don't use the OS keychain.
- `hub-ca.crt` and `hub.crt`: the hub's authority and its pinned certificate.
- `connection.json`: the local or hub setting, the hub URL, and the client ID.

The hub's database holds the machine registry, the enrolled GUI apps, and a key
derived from each enrollment code, never the code itself.
