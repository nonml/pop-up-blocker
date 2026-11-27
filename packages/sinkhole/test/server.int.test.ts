import { createSocket } from "node:dgram";
import { connect, type Socket as TcpSocket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DnsCache } from "../src/cache.js";
import { Matcher } from "../src/matcher.js";
import { decode, encode } from "../src/packet.js";
import { Resolver, type Upstream } from "../src/resolver.js";
import { DnsServer, PortInUseError } from "../src/server.js";
import { SinkholeState } from "../src/state.js";
import { aResponse, firstAnswer, makeQuery } from "./support/dns-helpers.js";

const open: DnsServer[] = [];

afterEach(async () => {
  while (open.length > 0) await open.pop()?.stop();
});

/**
 * Random high port. 40000–48999 avoids the Windows excluded UDP ranges (for example 36704–37503),
 * because a bind into one of those fails with EACCES and looks like a server bug.
 */
function freePort(): number {
  return 40_000 + Math.floor(Math.random() * 9_000);
}

function makeServer(
  upstream: Upstream,
  options: { port?: number; tcpIdleMs?: number } = {},
): { server: DnsServer; port: number } {
  const port = options.port ?? freePort();
  const resolver = new Resolver({
    matcher: () => Matcher.fromLines("ads.example.test\n"),
    cache: new DnsCache(100),
    upstream,
    localForwarders: [],
    state: new SinkholeState(),
  });
  const server = new DnsServer({
    listen4: "127.0.0.1",
    listen6: "::1",
    port,
    resolver,
    ...(options.tcpIdleMs !== undefined
      ? { tcpIdleMs: options.tcpIdleMs }
      : {}),
  });
  open.push(server);
  return { server, port };
}

const answering: Upstream = {
  query: (wire) => Promise.resolve(aResponse(wire, "192.0.2.5")),
};

/** One UDP query and its reply, with a timeout so a silent server fails the test instead of hanging. */
function udpQuery(port: number, wire: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = createSocket("udp4");
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("no UDP reply"));
    }, 3_000);
    socket.on("message", (message) => {
      clearTimeout(timer);
      socket.close();
      resolve(message);
    });
    socket.send(wire, port, "127.0.0.1");
  });
}

/** One TCP query, using the 2-byte length framing. */
function tcpQuery(port: number, wire: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket: TcpSocket = connect({ port, host: "127.0.0.1" });
    let buffered = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("no TCP reply"));
    }, 3_000);
    socket.on("connect", () => {
      const framed = Buffer.alloc(2 + wire.length);
      framed.writeUInt16BE(wire.length, 0);
      wire.copy(framed, 2);
      socket.write(framed);
    });
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < 2) return;
      const length = buffered.readUInt16BE(0);
      if (buffered.length < 2 + length) return;
      clearTimeout(timer);
      socket.destroy();
      resolve(buffered.subarray(2, 2 + length));
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe("DnsServer over UDP", () => {
  it("answers a blocked name with 0.0.0.0 on the loopback address", async () => {
    const { server, port } = makeServer(answering);
    await server.start();
    const reply = await udpQuery(port, makeQuery("ads.example.test"));
    expect(firstAnswer(reply)).toEqual(
      expect.objectContaining({ data: "0.0.0.0" }),
    );
  });

  it("forwards an allowed name to the upstream answer", async () => {
    const { server, port } = makeServer(answering);
    await server.start();
    const reply = await udpQuery(
      port,
      makeQuery("good.example.test", "A", 0x5150),
    );
    expect(decode(reply).id).toBe(0x5150);
    expect(firstAnswer(reply)).toEqual(
      expect.objectContaining({ data: "192.0.2.5" }),
    );
  });

  it("sets the TC bit and drops answers when the reply is larger than 512 bytes without EDNS", async () => {
    const big: Upstream = {
      query: (wire) => {
        const question = decode(wire).questions?.[0];
        return Promise.resolve(
          encode({
            type: "response",
            id: decode(wire).id ?? 0,
            flags: 0x0180,
            questions: question ? [question] : [],
            answers: Array.from({ length: 40 }, (_, i) => ({
              type: "TXT" as const,
              name: "big.example.test",
              ttl: 60,
              class: "IN" as const,
              flush: false,
              data: [`record-${i}-${"x".repeat(40)}`],
            })),
          }),
        );
      },
    };
    const { server, port } = makeServer(big);
    await server.start();

    const reply = decode(
      await udpQuery(port, makeQuery("big.example.test", "TXT", 7, false)),
    );
    expect(reply.flag_tc).toBe(true);
    expect(reply.answers).toEqual([]);
  });

  it("does not truncate a large reply when the client advertises EDNS", async () => {
    const big: Upstream = {
      query: (wire) => {
        const question = decode(wire).questions?.[0];
        return Promise.resolve(
          encode({
            type: "response",
            id: decode(wire).id ?? 0,
            flags: 0x0180,
            questions: question ? [question] : [],
            answers: Array.from({ length: 20 }, () => ({
              type: "TXT" as const,
              name: "big.example.test",
              ttl: 60,
              class: "IN" as const,
              flush: false,
              data: ["y".repeat(60)],
            })),
          }),
        );
      },
    };
    const { server, port } = makeServer(big);
    await server.start();

    const reply = decode(
      await udpQuery(port, makeQuery("big.example.test", "TXT", 8, true)),
    );
    expect(reply.flag_tc).toBe(false);
    expect(reply.answers?.length).toBe(20);
  });
});

describe("DnsServer over TCP", () => {
  it("answers a query framed with a 2-byte length prefix", async () => {
    const { server, port } = makeServer(answering);
    await server.start();
    const reply = await tcpQuery(
      port,
      makeQuery("good.example.test", "A", 0x0102),
    );
    expect(decode(reply).id).toBe(0x0102);
    expect(firstAnswer(reply)).toEqual(
      expect.objectContaining({ data: "192.0.2.5" }),
    );
  });

  it("closes an idle connection after the idle timeout", async () => {
    const { server, port } = makeServer(answering, { tcpIdleMs: 100 });
    await server.start();

    const socket: TcpSocket = connect({ port, host: "127.0.0.1" });
    const closed = new Promise<void>((resolve) =>
      socket.on("close", () => resolve()),
    );
    await new Promise<void>((resolve) => socket.on("connect", () => resolve()));
    await closed;
    expect(socket.destroyed).toBe(true);
  });
});

describe("DnsServer startup", () => {
  it("reports PortInUseError when the port is already taken", async () => {
    const port = freePort();
    const first = makeServer(answering, { port });
    await first.server.start();

    const second = makeServer(answering, { port });
    await expect(second.server.start()).rejects.toBeInstanceOf(PortInUseError);
  });
});
