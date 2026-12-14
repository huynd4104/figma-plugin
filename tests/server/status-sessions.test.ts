import { describe, expect, it } from "vitest";
import { activeSessions, ACTIVE_SESSION_MS } from "../../src/server/tools.js";

/**
 * figma_status listed every session a long-lived leader had ever seen —
 * dozens of idle rows, half of a 3 KB status. Only the live ones are listed
 * now; the rest are counted.
 */
describe("figma_status sessions", () => {
  const row = (id: string, idleMs: number) => ({ id, writeCount: 0, stateKeys: 0, lastUsedMs: idleMs });

  it("lists the sessions used recently, and counts all of them", () => {
    const all = [row("a", 1_000), row("b", ACTIVE_SESSION_MS + 1), row("c", 60 * 60_000 * 20)];
    const out = activeSessions(all, undefined);
    expect(out.sessions.map((s) => s.id)).toEqual(["a"]);
    expect(out.sessionsTotal).toBe(3);
  });

  it("always lists this session, however long it has been idle", () => {
    const all = [row("old-mine", 60 * 60_000 * 5), row("other", 60 * 60_000 * 5)];
    expect(activeSessions(all, "old-mine").sessions.map((s) => s.id)).toEqual(["old-mine"]);
  });

  it("keeps each row whole", () => {
    expect(activeSessions([row("a", 0)], "a").sessions[0]).toEqual(row("a", 0));
  });
});
