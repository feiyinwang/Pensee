# Backlinks beside the passage

## Ask

People read backlinks to check which of them are about which part of the text, and maybe to add one there as a link. A list of backlinks sorted by note doesn't answer that. Each passage of a note shows how many backlinks are about it; opening the count shows them under the passage, and one click links to the note they come from.

## Behaviour

- A passage is a paragraph, a quote or one list item. When other notes link to this one about it, a small badge stands at the right edge of the text, on its last line: the number of notes this one doesn't link to yet, or ✓ when it links to every one.
- Clicking the count opens the backlinks under the passage, in a grey tray with a card per linking note: what the line says, under it the note's name (opens it) and the headings and items the line sits under, and the button at the right. The words the passage and the backlink share are washed in ink on both sides, never in a colour. Escape, or the count again, closes it. One list is open at a time.
- **Insert** adds `[[Note]]` where the caret was put: in this passage before the list opened, or anywhere while it is open. With no such caret it goes after the passage's last word, before any ` ^id`. The last line of the tray says which ("Inserts at your cursor, after “Slugs come”"). The link gets a space on each side that needs one, stays out of list marks, ids, code and other links, and the caret moves on behind it. The button becomes **Undo**, wherever the link went; ⌘Z works too. A link that was already in the passage reads **Linked**: taking out what the writer typed is not this button's job.
- The note's total ("3 backlinks ›", by linking note) is quiet text under the title, after the properties. Clicking it lists every backlink there, those that match no passage too; it only lists them, with no **Insert**. It arrives without moving the text. A note nothing links to shows nothing.
- Settings → Editor → **Backlinks beside passages** turns it off.

### Why the count isn't in the left margin

The first design had it there, in the slot of the H1–H6 labels. The block grip's chip stands in the same 24px on hover, and the margin is 24–64px wide (32px in columns), so there is no second slot. The user pointed it out on 2026-12-25. It then stood after the passage's last word, and the user asked for a badge on the right (2026-12-25): one column to run the eye down. It floats inside the text column, so a full last line pushes it to the line below rather than under it.

### Why Insert goes to the caret

It first always added the link at the end of the passage. In a real vault half the links stand alone on their line and the rest are spread over the start, middle and end of one, so no fixed place is right; the user picked "put the caret first, then Insert" from a clickable prototype (2026-12-25). A caret left somewhere else before the list opened doesn't count: the link would land out of sight.

### Why the total is quiet

It was a badge for a few hours (2026-12-25). The user found the list of all backlinks of little use: most of its lines are only the link, and it repeats links they made themselves. It stays because most notes have no other place that shows their backlinks.

### Why the total isn't under the note

In a real vault about three in four backlinks match no passage (2026-12-25), mostly because the note is short or the linking line is only the link. Listed under the note, those looked like no backlinks at all.

## Matching

`lib/passage-match.ts`, pure and unit tested. Strongest evidence first; the first that settles it wins:

1. **Named.** `[[Page#^id]]` belongs to that block. `[[Page#Heading]]` belongs to that section: its best passage by words, else its first.
2. **Words.** The passage sharing the most telling words, when it leads the next one by a quarter. A word counts by how few passages have it; the page's own name, common words, and words in over a quarter of the passages count nothing. English is read by stem, Chinese and Japanese by pairs of characters.
3. **Meaning.** See below.
4. **Linked.** The passage that already links back.

Otherwise the backlink matches no passage and says so. A wrong count costs more trust than a missing one.

A daily note often has the link alone on its line. Such a line is read by the items nested under it, else by the item it hangs from, with the headings above as weaker context.

### By meaning

Words can't pair 午睡 with "nap". A small text model can: paraphrase-multilingual-MiniLM-L12-v2 (int8 ONNX, 135 MB with its tokenizer, Apache 2.0), run on the CPU by `rten` in Rust (`commands/meaning.rs`), so it is the same code on macOS and Windows.

- **Opt-in.** Nothing downloads by itself. The note's full list offers **Match by meaning too** with the size, in notes of three passages or more: with fewer there is no average to measure from. The model goes in the app's data folder. Note text never leaves the computer.
- **Only for what's left.** Only backlinks the first two steps didn't settle are measured.
- **Relative.** Every backlink is about the note's subject, so raw scores are all high. Models of this size also put texts in one language close together whatever they say. So each text is measured from the average of the texts in its own script, Chinese and Japanese or the rest. A passage must be close (`MEANING_MIN`) and lead the next one (`MEANING_LEAD`).
- **Checked** on 6 made-up notes mixing Chinese and English (2026-12-25), by meaning alone. Three were used to choose the model and the rule; on the other three, of 21 lines about a passage, 18 were placed right, 3 were left unmatched, and none was placed wrong; neither was any of the 9 lines about nothing in the note. multilingual-e5-small, the first choice, placed 5 of 23 right on the first three. gte-multilingual-base did a little better at 340 MB.
- **Light.** Two threads, off the UI thread. The model is loaded for a batch and dropped after it; vectors are kept in memory. Notes over 400 passages are matched by words only.

## Where backlinks come from

`page_backlinks` (`commands/backlinks.rs`) finds lines linking to the page by the same rule as `resolveWikiLink`: a bare name only when one note has it, else the path. It picks notes with the line index (`search.rs`), so a scan only `stat`s each note and never waits on iCloud. Frontmatter, code, HTML and the pen's own lines don't count. The newest 300 lines are kept.

It runs 150ms after a note opens, and when another note is saved, a file changes outside the app, or the index finishes. A hidden tab waits until it shows. Edits here re-place the known backlinks 900ms after typing stops. Nothing moves while a list is open.

## Limits

- Text inside column rows, tables and callout titles gets no count.
- How many matches are right in a real vault is unmeasured. If over a fifth of the matches on ten real notes are plainly wrong, move the backlinks to a side list instead.
- A backlink belongs to one passage, even when it is about two.
