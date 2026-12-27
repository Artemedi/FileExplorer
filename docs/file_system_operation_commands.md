# Операции с локальной файловой системой, управление операциями и блокировки

> Формат ошибок описан в [error_structure.md](./error_structure.md). Команды работы с архивами вынесены в [archive_commands.md](./archive_commands.md), а системный и виртуальный RDP/OLE буфер обмена — в [clipboard_commands.md](./clipboard_commands.md).

---

## Навигация, быстрый листинг и статистика каталогов

- **`open_directory(path: String, skipChildCounts: Option<bool>)`** — возвращает JSON `Entries` (`{ directories, files }`) с размером, временем создания/модификации/доступа, правами доступа и флагом симлинка.
  - На Windows использует ускоренный обход Win32 `FindFirstFileExW` (`FindExInfoBasic` + `FIND_FIRST_EX_LARGE_FETCH`, с корректным разрешением junction-точек и символических ссылок).
  - При `skipChildCounts: Some(true)` пропускает синхронный подсчёт вложенных элементов подпапок (`sub_file_count = 0`, `sub_dir_count = 0`), обеспечивая мгновенный рендер больших каталогов с последующей фоновой догрузкой через `get_directory_child_counts`.
- **`get_directory_child_counts(paths: Vec<String>)`** *(v0.3.0)* — асинхронно подсчитывает прямых потомков для списка подкаталогов и возвращает `HashMap<String, (usize, usize)>` (`[sub_file_count, sub_dir_count]`). Автоматически прерывает устаревший обход через поколенческий счётчик `AtomicU64` при переходе пользователя в другую папку.
- **`get_directory_stats(path: String)`** *(v0.2.28)* — рекурсивно подсчитывает по запросу (для открытой панели `Properties`) суммарный размер и число вложенных объектов каталога без перехода по симлинкам. Возвращает `DirectoryStats`: `{ size_in_bytes, total_files, total_folders, truncated }` с отменой при смене выбора и защитным тайм-лимитом 15 секунд.
- **`open_file(path: String)`** — открывает файл с учётом платформенного поведения.
- **`open_in_default_app(path: String)`** — запускает файл в приложении по умолчанию в ОС.
- **`open_with_dialog(path: String)`** *(только Windows, v0.2.25)* — вызывает нативный диалог Windows «Открыть с помощью...» через `rundll32.exe shell32.dll,OpenAs_RunDLL`. На других ОС возвращает `NotImplementedForOS`.

---

## Встроенный текстовый редактор и просмотрщик (`F3`, v0.2.25)

- **`read_text_file_window(path: String, offset: Option<u64>, maxBytes: Option<usize>)`**
  - Возвращает структуру `TextFileWindow`: `{ text, total_bytes, offset, bytes_read, is_large_readonly, encoding }`.
  - Для файлов ≤ `2 MiB` загружает содержимое целиком в редактируемом режиме (`is_large_readonly: false`).
  - Для файлов > `2 MiB` читает окно размером `256 KiB` (по умолчанию) с выравниванием по границам UTF-8 (`is_large_readonly: true`) и автоопределением кодировки, обеспечивая постоянный расход памяти в духе `BigText`.
  - Для просмотра файлов внутри архивов без распаковки используется парная команда [`read_archive_text_window`](./archive_commands.md#read_archive_text_window).
- **`save_text_file(path: String, content: String)`** — сохраняет изменённый текст в локальный файл (с валидацией размера и кодировки UTF-8).

---

## Создание, массовое переименование, корзина и атомарное копирование

- **`create_file(folderPathAbs: String, fileName: String)`** — атомарно создаёт новый пустой файл (`create_new(true)`, без перезаписи существующих файлов и с валидацией имени).
- **`create_directory(folderPathAbs: String, folderName: String)`** — создаёт подкаталог в указанной папке с проверкой допустимости имени и отсутствия коллизий.
- **`rename(oldPath: String, newPath: String)`** — переименовывает или перемещает файл/каталог (корректно поддерживает переименование только с изменением регистра букв на регистронезависимых ФС и автоматические повторы при кратковременных `ERROR_SHARING_VIOLATION` на Windows).
- **`bulk_rename_items(renames: Vec<RenamePair>)`** *(v0.3.0)* — выполняет атомарное двухфазное пакетное переименование списка пар `{ old_path, new_path }`:
  - Предварительно проверяет существование всех исходных путей, валидность целевых имён, отсутствие дубликатов внутри пакета и отсутствие перезаписи посторонних файлов.
  - **Фаза 1:** переименовывает изменяемые объекты во временные соседние файлы `.explr-bren-<pid>-<idx>.tmp` (благодаря чему безопасно выполняются циклические сдвиги имён вроде `file_1 → file_2`, `file_2 → file_3` и смена регистра).
  - **Фаза 2:** переносит временные файлы в финальные пути `new_path`. При сбое на любом шаге автоматически откатывает весь пакет в исходное состояние и возвращает применённый список `Vec<RenamePair>` для записи в стек `Ctrl+Z` (`UndoProvider`).
- **`move_to_trash(path: String)`** — перемещает одиночный файл или каталог в системную корзину (на Windows выполняется в выделенном STA-потоке с повторами при кратковременной блокировке антивирусом/индексатором).
- **`move_items_to_trash(paths: Vec<String>)`** *(v0.3.0)* — пакетно перемещает множество файлов и папок в системную корзину за один вызов `trash::delete_all` на выделенном потоке ОС.
- **`copy_file_or_dir(sourcePath: String, destinationPath: String, operationId: Option<String>, overwrite: Option<bool>)`** — копирует файл или рекурсивно каталог с троттлируемыми событиями прогресса `operation-progress` (`bytes_done`, `bytes_total`, `items_done`, `items_total`, `current_item`), кооперативной поддержкой паузы/отмены (`OperationToken`) и атомарной записью файлов через временный соседний файл (`MoveFileExW(..., MOVEFILE_REPLACE_EXISTING)` при `overwrite: Some(true)`) с сохранением исходного времени модификации `mtime`. Возвращает `Ok(u64)` (объём скопированных байт).
- **`zip(sourcePaths: Vec<String>, destinationPath: Option<String>)`** — упаковывает выбранные файлы и каталоги в `.zip`-архив.
- **`unzip(zipPaths: Vec<String>, destinationPath: Option<String>)`** — распаковывает один или несколько `.zip`-архивов с защитными лимитами на количество записей и суммарный объём. Для многоформатного выборочного извлечения с прогрессом и паузой/отменой см. [`extract_archive_entries`](./archive_commands.md#extract_archive_entries).

---

## Управление фоновыми операциями и диагностика блокировок *(v0.3.0)*

- **`control_operation(operationId: String, action: String)`** (`operations_control.rs`) — управляет активной фоновой операцией (локальное копирование, SFTP-скачивание/загрузка, извлечение архивов, вставка виртуальных файлов RDP/OLE) через реестр `OperationToken` (`Mutex` + `Condvar`):
  - `action`: `"pause"` (приостанавливает рабочий поток на ближайшей контрольной точке `256 KiB` без потери дескрипторов), `"resume"` (мгновенно будит поток) или `"cancel"` (прерывает операцию с немедленным удалением недописанного временного файла).
  - Поддерживает предрегистрацию токена, если сигнал `"pause"` или `"cancel"` поступил от UI до того, как рабочий поток успел прикрепиться к `operationId`.
- **`get_file_lockers(paths: Vec<String>)`** (`file_lockers.rs`) — определяет процессы, удерживающие открытые дескрипторы указанных файлов или вложенных файлов внутри папок:
  - На Windows использует системный **Windows Restart Manager API** (`rstrtmgr.dll`: `RmStartSession`, `RmRegisterResources`, `RmGetList`, `RmEndSession`). Для каталогов сканирует до `512` вложенных файлов на глубину до `4` уровней и методом бинарного деления точно сопоставляет заблокированные пути конкретным `PID`.
  - Возвращает `Vec<FileLockerProcess>`: `{ pid, app_name, process_type, locked_paths }`. На macOS и Linux безопасно возвращает пустой список `[]`.
