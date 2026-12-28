import type { D20Value } from "../types/tracker.js";

/**
 * How a player's streak announcement reaches exactly one GM client.
 *
 * A player can't post the announcement: a card whispered to the GMs would still be shown to its author.
 * A socket message reaches every other client, and the active GM may be signed in from several (two tabs,
 * two browsers), which can't tell each other apart. So the player's client picks one:
 *
 * 1. The player's client sends a {@link StreakRequest}.
 * 2. Every client that could post it answers with a {@link StreakOffer} that carries its client id.
 * 3. The player's client accepts the first offer with a {@link StreakAccept} naming that client.
 * 4. The named client posts the announcement; the others drop the request.
 */

/** A player's client asks for its user's streak to be announced. */
export interface StreakRequest {
  type: "streak-request";
  /** Identifies this request in the offers and the acceptance that follow. */
  requestId: string;
  /** The player who is on the streak; must be the user who sent the request. */
  userId: string;
  /** The streak's rolls, oldest first. */
  numbers: D20Value[];
  /** Whether to whisper the announcement to the GMs instead of posting it publicly. */
  whisper: boolean;
}

/** A GM client offers to post the announcement of a request. */
export interface StreakOffer {
  type: "streak-offer";
  requestId: string;
  /** The offering client. */
  clientId: string;
}

/** The requesting client names the one client that posts the announcement. */
export interface StreakAccept {
  type: "streak-accept";
  requestId: string;
  /** The client whose offer was accepted. */
  clientId: string;
}

export type StreakMessage = StreakRequest | StreakOffer | StreakAccept;

/** The streak a client asks to have announced. */
export type StreakAnnouncementData = Pick<StreakRequest, "userId" | "numbers" | "whisper">;

/** What a client knows about a socket message's sender and about itself when the message arrives. */
export interface RelayContext {
  /** The user whose client sent the message, as reported by the server. */
  senderId: string;
  /** Whether that user is a GM. */
  senderIsGM: boolean;
  /** Whether this client may post announcements for players: it is a client of the active GM. */
  canPost: boolean;
}

/** Longest id accepted from another client. */
const MAX_ID_LENGTH = 64;

/**
 * How many unanswered requests a client remembers. A request is settled within a few socket messages, so
 * the oldest ones beyond this are requests nobody will answer any more.
 */
const MAX_OPEN_REQUESTS = 20;

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

/** A socket message of this protocol, or `null` for anything else (including the 3.0.0 `streak` message). */
export function parseStreakMessage(data: unknown): StreakMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const m = data as Record<string, unknown>;
  if (!isId(m.requestId)) return null;
  switch (m.type) {
    case "streak-request": {
      const { userId, numbers, whisper } = m;
      if (!isId(userId) || typeof whisper !== "boolean" || !Array.isArray(numbers)) return null;
      if (!numbers.every((n): n is number => Number.isInteger(n) && n >= 1 && n <= 20)) return null;
      return { type: "streak-request", requestId: m.requestId, userId, numbers, whisper };
    }
    case "streak-offer":
    case "streak-accept":
      return isId(m.clientId) ? { type: m.type, requestId: m.requestId, clientId: m.clientId } : null;
    default:
      return null;
  }
}

/** Forget the oldest entries of a map or set beyond `limit`. Both iterate in insertion order. */
function trim(open: Map<string, unknown> | Set<string>, limit: number): void {
  for (const key of open.keys()) {
    if (open.size <= limit) return;
    open.delete(key);
  }
}

/** One client's part in the protocol, on both sides: it requests as a player's client and offers as a GM's. */
export class StreakRelay {
  readonly #clientId: string;
  readonly #send: (message: StreakMessage) => void;
  #requestCount = 0;
  /** Requests of this client that no client has been chosen for yet. */
  readonly #pending = new Set<string>();
  /** Requests this client offered to post, with the user who sent each. */
  readonly #offered = new Map<string, { request: StreakRequest; senderId: string }>();

  /**
   * @param clientId This client's id.
   * @param send Sends a message to every other client.
   */
  constructor(clientId: string, send: (message: StreakMessage) => void) {
    this.#clientId = clientId;
    this.#send = send;
  }

  /** Ask for a streak of this client's user to be announced. */
  request(streak: StreakAnnouncementData): void {
    const requestId = `${this.#clientId}-${String(++this.#requestCount)}`;
    this.#pending.add(requestId);
    trim(this.#pending, MAX_OPEN_REQUESTS);
    this.#send({ type: "streak-request", requestId, ...streak });
  }

  /**
   * Handle a socket message from another client.
   * @returns The request whose announcement this client must post now, or `null`.
   */
  receive(data: unknown, context: RelayContext): StreakRequest | null {
    const message = parseStreakMessage(data);
    if (!message) return null;
    switch (message.type) {
      case "streak-request":
        // A user can only ask for their own streak
        if (!context.canPost || message.userId !== context.senderId) return null;
        this.#offered.set(message.requestId, { request: message, senderId: context.senderId });
        trim(this.#offered, MAX_OPEN_REQUESTS);
        this.#send({ type: "streak-offer", requestId: message.requestId, clientId: this.#clientId });
        return null;
      case "streak-offer":
        // The first offer wins; the request is no longer pending for the ones after it
        if (!context.senderIsGM || !this.#pending.delete(message.requestId)) return null;
        this.#send({ type: "streak-accept", requestId: message.requestId, clientId: message.clientId });
        return null;
      case "streak-accept": {
        const offered = this.#offered.get(message.requestId);
        // Only the client that made the request can settle it
        if (offered?.senderId !== context.senderId) return null;
        this.#offered.delete(message.requestId);
        return message.clientId === this.#clientId ? offered.request : null;
      }
    }
  }
}
