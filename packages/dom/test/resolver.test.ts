import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PresenceMessage, Interpolator, InterpolatorFactory } from "@dammers/anchor-presence-core";
import { noneInterpolator } from "@dammers/anchor-presence-core";
import { createAnchorRegistry } from "../src/registry";
import type { AnchorRegistry } from "../src/registry";
import { defaultVisibilityPolicy, RemoteResolver, resolveGeometry } from "../src/resolver";
import { readClientRect } from "../src/occlusion";
import type { Rect, ViewportSize } from "../src/geometry";
import type { SchedulerReadState } from "../src/scheduler";

function presence(overrides: Partial<PresenceMessage> = {}): PresenceMessage {
  return {
    version: 1,
    clientId: "remote-1",
    session: "s",
    sequence: 1,
    cursor: { anchors: [{ id: "a", u: 0.5, v: 0.5 }] },
    ...overrides,
  };
}

function readState(rects: Map<Element, Rect>, viewportSize?: ViewportSize): SchedulerReadState {
  return {
    getRect: (el) => rects.get(el),
    getClientRect: (el) => readClientRect(el, rects.get(el)!),
    getStyle: (el) => getComputedStyle(el),
    viewportSize: viewportSize ?? { width: 1000, height: 800 },
  };
}

function restoreElementFromPoint(target: object, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor === undefined) delete (target as { elementFromPoint?: unknown }).elementFromPoint;
  else Object.defineProperty(target, "elementFromPoint", descriptor);
}

function firstThenFactory(first: InterpolatorFactory, rest: InterpolatorFactory): InterpolatorFactory {
  let calls = 0;
  return () => (calls++ === 0 ? first() : rest());
}

describe("resolveGeometry (spec §10)", () => {
  let registry: AnchorRegistry;

  beforeEach(() => {
    document.body.replaceChildren();
    registry = createAnchorRegistry();
  });

  it("resolves via the first connected, measurable anchor in the chain (tier: anchor)", () => {
    const first = document.createElement("div");
    const second = document.createElement("div");
    document.body.append(first, second);
    registry.register("first", first);
    registry.register("second", second);

    const rects = new Map<Element, Rect>([
      [first, { left: 100, top: 200, width: 0, height: 0 }], // zero-size: not measurable
      [second, { left: 10, top: 20, width: 100, height: 50 }],
    ]);

    const p = presence({
      cursor: {
        anchors: [
          { id: "first", u: 0.5, v: 0.5 },
          { id: "second", u: 0.25, v: 0.5 },
        ],
      },
    });

    const result = resolveGeometry(p, registry, readState(rects));
    expect(result.tier).toBe("anchor");
    expect(result.anchorId).toBe("second");
    expect(result.x).toBeCloseTo(10 + 100 * 0.25);
    expect(result.y).toBeCloseTo(20 + 50 * 0.5);
  });

  it("falls back to viewport tier when no anchor resolves", () => {
    const p = presence({
      cursor: {
        anchors: [{ id: "missing", u: 0.5, v: 0.5 }],
        viewport: { u: 0.25, v: 0.75 },
      },
    });

    const result = resolveGeometry(p, registry, readState(new Map()));
    expect(result.tier).toBe("viewport");
    expect(result.anchorId).toBeNull();
    expect(result.pointVisible).toBe(true);
    expect(result.x).toBeCloseTo(250);
    expect(result.y).toBeCloseTo(600);
  });

  it("falls back to hidden tier when nothing resolves", () => {
    const p = presence({ cursor: { anchors: [{ id: "missing", u: 0.5, v: 0.5 }] } });
    const result = resolveGeometry(p, registry, readState(new Map()));
    expect(result.tier).toBe("hidden");
    expect(result.anchorId).toBeNull();
    expect(result.pointVisible).toBe(false);
  });

  it("hidden tier when cursor is null", () => {
    const p = presence({ cursor: null });
    const result = resolveGeometry(p, registry, readState(new Map()));
    expect(result.tier).toBe("hidden");
    expect(result.pointVisible).toBe(false);
  });

  it("skips unmounted (not connected) anchors", () => {
    const el = document.createElement("div"); // never appended -> not connected
    registry.register("a", el);
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const p = presence({ cursor: { anchors: [{ id: "a", u: 0.5, v: 0.5 }] } });
    const result = resolveGeometry(p, registry, readState(rects));
    expect(result.tier).toBe("hidden");
  });
});

describe("defaultVisibilityPolicy (spec §10.1)", () => {
  it("shows on anchor and viewport tiers, hides on hidden", () => {
    const p = presence();
    expect(
      defaultVisibilityPolicy({
        presence: p,
        resolution: { tier: "anchor", anchorId: "a", pointVisible: false, exact: true },
      }),
    ).toBe("show");
    expect(
      defaultVisibilityPolicy({
        presence: p,
        resolution: { tier: "viewport", anchorId: null, pointVisible: true, exact: false },
      }),
    ).toBe("show");
    expect(
      defaultVisibilityPolicy({
        presence: p,
        resolution: { tier: "hidden", anchorId: null, pointVisible: false, exact: false },
      }),
    ).toBe("hide");
  });
});

describe("RemoteResolver (spec §10 + §13)", () => {
  let registry: AnchorRegistry;
  let el: HTMLDivElement;

  beforeEach(() => {
    registry = createAnchorRegistry();
    el = document.createElement("div");
    document.body.append(el);
    registry.register("a", el);
  });

  function spyInterpolator(): {
    factory: InterpolatorFactory;
    instance: Interpolator;
    targetSpy: ReturnType<typeof vi.fn>;
    shiftSpy: ReturnType<typeof vi.fn>;
    resetSpy: ReturnType<typeof vi.fn>;
  } {
    const targetSpy = vi.fn();
    const shiftSpy = vi.fn();
    const resetSpy = vi.fn();
    let x = 0;
    let y = 0;
    const instance: Interpolator = {
      target: (nx, ny, ts) => {
        x = nx;
        y = ny;
        targetSpy(nx, ny, ts);
      },
      shift: (dx, dy) => {
        x += dx;
        y += dy;
        shiftSpy(dx, dy);
      },
      sample: () => ({ x, y, settled: true }),
      reset: () => {
        resetSpy();
      },
    };
    return { factory: () => instance, instance, targetSpy, shiftSpy, resetSpy };
  }

  it("calls target() for a brand-new clientId (first sighting)", () => {
    const { factory, targetSpy } = spyInterpolator();
    const resolver = new RemoteResolver({ registry, interpolatorFactory: factory });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);

    resolver.resolveAll([presence()], readState(rects), 0);

    expect(targetSpy).toHaveBeenCalledTimes(1);
  });

  it("calls target() when the clientId has new network data", () => {
    const { factory, targetSpy } = spyInterpolator();
    const resolver = new RemoteResolver({ registry, interpolatorFactory: factory });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const state = readState(rects);

    resolver.resolveAll([presence()], state, 0);
    targetSpy.mockClear();

    resolver.resolveAll(
      [presence({ sequence: 2, cursor: { anchors: [{ id: "a", u: 0.6, v: 0.6 }] } })],
      state,
      16,
    );

    expect(targetSpy).toHaveBeenCalledTimes(1);
  });

  it("calls shift() when position changes from a local-only invalidation (no network update)", () => {
    const { factory, targetSpy, shiftSpy } = spyInterpolator();
    const resolver = new RemoteResolver({ registry, interpolatorFactory: factory });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const state = readState(rects);
    const p = presence();

    resolver.resolveAll([p], state, 0);
    targetSpy.mockClear();

    // local layout change moves the anchor; same presence object, so no network update
    rects.set(el, { left: 50, top: 0, width: 100, height: 100 });
    resolver.resolveAll([p], state, 16);

    expect(targetSpy).not.toHaveBeenCalled();
    expect(shiftSpy).toHaveBeenCalledTimes(1);
    expect(shiftSpy).toHaveBeenCalledWith(50, 0);
  });

  it("does not call shift() when the resolved position is unchanged", () => {
    const { factory, shiftSpy } = spyInterpolator();
    const resolver = new RemoteResolver({ registry, interpolatorFactory: factory });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const state = readState(rects);
    const p = presence();

    resolver.resolveAll([p], state, 0);
    resolver.resolveAll([p], state, 16);

    expect(shiftSpy).not.toHaveBeenCalled();
  });

  it("K12: a cursor re-entering after a cursor:null period snaps to the new position, not sliding in from (0,0)", () => {
    const resolver = new RemoteResolver({ registry }); // default factory: linearInterpolator(80)
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const state = readState(rects);

    resolver.resolveAll([presence()], state, 0); // (50, 50)

    const absent = presence({ cursor: null, sequence: 2 });
    const gone = resolver.resolveAll([absent], state, 16);
    expect(gone.cursors[0]?.visible).toBe(false);
    resolver.resolveAll([absent], state, 200); // long enough for any ease toward (0,0) to settle

    const back = resolver.resolveAll(
      [presence({ sequence: 3, cursor: { anchors: [{ id: "a", u: 0.9, v: 0.9 }] } })],
      state,
      216,
    );
    expect(back.cursors[0]?.visible).toBe(true);
    expect(back.cursors[0]?.x).toBe(90);
    expect(back.cursors[0]?.y).toBe(90);
  });

  it("K12: calls reset() instead of target() while the cursor is absent (cursor:null)", () => {
    const { factory, targetSpy, resetSpy } = spyInterpolator();
    const resolver = new RemoteResolver({ registry, interpolatorFactory: factory });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const state = readState(rects);

    resolver.resolveAll([presence()], state, 0);
    targetSpy.mockClear();
    resetSpy.mockClear();

    resolver.resolveAll([presence({ cursor: null, sequence: 2 })], state, 16);

    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(targetSpy).not.toHaveBeenCalled();
  });

  it("K12: pushes target (snaps) when a cursor becomes resolvable after being hidden, with unchanged presence", () => {
    const { factory, targetSpy, shiftSpy } = spyInterpolator();
    const resolver = new RemoteResolver({ registry, interpolatorFactory: factory });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 0, height: 0 }]]); // zero-size: not measurable
    const state = readState(rects);
    const p = presence();

    resolver.resolveAll([p], state, 0); // hidden tier
    targetSpy.mockClear();
    shiftSpy.mockClear();

    rects.set(el, { left: 0, top: 0, width: 100, height: 100 }); // anchor becomes measurable, same presence object
    resolver.resolveAll([p], state, 16);

    expect(targetSpy).toHaveBeenCalledTimes(1);
    expect(shiftSpy).not.toHaveBeenCalled();
  });

  it("applies a policy override", () => {
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const resolver = new RemoteResolver({
      registry,
      visibilityPolicy: () => "hide",
    });

    const { cursors } = resolver.resolveAll([presence()], readState(rects), 0);
    expect(cursors[0]?.visible).toBe(false);
  });

  it("surfaces clipping visibility to the resolved cursor and policy", () => {
    const clip = document.createElement("div");
    clip.style.overflow = "hidden";
    clip.append(el);
    document.body.append(clip);
    const rects = new Map<Element, Rect>([
      [el, { left: 80, top: 90, width: 40, height: 40 }],
      [clip, { left: 0, top: 0, width: 100, height: 100 }],
    ]);
    const policy = vi.fn(() => "show" as const);
    const resolver = new RemoteResolver({ registry, visibilityPolicy: policy });

    const { cursors } = resolver.resolveAll([presence()], readState(rects), 0);

    expect(cursors[0]?.pointVisible).toBe(false);
    expect(policy).toHaveBeenCalledWith(
      expect.objectContaining({
        resolution: { tier: "anchor", anchorId: "a", pointVisible: false, exact: true },
      }),
    );
  });

  it("uses hit testing when enabled", () => {
    const overlay = document.createElement("div");
    document.body.append(overlay);
    const original = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => overlay });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const resolver = new RemoteResolver({ registry, hitTest: true });

    const { cursors } = resolver.resolveAll([presence()], readState(rects), 0);

    restoreElementFromPoint(document, original);
    expect(cursors[0]?.pointVisible).toBe(false);
  });

  it("descends nested open shadow roots for hit testing", () => {
    const outerHost = document.createElement("div");
    document.body.append(outerHost);
    const outerRoot = outerHost.attachShadow({ mode: "open" });
    const innerHost = document.createElement("div");
    outerRoot.append(innerHost);
    const innerRoot = innerHost.attachShadow({ mode: "open" });
    innerRoot.append(el);
    const documentHit = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    const outerHit = Object.getOwnPropertyDescriptor(outerRoot, "elementFromPoint");
    const innerHit = Object.getOwnPropertyDescriptor(innerRoot, "elementFromPoint");
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => outerHost });
    Object.defineProperty(outerRoot, "elementFromPoint", { configurable: true, value: () => innerHost });
    Object.defineProperty(innerRoot, "elementFromPoint", { configurable: true, value: () => el });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const resolver = new RemoteResolver({ registry, hitTest: true });

    const { cursors } = resolver.resolveAll([presence()], readState(rects), 0);

    restoreElementFromPoint(document, documentHit);
    restoreElementFromPoint(outerRoot, outerHit);
    restoreElementFromPoint(innerRoot, innerHit);
    expect(cursors[0]?.pointVisible).toBe(true);
  });

  it("produces a fresh snapshot array each call, and does not mutate previous results (immutability)", () => {
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    // interpolator: none -> sample() always reflects the latest target immediately, making motion easy to assert
    const resolver = new RemoteResolver({ registry, interpolatorFactory: () => noneInterpolator() });
    const state = readState(rects);

    const first = resolver.resolveAll([presence()], state, 0);
    const firstCursor = first.cursors[0];
    const firstCursorSnapshotX = firstCursor?.x;

    const second = resolver.resolveAll(
      [presence({ sequence: 2, cursor: { anchors: [{ id: "a", u: 0.9, v: 0.9 }] } })],
      state,
      16,
    );

    expect(second.cursors).not.toBe(first.cursors);
    expect(second.cursors[0]?.x).toBeCloseTo(90);
    // the earlier result object must not have been mutated by the later call
    expect(firstCursor?.x).toBe(firstCursorSnapshotX);
    expect(firstCursor?.x).not.toBe(second.cursors[0]?.x);
  });

  it("prunes interpolator state for clientIds no longer present", () => {
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const resolver = new RemoteResolver({ registry });
    const state = readState(rects);

    resolver.resolveAll([presence()], state, 0);
    const { cursors } = resolver.resolveAll([], state, 16);
    expect(cursors).toHaveLength(0);
  });

  it("drops the interpolator of a removed clientId, so a returning peer gets a new one", () => {
    const factory = vi.fn<InterpolatorFactory>(spyInterpolator().factory);
    const resolver = new RemoteResolver({ registry, interpolatorFactory: factory });
    const state = readState(new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]));

    resolver.resolveAll([presence()], state, 0);
    resolver.resolveAll([], state, 16);
    resolver.resolveAll([presence()], state, 32);

    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("carries context and user through to the resolved output", () => {
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const resolver = new RemoteResolver({ registry });
    const p = presence({ context: { route: "/settings" }, user: { name: "Ada" } });

    const { cursors } = resolver.resolveAll([p], readState(rects), 0);
    expect(cursors[0]?.context).toEqual({ route: "/settings" });
    expect(cursors[0]?.user).toEqual({ name: "Ada" });
  });

  describe("exact", () => {
    const chain = (...ids: string[]) => ({ anchors: ids.map((id) => ({ id, u: 0.5, v: 0.5 })) });
    const seen: boolean[] = [];

    function setup() {
      const child = document.createElement("div");
      const parent = document.createElement("div");
      document.body.append(parent);
      parent.append(child);
      registry.register("child", child);
      registry.register("parent", parent);
      const box = { left: 0, top: 0, width: 100, height: 100 };
      const rects = new Map<Element, Rect>([
        [child, box],
        [parent, box],
      ]);
      seen.length = 0;
      const resolver = new RemoteResolver({
        registry,
        visibilityPolicy: ({ resolution }) => {
          seen.push(resolution.exact);
          return "show";
        },
      });
      return { child, rects, resolver };
    }

    it("is true for the first anchor only, and the policy sees the same value for each peer", () => {
      const { rects, resolver } = setup();
      const { cursors } = resolver.resolveAll(
        [
          presence({ clientId: "first", cursor: chain("child", "parent") }),
          presence({ clientId: "fallback", cursor: chain("missing", "parent") }),
          presence({ clientId: "viewport", cursor: { ...chain("missing"), viewport: { u: 0, v: 0 } } }),
          presence({ clientId: "none", cursor: null }),
        ],
        readState(rects),
        0,
      );
      expect(cursors.map((cursor) => cursor.exact)).toEqual([true, false, false, false]);
      expect(seen).toEqual([true, false, false, false]);
    });

    it("turns true when a zero-size first anchor gets a size, without a new message", () => {
      const { child, rects, resolver } = setup();
      const p = presence({ cursor: chain("child", "parent") });
      rects.set(child, { left: 0, top: 0, width: 0, height: 0 });
      expect(resolver.resolveAll([p], readState(rects), 0).cursors[0]?.exact).toBe(false);
      rects.set(child, { left: 0, top: 0, width: 100, height: 100 });
      expect(resolver.resolveAll([p], readState(rects), 16).cursors[0]?.exact).toBe(true);
    });

    it("changes when the sender moves from a missing child to the parent at the same point", () => {
      const { rects, resolver } = setup();
      const before = resolver.resolveAll(
        [presence({ cursor: chain("missing", "parent") })],
        readState(rects),
        0,
      );
      const after = resolver.resolveAll(
        [presence({ cursor: chain("parent"), sequence: 2 })],
        readState(rects),
        0,
      );
      expect(before.cursors[0]).toMatchObject({ anchorId: "parent", x: 50, y: 50, exact: false });
      expect(after.cursors[0]).toMatchObject({ anchorId: "parent", x: 50, y: 50, exact: true });
    });
  });

  it("never changes a list that an earlier pass returned", () => {
    const anchor = document.createElement("div");
    document.body.append(anchor);
    registry.register("a", anchor);
    const state = readState(new Map([[anchor, { left: 0, top: 0, width: 100, height: 100 }]]));
    const resolver = new RemoteResolver({ registry });
    const at = (sequence: number, clientId: string) => [presence({ clientId, sequence })];
    const first = resolver.resolveAll(at(1, "one"), state, 0).cursors;
    resolver.resolveAll(at(2, "two"), state, 16);
    resolver.resolveAll(at(3, "three"), state, 32);
    expect(first.map((cursor) => cursor.clientId)).toEqual(["one"]);
  });

  it("R-7: unchanged input keeps cursor and list identity across resolveAll calls (spec §14.1)", () => {
    const { factory } = spyInterpolator();
    const resolver = new RemoteResolver({ registry, interpolatorFactory: factory });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const state = readState(rects);
    const p = presence();

    const first = resolver.resolveAll([p], state, 0);
    const second = resolver.resolveAll([p], state, 16);

    expect(second.cursors).toBe(first.cursors);
    expect(second.cursors[0]).toBe(first.cursors[0]);
  });

  it("R-7: an empty list keeps its identity too", () => {
    const resolver = new RemoteResolver({ registry });
    const state = readState(new Map());

    const first = resolver.resolveAll([], state, 0);
    const second = resolver.resolveAll([], state, 16);

    expect(second.cursors).toBe(first.cursors);
  });

  it("R-7: a changed value produces a new list and a new instance, while unchanged cursors keep identity", () => {
    const elB = document.createElement("div");
    document.body.append(elB);
    registry.register("b", elB);

    const { factory } = spyInterpolator();
    const factoryB = spyInterpolator().factory;
    const perClientFactory = firstThenFactory(factory, factoryB);
    const resolver = new RemoteResolver({ registry, interpolatorFactory: perClientFactory });

    const rects = new Map<Element, Rect>([
      [el, { left: 0, top: 0, width: 100, height: 100 }],
      [elB, { left: 200, top: 0, width: 100, height: 100 }],
    ]);
    const state = readState(rects);
    const p1 = presence();
    const p2 = presence({ clientId: "remote-2", cursor: { anchors: [{ id: "b", u: 0.5, v: 0.5 }] } });

    const first = resolver.resolveAll([p1, p2], state, 0);
    rects.set(elB, { left: 300, top: 0, width: 100, height: 100 });
    const second = resolver.resolveAll([p1, p2], state, 16);

    expect(second.cursors).not.toBe(first.cursors);
    expect(second.cursors[0]).toBe(first.cursors[0]);
    expect(second.cursors[1]).not.toBe(first.cursors[1]);
    expect(second.cursors[1]?.x).toBeCloseTo(350);
  });

  it("carries the idle flag from the isIdle lookup onto the resolved cursor", () => {
    const { factory } = spyInterpolator();
    const resolver = new RemoteResolver({ registry, interpolatorFactory: factory });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const state = readState(rects);
    const p = presence();

    const notIdle = resolver.resolveAll([p], state, 0, () => false);
    expect(notIdle.cursors[0]?.idle).toBe(false);

    const idle = resolver.resolveAll([p], state, 16, () => true);
    expect(idle.cursors[0]?.idle).toBe(true);
  });

  it("carries the pointer type of the presence and re-resolves when it changes alone", () => {
    const resolver = new RemoteResolver({ registry });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const state = readState(rects);

    const none = resolver.resolveAll([presence()], state, 0);
    expect(none.cursors[0]).not.toHaveProperty("pointerType");

    const touch = resolver.resolveAll([presence({ pointer: { type: "touch" } })], state, 16);
    expect(touch.cursors[0]?.pointerType).toBe("touch");
    expect(touch.cursors[0]).not.toBe(none.cursors[0]);

    const pen = resolver.resolveAll([presence({ pointer: { type: "pen" } })], state, 32);
    expect(pen.cursors[0]?.pointerType).toBe("pen");
  });

  it("defaults to not idle when no isIdle lookup is given", () => {
    const resolver = new RemoteResolver({ registry });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);

    const result = resolver.resolveAll([presence()], readState(rects), 0);

    expect(result.cursors[0]?.idle).toBe(false);
  });

  it("keeps cursor identity across calls when idle does not change", () => {
    const { factory } = spyInterpolator();
    const resolver = new RemoteResolver({ registry, interpolatorFactory: factory });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const state = readState(rects);
    const p = presence();

    const first = resolver.resolveAll([p], state, 0, () => true);
    const second = resolver.resolveAll([p], state, 16, () => true);

    expect(second.cursors[0]).toBe(first.cursors[0]);
  });

  it("produces a new cursor instance when only idle changes", () => {
    const { factory } = spyInterpolator();
    const resolver = new RemoteResolver({ registry, interpolatorFactory: factory });
    const rects = new Map<Element, Rect>([[el, { left: 0, top: 0, width: 100, height: 100 }]]);
    const state = readState(rects);
    const p = presence();

    const first = resolver.resolveAll([p], state, 0, () => false);
    const second = resolver.resolveAll([p], state, 16, () => true);

    expect(second.cursors[0]).not.toBe(first.cursors[0]);
    expect(second.cursors[0]?.idle).toBe(true);
  });
});
