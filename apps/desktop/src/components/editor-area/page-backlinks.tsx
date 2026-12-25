import type { EditorView } from "@codemirror/view";
import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";

import {
  type PageBacklinks,
  backlinksIn,
  drawBacklinks,
  watchBacklinks,
} from "./passage-backlinks";

/** The backlinks of the note in `view`, kept current. */
export function usePageBacklinks(view: EditorView | null): PageBacklinks {
  const subscribe = useCallback(
    (changed: () => void) => (view ? watchBacklinks(view, changed) : () => {}),
    [view],
  );
  return useSyncExternalStore(subscribe, () => backlinksIn(view));
}

/** Every backlink of the note, under its title. The rows are the ones the
 *  editor draws beside a passage, so both lists look and act the same. */
export function PageBacklinksList({
  id,
  path,
  view,
  backlinks,
}: {
  id: string;
  path: string;
  view: EditorView;
  backlinks: PageBacklinks;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (ref.current) drawBacklinks(ref.current, view, path, backlinks);
  }, [view, path, backlinks]);
  return <div id={id} ref={ref} className="wr-page-backlinks" />;
}
