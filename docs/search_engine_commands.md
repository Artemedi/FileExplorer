# Команды поискового движка (`search_engine_commands`)

> Формат ошибок описан в [error_structure.md](./error_structure.md).

---

## Поиск и автодополнение

- **`search_in_directory(directory: String, query: String, extensions: Option<Vec<String>>, includeHidden: Option<bool>, maxResults: Option<usize>)`** *(v0.2.26)* — прямой рекурсивный поиск строго внутри указанного локального каталога (через `WalkDir`), с жёсткой фильтрацией по точным расширениям (включая составные вроде `tar.gz`) и возвратом метаданных (`path`, `name`, `directory`, `is_dir`, `size_in_bytes`, `last_modified`, `extension`, `score`).
- **`search(query: String)`** — поиск по глобальному индексу. Возвращает массив кортежей `[path, score]`, отсортированный по релевантности.
- **`search_with_extension(query: String, extensions: Vec<String>)`** — поиск с фильтром по расширениям (например `["rs", "jsx"]`).
- **`get_suggestions(query: String)`** — быстрые подсказки автодополнения.
- **`set_search_current_directory(path: String)`** — задаёт текущий каталог для контекстного буста ранжирования.

## Индексация

- **`add_paths_recursive(folder: String)`** — синхронная рекурсивная индексация каталога.
- **`add_paths_recursive_async(folder: String)`** — асинхронная индексация каталога в фоне.
- **`add_path(path: String)`** — добавление одиночного пути в индекс.
- **`remove_path(path: String)`** / **`remove_paths_recursive(folder: String)`** — удаление путей из индекса.
- **`clear_search_engine()`** — полная очистка индекса и кэша.

## Статус и прогресс

- **`get_search_engine_info()`** — возвращает статус движка (`Idle` / `Indexing`), статистику (`stats.trie_size`, `stats.cache_size`, `stats.total_searches`) и прогресс.
- **`get_indexing_progress()`** / **`get_indexing_status()`** — текущий прогресс асинхронной индексации.
- **`stop_indexing()`** — остановка текущей индексации.
