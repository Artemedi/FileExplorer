# Документация Explr

Полный комплект документации на русском языке для **Explr v0.3.1** (файловый менеджер на Rust + Tauri v2 + React 19).

---

## Пользовательская документация

- [**Руководство пользователя (со скриншотами всех компонентов)**](./USER_GUIDE.md) — подробный разбор интерфейса, анализатора занятого места диска (WinDirStat / Treemap), навигации по архивам, строки фильтрации `Ctrl+Shift+F`, массового переименования, отмены `Ctrl+Z`, управления фоновыми операциями (`⏸`/`▶`/`✕`/`1×`), диагностики «Кто держит файл?», двухпанельного режима, редактора `F3`, терминала, менеджера дисков и SFTP/SMB.
- [**История изменений (CHANGELOG)**](../CHANGELOG.md)
- [**Руководство по распространению и сборке пакетов**](../DISTRIBUTION_GUIDE.md)
- [**Участие в разработке (CONTRIBUTING)**](../CONTRIBUTING.md)
- [**Заметка по сборке фронтенда на macOS**](../MACOS_FRONTEND_FIX.md)

---

## Справочник команд IPC (Tauri Backend)

- [Структура ошибок (`Error` / `ErrorCode`)](./error_structure.md)
- [Операции с локальной файловой системой, управление операциями и блокировки](./file_system_operation_commands.md)
- [Анализатор занятого места диска (WinDirStat / Treemap)](./disk_usage_commands.md)
- [Виртуальная навигация по архивам и потоковое извлечение](./archive_commands.md)
- [Системный буфер обмена и виртуальные файлы RDP / OLE](./clipboard_commands.md)
- [Операции SFTP и хранение SSH-учётных данных](./sftp_file_system_operation_commands.md)
- [SSH-терминал (PTY), `sudo`, сжатие и открепляемое окно](./ssh_and_terminal_commands.md)
- [Управление томами, дисками, разделами и образами](./volume_operation_commands.md)
- [Поисковый движок и индексация](./search_engine_commands.md)
- [Предпросмотр файлов (`build_preview`)](./preview_commands.md)
- [Выполнение локальных команд](./command_execution_commands.md)
- [Метаданные системы](./meta_data_commands.md)
- [Хэширование и проверка целостности](./hash_commands.md)
- [Настройки приложения](./settings_commands.md)
- [Шаблоны файлов и каталогов](./template_commands.md)
- [Права доступа и Full Disk Access (macOS)](./permission_commands.md)
- [Верификация и контрольный список проверок](./verification.md)

---

## Архитектура и алгоритмы

- [Процесс поиска (схема)](./architecture/search_engine/search_process/search-process-diagram.md)
- [Движок автодополнения](./architecture/search_engine/autocomplete_engine/description.md)
- [Временная сложность ART (Adaptive Radix Tree)](./architecture/search_engine/art_time_complexity/description.md)
- [Сложность Fast Fuzzy поиска](./architecture/search_engine/fast_fuzzy_complexity/description.md)
- [Сложность LRU-кэша](./architecture/search_engine/lru_cache_complexity/description.md)
- [Модель безопасности терминала и ACL (`TERM-R4`)](./architecture/terminal/TERM-R4.md)
