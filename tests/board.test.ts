import { expect, test } from "vitest";
import { avatarClass, relativeAge } from "../src/board.js";

test.each([
  [0, "just now"], [-1, "just now"], [59, "just now"], [240, "4m ago"],
  [3600, "1h ago"], [7200, "2h ago"], [86400, "1d ago"], [259200, "3d ago"],
] as const)("relative age at %s seconds is %s", (seconds, expected) => {
  const now = 1_800_000_000_000;
  expect(relativeAge(new Date(now - seconds * 1000), now)).toBe(expected);
});

test("avatar classes are deterministic and bounded to the eight-color palette", () => {
  const names = ["Codex", "Cursor", "Grok Bot", "A", "B", "C", "D", "E", "F", "G", "H"];
  const classes = names.map(avatarClass);
  expect(names.map(avatarClass)).toEqual(classes);
  expect(classes.every(value => /^avatar-[0-7]$/.test(value))).toBe(true);
  expect(new Set(classes).size).toBe(8);
});
