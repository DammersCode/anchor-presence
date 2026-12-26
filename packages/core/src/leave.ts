import { jsonCodec } from "./codec.js";
import type { PresenceCodec } from "./codec.js";
import { validatePresence } from "./validate.js";

/**
 * Builds the leave message of a client that is gone, for example after its connection closed.
 * Receivers ignore it when the client already sent something newer over another connection.
 * @param lastMessage The last message of this client that you forwarded.
 * @param codec The codec of `lastMessage`. Default `jsonCodec`.
 * @returns The encoded leave message, or `null` when `lastMessage` is not valid or already a leave message.
 */
export function createLeaveMessage(
  lastMessage: Uint8Array,
  codec: PresenceCodec = jsonCodec,
): Uint8Array | null {
  const last = validatePresence(codec.decode(lastMessage));
  if (last === null || last.leave === true) return null;
  const { version, clientId, session, sequence } = last;
  return codec.encode({ version, clientId, session, sequence: sequence + 1, cursor: null, leave: true });
}
