import { createInMemoryRoom, createPresenceClient, type PresenceClient } from "@dammers/anchor-presence-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDomBinding, type DomBinding, type PeerFilter } from "../src/index";

type Context = { page: string };

const parseContext = (value: unknown) => value as Context;
const samePage: PeerFilter<Context> = (peer, local) => peer.context?.page === local?.page;

describe("acceptPeer", () => {
  let frames: ((ts: number) => void)[] = [];
  let time = 0;
  let rectReads = 0;
  const cleanups: (() => void)[] = [];

  const flush = () => {
    time += 1000;
    for (const frame of frames.splice(0)) frame(time);
  };
  const settle = () => {
    while (frames.length > 0) flush();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    frames = [];
    rectReads = 0;
    document.body.innerHTML = '<div data-anchor="card"></div>';
    vi.spyOn(document.querySelector("div")!, "getBoundingClientRect").mockImplementation(() => {
      rectReads += 1;
      return DOMRect.fromRect({ x: 0, y: 0, width: 100, height: 100 });
    });
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setup(acceptPeer: PeerFilter<Context>) {
    const room = createInMemoryRoom();
    const join = (clientId: string, page: string): PresenceClient<Context> => {
      const client = createPresenceClient({
        transport: room.join(),
        clientId,
        context: { page },
        parseContext,
        publishIntervalMs: 1,
      });
      cleanups.push(() => client.dispose());
      return client;
    };
    const local = join("local", "a");
    const point = (client: PresenceClient<Context>, u: number) => {
      client.setLocalCursor({ anchors: [{ id: "card", u, v: 0 }] });
      vi.advanceTimersByTime(5);
    };
    const bind = () => {
      const binding = createDomBinding(local, {
        resolution: { acceptPeer },
        environment: {
          raf: (frame) => frames.push(frame),
          caf: () => {
            frames = [];
          },
        },
      });
      cleanups.push(() => binding.dispose());
      return binding;
    };
    return { local, join, point, bind };
  }

  const ids = (binding: DomBinding<Context>) => binding.getSnapshot().map((cursor) => cursor.clientId);

  it("costs no frame and no layout read while every peer is left out", () => {
    const { join, point, bind } = setup(samePage);
    const binding = bind();
    const other = join("other", "b");
    for (let step = 0; step < 10; step++) point(other, step / 10);
    expect(frames).toHaveLength(0);
    expect(rectReads).toBe(0);
    expect(ids(binding)).toEqual([]);
  });

  it("runs no pass for a left-out peer that moves beside an accepted one", () => {
    const { join, point, bind } = setup(samePage);
    const binding = bind();
    point(join("same", "a"), 0.5);
    const other = join("other", "b");
    point(other, 0.1);
    // each client answers a new peer after a random delay of up to 500 ms
    vi.advanceTimersByTime(600);
    settle();
    const before = binding.getSnapshot();
    expect(ids(binding)).toEqual(["same"]);

    point(other, 0.9);
    expect(frames).toHaveLength(0);
    expect(binding.getSnapshot()).toBe(before);
  });

  it("follows the local context and the context of a peer", () => {
    const { local, join, point, bind } = setup(samePage);
    const binding = bind();
    const other = join("other", "b");
    point(other, 0.5);

    local.setContext({ page: "b" });
    settle();
    expect(ids(binding)).toEqual(["other"]);

    other.setContext({ page: "c" });
    vi.advanceTimersByTime(5);
    settle();
    expect(ids(binding)).toEqual([]);
  });

  it("reads outside state again on invalidate", () => {
    let show = false;
    const { join, point, bind } = setup(() => show);
    const binding = bind();
    point(join("other", "a"), 0.5);
    expect(ids(binding)).toEqual([]);

    show = true;
    binding.invalidate();
    settle();
    expect(ids(binding)).toEqual(["other"]);
  });

  it("places a peer that comes back at its new position without a slide", () => {
    const { join, point, bind } = setup(samePage);
    const binding = bind();
    const other = join("other", "a");
    point(other, 0);
    settle();
    other.setContext({ page: "b" });
    vi.advanceTimersByTime(5);
    settle();
    other.setContext({ page: "a" });
    point(other, 1);
    flush();
    expect(binding.getSnapshot()[0]?.x).toBe(100);
  });

  it("leaves a peer out when the filter throws, at creation and later, and keeps the others", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { join, point, bind } = setup((peer) => {
      if (peer.clientId.startsWith("bad")) throw new Error("no page");
      return true;
    });
    point(join("bad-1", "a"), 0.5);
    const binding = bind();
    point(join("good", "a"), 0.5);
    point(join("bad-2", "a"), 0.5);
    settle();
    expect(ids(binding)).toEqual(["good"]);
  });

  it("still reports an accepted peer that goes idle", () => {
    const { join, point, bind } = setup(samePage);
    const binding = bind();
    point(join("same", "a"), 0.5);
    settle();
    expect(binding.getSnapshot()[0]?.idle).toBe(false);
    vi.advanceTimersByTime(30_000);
    settle();
    expect(binding.getSnapshot()[0]?.idle).toBe(true);
  });

  it("keeps a left-out peer in the presence list of the client", () => {
    const { local, join, point, bind } = setup(samePage);
    bind();
    point(join("other", "b"), 0.5);
    expect(local.getRemotePresence().map((peer) => peer.clientId)).toEqual(["other"]);
  });
});
