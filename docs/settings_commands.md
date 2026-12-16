# Команды настроек приложения (`settings_commands`)

> Формат ошибок описан в [error_structure.md](./error_structure.md).

---

## Команды

- **`get_settings_as_json()`** — возвращает JSON-строку со всеми текущими настройками.
- **`get_setting_field(key: String)`** — возвращает значение конкретного поля настроек.
- **`update_settings_field(key: String, value: Value)`** — обновляет одно поле настроек и сохраняет конфигурацию на диск.
- **`update_multiple_settings_command(updates: Map<String, Value>)`** — пакетное обновление нескольких полей настроек (неизвестные вложенные ключи и `abs_file_path_buf` отклоняются).
- **`reset_settings_command()`** — сбрасывает настройки к значениям по умолчанию (сохраняя путь к файлу конфигурации).

## Основные поля настроек

- **Внешний вид:** `darkmode`, `default_theme`, `custom_themes`, `accent_color`, `font_size`, `default_view`, `enable_animations_and_transitions`.
- **Поведение:** `show_hidden_files_and_folders`, `show_file_extensions`, `double_click`, `confirm_delete`, `auto_refresh_dir`, `sort_by`, `sort_direction`, `show_details_panel`.
- **Терминал и хэширование:** `terminal_height`, `terminal_sync_explorer_to_terminal`, `default_checksum_hash`, `logging_level`.
- **Поисковый движок (`backend_settings.search_engine_config`):** `search_engine_enabled`, `max_results`, `preferred_extensions`, `excluded_patterns`, `cache_size`, `ranking_config`, `prefer_directories`, `cache_ttl`.
