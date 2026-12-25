import type { EditorView } from "@codemirror/view";
import { useId, useState } from "react";

import { FrontmatterPanel } from "./frontmatter-panel";
import { PageBacklinksList, usePageBacklinks } from "./page-backlinks";
import { PageTitle } from "./page-title";
import { backlinksLabel } from "./passage-backlinks";
import { useFrontmatterEntries } from "./use-frontmatter-entries";

/** "4 properties ›": quiet text that folds out what it counts. */
function HeaderToggle({
  label,
  open,
  controls,
  onToggle,
}: {
  label: string;
  open: boolean;
  controls: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
      className="page-header-toggle text-label text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
    >
      {label}
      <svg
        width="10"
        height="10"
        viewBox="0 0 10 10"
        fill="none"
        aria-hidden
        className={open ? "rotate-90" : undefined}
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
  );
}

/**
 * The page's title with its properties and its backlinks folded behind toggles
 * right under it, at the title's left edge ("4 properties ›  2 backlinks ›").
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
            <HeaderToggle
              label={count === 1 ? "1 property" : `${count} properties`}
              open={showPanel}
              controls={panelId}
              onToggle={() => setOpen((value) => !value)}
            />
          )}
          {linked && (
            <HeaderToggle
              label={linked}
              open={showBacklinks}
              controls={backlinksId}
              onToggle={() => setBacklinksOpenFor(showBacklinks ? null : path)}
            />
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
