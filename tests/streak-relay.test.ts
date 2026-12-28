import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseStreakMessage, StreakRelay, type RelayContext, type StreakMessage } from "../src/tracker/streak-relay.js";

const streak = { userId: "player", numbers: [10, 11], whisper: true };
const fromPlayer: RelayContext = { senderId: "player", senderIsGM: false, canPost: true };
const fromGM: RelayContext = { senderId: "gm", senderIsGM: true, canPost: false };

/** A client with the messages it sent. */
function client(id: string) {
  const sent: StreakMessage[] = [];
  return { relay: new StreakRelay(id, (message) => sent.push(message)), sent };
}

describe("parseStreakMessage", () => {
  const request = { type: "streak-request", requestId: "r1", ...streak };
  it("accepts the three messages of the protocol", () => {
    assert.deepEqual(parseStreakMessage(request), request);
    for (const type of ["streak-offer", "streak-accept"]) {
      assert.deepEqual(parseStreakMessage({ type, requestId: "r1", clientId: "tab-1" }), { type, requestId: "r1", clientId: "tab-1" });
    }
  });
  it("drops fields that aren't part of a message", () => {
    assert.deepEqual(parseStreakMessage({ ...request, content: "<script>" }), request);
  });
  it("rejects malformed requests", () => {
    assert.equal(parseStreakMessage({ ...request, numbers: [10, 21] }), null);
    assert.equal(parseStreakMessage({ ...request, numbers: [10.5] }), null);
    assert.equal(parseStreakMessage({ ...request, numbers: "10" }), null);
    assert.equal(parseStreakMessage({ ...request, whisper: "yes" }), null);
    assert.equal(parseStreakMessage({ ...request, userId: 7 }), null);
    assert.equal(parseStreakMessage({ ...request, requestId: "" }), null);
    assert.equal(parseStreakMessage({ ...request, requestId: "x".repeat(65) }), null);
  });
  it("rejects other payloads, including those of earlier versions", () => {
    assert.equal(parseStreakMessage({ type: "streak", ...streak }), null);
    assert.equal(parseStreakMessage({ type: "streak", requestId: "r1", ...streak }), null);
    assert.equal(parseStreakMessage({ content: "<p>", speaker: {} }), null);
    assert.equal(parseStreakMessage({ type: "streak-offer", requestId: "r1" }), null);
    assert.equal(parseStreakMessage("streak-request"), null);
    assert.equal(parseStreakMessage(null), null);
  });
});

describe("StreakRelay", () => {
  /** Run the whole exchange between a player's client and the given GM clients; returns who posted. */
  function exchange(gmIds: string[], offerOrder: (ids: string[]) => string[] = (ids) => ids) {
    const player = client("player-tab");
    const gms = new Map(gmIds.map((id) => [id, client(id)]));
    player.relay.request(streak);
    const request = player.sent[0];
    for (const gm of gms.values()) assert.equal(gm.relay.receive(request, fromPlayer), null);
    // Offers reach the player in any order
    for (const id of offerOrder(gmIds)) player.relay.receive(gms.get(id)?.sent[0], fromGM);
    const accepts = player.sent.slice(1);
    const posted = [...gms].filter(([, gm]) => accepts.some((accept) => gm.relay.receive(accept, fromPlayer) !== null));
    return { accepts, posted: posted.map(([id]) => id) };
  }

  it("has one GM client post a player's request", () => {
    assert.deepEqual(exchange(["gm-tab"]).posted, ["gm-tab"]);
  });
  it("has exactly one of several GM clients post it: the one whose offer arrived first", () => {
    const ids = ["gm-tab-1", "gm-tab-2", "gm-tab-3"];
    assert.deepEqual(exchange(ids).posted, ["gm-tab-1"]);
    const reversed = exchange(ids, (all) => [...all].reverse());
    assert.deepEqual(reversed.posted, ["gm-tab-3"]);
    assert.equal(reversed.accepts.length, 1);
  });
  it("returns the request's data to the client that posts", () => {
    const player = client("player-tab");
    const gm = client("gm-tab");
    player.relay.request(streak);
    gm.relay.receive(player.sent[0], fromPlayer);
    player.relay.receive(gm.sent[0], fromGM);
    const request = gm.relay.receive(player.sent[1], fromPlayer);
    assert.deepEqual({ userId: request?.userId, numbers: request?.numbers, whisper: request?.whisper }, streak);
  });
  it("gives every request of a client its own id", () => {
    const player = client("player-tab");
    player.relay.request(streak);
    player.relay.request(streak);
    assert.notEqual(player.sent[0]?.requestId, player.sent[1]?.requestId);
  });

  it("makes no offer on a client that can't post, or for another user's streak", () => {
    const player = client("player-tab");
    const gm = client("gm-tab");
    player.relay.request(streak);
    gm.relay.receive(player.sent[0], { ...fromPlayer, canPost: false });
    gm.relay.receive(player.sent[0], { ...fromPlayer, senderId: "other" });
    assert.deepEqual(gm.sent, []);
  });
  it("ignores an offer from a user who isn't a GM, and offers for requests it didn't make", () => {
    const player = client("player-tab");
    const bystander = client("other-player-tab");
    const gm = client("gm-tab");
    player.relay.request(streak);
    gm.relay.receive(player.sent[0], fromPlayer);
    player.relay.receive({ type: "streak-offer", requestId: player.sent[0]?.requestId, clientId: "fake" }, { ...fromGM, senderIsGM: false });
    bystander.relay.receive(gm.sent[0], fromGM);
    assert.equal(player.sent.length, 1);
    assert.deepEqual(bystander.sent, []);
    // The real offer is still accepted afterwards
    player.relay.receive(gm.sent[0], fromGM);
    assert.equal(player.sent.length, 2);
  });
  it("posts only on an acceptance from the user who made the request, and only once", () => {
    const player = client("player-tab");
    const gm = client("gm-tab");
    player.relay.request(streak);
    gm.relay.receive(player.sent[0], fromPlayer);
    player.relay.receive(gm.sent[0], fromGM);
    const accept = player.sent[1];
    assert.equal(gm.relay.receive(accept, { ...fromPlayer, senderId: "other" }), null);
    assert.notEqual(gm.relay.receive(accept, fromPlayer), null);
    assert.equal(gm.relay.receive(accept, fromPlayer), null);
  });
  it("drops a request once another client was chosen for it", () => {
    const gm = client("gm-tab-2");
    const request = { type: "streak-request", requestId: "r1", ...streak };
    gm.relay.receive(request, fromPlayer);
    assert.equal(gm.relay.receive({ type: "streak-accept", requestId: "r1", clientId: "gm-tab-1" }, fromPlayer), null);
    assert.equal(gm.relay.receive({ type: "streak-accept", requestId: "r1", clientId: "gm-tab-2" }, fromPlayer), null);
  });
  it("forgets the oldest unanswered requests", () => {
    const player = client("player-tab");
    for (let i = 0; i < 25; i++) player.relay.request(streak);
    const offer = (index: number) => ({ type: "streak-offer", requestId: player.sent[index]?.requestId, clientId: "gm-tab" });
    player.relay.receive(offer(0), fromGM);
    assert.equal(player.sent.length, 25);
    player.relay.receive(offer(24), fromGM);
    assert.equal(player.sent.length, 26);
  });
});
