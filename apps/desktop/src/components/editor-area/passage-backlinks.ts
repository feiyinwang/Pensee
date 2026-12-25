import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
  keymap,
} from "@codemirror/view";
import {
  type EditorState,
  type Extension,
  Facet,
  type Range,
  StateEffect,
  StateField,
  type Transaction,
} from "@codemirror/state";
import { listen } from "@tauri-apps/api/event";
import * as tauri from "@/lib/tauri";
import type { PageBacklink } from "@/lib/tauri";
import * as editorApi from "@/hooks/editor-api";
import { getWorkspaceRoot } from "@/hooks/workspace-api";
import { blockLinkPage } from "@/lib/block-refs";
import { getFileStem } from "@/lib/paths";
import {
  MEANING_PASSAGES_MIN,
  type Match,
  type MatchKind,
  type Passage,
  backlinkShown,
  linkInsertion,
  linkColumn,
  linkInsertionAt,
  linkMeaningText,
  linksTo,
  matchBacklinks,
  passageMeaningText,
  passagesIn,
  pathsLinked,
  plainText,
  termsIn,
  wordsBefore,
} from "@/lib/passage-match";
import { canonicalWikiTarget } from "@/lib/wiki-links";
import { useSettingsStore } from "@/stores/settings-store";
import { showEditorNotice } from "./editor-notice-store";
import { isInHiddenTab, tabColumnOf } from "./hidden-tab";
import "./passage-backlinks.css";

// Backlinks beside the passage they are about (SPECs/passage-backlinks-spec.md):
// a count at the right of each passage other notes link to this one about. A
// click opens them under the passage, where each can be added as a link. All of
// them, with those about no passage, are in the list under the title
// (`page-backlinks.tsx`), which draws from the same state.
//
// The count stands at the right edge of the text, on the passage's last line.
// The left margin holds the block grip and the H1–H6 labels, and at 24–64px it
// has no room for a second box beside them; the right one is clipped
// (prosemark-theme.css).

/** The note this editor shows. */
const pagePathFacet = Facet.define<() => string, () => string>({
  combine: (values) => values[0] ?? (() => ""),
});

/* -------------------------------------------------------------- the state */

/** The backlinks about one passage. */
interface Placed {
  /** The passage's range, carried through edits. */
  from: number;
  to: number;
  matches: readonly Match[];
}

export interface PassageBacklinks {
  placed: readonly Placed[];
  /** Backlinks no passage is clearly about: only the list under the title has
   *  them. */
  unmatched: readonly PageBacklink[];
  /** Linking notes this one already links to, wherever that is. */
  linked: readonly string[];
  /** Size of the meaning model when it could be downloaded, else null. */
  offer: number | null;
}

/** The passage whose list is open, and where the caret was put for **Insert**:
 *  in the passage when the list opened, or anywhere since. Null is the end of
 *  the passage: a caret left elsewhere earlier wasn't put there for this. */
type OpenList = { from: number; spot: number | null } | null;

interface AddedLink {
  text: string;
  at: number;
}

interface FieldValue extends PassageBacklinks {
  open: OpenList;
  /** Links added here since the note opened, by note path: what Undo takes
   *  out again. A link the writer typed has no Undo. */
  added: ReadonlyMap<string, AddedLink>;
  /** Download progress, 0 to 1; null when none runs. */
  progress: number | null;
}

export const setPassageBacklinks = StateEffect.define<PassageBacklinks>();
export const openBacklinks = StateEffect.define<OpenList>();
const setAdded = StateEffect.define<{ path: string; link: AddedLink | null }>();
const setProgress = StateEffect.define<number | null>();

const EMPTY: FieldValue = {
  placed: [],
  unmatched: [],
  linked: [],
  offer: null,
  open: null,
  added: new Map(),
  progress: null,
};

function updateValue(value: FieldValue, tr: Transaction): FieldValue {
  // Another note in this editor: nothing carries over. The plugin asks again.
  if (tr.isUserEvent("pensee.swap")) return EMPTY;
  let next = value;
  if (tr.docChanged && value.placed.length) {
    const placed: Placed[] = [];
    let open = value.open;
    for (const group of value.placed) {
      const from = tr.changes.mapPos(group.from, 1);
      const to = tr.changes.mapPos(group.to, 1);
      const isOpen = open !== null && open.from === group.from;
      if (from < to) placed.push({ ...group, from, to });
      if (isOpen && open) open = from < to ? { ...open, from } : null;
    }
    if (open && open.spot !== null) open = { ...open, spot: tr.changes.mapPos(open.spot, 1) };
    next = { ...next, placed, open };
  }
  if (tr.docChanged && value.added.size) {
    const added = new Map<string, AddedLink>();
    for (const [path, { text, at: before }] of value.added) {
      const at = tr.changes.mapPos(before, 1);
      // Gone when the writer deleted or changed it, or pressed ⌘Z.
      if (tr.newDoc.sliceString(at, at + text.length) === text) added.set(path, { text, at });
    }
    next = { ...next, added };
  }
  if (next.open && tr.selection && (tr.isUserEvent("select") || tr.isUserEvent("input"))) {
    const spot = tr.newSelection.main.head;
    if (spot !== next.open.spot) next = { ...next, open: { ...next.open, spot } };
  }
  for (const effect of tr.effects) {
    if (effect.is(setPassageBacklinks)) next = { ...next, ...effect.value };
    else if (effect.is(openBacklinks)) next = { ...next, open: effect.value };
    else if (effect.is(setProgress)) next = { ...next, progress: effect.value };
    else if (effect.is(setAdded)) {
      const added = new Map(next.added);
      if (effect.value.link === null) added.delete(effect.value.path);
      else added.set(effect.value.path, effect.value.link);
      next = { ...next, added };
    }
  }
  return next;
}

export const passageBacklinksField = StateField.define<{
  value: FieldValue;
  decorations: DecorationSet;
}>({
  create: () => ({ value: EMPTY, decorations: Decoration.none }),
  update(current, tr) {
    const value = updateValue(current.value, tr);
    if (value === current.value) return current;
    return { value, decorations: decorate(tr.state, value) };
  },
  provide: (field) => EditorView.decorations.from(field, (f) => f.decorations),
});

/* -------------------------------------------------------- what's drawn */

/** One linking note in an open list. */
interface Row {
  path: string;
  kind: MatchKind | null;
  lines: { above: string; says: string; terms: readonly string[] }[];
  /** Absent under the note, where there is no passage to add the link to. */
  action: "insert" | "undo" | "linked" | null;
}

const REASON: Record<MatchKind, string | null> = {
  named: "Links to this place",
  words: null,
  meaning: "Close in meaning",
  linked: null,
};

function rowsOf(
  matches: readonly { link: PageBacklink; kind: MatchKind | null; terms: readonly string[] }[],
  pageStem: string,
  action: (path: string) => Row["action"],
): Row[] {
  const byPath = new Map<string, Row>();
  for (const { link, kind, terms } of matches) {
    let row = byPath.get(link.path);
    if (!row) {
      byPath.set(
        link.path,
        (row = { path: link.path, kind, lines: [], action: action(link.path) }),
      );
    }
    // A line that is only the link says what it hangs from: not said twice.
    const says = backlinkShown(link, pageStem);
    const above = link.above.filter((place) => plainText(place, pageStem) !== says);
    row.lines.push({ above: above.join(" › "), says, terms });
  }
  return [...byPath.values()];
}

function decorate(state: EditorState, value: FieldValue): DecorationSet {
  const out: Range<Decoration>[] = [];
  const page = state.facet(pagePathFacet)();
  const stem = page ? getFileStem(page) : "";
  for (const { from, to, matches } of value.placed) {
    const text = state.doc.sliceString(from, to);
    const rows = rowsOf(matches, stem, (path) => {
      if (value.added.has(path)) return "undo";
      return linksTo(text, path) ? "linked" : "insert";
    });
    const left = rows.filter(
      (row) => row.action === "insert" && !value.linked.includes(row.path),
    ).length;
    const open = value.open?.from === from;
    out.push(Decoration.widget({ widget: new CountWidget(left, open), side: 1 }).range(to));
    if (!open) continue;
    out.push(
      Decoration.widget({
        widget: new ListWidget(rows, where(state, value.open!)),
        side: 2,
        block: true,
      }).range(to),
    );
    const shared = new Set(matches.flatMap((m) => m.terms));
    for (const { from: a, to: b } of mergedHits(text, shared)) {
      out.push(sharedWord.range(from + a, from + b));
    }
  }
  return Decoration.set(out, true);
}

/** Says where **Insert** puts a link. */
function where(state: EditorState, open: NonNullable<OpenList>): string {
  if (open.spot === null)
    return "Inserts at the end of this passage. Click in the text to move it.";
  const line = state.doc.lineAt(open.spot);
  const near = wordsBefore(line.text, linkColumn(line.text, open.spot - line.from));
  return near ? `Inserts at your cursor, after “${near}”` : "Inserts at your cursor";
}

const sharedWord = Decoration.mark({ class: "cm-shared-word" });

/** Nothing but space and commas between two shared words: they read as one
 *  phrase. */
const PHRASE_GAP_RE = /^[\s,，、]*$/;

/** Where any of `terms` stands in `text`, neighbours joined (Chinese pairs
 *  overlap). */
function mergedHits(text: string, terms: ReadonlySet<string>): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (const hit of termsIn(text)) {
    if (!terms.has(hit.term)) continue;
    const last = out[out.length - 1];
    if (last && (hit.from <= last.to || PHRASE_GAP_RE.test(text.slice(last.to, hit.from))))
      last.to = Math.max(last.to, hit.to);
    else out.push({ from: hit.from, to: hit.to });
  }
  return out;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A button that acts without taking the editor's focus or moving its caret. */
function button(className: string, text: string, act: () => void): HTMLButtonElement {
  const node = el("button", className, text);
  node.type = "button";
  node.addEventListener("mousedown", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  node.addEventListener("click", (event) => {
    event.stopPropagation();
    act();
  });
  return node;
}

function notes(count: number): string {
  return `${count} ${count === 1 ? "backlink" : "backlinks"}`;
}

class CountWidget extends WidgetType {
  constructor(
    readonly left: number,
    readonly open: boolean,
  ) {
    super();
  }

  eq(other: CountWidget): boolean {
    return this.left === other.left && this.open === other.open;
  }

  toDOM(view: EditorView): HTMLElement {
    const node = button("cm-passage-links", "", () => {
      const from = placedAt(view, view.posAtDOM(node));
      if (from === null) return;
      const caret = view.state.selection.main.head;
      const spot = from < caret && caret <= view.posAtDOM(node) ? caret : null;
      view.dispatch({ effects: openBacklinks.of(this.open ? null : { from, spot }) });
    });
    node.append(el("span", "wr-count-badge", this.left ? String(this.left) : "✓"));
    node.setAttribute("aria-expanded", String(this.open));
    const label = this.left ? `${notes(this.left)} about this` : "Every backlink here is linked";
    node.setAttribute("aria-label", label);
    node.title = label;
    return node;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** The start of the placed passage that ends at `pos`. */
function placedAt(view: EditorView, pos: number): number | null {
  const { placed } = view.state.field(passageBacklinksField).value;
  return placed.find((group) => group.to === pos)?.from ?? null;
}

/** What the linking note says, the words shared with the passage washed. */
function saysElement(line: Row["lines"][number]): HTMLElement {
  const says = el("p", "wr-passage-says");
  let at = 0;
  for (const hit of mergedHits(line.says, new Set(line.terms))) {
    says.append(line.says.slice(at, hit.from));
    says.append(el("mark", "cm-shared-word", line.says.slice(hit.from, hit.to)));
    at = hit.to;
  }
  says.append(line.says.slice(at));
  return says;
}

/** A card: what the note says first, then which note it is, and the button. */
function rowElement(row: Row, act?: (row: Row) => void): HTMLElement {
  const item = el("div", "wr-passage-row");
  const text = el("div", "wr-passage-text");
  // One line's place stands beside the note's name; several each keep theirs.
  const only = row.lines.length === 1 ? row.lines[0] : undefined;
  for (const line of row.lines) {
    text.append(saysElement(line));
    if (!only && line.above) text.append(el("p", "wr-passage-above", line.above));
  }
  const source = el("div", "wr-passage-source");
  const page = button("wr-passage-page", getFileStem(row.path), () => {
    void editorApi.openLinkedPage(row.path);
  });
  page.title = "Open page";
  source.append(page);
  if (only?.above) source.append(el("span", "wr-passage-above", only.above));
  const reason = row.kind && REASON[row.kind];
  if (reason) source.append(el("span", "wr-passage-reason", reason));
  text.append(source);
  item.append(text);
  if (row.action === "linked") item.append(el("span", "wr-passage-act", "Linked"));
  else if (row.action && act) {
    const action = button("wr-passage-act", row.action === "undo" ? "Undo" : "Insert", () =>
      act(row),
    );
    action.title = row.action === "undo" ? "Take the link out again" : "Link to this page";
    item.append(action);
  }
  return item;
}

/** Fades the list in on its first drawing only: it is redrawn as its buttons
 *  change. */
function enter(node: HTMLElement) {
  node.dataset.entering = "";
  requestAnimationFrame(() => requestAnimationFrame(() => delete node.dataset.entering));
}

class ListWidget extends WidgetType {
  private readonly key: string;

  constructor(
    readonly rows: readonly Row[],
    readonly where: string,
  ) {
    super();
    this.key = JSON.stringify([rows, where]);
  }

  eq(other: ListWidget): boolean {
    return this.key === other.key;
  }

  toDOM(view: EditorView): HTMLElement {
    const node = el("div", "cm-passage-list");
    node.append(el("div", "wr-passage-tray"));
    this.fill(node, view);
    enter(node);
    return node;
  }

  updateDOM(node: HTMLElement, view: EditorView): boolean {
    this.fill(node, view);
    view.requestMeasure();
    return true;
  }

  private fill(node: HTMLElement, view: EditorView) {
    node.firstElementChild!.replaceChildren(
      ...this.rows.map((row) =>
        rowElement(row, ({ path, action }) => {
          if (action === "undo") removeLink(view, path);
          else void addLink(view, path);
        }),
      ),
    );
    if (this.rows.some((row) => row.action === "insert")) {
      node.firstElementChild!.append(el("p", "wr-passage-where", this.where));
    }
  }

  get estimatedHeight(): number {
    return this.rows.reduce((sum, row) => sum + 50 + row.lines.length * 26, 58);
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/* -------------------------------------------------- the list under the title */

const listeners = new WeakMap<EditorView, Set<() => void>>();

/** Calls `changed` when the backlinks of the note in `view` do. */
export function watchBacklinks(view: EditorView, changed: () => void): () => void {
  const set = listeners.get(view) ?? new Set();
  listeners.set(view, set.add(changed));
  return () => void set.delete(changed);
}

export type PageBacklinks = Omit<FieldValue, "open" | "added">;

export function backlinksIn(view: EditorView | null): PageBacklinks {
  return view?.state.field(passageBacklinksField, false)?.value ?? EMPTY;
}

/** Every backlink of the note, in the note's order, then those about no
 *  passage. */
function allMatches({ placed, unmatched }: PageBacklinks): Match[] {
  return [
    ...placed.flatMap((group) => group.matches),
    ...unmatched.map((link) => ({ link, passage: null, kind: null, terms: [] })),
  ];
}

/** "3 backlinks", by linking note; null when there are none. */
export function backlinksLabel(value: PageBacklinks): string | null {
  const count = new Set(allMatches(value).map((m) => m.link.path)).size;
  return count ? notes(count) : null;
}

/** Fills `node` with every backlink of the note at `path`. */
export function drawBacklinks(
  node: HTMLElement,
  view: EditorView,
  path: string,
  value: PageBacklinks,
): void {
  const tray = el("div", "wr-passage-tray");
  const rows = rowsOf(allMatches(value), getFileStem(path), () => null);
  tray.append(...rows.map((row) => rowElement(row)));
  node.replaceChildren(tray);

  const { offer, progress } = value;
  if (progress === null && offer === null) return;
  const foot = el("div", "wr-page-backlinks-foot");
  const count = new Set(value.unmatched.map((link) => link.path)).size;
  foot.append(el("span", "", `${count} ${count === 1 ? "matches" : "match"} no passage`));
  if (progress !== null) {
    foot.append(el("span", "", `Downloading ${Math.round(progress * 100)}%`));
  } else if (offer !== null) {
    const mb = Math.round(offer / 1_000_000);
    const get = button("wr-passage-act", "Match by meaning too", () => void getModel(view));
    get.title = `Downloads a ${mb} MB model once. Your notes stay on this computer.`;
    foot.append(get, el("span", "", `${mb} MB, once`));
  }
  node.append(foot);
}

/* --------------------------------------------------- adding a link, and not */

/** The passage starting at `from`, as it reads now. */
function passageNow(view: EditorView, from: number): Passage | null {
  const group = view.state.field(passageBacklinksField).value.placed.find((g) => g.from === from);
  if (!group) return null;
  const [passage] = passagesIn(view.state.doc.sliceString(group.from, group.to));
  if (!passage) return null;
  return { ...passage, from, end: from + passage.end, to: from + passage.to };
}

/** How a link names the note at `path`: its bare name when no other note has
 *  it, else its path in the workspace. */
async function linkTarget(path: string): Promise<string> {
  const files = await tauri.fuzzySearch(getFileStem(path), 50);
  const file = files.find((f) => f.path === path);
  return file ? canonicalWikiTarget(file, files) : blockLinkPage(path, getWorkspaceRoot());
}

/** Links to the note at `path` from the open list: at the caret when it was put
 *  somewhere for that, else after the passage's last word. */
async function addLink(view: EditorView, path: string): Promise<void> {
  const page = view.state.facet(pagePathFacet)();
  let target: string;
  try {
    target = await linkTarget(path);
  } catch (error) {
    console.error("[backlinks] Failed to name the linking page:", error);
    showEditorNotice("Couldn't add the link. Try again.");
    return;
  }
  // The answer came back after an edit, or to another note.
  if (view.state.facet(pagePathFacet)() !== page) return;
  const { open, added } = view.state.field(passageBacklinksField).value;
  if (!open || added.has(path)) return;
  let change: { from: number; insert: string };
  if (open.spot === null) {
    const passage = passageNow(view, open.from);
    if (!passage || linksTo(passage.text, path)) return;
    change = linkInsertion(passage, target);
  } else {
    const line = view.state.doc.lineAt(open.spot);
    change = linkInsertionAt(line.text, open.spot - line.from, target);
    change.from += line.from;
  }
  view.dispatch({
    changes: change,
    // The caret goes on after the link, so the next one lands behind it.
    selection: open.spot === null ? undefined : { anchor: change.from + change.insert.length },
    effects: setAdded.of({ path, link: { text: change.insert, at: change.from } }),
    userEvent: "input.backlink",
  });
}

function removeLink(view: EditorView, path: string): void {
  const link = view.state.field(passageBacklinksField).value.added.get(path);
  if (!link) return;
  view.dispatch({
    changes: { from: link.at, to: link.at + link.text.length },
    effects: setAdded.of({ path, link: null }),
    userEvent: "delete.backlink",
  });
}

/* ---------------------------------------------------------------- the model */

/** Set once the model is asked about; dropped when a download changes it. */
let model: Promise<tauri.MeaningModel> | null = null;

function meaningModel(): Promise<tauri.MeaningModel> {
  model ??= tauri.meaningModel().catch((error: unknown) => {
    model = null;
    throw error;
  });
  return model;
}

async function getModel(view: EditorView): Promise<void> {
  const show = (progress: number | null) => {
    if (view.dom.isConnected) view.dispatch({ effects: setProgress.of(progress) });
  };
  show(0);
  let shown = 0;
  const stop = listen<{ received: number; total: number }>("meaning:progress", ({ payload }) => {
    const percent = Math.floor((payload.received / payload.total) * 100);
    if (percent !== shown) show((shown = percent) / 100);
  });
  try {
    await tauri.meaningModelDownload();
    model = null;
    for (const plugin of plugins) plugin.rematch();
  } catch (error) {
    console.error("[backlinks] Failed to download the meaning model:", error);
    showEditorNotice("The download stopped. Try again when you're online.");
  } finally {
    void stop.then((unlisten) => unlisten());
    show(null);
  }
}

/* --------------------------------------------------------------- the plugin */

/** The note is drawn first; its counts come a moment later. */
const OPEN_DELAY_MS = 150;
/** After typing pauses. */
const EDIT_DELAY_MS = 900;
/** Files change in bursts (a sync, a save). */
const DISK_DELAY_MS = 600;
/** Reading the meaning of a passage takes some milliseconds: a book-long note
 *  is matched by words only. */
const MEANING_PASSAGES_MAX = 400;

const plugins = new Set<PassageBacklinksPlugin>();
let stopWatching: (() => void) | null = null;

/** Notes change on disk through the app's own saves (another tab), through
 *  others' edits, and all at once when the first index ends. */
function watchNotes() {
  const all = () => {
    for (const plugin of plugins) plugin.refetch(DISK_DELAY_MS);
  };
  let dirty = dirtyPaths();
  const stopStore = editorApi.subscribeOpenFiles(() => {
    const now = dirtyPaths();
    const saved = [...dirty].filter((path) => !now.has(path));
    dirty = now;
    for (const plugin of plugins) {
      if (saved.some((path) => path !== plugin.path)) plugin.refetch(DISK_DELAY_MS);
    }
  });
  let on = isOn();
  const stopSettings = useSettingsStore.subscribe(() => {
    if (isOn() === on) return;
    on = !on;
    for (const plugin of plugins) plugin.refetch(0);
  });
  const events = [listen("fs:file-changed", all), listen("index:complete", all)];
  stopWatching = () => {
    stopStore();
    stopSettings();
    for (const event of events) void event.then((unlisten) => unlisten());
    stopWatching = null;
  };
}

function isOn(): boolean {
  const { settings } = useSettingsStore.getState();
  return settings["editor.passage-backlinks"] !== false;
}

function dirtyPaths(): Set<string> {
  const out = new Set<string>();
  for (const [path, file] of editorApi.getOpenFiles()) if (file.isDirty) out.add(path);
  return out;
}

class PassageBacklinksPlugin {
  path = "";
  private links: readonly PageBacklink[] = [];
  /** Asked for while the tab was hidden: answered when it shows. */
  private due = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private editTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped per question; an answer to an older one is dropped. */
  private generation = 0;
  private reveal: MutationObserver | null = null;

  constructor(readonly view: EditorView) {
    if (!plugins.size) watchNotes();
    plugins.add(this);
    this.refetch(OPEN_DELAY_MS);
  }

  update(update: ViewUpdate) {
    const before = update.startState.field(passageBacklinksField).value;
    if (before !== update.state.field(passageBacklinksField).value) {
      for (const changed of listeners.get(this.view) ?? []) changed();
    }
    if (update.transactions.some((tr) => tr.isUserEvent("pensee.swap"))) {
      this.links = [];
      this.path = "";
      this.generation++;
      this.refetch(OPEN_DELAY_MS);
      return;
    }
    const open = (state: EditorState) => state.field(passageBacklinksField).value.open;
    const closed = open(update.startState) !== null && open(update.state) === null;
    if (update.docChanged || closed) this.rematch(update.docChanged ? EDIT_DELAY_MS : 0);
  }

  /** Read the backlinks again, and place them. */
  refetch(delay: number) {
    this.due = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.watchReveal();
      if (!isInHiddenTab(this.view.dom)) void this.fetch();
    }, delay);
  }

  /** Place the backlinks known again: the text, or the model, changed. */
  rematch(delay = 0) {
    if (this.editTimer) clearTimeout(this.editTimer);
    this.editTimer = setTimeout(() => {
      this.editTimer = null;
      if (this.path) void this.place();
    }, delay);
  }

  /** A hidden tab does no work: it asks when it shows. */
  private watchReveal() {
    if (this.reveal) return;
    const column = tabColumnOf(this.view.dom);
    if (!column) return;
    this.reveal = new MutationObserver(() => {
      if (this.due && !column.hasAttribute("data-hidden")) this.refetch(OPEN_DELAY_MS);
    });
    this.reveal.observe(column, { attributes: true, attributeFilter: ["data-hidden"] });
  }

  private async fetch() {
    this.due = false;
    const path = this.view.state.facet(pagePathFacet)();
    const generation = ++this.generation;
    if (!path || !getWorkspaceRoot() || !isOn()) {
      this.links = [];
      this.show([], [], null);
      return;
    }
    try {
      const links = await tauri.pageBacklinks(path);
      if (generation !== this.generation) return;
      this.path = path;
      this.links = links;
    } catch (error) {
      console.error("[backlinks] Failed to find the notes that link here:", error);
      return;
    }
    await this.place();
  }

  private async place() {
    const { view, path, links } = this;
    const generation = ++this.generation;
    // Nothing moves while a list is open: the row being read or added stays
    // under the pointer. Closing it places them again.
    const busy = () =>
      generation !== this.generation || view.state.field(passageBacklinksField).value.open !== null;
    if (busy()) return;
    if (!links.length) return this.show([], [], null);

    const text = view.state.doc;
    const passages = passagesIn(text.toString());
    const matches = matchBacklinks(passages, links, path);
    const left = matches.flatMap((m, j) => (m.kind === null || m.kind === "linked" ? [j] : []));
    if (!left.length) return this.show(passages, matches, null);

    try {
      const { installed, bytes } = await meaningModel();
      if (busy() || view.state.doc !== text) return;
      const canPlace = passages.length >= MEANING_PASSAGES_MIN;
      this.show(passages, matches, installed || !canPlace ? null : bytes);
      if (!installed || !canPlace || passages.length > MEANING_PASSAGES_MAX) return;
      const scores = await tauri.closeInMeaning(
        passages.map(passageMeaningText),
        left.map((j) => linkMeaningText(links[j]!, path)),
      );
      // An edit since then has its own turn coming.
      if (!scores || busy() || view.state.doc !== text) return;
      const closeness = links.map((_, j) => scores[left.indexOf(j)] ?? null);
      this.show(passages, matchBacklinks(passages, links, path, closeness), null);
    } catch (error) {
      console.error("[backlinks] Failed to match by meaning:", error);
      if (!busy() && view.state.doc === text) this.show(passages, matches, null);
    }
  }

  private show(passages: readonly Passage[], matches: readonly Match[], offer: number | null) {
    const byPassage = new Map<number, Match[]>();
    const unmatched: PageBacklink[] = [];
    for (const match of matches) {
      if (match.passage === null) unmatched.push(match.link);
      else {
        const group = byPassage.get(match.passage);
        if (group) group.push(match);
        else byPassage.set(match.passage, [match]);
      }
    }
    const placed = [...byPassage]
      .sort(([a], [b]) => a - b)
      .map(([i, group]) => ({ from: passages[i]!.from, to: passages[i]!.to, matches: group }));
    const linked = pathsLinked(
      this.view.state.doc.toString(),
      matches.map((m) => m.link.path),
    );
    const { value } = this.view.state.field(passageBacklinksField);
    const same =
      JSON.stringify([placed, unmatched, linked, offer]) ===
      JSON.stringify([value.placed, value.unmatched, value.linked, value.offer]);
    if (!same) {
      this.view.dispatch({
        effects: setPassageBacklinks.of({ placed, unmatched, linked, offer }),
      });
    }
  }

  destroy() {
    this.generation++;
    plugins.delete(this);
    if (!plugins.size) stopWatching?.();
    if (this.timer) clearTimeout(this.timer);
    if (this.editTimer) clearTimeout(this.editTimer);
    this.reveal?.disconnect();
  }
}

export function passageBacklinks(getFilePath: () => string): Extension {
  return [
    pagePathFacet.of(getFilePath),
    passageBacklinksField,
    ViewPlugin.fromClass(PassageBacklinksPlugin),
    keymap.of([
      {
        key: "Escape",
        run: (view) => {
          if (view.state.field(passageBacklinksField).value.open === null) return false;
          view.dispatch({ effects: openBacklinks.of(null) });
          return true;
        },
      },
    ]),
  ];
}
