/**
 * OpenCode shows which option of a question is chosen by colour alone: the
 * label's background in a row of buttons ("Allow once   Always allow"), the
 * number's colour in a list. A screen read as text loses that, so the reader
 * puts the "❯" other CLIs draw into the blank before the chosen option. In a
 * wide pane it also leaves out OpenCode's side panel, whose text would run
 * into the question's rows.
 */
export type CellColors = { fg: number; bg: number };
type ReadColors = (row: number, column: number) => CellColors | null;

/** Its question's keys, at the bottom: "⇆ select  enter confirm". */
const KEYS = /⇆\s*(?:select|tab)\b/;
const KEYS_ACROSS = /⇆\s*select\b/;
const KEYS_LIST = /↑↓\s*select\b/;
const ROWS_READ = 24;

export function markChoice(
  rows: string[],
  colors: ReadColors,
  /** A row's text in its first `columns` cells. */
  cut: (row: number, columns: number) => string = (row, columns) =>
    rows[row].slice(0, columns).trimEnd(),
): void {
  const from = Math.max(0, rows.length - ROWS_READ);
  let at = rows.length - 1;
  while (at >= from && !KEYS.test(rows[at])) at -= 1;
  if (at < from) return;
  // The question ends where its background does, right of its keys.
  let end = rows[at].indexOf("⇆");
  const panel = colors(at, end);
  if (!panel) return;
  while (colors(at, end)?.bg === panel.bg) end += 1;
  for (let row = 0; row < rows.length; row += 1)
    if (rows[row].length > end) rows[row] = cut(row, end);
  if (KEYS_ACROSS.test(rows[at])) markAcross(rows, at, panel, colors);
  else if (KEYS_LIST.test(rows[at])) markList(rows, at, from, colors);
}

function put(rows: string[], row: number, column: number): void {
  const text = rows[row];
  if (text[column] !== " ") return;
  rows[row] = `${text.slice(0, column)}❯${text.slice(column + 1)}`;
}

/** A row's buttons, without the keys at its end. */
export function buttonsOf(row: string): string {
  const keys = row.search(/ctrl\+f\b|⇆/);
  return keys < 0 ? row : row.slice(0, keys);
}

function markAcross(
  rows: string[],
  keysAt: number,
  panel: CellColors,
  colors: ReadColors,
): void {
  // The buttons share the row with the keys, or stand above it in a narrow
  // pane.
  for (let row = keysAt; row >= Math.max(0, keysAt - 3); row -= 1) {
    const labels = [
      ...buttonsOf(rows[row]).matchAll(/[^\s┃│](?:\S| (?=\S))*/g),
    ];
    if (labels.length < 2) continue;
    const chosen = labels.filter((label) => {
      const cell = colors(row, label.index);
      return cell && cell.bg !== panel.bg;
    });
    if (chosen.length === 1) put(rows, row, chosen[0].index - 1);
    return;
  }
}

function markList(
  rows: string[],
  keysAt: number,
  from: number,
  colors: ReadColors,
): void {
  const chosen: { row: number; column: number }[] = [];
  for (let row = keysAt - 1; row >= from; row -= 1) {
    const found = /^(\s*[┃│]\s+)(\d+\.\s+(?:\[.\]\s+)?)\S/.exec(rows[row]);
    if (!found) continue;
    const column = found[1].length;
    const number = colors(row, column);
    const label = colors(row, column + found[2].length);
    // Its number is faint and its label plain, unless it is the chosen one.
    if (number && label && number.fg === label.fg) chosen.push({ row, column });
    if (rows[row].startsWith("1.", column)) break;
  }
  if (chosen.length === 1) put(rows, chosen[0].row, chosen[0].column - 1);
}
