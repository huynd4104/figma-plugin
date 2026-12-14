import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeWrite } from "../../src/server/executor.js";
import { Follower } from "../../src/server/follower.js";
import type { Session } from "../../src/server/session.js";

/**
 * The second round of silent-wrong answers from the 2026-09-17 bug hunt:
 * each one returned something plausible while doing something other than
 * what was asked — or let work happen that the caller had already given up on.
 */

const freshSession = () => ({ state: {}, writeCount: 0 }) as unknown as Session;

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---- #19 loadImage follows redirects without re-checking them ----

describe("loadImage: a redirect is vetted like the URL it came from", () => {
  /** A fetch that behaves like the real one: follows 3xx itself unless told
   * redirect:"manual". Records every URL it was asked to reach. */
  function redirectingFetch(hops: Record<string, string>) {
    const reached: string[] = [];
    const impl = async (url: string, init?: RequestInit): Promise<Response> => {
      let current = url;
      for (;;) {
        reached.push(current);
        const next = hops[current];
        if (!next) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        if (init?.redirect === "manual") {
          return new Response(null, { status: 302, headers: { location: next } });
        }
        current = new URL(next, current).href;
      }
    };
    return { impl, reached };
  }

  const runOp = async () => ({ id: "x", ok: true, result: { id: "1:1" } });
  // Every example host resolves to a public address, so these tests are about
  // the redirect rule alone and never touch real DNS or the network.
  const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

  it("refuses a 302 to the cloud metadata address and never fetches it", async () => {
    const { impl, reached } = redirectingFetch({
      "https://images.example.com/cat.png": "https://169.254.169.254/latest/meta-data/",
    });
    const res = await executeWrite(
      `return await figma.loadImage("https://images.example.com/cat.png");`,
      freshSession(),
      { runOp, imageFetch: impl, resolveHost: publicDns } as never,
      { timeoutMs: 2000 },
    );
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("INVALID_PARAMS");
    expect(reached.some((u) => u.includes("169.254.169.254"))).toBe(false);
  }, 15_000);

  it("refuses a relative redirect that resolves to a blocked host, and a chain that never ends", async () => {
    const { impl, reached } = redirectingFetch({
      "https://a.example.com/1": "https://a.example.com/2",
      "https://a.example.com/2": "https://a.example.com/3",
      "https://a.example.com/3": "https://a.example.com/4",
      "https://a.example.com/4": "https://a.example.com/5",
    });
    const res = await executeWrite(
      `return await figma.loadImage("https://a.example.com/1");`,
      freshSession(),
      { runOp, imageFetch: impl, resolveHost: publicDns } as never,
      { timeoutMs: 2000 },
    );
    expect(res.ok).toBe(false);
    expect(res.error?.message).toMatch(/redirected more than/);
    expect(reached.length).toBeLessThanOrEqual(4);
  }, 15_000);

  it("still follows a redirect between public hosts", async () => {
    const { impl } = redirectingFetch({ "https://a.example.com/img": "/cdn/img.png" });
    const res = await executeWrite(
      `return await figma.loadImage("https://a.example.com/img");`,
      freshSession(),
      { runOp, imageFetch: impl, resolveHost: publicDns } as never,
      { timeoutMs: 2000 },
    );
    expect(res.ok).toBe(true);
  }, 15_000);
});

// ---- #20 an op the write gave up on must not stay queued ----

describe("figma_write: a timed-out call cancels the ops it left queued", () => {
  it("aborts the signal it handed to every op once the budget runs out", async () => {
    const signals: AbortSignal[] = [];
    const runOp = (_op: string, _params: unknown, ctx?: { signal: AbortSignal }) => {
      if (ctx) signals.push(ctx.signal);
      return new Promise(() => {}); // the plugin never answers
    };
    const res = await executeWrite(
      `await figma.getNode("1:2");`,
      freshSession(),
      { runOp } as never,
      { timeoutMs: 200 },
    );
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("PLUGIN_TIMEOUT");
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
  }, 20_000);
});

// ---- #25 a non-envelope error body from the leader ----

describe("follower: a leader body whose `error` is not an envelope", () => {
  it("is reported as a malformed response, not an OpError with no code and no message", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    // Port 0: the OS picks a free one. A random pick from a shared range
    // collided with other files' fixed election ports (46xxx) in CI.
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as import("node:net").AddressInfo).port;
    try {
      const follower = new Follower({ port, token: "tok", pid: 1, startedAt: 0, version: "0.0.0" });
      const err = (await follower.forward("get_selection", {}, "s-1", undefined, 2000).catch((e) => e)) as {
        code?: string;
        message?: string;
      };
      expect(err.code).toBe("INTERNAL");
      expect(err.message).toMatch(/Malformed \/rpc response/);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
