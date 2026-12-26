import { GHOSTTY_CELL_WIDE, ghosttyColorsEqual, type GhosttySnapshot } from "./core";

// The PTY doesn't publish its echo flag. Only trust a short run of exact, visible
// echoes at an ordinary shell prompt. Never probe by sending extra input.
export class PredictiveEcho {
  private pending = "";
  private lastEcho = "";
  private timer: number | null = null;

  private constructor(
    private readonly row: number,
    private column: number,
    private readonly expire: () => void,
  ) {
    this.refresh();
  }

  static start(snapshot: GhosttySnapshot, key: string, expire: () => void): PredictiveEcho | null {
    const { cursorX, cursorY } = snapshot;
    const line = snapshot.rowData[cursorY];
    if (
      !line ||
      line.isWrapContinuation ||
      !/^[a-zA-Z0-9]$/.test(key) ||
      !/^[$#%❯]$/.test(line.cells[cursorX - 2]?.text ?? "") ||
      line.cells[cursorX - 1]?.text !== " " ||
      /password|passphrase|passcode|secret|token|verification|pin\b/i.test(line.text)
    )
      return null;
    return new PredictiveEcho(cursorY, cursorX, expire);
  }

  private refresh(): void {
    this.dispose();
    this.timer = window.setTimeout(this.expire, 1000);
  }

  dispose(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  enqueue(key: string, cols: number): boolean {
    if (
      !/^[ -~]$/.test(key) ||
      this.pending.length >= 32 ||
      this.column + this.pending.length + 1 >= cols
    )
      return false;
    this.pending += key;
    return true;
  }

  reconcile(data: string): boolean {
    if (!data) return true;
    if (!this.pending.startsWith(data)) return false;
    this.pending = this.pending.slice(data.length);
    this.column += data.length;
    this.lastEcho = data.slice(-1);
    this.refresh();
    return true;
  }

  // Only the renderer sees these copies. Ghostty, selection and links always
  // use the original cells, even if the shell never echoes another byte.
  project(snapshot: GhosttySnapshot): GhosttySnapshot | null {
    const line = snapshot.rowData[this.row];
    if (
      !line ||
      !snapshot.cursorVisible ||
      snapshot.cursorY !== this.row ||
      snapshot.cursorX !== this.column ||
      line.cells
        .slice(this.column)
        .some((cell) => cell.text !== "" || cell.wide !== GHOSTTY_CELL_WIDE.narrow)
    )
      return null;
    if (!this.lastEcho) return snapshot;
    const echoed = line.cells[this.column - 1];
    if (
      !echoed ||
      echoed.text !== this.lastEcho ||
      echoed.invisible ||
      ghosttyColorsEqual(echoed.foreground, echoed.background)
    )
      return null;
    if (this.pending.length === 0) return snapshot;

    const cells = [...line.cells];
    for (let i = 0; i < this.pending.length; i++) {
      cells[this.column + i] = { ...echoed, text: this.pending.charAt(i) };
    }
    const rowData = [...snapshot.rowData];
    rowData[this.row] = { ...line, cells };
    return { ...snapshot, cursorX: this.column + this.pending.length, rowData };
  }
}
