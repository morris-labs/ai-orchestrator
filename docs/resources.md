# Resource controls

AI Orchestrator keeps your desktop responsive while agents run builds, test
suites, and reviews in project containers, and while you build and upgrade
AI Orchestrator itself. The controls favor priority over hard limits: the
work yields to the desktop under contention and still uses idle CPU.

The following sections describe each control, its default, and how to change
it.

## Project containers

The server creates each project container with the following limits:

| Control | Docker option | Default |
|---|---|---|
| CPU threads | `--cpuset-cpus` | The host's threads minus a reserve |
| CPU cap | `--cpus` | 75% of those threads |
| CPU weight | `--cpu-shares` | 256, a quarter of Docker's default |
| I/O weight | `--blkio-weight` | 100, a fifth of Docker's default |
| Memory cap | `--memory` | None |
| cgroup parent | `--cgroup-parent` | `aio.slice` when it's installed |

The reserve is an eighth of the host's threads, and at least 2 on a host with
more than 2. On a host with 32 threads, the containers run on 28 threads, and
one container uses at most 21 CPUs. The server takes whole cores from the high
end of the CPU list, using the sibling lists in
`/sys/devices/system/cpu/cpu*/topology/thread_siblings_list`, so the host
keeps its lowest cores whole. Every container shares the same set, so the
reserved threads stay free however many containers run.

Under Docker Desktop, the engine runs in a virtual machine whose CPUs differ
from the host's. There, the server sets the CPU cap from the engine's CPU
count and sets no CPU set.

### Change the limits

To show the limits, run the `aio resources` command:

```bash
aio resources

```

To change them, pass the options you want. For example, to run the containers
on 16 threads at 75%, with a memory cap of 16 GiB per container:

```bash
aio resources --threads 16 --cpu-percent 75 --memory 16384

```

Pass `default` to any option to go back to its default, and `--threads 0` to
use every thread. For the full list of options, run `aio resources --help`.

Running containers follow a change at once, through `docker update`. Docker
can't move a running container to another cgroup parent or lift its memory
cap, so after such a change the project's container shows as stale. To apply
the change, restart the container when no box needs it.

## The aio.slice unit

With the systemd cgroup driver, which Docker uses on cgroup v2 hosts, Docker
puts containers and image build steps in `system.slice`. That slice competes
with your desktop's `user.slice` as an equal, so low weights inside it don't
help the desktop much.

The package installs the `aio.slice` system unit at
`/usr/lib/systemd/system/aio.slice`. It sits beside `system.slice` and
`user.slice` with the following settings:

- `CPUWeight=20`: under contention, the containers as a whole get a fifth of
  the CPU time that the desktop gets. With no contention, they get every CPU
  their other limits allow.
- `IOWeight=20`: the same for disk I/O, on a disk that uses the BFQ I/O
  scheduler or the `io.cost` controller. Most NVMe disks use no scheduler,
  and then the I/O weight has no effect. To see a disk's scheduler, run
  `cat /sys/block/DISK/queue/scheduler`, where `DISK` is the disk's name,
  such as `nvme0n1`.
- `MemoryHigh=75%`: above 75% of the host's memory, the kernel throttles the
  containers and reclaims their memory before the desktop has to swap. It
  never kills a process.

The server uses `aio.slice` when the unit file exists and Docker reports the
systemd cgroup driver. Docker's `--memory-reservation` option isn't a
substitute for `MemoryHigh`: on cgroup v2 it sets `memory.low`, which
protects a container's memory from reclaim instead of limiting it.

### Optional: Add hard caps to the slice

The slice's caps apply to every container and image build together. To add
them, open a drop-in for the slice:

```bash
sudo systemctl edit aio.slice

```

Then add the caps you want, such as the following:

```ini
[Slice]
CPUQuota=2100%
MemoryMax=20G
```

`CPUQuota=2100%` allows 21 CPUs in total, and `MemoryMax` is a hard memory
limit that triggers the out-of-memory killer. To remove the caps, run
`sudo systemctl revert aio.slice`.

## Builds on the host

The `scripts/upgrade.sh`, `scripts/build-deb.sh`, and `scripts/build-image.sh`
scripts run again at a low priority before they do any work:

- In a transient systemd user scope with `CPUWeight=20` and `IOWeight=20`, when
  your user's systemd manager answers. Under cgroup v2, a nice value counts
  only against processes in the same cgroup, and the desktop runs in cgroups
  of its own, so the scope's weight separates the build from the desktop.
- Under `nice -n 19` and `ionice -c 3`, which order the build behind the other
  processes in its own cgroup.

To build at normal priority, set the `AIO_LOW_PRIORITY` environment variable
to `0`:

```bash
AIO_LOW_PRIORITY=0 scripts/upgrade.sh

```

The pnpm builds run at most four workspace packages at once, and
electron-builder packs one app at a time, so the scripts set no concurrency
limits of their own.

### Image builds

BuildKit runs the image's `RUN` steps inside the Docker daemon, not under the
build script, so `nice` doesn't reach them. When `aio.slice` is installed and
Docker uses the systemd cgroup driver, the `scripts/build-image.sh` script
passes `--cgroup-parent aio.slice:aio-build:`, and BuildKit runs each step in
an `aio-build-ID.scope` unit in the slice. The slice's weights, memory limit,
and any hard caps you add then apply to the build. Docker's own
`--cpuset-cpus` and `--cpus` build options don't apply to BuildKit.

To use another parent, set `AIO_BUILD_CGROUP_PARENT` to it; set it to an empty
value to use Docker's default. If a build fails with the parent, the script
retries once without it.

To see the slice's containers and build steps during a build, run the
following command:

```bash
systemd-cgls --unit aio.slice

```
