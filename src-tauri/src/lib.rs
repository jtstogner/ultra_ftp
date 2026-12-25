mod commands;
mod error;
mod local_fs;
mod models;
mod profiles;
mod remote_edit;
mod settings;
mod ssh;
mod state;
mod transfer_control;
mod transfer_limiter;
mod vault;

use state::AppState;
use tauri::Manager;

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
        ])
        .run(tauri::generate_context!())
        .expect("error while running UltraFTP application");
}
