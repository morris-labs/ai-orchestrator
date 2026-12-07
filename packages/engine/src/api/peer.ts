// The peer uid check of the engine's TCP listeners: the API port and the
// team chat bus.
//
// Node has no `SO_PEERCRED` for TCP, but the kernel lists every TCP socket
// of the network namespace in `/proc/net/tcp` and `/proc/net/tcp6`, with
// the uid that owns it. For an accepted connection, the peer's socket is the
// row whose local endpoint is the connection's remote endpoint and whose
// remote endpoint is the connection's local endpoint. (The accepted socket's
// own row always carries the listener's uid, so it says nothing.)
//
// - A peer row with the engine's uid passes on to the token check.
// - A peer row with any other uid, such as the review user's, is refused
//   before the server reads a byte of the request.
// - No peer row, from a remote address outside the container (the server,
//   through Docker's port publishing, or another container), passes on to
//   the token check: such a peer has no socket in this namespace.
// - No peer row, from a loopback address or one of the container's own
//   addresses, is refused. The peer's socket must be in this namespace, so
//   its row is missing only when the peer closed it before the check ran,
//   or when it sits in TIME_WAIT, whose rows carry uid 0. The check reads the
//   tables a second time first, and then fails closed: a client that still
//   waits for its answer always has a row.
//
// When the engine can't read either table, as on a host without `/proc`,
// the check logs once that it's off and lets every connection through to
// the token check. File modes still guard the token.
import { readFileSync } from "node:fs";
import { endianness as hostEndianness, networkInterfaces } from "node:os";
import net from "node:net";
import type { Logger } from "./core-interface.js";

/** One end of a TCP connection. `address` is canonical: see `canonicalAddress`. */
export interface Endpoint {
  address: string;
  port: number;
}

/** One row of `/proc/net/tcp` or `/proc/net/tcp6`. */
export interface TcpRow {
  local: Endpoint;
  remote: Endpoint;
  /** The kernel's TCP state number: 1 is ESTABLISHED, 6 TIME_WAIT, 10 LISTEN. */
  state: number;
  uid: number;
}

/** The TIME_WAIT state: its rows carry uid 0 and no inode, whoever owned the socket. */
const TCP_TIME_WAIT = 6;

/** The tables the check reads, IPv4 first. */
export const PROC_NET_TCP = ["/proc/net/tcp", "/proc/net/tcp6"] as const;

/** Formats 16 address bytes: a v4-mapped address as IPv4, else eight hex groups. */
function formatIpv6(bytes: Buffer): string {
  const mapped = bytes.subarray(0, 10).every((b) => b === 0) && bytes.readUInt16BE(10) === 0xffff;
  if (mapped) return [...bytes.subarray(12)].join(".");
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
  return groups.join(":");
}

/** The 16-bit groups of an IPv6 address part, with a trailing dotted IPv4 as two groups. */
function ipv6Groups(part: string): number[] {
  if (part === "") return [];
  const groups: number[] = [];
  for (const piece of part.split(":")) {
    if (piece.includes(".")) {
      const [a = 0, b = 0, c = 0, d = 0] = piece.split(".").map(Number);
      groups.push((a << 8) | b, (c << 8) | d);
    } else groups.push(Number.parseInt(piece, 16));
  }
  return groups;
}

/**
 * The canonical form of an address, so a socket's address and a table's
 * address compare equal: IPv4 as dotted decimal, a v4-mapped IPv6 address
 * as its IPv4 address, and any other IPv6 address as eight lowercase hex
 * groups with no zone. Returns anything else unchanged.
 */
export function canonicalAddress(address: string): string {
  const bare = address.split("%")[0] ?? address;
  if (net.isIPv4(bare)) return bare;
  if (!net.isIPv6(bare)) return address;
  const [head = "", tail] = bare.split("::");
  const front = ipv6Groups(head);
  const back = tail === undefined ? [] : ipv6Groups(tail);
  const groups = [...front, ...Array<number>(8 - front.length - back.length).fill(0), ...back];
  const bytes = Buffer.alloc(16);
  groups.forEach((group, i) => bytes.writeUInt16BE(group, i * 2));
  return formatIpv6(bytes);
}

const sameEndpoint = (a: Endpoint, b: Endpoint): boolean =>
  a.port === b.port && a.address === b.address;

/**
 * The uid that owns the peer's socket of a connection, from table rows:
 * the row whose local end is the connection's remote end `peer`, and whose
 * remote end is the connection's local end `self`. Both take canonical
 * addresses. Returns `null` when no row matches; a TIME_WAIT row never
 * matches, since its uid is always 0.
 */
export function findPeerUid(
  rows: readonly TcpRow[],
  peer: Endpoint,
  self: Endpoint,
): number | null {
  for (const row of rows) {
    if (row.state === TCP_TIME_WAIT) continue;
    if (sameEndpoint(row.local, peer) && sameEndpoint(row.remote, self)) return row.uid;
  }
  return null;
}

/**
 * Decodes a hex address from the tables. The kernel prints each 32-bit word
 * of the address in host byte order, so the bytes depend on `endianness`.
 */
function decodeAddress(hex: string, endianness: "LE" | "BE"): string | null {
  if (!/^(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{32})$/.test(hex)) return null;
  const bytes = Buffer.alloc(hex.length / 2);
  for (let word = 0; word < hex.length / 8; word++) {
    const value = Number.parseInt(hex.slice(word * 8, word * 8 + 8), 16);
    if (endianness === "LE") bytes.writeUInt32LE(value, word * 4);
    else bytes.writeUInt32BE(value, word * 4);
  }
  return bytes.length === 4 ? [...bytes].join(".") : formatIpv6(bytes);
}

function decodeEndpoint(field: string, endianness: "LE" | "BE"): Endpoint | null {
  const [hex, portHex] = field.split(":");
  if (hex === undefined || portHex === undefined || !/^[0-9A-Fa-f]{4}$/.test(portHex)) return null;
  const address = decodeAddress(hex, endianness);
  return address === null ? null : { address, port: Number.parseInt(portHex, 16) };
}

/**
 * Parses the text of `/proc/net/tcp` or `/proc/net/tcp6`. Skips the header
 * and any row it can't read. `endianness` is the byte order of the host
 * that wrote the table.
 */
export function parseProcNetTcp(
  text: string,
  endianness: "LE" | "BE" = hostEndianness(),
): TcpRow[] {
  const rows: TcpRow[] = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8 || !/^\d+:$/.test(fields[0] ?? "")) continue;
    const local = decodeEndpoint(fields[1] ?? "", endianness);
    const remote = decodeEndpoint(fields[2] ?? "", endianness);
    const state = Number.parseInt(fields[3] ?? "", 16);
    const uid = Number(fields[7]);
    if (!local || !remote || Number.isNaN(state) || !Number.isInteger(uid)) continue;
    rows.push({ local, remote, state, uid });
  }
  return rows;
}

/** The ends of an accepted connection, as a `net.Socket` gives them. */
export interface ConnectionEnds {
  remoteAddress?: string | undefined;
  remotePort?: number | undefined;
  localAddress?: string | undefined;
  localPort?: number | undefined;
}

/**
 * What the check decided about one connection, and why:
 * - `own_uid`: the peer's socket belongs to the engine's uid.
 * - `other_uid`: it belongs to another uid; refused.
 * - `outside`: no row, from an address outside the container.
 * - `no_row`: no row, from a local address; refused.
 * - `unavailable`: the engine can't read the tables.
 */
export interface PeerVerdict {
  allowed: boolean;
  /** The peer socket's uid, or `null` when no row matched. */
  uid: number | null;
  reason: "own_uid" | "other_uid" | "outside" | "no_row" | "unavailable";
}

export interface PeerCheckOptions {
  /** The uid a local peer must have. Default: this process's uid. */
  uid?: number;
  /** Returns the text of each table it can read, or `null` when it can read none. */
  readTables?: () => string[] | null;
  /** The container's own addresses. Default: every interface address. */
  localAddresses?: () => string[];
  /** The byte order of the tables. Default: the host's. */
  endianness?: "LE" | "BE";
}

/** Reads `/proc/net/tcp` and `/proc/net/tcp6`; `null` when it can read neither. */
export function readProcNetTcp(): string[] | null {
  const texts: string[] = [];
  for (const path of PROC_NET_TCP) {
    try {
      texts.push(readFileSync(path, "utf8"));
    } catch {
      // A kernel without IPv6 has no tcp6 table.
    }
  }
  return texts.length === 0 ? null : texts;
}

function interfaceAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((list) =>
    (list ?? []).map((entry) => entry.address),
  );
}

/** True for a loopback address, `127.0.0.0/8` or `::1`, in canonical form. */
function isLoopback(address: string): boolean {
  return address.startsWith("127.") || address === "0:0:0:0:0:0:0:1";
}

/**
 * Returns the check for one listener. It reads the tables synchronously, so
 * a server can run it in its `connection` listener and destroy the socket
 * before it parses any request.
 */
export function createPeerCheck(
  options: PeerCheckOptions = {},
): (conn: ConnectionEnds) => PeerVerdict {
  const uid = options.uid ?? process.getuid?.() ?? 0;
  const readTables = options.readTables ?? readProcNetTcp;
  const localAddresses = options.localAddresses ?? interfaceAddresses;
  const endianness = options.endianness ?? hostEndianness();
  /** The peer's uid, `null` for no row, or `undefined` when no table is readable. */
  const lookup = (peer: Endpoint, self: Endpoint): number | null | undefined => {
    const texts = readTables();
    if (texts === null) return undefined;
    for (const text of texts) {
      const found = findPeerUid(parseProcNetTcp(text, endianness), peer, self);
      if (found !== null) return found;
    }
    return null;
  };
  return (conn) => {
    const peer = {
      address: canonicalAddress(conn.remoteAddress ?? ""),
      port: conn.remotePort ?? 0,
    };
    const self = {
      address: canonicalAddress(conn.localAddress ?? ""),
      port: conn.localPort ?? 0,
    };
    let found = lookup(peer, self);
    if (found === undefined) return { allowed: true, uid: null, reason: "unavailable" };
    const local =
      isLoopback(peer.address) ||
      peer.address === self.address ||
      localAddresses().some((address) => canonicalAddress(address) === peer.address);
    // A local peer has a row while it waits for its answer; read again once
    // before refusing, in case the first read missed it.
    if (found === null && local) found = lookup(peer, self) ?? null;
    if (found === null) {
      return local
        ? { allowed: false, uid: null, reason: "no_row" }
        : { allowed: true, uid: null, reason: "outside" };
    }
    return found === uid
      ? { allowed: true, uid: found, reason: "own_uid" }
      : { allowed: false, uid: found, reason: "other_uid" };
  };
}

/**
 * Runs `check` on every connection `server` accepts, ahead of the server's
 * own `connection` listener, and destroys a refused socket before the
 * server reads from it. HTTP requests, WebSocket upgrades, and proxied
 * requests on the port all pass through here. A refusal is logged with the
 * peer's uid and port, never with anything the peer sent. `listener` names
 * the listener in the log.
 */
export function guardConnections(
  server: net.Server,
  check: (conn: ConnectionEnds) => PeerVerdict,
  log: Logger,
  listener: string,
): void {
  let warnedOff = false;
  server.prependListener("connection", (socket: net.Socket) => {
    let verdict: PeerVerdict;
    try {
      verdict = check(socket);
    } catch (error) {
      // A check that throws is a bug; refuse rather than skip the check.
      verdict = { allowed: false, uid: null, reason: "no_row" };
      log.error("The peer check failed", { listener, error: String(error) });
    }
    if (verdict.reason === "unavailable" && !warnedOff) {
      warnedOff = true;
      log.warn("The peer uid check is off: the engine can't read /proc/net/tcp", { listener });
    }
    if (verdict.allowed) return;
    log.warn("Refused a connection from a process of another user", {
      listener,
      uid: verdict.uid,
      reason: verdict.reason,
      remotePort: socket.remotePort,
    });
    socket.destroy();
  });
}
