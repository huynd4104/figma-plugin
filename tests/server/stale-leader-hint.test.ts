import { describe, expect, it } from "vitest";
import { Coordinator } from "../../src/server/leader.js";
import { ErrorCode, OpError } from "../../src/server/errors.js";

/**
 * A follower whose op passed its own validation, forwarded to a leader running
 * an older build: the leader's answer was "Unknown operation" plus a list of
 * ~90 op names, and nothing said the LEADER was the stale half — the one case
 * figma_status's build comparison cannot see (review 2026-12-01).
 */
describe("a stale leader rejecting a new op", () => {
  it("names the leader process and how to replace it", async () => {
    const c = new Coordinator({ runValidated: async () => ({}) });
    (c as unknown as { follower: unknown }).follower = {
      info: { port: 38470, token: "t", pid: 4242, startedAt: 0, version: "0.3.0" },
      forward: async () => {
        throw new OpError(ErrorCode.UNSUPPORTED_OPERATION, 'Unknown operation "get_node".', "Valid operations: a, b, c …");
      },
    };
    const e = (await c.forward("get_node", { nodeId: "1:1" }).catch((x) => x)) as OpError;
    expect(e.code).toBe(ErrorCode.UNSUPPORTED_OPERATION); // the REST fallback keys on the code
    expect(e.message).toMatch(/leader MCP server \(pid 4242, port 38470/);
    expect(e.message).toMatch(/older build/);
    expect(e.hint).toMatch(/pid 4242/);
    expect(e.hint).not.toMatch(/Valid operations/);
  });

  it("other leader errors pass through untouched", async () => {
    const c = new Coordinator({ runValidated: async () => ({}) });
    (c as unknown as { follower: unknown }).follower = {
      info: { port: 38470, token: "t", pid: 1, startedAt: 0, version: "0.3.0" },
      forward: async () => {
        throw new OpError(ErrorCode.NODE_NOT_FOUND, "Node 1:1 not found.", "x");
      },
    };
    await expect(c.forward("get_node", {})).rejects.toMatchObject({ code: "NODE_NOT_FOUND", message: "Node 1:1 not found." });
  });
});
