# Linked blocks (block embeds)

## Goal

Show a block from one page (a paragraph, a list item, a heading, a picture) in another page, and let the user edit it right there. The edit changes the original page: the two places are one block. Opening a page that holds linked blocks, or typing anywhere, must not get slower.

## Storage

Obsidian's syntax, so the files stay portable markdown and Obsidian reads them the same way:

- The source block ends with ` ^id` (six base-36 characters): `Pack the tent ^k3x9q2`.
- Any page shows it with `![[Page#^id]]`. `Page` is the page's stem when it sits at the workspace root, otherwise its workspace-relative path (`notes/Trip`), which `resolveWikiLink` reads directly, so a stem two folders share still resolves. `![[#^id]]` means the same page.

What counts as the block (`findBlock` in `lib/block-refs.ts`):

- **A bullet (list item)** is its line plus everything nested under it: the following lines indented deeper than its marker, including blank lines between them. Copying a bullet copies its subtree, as in RemNote. Its id ends the bullet's own line, which is also where Obsidian reads it. In an embed you can add, edit or remove children. A new sibling bullet is refused, because it would fall outside the block. Where the id goes on write-back follows the new text (`withIdMarker`), so a bullet that gains its first child keeps the id on the bullet line.
- **A paragraph** (pictures included) is the id line plus the lines above it, up to a blank line, a heading, a fence, or a line that starts its own block. The id always goes after the paragraph's last line.
- **A heading** is its own line.

Fences, tables, HTML blocks, column rows and rules can't be linked in v1, because a ` ^id` on their last line would change what they are. Obsidian puts the id on its own line under them, and that's the follow-up.

## Behaviour

- **Copy link to block** in the block handle menu gives the block an id (once; one undo removes it again) and copies `![[Page#^id]]`. A notice says so.
- Pasted or typed, `![[Page#^id]]` renders as the block itself, looking like an ordinary block of the page: same text column, type and line height, with no frame and no margin rule. Its inner editor opts out of page-editor styling with `data-inline-editor`. It also resets the scroller and selection-layer `clip-path`, whose page-width inset would otherwise cut off the embed's right side. The only sign it's linked is a ↗ at its right edge while it's hovered or focused, in 24px reserved for it; clicking the ↗ opens the source page.
- **Pasted as a list item** (`  - ![[Page#^id]]`), the host line's bullet is the marker. The embedded item's own marker (`- `, `6. `, a task box) is hidden and atomic, and its first line drops its hanging indent, so it reads as one ordinary sub-bullet. Edits still keep that marker in the source.
- **A linked numbered item never keeps its number.** `6.··text` shows as `- text` (`displayAsBullet`), with a single space like any bullet: a plain bullet on its own, or under the host's marker in a list. Every write puts `6.` back with its original spacing (`restoreMarker`), so neither file changes.
- **Enter at the very end of an embed** starts a new block under it in the host page, with the caret moved there (`blockAfterInsertion`). In a list that's the next sibling item. If the linked block is a list item (shown as a bullet), it's a new bullet. Otherwise it's a new line.
- **Deleting in an embed deletes the reference, not the original.**
  - An edit that would empty the embed (select all, then delete) is refused, and the host's `![[...]]` is removed instead. So is the host line, when nothing else is on it, together with one of two surrounding blank lines.
  - A picture-only block (`isPictureBlock`) stays rendered while focused and is read-only there. Backspace or Delete removes the reference.
- **Unfocused, an embed renders fully folded.** Its editor keeps a selection at 0, which would otherwise unfold a picture's `![…](…)` or a link's source. The `selectionInertFacet` (prosemark-core `unfurlFreeze.ts`) makes the fold, hide and `getEffectiveSelectionRanges` readers treat the selection as absent. The embed turns it on while it isn't focused, using `focusChangeEffect`. The page editor never sets it.
- **One cursor.** The page editor's drawSelection theme gives any focused element inside it `caret-color: initial` (`.cm-content :focus`), and the embed's editor is such an element. Its native caret therefore came back on top of the drawn one; in WebKit that caret is as tall as the line, so the cursor seemed to grow on entering a linked block. `block-embed.css` hides the native caret and native selection inside embeds.
- **Clicking into an embed** focuses its editor, which draws its own cursor (`drawSelection`, like the page and column editors, since the page hides the native caret). The page's drag-selection gate skips `.cm-block-embed`. Its drag-end selection re-assert used to pull focus back out to the page on the first click.
- Typing in the embed edits the source page:
  - **The source page is shown in an editor:** the change is dispatched into that editor as a minimal change. It saves, undoes and updates the store exactly like typing there.
  - **Open but not shown:** written into the editor store, which saves it.
  - **Not open:** spliced into the cached file text and written with `write_file`, debounced 300 ms.
- Edits made anywhere else (the source tab, another embed, an external editor) show up in every embed of that block.
- **Every edit is checked against the real source page** (`bodyFitsSource`, in both the embed's transaction filter and `writeBlock`). The block must read back identically, starting on the same line. A block's extent depends on its neighbours: a numbered item that loses its marker is plain text that markdown joins to the item above, and its id would then land on that item's line. (That happened once: a tag moved from item 6 to item 5.) The isolated `bodyStaysOneBlock` check is only the fallback when the page isn't in memory.
- An edit that would split the block is refused, so text never silently drops out of the embed. That includes a blank line in a paragraph, or a sibling bullet next to a bullet.
- On the source page the ` ^id` is hidden, and shows faintly while the caret is on its line.
- If the page or block can't be found, the embed says so. If the id is deleted from the source while an embed is shown, the embed greys out and stops writing.
- **The reference is never shown as text in the page that holds it.** The embed always renders as the block. Its `![[...]]` range is atomic (`EditorView.atomicRanges`), so arrow keys step over it from either side. `protectEmbeds` (a transaction filter) refuses Backspace and Delete next to it, and any edit that would cut it partway. A linked block is removed with its gutter handle's Delete, or by deleting a selection that covers it whole.

## Keyboard

- **⌘⇧C** copies a reference to the block the caret is in: the same block the gutter handle addresses (`gripBlockAt`). It tags the block the first time, exactly like **Copy link to block**. Inside an embed, it copies that embedded block's reference.
- **⌥⌘V** (⌘⇧V is plain paste, as in Obsidian) reads the clipboard. If it holds one block reference (`![[Page#^id]]` or `[[Page#^id]]`), the reference is inserted as a linked block (`referenceInsertion`):
  - on a blank line, in place of it;
  - on a list item, as a new sibling item (a numbered item gets the next number);
  - anywhere else, as its own paragraph below the line.

  Anything else on the clipboard shows a notice instead of pasting.

- The editor's right-click menu carries both, as **Copy block reference** and **Paste as linked block**, with their shortcuts. They act on the block under the click.
- A paragraph's tag always goes after its _last_ line, even when the caret or grip was on an earlier one, so the whole paragraph is the block.

## Backlinks

This is about blocks shown elsewhere by their id. Links to the page as a whole are placed beside passages: [passage-backlinks-spec.md](./passage-backlinks-spec.md).

Linking goes both ways, as in RemNote: a referenced block knows where it's used.

- A block other pages show gets a small count at the end of its line: the number of places that show or link to it (`![[Page#^id]]` and `[[Page#^id]]` both count).
- Hovering the count opens the shared hover card with a preview of each place (up to five; the rest are listed by name). A preview is the citing page's lines around the reference, two either side with blank edges trimmed (`citationContext`). The citation sits in the middle, drawn as the block's own first line (`renderCitation`) and highlighted. Previews are read-only editors built on hover (`previewExtensions`, shared with the `[[page]]` preview) and destroyed with the card. Clicking a page name opens that page.
- Counts are live. A reference pasted into an open page counts as soon as typing pauses, before it's saved.

Where the counts come from (`block-backlinks.ts`):

- **Pages on disk:** `find_block_references` (Rust, `commands/search.rs`) reads every indexed markdown file in parallel, off the UI thread. A file with no `#^` costs one substring scan.
- **Open pages:** scanned in memory from the store (`referencesInText`, the same rule as the Rust scan). Their disk copy is ignored, so nothing counts twice and unsaved references count.
- **When it runs:** a page with no ids starts nothing. A page with ids runs one disk scan when it opens. Another runs when a file changes outside the app, when the first index finishes, or when an open page closes (its saved text becomes the disk copy, and the app's own saves raise no watcher event). Store changes refresh the in-memory part only, debounced 300 ms.

- Embeds are found by a regex over CodeMirror's visible ranges only. Off-screen embeds cost nothing.
- Drawing an embed reads its page once: from the store if it's open, else one disk read shared by every embed of that page (bounded LRU of 64 pages).
- `BlockEmbedWidget.eq` compares page, id, host path and root, so typing elsewhere in the host page never rebuilds an embed or its editor.
- There's one store subscription and one file-watcher listener for all embeds, and each exists only while at least one embed is shown.
- A keystroke in an embed costs one scan of the source page's text to find its id, plus one minimal dispatch.

## Ownership

- `lib/block-refs.ts`: pure text rules (parse, find, replace, ids, link text), unit tested in `tests/block-refs.test.ts`.
- `components/editor-area/linked-block-sync.ts`: the single read/write owner for a linked page, plus the live-editor registry and the `blockEmbedHost` facet.
- `components/editor-area/block-embed.ts`: the widget, the id hiding, and the menu action.
- `components/editor-area/block-backlinks.ts`: backlink counts and the list (state field, watcher, badge widget).
- Nested editors (embeds, hover previews) have no `blockEmbedHost`, so a `![[Page#^id]]` inside them renders as a plain link. An embed can never contain itself.

## Follow-ups

- Ids for fences, tables and other opaque blocks (id on its own line beneath).
- Embedding a whole heading section (`![[Page#Heading]]`).
- Jump to the exact line of a reference from the backlinks list (today it opens the page).
- Typing `((` to search all blocks and insert a reference, RemNote-style.
- Keyboard path into an embed (arrow into it from the line above).
- A `^` completion in `[[Page#^` that lists the page's blocks.
