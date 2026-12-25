import type { EditorView } from "@codemirror/view";
import { useId, useState } from "react";

import { FrontmatterPanel } from "./frontmatter-panel";
import { PageBacklinksList, usePageBacklinks } from "./page-backlinks";
import { PageTitle } from "./page-title";
import { backlinksLabel } from "./passage-backlinks";
import { useFrontmatterEntries } from "./use-frontmatter-entries";

/**
 * The page's title with its properties folded behind a toggle right under it, at
 * the title's left edge ("4 properties ›"), and its backlinks behind a badge at
 * the right edge, above the badges of the passages they are about.
 * Closed by default so the title sits right above the body. A block with no
 * named property yet (just typed `---`) is always open: its focused key field
 * must be on screen.
 */
export function PageHeader({ path, view }: { path: string; view: EditorView | null }) {
  const fm = useFrontmatterEntries(path);
  const backlinks = usePageBacklinks(view);
  const [open, setOpen] = useState(false);
  // By path: another note in this pane starts closed.
  const [backlinksOpenFor, setBacklinksOpenFor] = useState<string | null>(null);
  const panelId = useId();
  const backlinksId = useId();

  const count = fm.entries.filter((entry) => entry.key !== "").length;
  const showToggle = fm.hasFrontmatter && count > 0;
  const showPanel = fm.hasFrontmatter && (open || count === 0);
  const linked = backlinksLabel(backlinks);
  const showBacklinks = linked !== null && backlinksOpenFor === path;

  return (
    <>
      <PageTitle key={path} path={path} view={view} />
      {(showToggle || linked) && (
        // Backlinks are found a moment after the note is drawn. Alone on the
        // line they stand in the space above the body, so it doesn't move.
        <div className="page-header-row" data-floating={!showToggle && !showBacklinks}>
          {showToggle && (
            <button
              type="button"
              aria-expanded={showPanel}
              aria-controls={panelId}
              onClick={() => setOpen((value) => !value)}
              className="page-header-toggle text-label text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
            >
              {count === 1 ? "1 property" : `${count} properties`}
              <svg
                width="10"
                height="10"
                viewBox="0 0 10 10"
                fill="none"
                aria-hidden
                className={showPanel ? "rotate-90" : undefined}
              >
                <path
                  d="M3.5 2l3 3-3 3"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          {linked && (
            <button
              type="button"
              aria-expanded={showBacklinks}
              aria-controls={backlinksId}
              onClick={() => setBacklinksOpenFor(showBacklinks ? null : path)}
              className="page-header-backlinks"
            >
              <span className="wr-count-badge">{linked}</span>
            </button>
          )}
        </div>
      )}
      {showPanel && <FrontmatterPanel id={panelId} fm={fm} />}
      {showBacklinks && view && (
        <PageBacklinksList id={backlinksId} path={path} view={view} backlinks={backlinks} />
      )}
    </>
  );
}
