/**
 * Which client records a chat message's rolls.
 *
 * A user can be signed in from several clients at once (two tabs, two browsers). `createChatMessage` runs
 * on all of them with the same arguments, so each would read the user's flags, append the roll and write
 * them back, and the roll would be stored once per client. Foundry doesn't tell a hook which client made
 * the request, only which user. `preCreateChatMessage` runs on the creating client alone, though, and the
 * options it receives travel with the operation to every client: the creating client writes its id there.
 */

/** Name of the creation option that carries the creating client's id. */
export const ORIGIN_OPTION = "rollTrackerClient";

/** A random id for this client. It lasts one page load: a reloaded tab is a new client. */
export function createClientId(): string {
  // Not `crypto.randomUUID`: it is missing on the plain-http pages Foundry is often served from
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Write the creating client's id into the options of a creation it is about to request. */
export function markOrigin(options: object, clientId: string): void {
  (options as Record<string, unknown>)[ORIGIN_OPTION] = clientId;
}

/** The creating client's id from the options of a creation, if that client marked it. */
export function readOrigin(options: object): string | undefined {
  const value = (options as Record<string, unknown>)[ORIGIN_OPTION];
  return typeof value === "string" ? value : undefined;
}

/** What decides whether this client records a new chat message's rolls. */
export interface RecorderCheck {
  /** The message's author, whose rolls these are. */
  authorId: string | null | undefined;
  /** The user this client is signed in as. */
  userId: string | null | undefined;
  /** The user whose client created the message (the hook's `userId`). */
  creatorId: string | null | undefined;
  /** The id of the client that created the message (see {@link readOrigin}), if it is known. */
  originClientId: string | undefined;
  /** This client's id. */
  clientId: string;
}

/**
 * Whether this client records a new chat message's rolls. Only a client of the author does, as a user
 * can't edit another user's flags; of the author's clients, the one that created the message.
 *
 * When none of the author's clients can be told to be the creator, every one of them records, as there is
 * no other way to pick one: a message another user created in the author's name, or one whose creating
 * client left no id (created with `noHook`, or by a client that still runs an earlier version).
 */
export function recordsOnThisClient(check: RecorderCheck): boolean {
  const { authorId, userId, creatorId, originClientId, clientId } = check;
  if (!authorId || authorId !== userId) return false;
  if (creatorId !== userId) return true;
  if (originClientId === undefined) return true;
  return originClientId === clientId;
}
