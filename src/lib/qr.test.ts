import { describe, expect, it } from "vitest";
import { qrMatrix, qrPath, type QrEcc } from "./qr";

const versionOf = (matrix: boolean[][]) => (matrix.length - 17) / 4;

/** The first copy of the format bits, as a reader takes them, unmasked. */
function formatBits(matrix: boolean[][]): number {
  const at = (x: number, y: number) => (matrix[y][x] ? 1 : 0);
  let bits = 0;
  for (let i = 0; i <= 5; i++) bits |= at(8, i) << i;
  bits |= at(8, 7) << 6;
  bits |= at(8, 8) << 7;
  bits |= at(7, 8) << 8;
  for (let i = 9; i < 15; i++) bits |= at(14 - i, 8) << i;
  return bits ^ 0x5412;
}

/** The second copy, split along the bottom-left and top-right edges. */
function formatBitsCopy(matrix: boolean[][]): number {
  const size = matrix.length;
  const at = (x: number, y: number) => (matrix[y][x] ? 1 : 0);
  let bits = 0;
  for (let i = 0; i < 8; i++) bits |= at(size - 1 - i, 8) << i;
  for (let i = 8; i < 15; i++) bits |= at(8, size - 15 + i) << i;
  return bits ^ 0x5412;
}

function bchRemainder(data: number): number {
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return rem & 0x3ff;
}

function hasFinder(matrix: boolean[][], left: number, top: number): boolean {
  for (let dy = 0; dy < 7; dy++) {
    for (let dx = 0; dx < 7; dx++) {
      const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
      if (matrix[top + dy][left + dx] !== (ring !== 2)) return false;
    }
  }
  return true;
}

describe("qrMatrix", () => {
  it("picks version 1 (21 modules) for a short text", () => {
    const matrix = qrMatrix("Anbo", "M");
    expect(matrix.length).toBe(21);
    for (const row of matrix) expect(row.length).toBe(21);
  });

  it("grows by four modules a version", () => {
    for (const text of ["x".repeat(20), "x".repeat(60), "x".repeat(200)]) {
      const matrix = qrMatrix(text, "M");
      const version = versionOf(matrix);
      expect(Number.isInteger(version)).toBe(true);
      expect(matrix.length).toBe(version * 4 + 17);
    }
  });

  it("draws the three finder patterns with light separators", () => {
    const matrix = qrMatrix("http://127.0.0.1:7345/", "Q");
    const size = matrix.length;
    expect(hasFinder(matrix, 0, 0)).toBe(true);
    expect(hasFinder(matrix, size - 7, 0)).toBe(true);
    expect(hasFinder(matrix, 0, size - 7)).toBe(true);
    for (let i = 0; i < 8; i++) {
      expect(matrix[7][i]).toBe(false);
      expect(matrix[i][7]).toBe(false);
      expect(matrix[7][size - 1 - i]).toBe(false);
      expect(matrix[size - 8][i]).toBe(false);
    }
  });

  it("draws the timing patterns and the dark module", () => {
    const matrix = qrMatrix("timing", "L");
    const size = matrix.length;
    for (let i = 8; i < size - 8; i++) {
      expect(matrix[6][i]).toBe(i % 2 === 0);
      expect(matrix[i][6]).toBe(i % 2 === 0);
    }
    expect(matrix[size - 8][8]).toBe(true);
  });

  it("writes format bits that name the level and a valid mask, twice", () => {
    const levels: Record<QrEcc, number> = { L: 1, M: 0, Q: 3, H: 2 };
    for (const ecc of ["L", "M", "Q", "H"] as const) {
      const matrix = qrMatrix("http://192.168.76.128:7345/", ecc);
      const bits = formatBits(matrix);
      expect(formatBitsCopy(matrix)).toBe(bits);
      const data = bits >>> 10;
      expect(bits & 0x3ff).toBe(bchRemainder(data));
      expect(data >>> 3).toBe(levels[ecc]);
      expect(data & 7).toBeGreaterThanOrEqual(0);
      expect(data & 7).toBeLessThan(8);
    }
  });

  it("writes version information from version 7 on", () => {
    // 200 bytes at M need version 9.
    const matrix = qrMatrix("v".repeat(200), "M");
    const version = versionOf(matrix);
    expect(version).toBeGreaterThanOrEqual(7);
    const size = matrix.length;
    let bits = 0;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      expect(matrix[b][a]).toBe(matrix[a][b]);
      bits |= (matrix[b][a] ? 1 : 0) << i;
    }
    expect(bits >>> 12).toBe(version);
  });

  it("puts a 100-character URL in version 6 at level M", () => {
    const url = `http://desktop.example.ts.net:7345/#pair=${"K".repeat(59)}`;
    expect(url.length).toBe(100);
    // Version 6 at M carries 106 bytes; version 5 only 84.
    expect(versionOf(qrMatrix(url, "M"))).toBe(6);
  });

  it("is the same code each time for the same text", () => {
    const text = "http://127.0.0.1:7345/#pair=K7QM-4XWD-TP9H";
    expect(qrMatrix(text)).toEqual(qrMatrix(text));
  });

  it("refuses a text too long for any version", () => {
    expect(() => qrMatrix("x".repeat(3000), "M")).toThrow(/do not fit/);
  });
});

describe("qrPath", () => {
  it("merges each row's runs and offsets them by the quiet zone", () => {
    const { size, d } = qrPath(
      [
        [true, true, false],
        [false, true, true],
        [false, false, false],
      ],
      2,
    );
    expect(size).toBe(7);
    expect(d).toBe("M2 2h2v1h-2zM3 3h2v1h-2z");
  });

  it("covers every dark module of a real code", () => {
    const matrix = qrMatrix("Anbo · ñ 日本", "H");
    const { d } = qrPath(matrix);
    let dark = 0;
    for (const row of matrix) for (const cell of row) if (cell) dark++;
    let drawn = 0;
    for (const match of d.matchAll(/h(\d+)v1/g)) drawn += Number(match[1]);
    expect(drawn).toBe(dark);
  });
});
