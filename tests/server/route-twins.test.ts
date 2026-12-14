import { describe, it, expect } from "vitest";
import { resolveRoute, type RouteWindow } from "../../src/server/route.js";

/**
 * Twin windows: several windows of one file on one page (Window → New window).
 * Each is its own multiplayer client, so agents spread across them; one agent
 * stays on one twin so it always reads its own writes.
 */

const twin = (channel: string, extra: Partial<RouteWindow> = {}): RouteWindow => ({
  channel,
  fileName: "Acme App",
  pageName: "Screens",
  lastUserActivityAt: 0,
  queueLength: 0,
  ...extra,
});

function channelOf(d: ReturnType<typeof resolveRoute>): string {
  if (!d.ok) throw new Error(`${d.code}: ${d.message}`);
  return d.channel;
}

describe("routing between twin windows of one page", () => {
  it("a new session takes the twin with the fewest active agents", () => {
    const windows = [twin("aaa", { activeSessions: 2 }), twin("bbb", { activeSessions: 1 }), twin("ccc", { activeSessions: 1, queueLength: 3 })];
    expect(channelOf(resolveRoute({ file: "acme", page: "screens", windows }))).toBe("bbb");
    expect(channelOf(resolveRoute({ page: "screens", windows }))).toBe("bbb");
    expect(channelOf(resolveRoute({ windows }))).toBe("bbb");
  });

  it("ties go to the shorter queue, then the lowest channel id", () => {
    expect(channelOf(resolveRoute({ windows: [twin("bbb"), twin("aaa", { queueLength: 1 })] }))).toBe("bbb");
    expect(channelOf(resolveRoute({ windows: [twin("bbb"), twin("aaa")] }))).toBe("aaa");
  });

  it("a session that names the page keeps its own twin, however busy", () => {
    const windows = [twin("aaa", { activeSessions: 0 }), twin("zzz", { activeSessions: 4, queueLength: 9 })];
    const d = resolveRoute({ file: "acme", page: "screens", sessionBoundChannel: "zzz", sessionBoundSource: "auto", windows });
    expect(channelOf(d)).toBe("zzz");
  });

  it("a session bound to a window on another page still gets a twin of the page it asks for", () => {
    const windows = [twin("aaa"), twin("bbb", { activeSessions: 1 }), twin("flows", { pageName: "Flows" })];
    const d = resolveRoute({ file: "acme", page: "screens", sessionBoundChannel: "flows", sessionBoundSource: "auto", windows });
    expect(channelOf(d)).toBe("aaa");
  });

  it("a twin of another file is never picked", () => {
    const windows = [twin("aaa", { activeSessions: 5 }), twin("other", { fileName: "Other File" })];
    expect(channelOf(resolveRoute({ file: "acme", page: "screens", windows }))).toBe("aaa");
  });
});
