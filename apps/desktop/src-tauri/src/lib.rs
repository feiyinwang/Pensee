mod commands;
mod config;
#[cfg(target_os = "macos")]
mod dock_menu;
mod error;
mod file_cache;
mod ignore;
#[cfg(target_os = "macos")]
mod macos;
pub mod open_target;
mod path_ext;
pub mod pensee_cli;
mod state;
mod thumbs;
#[cfg(desktop)]
mod watcher;

use crate::path_ext::PathExt;
use commands::settings::init_window_settings;
use error::AppError;
use open_target::resolve_path;
pub use open_target::PendingOpenPayload;
use state::AppState;
#[cfg(target_os = "macos")]
use std::path::Path;
use std::path::PathBuf;
#[cfg(target_os = "macos")]
use tauri::menu::MenuItem;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
#[cfg(target_os = "macos")]
use tauri::RunEvent;
use tauri::{DragDropEvent, Emitter, Manager, PhysicalPosition, WebviewWindow, WindowEvent};

#[cfg(target_os = "macos")]
const CLI_MENU_INSTALL_LABEL: &str = "Install 'pensee' Command Line Tool…";
#[cfg(target_os = "macos")]
const CLI_MENU_UNINSTALL_LABEL: &str = "Uninstall 'pensee' Command Line Tool…";

#[cfg(target_os = "macos")]
struct CliMenuItem(MenuItem<tauri::Wry>);

pub(crate) const MAIN_WINDOW_LABEL: &str = "main";

/// Push an open payload into the target window's pending-open queue and emit
/// the notification so the frontend in that window drains it. Events are
/// routed via `emit_to` so a drop onto window A never triggers window B.
fn queue_open_event(app: &tauri::AppHandle, label: &str, payload: PendingOpenPayload) {
    if let Some(state) = app.state::<AppState>().get(label) {
        state.push_pending_open(payload.clone());
    }
    let _ = app.emit_to(label, "open:from-drop", payload);
}

/// Wire up per-window event handlers: drag-drop routes to the window's own
/// pending-open queue, and the close/destroy event tears down the window's
/// `WorkspaceState` (which drops the watcher, stopping FSEvents / inotify
/// subscriptions). On macOS it also lifts WebKit's 60fps rendering cap so
/// scrolling keeps up with a 120Hz display.
fn attach_window_handlers(app: &tauri::AppHandle, window: &WebviewWindow) {
    #[cfg(target_os = "macos")]
    if let Err(error) = window.with_webview(|webview| unsafe {
        macos::render_at_display_refresh_rate(webview.inner().cast());
    }) {
        eprintln!("webview: cannot reach the WKWebView: {error}");
    }

    let label = window.label().to_string();
    let handle = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::DragDrop(DragDropEvent::Drop { paths, position }) => {
            // A markdown file or a folder means "open this". Anything else —
            // images, above all — belongs to the editor, so forward it with the
            // drop position and let the frontend decide where it lands.
            //
            // This is deliberately independent of the webview's own
            // `onDragDropEvent`: this handler is the one we know fires (it is
            // how dropping a .md file has always worked), so the editor never
            // depends on an API we cannot verify from here.
            let mut opened = false;
            for path in paths {
                if let Some(payload) = resolve_path(path) {
                    queue_open_event(&handle, &label, payload);
                    opened = true;
                    break;
                }
            }
            if !opened && !paths.is_empty() {
                let payload = serde_json::json!({
                    "paths": paths
                        .iter()
                        .map(|p| p.to_ipc_lossy().to_string())
                        .collect::<Vec<_>>(),
                    "x": position.x as f64,
                    "y": position.y as f64,
                });
                // `as_str()`, not `&label`: `emit_to` takes `impl Into<EventTarget>`
                // and `&String` doesn't satisfy that bound (no deref coercion
                // through a generic).
                let _ = handle.emit_to(label.as_str(), "editor:file-drop", payload);
            }
        }
        WindowEvent::Destroyed => {
            // Remove the state; the `WorkspaceState`'s `RecommendedWatcher`
            // drops on the last `Arc` release, unregistering FSEvents/inotify.
            handle.state::<AppState>().remove(&label);
            commands::agent::close_window_session(&handle, &label);
            commands::claude_auth::close_window_sign_in(&handle, &label);
        }
        _ => {}
    });
}

/// Open a new `WebviewWindow` inside this process for the given workspace.
/// Used by the `open_workspace_in_new_window` IPC and by the
/// single-instance plugin when a second Pensée launch arrives with a path.
///
/// If any existing window already hosts `workspace_path`, focus it rather
/// than building a duplicate — the spec states each workspace gets at most
/// one window at a time.
pub(crate) fn open_new_workspace_window(
    app: &tauri::AppHandle,
    workspace_path: String,
    file: Option<String>,
) -> Result<(), AppError> {
    let raw_workspace = PathBuf::from(&workspace_path);
    if !raw_workspace.exists() || !raw_workspace.is_dir() {
        return Err(AppError::NotFound(workspace_path));
    }

    // Canonicalize before lookup and pending-open queueing so aliased paths
    // (`/var/foo` vs. `/private/var/foo`, symlinked workspaces) don't spawn
    // duplicate windows and the watcher's canonical workspace_root matches
    // the pending-open record.
    let workspace = raw_workspace
        .canonical()
        .map_err(|e| AppError::Io(e.to_string()))?;
    let workspace_str = workspace.to_ipc_lossy().to_string();

    if let Some(existing_label) = app.state::<AppState>().find_by_workspace(&workspace) {
        if let Some(window) = app.get_webview_window(&existing_label) {
            let _ = window.set_focus();
            queue_open_event(
                app,
                &existing_label,
                PendingOpenPayload {
                    workspace: Some(workspace_str),
                    file,
                },
            );
            return Ok(());
        }
    }

    let label = format!("w-{}", uuid::Uuid::new_v4().simple());
    let state = app.state::<AppState>().get_or_create(&label);
    init_window_settings(app, &state)?;
    state.set_startup_open(PendingOpenPayload {
        workspace: Some(workspace_str),
        file,
    });

    build_secondary_window(app, label)
}

/// Open a new standalone compact window for a single markdown file — no
/// workspace, no indexing. If a standalone window already hosts this file,
/// focus it instead of duplicating.
pub(crate) fn open_standalone_file_window(
    app: &tauri::AppHandle,
    file_path: String,
) -> Result<(), AppError> {
    let raw = PathBuf::from(&file_path);
    if !raw.is_file() {
        return Err(AppError::NotFound(file_path));
    }

    // Canonicalize so lookup, pending-open dedupe, and the watcher's path
    // equality all agree (`/var` vs. `/private/var` aliasing).
    let file = raw.canonical().map_err(|e| AppError::Io(e.to_string()))?;

    if let Some(existing_label) = app.state::<AppState>().find_by_standalone_file(&file) {
        if let Some(window) = app.get_webview_window(&existing_label) {
            let _ = window.set_focus();
            return Ok(());
        }
    }

    let label = format!("w-{}", uuid::Uuid::new_v4().simple());
    let state = app.state::<AppState>().get_or_create(&label);
    init_window_settings(app, &state)?;
    state.set_startup_open(PendingOpenPayload {
        workspace: None,
        file: Some(file.to_ipc_lossy().to_string()),
    });

    build_secondary_window(app, label)
}

/// Build a secondary `WebviewWindow` whose `WorkspaceState` has already been
/// seeded with a startup-open payload. Shared by workspace and standalone
/// window creation.
fn build_secondary_window(app: &tauri::AppHandle, label: String) -> Result<(), AppError> {
    // Clone the main window's config (titlebar overlay, traffic-light
    // position, transparency, hudWindow vibrancy, `visible: false`) so
    // secondary windows look and animate identically. Rewrite the label,
    // strip `center` so subsequent windows aren't stacked directly on top
    // of the previous one.
    let window_config = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or_else(|| AppError::Io("no window config in tauri.conf.json".into()));
    let mut window_config = match window_config {
        Ok(c) => c,
        Err(e) => {
            app.state::<AppState>().remove(&label);
            return Err(e);
        }
    };
    window_config.label = label.clone();
    window_config.center = false;

    let window = (|| -> Result<WebviewWindow, AppError> {
        tauri::WebviewWindowBuilder::from_config(app, &window_config)
            .map_err(|e| AppError::Io(e.to_string()))?
            .build()
            .map_err(|e| AppError::Io(e.to_string()))
    })();

    let window = match window {
        Ok(w) => w,
        Err(e) => {
            // Prevent an orphaned `WorkspaceState` from lingering in the
            // registry for a window that never opened (so `Destroyed` never
            // fires). Drops the watcher (none yet) and reclaims memory.
            app.state::<AppState>().remove(&label);
            return Err(e);
        }
    };

    attach_window_handlers(app, &window);
    position_new_window(app, &window);

    Ok(())
}

/// Place a freshly built secondary window at a random on-screen position so
/// multiple open windows don't stack on top of each other — scattering them
/// makes it obvious that more than one window is open. Each window gets a
/// random `(x, y)` inside the target monitor's work area (the screen minus the
/// menu bar / dock), clamped so the whole window stays visible. Runs while the
/// window is still `visible: false`, so there's no visible jump when it's shown.
///
/// Fail-soft: any missing monitor info or platform error leaves the window at
/// its OS-default position — a positioning hiccup must never stop a window from
/// opening.
fn position_new_window(app: &tauri::AppHandle, window: &WebviewWindow) {
    // Prefer the monitor under the cursor (where the user is working), then the
    // window's own monitor, then the primary monitor.
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let Ok(win_size) = window.outer_size() else {
        return;
    };

    let area = monitor.work_area();
    // Span of valid top-left positions that keep the whole window inside the
    // work area. `saturating_sub` guards a window larger than the work area
    // (span collapses to 0 → pinned to the work-area origin).
    let span_x = area.size.width.saturating_sub(win_size.width) as f64;
    let span_y = area.size.height.saturating_sub(win_size.height) as f64;

    // Two random fractions in [0, 1] from a fresh v4 UUID's bytes — `uuid` is
    // already a dependency, so no extra crate just for randomness.
    let bytes = uuid::Uuid::new_v4().into_bytes();
    let frac_x = bytes[0] as f64 / u8::MAX as f64;
    let frac_y = bytes[1] as f64 / u8::MAX as f64;

    let x = area.position.x + (span_x * frac_x).round() as i32;
    let y = area.position.y + (span_y * frac_y).round() as i32;

    let _ = window.set_position(PhysicalPosition::new(x, y));
}

/// Build the native menu bar. Most items are standard predefined actions, so
/// nothing has to be rewired on the frontend.
#[cfg(desktop)]
fn install_app_menu(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let preferences_item = MenuItemBuilder::with_id("preferences.open", "Preferences…")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;

    #[cfg(target_os = "macos")]
    let cli_item = MenuItemBuilder::with_id("cli.toggle", CLI_MENU_INSTALL_LABEL).build(app)?;

    #[cfg(target_os = "macos")]
    let app_submenu = SubmenuBuilder::new(app, "Pensée")
        .item(&PredefinedMenuItem::about(app, Some("About Pensée"), None)?)
        .separator()
        .item(&preferences_item)
        .item(&cli_item)
        .separator()
        .item(&PredefinedMenuItem::services(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::hide(app, None)?)
        .item(&PredefinedMenuItem::hide_others(app, None)?)
        .item(&PredefinedMenuItem::show_all(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, None)?)
        .build()?;
    // Windows and Linux have no app menu, no Services and no Hide: the
    // first menu is File, and Exit closes the app.
    #[cfg(not(target_os = "macos"))]
    let app_submenu = SubmenuBuilder::new(app, "File")
        .item(&preferences_item)
        .separator()
        .item(&PredefinedMenuItem::about(app, Some("About Pensée"), None)?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, Some("Exit"))?)
        .build()?;

    let edit_submenu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    // Muda has no `Plus` key, so Zoom In shows as ⌘= rather than Safari's ⌘+.
    // The frontend's keydown handler also binds these (plus the shifted
    // variants) and consumes the key equivalent before it reaches the menu,
    // so the accelerators here never fire twice; they exist so the View menu
    // documents the shortcuts and stays clickable.
    let zoom_in_item = MenuItemBuilder::with_id("view.zoom-in", "Zoom In")
        .accelerator("CmdOrCtrl+=")
        .build(app)?;
    let zoom_out_item = MenuItemBuilder::with_id("view.zoom-out", "Zoom Out")
        .accelerator("CmdOrCtrl+-")
        .build(app)?;
    let zoom_reset_item = MenuItemBuilder::with_id("view.zoom-reset", "Actual Size")
        .accelerator("CmdOrCtrl+0")
        .build(app)?;
    let view_submenu = SubmenuBuilder::new(app, "View")
        .item(&zoom_in_item)
        .item(&zoom_out_item)
        .item(&zoom_reset_item)
        .build()?;

    // Full screen is a macOS menu item only; elsewhere the window's own
    // maximize button does it.
    let window_submenu = SubmenuBuilder::new(app, "Window").minimize();
    #[cfg(target_os = "macos")]
    let window_submenu = window_submenu.item(&PredefinedMenuItem::fullscreen(app, None)?);
    let window_submenu = window_submenu
        .item(&PredefinedMenuItem::close_window(app, None)?)
        .build()?;

    let menu = MenuBuilder::new(app)
        .item(&app_submenu)
        .item(&edit_submenu)
        .item(&view_submenu)
        .item(&window_submenu)
        .build()?;

    app.set_menu(menu)?;

    #[cfg(target_os = "macos")]
    {
        app.manage(CliMenuItem(cli_item));
        refresh_cli_menu(app);
    }

    app.on_menu_event(|app, event| match event.id().0.as_str() {
        "preferences.open" => emit_to_focused_window(app, "menu:open-preferences"),
        "view.zoom-in" => emit_to_focused_window(app, "menu:zoom-in"),
        "view.zoom-out" => emit_to_focused_window(app, "menu:zoom-out"),
        "view.zoom-reset" => emit_to_focused_window(app, "menu:zoom-reset"),
        #[cfg(target_os = "macos")]
        "cli.toggle" => run_cli_toggle(app.clone()),
        _ => {}
    });

    Ok(())
}

/// Send an event to whichever webview window currently has focus, scoped to
/// that window so other windows don't react. The native menu handler runs on
/// the `AppHandle` and isn't tied to a window, so we resolve the target here.
///
/// Fallback order if no window reports focus (focus race, platform error
/// from `is_focused`): the main window if visible, else any visible window.
/// `webview_windows()` returns a `HashMap` whose iteration order is
/// non-deterministic, so the explicit main-window preference matters.
fn emit_to_focused_window(app: &tauri::AppHandle, event: &str) {
    let windows = app.webview_windows();
    let target = windows
        .values()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| {
            windows
                .get(MAIN_WINDOW_LABEL)
                .filter(|w| w.is_visible().unwrap_or(false))
        })
        .or_else(|| windows.values().find(|w| w.is_visible().unwrap_or(false)));
    if let Some(window) = target {
        let _ = app.emit_to(window.label(), event, ());
    }
}

#[cfg(target_os = "macos")]
fn refresh_cli_menu(app: &tauri::AppHandle) {
    let installed = commands::shell_install::cli_status(app.clone()).installed;
    let label = if installed {
        CLI_MENU_UNINSTALL_LABEL
    } else {
        CLI_MENU_INSTALL_LABEL
    };
    if let Some(item) = app.try_state::<CliMenuItem>() {
        let _ = item.0.set_text(label);
    }
}

#[cfg(target_os = "macos")]
fn run_cli_toggle(app: tauri::AppHandle) {
    if commands::shell_install::cli_status(app.clone()).installed {
        run_cli_uninstall(app);
    } else {
        run_cli_install(app);
    }
}

#[cfg(target_os = "macos")]
fn run_cli_install(app: tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    tauri::async_runtime::spawn_blocking(move || {
        match commands::shell_install::install_cli(app.clone()) {
            Ok(status) => {
                refresh_cli_menu(&app);
                app.dialog()
                    .message(format!(
                        "The `pensee` command is now installed at {}.\n\nRun `pensee .` from any terminal to open the current folder.",
                        status.target
                    ))
                    .kind(MessageDialogKind::Info)
                    .title("Pensée CLI Installed")
                    .show(|_| {});
            }
            Err(err) => {
                app.dialog()
                    .message(format!("Could not install the pensee command.\n\n{err}"))
                    .kind(MessageDialogKind::Error)
                    .title("Pensée CLI")
                    .show(|_| {});
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn run_cli_uninstall(app: tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    tauri::async_runtime::spawn_blocking(move || {
        match commands::shell_install::uninstall_cli(app.clone()) {
            Ok(status) => {
                refresh_cli_menu(&app);
                app.dialog()
                    .message(format!(
                        "The `pensee` command has been removed from {}.",
                        status.target
                    ))
                    .kind(MessageDialogKind::Info)
                    .title("Pensée CLI Removed")
                    .show(|_| {});
            }
            Err(err) => {
                app.dialog()
                    .message(format!("Could not remove the pensee command.\n\n{err}"))
                    .kind(MessageDialogKind::Error)
                    .title("Pensée CLI")
                    .show(|_| {});
            }
        }
    });
}

/// Handle a second Pensée launch while one is already running. With
/// `tauri-plugin-single-instance` the OS routes the second process's argv
/// here via the existing process; we translate that into either opening a
/// new window for the argv path or surfacing the existing windows if the
/// user just re-launched the app without an argument.
fn handle_single_instance(app: &tauri::AppHandle, argv: Vec<String>) {
    let path_arg = argv.into_iter().nth(1);
    match path_arg.and_then(|arg| resolve_path(&PathBuf::from(arg))) {
        Some(payload) => {
            let result = match (&payload.workspace, &payload.file) {
                (Some(workspace), file) => {
                    open_new_workspace_window(app, workspace.clone(), file.clone())
                }
                (None, Some(file)) => open_standalone_file_window(app, file.clone()),
                (None, None) => Ok(()),
            };
            if let Err(err) = result {
                eprintln!("failed to open new window from single-instance argv: {err:?}");
            }
        }
        None => {
            // Re-launch with no path: bring an existing window forward.
            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                let _ = window.set_focus();
                return;
            }
            // Fallback: focus any known window.
            if let Some(label) = app.state::<AppState>().labels().first() {
                if let Some(window) = app.get_webview_window(label) {
                    let _ = window.set_focus();
                }
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // reqwest is built with `rustls-no-provider`: without this, the first
    // request panics and the window waits for its answer forever. Only an
    // earlier install makes this fail, and that is as good.
    let _ = rustls::crypto::ring::default_provider().install_default();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            handle_single_instance(app, argv);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_store::Builder::default().build());

    // Embed a W3C WebDriver server when built with `--features e2e` so the
    // local E2E suite can drive the WKWebView via `tauri-webdriver`. Never
    // enabled in release builds shipped to users.
    #[cfg(feature = "e2e")]
    let builder = builder.plugin(tauri_plugin_webdriver::init());

    builder
        .register_asynchronous_uri_scheme_protocol(thumbs::SCHEME, thumbs::handle)
        .manage(AppState::new())
        .manage(commands::agent::AgentState::default())
        .manage(commands::claude_auth::ClaudeSignInState::default())
        .setup(|app| {
            // Initialize the main window's per-window state (settings layer,
            // pending-open queue). `get_or_create` lazily builds the
            // `WorkspaceState` for the `"main"` label.
            let main_state = app.state::<AppState>().get_or_create(MAIN_WINDOW_LABEL);
            init_window_settings(app.handle(), &main_state)?;

            // On macOS, `open -a Pensée /path` delivers the path via
            // RunEvent::Opened, not argv. On Linux/Windows the path
            // arrives through argv (or the single-instance plugin).
            #[cfg(not(target_os = "macos"))]
            {
                let args: Vec<String> = std::env::args().collect();
                if args.len() > 1 {
                    let path = PathBuf::from(&args[1]);
                    if let Some(payload) = resolve_path(&path) {
                        main_state.set_startup_open(payload);
                    }
                }
            }

            #[cfg(desktop)]
            {
                install_app_menu(app.handle())?;
                #[cfg(target_os = "macos")]
                dock_menu::install(app.handle());
            }

            // Attach drag-drop + close handlers on the main window.
            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                attach_window_handlers(app.handle(), &window);
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::fs::read_directory,
            commands::fs::list_markdown_stems,
            commands::fs::read_recent_files,
            commands::fs::read_file_entries,
            commands::fs::read_file,
            commands::fs::write_file,
            commands::fs::create_file,
            commands::fs::create_file_if_missing,
            commands::fs::create_directory,
            commands::fs::create_sidebar_entry,
            commands::fs::rename_entry,
            commands::fs::delete_entry,
            commands::fs::file_exists,
            commands::fs::reveal_in_file_manager,
            commands::workspace::open_workspace,
            commands::workspace::open_workspace_in_file_manager,
            commands::workspace::close_workspace,
            commands::workspace::open_workspace_in_terminal,
            commands::workspace::open_workspace_in_new_window,
            commands::workspace::restore_workspace,
            commands::workspace::get_recent_workspaces,
            commands::workspace::remove_recent_workspace,
            commands::workspace::take_pending_open,
            commands::workspace::save_session,
            commands::workspace::load_session,
            commands::workspace::open_file_in_standalone_window,
            commands::workspace::watch_standalone_file,
            commands::fonts::list_system_fonts,
            commands::recents::record_recent_file,
            commands::recents::remove_recent_file,
            commands::recents::get_recent_files_global,
            commands::search::index_workspace,
            commands::search::fuzzy_search,
            commands::search::find_file_by_name,
            commands::search::find_block_references,
            commands::backlinks::page_backlinks,
            commands::meaning::meaning_model,
            commands::meaning::meaning_model_download,
            commands::meaning::close_in_meaning,
            commands::search::find_lines_mentioning,
            commands::spaces::list_typed_notes,
            commands::images::save_clipboard_image,
            commands::talk::save_recording,
            commands::talk::list_recordings,
            commands::whisper::whisper_models,
            commands::whisper::whisper_download,
            commands::whisper::talk_pcm_begin,
            commands::whisper::talk_pcm_append,
            commands::whisper::talk_pcm_drop,
            commands::whisper::talk_transcribe,
            commands::whisper::talk_transcribe_live,
            commands::elevenlabs::elevenlabs_key_saved,
            commands::elevenlabs::elevenlabs_save_key,
            commands::elevenlabs::elevenlabs_check_key,
            commands::elevenlabs::elevenlabs_transcribe,
            commands::images::import_image_file,
            commands::images::read_file_data_url,
            commands::images::write_export_file,
            commands::link_preview::fetch_link_preview,
            commands::changelog::read_changelog,
            commands::papers::search_papers,
            commands::covers::save_web_cover,
            commands::web_pdf::save_web_pdf,
            commands::podcasts::podcast_episode,
            commands::agent::agent_send,
            commands::agent::agent_cancel,
            commands::agent::agent_warm,
            commands::agent::agent_reset,
            commands::claude_auth::claude_auth_status,
            commands::claude_auth::claude_sign_in,
            commands::claude_auth::claude_sign_in_code,
            commands::claude_auth::claude_sign_in_cancel,
            commands::claude_auth::claude_sign_out,
            commands::onboarding::obsidian_vaults,
            commands::onboarding::claude_installed,
            commands::onboarding::download_sample_book,
            commands::onboarding::create_starter_folder,
            commands::apple_books::read_apple_books_highlights,
            commands::apple_books::save_apple_books_cover,
            commands::apple_books::has_full_disk_access,
            commands::books::import_book,
            commands::video_player::video_player_origin,
            commands::video_player::save_video_snapshot,
            commands::video_player::youtube_chapters,
            commands::video_player::youtube_transcript,
            commands::video_player::youtube_caption_languages,
            commands::settings::get_settings,
            commands::settings::get_setting,
            commands::settings::set_setting,
            commands::settings::reset_setting,
            commands::startup::get_startup_state,
            #[cfg(target_os = "macos")]
            commands::shell_install::cli_status,
            #[cfg(target_os = "macos")]
            commands::shell_install::install_cli,
            #[cfg(target_os = "macos")]
            commands::shell_install::uninstall_cli,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            // On macOS, dragging a folder/file to the dock icon sends file:// URLs
            // via the RunEvent::Opened event. The variant only exists in the
            // macOS build of Tauri, so the handler must be gated behind a cfg.
            #[cfg(target_os = "macos")]
            if let RunEvent::Opened { urls } = &_event {
                for url in urls {
                    if let Ok(path) = url.to_file_path() {
                        if let Some(payload) = resolve_path(&path) {
                            let app_state = _app.state::<AppState>();
                            let existing = match (&payload.workspace, &payload.file) {
                                (Some(workspace), _) => {
                                    app_state.find_by_workspace(Path::new(workspace))
                                }
                                (None, Some(file)) => {
                                    app_state.find_by_standalone_file(Path::new(file))
                                }
                                (None, None) => None,
                            };
                            match existing {
                                Some(label) => {
                                    if payload.workspace.is_some() {
                                        queue_open_event(_app, &label, payload);
                                    } else if let Some(window) = _app.get_webview_window(&label) {
                                        // Standalone window already hosts this
                                        // exact file — just bring it forward.
                                        let _ = window.set_focus();
                                    }
                                }
                                None => {
                                    let main_state = app_state.get_or_create(MAIN_WINDOW_LABEL);
                                    match main_state.try_set_startup_open(payload) {
                                        Ok(()) => {}
                                        Err(payload) => {
                                            let main_visible = _app
                                                .get_webview_window(MAIN_WINDOW_LABEL)
                                                .is_some_and(|window| {
                                                    window.is_visible().unwrap_or(false)
                                                });

                                            if main_visible {
                                                // Warm start: the app is already
                                                // running with its main window
                                                // visible. Open in a new window so
                                                // the user's current editor state
                                                // is preserved.
                                                let _ = match (&payload.workspace, &payload.file) {
                                                    (Some(workspace), file) => {
                                                        open_new_workspace_window(
                                                            _app,
                                                            workspace.clone(),
                                                            file.clone(),
                                                        )
                                                    }
                                                    (None, Some(file)) => {
                                                        open_standalone_file_window(
                                                            _app,
                                                            file.clone(),
                                                        )
                                                    }
                                                    (None, None) => Ok(()),
                                                };
                                            } else {
                                                // Startup state has already been
                                                // read, but the hidden main window
                                                // is still hydrating. Queue the
                                                // open for the startup drainer
                                                // instead of spawning a duplicate
                                                // empty main-adjacent window.
                                                queue_open_event(_app, MAIN_WINDOW_LABEL, payload);
                                            }
                                        }
                                    }
                                }
                            }
                            break;
                        }
                    }
                }
            }
        });
}
