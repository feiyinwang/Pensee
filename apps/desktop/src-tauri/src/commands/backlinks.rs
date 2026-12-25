//! Page backlinks: every line in the workspace that links to one page, with
//! what it takes to tell what the line is about (SPECs/passage-backlinks-spec.md).
//! A daily note often holds the link alone on its line, so each link carries the
//! headings and list items above it and the items under it.

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::Manager;

use super::search::{in_parallel, is_offloaded, line_index_files, own_lines, LINE_INDEX};
use super::search::{read_writer_lines, WriterLine};
use crate::error::AppError;
use crate::path_ext::PathExt;
use crate::state::AppState;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PageBacklink {
    pub path: String,
    /// 1-based.
    pub line: u32,
    /// The line, trimmed and capped.
    pub text: String,
    /// What the link names inside the page: `Heading` or `^id`; None for the
    /// page itself.
    pub fragment: Option<String>,
    /// The headings, then the list items, the line sits under: outermost first.
    pub above: Vec<String>,
    /// The first list items nested under the line.
    pub below: Vec<String>,
}

const TEXT_MAX: usize = 400;
const BELOW_MAX: usize = 5;
/// Newest notes first; a hub page linked from more lines than this keeps the
/// newest.
const BACKLINKS_MAX: usize = 300;

/// How links name a page, lower case.
struct PageNames {
    /// Workspace-relative path without its extension, `/` separated.
    relative: String,
    /// The file name without its extension; None when another note shares it,
    /// since `[[name]]` then opens neither (`resolveWikiLink`).
    stem: Option<String>,
}

impl PageNames {
    fn new(relative_path: &str, all_relative: &[String]) -> Self {
        let relative = without_extension(relative_path);
        let stem = stem_of(&relative).to_string();
        let shared = all_relative
            .iter()
            .filter(|other| stem_of(&without_extension(other)) == stem)
            .count()
            > 1;
        Self {
            relative,
            stem: (!shared).then_some(stem),
        }
    }

    /// `target` is a link's text before any `|`: the fragment it names when it
    /// points at this page.
    fn matches<'a>(&self, target: &'a str) -> Option<Option<&'a str>> {
        let (page, fragment) = match target.split_once('#') {
            Some((page, fragment)) => (page, Some(fragment.trim())),
            None => (target, None),
        };
        let page = without_extension(page.trim());
        let page = page.trim_start_matches('/');
        let hit = if page.contains('/') {
            page == self.relative
        } else {
            self.stem.as_deref() == Some(page)
        };
        hit.then_some(fragment.filter(|f| !f.is_empty()))
    }

    /// The first link to this page on `line`.
    fn link_in<'a>(&self, line: &'a str) -> Option<Option<&'a str>> {
        let mut rest = line;
        while let Some(open) = rest.find("[[") {
            let inner = &rest[open + 2..];
            let close = inner.find("]]")?;
            let target = inner[..close].split('|').next().unwrap_or_default();
            if let Some(fragment) = self.matches(target.trim_end_matches('\\')) {
                return Some(fragment);
            }
            rest = &inner[close + 2..];
        }
        None
    }
}

/// Lower case, `/` separated, without `.md` / `.markdown`.
fn without_extension(path: &str) -> String {
    let path = path.replace('\\', "/").to_lowercase();
    for ext in [".md", ".markdown"] {
        if let Some(stem) = path.strip_suffix(ext) {
            return stem.to_string();
        }
    }
    path
}

fn stem_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Every line on disk that links to the page at `path`, newest note first.
///
/// Notes are picked with the line index (`search.rs`), so a scan only `stat`s
/// each note, and never waits on iCloud: an offloaded note is answered from its
/// indexed lines, or skipped until the index has it.
#[tauri::command]
pub async fn page_backlinks(
    path: String,
    webview: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<Vec<PageBacklink>, AppError> {
    let state = app.state::<AppState>().get_or_create(webview.label());
    let (own, all): (Option<String>, Vec<String>) = {
        let files = state.file_index.read();
        (
            files
                .iter()
                .find(|f| *f.path.to_ipc_lossy() == *path)
                .map(|f| f.relative_path.clone()),
            files.iter().map(|f| f.relative_path.clone()).collect(),
        )
    };
    // Not in the index (outside the workspace, or not indexed yet: the page
    // asks again on `index:complete`): nothing can link to it.
    let Some(own) = own else {
        return Ok(Vec::new());
    };
    let files = line_index_files(&webview, &app, Some(&path));
    let cache_dir = app.path().app_cache_dir().ok();
    tauri::async_runtime::spawn_blocking(move || {
        LINE_INDEX.open(cache_dir.as_deref());
        Ok(page_backlinks_impl(&files, &PageNames::new(&own, &all)))
    })
    .await
    .map_err(|e| AppError::Io(e.to_string()))?
}

fn page_backlinks_impl(files: &[(PathBuf, u64)], names: &PageNames) -> Vec<PageBacklink> {
    let mut found: Vec<(u64, Vec<PageBacklink>)> = in_parallel(files, |(path, modified)| {
        let offloaded = is_offloaded(path);
        let lines = LINE_INDEX.get(path, |path| {
            (!offloaded).then(|| read_writer_lines(path)).flatten()
        });
        let links = match lines {
            Some(lines) if lines.iter().any(|l| names.link_in(&l.text).is_some()) => {
                links_in_note(path, offloaded, &lines, names)
            }
            _ => Vec::new(),
        };
        (*modified, links)
    });
    found.sort_by(|(a, al), (b, bl)| {
        let path = |links: &[PageBacklink]| links.first().map(|l| l.path.clone());
        b.cmp(a).then_with(|| path(al).cmp(&path(bl)))
    });
    let mut out: Vec<PageBacklink> = found.into_iter().flat_map(|(_, links)| links).collect();
    out.truncate(BACKLINKS_MAX);
    out
}

fn links_in_note(
    path: &Path,
    offloaded: bool,
    indexed: &[WriterLine],
    names: &PageNames,
) -> Vec<PageBacklink> {
    let path_text = path.to_ipc_lossy();
    // The index keeps lines trimmed; the note itself still has the indents that
    // say which item a line sits under.
    let text = (!offloaded)
        .then(|| std::fs::read_to_string(path).ok())
        .flatten();
    match &text {
        Some(text) => links_in_lines(&own_lines(text).collect::<Vec<_>>(), &path_text, names),
        None => {
            let lines: Vec<(u32, &str)> =
                indexed.iter().map(|l| (l.line, l.text.as_str())).collect();
            links_in_lines(&lines, &path_text, names)
        }
    }
}

fn links_in_lines(lines: &[(u32, &str)], path: &str, names: &PageNames) -> Vec<PageBacklink> {
    let mut out = Vec::new();
    let mut headings: Vec<(usize, &str)> = Vec::new();
    let mut items: Vec<(usize, &str)> = Vec::new();
    for (at, (number, raw)) in lines.iter().enumerate() {
        let trimmed = raw.trim();
        let indent = indent_of(raw);
        let heading = heading_of(trimmed);
        let item = item_text(trimmed);
        if let Some((level, _)) = heading {
            headings.retain(|(l, _)| *l < level);
            items.clear();
        } else {
            items.retain(|(i, _)| *i < indent);
        }
        if let Some(fragment) = names.link_in(trimmed) {
            out.push(PageBacklink {
                path: path.to_string(),
                line: *number,
                text: capped(trimmed),
                fragment: fragment.map(str::to_string),
                above: headings
                    .iter()
                    .chain(&items)
                    .map(|(_, text)| capped(text))
                    .collect(),
                below: if item.is_some() {
                    lines[at + 1..]
                        .iter()
                        .take_while(|(_, raw)| indent_of(raw) > indent)
                        .take(BELOW_MAX)
                        .map(|(_, raw)| capped(item_text(raw.trim()).unwrap_or(raw.trim())))
                        .collect()
                } else {
                    Vec::new()
                },
            });
        }
        if let Some((level, title)) = heading {
            headings.push((level, title));
        } else if let Some(text) = item {
            items.push((indent, text));
        }
    }
    out
}

/// Columns of leading space, a tab as four.
fn indent_of(raw: &str) -> usize {
    raw.chars()
        .map_while(|c| match c {
            ' ' => Some(1),
            '\t' => Some(4),
            _ => None,
        })
        .sum()
}

/// `## Title` → (2, "Title").
fn heading_of(trimmed: &str) -> Option<(usize, &str)> {
    let level = trimmed.bytes().take_while(|b| *b == b'#').count();
    let title = &trimmed[level..];
    ((1..=6).contains(&level) && title.starts_with([' ', '\t'])).then(|| (level, title.trim()))
}

/// A list item's text without its marker and checkbox; None for other lines.
fn item_text(trimmed: &str) -> Option<&str> {
    let after = trimmed.strip_prefix(['-', '*', '+']).or_else(|| {
        let digits = trimmed.bytes().take_while(u8::is_ascii_digit).count();
        (digits > 0)
            .then(|| trimmed[digits..].strip_prefix(['.', ')']))
            .flatten()
    })?;
    if !after.is_empty() && !after.starts_with([' ', '\t']) {
        return None;
    }
    let text = after.trim();
    Some(
        ["[ ]", "[x]", "[X]"]
            .iter()
            .find_map(|b| text.strip_prefix(b))
            .unwrap_or(text)
            .trim(),
    )
}

fn capped(text: &str) -> String {
    match text.char_indices().nth(TEXT_MAX) {
        Some((cut, _)) => format!("{}…", &text[..cut]),
        None => text.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names() -> PageNames {
        PageNames::new(
            "Notes/Sleep.md",
            &["Notes/Sleep.md".into(), "Daily/2026-01-01.md".into()],
        )
    }

    fn links(text: &str) -> Vec<PageBacklink> {
        links_in_lines(&own_lines(text).collect::<Vec<_>>(), "/v/a.md", &names())
    }

    #[test]
    fn a_link_names_the_page_by_stem_path_alias_or_fragment() {
        let n = names();
        assert_eq!(n.link_in("see [[Sleep]]"), Some(None));
        assert_eq!(n.link_in("see [[sleep|rest]]"), Some(None));
        assert_eq!(n.link_in("| [[Sleep\\|rest]] |"), Some(None));
        assert_eq!(n.link_in("see [[Notes/Sleep.md]]"), Some(None));
        assert_eq!(n.link_in("[[Other]] [[Sleep#Naps]]"), Some(Some("Naps")));
        assert_eq!(n.link_in("![[Sleep#^ab12]]"), Some(Some("^ab12")));
        assert_eq!(n.link_in("[[Sleepless]] [[Old/Sleep]]"), None);
        assert_eq!(n.link_in("[[Sleep"), None);
    }

    #[test]
    fn a_stem_two_notes_share_needs_its_path() {
        let n = PageNames::new(
            "Notes/Sleep.md",
            &["Notes/Sleep.md".into(), "Old/sleep.md".into()],
        );
        assert_eq!(n.link_in("[[Sleep]]"), None);
        assert_eq!(n.link_in("[[Notes/Sleep]]"), Some(None));
    }

    #[test]
    fn a_link_alone_on_its_line_carries_what_is_around_it() {
        let found = links(
            "# Monday\n\n## Reading\n\n- memory\n  - 午睡\n    - [[Sleep]]\n      - naps help recall\n      - [ ] try it\n  - other\n",
        );
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].line, 7);
        assert_eq!(found[0].above, ["Monday", "Reading", "memory", "午睡"]);
        assert_eq!(found[0].below, ["naps help recall", "try it"]);
    }

    #[test]
    fn headings_close_the_ones_at_their_level_and_the_lists_above() {
        let found = links("# A\n- item\n# B\n\nabout [[Sleep]]\n");
        assert_eq!(found[0].above, ["B"]);
        assert!(found[0].below.is_empty());
    }

    #[test]
    fn code_frontmatter_and_pen_lines_are_not_the_writers_links() {
        assert!(links(
            "---\nTopic: \"[[Sleep]]\"\n---\n```\n[[Sleep]]\n```\n- Supports: x [[Sleep]] ^ai-e-bbbb\n"
        )
        .is_empty());
    }

    #[test]
    fn scans_files_newest_first() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("old.md");
        let new = dir.path().join("new.md");
        let none = dir.path().join("none.md");
        std::fs::write(&old, "old [[Sleep]]\n").unwrap();
        std::fs::write(&new, "- new [[Sleep]]\n- again [[Sleep]]\n").unwrap();
        std::fs::write(&none, "nothing\n").unwrap();
        let found = page_backlinks_impl(&[(old, 1), (none, 3), (new, 2)], &names());
        let texts: Vec<&str> = found.iter().map(|l| l.text.as_str()).collect();
        assert_eq!(
            texts,
            ["- new [[Sleep]]", "- again [[Sleep]]", "old [[Sleep]]"]
        );
    }
}
