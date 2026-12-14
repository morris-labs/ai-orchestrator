// The peer uid lookup in `/proc/net/tcp` and `/proc/net/tcp6`, against
// fixture tables.
import { describe, expect, it } from "vitest";
import {
  canonicalAddress,
  createPeerCheck,
  findPeerUid,
  parseProcNetTcp,
  type TcpRow,
} from "../../src/api/peer.js";

const HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
const HEADER6 =
  "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";

describe("parseProcNetTcp", () => {
  it("reads an IPv4 row on a little-endian host", () => {
    const text =
      HEADER +
      "   0: 0100007F:4FBB 0100007F:A9B6 01 00000000:00000000 00:00000000 00000000  64900        0 1234 1 0000000000000000 20 4 30 10 -1\n";
    expect(parseProcNetTcp(text, "LE")).toEqual([
      {
        local: { address: "127.0.0.1", port: 20411 },
        remote: { address: "127.0.0.1", port: 43446 },
        state: 1,
        uid: 64900,
      },
    ]);
  });

  it("reads an IPv4 row on a big-endian host", () => {
    const text =
      HEADER +
      "   0: 7F000001:4FBB AC110002:0050 01 00000000:00000000 00:00000000 00000000  1000        0 1234 1\n";
    expect(parseProcNetTcp(text, "BE")[0]).toMatchObject({
      local: { address: "127.0.0.1", port: 20411 },
      remote: { address: "172.17.0.2", port: 80 },
    });
  });

  it("reads an IPv6 row", () => {
    const text =
      HEADER6 +
      "   0: 00000000000000000000000001000000:4FBB 000080FE000000000000000001000000:A9B6 01 00000000:00000000 00:00000000 00000000  1000        0 99 1\n";
    expect(parseProcNetTcp(text, "LE")[0]).toEqual({
      local: { address: "0:0:0:0:0:0:0:1", port: 20411 },
      remote: { address: "fe80:0:0:0:0:0:0:1", port: 43446 },
      state: 1,
      uid: 1000,
    });
  });

  it("reads a v4-mapped IPv6 address as its IPv4 address", () => {
    const text =
      HEADER6 +
      "   0: 0000000000000000FFFF00000100007F:4FBB 0000000000000000FFFF00000200A8C0:A9B6 01 00000000:00000000 00:00000000 00000000  1000        0 99 1\n";
    expect(parseProcNetTcp(text, "LE")[0]).toMatchObject({
      local: { address: "127.0.0.1", port: 20411 },
      remote: { address: "192.168.0.2", port: 43446 },
    });
  });

  it("skips the header, blank lines, and malformed rows", () => {
    expect(parseProcNetTcp(`${HEADER}\n   0: nonsense\n`, "LE")).toEqual([]);
  });
});

describe("canonicalAddress", () => {
  it("writes IPv6 as eight groups and v4-mapped addresses as IPv4", () => {
    expect(canonicalAddress("::1")).toBe("0:0:0:0:0:0:0:1");
    expect(canonicalAddress("FE80::0001%eth0")).toBe("fe80:0:0:0:0:0:0:1");
    expect(canonicalAddress("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(canonicalAddress("::ffff:7f00:1")).toBe("127.0.0.1");
    expect(canonicalAddress("10.0.0.5")).toBe("10.0.0.5");
  });
});

describe("findPeerUid", () => {
  const self = { address: "127.0.0.1", port: 20411 };
  const peer = { address: "127.0.0.1", port: 43446 };
  const row = (over: Partial<TcpRow>): TcpRow => ({
    local: peer,
    remote: self,
    state: 1,
    uid: 64900,
    ...over,
  });

  it("returns the uid of the row whose ends are the connection's, swapped", () => {
    const accepted = row({ local: self, remote: peer, uid: 1000 });
    expect(findPeerUid([accepted, row({})], peer, self)).toBe(64900);
  });

  it("doesn't take the accepted socket's own row for the peer", () => {
    expect(findPeerUid([row({ local: self, remote: peer, uid: 1000 })], peer, self)).toBeNull();
  });

  it("matches a v4-mapped connection address to an IPv4 row", () => {
    const mapped = { address: canonicalAddress("::ffff:127.0.0.1"), port: 20411 };
    expect(
      findPeerUid([row({})], { ...peer, address: canonicalAddress("::ffff:127.0.0.1") }, mapped),
    ).toBe(64900);
  });

  it("ignores TIME_WAIT rows, whose uid is always 0", () => {
    expect(findPeerUid([row({ state: 6, uid: 0 })], peer, self)).toBeNull();
  });

  it("returns null when no row matches", () => {
    expect(findPeerUid([row({ local: { address: "127.0.0.1", port: 1 } })], peer, self)).toBeNull();
  });
});

describe("createPeerCheck", () => {
  const ENGINE_UID = 1000;
  // The engine listens on port 20411; its container address is 172.17.0.2.
  const conn = (remoteAddress: string, remotePort = 43446, localAddress = "127.0.0.1") => ({
    remoteAddress,
    remotePort,
    localAddress,
    localPort: 20411,
  });
  // The peer's row and the accepted socket's row for a loopback connection
  // from port 43446.
  const table = (uid: number, state = "01") =>
    HEADER +
    `   0: 0100007F:A9B6 0100007F:4FBB ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 1 1\n` +
    `   1: 0100007F:4FBB 0100007F:A9B6 01 00000000:00000000 00:00000000 00000000 ${ENGINE_UID} 0 2 1\n`;
  const check = (tables: Array<string[] | null>) => {
    let reads = 0;
    const peerCheck = createPeerCheck({
      uid: ENGINE_UID,
      endianness: "LE",
      localAddresses: () => ["127.0.0.1", "172.17.0.2", "::1"],
      readTables: () => tables[Math.min(reads++, tables.length - 1)] ?? null,
    });
    return { peerCheck, reads: () => reads };
  };

  it("lets a peer with the engine's uid through", () => {
    expect(check([[table(ENGINE_UID)]]).peerCheck(conn("127.0.0.1"))).toEqual({
      allowed: true,
      uid: ENGINE_UID,
      reason: "own_uid",
    });
  });

  it("refuses a peer with another uid", () => {
    expect(check([[table(64900)]]).peerCheck(conn("127.0.0.1"))).toEqual({
      allowed: false,
      uid: 64900,
      reason: "other_uid",
    });
  });

  it("finds the row of a v4-mapped connection to a dual-stack listener", () => {
    const { peerCheck } = check([[HEADER, table(64900)]]);
    // Only the second table the check reads has the row.
    expect(peerCheck(conn("::ffff:127.0.0.1", 43446, "::ffff:127.0.0.1"))).toEqual({
      allowed: false,
      uid: 64900,
      reason: "other_uid",
    });
  });

  it("lets a peer from outside the container through to the token check", () => {
    const { peerCheck } = check([[HEADER]]);
    expect(peerCheck(conn("172.17.0.1", 50000, "172.17.0.2"))).toEqual({
      allowed: true,
      uid: null,
      reason: "outside",
    });
  });

  it("refuses a local peer with no row after reading the tables twice", () => {
    for (const remote of ["127.0.0.1", "127.0.0.9", "::1", "172.17.0.2"]) {
      const { peerCheck, reads } = check([[HEADER]]);
      expect(peerCheck(conn(remote))).toEqual({ allowed: false, uid: null, reason: "no_row" });
      expect(reads()).toBe(2);
    }
  });

  it("refuses a local peer whose only row is in TIME_WAIT", () => {
    expect(check([[table(0, "06")]]).peerCheck(conn("127.0.0.1")).allowed).toBe(false);
  });

  it("decides on the second read when the first misses the row", () => {
    const { peerCheck } = check([[HEADER], [table(ENGINE_UID)]]);
    expect(peerCheck(conn("127.0.0.1")).allowed).toBe(true);
  });

  it("lets every connection through when it can't read the tables", () => {
    expect(check([null]).peerCheck(conn("127.0.0.1"))).toEqual({
      allowed: true,
      uid: null,
      reason: "unavailable",
    });
  });
});
