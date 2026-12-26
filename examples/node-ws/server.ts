// Node `ws` on node:http. Same security baseline as the Bun relay example.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { createLeaveMessage } from "@dammers/anchor-presence-core";
import { WebSocketServer, type WebSocket } from "ws";
import {
  allowedOriginsFromEnv,
  limitFromEnv,
  messageByteLength,
  originAllowed,
  RateLimiter,
  INVALID_ROOM_CODE,
  newConnectionId,
  parseRoom,
  parseToken,
  slowPeerAction,
  safeAuthCheck,
  bindIdentity,
  UNBINDABLE_FRAME_CLOSE,
  type AuthIdentity,
  tokenAuthCheck,
  type AuthCheck,
} from "../_shared/relay-guard.ts";

export type NodeWsRelayOptions = {
  maxMessageBytes?: number;
  rateCapacity?: number;
  rateRefillPerSecond?: number;
  maxRoomSockets?: number;
  maxSockets?: number;
  /** Seconds a socket may leave a ping unanswered. The relay pings every half of it and terminates silent sockets. */
  idleTimeoutSeconds?: number;
  slowPeerSoftBytes?: number;
  slowPeerHardBytes?: number;
  slowPeerResumeBytes?: number;
  allowedOrigins?: Set<string>;
  /** Auth hook. Default: the `RELAY_AUTH_TOKEN` check, which admits everyone when the variable is unset. */
  authCheck?: AuthCheck;
};

type SocketState = {
  room: string;
  identity: AuthIdentity | undefined;
  connectionId: string;
  rateLimiter: RateLimiter;
  skipped: boolean;
  alive: boolean;
  socket: Duplex;
  lastMessage: Uint8Array | undefined;
};

const SLOW_PEER_CODE = 4003;
const REFUSED_LINGER_MS = 1000;
const CLOSE_TIMEOUT_MS = 2000;

/** Creates a relay on Node's `ws` package. Rooms are plain `Set<WebSocket>` maps, closed and swept on disconnect. */
export function createNodeWsRelay(port: number, options: NodeWsRelayOptions = {}) {
  const maxMessageBytes = options.maxMessageBytes ?? limitFromEnv(process.env.MAX_MESSAGE_BYTES, 32 * 1024);
  const rateCapacity = options.rateCapacity ?? limitFromEnv(process.env.RATE_CAPACITY, 80);
  const rateRefillPerSecond =
    options.rateRefillPerSecond ?? limitFromEnv(process.env.RATE_REFILL_PER_SECOND, 40);
  const maxRoomSockets = options.maxRoomSockets ?? limitFromEnv(process.env.RELAY_MAX_ROOM_SOCKETS, 64);
  const maxSockets = options.maxSockets ?? limitFromEnv(process.env.RELAY_MAX_TOTAL_SOCKETS, 10_000);
  const idleTimeoutSeconds =
    options.idleTimeoutSeconds ?? limitFromEnv(process.env.RELAY_IDLE_TIMEOUT_SECONDS, 60);
  const slowPeerSoftBytes =
    options.slowPeerSoftBytes ?? limitFromEnv(process.env.RELAY_SLOW_PEER_SOFT_BYTES, 1024 * 1024);
  const slowPeerHardBytes =
    options.slowPeerHardBytes ?? limitFromEnv(process.env.RELAY_SLOW_PEER_HARD_BYTES, 8 * 1024 * 1024);
  const slowPeerResumeBytes =
    options.slowPeerResumeBytes ?? limitFromEnv(process.env.RELAY_SLOW_PEER_RESUME_BYTES, 512 * 1024);
  const allowedOrigins = options.allowedOrigins ?? allowedOriginsFromEnv(process.env.RELAY_ALLOWED_ORIGINS);
  const authCheck = safeAuthCheck(options.authCheck ?? tokenAuthCheck(process.env.RELAY_AUTH_TOKEN ?? ""));

  const rooms = new Map<string, Set<WebSocket>>();
  // refused sockets are in wss.clients until they close: only admitted ones count against the cap
  const admittedSockets = () => {
    let total = 0;
    for (const sockets of rooms.values()) total += sockets.size;
    return total;
  };
  const state = new WeakMap<WebSocket, SocketState>();

  const httpServer: Server = createServer((_req, res) => {
    res.writeHead(426, { "content-type": "text/plain" }).end("WebSocket relay: upgrade required");
  });
  // A hard ceiling well above maxMessageBytes: ws closes the socket at this limit (can't "drop and
  // keep going" mid-frame), so the real drop-don't-crash size check runs in the message handler below.
  const wss = new WebSocketServer({ noServer: true, maxPayload: Math.max(maxMessageBytes * 4, 1024 * 1024) });

  // accept the upgrade, then close with a code, like the reference relay: a destroyed socket reads as 1006
  const refuse = (req: IncomingMessage, socket: Duplex, head: Buffer, code: number, reason: string) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.close(code, reason);
      // a refused client that ignores the close frame must not hold the socket open
      setTimeout(() => ws.terminate(), REFUSED_LINGER_MS).unref();
    });
  };

  httpServer.on("upgrade", (req, socket, head) => {
    // an async listener that throws is an unhandled rejection and ends the process: any failure refuses the socket
    handleUpgrade(req, socket, head).catch(() => socket.destroy());
  });

  const handleUpgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    // Node removes its own socket error listener before it emits `upgrade`: without this one, a reset during an async hook kills the process
    socket.on("error", () => socket.destroy());
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/") {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    const origin = req.headers.origin ?? "";
    if (!originAllowed(allowedOrigins, origin)) {
      refuse(req, socket, head, 4004, "origin not allowed");
      return;
    }
    const room = parseRoom(url.searchParams.getAll("room"));
    if (room === null) {
      refuse(req, socket, head, INVALID_ROOM_CODE, "invalid room");
      return;
    }
    const headers = Object.fromEntries(
      Object.entries(req.headers).map(([name, value]) => [
        name,
        Array.isArray(value) ? value.join(", ") : value,
      ]),
    );
    const token = parseToken(url.searchParams.getAll("token"));
    const auth = token === null ? false : await authCheck({ token, room, origin, headers });
    if (socket.destroyed) return;
    if (auth === false) {
      refuse(req, socket, head, 4006, "invalid token");
      return;
    }
    if (admittedSockets() >= maxSockets) {
      refuse(req, socket, head, 4002, "server full");
      return;
    }
    const sockets = rooms.get(room);
    if (sockets && sockets.size >= maxRoomSockets) {
      refuse(req, socket, head, 4001, "room full");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, room, auth === true ? undefined : auth, socket);
    });
  };

  // corked sockets flush once per event-loop turn: one write per receiver instead of one per frame
  const corked = new Set<Duplex>();
  const uncorkAll = () => {
    for (const socket of corked) socket.uncork();
    corked.clear();
  };

  wss.on("connection", (ws: WebSocket, room: string, identity: AuthIdentity | undefined, socket: Duplex) => {
    const socketState: SocketState = {
      room,
      identity,
      connectionId: newConnectionId(),
      rateLimiter: new RateLimiter(rateCapacity, rateRefillPerSecond),
      skipped: false,
      alive: true,
      socket,
      lastMessage: undefined,
    };
    state.set(ws, socketState);
    const sockets = rooms.get(room) ?? new Set<WebSocket>();
    sockets.add(ws);
    rooms.set(room, sockets);

    // A frame over ws's own maxPayload ceiling errors instead of closing cleanly; swallow it here.
    ws.on("error", () => {
      ws.terminate();
    });

    ws.on("pong", () => {
      socketState.alive = true;
    });

    ws.on("message", (data, isBinary) => {
      if (!socketState.rateLimiter.tryConsume()) return;
      const message = isBinary ? (data as Buffer) : data.toString();
      if (messageByteLength(message, maxMessageBytes) > maxMessageBytes) return;

      // a verified identity replaces whatever clientId and user the peer claims
      let outgoing: Buffer | string | Uint8Array = data as Buffer;
      let outgoingBinary = isBinary;
      if (socketState.identity !== undefined) {
        const bound = bindIdentity(message, socketState.identity, socketState.connectionId);
        if (bound === null) {
          ws.close(UNBINDABLE_FRAME_CLOSE.code, UNBINDABLE_FRAME_CLOSE.reason);
          return;
        }
        outgoing = bound;
        outgoingBinary = true;
      }

      if (typeof outgoing !== "string") socketState.lastMessage = outgoing;
      broadcast(outgoing, outgoingBinary);
    });

    const broadcast = (outgoing: Buffer | string | Uint8Array, outgoingBinary: boolean) => {
      const peers = rooms.get(room);
      if (!peers) return;
      for (const peer of peers) {
        if (peer === ws || peer.readyState !== peer.OPEN) continue;
        const peerState = state.get(peer);
        if (!peerState) continue;
        const action = slowPeerAction(
          peer.bufferedAmount,
          peerState.skipped,
          slowPeerSoftBytes,
          slowPeerHardBytes,
          slowPeerResumeBytes,
        );
        if (action === "close") {
          peer.close(SLOW_PEER_CODE, "slow peer");
          continue;
        }
        peerState.skipped = action === "skip";
        if (action === "skip") continue;
        if (!corked.has(peerState.socket)) {
          if (corked.size === 0) setImmediate(uncorkAll);
          peerState.socket.cork();
          corked.add(peerState.socket);
        }
        peer.send(outgoing, { binary: outgoingBinary });
      }
    };

    ws.on("close", () => {
      // a crashed client never says goodbye: without this its cursor stays until the stale timeout
      const leave = socketState.lastMessage && createLeaveMessage(socketState.lastMessage);
      if (leave) broadcast(leave, true);
      const sockets2 = rooms.get(room);
      sockets2?.delete(ws);
      if (sockets2?.size === 0) rooms.delete(room);
      state.delete(ws);
    });
  });

  const heartbeat = setInterval(
    () => {
      for (const client of wss.clients) {
        const clientState = state.get(client);
        if (!clientState?.alive) {
          client.terminate();
          continue;
        }
        clientState.alive = false;
        client.ping();
      }
    },
    (idleTimeoutSeconds * 1000) / 2,
  );

  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    httpServer.listen(port, () => {
      const address = httpServer.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      resolve({
        url: `http://localhost:${actualPort}`,
        close: async () => {
          clearInterval(heartbeat);
          for (const client of wss.clients) client.terminate();
          httpServer.closeAllConnections?.();
          let timer: ReturnType<typeof setTimeout> | undefined;
          // a close callback that never fires must not hang close(): never wait longer than the timer
          await Promise.race([
            Promise.all([
              new Promise<void>((done) => wss.close(() => done())),
              new Promise<void>((done) => httpServer.close(() => done())),
            ]),
            new Promise<void>((done) => {
              timer = setTimeout(done, CLOSE_TIMEOUT_MS);
            }),
          ]);
          clearTimeout(timer);
        },
      });
    });
  });
}
