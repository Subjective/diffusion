import { expect, test } from "vitest";
import { enclosing } from "./scopes";

test("a row's scopes are those that start above it and haven't ended, outermost first", () => {
  const scopes: [number, number][] = [
    [1, 40],
    [3, 10],
    [12, 30],
    [14, 20],
  ];
  expect(enclosing(scopes, 15)).toEqual([
    [1, 40],
    [12, 30],
    [14, 20],
  ]);
  // A scope's own first line isn't inside it; its last line is.
  expect(enclosing(scopes, 12)).toEqual([[1, 40]]);
  expect(enclosing(scopes, 30)).toEqual([
    [1, 40],
    [12, 30],
  ]);
  // A deletion sits between two lines.
  expect(enclosing(scopes, 10.5)).toEqual([[1, 40]]);
});
