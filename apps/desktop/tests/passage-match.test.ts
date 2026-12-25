import { describe, expect, it } from "vite-plus/test";
import {
  type Passage,
  backlinkSays,
  backlinkShown,
  linkColumn,
  linkInsertion,
  linkInsertionAt,
  linksTo,
  matchBacklinks,
  passagesIn,
  pathsLinked,
  plainText,
  termsIn,
  wordsBefore,
} from "../src/lib/passage-match";
import type { PageBacklink } from "../src/lib/tauri";

const PAGE = "/v/Sleep.md";

function link(text: string, extra: Partial<PageBacklink> = {}): PageBacklink {
  return { path: "/v/Log.md", line: 1, text, fragment: null, above: [], below: [], ...extra };
}

const NOTE = `Sleep is not lost time.

## Memory

During deep sleep the hippocampus replays the day. ^ab12

- Naps under thirty minutes leave no grogginess
  - 午睡之后背单词更快
- Caffeine blocks adenosine for hours

## Temperature

A cold bedroom around 18 degrees works best.
Warm feet help too.
`;

const matched = (links: PageBacklink[], vectors: Parameters<typeof matchBacklinks>[3] = null) => {
  const passages = passagesIn(NOTE);
  return matchBacklinks(passages, links, PAGE, vectors).map((m) => ({
    text: m.passage === null ? null : plainText(passages[m.passage]!.text),
    kind: m.kind,
    terms: m.terms,
  }));
};

describe("passagesIn", () => {
  it("takes each paragraph and list item, with the headings above", () => {
    const passages = passagesIn(NOTE);
    expect(passages.map((p) => plainText(p.text))).toEqual([
      "Sleep is not lost time.",
      "During deep sleep the hippocampus replays the day.",
      "Naps under thirty minutes leave no grogginess",
      "午睡之后背单词更快",
      "Caffeine blocks adenosine for hours",
      "A cold bedroom around 18 degrees works best. Warm feet help too.",
    ]);
    expect(passages[1]).toMatchObject({ headings: ["Memory"], id: "ab12" });
    expect(passages[5]!.headings).toEqual(["Temperature"]);
  });

  it("ends a passage before its block id", () => {
    const passage = passagesIn(NOTE)[1]!;
    expect(NOTE.slice(passage.end, passage.to)).toBe(" ^ab12");
  });

  it("leaves out what the writer didn't write as prose", () => {
    const text = [
      "```js",
      "const a = 1;",
      "```",
      "| a | b |",
      "<div>x</div>",
      "---",
      "![[photo.png]]",
      "$$",
      "x^2",
      "$$",
      "> [!note] Title",
      "> said",
      "- ",
      "- a pen line ^ai-e-bbbb",
      "last",
    ].join("\n");
    expect(passagesIn(text).map((p) => p.text)).toEqual(["> said", "last"]);
  });
});

describe("termsIn", () => {
  it("reads words by their stem and Chinese by pairs, common ones left out", () => {
    expect(termsIn("The naps are good").map((t) => t.term)).toEqual(["nap"]);
    expect(termsIn("我的午睡").map((t) => t.term)).toEqual(["午睡"]);
    expect(termsIn("memories")[0]!.term).toBe(termsIn("memory")[0]!.term);
  });

  it("says where each word is", () => {
    const text = "so caffeine, 午睡";
    expect(termsIn(text).map((t) => text.slice(t.from, t.to))).toEqual(["caffeine", "午睡"]);
  });
});

describe("matchBacklinks", () => {
  it("puts a link that names a place there", () => {
    expect(matched([link("see [[Sleep#^ab12]]", { fragment: "^ab12" })])[0]).toMatchObject({
      text: "During deep sleep the hippocampus replays the day.",
      kind: "named",
    });
    expect(matched([link("[[Sleep#Temperature]]", { fragment: "Temperature" })])[0]).toMatchObject({
      text: "A cold bedroom around 18 degrees works best. Warm feet help too.",
      kind: "named",
    });
  });

  it("picks the best passage under the heading a link names", () => {
    const [m] = matched([link("no caffeine after noon [[Sleep#memory]]", { fragment: "memory" })]);
    expect(m).toMatchObject({ text: "Caffeine blocks adenosine for hours", kind: "named" });
  });

  it("matches by a word few passages have, in either language", () => {
    const got = matched([
      link("- coffee has caffeine, see [[Sleep]]"),
      link("- 今天午睡了半小时 [[Sleep]]"),
    ]);
    expect(got[0]).toMatchObject({ kind: "words", terms: ["caffein"] });
    expect(got[1]).toMatchObject({ text: "午睡之后背单词更快", kind: "words", terms: ["午睡"] });
  });

  it("doesn't take the page's own name, or a word that is everywhere, as a match", () => {
    expect(matched([link("sleep more [[Sleep]]")])[0]).toMatchObject({ text: null, kind: null });
    const passages = passagesIn("budget one\n\nbudget two\n\nbudget three\n\nbudget four\n");
    const [m] = matchBacklinks(passages, [link("the budget [[Sleep]]")], PAGE);
    expect(m!.passage).toBeNull();
  });

  it("leaves a link unmatched when two passages fit equally", () => {
    const passages = passagesIn(
      "alpha\n\nalpha\n\nb1 beta\n\nc1 gamma\n\nd1 delta\n\ne1 eps\n\nf1 x\n\ng1 y\n",
    );
    const [m] = matchBacklinks(passages, [link("alpha [[Sleep]]")], PAGE);
    expect(m!.passage).toBeNull();
  });

  it("reads a link alone on its line by what is around it", () => {
    const bare = link("- [[Sleep]]", { above: ["Friday", "caffeine"], below: [] });
    expect(backlinkSays(bare, "Sleep")).toBe("caffeine");
    expect(backlinkShown(bare, "Sleep")).toBe("caffeine");
    expect(backlinkShown(link("- less coffee, see [[Sleep]]"), "Sleep")).toBe(
      "less coffee, see Sleep",
    );
    expect(matched([bare])[0]!.text).toBe("Caffeine blocks adenosine for hours");
    const nested = link("- [[Sleep]]", { above: ["caffeine"], below: ["bedroom was too cold"] });
    expect(matched([nested])[0]!.text).toContain("cold bedroom");
  });

  it("falls back to meaning, only when one passage stands out", () => {
    const links = [link("zzz [[Sleep]]"), link("qqq [[Sleep]]"), link("www [[Sleep]]")];
    const got = matched(links, [
      [0, 0.1, 0, -0.1, 0.6, 0.1],
      [0.5, 0.49, 0, 0, 0, 0],
      [0.1, 0, 0, 0, 0, 0],
    ]);
    expect(got[0]).toMatchObject({ text: "Caffeine blocks adenosine for hours", kind: "meaning" });
    expect(got[1]).toMatchObject({ kind: null });
    expect(got[2]).toMatchObject({ kind: null });
  });

  it("keeps a link with the passage that already links back", () => {
    const passages = passagesIn("one\n\ntwo [[Log]]\n\nthree\n");
    const [m] = matchBacklinks(passages, [link("zzz [[Sleep]]")], PAGE);
    expect(m).toMatchObject({ passage: 1, kind: "linked" });
  });
});

describe("links", () => {
  it("knows a passage links to a note by name, path or alias", () => {
    expect(linksTo("a [[log|x]]", "/v/Log.md")).toBe(true);
    expect(linksTo("a [[Daily/Log]]", "/v/Daily/Log.md")).toBe(true);
    expect(linksTo("a [[Old/Log]]", "/v/Daily/Log.md")).toBe(false);
    expect(linksTo("a [[Logs]]", "/v/Log.md")).toBe(false);
  });

  it("adds a link after the last word, before the block id", () => {
    const passage: Passage = passagesIn("Text here. ^ab12")[0]!;
    expect(linkInsertion(passage, "Log")).toEqual({ from: 10, insert: " [[Log]]" });
  });
});

describe("a link put at the caret", () => {
  const put = (marked: string) => {
    const column = marked.indexOf("|");
    const line = marked.replace("|", "");
    const { from, insert } = linkInsertionAt(line, column, "Log");
    return line.slice(0, from) + insert + line.slice(from);
  };

  it("takes a space on each side that needs one", () => {
    expect(put("Sleep| comes late.")).toBe("Sleep [[Log]] comes late.");
    expect(put("Sleep |comes late.")).toBe("Sleep [[Log]] comes late.");
    expect(put("Sleep comes late|.")).toBe("Sleep comes late [[Log]].");
    expect(put("(|)")).toBe("([[Log]])");
    expect(put("|")).toBe("[[Log]]");
  });

  it("stays out of marks, ids, links and code", () => {
    expect(put("|- [ ] Sleep")).toBe("- [ ] [[Log]] Sleep");
    expect(put("|## Sleep")).toBe("## [[Log]] Sleep");
    expect(put("Sleep ^ab|c123")).toBe("Sleep [[Log]] ^abc123");
    expect(put("See [[Na|ps]] first")).toBe("See [[Naps]] [[Log]] first");
    expect(put("Run `a |b` now")).toBe("Run `a b` [[Log]] now");
    expect(linkColumn("- ", 0)).toBe(2);
  });

  it("is named by the words before it", () => {
    expect(wordsBefore("- Sleep comes late", 7)).toBe("Sleep");
    expect(wordsBefore("One two three four five six seven eight", 39)).toBe(
      "… four five six seven eight",
    );
    expect(wordsBefore("- ", 2)).toBe("");
  });
});

it("finds the notes a text links to", () => {
  expect(
    pathsLinked("a [[Log]] and [[Naps|n]]", ["/v/Log.md", "/v/Soil.md", "/v/Naps.md"]),
  ).toEqual(["/v/Log.md", "/v/Naps.md"]);
});
