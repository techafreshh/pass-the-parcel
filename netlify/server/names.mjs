// Friendly seat names. A judge who lands in a room should see "Nadia (you)",
// never an opaque id, so humans get a name from this pool instead of their pid.
export const HUMAN_NAMES = [
  "Nadia",
  "Arlo",
  "June",
  "Kofi",
  "Priya",
  "Sol",
  "Tomas",
  "Ivy",
  "Basil",
  "Noor",
  "Emeka",
  "Willa",
  "Pia",
  "Rafe",
  "Chi",
  "Odette",
  "Milo",
  "Zuri",
  "Esme",
  "Hugo",
  "Amara",
  "Finn",
  "Saoirse",
  "Bo",
];

// Picks an unused name when one is free, otherwise any name. Names are
// cosmetic, so plain randomness is fine here; game state stays seeded.
export function friendlyName(taken = []) {
  const used = new Set(taken);
  const free = HUMAN_NAMES.filter((name) => !used.has(name));
  const pool = free.length > 0 ? free : HUMAN_NAMES;
  return pool[Math.floor(Math.random() * pool.length)];
}
