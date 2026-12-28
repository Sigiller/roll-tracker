import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type * as TrackerModule from "../src/tracker/tracker.js";
import { clearGlobals, setGlobal } from "./helpers/globals.js";

/** A user document whose updates resolve after a random delay, like a server round trip. */
class FakeUser {
  flags: Record<string, Record<string, unknown>> = {};
  constructor(
    readonly id: string,
    readonly name: string,
    readonly isGM: boolean
  ) {}
  async update(data: { flags: Record<string, Record<string, unknown>> }): Promise<void> {
    const snapshot = structuredClone(data);
    await new Promise((r) => setTimeout(r, Math.random() * 15));
    for (const [scope, values] of Object.entries(snapshot.flags)) Object.assign((this.flags[scope] ??= {}), values);
  }
  async unsetFlag(scope: string, key: string): Promise<void> {
    await new Promise((r) => setTimeout(r, Math.random() * 5));
    delete this.flags[scope]?.[key];
  }
}

const settings: Record<string, unknown> = {};
const created: { content: string; whisper: string[] }[] = [];
const emitted: unknown[] = [];
const me = new FakeUser("me", "Player", false);
const other = new FakeUser("other", "Other", false);
const gm = new FakeUser("gm", "GM", true);
const users = Object.assign([me, other, gm], { get: (id: string) => [me, other, gm].find((u) => u.id === id), activeGM: gm });

function installGlobals(current: FakeUser): void {
  setGlobal("game", {
    userId: current.id,
    user: current,
    users,
    combat: null,
    system: { id: "dnd4e" },
    settings: { get: (_: string, key: string) => settings[key] },
    i18n: { localize: (k: string) => k, format: (k: string) => k },
    socket: { emit: (_: string, data: unknown) => emitted.push(data) },
  });
  setGlobal("ChatMessage", { implementation: { create: async (data: { content: string; whisper: string[] }) => created.push(data) } });
}

type Tracker = typeof TrackerModule;
const tracker: Tracker = await import("../src/tracker/tracker.js");
const { onCreateChatMessage, onSocketMessage, rollsSettled, clearRolls } = tracker;
// A second copy of the module: another client of the same user, with its own client id and queue
const secondClientPath = "../src/tracker/tracker.js?client=2";
const secondClient = (await import(secondClientPath)) as Tracker;
const thirdClientPath = "../src/tracker/tracker.js?client=3";
const thirdClient = (await import(thirdClientPath)) as Tracker;

let id = 0;
const die = (faces: number, ...results: number[]) => ({ faces, results: results.map((result) => ({ result })) });
function message(rolls: ReturnType<typeof die>[][], options: { author?: FakeUser; blind?: boolean; visible?: boolean } = {}) {
  return {
    id: `m${++id}`,
    isRoll: true,
    author: options.author ?? me,
    blind: options.blind ?? false,
    isContentVisible: options.visible ?? true,
    rolls: rolls.map((dice) => ({ dice })),
    flags: {},
  } as unknown as ChatMessage.Implementation;
}
/**
 * Create a message the way Foundry does: the creating client's pre-creation hook gets the options, then
 * every listed client gets the created message with those options. By default, this client alone.
 */
function create(msg: ChatMessage.Implementation, creator: Tracker = tracker, receivers: Tracker[] = [tracker]): void {
  const options = {};
  creator.onPreCreateChatMessage(options);
  for (const client of receivers) client.onCreateChatMessage(msg, options, game.userId ?? "");
}
const tracked = () => (me.flags["roll-tracker"] ?? {}) as { unsorted?: number[]; sorted?: number[]; combat?: number[]; streak?: { numbers: number[] } };
const d20 = () => 1 + Math.floor(Math.random() * 20);

beforeEach(() => {
  Object.assign(settings, { roll_storage: 50, count_hidden: true, streak_behaviour: "hidden", streak_threshold: 2 });
  me.flags = {};
  created.length = 0;
  emitted.length = 0;
  installGlobals(me);
});
afterEach(() => clearGlobals("game", "ChatMessage"));

describe("recording rolls", () => {
  it("keeps every roll of a burst of simultaneous messages, in order", async () => {
    const values = Array.from({ length: 120 }, d20);
    for (const v of values) create(message([[die(20, v)]]));
    await rollsSettled("me");
    assert.deepEqual(tracked().unsorted, values.slice(-50));
    assert.deepEqual(tracked().sorted, [...values.slice(-50)].sort((a, b) => a - b));
  });

  it("records every target roll of a multi-target attack", async () => {
    create(message([[die(20, 4)], [die(20, 17)], [die(20, 9)]]));
    await rollsSettled("me");
    assert.deepEqual(tracked().unsorted, [4, 17, 9]);
  });

  it("ignores other users' rolls and messages without a d20", async () => {
    onCreateChatMessage(message([[die(20, 11)]], { author: other }), {}, "other");
    create(message([[die(8, 3, 6)]]));
    await rollsSettled("me");
    await rollsSettled("other");
    assert.equal(tracked().unsorted, undefined);
    assert.deepEqual(other.flags, {});
  });

  it("skips a player's blind roll when blind rolls aren't counted", async () => {
    settings.count_hidden = false;
    create(message([[die(20, 11)]], { blind: true, visible: false }));
    await rollsSettled("me");
    assert.equal(tracked().unsorted, undefined);
  });

  it("uses the encounter state at the time of the roll", async () => {
    (game as unknown as { combat: object | null }).combat = { id: "c" };
    create(message([[die(20, 8)]]));
    (game as unknown as { combat: object | null }).combat = null;
    create(message([[die(20, 9)]]));
    await rollsSettled("me");
    assert.deepEqual(tracked().combat, [8]);
    assert.deepEqual(tracked().unsorted, [8, 9]);
  });

  it("clears after the rolls queued before it, and records the rolls after it", async () => {
    for (let i = 0; i < 10; i++) create(message([[die(20, d20())]]));
    void clearRolls("me");
    create(message([[die(20, 7)]]));
    await rollsSettled("me");
    assert.deepEqual(tracked().unsorted, [7]);
    assert.equal(tracked().streak?.numbers.length, 0);
  });
});

describe("several clients of one user", () => {
  const both = [tracker, secondClient];
  const settled = () => Promise.all(both.map((client) => client.rollsSettled("me")));

  it("records a roll once, whichever of the user's clients made it", async () => {
    // One after another, as one person rolls: each client has the other's update before the next roll
    create(message([[die(20, 3)]]), tracker, both);
    await settled();
    create(message([[die(20, 17)]]), secondClient, both);
    await settled();
    create(message([[die(20, 9)], [die(20, 12)]]), tracker, both);
    await settled();
    assert.deepEqual(tracked().unsorted, [3, 17, 9, 12]);
    assert.deepEqual(tracked().sorted, [3, 9, 12, 17]);
  });

  it("doesn't announce a streak for a single roll seen by two clients", async () => {
    create(message([[die(20, 20)]]), tracker, both);
    await settled();
    assert.deepEqual(tracked().unsorted, [20]);
    assert.deepEqual(tracked().streak?.numbers, []);
    assert.deepEqual(emitted, []);
  });

  it("records a roll made in an encounter once in the combat list", async () => {
    (game as unknown as { combat: object | null }).combat = { id: "c" };
    create(message([[die(20, 8)]]), secondClient, both);
    await settled();
    assert.deepEqual(tracked().combat, [8]);
  });

  it("keeps a burst of rolls made on one client, in order, with the other client connected", async () => {
    const values = Array.from({ length: 60 }, d20);
    for (const v of values) create(message([[die(20, v)]]), secondClient, both);
    await settled();
    assert.deepEqual(tracked().unsorted, values.slice(-50));
  });

  it("records a roll that another user created in the author's name", async () => {
    // The GM's client marked the creation; none of the author's clients made it
    const options = { rollTrackerClient: "the GM's client" };
    onCreateChatMessage(message([[die(20, 5)]]), options, "gm");
    await rollsSettled("me");
    assert.deepEqual(tracked().unsorted, [5]);
  });

  it("records a roll whose creating client left no id", async () => {
    onCreateChatMessage(message([[die(20, 6)]]), {}, "me");
    await rollsSettled("me");
    assert.deepEqual(tracked().unsorted, [6]);
  });
});

describe("Dice So Nice", () => {
  afterEach(() => mock.timers.reset());

  it("records a roll only once its animation has finished", async () => {
    let finish: (value: boolean) => void = () => undefined;
    Object.assign(game as object, { dice3d: { waitFor3DAnimationByMessageID: () => new Promise<boolean>((r) => (finish = r)) } });
    create(message([[die(20, 7)]]));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(tracked().unsorted, undefined);
    finish(true);
    await rollsSettled("me");
    assert.deepEqual(tracked().unsorted, [7]);
  });

  it("records a roll whose animation never reports completion, after the timeout", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    Object.assign(game as object, { dice3d: { waitFor3DAnimationByMessageID: () => new Promise<boolean>(() => undefined) } });
    create(message([[die(20, 8)]]));
    let settled = false;
    void rollsSettled("me").then(() => (settled = true));
    // Advance mocked time (setImmediate isn't mocked, so it lets pending promise callbacks run in between)
    for (let elapsed = 0; !settled && elapsed < 60_000; elapsed += 1_000) {
      mock.timers.tick(1_000);
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(settled, true);
    assert.deepEqual(tracked().unsorted, [8]);
  });
});

describe("streak announcements", () => {
  it("lets a GM whisper a streak to the GMs once per message", async () => {
    installGlobals(gm);
    gm.flags = {};
    create(message([[die(20, 10)]], { author: gm }));
    create(message([[die(20, 11)], [die(20, 12)]], { author: gm }));
    await rollsSettled("gm");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(created.length, 1);
    assert.match(created[0]?.content ?? "", /10, 11, 12/);
    assert.deepEqual(created[0]?.whisper, ["gm"]);
  });

  interface Sent {
    type: string;
    requestId: string;
    clientId?: string;
  }
  const sent = () => emitted as Sent[];
  /** Hand the socket messages sent since `from` to clients of one user, as the server would. */
  function deliver(from: number, senderId: string, receiver: FakeUser, clients: Tracker[]): void {
    const messages = emitted.slice(from);
    installGlobals(receiver);
    for (const data of messages) for (const client of clients) client.onSocketMessage(data, senderId);
  }

  it("makes a player ask for the announcement, with data only", async () => {
    create(message([[die(20, 10)]]));
    create(message([[die(20, 10)]]));
    await rollsSettled("me");
    assert.equal(emitted.length, 1);
    const { requestId, ...request } = emitted[0] as Sent;
    assert.deepEqual(request, { type: "streak-request", userId: "me", numbers: [10, 10], whisper: true });
    assert.equal(typeof requestId, "string");
    assert.equal(created.length, 0);
  });

  it("posts a player's streak once when the active GM has two clients", async () => {
    const gmClients = [secondClient, thirdClient];
    create(message([[die(20, 10)]]));
    create(message([[die(20, 11)]]));
    await rollsSettled("me");
    // The player's request reaches both GM clients, and each offers to post it
    deliver(0, "me", gm, gmClients);
    assert.deepEqual(sent().slice(1).map((m) => m.type), ["streak-offer", "streak-offer"]);
    assert.notEqual(sent()[1]?.clientId, sent()[2]?.clientId);
    // The player's client accepts the first offer only
    deliver(1, "gm", me, [tracker]);
    assert.deepEqual(sent().slice(3).map((m) => [m.type, m.clientId]), [["streak-accept", sent()[1]?.clientId]]);
    // The acceptance reaches both GM clients; the named one posts
    deliver(3, "me", gm, gmClients);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(created.length, 1);
    assert.match(created[0]?.content ?? "", /10, 11/);
    assert.deepEqual(created[0]?.whisper, ["gm"]);
  });

  it("doesn't post for a GM who isn't the active one, for another user's streak or for a forged message", async () => {
    const request = { type: "streak-request", requestId: "r1", userId: "me", numbers: [10, 11], whisper: false };
    const accept = (clientId: unknown) => ({ type: "streak-accept", requestId: "r1", clientId });
    // A GM client that isn't the active GM's makes no offer
    installGlobals(new FakeUser("gm2", "Second GM", true));
    onSocketMessage(request, "me");
    assert.equal(emitted.length, 0);
    installGlobals(gm);
    // Another user's streak, numbers outside 1–20, the 3.0.0 request and the 2.x payload
    onSocketMessage(request, "other");
    onSocketMessage({ ...request, numbers: [10, 99] }, "me");
    onSocketMessage({ type: "streak", userId: "me", numbers: [10, 11], whisper: false }, "me");
    onSocketMessage({ content: "<script>", speaker: {} }, "me");
    assert.equal(emitted.length, 0);
    // An acceptance without a request, then a real request accepted by someone else or for another client
    onSocketMessage(accept("anyone"), "me");
    onSocketMessage(request, "me");
    const clientId = sent()[0]?.clientId;
    onSocketMessage(accept(clientId), "other");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(created.length, 0);
    onSocketMessage(accept(clientId), "me");
    onSocketMessage(accept(clientId), "me");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(created.length, 1);
    assert.deepEqual(created[0]?.whisper, []);
  });
});
