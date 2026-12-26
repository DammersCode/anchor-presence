import type { PresenceClient, PresenceMessage, RemotePresence } from "@dammers/anchor-presence-core";
import { reportListenerError } from "@dammers/anchor-presence-core";
import type { PeerFilter } from "./binding.js";

function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** Holds the accepted peers of one client between two refreshes. */
export function createPeerFilter<TContext, TUser, TEvents extends object>(
  client: PresenceClient<TContext, TUser, TEvents>,
  acceptPeer: PeerFilter<TContext, TUser>,
) {
  let presences: readonly RemotePresence<TContext, TUser>[] = [];
  let messages: readonly PresenceMessage<TContext, TUser>[] = [];

  function isAccepted(presence: RemotePresence<TContext, TUser>): boolean {
    try {
      return acceptPeer(presence, client.getContext());
    } catch (error) {
      reportListenerError(error);
      return false;
    }
  }

  /** Runs the filter again. Returns whether an accepted peer changed: traffic of the others must not cost a frame. */
  function refresh(): boolean {
    const nextPresences = client.getRemotePresence().filter((presence) => isAccepted(presence));
    const ids = new Set(nextPresences.map((presence) => presence.clientId));
    const nextMessages = client.getRemoteSnapshot().filter((message) => ids.has(message.clientId));
    const changed = !sameItems(nextMessages, messages) || !sameItems(nextPresences, presences);
    presences = nextPresences;
    messages = nextMessages;
    return changed;
  }
  refresh();

  return {
    refresh,
    presences: () => presences,
    messages: () => messages,
    hasActiveCursors: () => messages.some((message) => message.cursor !== null),
  };
}
