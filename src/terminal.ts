import { emitKeypressEvents } from "node:readline";
import { stdin, stdout } from "node:process";
import { stripVTControlCharacters } from "node:util";

type Key = { name?: string; ctrl?: boolean; meta?: boolean };
type Row<T> = { value: T; label: string; detail?: string; keywords?: string };

export function clean(text: string) {
  return stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

const coloured = !process.env.NO_COLOR && process.env.TERM !== "dumb";
function color(sequence: string, value: string) {
  return coloured ? `\x1b[${sequence}m${value}\x1b[0m` : value;
}

function fit(text: string, size: number) {
  const chars = Array.from(clean(text));
  return chars.length > size ? chars.slice(0, size - 1).join("") + "…" : chars.join("");
}

export class Terminal {
  private repaint = () => {};
  private readonly rawBefore = stdin.isRaw;

  constructor() {
    if (!stdin.isTTY || !stdout.isTTY) throw new Error("Open an interactive terminal to use Majestic TUI.");
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    stdout.write("\x1b[?1049h\x1b[?25l");
    stdout.on("resize", this.resize);
  }

  private readonly resize = () => this.repaint();

  close() {
    stdout.off("resize", this.resize);
    stdin.setRawMode(this.rawBefore);
    stdin.pause();
    stdout.write("\x1b[?25h\x1b[?1049l");
  }

  private width() { return Math.max(12, (stdout.columns || 80) - 2); }

  private draw(title: string, lines: string[], help?: string) {
    stdout.write(
      "\x1b[H\x1b[2J" +
      color("1;36", fit("MAJESTIC  /  " + title, this.width())) + "\r\n\r\n" +
      lines.join("\r\n") + (help ? "\r\n\r\n" + fit(help, this.width()) : ""),
    );
  }

  status(title: string, text: string, help?: string) {
    this.repaint = () => this.draw(title, text.split("\n").slice(0, Math.max(1, (stdout.rows || 24) - 6))
      .map(line => fit(line, this.width())), help);
    this.repaint();
  }

  choose<T>(title: string, rows: Row<T>[], { filter = false, message = "", empty = "Nothing to show." } = {}) {
    let selected = 0;
    let query = "";
    const matching = () => {
      const term = query.toLowerCase();
      return rows.filter(row => !filter || `${row.label} ${row.detail ?? ""} ${row.keywords ?? ""}`.toLowerCase().includes(term));
    };
    const draw = () => {
      const visible = matching();
      const max = Math.max(1, (stdout.rows || 24) - 7 - (filter ? 2 : 0) - (message ? 2 : 0));
      const start = Math.max(0, Math.min(selected - Math.floor(max / 2), visible.length - max));
      const lines = [
        ...(message ? [fit(message, this.width()), ""] : []),
        ...(filter ? [fit("Filter  " + (query || "Type to search"), this.width()), ""] : []),
        ...visible.slice(start, start + max).map((row, index) => {
          const focused = start + index === selected;
          const text = fit(row.detail ? `${row.label}  ·  ${row.detail}` : row.label, this.width() - 4);
          return focused ? color("1;36", "›  " + text) : "   " + text;
        }),
        ...(visible.length ? [] : [fit(query ? "No matches. Clear or change the filter." : empty, this.width())]),
      ];
      const count = visible.length > max ? `  ${selected + 1}/${visible.length}` : "";
      this.draw(title, lines, "↑ ↓ Move   Enter Select   Esc Back" + count);
    };
    return this.input<T>(draw, (text, key, done) => {
      const visible = matching();
      if (key.name === "return" && visible[selected]) return done(visible[selected].value);
      if (key.name === "up") selected = Math.max(0, selected - 1);
      if (key.name === "down") selected = Math.max(0, Math.min(visible.length - 1, selected + 1));
      if (filter && key.name === "backspace") { query = Array.from(query).slice(0, -1).join(""); selected = 0; }
      if (filter && text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(text)) {
        query = (query + clean(text)).slice(0, 80);
        selected = 0;
      }
      draw();
    });
  }

  ask(title: string, prompt: string, { secret = false, max = 4096 } = {}) {
    let value = "";
    const draw = () => this.draw(title, [fit(prompt, this.width()),
      color("1;36", "›  " + fit(secret ? "*".repeat(value.length) : value, this.width() - 4))],
    "Enter Continue   Esc Back");
    return this.input<string>(draw, (text, key, done) => {
      if (key.name === "return" && value.trim()) return done(value);
      if (key.name === "backspace") value = Array.from(value).slice(0, -1).join("");
      if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(text)) value = (value + clean(text)).slice(0, max);
      draw();
    });
  }

  private input<T>(draw: () => void, handle: (text: string, key: Key, done: (result?: T) => void) => void) {
    this.repaint = draw;
    draw();
    return new Promise<T | undefined>(resolve => {
      const done = (result?: T) => { stdin.off("keypress", onKey); this.repaint = () => {}; resolve(result); };
      const onKey = (text: string, key: Key = {}) => {
        if (key.name === "escape" || (key.ctrl && key.name === "c")) done();
        else handle(text, key, done);
      };
      stdin.on("keypress", onKey);
    });
  }

  async cancellable<T>(task: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    const onKey = (_text: string, key: Key = {}) => {
      if (key.name === "escape" || (key.ctrl && key.name === "c")) controller.abort();
    };
    stdin.on("keypress", onKey);
    try { return await task(controller.signal); }
    finally { stdin.off("keypress", onKey); }
  }
}
