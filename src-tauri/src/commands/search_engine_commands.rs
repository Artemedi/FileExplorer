use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::State;
use walkdir::WalkDir;

use crate::state::searchengine_data::{
    IndexingProgress, SearchEngineInfo, SearchEngineState, SearchEngineStatus,
};
use crate::{log_error, log_info};

// Type alias for the search result type returned by the engine
type SearchResult = Vec<(String, f32)>;

fn clone_search_engine_state(
    state: &Arc<Mutex<SearchEngineState>>,
) -> Result<SearchEngineState, String> {
    let guard = state
        .lock()
        .map_err(|_| "Failed to acquire lock on search engine state".to_string())?;
    Ok(guard.clone())
}

/// Searches the indexed files based on the provided query string.
///
/// # Arguments
/// * `query` - The search query string
/// * `search_engine_state` - The state containing the search engine
///
/// # Returns
/// * `Ok(SearchResult)` - A vector of paths and their relevance scores that match the query
/// * `Err(String)` - If there was an error during the search operation
///
/// # Example
/// ```rust
/// let result = search("document".to_string(), search_engine_state).await;
/// match result {
///     Ok(matches) => {
///         for (path, score) in matches {
///             println!("Match: {} (score: {})", path, score);
///         }
///     },
///     Err(err) => println!("Search error: {}", err),
/// }
/// ```
#[tauri::command]
pub fn search(
    query: String,
    search_engine_state: State<Arc<Mutex<SearchEngineState>>>,
) -> Result<SearchResult, String> {
    search_impl(query, search_engine_state.inner().clone())
}

pub fn search_impl(
    query: String,
    state: Arc<Mutex<SearchEngineState>>,
) -> Result<SearchResult, String> {
    log_info!("Search implementation called with query: {}", query);
    let engine = clone_search_engine_state(&state)?;
    engine.search(&query)
}

/// Searches the indexed files based on the provided query string,
/// filtering results to only include files with the specified extensions.
///
/// # Arguments
/// * `query` - The search query string
/// * `extensions` - A vector of file extensions to filter by (e.g., ["txt", "md"])
/// * `search_engine_state` - The state containing the search engine
///
/// # Returns
/// * `Ok(SearchResult)` - A vector of paths and their relevance scores that match the query and extensions
/// * `Err(String)` - If there was an error during the search operation
///
/// # Example
/// ```rust
/// let result = search_with_extension(
///     "document".to_string(),
///     vec!["txt".to_string(), "md".to_string()],
///     search_engine_state
/// ).await;
/// match result {
///     Ok(matches) => {
///         for (path, score) in matches {
///             println!("Match: {} (score: {})", path, score);
///         }
///     },
///     Err(err) => println!("Search error: {}", err),
/// }
/// ```
#[tauri::command]
pub fn search_with_extension(
    query: String,
    extensions: Vec<String>,
    search_engine_state: State<Arc<Mutex<SearchEngineState>>>,
) -> Result<SearchResult, String> {
    search_with_extension_impl(query, extensions, search_engine_state.inner().clone())
}

pub fn search_with_extension_impl(
    query: String,
    extensions: Vec<String>,
    state: Arc<Mutex<SearchEngineState>>,
) -> Result<SearchResult, String> {
    log_info!(
        "Search with extension called: query='{}', extensions={:?}",
        query,
        extensions
    );
    let engine = clone_search_engine_state(&state)?;
    engine.search_by_extension(&query, extensions)
}

/// Recursively adds all files from a directory to the search engine index using chunked processing.
///
/// Updated to use chunked indexing by default for better performance and responsiveness.
/// Processes files in chunks to prevent UI freezes during indexing of large directories.
///
/// # Arguments
/// * `folder` - The path to the directory to index
/// * `search_engine_state` - The state containing the search engine
///
/// # Returns
/// * `Ok(())` - If the indexing was successfully started
/// * `Err(String)` - If there was an error starting the indexing process
///
/// # Example
/// ```rust
/// let result = add_paths_recursive("/path/to/documents".to_string(), search_engine_state).await;
/// match result {
///     Ok(_) => println!("Started indexing the directory"),
///     Err(err) => println!("Failed to start indexing: {}", err),
/// }
/// ```
#[tauri::command]
pub fn add_paths_recursive(
    folder: String,
    search_engine_state: State<Arc<Mutex<SearchEngineState>>>,
) -> Result<(), String> {
    add_paths_recursive_impl(folder, search_engine_state.inner().clone())
}

#[tauri::command]
pub async fn add_paths_recursive_async(
    folder: String,
    search_engine_state: State<'_, Arc<Mutex<SearchEngineState>>>,
) -> Result<(), String> {
    let state = search_engine_state.inner().clone();
    tokio::task::spawn_blocking(move || add_paths_recursive_impl(folder, state))
        .await
        .map_err(|e| format!("Indexing task panicked: {e:?}"))?
}

pub fn add_paths_recursive_impl(
    folder: String,
    state: Arc<Mutex<SearchEngineState>>,
) -> Result<(), String> {
    log_info!(
        "Add paths recursive called with folder: {} (using optimized chunked indexing)",
        folder
    );

    // Use smaller chunk size to reduce memory pressure and prevent stack overflow
    let default_chunk_size = 150; // Reduced from 350 to prevent memory issues
    let path = PathBuf::from(&folder);

    // Verify the path exists before starting
    if !path.exists() {
        let error_msg = format!("Path does not exist: {folder}");
        log_error!("{}", error_msg);
        return Err(error_msg);
    }

    log_info!(
        "Starting optimized chunked indexing for path: {} with chunk size: {}",
        folder,
        default_chunk_size
    );

    let engine_state = clone_search_engine_state(&state)?;
    let result = engine_state.start_chunked_indexing(path, default_chunk_size);

    match &result {
        Ok(_) => log_info!(
            "Optimized chunked indexing started successfully for: {}",
            folder
        ),
        Err(e) => log_error!("Optimized chunked indexing failed for {}: {}", folder, e),
    }

    result
}

/// Adds a single file to the search engine index.
///
/// # Arguments
/// * `path` - The path to the file to add to the index
/// * `search_engine_state` - The state containing the search engine
///
/// # Returns
/// * `Ok(())` - If the file was successfully added to the index
/// * `Err(String)` - If there was an error adding the file
///
/// # Example
/// ```rust
/// let result = add_path("/path/to/document.txt".to_string(), search_engine_state).await;
/// match result {
///     Ok(_) => println!("File added to index"),
///     Err(err) => println!("Failed to add file: {}", err),
/// }
/// ```
#[tauri::command]
pub fn add_path(
    path: String,
    search_engine_state: State<Arc<Mutex<SearchEngineState>>>,
) -> Result<(), String> {
    add_path_impl(path, search_engine_state.inner().clone())
}

pub fn add_path_impl(path: String, state: Arc<Mutex<SearchEngineState>>) -> Result<(), String> {
    log_info!("Add path called with: {}", path);
    let engine = clone_search_engine_state(&state)?;
    engine.add_path(&path)
}

/// Recursively removes a directory and all its contents from the search engine index.
///
/// # Arguments
/// * `folder` - The path to the directory to remove from the index
/// * `search_engine_state` - The state containing the search engine
///
/// # Returns
/// * `Ok(())` - If the directory was successfully removed from the index
/// * `Err(String)` - If there was an error removing the directory
///
/// # Example
/// ```rust
/// let result = remove_paths_recursive("/path/to/old_documents".to_string(), search_engine_state).await;
/// match result {
///     Ok(_) => println!("Directory removed from index"),
///     Err(err) => println!("Failed to remove directory: {}", err),
/// }
/// ```
#[tauri::command]
pub fn remove_paths_recursive(
    folder: String,
    search_engine_state: State<Arc<Mutex<SearchEngineState>>>,
) -> Result<(), String> {
    remove_paths_recursive_impl(folder, search_engine_state.inner().clone())
}

pub fn remove_paths_recursive_impl(
    folder: String,
    state: Arc<Mutex<SearchEngineState>>,
) -> Result<(), String> {
    log_info!("Remove paths recursive called with folder: {}", folder);
    let engine = clone_search_engine_state(&state)?;
    engine.remove_paths_recursive(&folder)
}

/// Removes a single file from the search engine index.
///
/// # Arguments
/// * `path` - The path to the file to remove from the index
/// * `search_engine_state` - The state containing the search engine
///
/// # Returns
/// * `Ok(())` - If the file was successfully removed from the index
/// * `Err(String)` - If there was an error removing the file
///
/// # Example
/// ```rust
/// let result = remove_path("/path/to/old_document.txt".to_string(), search_engine_state).await;
/// match result {
///     Ok(_) => println!("File removed from index"),
///     Err(err) => println!("Failed to remove file: {}", err),
/// }
/// ```
#[tauri::command]
pub fn remove_path(
    path: String,
    search_engine_state: State<Arc<Mutex<SearchEngineState>>>,
) -> Result<(), String> {
    remove_path_impl(path, search_engine_state.inner().clone())
}

pub fn remove_path_impl(path: String, state: Arc<Mutex<SearchEngineState>>) -> Result<(), String> {
    log_info!("Remove path called with: {}", path);
    let engine = clone_search_engine_state(&state)?;
    engine.remove_path(&path)
}

/// Clears all indexed data from the search engine.
///
/// # Arguments
/// * `search_engine_state` - The state containing the search engine
///
/// # Returns
/// * `Ok(())` - If the search engine was successfully cleared
/// * `Err(String)` - If there was an error clearing the search engine
///
/// # Example
/// ```rust
/// let result = clear_search_engine(search_engine_state).await;
/// match result {
///     Ok(_) => println!("Search engine index cleared"),
///     Err(err) => println!("Failed to clear search engine: {}", err),
/// }
/// ```
#[tauri::command]
pub fn clear_search_engine(
    search_engine_state: State<Arc<Mutex<SearchEngineState>>>,
) -> Result<(), String> {
    clear_search_engine_impl(search_engine_state.inner().clone())
}

pub fn clear_search_engine_impl(state: Arc<Mutex<SearchEngineState>>) -> Result<(), String> {
    log_info!("Clear search engine called");

    let state = clone_search_engine_state(&state)?;
    // Strict lock order: data -> engine
    let mut data = state
        .data
        .lock()
        .map_err(|_| "Failed to acquire lock on search engine data")?;
    let mut engine = state
        .engine
        .write()
        .map_err(|_| "Failed to acquire write lock on search engine")?;
    engine.clear();
    data.last_updated = chrono::Utc::now().timestamp_millis().max(0) as u64;

    Ok(())
}

/// Retrieves comprehensive information about the search engine's current state
/// including status, indexing progress, metrics, recent activity, and engine statistics.
///
/// # Arguments
/// * `search_engine_state` - The state containing the search engine
///
/// # Returns
/// * `Ok(SearchEngineInfo)` - A struct containing all relevant search engine information
/// * `Err(String)` - If there was an error retrieving the information
///
/// # Example
/// ```rust
/// let result = get_search_engine_info(search_engine_state).await;
/// match result {
///     Ok(info) => {
///         println!("Search engine status: {:?}", info.status);
///         println!("Indexing progress: {:.2}%", info.progress.percentage_complete);
///         println!("Files indexed: {}/{}", info.progress.files_indexed, info.progress.files_discovered);
///         println!("Currently indexing: {:?}", info.progress.current_path);
///         println!("Remaining time estimate: {:?} ms", info.progress.estimated_time_remaining);
///         
///         println!("Total searches: {}", info.metrics.total_searches);
///         println!("Average search time: {:?} ms", info.metrics.average_search_time_ms);
///         println!("Last indexing duration: {:?} ms", info.metrics.last_indexing_duration_ms);
///         
///         println!("Recent searches: {:?}", info.recent_activity.recent_searches);
///         println!("Most accessed paths: {:?}", info.recent_activity.most_accessed_paths);
///         
///         println!("Index size: {} entries", info.stats.trie_size);
///         println!("Cache size: {} entries", info.stats.cache_size);
///         
///         println!("Last updated: {}", info.last_updated);
///         
///         // Convert timestamp to readable date if needed
///         let datetime = chrono::DateTime::from_timestamp_millis(info.last_updated as i64)
///             .map(|dt| dt.to_rfc3339());
///         println!("Last updated (readable): {:?}", datetime);
///     },
///     Err(err) => println!("Failed to get search engine info: {}", err),
/// }
/// ```
#[tauri::command]
pub async fn get_search_engine_info(
    search_engine_state: State<'_, Arc<Mutex<SearchEngineState>>>,
) -> Result<SearchEngineInfo, String> {
    get_search_engine_info_impl(search_engine_state.inner().clone())
}

pub fn get_search_engine_info_impl(
    state: Arc<Mutex<SearchEngineState>>,
) -> Result<SearchEngineInfo, String> {
    log_info!("Get search engine info called");
    let engine = clone_search_engine_state(&state)?;
    Ok(engine.get_search_engine_info())
}

#[tauri::command]
pub async fn get_indexing_progress(
    search_engine_state: State<'_, Arc<Mutex<SearchEngineState>>>,
) -> Result<IndexingProgress, String> {
    let state = clone_search_engine_state(search_engine_state.inner())?;
    let data = state.data.lock().map_err(|e| e.to_string())?;
    let progress = data.progress.clone();

    // Add debug logging for every progress request
    #[cfg(feature = "index-progress-logging")]
    log_info!(
        "Progress API: discovered={}, indexed={}, percentage={:.1}%, current_path={:?}, status={:?}",
        progress.files_indexed,
        progress.files_discovered,
        progress.percentage_complete,
        progress.current_path.as_ref().and_then(|p| p.split(&['/', '\\'][..]).last()).unwrap_or(""),
        data.status
    );

    Ok(progress)
}

#[tauri::command]
pub async fn get_indexing_status(
    search_engine_state: State<'_, Arc<Mutex<SearchEngineState>>>,
) -> Result<String, String> {
    let state = clone_search_engine_state(search_engine_state.inner())?;
    let data = state.data.lock().map_err(|e| e.to_string())?;
    let status = format!("{:?}", data.status);

    // Add debug logging
    log_info!("Status request: {}", status);

    Ok(status)
}

#[tauri::command]
pub async fn stop_indexing(
    search_engine_state: State<'_, Arc<Mutex<SearchEngineState>>>,
) -> Result<(), String> {
    log_info!("Stopping indexing process");
    let state = clone_search_engine_state(search_engine_state.inner())?;
    state.stop_indexing()
}

#[tauri::command]
pub async fn set_search_current_directory(
    path: Option<String>,
    search_engine_state: State<'_, Arc<Mutex<SearchEngineState>>>,
) -> Result<(), String> {
    set_search_current_directory_impl(path, search_engine_state.inner().clone())
}

pub fn set_search_current_directory_impl(
    path: Option<String>,
    state: Arc<Mutex<SearchEngineState>>,
) -> Result<(), String> {
    let engine_state = clone_search_engine_state(&state)?;
    engine_state.set_current_directory(path)
}

#[cfg(test)]
mod tests_autocomplete_commands {
    use super::*;
    use crate::state::searchengine_data::SearchEngineStatus;
    use std::fs::File;
    use std::io::Write;
    use std::time::{Duration, Instant};
    use tempfile::TempDir;

    // Helper function to create an isolated test SearchEngineState with RAII TempDir
    fn create_test_search_engine_state() -> (Arc<Mutex<SearchEngineState>>, TempDir) {
        let (settings_state, settings_dir) =
            crate::state::searchengine_data::create_isolated_test_settings();
        let engine_state = Arc::new(Mutex::new(SearchEngineState::new(settings_state)));
        (engine_state, settings_dir)
    }

    fn wait_until<F>(timeout: Duration, mut predicate: F) -> bool
    where
        F: FnMut() -> bool,
    {
        let start = Instant::now();
        while !predicate() {
            if start.elapsed() >= timeout {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        true
    }

    // Helper to create a temporary file with content
    fn create_temp_file(dir: &TempDir, filename: &str, content: &str) -> PathBuf {
        let file_path = dir.path().join(filename);
        let mut file = File::create(&file_path).unwrap();
        write!(file, "{content}").unwrap();
        file_path
    }

    #[test]
    fn test_search_impl_with_empty_engine() {
        let (state, _settings_dir) = create_test_search_engine_state();
        let results = search_impl("test".to_string(), state);
        assert!(results.is_ok());
        assert_eq!(results.unwrap().len(), 0);
    }

    #[test]
    fn test_search_with_extension_impl_with_empty_engine() {
        let (state, _settings_dir) = create_test_search_engine_state();
        let results =
            search_with_extension_impl("test".to_string(), vec!["txt".to_string()], state);
        assert!(results.is_ok());
        assert_eq!(results.unwrap().len(), 0);
    }

    #[test]
    fn test_add_and_search_path() {
        let temp_dir = TempDir::new().unwrap();
        let file_path = create_temp_file(&temp_dir, "test.txt", "This is a test document");

        let (state, _settings_dir) = create_test_search_engine_state();

        // Add the file to the index
        let add_result = add_path_impl(file_path.to_string_lossy().to_string(), state.clone());
        assert!(add_result.is_ok());

        // Search for a term that should be in the file
        let search_result = search_impl("test".to_string(), state.clone());
        assert!(search_result.is_ok());

        let results = search_result.unwrap();
        assert_eq!(results.len(), 1);
        assert!(results[0].0.contains("test.txt"));
    }

    #[test]
    fn test_add_and_remove_path() {
        let temp_dir = TempDir::new().unwrap();
        let file_path = create_temp_file(&temp_dir, "test.txt", "This is a test document");

        let (state, _settings_dir) = create_test_search_engine_state();

        // Add the file to the index
        let add_result = add_path_impl(file_path.to_string_lossy().to_string(), state.clone());
        assert!(add_result.is_ok());

        // Remove the file from the index
        let remove_result =
            remove_path_impl(file_path.to_string_lossy().to_string(), state.clone());
        assert!(remove_result.is_ok());

        // Search for a term that was in the file
        let search_result = search_impl("test".to_string(), state.clone());
        assert!(search_result.is_ok());

        // Verify the file is no longer in the index
        let results = search_result.unwrap();
        assert_eq!(results.len(), 0);
    }

    #[test]
    fn test_recursive_add_and_remove() {
        let temp_dir = TempDir::new().unwrap();
        let subdir = temp_dir.path().join("subdir");
        std::fs::create_dir_all(&subdir).unwrap();

        let _file1 = create_temp_file(&temp_dir, "test1.txt", "This is test document one");
        let file2_dir = TempDir::new_in(&subdir).unwrap();
        let _file2 = create_temp_file(&file2_dir, "test2.txt", "This is test document two");

        let (state, _settings_dir) = create_test_search_engine_state();

        // Add all files recursively
        let add_result =
            add_paths_recursive_impl(temp_dir.path().to_string_lossy().to_string(), state.clone());
        assert!(add_result.is_ok());

        assert!(
            wait_until(Duration::from_secs(5), || {
                get_search_engine_info_impl(state.clone())
                    .map(|info| !matches!(info.status, SearchEngineStatus::Indexing))
                    .unwrap_or(false)
            }),
            "Timed out waiting for recursive indexing to finish"
        );

        // Search for a common term and assert both files were indexed
        let search_result = search_impl("test".to_string(), state.clone());
        assert!(search_result.is_ok());
        let results = search_result.unwrap();
        assert!(
            results.iter().any(|(path, _)| path.contains("test1.txt")),
            "Expected test1.txt in recursive search results: {results:?}"
        );
        assert!(
            results.iter().any(|(path, _)| path.contains("test2.txt")),
            "Expected test2.txt in recursive search results: {results:?}"
        );

        // Remove all files recursively
        let remove_result = remove_paths_recursive_impl(
            temp_dir.path().to_string_lossy().to_string(),
            state.clone(),
        );
        assert!(remove_result.is_ok());

        assert!(
            wait_until(Duration::from_secs(5), || {
                search_impl("test".to_string(), state.clone())
                    .map(|r| r.is_empty())
                    .unwrap_or(false)
            }),
            "Timed out waiting for recursive removal to clear search results"
        );

        // Search again after removal
        let search_result_after = search_impl("test".to_string(), state.clone());
        assert!(search_result_after.is_ok());

        // Verify the files are no longer in the index
        let results = search_result_after.unwrap();
        assert_eq!(results.len(), 0);
    }

    #[test]
    fn test_clear_search_engine() {
        let temp_dir = TempDir::new().unwrap();
        let file_path = create_temp_file(&temp_dir, "test.txt", "This is a test document");

        let (state, _settings_dir) = create_test_search_engine_state();

        // Add the file to the index
        let add_result = add_path_impl(file_path.to_string_lossy().to_string(), state.clone());
        assert!(add_result.is_ok());

        // Clear the search engine
        let clear_result = clear_search_engine_impl(state.clone());
        assert!(clear_result.is_ok());

        // Search for a term that was in the file
        let search_result = search_impl("test".to_string(), state.clone());
        assert!(search_result.is_ok());

        // Verify the index is empty
        let results = search_result.unwrap();
        assert_eq!(results.len(), 0);
    }

    #[test]
    fn test_get_search_engine_info() {
        let (state, _settings_dir) = create_test_search_engine_state();

        let info_result = get_search_engine_info_impl(state.clone());
        assert!(info_result.is_ok());

        let info = info_result.unwrap();

        // Check that the returned structure has the expected default values
        assert_eq!(info.metrics.total_searches, 0);
        assert_eq!(info.progress.files_indexed, 0);
        assert!(matches!(info.status, SearchEngineStatus::Idle));
    }

    #[test]
    fn test_search_with_extension_filtering() {
        let temp_dir = TempDir::new().unwrap();
        let txt_file = create_temp_file(&temp_dir, "test.txt", "This is a text document");
        let md_file = create_temp_file(&temp_dir, "readme.md", "This is a markdown document");

        let (state, _settings_dir) = create_test_search_engine_state();

        // Add both files to the index
        add_path_impl(txt_file.to_string_lossy().to_string(), state.clone()).unwrap();
        add_path_impl(md_file.to_string_lossy().to_string(), state.clone()).unwrap();

        // Search for "document" with txt extension filter
        let search_result = search_with_extension_impl(
            "document".to_string(),
            vec!["txt".to_string()],
            state.clone(),
        );

        assert!(search_result.is_ok());
        let results = search_result.unwrap();

        // Should only find the txt file
        assert_eq!(results.len(), 1);
        assert!(results[0].0.contains("test.txt"));
    }

    #[test]
    fn test_add_paths_recursive_uses_chunked() {
        let temp_dir = TempDir::new().unwrap();
        let subdir = temp_dir.path().join("subdir");
        std::fs::create_dir_all(&subdir).unwrap();

        let _file1 = create_temp_file(
            &temp_dir,
            "chunked_test1.txt",
            "This is chunked test document one",
        );
        let file2_dir = TempDir::new_in(&subdir).unwrap();
        let _file2 = create_temp_file(
            &file2_dir,
            "chunked_test2.txt",
            "This is chunked test document two",
        );

        let (state, _settings_dir) = create_test_search_engine_state();

        // The updated add_paths_recursive should use chunked indexing internally
        let add_result =
            add_paths_recursive_impl(temp_dir.path().to_string_lossy().to_string(), state.clone());
        assert!(add_result.is_ok());

        assert!(
            wait_until(Duration::from_secs(5), || {
                get_search_engine_info_impl(state.clone())
                    .map(|info| !matches!(info.status, SearchEngineStatus::Indexing))
                    .unwrap_or(false)
            }),
            "Timed out waiting for chunked indexing to complete"
        );

        // Should find both indexed files
        let search_result = search_impl("chunked".to_string(), state.clone());
        assert!(search_result.is_ok());

        let results = search_result.unwrap();
        assert!(
            results
                .iter()
                .any(|(path, _)| path.contains("chunked_test1.txt")),
            "Expected chunked_test1.txt in results: {results:?}"
        );
        assert!(
            results
                .iter()
                .any(|(path, _)| path.contains("chunked_test2.txt")),
            "Expected chunked_test2.txt in results: {results:?}"
        );
    }

    #[test]
    fn test_recursive_add_now_uses_chunked() {
        let temp_dir = TempDir::new().unwrap();
        let subdir = temp_dir.path().join("subdir");
        std::fs::create_dir_all(&subdir).unwrap();

        let _file1 = create_temp_file(&temp_dir, "test1.txt", "This is test document one");
        let file2_dir = TempDir::new_in(&subdir).unwrap();
        let _file2 = create_temp_file(&file2_dir, "test2.txt", "This is test document two");

        let (state, _settings_dir) = create_test_search_engine_state();

        // Add all files recursively (now uses chunked indexing)
        let add_result =
            add_paths_recursive_impl(temp_dir.path().to_string_lossy().to_string(), state.clone());
        assert!(add_result.is_ok());

        assert!(
            wait_until(Duration::from_secs(5), || {
                get_search_engine_info_impl(state.clone())
                    .map(|info| !matches!(info.status, SearchEngineStatus::Indexing))
                    .unwrap_or(false)
            }),
            "Timed out waiting for chunked indexing to complete"
        );

        // Search for a common term and assert both files were indexed
        let search_result = search_impl("test".to_string(), state.clone());
        assert!(search_result.is_ok());
        let results = search_result.unwrap();
        assert!(
            results.iter().any(|(path, _)| path.contains("test1.txt")),
            "Expected test1.txt in results: {results:?}"
        );
        assert!(
            results.iter().any(|(path, _)| path.contains("test2.txt")),
            "Expected test2.txt in results: {results:?}"
        );

        // Remove all files recursively
        let remove_result = remove_paths_recursive_impl(
            temp_dir.path().to_string_lossy().to_string(),
            state.clone(),
        );
        assert!(remove_result.is_ok());

        assert!(
            wait_until(Duration::from_secs(5), || {
                search_impl("test".to_string(), state.clone())
                    .map(|r| r.is_empty())
                    .unwrap_or(false)
            }),
            "Timed out waiting for recursive removal to clear search results"
        );

        // Search again after removal
        let search_result_after = search_impl("test".to_string(), state.clone());
        assert!(search_result_after.is_ok());
        assert!(
            search_result_after.unwrap().is_empty(),
            "Expected empty results after recursive removal"
        );
    }

    #[test]
    fn tp_ipc_07_set_search_current_directory_and_clear_lock_order() {
        let (settings_state, _settings_dir) =
            crate::state::searchengine_data::create_isolated_test_settings();
        let state = Arc::new(Mutex::new(SearchEngineState::new(settings_state)));

        assert!(add_path_impl(r"C:\Alpha\notes.txt".to_string(), Arc::clone(&state)).is_ok());
        assert!(add_path_impl(r"C:\Beta\notes.md".to_string(), Arc::clone(&state)).is_ok());

        assert!(set_search_current_directory_impl(
            Some(r"C:\Alpha".to_string()),
            Arc::clone(&state)
        )
        .is_ok());

        let filtered = search_with_extension_impl(
            "notes".to_string(),
            vec!["txt".to_string()],
            Arc::clone(&state),
        )
        .expect("filtered search");
        assert_eq!(filtered.len(), 1);
        assert!(filtered[0].0.ends_with(".txt"));

        assert!(clear_search_engine_impl(Arc::clone(&state)).is_ok());
        let after_clear = search_impl("notes".to_string(), Arc::clone(&state)).unwrap();
        assert!(after_clear.is_empty());
    }
}

/// Get autocompletion suggestions for a given prefix
///
/// # Arguments
/// * `prefix` - The text prefix to find completions for
/// * `limit` - Maximum number of suggestions to return (default: 10)
/// * `search_engine_state` - The state containing the search engine
///
/// # Returns
/// * `Ok(Vec<String>)` - A vector of suggested completions
/// * `Err(String)` - If there was an error during the operation
///
/// # Example
/// ```rust
/// let suggestions = get_suggestions("doc".to_string(), Some(5), search_engine_state).await;
/// match suggestions {
///     Ok(completions) => {
///         for suggestion in completions {
///             println!("Suggestion: {}", suggestion);
///         }
///     },
///     Err(err) => println!("Suggestion error: {}", err),
/// }
/// ```
#[tauri::command]
pub fn get_suggestions(
    prefix: String,
    limit: Option<usize>,
    search_engine_state: State<Arc<Mutex<SearchEngineState>>>,
) -> Result<Vec<String>, String> {
    get_suggestions_impl(
        prefix,
        limit.unwrap_or(10),
        search_engine_state.inner().clone(),
    )
}

pub fn get_suggestions_impl(
    prefix: String,
    limit: usize,
    state: Arc<Mutex<SearchEngineState>>,
) -> Result<Vec<String>, String> {
    log_info!(
        "Getting suggestions for prefix: {} (limit: {})",
        prefix,
        limit
    );

    if prefix.is_empty() {
        return Ok(Vec::new());
    }

    let search_engine_state = clone_search_engine_state(&state)?;

    // Check if search engine is enabled
    {
        let data = search_engine_state
            .data
            .lock()
            .map_err(|_| "Failed to acquire lock on search engine data")?;
        if !data.config.search_engine_enabled {
            log_error!("Search engine is disabled in configuration.");
            return Err("Search engine is disabled in configuration".to_string());
        }

        // Check if engine is busy indexing
        if matches!(data.status, SearchEngineStatus::Indexing) {
            return Err("Engine is currently indexing".to_string());
        }
    }

    // Use the existing search functionality but limit results for suggestions
    match search_engine_state.search(&prefix) {
        Ok(search_results) => {
            let mut suggestions = Vec::new();
            let mut seen_suggestions = std::collections::HashSet::new();

            // Process search results to extract meaningful suggestions
            for (path, _score) in search_results.into_iter().take(limit * 3) {
                // Get more results to filter from

                // Extract filename suggestions
                if let Some(filename) = path.split(&['/', '\\'][..]).next_back() {
                    // Only suggest if filename starts with prefix (case-insensitive)
                    if filename.to_lowercase().starts_with(&prefix.to_lowercase())
                        && !seen_suggestions.contains(filename)
                        && filename.len() > prefix.len()
                    {
                        // Only suggest if it adds something
                        suggestions.push(filename.to_string());
                        seen_suggestions.insert(filename.to_string());
                    }
                }

                // Extract directory name suggestions from path components
                let path_components: Vec<&str> = path.split(&['/', '\\'][..]).collect();
                for component in path_components {
                    if component.to_lowercase().starts_with(&prefix.to_lowercase())
                        && !seen_suggestions.contains(component)
                        && !component.is_empty()
                        && component.len() > prefix.len()
                    {
                        // Only suggest if it adds something
                        suggestions.push(component.to_string());
                        seen_suggestions.insert(component.to_string());
                    }
                }

                // Stop if we have enough suggestions
                if suggestions.len() >= limit {
                    break;
                }
            }

            // Sort suggestions by relevance (exact prefix match first, then alphabetical)
            suggestions.sort_by(|a, b| {
                let a_lower = a.to_lowercase();
                let b_lower = b.to_lowercase();
                let prefix_lower = prefix.to_lowercase();

                let a_starts = a_lower.starts_with(&prefix_lower);
                let b_starts = b_lower.starts_with(&prefix_lower);

                match (a_starts, b_starts) {
                    (true, false) => std::cmp::Ordering::Less,
                    (false, true) => std::cmp::Ordering::Greater,
                    _ => {
                        // Both start with prefix or neither does, sort by length then alphabetically
                        match a.len().cmp(&b.len()) {
                            std::cmp::Ordering::Equal => a.cmp(b),
                            other => other,
                        }
                    }
                }
            });

            // Limit final results
            suggestions.truncate(limit);

            log_info!(
                "Found {} suggestions for prefix '{}'",
                suggestions.len(),
                prefix
            );
            Ok(suggestions)
        }
        Err(e) => {
            log_error!("Search failed for suggestions: {}", e);
            Err(format!("Search failed: {e}"))
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DirectorySearchEntry {
    pub path: String,
    pub name: String,
    pub directory: String,
    pub is_dir: bool,
    pub size_in_bytes: u64,
    pub last_modified: String,
    pub extension: Option<String>,
    pub score: f32,
}

fn normalize_ext_filter(raw: &str) -> Option<String> {
    let cleaned = raw
        .trim()
        .trim_start_matches('*')
        .trim_start_matches('.')
        .to_lowercase();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn matches_exact_extensions(file_name_lower: &str, exts: &[String]) -> bool {
    if exts.is_empty() {
        return true;
    }
    exts.iter().any(|ext| {
        let suffix = format!(".{ext}");
        file_name_lower.len() > suffix.len() && file_name_lower.ends_with(&suffix)
    })
}

fn format_system_time_iso(time: std::time::SystemTime) -> String {
    let dt: chrono::DateTime<chrono::Local> = time.into();
    dt.format("%Y-%m-%d %H:%M:%S").to_string()
}

pub fn search_in_directory_impl(
    directory: String,
    query: String,
    extensions: Option<Vec<String>>,
    include_hidden: bool,
    max_results: usize,
) -> Result<Vec<DirectorySearchEntry>, String> {
    let root = Path::new(&directory);
    if !root.exists() || !root.is_dir() {
        return Err(format!("Directory does not exist: {directory}"));
    }

    let trimmed_query = query.trim();
    let mut normalized_exts: Vec<String> = extensions
        .unwrap_or_default()
        .into_iter()
        .filter_map(|e| normalize_ext_filter(&e))
        .collect();

    // If user typed "*.ext" or ".ext" in query and didn't provide explicit extensions,
    // treat it as an exact extension filter.
    let mut effective_query = trimmed_query.to_lowercase();
    if normalized_exts.is_empty()
        && (effective_query.starts_with("*.")
            || (effective_query.starts_with('.') && !effective_query[1..].contains('.')))
    {
        if let Some(ext) = normalize_ext_filter(&effective_query) {
            normalized_exts.push(ext);
            effective_query.clear();
        }
    }

    if effective_query.is_empty() && normalized_exts.is_empty() {
        return Ok(Vec::new());
    }

    let limit = max_results.clamp(1, 5000);
    let mut matches: Vec<DirectorySearchEntry> = Vec::new();

    for entry_res in WalkDir::new(root).min_depth(1).into_iter() {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };

        let path = entry.path();
        let name = match path.file_name().and_then(|n| n.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };

        if !include_hidden && name.starts_with('.') {
            continue;
        }

        let is_dir = entry.file_type().is_dir();
        let name_lower = name.to_lowercase();

        // When extension filters are active, only match files with those exact extensions.
        if !normalized_exts.is_empty()
            && (is_dir || !matches_exact_extensions(&name_lower, &normalized_exts))
        {
            continue;
        }

        let score = if effective_query.is_empty() {
            1.0_f32
        } else if name_lower == effective_query {
            100.0_f32
        } else if name_lower.starts_with(&effective_query) {
            80.0_f32
        } else if name_lower.contains(&effective_query) {
            60.0_f32
        } else {
            let rel_lower = path
                .strip_prefix(root)
                .ok()
                .and_then(|p| p.to_str())
                .unwrap_or("")
                .to_lowercase();
            if rel_lower.contains(&effective_query) {
                35.0_f32
            } else {
                continue;
            }
        };

        let meta = entry.metadata().ok();
        let size_in_bytes = if is_dir {
            0
        } else {
            meta.as_ref().map(|m| m.len()).unwrap_or(0)
        };
        let last_modified = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .map(format_system_time_iso)
            .unwrap_or_default();

        let extension = if is_dir {
            None
        } else {
            path.extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_lowercase())
        };

        let parent_dir = path
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| directory.clone());

        matches.push(DirectorySearchEntry {
            path: path.to_string_lossy().to_string(),
            name,
            directory: parent_dir,
            is_dir,
            size_in_bytes,
            last_modified,
            extension,
            score,
        });

        if matches.len() >= limit * 4 {
            break;
        }
    }

    matches.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    matches.truncate(limit);
    Ok(matches)
}

#[tauri::command]
pub async fn search_in_directory(
    directory: String,
    query: String,
    extensions: Option<Vec<String>>,
    include_hidden: Option<bool>,
    max_results: Option<usize>,
) -> Result<Vec<DirectorySearchEntry>, String> {
    let include_hidden = include_hidden.unwrap_or(false);
    let max_results = max_results.unwrap_or(500);
    tokio::task::spawn_blocking(move || {
        search_in_directory_impl(directory, query, extensions, include_hidden, max_results)
    })
    .await
    .map_err(|e| format!("Directory search task failed: {e}"))?
}

#[cfg(test)]
mod directory_search_tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn test_search_in_directory_scoped_and_exact_extension() {
        let dir = TempDir::new().unwrap();
        let sub = dir.path().join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(dir.path().join("report.sql"), "SELECT 1;").unwrap();
        std::fs::write(dir.path().join("report.sql.bak"), "backup").unwrap();
        std::fs::write(sub.join("query.sql"), "SELECT 2;").unwrap();
        std::fs::write(sub.join("notes.txt"), "hello").unwrap();

        let only_sql = search_in_directory_impl(
            dir.path().to_string_lossy().to_string(),
            "".to_string(),
            Some(vec!["sql".to_string()]),
            false,
            100,
        )
        .unwrap();
        let names: Vec<String> = only_sql.iter().map(|e| e.name.clone()).collect();
        assert_eq!(names.len(), 2);
        assert!(names.contains(&"report.sql".to_string()));
        assert!(names.contains(&"query.sql".to_string()));
        assert!(!names.contains(&"report.sql.bak".to_string()));

        let by_query = search_in_directory_impl(
            sub.to_string_lossy().to_string(),
            "query".to_string(),
            None,
            false,
            100,
        )
        .unwrap();
        assert_eq!(by_query.len(), 1);
        assert_eq!(by_query[0].name, "query.sql");
    }
}
