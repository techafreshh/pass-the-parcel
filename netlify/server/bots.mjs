// Named bot cousins that fill a quiet lobby up to 4 participants.
//
// Bots live in `room.bots` (plain `{ id, name }` entries in BOT_NAMES order)
// and never consume entries in `room.seats`: capacity, cookies, expiry and
// release timers only ever see human seats. The public ring is derived from
// both lists (humans in join order, then bots in list order).
//
// This module is IO-free on purpose: no timers, no Express, no sockets.

export const BOT_NAMES = ["Mabel", "Theo", "Wren"];

function botIdFor(name) {
  return `bot-${String(name).toLowerCase()}`;
}

// Recomputes `room.bots` for a lobby so humans + bots total 4 (at most 3
// bots). No-op once the game has started: the running ring stays frozen.
export function ensureBots(room) {
  if (room.game) return Array.isArray(room.bots) ? room.bots : [];
  if (!Array.isArray(room.bots)) room.bots = [];
  const humans = Array.isArray(room.seats) ? room.seats.length : 0;
  const desired = Math.min(3, Math.max(0, 4 - humans));
  const next = [];
  for (let i = 0; i < desired; i += 1) {
    const name = BOT_NAMES[i];
    next.push({ id: botIdFor(name), name });
  }
  room.bots = next;
  return room.bots;
}

// Ring order fed to the pure core: humans in join order, then bots in list
// order. Shape matches `normalizePlayers` (`{ id, isBot }`).
export function ringPlayers(room) {
  const humans = (Array.isArray(room.seats) ? room.seats : []).map((seat) => ({
    id: seat.id,
    isBot: false,
  }));
  const bots = (Array.isArray(room.bots) ? room.bots : []).map((bot) => ({
    id: bot.id,
    isBot: true,
  }));
  return [...humans, ...bots];
}

// Public lobby ring: humans carry `pid`, bots omit `pid` entirely.
export function publicPlayers(room) {
  const humans = (Array.isArray(room.seats) ? room.seats : []).map((seat) => ({
    id: seat.id,
    name: seat.name,
    pid: seat.id,
    bot: false,
    isBot: false,
  }));
  const bots = (Array.isArray(room.bots) ? room.bots : []).map((bot) => ({
    id: bot.id,
    name: bot.name,
    bot: true,
    isBot: true,
  }));
  return [...humans, ...bots];
}

// Bot ids from a frozen game snapshot's `players` list.
export function botIdsFromGame(players) {
  return (Array.isArray(players) ? players : [])
    .filter((p) => p && p.isBot)
    .map((p) => p.id);
}
