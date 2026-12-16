import type { IBuffer, IBufferCell, IBufferLine, Terminal } from '@xterm/headless';
import type { SerializeAddon } from '@xterm/addon-serialize';
import { terminalSize, type Run } from './types.js';

/**
 * Cutting a stored terminal replay down to its newest part; ControlStore decides when and stores the result. A cut
 * replay must still draw the screen the whole replay drew: full-screen agent CLIs (Claude Code, Codex, Antigravity) draw
 * their frame, input box and status line once and afterwards only rewrite what changed, so the newest part alone would
 * leave those rows blank. replayCut() therefore puts the screen the dropped part left in front of the kept part.
 */

/** Escape sequences that carry a string (OSC, DCS, SOS, PM, APC): they run until BEL (OSC) or the next ESC (the string terminator). */
const STRING_SEQUENCES = new Set([']', 'P', 'X', '^', '_']);
/**
 * The index after the escape sequence that starts with the ESC at `escape` (0 for none), as xterm.js parses it: a
 * control sequence ends at its final byte, a string at BEL or the next ESC; another ESC, CAN or SUB cuts any sequence short.
 * A sequence still open where the text ends ends there.
 */
function sequenceEnd(text: string, escape: number): number {
  if (escape < 0) return 0;
  const kind = text[escape + 1];
  if (kind === undefined) return text.length;
  const string = STRING_SEQUENCES.has(kind), control = kind === '[';
  for (let index = escape + (string || control ? 2 : 1); index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0x1b) return index;
    if (code === 0x18 || code === 0x1a) return index + 1;
    if (string) { if (kind === ']' && code === 0x07) return index + 1; continue; }
    // C0 controls inside a sequence are carried out without ending it; DEL is ignored.
    if (code < 0x20 || code === 0x7f) continue;
    // Parameters and intermediates (a control sequence), or intermediates (any other escape sequence), come before the final byte.
    if (code <= (control ? 0x3f : 0x2f)) continue;
    return index + 1;
  }
  return text.length;
}
const highSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const lowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
/**
 * Where a replay cut near `from` begins, so the kept part is parsed as it was inside the whole replay: at the next
 * escape sequence within 256 characters (an ESC ends whatever sequence came before it), else at the next line start
 * outside an escape sequence, else at the first character outside one. A surrogate pair is never split.
 */
function replayBoundary(text: string, from: number): number {
  if (from >= text.length) return text.length;
  const escape = text.indexOf('\u001b', from);
  if (escape >= 0 && escape < from + 256) return escape;
  // Plain text around `from`, unless the last sequence before it is still open there (a long title or hyperlink).
  let cut = Math.max(from, from > 0 ? sequenceEnd(text, text.lastIndexOf('\u001b', from - 1)) : 0);
  if (escape >= 0 && cut >= escape) return escape;
  const line = text.indexOf('\n', cut);
  if (line >= 0 && line < from + 256 && (escape < 0 || line < escape)) return line + 1;
  if (cut > 0 && cut < text.length && lowSurrogate(text.charCodeAt(cut)) && highSurrogate(text.charCodeAt(cut - 1))) cut++;
  return cut;
}
/** DEC private modes that change how output is drawn, with their defaults: alternate screen, origin mode, autowrap, cursor visibility. */
const DISPLAY_MODES: Record<string, 'h' | 'l'> = { 47: 'l', 1047: 'l', 1049: 'l', 6: 'l', 7: 'h', 25: 'h' };
const ALTERNATE_SCREEN = new Set(['47', '1047', '1049']);
/**
 * The sequences that restore the drawing state `dropped` leaves behind: the alternate screen, the scroll region and the
 * other display modes it changed. Agent CLIs switch to the alternate screen when they start, so without them a cut
 * replay of a full-screen agent would be drawn into the normal screen and fill the scrollback with redrawn frames.
 */
function displayState(dropped: string): string {
  let alternate = '', region = '';
  const modes = new Map<string, string>();
  for (const [sequence, privateMode, parameters, final] of dropped.matchAll(/\u001b\[(\?)?([\d;]*)([hlr])/g)) {
    if (final === 'r') { if (!privateMode) region = parameters ? sequence : ''; continue; }
    if (!privateMode) continue;
    for (const mode of parameters!.split(';')) {
      if (ALTERNATE_SCREEN.has(mode)) { alternate = final === 'h' ? `\u001b[?${mode}h` : ''; region = ''; }
      else if (mode in DISPLAY_MODES) modes.set(mode, final!);
    }
  }
  return alternate + region + [...modes].filter(([mode, value]) => value !== DISPLAY_MODES[mode]).map(([mode, value]) => `\u001b[?${mode}${value}`).join('');
}
/**
 * The last `limit` characters of a replay, without a terminal emulator: the cut starts at a boundary (see replayBoundary)
 * and the kept part starts with the display state the dropped part left (see displayState). What a full-screen agent
 * drew only before the cut, such as a footer it never redrew, is lost; replayCut() keeps it and falls back to this.
 */
export function replayTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let cut = replayBoundary(text, text.length - limit), state = displayState(text.slice(0, cut));
  // The restored state takes room from the kept part: the cut moves on, to a boundary again, until both fit.
  while (cut < text.length && state.length + text.length - cut > limit) { cut = replayBoundary(text, text.length - limit + state.length); state = displayState(text.slice(0, cut)); }
  return state.length + text.length - cut <= limit ? state + text.slice(cut) : '';
}

/** What of a run decides how the Agent Console draws its replay. */
export type ReplayRun = Pick<Run, 'cols' | 'rows' | 'terminalResizes' | 'terminalMode'>;
type TerminalResize = NonNullable<Run['terminalResizes']>[number];
/** The recorded sizes the Agent Console redraws a replay with (control-ui/terminal.js, replayWithSizes): none while there was only one. */
const consoleResizes = (run: ReplayRun): readonly TerminalResize[] => (run.terminalResizes?.length ?? 0) > 1 ? run.terminalResizes! : [];
/** Text fed to the emulator per write: it parses queued writes in slices of about 12 ms and lets timers and I/O run between them. */
const WRITE_PIECE = 32_768;
/** Most attempts to find a cut that leaves room for the screen in front of it; each moves the cut on. */
const CUT_ATTEMPTS = 8;

/**
 * The terminal as the serializer gets to see it: every line as wide as the screen. Once the screen gets narrower,
 * xterm.js keeps the cells it hides (they show again if it widens), and SerializeAddon would write them out, so on a new
 * terminal they would wrap onto the next rows. Read-only views; the terminal itself stays as it is.
 */
function visibleCells(terminal: Terminal): Terminal {
  const line = (item: IBufferLine | undefined): IBufferLine | undefined => item && item.length > terminal.cols ? new Proxy(item, { get: (target, key) => key === 'length' ? terminal.cols : Reflect.get(target, key) }) : item;
  const buffer = (item: IBuffer): IBuffer => new Proxy(item, { get: (target, key) => key === 'getLine' ? (y: number) => line(target.getLine(y)) : Reflect.get(target, key) });
  const buffers = { get normal() { return buffer(terminal.buffer.normal); }, get alternate() { return buffer(terminal.buffer.alternate); }, get active() { return buffer(terminal.buffer.active); } };
  return new Proxy(terminal, { get: (target, key) => key === 'buffer' ? buffers : Reflect.get(target, key) });
}

/** xterm.js's color modes (the bits of IAttributeData.getFgColorMode()): the 16-color palette, the 256-color palette, RGB. */
const PALETTE_16 = 0x1000000, PALETTE_256 = 0x2000000, RGB = 0x3000000, COLOR_MODE = 0x3000000;
/** xterm.js's internal text style of a cell or of the pen (IAttributeData), as far as redrawing it needs. */
interface Attributes {
  getFgColorMode(): number; getFgColor(): number; getBgColorMode(): number; getBgColor(): number; getUnderlineStyle(): number; hasExtendedAttrs(): number;
  isBold(): number; isDim(): number; isItalic(): number; isBlink(): number; isInverse(): number; isInvisible(): number; isStrikethrough(): number; isOverline(): number;
  extended: { underlineStyle: number; underlineColor: number; urlId: number; clone(): Attributes['extended'] };
}
/** The internals of a headless terminal that hold the pen and the hyperlinks; SerializeAddon reads the pen the same way. */
type TerminalCore = { _inputHandler?: { _curAttrData?: Attributes }; _oscLinkService?: { getLinkData(id: number): { id?: string; uri: string } | undefined } };
const terminalCore = (terminal: Terminal): TerminalCore | undefined => (terminal as unknown as { _core?: TerminalCore })._core;
/**
 * SGR parameters that select a color in `mode` (as getFgColorMode() reports it) with the 256-color/RGB parameter
 * `extended` (38, 48 or 58), keeping the palette the replay chose: `basic` gives the parameters of the 16-color palette.
 */
function colorParameters(mode: number, color: number, extended: number, basic?: readonly [number, number]): number[] {
  if (mode === PALETTE_16 && basic) return [color < 8 ? basic[0] + color : basic[1] + color - 8];
  if (mode === PALETTE_16 || mode === PALETTE_256) return [extended, 5, color & 0xff];
  if (mode === RGB) return [extended, 2, (color >>> 16) & 0xff, (color >>> 8) & 0xff, color & 0xff];
  return [];
}
/**
 * The SGR sequence that sets the text style `attributes` from a reset: every flag, both colors and the underline with its
 * color. The underline is the replay's own (SGR 4): while a hyperlink is open xterm.js also reports a dashed underline,
 * which belongs to the link (see hyperlink) and would otherwise outlast it.
 */
function textStyle(attributes: Attributes): string {
  const linked = attributes.hasExtendedAttrs() && attributes.extended.urlId;
  let underline = attributes.getUnderlineStyle();
  if (underline && linked) { const own = attributes.extended.clone(); own.urlId = 0; underline = own.underlineStyle; }
  const flags: Array<[number, number]> = [[attributes.isBold(), 1], [attributes.isDim(), 2], [attributes.isItalic(), 3], [attributes.isBlink(), 5], [attributes.isInverse(), 7], [attributes.isInvisible(), 8], [attributes.isStrikethrough(), 9], [attributes.isOverline(), 53]];
  const parameters: Array<number | string> = [0, ...flags.filter(([set]) => set).map(([, parameter]) => parameter)];
  if (underline) parameters.push(underline === 1 ? 4 : `4:${underline}`);
  const underlineColor = attributes.hasExtendedAttrs() ? attributes.extended.underlineColor : 0;
  parameters.push(...colorParameters(attributes.getFgColorMode(), attributes.getFgColor(), 38, [30, 90]), ...colorParameters(attributes.getBgColorMode(), attributes.getBgColor(), 48, [40, 100]), ...colorParameters(underlineColor & COLOR_MODE, underlineColor & 0xffffff, 58));
  return `\u001b[${parameters.join(';')}m`;
}
/** The OSC 8 sequence that opens the hyperlink `attributes` belong to, '' for none. */
function hyperlink(core: TerminalCore | undefined, attributes: Attributes): string {
  const link = attributes.hasExtendedAttrs() && attributes.extended.urlId ? core?._oscLinkService?.getLinkData(attributes.extended.urlId) : undefined;
  return link ? `\u001b]8;${link.id ? `id=${link.id}` : ''};${link.uri}\u001b\\` : '';
}
/**
 * The cells of the screen `buffer` shows that are part of a hyperlink, drawn again with their link and style over the
 * screen SerializeAddon wrote: the addon writes no hyperlinks, and draws a link's dashed underline as a solid one. The
 * cursor is left where it was, and so are the modes that change where and how text is printed (origin, insert) when
 * `modes` says the addon has set them already.
 */
function linkedCells(terminal: Terminal, buffer: IBuffer, modes: boolean): string {
  const core = terminalCore(terminal);
  let text = '', open = '', style = '', next = -1;
  for (let y = 0; y < terminal.rows; y++) {
    const line = buffer.getLine(buffer.baseY + y);
    for (let x = 0; line && x < terminal.cols; x++) {
      // getCell() hands out xterm.js's internal cell data, which has the internal attributes too.
      const cell = line.getCell(x) as unknown as (Attributes & IBufferCell) | undefined, link = cell && cell.getWidth() && cell.getChars() ? hyperlink(core, cell) : '';
      if (!cell || !link) continue;
      if (y * terminal.cols + x !== next) text += `\u001b[${y + 1};${x + 1}H`;
      const cellStyle = textStyle(cell);
      if (cellStyle !== style) text += style = cellStyle;
      if (link !== open) text += open = link;
      text += cell.getChars(); next = y * terminal.cols + x + cell.getWidth();
    }
  }
  if (!text) return '';
  const { originMode, insertMode } = modes ? terminal.modes : { originMode: false, insertMode: false };
  return `\u001b7${originMode ? '\u001b[?6l' : ''}${insertMode ? '\u001b[4l' : ''}${text}\u001b]8;;\u001b\\${insertMode ? '\u001b[4h' : ''}${originMode ? '\u001b[?6h' : ''}\u001b8`;
}
/**
 * The text style and hyperlink the kept part of a cut replay goes on printing with: the style the dropped part left set
 * (see textStyle) and the hyperlink it left open. SerializeAddon restores the style too, but with a link's underline.
 */
function penState(terminal: Terminal): string {
  const core = terminalCore(terminal), pen = core?._inputHandler?._curAttrData;
  return pen ? textStyle(pen) + hyperlink(core, pen) : '\u001b[0m';
}

/** The emulator and its serializer, loaded when a replay is first cut: the CLI and a service that cuts nothing never load them. */
async function emulator() {
  const [headless, serialize] = await Promise.all([import('@xterm/headless'), import('@xterm/addon-serialize')]);
  return { Terminal: headless.default.Terminal, SerializeAddon: serialize.default.SerializeAddon };
}
type Emulator = Awaited<ReturnType<typeof emulator>>;

/**
 * xterm.js without the DOM (the Agent Console's emulator) fed a replay from its start, the way the console draws it:
 * the same parsing options and scrollback, the size recorded at the replay's start and each recorded resize where it falls.
 */
class ReplayScreen {
  private readonly terminal: Terminal;
  private readonly serializer: SerializeAddon;
  private readonly resizes: TerminalResize[];
  private fed = 0;
  private resized = 0;
  constructor(xterm: Emulator, private readonly text: string, private readonly start: number, run: ReplayRun) {
    const resizes = consoleResizes(run), initial = resizes.filter((resize) => resize.offset <= start).at(-1) ?? resizes[0] ?? terminalSize(run);
    this.resizes = resizes.filter((resize) => resize.offset > start);
    this.terminal = new xterm.Terminal({ cols: initial.cols, rows: initial.rows, scrollback: 5000, convertEol: run.terminalMode !== 'pty', allowProposedApi: true });
    // The addon is typed against @xterm/xterm; the headless Terminal offers it the same API.
    this.serializer = new xterm.SerializeAddon();
    this.serializer.activate(visibleCells(this.terminal) as unknown as Parameters<SerializeAddon['activate']>[0]);
  }
  /** Feeds the replay up to `to`. A resize recorded right at `to` is applied once more text follows, as the console does. */
  async feed(to: number): Promise<void> {
    while (this.fed < to) {
      const resize = this.resizes[this.resized], at = resize ? resize.offset - this.start : Infinity;
      if (at <= this.fed) { try { this.terminal.resize(resize!.cols, resize!.rows); } catch { /* Keeps its size, as the console does. */ } this.resized++; continue; }
      const until = Math.min(to, at), data = this.text.slice(this.fed, until);
      await new Promise<void>((resolve) => { for (let index = 0; index < data.length; index += WRITE_PIECE) this.terminal.write(data.slice(index, index + WRITE_PIECE), index + WRITE_PIECE >= data.length ? resolve : undefined); });
      this.fed = until;
    }
  }
  /**
   * The screen drawn so far as text that draws it again in a new terminal: the visible rows of the normal and the
   * alternate screen with their colors, which one is active, the cursor and the modes (SerializeAddon), the hyperlinks on
   * both screens (see linkedCells), then the scroll region and a hidden cursor, which the addon leaves out, and last the
   * text style and hyperlink the kept part goes on printing with (see penState). `scrollback` rows above the normal
   * screen come first.
   */
  snapshot(scrollback: number): string {
    let text = this.serializer.serialize({ scrollback });
    // The addon switches to the alternate screen with the normal screen's last colors still set, but draws the alternate
    // screen as if from the default colors; the switch would also clear the alternate screen in them. Cells hold no ESC.
    const alternate = text.indexOf('\u001b[?1049h');
    if (alternate >= 0) text = `${text.slice(0, alternate)}${linkedCells(this.terminal, this.terminal.buffer.normal, false)}\u001b[0m${text.slice(alternate)}`;
    text += linkedCells(this.terminal, this.terminal.buffer.active, true);
    // The addon itself reads the current colors from the same internals; without them the region is not restored.
    const core = (this.terminal as unknown as { _core?: { buffer?: { scrollTop?: unknown; scrollBottom?: unknown }; coreService?: { isCursorHidden?: unknown } } })._core;
    const top = core?.buffer?.scrollTop, bottom = core?.buffer?.scrollBottom, cursor = this.terminal.buffer.active, origin = this.terminal.modes.originMode;
    const region = typeof top === 'number' && typeof bottom === 'number' && (top > 0 || bottom < this.terminal.rows - 1);
    if (region) text += `\u001b[${top + 1};${bottom + 1}r`;
    // Setting the region, like the origin mode the addon sets last, moves the cursor home; it goes back to its place.
    if (region || origin) text += `\u001b[${cursor.cursorY - (origin && typeof top === 'number' ? top : 0) + 1};${cursor.cursorX + 1}H`;
    if (core?.coreService?.isCursorHidden === true) text += '\u001b[?25l';
    return text + penState(this.terminal);
  }
  dispose(): void { this.terminal.dispose(); }
}

/**
 * At most the last `limit` characters of a replay that starts at stream offset `start`, drawing the same final screen as
 * the whole replay: the screen the dropped part left (see ReplayScreen.snapshot), then the kept part from a boundary (see
 * replayBoundary). The Agent Console applies a run's recorded resizes by their offset from where the replay it gets
 * starts, so the cut moves on until no resize falls inside the screen in front of it. This renders up to a megabyte of
 * output (tens of milliseconds, in slices that yield to the event loop); without the emulator it falls back to replayTail().
 */
export async function replayCut(text: string, start: number, limit: number, run: ReplayRun): Promise<string> {
  if (text.length <= limit) return text;
  let screen: ReplayScreen | undefined;
  try {
    screen = new ReplayScreen(await emulator(), text, start, run);
    const resizes = consoleResizes(run);
    for (let cut = replayBoundary(text, text.length - limit), attempt = 0; cut < text.length && attempt < CUT_ATTEMPTS; attempt++) {
      await screen.feed(cut);
      // A resize after the cut reflows the normal screen and pulls rows back from above it, up to the new height.
      const later = resizes.filter((resize) => resize.offset >= start + cut), snapshot = screen.snapshot(Math.max(0, ...later.map((resize) => resize.rows)));
      const replayStart = start + cut - snapshot.length;
      const inside = resizes.filter((resize) => resize.offset > replayStart && resize.offset < start + cut).at(-1);
      const needed = Math.max(text.length - limit, inside ? inside.offset - start : 0) + snapshot.length;
      if (cut >= needed) return snapshot + text.slice(cut);
      // The screen a little further on may take a little more room.
      cut = replayBoundary(text, needed + Math.ceil(snapshot.length / 8) + 1024);
    }
  } catch { /* The emulator failed or could not be loaded; the plain cut below still keeps the newest output. */ }
  finally { screen?.dispose(); }
  return replayTail(text, limit);
}
