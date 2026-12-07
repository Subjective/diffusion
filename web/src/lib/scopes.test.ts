import { describe, expect, it } from "vitest";
import { enclosing, pinned, type Scope } from "./scopes";

const cls: Scope = { line: 1, end: 40, text: "class A {" };
const m1: Scope = { line: 2, end: 20, text: "  m() {" };
const cb: Scope = { line: 4, end: 10, text: "    run(() => {" };
const m2: Scope = { line: 22, end: 39, text: "  n() {" };
const all = [cls, m1, cb, m2];

describe("sticky scopes", () => {
  it("finds the scopes a line is in, outermost first, not counting their own first line", () => {
    expect(enclosing(all, 5)).toEqual([cls, m1, cb]);
    expect(enclosing(all, 2)).toEqual([cls]);
    expect(enclosing(all, 21)).toEqual([cls]);
    expect(enclosing(all, 41)).toEqual([]);
  });

  it("stacks one scope per pinned row", () => {
    // lines 6, 7, 8 show under rows 0, 1, 2
    expect(pinned(all, (k) => 6 + k, 5)).toEqual([cls, m1, cb]);
    expect(pinned(all, (k) => 6 + k, 2)).toEqual([cls, m1]);
  });

  it("drops an inner scope once the line under its row is past its end", () => {
    // line 10 (the callback's last) under row 2: still pinned; line 11: gone
    expect(pinned(all, (k) => 8 + k, 5)).toEqual([cls, m1, cb]);
    expect(pinned(all, (k) => 9 + k, 5)).toEqual([cls, m1]);
  });

  it("stops where the rows run out or reach another scope", () => {
    expect(pinned(all, (k) => (k === 0 ? 6 : null), 5)).toEqual([cls]);
    // row 1 sits on line 21, between the methods: only the class stays
    expect(pinned(all, (k) => [19, 21, 23][k], 5)).toEqual([cls]);
  });
});
