import { test } from "node:test";
import assert from "node:assert/strict";

// The deploy and the factory boxes both promise a Node 22 runtime; fail loudly if
// that ever stops being true. Real coverage lands as the game core is built.
test("runtime is node 22 or newer", () => {
  const major = Number(process.versions.node.split(".")[0]);
  assert.ok(major >= 22, `expected node >= 22, got ${process.versions.node}`);
});
