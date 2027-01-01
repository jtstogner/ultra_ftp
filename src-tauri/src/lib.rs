mod commands;
mod error;
mod ftp;
mod local_fs;
mod models;
mod profiles;
mod remote_edit;
mod settings;
mod ssh;
mod state;
mod transfer_control;
mod transfer_limiter;
mod updater;
mod vault;

use state::AppState;
use tauri::Manager;

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn decode_file_uri(uri: &str) -> Option<String> {
    let trimmed = uri.trim_end_matches(&['\r', '\n'][..]).trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }

    let raw_path = if let Some(rest) = trimmed.strip_prefix("file://localhost/") {
        format!("/{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("file:///") {
        format!("/{rest}")
    } else {
        return None;
    };

    let bytes = raw_path.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                decoded.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        decoded.push(bytes[i]);
        i += 1;
    }

    Some(String::from_utf8_lossy(&decoded).into_owned())
}

#[cfg(target_os = "linux")]
fn install_linux_dnd_fallback(app: &tauri::AppHandle) {
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;

    use gtk::prelude::*;
    use tauri::Emitter;

    #[derive(Clone, serde::Serialize)]
    struct DndPosition {
        x: i32,
        y: i32,
    }

    #[derive(Clone, serde::Serialize)]
    struct DndOverPayload {
        position: DndPosition,
    }

    #[derive(Clone, serde::Serialize)]
    struct DndDropPayload {
        paths: Vec<String>,
        position: DndPosition,
    }

    fn has_uri_list_target(ctx: &gdk::DragContext) -> bool {
        ctx.list_targets()
            .iter()
            .any(|t| t.name().as_str() == "text/uri-list")
    }

    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    let handle = app.clone();
    let _ = window.with_webview(move |platform_webview| {
        let wv = platform_webview.inner();
        let pending_drop_pos: Rc<Cell<Option<(i32, i32)>>> = Rc::new(Cell::new(None));
        let is_file_drag: Rc<Cell<bool>> = Rc::new(Cell::new(false));
        let last_pos: Rc<RefCell<(i32, i32)>> = Rc::new(RefCell::new((0, 0)));

        {
            let is_file_drag = Rc::clone(&is_file_drag);
            let last_pos = Rc::clone(&last_pos);
            let handle = handle.clone();
            wv.connect_drag_motion(move |_, ctx, x, y, _| {
                if has_uri_list_target(ctx) {
                    is_file_drag.set(true);
                    *last_pos.borrow_mut() = (x, y);
                    let _ = handle.emit(
                        "os-file-drop://over",
                        DndOverPayload {
                            position: DndPosition { x, y },
                        },
                    );
                }
                false
            });
        }

        {
            let is_file_drag = Rc::clone(&is_file_drag);
            let handle = handle.clone();
            wv.connect_drag_leave(move |_, _, _| {
                if is_file_drag.replace(false) {
                    let _ = handle.emit("os-file-drop://leave", ());
                }
            });
        }

        {
            let pending_drop_pos = Rc::clone(&pending_drop_pos);
            let is_file_drag = Rc::clone(&is_file_drag);
            let last_pos = Rc::clone(&last_pos);
            wv.connect_drag_drop(move |widget, ctx, x, y, time| {
                if !has_uri_list_target(ctx) {
                    return false;
                }
                is_file_drag.set(false);
                let pos = if x == 0 && y == 0 {
                    *last_pos.borrow()
                } else {
                    (x, y)
                };
                pending_drop_pos.set(Some(pos));
                let target = gdk::Atom::intern("text/uri-list");
                widget.drag_get_data(ctx, &target, time);
                true
            });
        }

        {
            let pending_drop_pos = Rc::clone(&pending_drop_pos);
            let handle = handle.clone();
            wv.connect_drag_data_received(move |_, ctx, _, _, data, _, time| {
                let Some((x, y)) = pending_drop_pos.take() else {
                    return;
                };

                let mut paths: Vec<String> = data
                    .uris()
                    .iter()
                    .filter_map(|g| decode_file_uri(g.as_str()))
                    .collect();

                if paths.is_empty() {
                    if let Some(text) = data.text() {
                        paths = text
                            .as_str()
                            .lines()
                            .filter_map(decode_file_uri)
                            .collect();
                    }
                }

                let ok = !paths.is_empty();
                ctx.drag_finish(ok, false, time);
                if ok {
                    let _ = handle.emit(
                        "os-file-drop://drop",
                        DndDropPayload {
                            paths,
                            position: DndPosition { x, y },
                        },
                    );
                }
            });
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(AppState::default())
        .setup(|app| {
            if let Ok(config_dir) = app.path().app_config_dir() {
                let path = settings::settings_file_path(&config_dir);
                if let Ok(loaded) = settings::load_settings_from(&path) {
                    app.state::<AppState>()
                        .transfer_limiter
                        .set_limit(loaded.max_concurrent_transfers as usize);
                }
            }
            #[cfg(target_os = "linux")]
            install_linux_dnd_fallback(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_local_home,
            commands::get_ssh_dir,
            commands::list_local_dir,
            commands::inspect_local_paths,
            commands::stat_local_entry,
            commands::stat_remote_entry,
            commands::connect,
            commands::disconnect,
            commands::set_active_session,
            commands::list_remote_dir,
            commands::transfer_file,
            commands::cancel_transfer,
            commands::retry_transfer,
            commands::list_transfers,
            commands::set_window_theme,
            commands::get_settings,
            commands::save_settings,
            commands::list_profiles,
            commands::save_profile,
            commands::connect_profile,
            commands::delete_profile,
            commands::touch_profile_last_connected,
            commands::import_ssh_config,
            commands::trust_host_key,
            commands::chmod_remote_entry,
            commands::preview_local_file,
            commands::preview_remote_file,
            commands::compress_remote_entries,
            commands::extract_remote_archive,
            commands::open_terminal,
            commands::write_terminal,
            commands::resize_terminal,
            commands::get_terminal_snapshot,
            commands::close_terminal,
            commands::create_local_dir,
            commands::rename_local_entry,
            commands::delete_local_entry,
            commands::delete_local_entries,
            commands::create_remote_dir,
            commands::rename_remote_entry,
            commands::delete_remote_entry,
            commands::delete_remote_entries,
            commands::clear_completed_transfers,
            commands::open_remote_file_for_edit,
            commands::save_remote_edit,
            commands::close_remote_edit,
            commands::list_remote_edits,
            commands::read_clipboard_text,
            commands::write_clipboard_text,
            commands::check_github_release_update,
            commands::install_github_release_update,
        ])
        .run(tauri::generate_context!())
        .expect("error while running UltraFTP application");
}

#[cfg(test)]
mod tests {
    use super::decode_file_uri;

    #[test]
    fn decode_file_uri_handles_spaces_utf8_localhost_and_rejects_non_file() {
        assert_eq!(
            decode_file_uri("file:///home/alex/report.pdf"),
            Some("/home/alex/report.pdf".to_string())
        );
        assert_eq!(
            decode_file_uri("file:///home/alex/my%20docs/caf%C3%A9.txt\r\n"),
            Some("/home/alex/my docs/café.txt".to_string())
        );
        assert_eq!(
            decode_file_uri("file://localhost/tmp/archive.tar.gz"),
            Some("/tmp/archive.tar.gz".to_string())
        );
        assert_eq!(decode_file_uri("https://example.com/file.txt"), None);
        assert_eq!(decode_file_uri("# comment line"), None);
        assert_eq!(decode_file_uri("   "), None);
    }
}
