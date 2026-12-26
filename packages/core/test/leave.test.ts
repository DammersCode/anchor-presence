import { describe, expect, it } from "vitest";
import { binaryCodec } from "../src/binary-codec";
import { jsonCodec } from "../src/codec";
import { createLeaveMessage } from "../src/leave";
import type { PresenceMessage } from "../src/protocol";
import { RemotePresenceStore } from "../src/store";
import { validatePresence } from "../src/validate";

function presence(overrides: Partial<PresenceMessage> = {}): PresenceMessage {
  return {
    version: 1,
    clientId: "client-1",
    session: "session-1",
    sequence: 5,
    cursor: { anchors: [{ id: "a", u: 0.5, v: 0.5 }] },
    ...overrides,
  };
}

describe.each([
  ["jsonCodec", jsonCodec],
  ["binaryCodec", binaryCodec],
])("createLeaveMessage with %s", (_name, codec) => {
  const leaveAfter = (last: PresenceMessage) => {
    const bytes = createLeaveMessage(codec.encode(last), codec);
    return bytes === null ? null : validatePresence(codec.decode(bytes));
  };

  it("removes the client from a store that has its last message", () => {
    const store = new RemotePresenceStore();
    store.ingest(presence());
    expect(store.ingest(leaveAfter(presence({ user: { name: "Ada" } }))!)).toBe(true);
    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("keeps a client that already sent a newer message over a new connection", () => {
    const store = new RemotePresenceStore();
    store.ingest(presence({ sequence: 6 }));
    expect(store.ingest(leaveAfter(presence())!)).toBe(false);
    expect(store.getSnapshot()).toHaveLength(1);
  });

  it("keeps a client that is back with a new session", () => {
    const store = new RemotePresenceStore();
    store.ingest(presence({ session: "session-2", sequence: 0 }));
    expect(store.ingest(leaveAfter(presence())!)).toBe(false);
    expect(store.getSnapshot()).toHaveLength(1);
  });

  it("drops the event of the last message, or receivers would replay it", () => {
    const leave = leaveAfter(presence({ cursor: null, event: { type: "ping" } }));
    expect(leave).toMatchObject({ leave: true, sequence: 6, cursor: null });
    expect(leave).not.toHaveProperty("event");
  });

  it("returns null when the client already left, and for bytes that are no message", () => {
    expect(leaveAfter(presence({ cursor: null, leave: true }))).toBeNull();
    expect(createLeaveMessage(new Uint8Array([1, 2, 3]), codec)).toBeNull();
  });
});
