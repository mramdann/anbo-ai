import { describe, expect, it } from "vitest";
import { markChoice } from "./markChoice";

const PANEL = 1315860;
const plain = { fg: 16777215, bg: PANEL };

/** Colours where `text` stands in a row, the panel's own elsewhere. */
function paint(
  rows: string[],
  painted: [row: number, text: string, colors: { fg: number; bg: number }][],
) {
  return (row: number, column: number) => {
    for (const [at, text, colors] of painted) {
      const from = rows[at].indexOf(text);
      if (at === row && column >= from && column < from + text.length)
        return colors;
    }
    return column < 200 ? plain : null;
  };
}

describe("markChoice", () => {
  it("marks OpenCode's chosen button, beside its keys or above them", () => {
    const keys = "ctrl+f fullscreen  ⇆ select  enter confirm";
    const wide = [
      `  ┃   Allow once   Always allow   Reject      ${keys}`,
      "  ┃",
    ];
    markChoice(
      wide,
      paint(wide, [[0, "Always allow", { fg: 0, bg: 16430976 }]]),
    );
    expect(wide[0]).toBe(
      `  ┃   Allow once  ❯Always allow   Reject      ${keys}`,
    );
    const narrow = [
      "  ┃   Allow once   Always allow   Reject",
      "  ┃",
      `  ┃  ${keys}`,
    ];
    markChoice(narrow, paint(narrow, [[0, "Reject", { fg: 0, bg: 14700636 }]]));
    expect(narrow[0]).toBe("  ┃   Allow once   Always allow  ❯Reject");
  });

  it("marks the chosen answer of its question", () => {
    const rows = [
      "  ┃  1. [ ] Apel",
      "  ┃         Buah apel",
      "  ┃  2. [ ] Jeruk",
      "  ┃  3. [ ] Type your own answer",
      "  ┃",
      "  ┃  ⇆ tab  ↑↓ select  enter toggle  esc dismiss",
    ];
    const faint = { fg: 8421504, bg: PANEL };
    const chosen = { fg: 7772670, bg: PANEL };
    markChoice(
      rows,
      paint(rows, [
        [0, "1.", faint],
        [2, "2. [ ] Jeruk", chosen],
        [3, "3.", faint],
      ]),
    );
    expect(rows[2]).toBe("  ┃ ❯2. [ ] Jeruk");
    expect(rows[0]).toBe("  ┃  1. [ ] Apel");
  });

  it("leaves out the side panel of a wide pane", () => {
    const side = "OpenCode includes free models";
    const rows = [
      `${"  ┃  Warna apa?".padEnd(42)}${side}`,
      "  ┃  1. Merah",
      `${"  ┃  2. Biru".padEnd(42)}/connect`,
      "  ┃  ⇆ tab  ↑↓ select  enter confirm",
      `${" ".repeat(42)}D:\\work\\demo`,
    ];
    const seen = paint(rows, [
      [1, "1. Merah", { fg: 7772670, bg: PANEL }],
      [2, "2.", { fg: 8421504, bg: PANEL }],
    ]);
    markChoice(rows, (row, column) =>
      column < 40 ? seen(row, column) : { fg: 0, bg: 526344 },
    );
    expect(rows).toEqual([
      "  ┃  Warna apa?",
      "  ┃ ❯1. Merah",
      "  ┃  2. Biru",
      "  ┃  ⇆ tab  ↑↓ select  enter confirm",
      "",
    ]);
  });

  it("changes nothing without OpenCode's keys, or without colours", () => {
    const rows = [
      "  ┃   Allow once   Always allow   Reject",
      "  ? for shortcuts",
    ];
    const before = [...rows];
    markChoice(rows, paint(rows, [[0, "Reject", { fg: 0, bg: 1 }]]));
    expect(rows).toEqual(before);
    const buttons = ["  ┃   Allow once   Reject   ⇆ select  enter confirm"];
    markChoice(buttons, () => null);
    expect(buttons[0]).toBe(
      "  ┃   Allow once   Reject   ⇆ select  enter confirm",
    );
  });
});
