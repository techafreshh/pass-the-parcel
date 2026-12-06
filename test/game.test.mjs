import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PASS_TICKS,
  STOP_MIN,
  STOP_MAX,
  REVEAL_TICKS,
  createRoom,
  advanceTicks,
  start,
} from "../netlify/server/game.mjs";

const FOUR = ["ann", "ben", "cat", "dan"];

test("same seed plus same ticks yields identical holder and stopTick on replay", () => {
  const a = createRoom({ seed: 42, players: FOUR, layers: 3 });
  const b = createRoom({ seed: 42, players: FOUR, layers: 3 });
  a.start();
  b.start();
  assert.equal(a.stopTick, b.stopTick);
  for (const n of [7, 23, 50, 11]) {
    a.advanceTicks(n);
    b.advanceTicks(n);
    assert.equal(a.holder, b.holder);
    assert.equal(a.stopTick, b.stopTick);
    assert.equal(a.ticks, b.ticks);
    assert.equal(a.state, b.state);
    assert.equal(a.layers, b.layers);
  }
});

test("wrapper-style driving replays identically to method-style", () => {
  const a = createRoom({ seed: 42, players: FOUR, layers: 3 });
  const c = createRoom({ seed: 42, players: FOUR, layers: 3 });
  a.start();
  start(c);
  advanceTicks(c, 80);
  a.advanceTicks(80);
  assert.equal(c.holder, a.holder);
  assert.equal(c.stopTick, a.stopTick);
  assert.equal(c.state, a.state);
});

test("final layer with a bot holder awards the earliest-joined human", () => {
  const room = createRoom({
    seed: 7,
    players: [
      { id: "bot-1", isBot: true },
      { id: "ella", isBot: false },
      { id: "bot-2", isBot: true },
    ],
    layers: 1,
  });
  room.start();
  assert.equal(room.holder, "bot-1");
  room.advanceTicks(room.stopTick);
  assert.equal(room.state, "finished");
  assert.equal(room.layers, 0);
  assert.equal(room.winner, "ella");
});

test("final layer with one human and one bot goes to the human", () => {
  const room = createRoom({
    seed: 3,
    players: [
      { id: "b0", isBot: true },
      { id: "h0", isBot: false },
    ],
    layers: 1,
  });
  room.start();
  room.advanceTicks(room.stopTick);
  assert.equal(room.winner, "h0");
  assert.equal(room.layers, 0);
  assert.equal(room.state, "finished");
});

test("stopTick is within [24, 84] across 20 seeds", () => {
  for (let seed = 1; seed <= 20; seed += 1) {
    const room = createRoom({ seed, players: ["a", "b"], layers: 1 });
    room.start();
    assert.ok(
      room.stopTick >= STOP_MIN && room.stopTick <= STOP_MAX,
      `seed ${seed}: stopTick ${room.stopTick} out of [${STOP_MIN}, ${STOP_MAX}]`,
    );
  }
});

test("parcel passes every PASS_TICKS ticks", () => {
  assert.equal(PASS_TICKS, 6);
  const room = createRoom({ seed: 9, players: FOUR, layers: 5 });
  room.start();
  const first = room.holder;
  room.advanceTicks(PASS_TICKS - 1);
  assert.equal(room.holder, first);
  room.advanceTicks(1);
  assert.equal(room.holder, FOUR[1]);
  assert.equal(room.holderIndex, 1);
});

test("one stop awards exactly one layer", () => {
  const room = createRoom({ seed: 11, players: ["a", "b", "c"], layers: 2 });
  room.start();
  const firstStop = room.stopTick;
  room.advanceTicks(firstStop);
  assert.equal(room.layers, 1);
  assert.equal(room.state, "stopped");
  // Ticks that do not reach the next stop change nothing about the layers.
  room.advanceTicks(1);
  assert.equal(room.state, "revealed");
  room.advanceTicks(5);
  assert.equal(room.layers, 1);
  assert.equal(room.winner, null);
});

test("reveal lasts REVEAL_TICKS then a fresh passing round starts", () => {
  assert.equal(REVEAL_TICKS, 12);
  const room = createRoom({ seed: 11, players: ["a", "b", "c"], layers: 2 });
  room.start();
  const firstStop = room.stopTick;
  room.advanceTicks(firstStop);
  room.advanceTicks(1);
  assert.equal(room.state, "revealed");
  room.advanceTicks(REVEAL_TICKS - 1);
  assert.equal(room.state, "revealed");
  room.advanceTicks(1);
  assert.equal(room.state, "passing");
  assert.ok(room.stopTick > room.ticks);
  assert.ok(room.stopTick >= room.ticks + STOP_MIN);
  assert.ok(room.stopTick <= room.ticks + STOP_MAX);
  assert.equal(room.interval, PASS_TICKS);
});

test("tempo tap shortens the interval with a floor and a cooldown", () => {
  const room = createRoom({ seed: 5, players: ["p1", "p2"], layers: 3 });
  room.start();
  assert.equal(room.tap("p1"), true);
  assert.equal(room.interval, PASS_TICKS - 1);
  assert.equal(room.nextPassAt, PASS_TICKS - 1);
  // Immediate second tap by the same seat is on cooldown.
  assert.equal(room.tap("p1"), false);
  assert.equal(room.interval, PASS_TICKS - 1);
  // Unknown seats and lobby taps never count.
  assert.equal(room.tap("ghost"), false);
  const lobby = createRoom({ seed: 5, players: ["p1", "p2"], layers: 3 });
  assert.equal(lobby.tap("p1"), false);
  // After the 2-tick cooldown the tap counts again.
  room.advanceTicks(2);
  assert.equal(room.tap("p1"), true);
  assert.equal(room.interval, PASS_TICKS - 2);
  // Repeated taps bottom out at an interval of 2.
  for (let i = 0; i < 20; i += 1) {
    room.advanceTicks(2);
    room.tap("p1");
    room.tap("p2");
  }
  assert.equal(room.interval, 2);
});

test("tap outside passing counts nothing", () => {
  const room = createRoom({ seed: 11, players: ["a", "b", "c"], layers: 2 });
  room.start();
  room.advanceTicks(room.stopTick);
  assert.equal(room.state, "stopped");
  assert.equal(room.tap("a"), false);
  assert.equal(room.interval, PASS_TICKS);
});

test("advanceTicks validates input and lifecycle", () => {
  const room = createRoom({ seed: 2, players: ["a", "b"], layers: 1 });
  assert.throws(() => room.advanceTicks(1), /not started/);
  assert.throws(() => room.start() && room.advanceTicks(0), RangeError);
  assert.throws(() => room.advanceTicks(2001), RangeError);
  assert.throws(() => room.advanceTicks(1.5), RangeError);
  assert.throws(() => room.start(), /already started/);
  room.advanceTicks(room.stopTick);
  assert.equal(room.state, "finished");
  const done = room.getState();
  room.advanceTicks(100);
  assert.deepEqual(room.getState(), done);
});

test("getState returns a frozen snapshot of the observable fields", () => {
  const room = createRoom({ seed: 42, players: FOUR, layers: 3 });
  room.start();
  room.advanceTicks(10);
  const snap = room.getState();
  assert.ok(Object.isFrozen(snap));
  assert.equal(snap.state, room.state);
  assert.equal(snap.ticks, room.ticks);
  assert.equal(snap.holderIndex, room.holderIndex);
  assert.equal(snap.holder, room.holder);
  assert.equal(snap.stopTick, room.stopTick);
  assert.equal(snap.layers, room.layers);
  assert.equal(snap.winner, room.winner);
  assert.equal(snap.interval, room.interval);
});

test("game core imports no IO", () => {
  const source = readFileSync(new URL("../netlify/server/game.mjs", import.meta.url), "utf8");
  assert.ok(!source.includes("express"), "must not mention express");
  assert.ok(!/from\s+["']ws["']/.test(source), "must not import ws");
  assert.ok(!/from\s+["']node:fs["']/.test(source), "must not import node:fs");
  assert.ok(!source.includes("child_process"), "must not use child_process");
});
