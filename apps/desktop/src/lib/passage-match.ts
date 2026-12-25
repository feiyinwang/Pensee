// Which passage of a note each backlink is about (SPECs/passage-backlinks-spec.md).
// Pure text functions; the editor wiring is in `passage-backlinks.ts`.
//
// Four kinds of evidence, strongest first. A backlink no kind settles stays
// unmatched: a wrong count beside a passage costs more trust than a missing one.
//
// 1. named: the link names the place itself, `[[Page#Heading]]` or `[[Page#^id]]`.
// 2. words: they share words few of the note's other passages have.
// 3. meaning: closest in meaning by a clear margin (vectors, when there are any).
// 4. linked: the passage already links back to the note the backlink is in.

import { getFileStem } from "./paths";
import type { PageBacklink } from "./tauri";
import { BLOCK_ID_AT_END_RE } from "./block-refs";
import { WIKI_LINK_RE, parseWikiLink } from "./wiki-links";

export interface Passage {
  from: number;
  /** Where a link added to the passage goes: after its last word, before any
   *  ` ^id`. */
  end: number;
  /** End of its last line. */
  to: number;
  /** Its markdown, `[from, end)`. */
  text: string;
  /** The headings it sits under, outermost first. */
  headings: readonly string[];
  /** Its block id, if any. */
  id: string | null;
}

const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const ITEM_RE = /^(\s*)(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/;
const FENCE_RE = /^\s*(```+|~~~+|\$\$)/;
/** Lines that aren't the writer's prose: tables, HTML, rules, callout heads,
 *  lone embeds. */
const SKIP_RE =
  /^\s*(?:\||<|(?:[-*_][ \t]*){3,}$|>\s*\[!|!\[\[[^\]]*\]\]\s*$|!\[[^\]]*\]\([^)]*\)\s*$)/;
const PEN_LINE_RE = / \^ai-[a-z0-9]-[a-z0-9]{4}[ \t]*$/i;

/** The passages of a note: each paragraph, quote and list item with words in
 *  it. A list item is a passage of its own, so a note kept as an outline gets
 *  its backlinks beside the line they are about. */
export function passagesIn(text: string): Passage[] {
  const out: Passage[] = [];
  const trail: { level: number; title: string }[] = [];
  let open: { from: number; to: number; quote: boolean } | null = null;
  let fence: string | null = null;

  const close = () => {
    if (!open) return;
    const { from, to } = open;
    open = null;
    const raw = text.slice(from, to);
    const id = BLOCK_ID_AT_END_RE.exec(raw);
    const body = (id ? raw.slice(0, id.index) : raw).trimEnd();
    if (!/[\p{L}\p{N}]/u.test(plainText(body))) return;
    out.push({
      from,
      to,
      end: from + body.length,
      text: body,
      headings: trail.map((h) => h.title),
      id: id?.[1] ?? null,
    });
  };

  let at = 0;
  for (const line of text.split("\n")) {
    const from = at;
    const to = at + line.length;
    at = to + 1;
    const fenceMark = FENCE_RE.exec(line)?.[1]?.slice(0, 2) ?? null;
    if (fence !== null) {
      if (fenceMark === fence) fence = null;
      continue;
    }
    if (fenceMark !== null) {
      close();
      // `$$x$$` on one line opens and closes itself.
      if (!(fenceMark === "$$" && /\$\$.*\$\$\s*$/.test(line))) fence = fenceMark;
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      close();
      const level = heading[1]!.length;
      while (trail.length && trail[trail.length - 1]!.level >= level) trail.pop();
      trail.push({ level, title: plainText(heading[2]!) });
      continue;
    }
    if (!line.trim() || SKIP_RE.test(line) || PEN_LINE_RE.test(line)) {
      close();
      continue;
    }
    const quote = /^\s*>/.test(line);
    if (ITEM_RE.test(line) || !open || (open as { quote: boolean }).quote !== quote) {
      close();
      open = { from, to, quote };
    } else {
      (open as { to: number }).to = to;
    }
  }
  close();
  return out;
}

/** Markdown read as words: markers, ids and link targets gone. `without` names
 *  a page (its stem) whose links say nothing and are left out. */
export function plainText(markdown: string, without?: string): string {
  const drop = without?.toLowerCase();
  return markdown
    .replace(BLOCK_ID_AT_END_RE, "")
    .replace(WIKI_LINK_RE, (_all, embed: string, inner: string) => {
      const link = parseWikiLink(inner);
      if (drop !== undefined && linkStem(link.path) === drop) return " ";
      return embed ? " " : (link.alias ?? link.path.split("/").pop() ?? "");
    })
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .split("\n")
    .map((line) =>
      line
        .replace(/^[\s>]*/, "")
        .replace(ITEM_RE, "")
        .replace(/^#{1,6}[ \t]+/, ""),
    )
    .join(" ")
    .replace(/[*_~`=]{1,3}/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function linkStem(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).toLowerCase();
}

/** Whether `markdown` links to the note at `path`. */
export function linksTo(markdown: string, path: string): boolean {
  if (!markdown.includes("[[")) return false;
  const stem = getFileStem(path).toLowerCase();
  for (const match of markdown.matchAll(WIKI_LINK_RE)) {
    const target = parseWikiLink(match[2]!).path.toLowerCase();
    if (target.includes("/")) {
      if (
        path
          .toLowerCase()
          .replace(/\.(?:md|markdown)$/, "")
          .endsWith(`/${target}`)
      )
        return true;
    } else if (target === stem) return true;
  }
  return false;
}

/** What a backlink's line says. A link alone on its line says what is nested
 *  under it, else the list item it hangs from. */
export function backlinkSays(link: PageBacklink, pageStem: string): string {
  const own = plainText(link.text, pageStem);
  if (/[\p{L}\p{N}]/u.test(own)) return own;
  const below = plainText(link.below.join("\n"), pageStem);
  if (below) return below;
  return plainText(link.above[link.above.length - 1] ?? "", pageStem);
}

/** A backlink's line as the list shows it: the sentence whole, its link to
 *  this page read as the page's name. */
export function backlinkShown(link: PageBacklink, pageStem: string): string {
  const alone = !/[\p{L}\p{N}]/u.test(plainText(link.text, pageStem));
  return alone ? backlinkSays(link, pageStem) : plainText(link.text);
}

/* ------------------------------------------------------------------ words */

export interface TermHit {
  term: string;
  from: number;
  to: number;
}

// Scripts written without spaces are read two characters at a time.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const WORD_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}])+/gu;

const ENGLISH_COMMON = new Set(
  (
    "about above after again against all almost also always and another any anything are around because " +
    "been before being below between both but came can cannot come could did does doing done down during each " +
    "either else even ever every everything few for from get gets getting give goes going good got had has have " +
    "having her here hers him his how into isn its itself just keep kind know last least less let like little " +
    "long look lot made make makes making many may maybe might mine more most much must need never new next not " +
    "nothing now off often one only onto other our ours out over own people really same see seem should show since " +
    "some something soon still such take than that the their them then there these they thing think this those " +
    "though through time today too two under until upon use used using very want was way week well went were what " +
    "when where whether which while who whole whom whose why will with within without work would year yes yet you your"
  ).split(" "),
);
/** Characters that join or point rather than name. */
const HAN_JOINING = new Set("的了是在我你他她它们这那和就也都与及或而被把吗呢吧啊着很还又");
const HAN_COMMON = new Set(
  (
    "可以 时候 因为 所以 什么 怎么 自己 没有 如果 但是 觉得 知道 问题 东西 一个 一些 一样 一下 一直 一起 " +
    "不是 不会 不能 不要 不同 已经 然后 现在 今天 明天 昨天 需要 应该 可能 能够 比较 非常 其实 之后 之前 " +
    "以后 以前 通过 进行 开始 出来 起来 下来 只是 只有 虽然 还有 为了 关于 这样 那样 大家 事情 方面 情况"
  ).split(" "),
);

/** A word without its common English ending: "naps" and "nap" are one term.
 *  The same endings as `word_stem` in search.rs. */
function stem(word: string): string {
  for (const suffix of ["ings", "ing", "ied", "ies", "ed", "es", "s", "y", "e"]) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 3) {
      return word.slice(0, -suffix.length);
    }
  }
  return word;
}

/** The words of `text` that could tell passages apart, with where they are. */
export function termsIn(text: string): TermHit[] {
  const out: TermHit[] = [];
  for (const match of text.matchAll(WORD_RE)) {
    const run = match[0];
    const at = match.index;
    if (UNSPACED.test(run)) {
      for (let i = 0; i + 2 <= run.length; i++) {
        const pair = run.slice(i, i + 2);
        if (HAN_COMMON.has(pair) || HAN_JOINING.has(pair[0]!) || HAN_JOINING.has(pair[1]!))
          continue;
        out.push({ term: pair, from: at + i, to: at + i + 2 });
      }
      continue;
    }
    const word = run.toLowerCase();
    if (word.length < 3 || /^\p{N}+$/u.test(word) || ENGLISH_COMMON.has(word)) continue;
    out.push({ term: stem(word), from: at, to: at + run.length });
  }
  return out;
}

function termSet(text: string): Set<string> {
  return new Set(termsIn(text).map((hit) => hit.term));
}

/* --------------------------------------------------------------- matching */

export type MatchKind = "named" | "words" | "meaning" | "linked";

export interface Match {
  link: PageBacklink;
  /** Index into the passages; null when no passage is clearly the one. */
  passage: number | null;
  kind: MatchKind | null;
  /** The words both sides share, for `words` and `named` matches. */
  terms: readonly string[];
}

/** How close each link is to each passage in meaning (`closeInMeaning` in
 *  tauri.ts), by link; null for a link that wasn't measured. */
export type Closeness = readonly (readonly number[] | null)[];

/** A best passage this much better than the next one is the one. */
const WORDS_LEAD = 1.25;
/** A word in more of the passages than this names the note's subject, not a
 *  part of it. */
const COMMON_SHARE = 0.25;
/** What the headings above say counts, but less than the line itself. */
const CONTEXT_WEIGHT = 0.4;
/** Closeness past what every pair in this note shares (`close_in_meaning` in meaning.rs). */
const MEANING_MIN = 0.25;
const MEANING_LEAD = 0.05;
/** Too few passages to tell "close" from "about the same subject". */
export const MEANING_PASSAGES_MIN = 3;

export function matchBacklinks(
  passages: readonly Passage[],
  links: readonly PageBacklink[],
  pagePath: string,
  closeness: Closeness | null = null,
): Match[] {
  const page = getFileStem(pagePath);
  const words = new WordMatcher(passages, page);
  return links.map((link, j) => {
    const says = words.link(link);
    const match = (passage: number, kind: MatchKind): Match => ({
      link,
      passage,
      kind,
      terms: words.shared(says, passage),
    });

    const named = passagesNamed(passages, link.fragment);
    if (named.length) return match(words.best(says, named)?.passage ?? named[0]!, "named");

    const best = words.best(says);
    if (best?.clear) return match(best.passage, "words");

    const near = standsOut(closeness?.[j] ?? null);
    if (near !== null) return match(near, "meaning");

    const linked = passages.findIndex((p) => linksTo(p.text, link.path));
    if (linked !== -1) return match(linked, "linked");
    return { link, passage: null, kind: null, terms: [] };
  });
}

/** The passages a link's `#fragment` names: the block with that id, or
 *  everything under that heading. */
function passagesNamed(passages: readonly Passage[], fragment: string | null): number[] {
  if (!fragment) return [];
  if (fragment.startsWith("^")) {
    const at = passages.findIndex((p) => p.id === fragment.slice(1));
    return at === -1 ? [] : [at];
  }
  // `[[Page#Part#Section]]` names the last one.
  const title = plainText(fragment.slice(fragment.lastIndexOf("#") + 1)).toLowerCase();
  return passages.flatMap((p, i) => (p.headings.some((h) => h.toLowerCase() === title) ? [i] : []));
}

interface LinkWords {
  own: ReadonlySet<string>;
  context: ReadonlySet<string>;
}

function passagesByTerm(terms: readonly ReadonlySet<string>[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  terms.forEach((set, i) => {
    for (const term of set) {
      const at = out.get(term);
      if (at) at.push(i);
      else out.set(term, [i]);
    }
  });
  return out;
}

class WordMatcher {
  private readonly own: Set<string>[];
  /** The passages each word is in, and those under a heading with it: a link
   *  is held only against passages it shares a word with. */
  private readonly inText: ReadonlyMap<string, readonly number[]>;
  private readonly inHeadings: ReadonlyMap<string, readonly number[]>;
  private readonly title: ReadonlySet<string>;

  constructor(
    passages: readonly Passage[],
    private readonly page: string,
  ) {
    this.title = termSet(page);
    this.own = passages.map((p) => termSet(plainText(p.text)));
    this.inText = passagesByTerm(this.own);
    this.inHeadings = passagesByTerm(passages.map((p) => termSet(p.headings.join(" "))));
  }

  link(link: PageBacklink): LinkWords {
    return {
      own: termSet(backlinkSays(link, this.page)),
      context: termSet(plainText(link.above.join("\n"), this.page)),
    };
  }

  /** How much `term` narrows it down: 0 for the note's subject. */
  private weight(term: string): number {
    if (this.title.has(term)) return 0;
    const spread = this.inText.get(term)?.length ?? 0;
    const count = this.own.length;
    if (spread > Math.max(1, count * COMMON_SHARE)) return 0;
    return Math.log(1 + count / Math.max(1, spread));
  }

  shared(words: LinkWords, passage: number): string[] {
    const own = this.own[passage]!;
    return [...words.own, ...words.context].filter((t) => own.has(t) && this.weight(t) > 0);
  }

  best(words: LinkWords, among?: readonly number[]): { passage: number; clear: boolean } | null {
    const scores = new Map<number, { score: number; direct: number }>();
    const add = (passage: number, weight: number, direct: boolean) => {
      const entry = scores.get(passage) ?? { score: 0, direct: 0 };
      entry.score += weight;
      if (direct) entry.direct += weight;
      scores.set(passage, entry);
    };
    for (const term of words.own) {
      const weight = this.weight(term);
      if (weight === 0) continue;
      for (const i of this.inText.get(term) ?? []) add(i, weight, true);
      for (const i of this.inHeadings.get(term) ?? []) {
        if (!this.own[i]!.has(term)) add(i, CONTEXT_WEIGHT * weight, false);
      }
    }
    for (const term of words.context) {
      const weight = CONTEXT_WEIGHT * this.weight(term);
      if (weight === 0 || words.own.has(term)) continue;
      for (const i of this.inText.get(term) ?? []) add(i, weight, false);
    }

    let best = -1;
    let top = 0;
    let next = 0;
    let evidence = 0;
    // In the note's order, so that the earlier of two equals is the best one.
    for (const i of among ?? [...scores.keys()].sort((a, b) => a - b)) {
      const { score, direct } = scores.get(i) ?? { score: 0, direct: 0 };
      if (score > top) {
        next = top;
        top = score;
        best = i;
        evidence = direct;
      } else if (score > next) next = score;
    }
    if (best === -1) return null;
    return { passage: best, clear: evidence > 0 && top >= next * WORDS_LEAD };
  }
}

/** The passage closest in meaning, or null when none stands out. */
function standsOut(scores: readonly number[] | null): number | null {
  if (!scores || scores.length < MEANING_PASSAGES_MIN) return null;
  let best = -1;
  let top = -Infinity;
  let next = -Infinity;
  scores.forEach((score, i) => {
    if (score > top) {
      next = top;
      top = score;
      best = i;
    } else if (score > next) next = score;
  });
  return top >= MEANING_MIN && top - next >= MEANING_LEAD ? best : null;
}

/** Longest text worth embedding: a passage says what it is about by then. */
const EMBED_MAX = 600;

/** What each passage and each link is embedded as: what it says, nothing around
 *  it. A heading in front of every line pulls them all together. */
export function passageMeaningText(passage: Passage): string {
  return plainText(passage.text).slice(0, EMBED_MAX);
}

export function linkMeaningText(link: PageBacklink, pagePath: string): string {
  return backlinkSays(link, getFileStem(pagePath)).slice(0, EMBED_MAX);
}

/* ---------------------------------------------------------------- linking */

/** The edit that links `passage` to a note: ` [[target]]` after its last word. */
export function linkInsertion(passage: Passage, target: string): { from: number; insert: string } {
  return { from: passage.end, insert: ` [[${target}]]` };
}

/** What stands before a line's own words: indent, quote, item and heading marks. */
const LINE_MARKS_RE = /^[\s>]*(?:(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?(?:#{1,6}[ \t]+)?/;
/** Marks a link must not be put inside: links, embeds and inline code. */
const WHOLE_RE = /!?\[\[[^\]]*\]\]|!?\[[^\]]*\]\([^)]*\)|`[^`]+`/g;

/** The nearest column to `column` where a link reads as part of the line:
 *  after its marks, before its ` ^id`, never inside another link or code. */
export function linkColumn(line: string, column: number): number {
  const id = BLOCK_ID_AT_END_RE.exec(line);
  const last = id ? line.slice(0, id.index).trimEnd().length : line.length;
  const first = Math.min(LINE_MARKS_RE.exec(line)![0].length, last);
  const at = Math.max(first, Math.min(column, last));
  for (const whole of line.matchAll(WHOLE_RE)) {
    const end = whole.index + whole[0].length;
    if (whole.index < at && at < end) return end;
  }
  return at;
}

/** The edit that links to a note at `column` of `line`, a space on each side
 *  that needs one. `from` counts from the start of the line. */
export function linkInsertionAt(
  line: string,
  column: number,
  target: string,
): { from: number; insert: string } {
  const from = linkColumn(line, column);
  const before = from > 0 && !/[\s([{“‘"'（「《]/.test(line[from - 1]!) ? " " : "";
  const after = /^[\p{L}\p{N}[]/u.test(line.slice(from)) ? " " : "";
  return { from, insert: `${before}[[${target}]]${after}` };
}

const NEAR_MAX = 28;

/** The words of `line` just before `column`, for saying where that is. */
export function wordsBefore(line: string, column: number): string {
  const said = plainText(line.slice(0, column));
  if (said.length <= NEAR_MAX) return said;
  const cut = said.slice(-NEAR_MAX);
  const space = cut.indexOf(" ");
  return `… ${space === -1 ? cut : cut.slice(space + 1)}`;
}

/** Those of `paths` that `markdown` links to anywhere. */
export function pathsLinked(markdown: string, paths: Iterable<string>): string[] {
  const links = (markdown.match(WIKI_LINK_RE) ?? []).join(" ");
  return links ? [...new Set(paths)].filter((path) => linksTo(links, path)) : [];
}
