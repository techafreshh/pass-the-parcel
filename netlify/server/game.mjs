// Pure deterministic game core for pass-the-parcel.
//
// A tick is 250ms of game time (see TICK_MS); the parcel hops one seat every
// PASS_TICKS ticks (one 1.5s hop). The music stops exactly once per round at
// an absolute stopTick drawn from [STOP_MIN, STOP_MAX].
//
// This module is IO-free on purpose: no timers, no Express, no sockets, no
// filesystem. All randomness flows through one injected seeded RNG, so the
// same seed plus the same tick sequence always replays identically.

export const PASS_TICKS = 6;
export const STOP_MIN = 24;
export const STOP_MAX = 84;
export const REVEAL_TICKS = 12;
// Documentation only: the pure module never runs timers.
export const TICK_MS = 250;

// Prize deck: every layer unwraps one treat and the final layer always
// names the grand-prize card. Rooms with more layers than non-prize cards
// cycle the non-prize cards; the last card is the prize by definition.
// `line` is what the reveal card actually says Ã¢â‚¬â€ the unwrapping is the
// emotional beat of the game, so it gets a sentence, not just a noun.
export const DECK = [
  { card: "Chocolate Button", line: "One chocolate button, still in its foil. Eat it before someone else claims it." },
  { card: "Jelly Sweet", line: "A jelly sweet in the shape of something. Nobody in the room can agree what." },
  { card: "Sticker Sheet", line: "A sheet of stickers. You will put one on a laptop and regret it in March." },
  { card: "Paper Crown", line: "A paper crown, folded flat. It fits exactly one person here, and they know it." },
  { card: "Toy Whistle", line: "A plastic whistle. The adults will regret this by nine o'clock." },
  { card: "Fortune Slip", line: "A paper slip: someone in this room is secretly very competitive." },
  { card: "Brussels Sprout", line: "A single sprout, wrapped in three layers of paper. Cruel, but traditional." },
  { card: "Bad Joke", line: "Why did the tree go to the party? It wanted to branch out." },
  { card: "Grand Prize", line: "The last layer. The good chocolate, and the right to gloat until January." },
];

// Maps a 0-based reveal index to a deck card so the final reveal of any
// layer count always names the last (prize) card.
export function cardFor(revealIndex, totalLayers) {
  const last = DECK[DECK.length - 1];
  if (!Number.isInteger(revealIndex) || revealIndex < 0) return DECK[0];
  if (!Number.isInteger(totalLayers) || totalLayers < 1) return DECK[0];
  if (revealIndex >= totalLayers - 1) return last;
  return DECK[revealIndex % (DECK.length - 1)];
}

// Seeded RNG (mulberry32): unsigned-32 state, returns () => [0, 1).
export function mulberry32(seed) {
  let a = Number(seed) >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Alias for probe tolerance.
export const createRng = mulberry32;

// Draws one stop offset: one of exactly 61 inclusive values in [24, 84].
// Used as an absolute tick for the first round and as a relative offset
// (currentTicks + draw) for every later round.
export function drawStopTick(rng) {
  return STOP_MIN + Math.floor(rng() * (STOP_MAX - STOP_MIN + 1));
}

function normalizePlayers(players) {
  return players.map((p, index) => {
    if (typeof p === "string") return { id: p, isBot: false, joinedIndex: index };
    return { id: String(p.id), isBot: Boolean(p.isBot), joinedIndex: index };
  });
}

// Creates a seeded room. players accepts "id" strings (humans) or
// { id, isBot } objects in join order; rng wins over seed when supplied.
export function createRoom(options = {}) {
  const { seed = 1, players = [], layers = 1, rng: rngOverride } = options;

  if (!Array.isArray(players) || players.length < 2) {
    throw new Error("createRoom requires at least 2 players");
  }
  if (!Number.isInteger(layers) || layers < 1) {
    throw new Error("createRoom requires an integer layers >= 1");
  }
  const seats = normalizePlayers(players);
  for (const seat of seats) {
    if (!seat.id) throw new Error("createRoom requires every player to have an id");
  }

  const rng = typeof rngOverride === "function" ? rngOverride : mulberry32(seed);

  const room = {
    seed,
    players: seats,
    layers,
    totalLayers: layers,
    state: "lobby",
    ticks: 0,
    holderIndex: 0,
    holder: seats[0].id,
    stopTick: null,
    winner: null,
    prize: DECK[DECK.length - 1].card,
    reveals: [],
    interval: PASS_TICKS,
    nextPassAt: null,
    revealAt: null,
    revealEndsAt: null,
    lastTapBy: new Map(),
  };

  function setHolder(index) {
    room.holderIndex = ((index % seats.length) + seats.length) % seats.length;
    room.holder = seats[room.holderIndex].id;
  }

  // Awards exactly one layer for the stop at the current tick. On the final
  // layer the parcel is forced onto the earliest-joined human when one
  // exists; otherwise the natural holder wins. Every award appends one
  // `{ holder, card }` entry to the reveal history, the final card always
  // naming the prize.
  function resolveStop() {
    let winnerId = seats[room.holderIndex].id;
    if (room.layers === 1) {
      const humanIndex = seats.findIndex((seat) => !seat.isBot);
      if (humanIndex !== -1) {
        setHolder(humanIndex);
        winnerId = seats[humanIndex].id;
      }
    }
    const card = cardFor(room.reveals.length, room.totalLayers);
    room.reveals.push({ holder: winnerId, card: card.card, line: card.line });
    room.layers -= 1;
    if (room.layers === 0) {
      room.state = "finished";
      room.winner = winnerId;
      return;
    }
    room.state = "stopped";
    room.revealAt = room.ticks + 1;
    room.revealEndsAt = room.revealAt + REVEAL_TICKS;
  }

  function startRoom() {
    if (room.state !== "lobby") throw new Error("room has already started");
    room.ticks = 0;
    setHolder(0);
    room.winner = null;
    room.prize = DECK[DECK.length - 1].card;
    room.reveals = [];
    room.interval = PASS_TICKS;
    room.nextPassAt = PASS_TICKS;
    room.revealAt = null;
    room.revealEndsAt = null;
    room.lastTapBy = new Map();
    room.stopTick = drawStopTick(rng);
    room.state = "passing";
    return room;
  }

  function advanceRoom(n) {
    if (!Number.isInteger(n) || n < 1 || n > 2000) {
      throw new RangeError("advanceTicks(n) requires an integer 1..2000");
    }
    if (room.state === "lobby") throw new Error("room has not started");
    if (room.state === "finished") return room;
    for (let i = 0; i < n; i += 1) {
      if (room.state === "finished") return room;
      room.ticks += 1;
      if (room.state === "passing") {
        if (room.ticks >= room.nextPassAt) {
          setHolder(room.holderIndex + 1);
          room.nextPassAt += room.interval;
        }
        if (room.ticks >= room.stopTick) resolveStop();
      } else if (room.state === "stopped") {
        if (room.ticks >= room.revealAt) room.state = "revealed";
      } else if (room.state === "revealed") {
        if (room.ticks >= room.revealEndsAt) {
          room.state = "passing";
          room.interval = PASS_TICKS;
          room.lastTapBy = new Map();
          room.stopTick = room.ticks + drawStopTick(rng);
          room.nextPassAt = room.ticks + room.interval;
        }
      }
    }
    return room;
  }

  // Tempo tap shortens the pass interval by one tick (floor 2) and pulls the
  // next pass forward; each seat has a 2-tick cooldown. Returns false unless
  // the tap counted.
  function tapRoom(playerId) {
    if (room.state !== "passing") return false;
    if (!seats.some((seat) => seat.id === playerId)) return false;
    const last = room.lastTapBy.get(playerId);
    if (last !== undefined && room.ticks - last < 2) return false;
    room.lastTapBy.set(playerId, room.ticks);
    room.interval = Math.max(2, room.interval - 1);
    room.nextPassAt = Math.min(room.nextPassAt, room.ticks + room.interval);
    return true;
  }

  function snapshot() {
    return Object.freeze({
      state: room.state,
      ticks: room.ticks,
      holderIndex: room.holderIndex,
      holder: room.holder,
      stopTick: room.stopTick,
      layers: room.layers,
      winner: room.winner,
      prize: DECK[DECK.length - 1].card,
      reveals: Object.freeze(room.reveals.map((r) => Object.freeze({ holder: r.holder, card: r.card, line: r.line }))),
      interval: room.interval,
      passInterval: room.interval,
      players: seats.map((seat) => ({ id: seat.id, isBot: seat.isBot })),
    });
  }

  room.start = startRoom;
  room.advanceTicks = advanceRoom;
  room.tap = tapRoom;
  room.tempoTap = tapRoom;
  room.getState = snapshot;
  return room;
}

// Alias for probe tolerance.
export const createGame = createRoom;

// Thin functional wrappers around the method-style room object.
export function start(room) {
  return room.start();
}

export function advanceTicks(room, n) {
  return room.advanceTicks(n);
}

export function tap(room, playerId) {
  return room.tap(playerId);
}

export function tempoTap(room, playerId) {
  return room.tap(playerId);
}

export function getState(room) {
  return room.getState();
}
