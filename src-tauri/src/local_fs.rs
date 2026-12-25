use std::collections::{BTreeMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use tokio::fs;
use tokio::task::JoinSet;

use crate::error::AppError;
use crate::models::{DeletePhase, DeleteTarget, FileEntry};
use crate::transfer_limiter::ConcurrencyLimiter;

fn default_root_dir() -> String {
    #[cfg(windows)]
    {
        std::env::var("SystemDrive")
            .map(|d| format!("{d}\\"))
            .unwrap_or_else(|_| "C:\\".to_string())
    }
    #[cfg(not(windows))]
    {
        "/".to_string()
    }
}

#[cfg(any(windows, test))]
pub fn normalize_windows_drive_path(path: &str) -> String {
    let bytes = path.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        format!("{path}\\")
    } else {
        path.to_string()
    }
}

pub fn resolve_safe_local_child(base: &Path, rel_posix: &str) -> Result<PathBuf, AppError> {
    let mut result = base.to_path_buf();
    for segment in rel_posix.split('/') {
        if segment.is_empty() {
            continue;
        }
        if segment == "." || segment == ".." || segment.contains('\\') || segment.contains(':') {
            return Err(AppError::InvalidInput(format!(
                "Unsafe relative path segment '{segment}'"
            )));
        }
        result.push(segment);
    }
    Ok(result)
}

pub fn get_home_dir() -> Result<String, AppError> {
    let dir = dirs::home_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(default_root_dir);
    Ok(dir)
}

fn resolve_ssh_dir_from(home: &Path) -> PathBuf {
    let ssh_dir = home.join(".ssh");
    if ssh_dir.is_dir() {
        ssh_dir
    } else {
        home.to_path_buf()
    }
}

pub fn get_ssh_dir() -> Result<String, AppError> {
    let path = match dirs::home_dir() {
        Some(home) => resolve_ssh_dir_from(&home),
        None => PathBuf::from(default_root_dir()),
    };
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(unix)]
fn format_permissions(mode: u32) -> String {
    let flags = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o040, 'r'),
        (0o020, 'w'),
        (0o010, 'x'),
        (0o004, 'r'),
        (0o002, 'w'),
        (0o001, 'x'),
    ];
    let mut out = String::with_capacity(9);
    for (bit, ch) in flags {
        out.push(if mode & bit != 0 { ch } else { '-' });
    }
    out
}

async fn entry_from_path(entry_path: &Path) -> Option<FileEntry> {
    let symlink_meta = fs::symlink_metadata(entry_path).await.ok()?;
    let is_symlink = symlink_meta.file_type().is_symlink();

    let meta = if is_symlink {
        fs::metadata(entry_path).await.ok().or(Some(symlink_meta))
    } else {
        Some(symlink_meta)
    }?;

    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);

    #[cfg(unix)]
    let permissions = {
        use std::os::unix::fs::PermissionsExt;
        Some(format_permissions(meta.permissions().mode()))
    };
    #[cfg(not(unix))]
    let permissions = Some(if meta.permissions().readonly() {
        "r--".to_string()
    } else {
        "rw-".to_string()
    });

    let is_dir = meta.is_dir();
    let name = entry_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| entry_path.to_string_lossy().into_owned());

    Some(FileEntry {
        name,
        path: entry_path.to_string_lossy().into_owned(),
        is_dir,
        is_symlink,
        size: if is_dir { 0 } else { meta.len() },
        modified_ms,
        permissions,
    })
}

pub async fn stat_entry(path: &str) -> Result<Option<FileEntry>, AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let target = PathBuf::from(trimmed);
    Ok(entry_from_path(&target).await)
}

pub async fn inspect_paths(paths: &[String]) -> Result<Vec<FileEntry>, AppError> {
    let mut entries = Vec::with_capacity(paths.len());
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = PathBuf::from(trimmed);
        if let Some(entry) = entry_from_path(&path).await {
            entries.push(entry);
        }
    }
    Ok(entries)
}

pub async fn list_directory(path: &str) -> Result<Vec<FileEntry>, AppError> {
    let target = if path.trim().is_empty() {
        get_home_dir()?
    } else {
        #[cfg(windows)]
        {
            normalize_windows_drive_path(path.trim())
        }
        #[cfg(not(windows))]
        {
            path.to_string()
        }
    };

    let mut read_dir = fs::read_dir(&target).await?;
    let mut entries = Vec::new();

    while let Some(entry) = read_dir.next_entry().await? {
        let entry_path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let symlink_meta = fs::symlink_metadata(&entry_path).await.ok();
        let is_symlink = symlink_meta
            .as_ref()
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false);

        let meta = if is_symlink {
            fs::metadata(&entry_path).await.ok().or(symlink_meta)
        } else {
            symlink_meta
        };

        let (is_dir, size, modified_ms, permissions) = if let Some(m) = meta {
            let modified_ms = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64);

            #[cfg(unix)]
            let permissions = {
                use std::os::unix::fs::PermissionsExt;
                Some(format_permissions(m.permissions().mode()))
            };
            #[cfg(not(unix))]
            let permissions = Some(if m.permissions().readonly() {
                "r--".to_string()
            } else {
                "rw-".to_string()
            });

            (m.is_dir(), if m.is_dir() { 0 } else { m.len() }, modified_ms, permissions)
        } else {
            (false, 0, None, None)
        };

        entries.push(FileEntry {
            name,
            path: entry_path.to_string_lossy().into_owned(),
            is_dir,
            is_symlink,
            size,
            modified_ms,
            permissions,
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(entries)
}

pub async fn create_dir(path: &str) -> Result<(), AppError> {
    if path.trim().is_empty() {
        return Err(AppError::InvalidInput("Folder path cannot be empty".into()));
    }
    fs::create_dir(path).await?;
    Ok(())
}

pub async fn rename_entry(from: &str, to: &str) -> Result<(), AppError> {
    if from.trim().is_empty() || to.trim().is_empty() {
        return Err(AppError::InvalidInput("Source and destination paths are required".into()));
    }
    fs::rename(from, to).await?;
    Ok(())
}

pub async fn delete_entries_with_progress<F>(
    targets: &[DeleteTarget],
    limiter: Arc<ConcurrencyLimiter>,
    on_progress: F,
) -> Result<(), AppError>
where
    F: Fn(DeletePhase, u32, u32, Option<String>) + Send + Sync + 'static,
{
    if targets.is_empty() {
        return Err(AppError::InvalidInput("No items specified for deletion".into()));
    }
    for target in targets {
        if target.path.trim().is_empty() {
            return Err(AppError::InvalidInput("Path cannot be empty".into()));
        }
    }

    let on_progress = Arc::new(on_progress);

    // Phase 1: Scan all target entries, deduplicating overlapping paths.
    let mut dirs_to_scan: VecDeque<PathBuf> = VecDeque::new();
    let mut dirs_to_remove: Vec<PathBuf> = Vec::new();
    let mut files_to_remove: Vec<(PathBuf, bool)> = Vec::new(); // (path, is_dir_symlink)
    let mut seen_dirs: HashSet<PathBuf> = HashSet::new();
    let mut seen_files: HashSet<PathBuf> = HashSet::new();

    for target in targets {
        let root = PathBuf::from(&target.path);
        let sym_meta = fs::symlink_metadata(&root)
            .await
            .map_err(|e| AppError::io_path(&root, e))?;
        let is_symlink = sym_meta.file_type().is_symlink();
        if !target.is_dir || is_symlink {
            if seen_files.insert(root.clone()) {
                files_to_remove.push((root, target.is_dir && is_symlink));
            }
        } else if seen_dirs.insert(root.clone()) {
            dirs_to_scan.push_back(root.clone());
            dirs_to_remove.push(root);
        }
    }

    if !dirs_to_scan.is_empty() {
        while let Some(dir) = dirs_to_scan.pop_front() {
            on_progress(
                DeletePhase::Scanning,
                0,
                (files_to_remove.len() + dirs_to_remove.len()) as u32,
                Some(dir.to_string_lossy().into_owned()),
            );

            let mut read_dir = fs::read_dir(&dir)
                .await
                .map_err(|e| AppError::io_path(&dir, e))?;
            while let Some(entry) = read_dir
                .next_entry()
                .await
                .map_err(|e| AppError::io_path(&dir, e))?
            {
                let entry_path = entry.path();
                let entry_sym = fs::symlink_metadata(&entry_path)
                    .await
                    .map_err(|e| AppError::io_path(&entry_path, e))?;
                let is_symlink = entry_sym.file_type().is_symlink();
                if entry_sym.file_type().is_dir() && !is_symlink {
                    if seen_dirs.insert(entry_path.clone()) {
                        dirs_to_scan.push_back(entry_path.clone());
                        dirs_to_remove.push(entry_path);
                    }
                } else if seen_files.insert(entry_path.clone()) {
                    files_to_remove.push((entry_path, false));
                }
            }
        }
    }

    let total = (files_to_remove.len() + dirs_to_remove.len()) as u32;
    let deleted = Arc::new(AtomicU32::new(0));
    on_progress(DeletePhase::Deleting, 0, total, None);

    // Phase 2A: Delete all files and symlinks in parallel, bounded by `limiter`.
    if !files_to_remove.is_empty() {
        let mut join_set: JoinSet<Result<(), AppError>> = JoinSet::new();
        for (file_path, is_dir_symlink) in files_to_remove {
            let limiter_clone = Arc::clone(&limiter);
            let progress_clone = Arc::clone(&on_progress);
            let deleted_clone = Arc::clone(&deleted);

            join_set.spawn(async move {
                let _permit = limiter_clone.acquire().await;
                let label = file_path.to_string_lossy().into_owned();
                if is_dir_symlink {
                    #[cfg(windows)]
                    fs::remove_dir(&file_path)
                        .await
                        .map_err(|e| AppError::io_path(&file_path, e))?;
                    #[cfg(not(windows))]
                    fs::remove_file(&file_path)
                        .await
                        .map_err(|e| AppError::io_path(&file_path, e))?;
                } else {
                    fs::remove_file(&file_path)
                        .await
                        .map_err(|e| AppError::io_path(&file_path, e))?;
                }
                let done = deleted_clone.fetch_add(1, Ordering::Relaxed) + 1;
                progress_clone(DeletePhase::Deleting, done, total, Some(label));
                Ok(())
            });
        }

        while let Some(res) = join_set.join_next().await {
            match res {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    join_set.abort_all();
                    return Err(e);
                }
                Err(join_err) if !join_err.is_cancelled() => {
                    join_set.abort_all();
                    return Err(AppError::Io(std::io::Error::new(
                        std::io::ErrorKind::Other,
                        format!("Local file deletion task panicked: {join_err}"),
                    )));
                }
                Err(_) => {}
            }
        }
    }

    // Phase 2B: Delete directories deepest-first, running each depth level in parallel.
    let mut dirs_by_depth: BTreeMap<usize, Vec<PathBuf>> = BTreeMap::new();
    for dir in dirs_to_remove {
        let depth = dir.components().count();
        dirs_by_depth.entry(depth).or_default().push(dir);
    }

    for (_depth, dirs_at_depth) in dirs_by_depth.into_iter().rev() {
        let mut join_set: JoinSet<Result<(), AppError>> = JoinSet::new();
        for dir_path in dirs_at_depth {
            let limiter_clone = Arc::clone(&limiter);
            let progress_clone = Arc::clone(&on_progress);
            let deleted_clone = Arc::clone(&deleted);

            join_set.spawn(async move {
                let _permit = limiter_clone.acquire().await;
                let label = dir_path.to_string_lossy().into_owned();
                fs::remove_dir(&dir_path)
                    .await
                    .map_err(|e| AppError::io_path(&dir_path, e))?;
                let done = deleted_clone.fetch_add(1, Ordering::Relaxed) + 1;
                progress_clone(DeletePhase::Deleting, done, total, Some(label));
                Ok(())
            });
        }

        while let Some(res) = join_set.join_next().await {
            match res {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    join_set.abort_all();
                    return Err(e);
                }
                Err(join_err) if !join_err.is_cancelled() => {
                    join_set.abort_all();
                    return Err(AppError::Io(std::io::Error::new(
                        std::io::ErrorKind::Other,
                        format!("Local directory deletion task panicked: {join_err}"),
                    )));
                }
                Err(_) => {}
            }
        }
    }

    on_progress(DeletePhase::Completed, total, total, None);
    Ok(())
}

#[cfg(test)]
pub async fn delete_entry_with_progress<F>(
    path: &str,
    is_dir: bool,
    limiter: Arc<ConcurrencyLimiter>,
    on_progress: F,
) -> Result<(), AppError>
where
    F: Fn(DeletePhase, u32, u32, Option<String>) + Send + Sync + 'static,
{
    delete_entries_with_progress(
        &[DeleteTarget {
            path: path.to_string(),
            is_dir,
        }],
        limiter,
        on_progress,
    )
    .await
}

#[cfg(test)]
pub async fn delete_entry(path: &str, is_dir: bool) -> Result<(), AppError> {
    delete_entry_with_progress(
        path,
        is_dir,
        ConcurrencyLimiter::new(4),
        |_, _, _, _| {},
    )
    .await
}

pub async fn collect_local_tree(
    root: &Path,
) -> Result<(Vec<String>, Vec<(PathBuf, String, u64)>, u64), AppError> {
    let mut rel_dirs = Vec::new();
    let mut rel_files = Vec::new();
    let mut total_bytes: u64 = 0;

    let mut queue = VecDeque::new();
    queue.push_back((root.to_path_buf(), String::new()));

    while let Some((abs_dir, rel_dir)) = queue.pop_front() {
        let mut read_dir = match fs::read_dir(&abs_dir).await {
            Ok(rd) => rd,
            Err(e) if abs_dir != root && e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(AppError::io_path(&abs_dir, e)),
        };
        while let Some(entry) = read_dir
            .next_entry()
            .await
            .map_err(|e| AppError::io_path(&abs_dir, e))?
        {
            let entry_path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel_path = if rel_dir.is_empty() {
                name
            } else {
                format!("{rel_dir}/{name}")
            };

            let symlink_meta = match fs::symlink_metadata(&entry_path).await {
                Ok(m) => m,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(AppError::io_path(&entry_path, e)),
            };
            let is_symlink = symlink_meta.file_type().is_symlink();
            let meta = if is_symlink {
                match fs::metadata(&entry_path).await {
                    Ok(m) => m,
                    Err(_) => continue,
                }
            } else {
                symlink_meta
            };

            if meta.is_dir() {
                if is_symlink {
                    // Skip directory symlinks to prevent cycles.
                    continue;
                }
                rel_dirs.push(rel_path.clone());
                queue.push_back((entry_path, rel_path));
            } else if meta.is_file() {
                let len = meta.len();
                total_bytes = total_bytes.saturating_add(len);
                rel_files.push((entry_path, rel_path, len));
            }
        }
    }

    Ok((rel_dirs, rel_files, total_bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use uuid::Uuid;

    fn make_temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ultra_ftp_test_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn lists_dirs_before_files_with_sizes() {
        let dir = make_temp_dir();
        std::fs::create_dir(dir.join("zebra_dir")).unwrap();
        std::fs::create_dir(dir.join("alpha_dir")).unwrap();
        std::fs::write(dir.join("beta.txt"), b"hello").unwrap();
        std::fs::write(dir.join("Alpha.txt"), b"world!").unwrap();

        let entries = list_directory(dir.to_str().unwrap()).await.unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["alpha_dir", "zebra_dir", "Alpha.txt", "beta.txt"]);
        assert!(entries[0].is_dir);
        assert_eq!(entries[0].size, 0);
        assert!(!entries[2].is_dir);
        assert_eq!(entries[2].size, 6);
        assert_eq!(entries[3].size, 5);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn create_rename_and_delete_local_entries() {
        let dir = make_temp_dir();
        let folder = dir.join("sub");
        let renamed_folder = dir.join("sub_renamed");
        let file = renamed_folder.join("note.txt");
        let renamed_file = renamed_folder.join("note2.txt");

        create_dir(folder.to_str().unwrap()).await.unwrap();
        assert!(folder.is_dir());

        rename_entry(folder.to_str().unwrap(), renamed_folder.to_str().unwrap())
            .await
            .unwrap();
        assert!(!folder.exists());
        assert!(renamed_folder.is_dir());

        std::fs::write(&file, b"abc").unwrap();
        rename_entry(file.to_str().unwrap(), renamed_file.to_str().unwrap())
            .await
            .unwrap();
        assert!(!file.exists());
        assert!(renamed_file.is_file());

        delete_entry(renamed_file.to_str().unwrap(), false)
            .await
            .unwrap();
        assert!(!renamed_file.exists());

        delete_entry(renamed_folder.to_str().unwrap(), true)
            .await
            .unwrap();
        assert!(!renamed_folder.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_ssh_dir_prefers_dot_ssh_when_present() {
        let home = make_temp_dir();
        assert_eq!(resolve_ssh_dir_from(&home), home);

        let ssh_dir = home.join(".ssh");
        std::fs::create_dir(&ssh_dir).unwrap();
        assert_eq!(resolve_ssh_dir_from(&home), ssh_dir);

        let _ = std::fs::remove_dir_all(&home);
    }

    #[tokio::test]
    async fn collect_local_tree_gathers_nested_dirs_and_files() {
        let root = make_temp_dir();
        let nested = root.join("sub").join("deep");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(root.join("top.txt"), b"1234").unwrap();
        std::fs::write(nested.join("inner.bin"), b"abcdef").unwrap();

        let (dirs, files, total_bytes) = collect_local_tree(&root).await.unwrap();
        assert!(dirs.contains(&"sub".to_string()));
        assert!(dirs.contains(&"sub/deep".to_string()));
        assert_eq!(files.len(), 2);
        assert_eq!(total_bytes, 10);

        let rel_paths: Vec<&str> = files.iter().map(|(_, r, _)| r.as_str()).collect();
        assert!(rel_paths.contains(&"top.txt"));
        assert!(rel_paths.contains(&"sub/deep/inner.bin"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn normalize_windows_drive_path_adds_backslash() {
        assert_eq!(normalize_windows_drive_path("C:"), "C:\\");
        assert_eq!(normalize_windows_drive_path("d:"), "d:\\");
        assert_eq!(normalize_windows_drive_path("C:\\Users"), "C:\\Users");
        assert_eq!(normalize_windows_drive_path("/home/user"), "/home/user");
    }

    #[test]
    fn resolve_safe_local_child_joins_and_rejects_traversal() {
        let base = Path::new("/tmp/ultra_root");
        let joined = resolve_safe_local_child(base, "sub/nested/file.txt").unwrap();
        assert_eq!(joined, base.join("sub").join("nested").join("file.txt"));

        assert!(resolve_safe_local_child(base, "../escape").is_err());
        assert!(resolve_safe_local_child(base, "sub/../../escape").is_err());
        assert!(resolve_safe_local_child(base, "C:evil").is_err());
        assert!(resolve_safe_local_child(base, "a\\b").is_err());
    }

    #[tokio::test]
    async fn delete_entry_with_progress_reports_scan_and_delete_counts() {
        let root = make_temp_dir();
        let sub_a = root.join("sub_a");
        let sub_b = root.join("sub_b");
        let deep = sub_a.join("deep");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::create_dir_all(&sub_b).unwrap();
        std::fs::write(root.join("a.txt"), b"1").unwrap();
        std::fs::write(sub_a.join("b.txt"), b"2").unwrap();
        std::fs::write(sub_b.join("c.txt"), b"3").unwrap();
        std::fs::write(deep.join("d.txt"), b"4").unwrap();

        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let events_clone = Arc::clone(&events);
        delete_entry_with_progress(
            root.to_str().unwrap(),
            true,
            ConcurrencyLimiter::new(4),
            move |phase, done, total, _| {
                events_clone.lock().unwrap().push((phase, done, total));
            },
        )
        .await
        .unwrap();

        assert!(!root.exists());
        let recorded = events.lock().unwrap();
        assert!(recorded.iter().any(|(p, _, _)| *p == DeletePhase::Scanning));
        assert!(recorded.iter().any(|(p, _, _)| *p == DeletePhase::Deleting));
        // 4 files + 4 dirs (deep, sub_a, sub_b, root) = 8 items
        assert_eq!(recorded.last(), Some(&(DeletePhase::Completed, 8, 8)));
    }

    #[tokio::test]
    async fn delete_entries_with_progress_removes_multiple_files_and_folders() {
        let root = make_temp_dir();
        let file_a = root.join("a.txt");
        let file_b = root.join("b.txt");
        let folder_a = root.join("folder_a");
        let nested = folder_a.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(&file_a, b"a").unwrap();
        std::fs::write(&file_b, b"b").unwrap();
        std::fs::write(folder_a.join("inner.txt"), b"i").unwrap();
        std::fs::write(nested.join("leaf.txt"), b"l").unwrap();
        let survivor = root.join("keep.txt");
        std::fs::write(&survivor, b"keep").unwrap();

        let targets = vec![
            DeleteTarget {
                path: file_a.to_string_lossy().into_owned(),
                is_dir: false,
            },
            DeleteTarget {
                path: file_b.to_string_lossy().into_owned(),
                is_dir: false,
            },
            DeleteTarget {
                path: folder_a.to_string_lossy().into_owned(),
                is_dir: true,
            },
        ];

        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let events_clone = Arc::clone(&events);
        delete_entries_with_progress(&targets, ConcurrencyLimiter::new(4), move |phase, done, total, _| {
            events_clone.lock().unwrap().push((phase, done, total));
        })
        .await
        .unwrap();

        assert!(!file_a.exists());
        assert!(!file_b.exists());
        assert!(!folder_a.exists());
        assert!(survivor.exists());
        // 2 top files + 2 folder files + 2 dirs (nested, folder_a) = 6 items
        let recorded = events.lock().unwrap();
        assert_eq!(recorded.last(), Some(&(DeletePhase::Completed, 6, 6)));

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn collect_local_tree_skips_broken_symlinks() {
        let root = make_temp_dir();
        std::fs::write(root.join("ok.txt"), b"ok").unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("does_not_exist"), root.join("broken_link"))
            .unwrap();

        let (_dirs, files, total_bytes) = collect_local_tree(&root).await.unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(total_bytes, 2);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn inspect_paths_returns_file_and_dir_entries() {
        let root = make_temp_dir();
        let file = root.join("hello.txt");
        let sub = root.join("folder");
        std::fs::write(&file, b"abcde").unwrap();
        std::fs::create_dir(&sub).unwrap();

        let missing = root.join("missing.txt");
        let entries = inspect_paths(&[
            file.to_string_lossy().into_owned(),
            sub.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
        ])
        .await
        .unwrap();

        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "hello.txt");
        assert!(!entries[0].is_dir);
        assert_eq!(entries[0].size, 5);
        assert_eq!(entries[1].name, "folder");
        assert!(entries[1].is_dir);
        assert_eq!(entries[1].size, 0);

        let _ = std::fs::remove_dir_all(&root);
    }
}
