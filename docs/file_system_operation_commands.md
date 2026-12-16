# Операции с локальной файловой системой

> Формат ошибок описан в [error_structure.md](./error_structure.md).

---

## Навигация и открытие

- **`open_directory(path: String)`** — возвращает JSON со списками подкаталогов (`directories`) и файлов (`files`), включая размер, время модификации, права доступа и флаг симлинка.
- **`open_file(path: String)`** — открывает файл с учётом платформенного поведения.
- **`open_in_default_app(path: String)`** — запускает файл в приложении по умолчанию в ОС.
- **`open_with_dialog(path: String)`** *(только Windows, v0.2.25)* — вызывает нативный диалог Windows «Открыть с помощью...» через `rundll32.exe shell32.dll,OpenAs_RunDLL`. На других ОС возвращает `NotImplementedForOS`.

## Встроенный текстовый редактор и просмотрщик (`F3`, v0.2.25)

- **`read_text_file_window(path: String, offset: Option<u64>, maxBytes: Option<usize>)`**
  - Возвращает структуру `TextFileWindow`: `{ text, total_bytes, offset, bytes_read, is_large_readonly, encoding }`.
  - Для файлов ≤ `2 MiB` загружает содержимое целиком в редактируемом режиме (`is_large_readonly: false`).
  - Для файлов > `2 MiB` читает окно размером `256 KiB` (по умолчанию) с выравниванием по границам UTF-8 (`is_large_readonly: true`), обеспечивая постоянный расход памяти в духе `BigText`.
- **`save_text_file(path: String, content: String)`** — сохраняет изменённый текст в локальный файл (с валидацией размера и кодировки UTF-8).

## Создание, изменение, копирование и архивация

- **`create_file(path: String)`** — создаёт пустой файл (с проверкой существования).
- **`create_directory(path: String)`** — создаёт каталог (включая недостающие родительские каталоги).
- **`rename(oldPath: String, newPath: String)`** — переименовывает или перемещает файл/каталог.
- **`move_to_trash(path: String)`** — перемещает файл или каталог в системную корзину.
- **`copy_file_or_dir(sourcePath: String, destinationPath: String, operationId: Option<String>)`** — копирует файл или рекурсивно каталог с троттлируемыми событиями прогресса `operation-progress` (`bytes_done`, `bytes_total`, `items_done`, `items_total`, `current_item`).
- **`zip(sourcePaths: Vec<String>, destinationPath: String)`** — упаковывает выбранные файлы и каталоги в `.zip`-архив.
- **`unzip(sourcePath: String, destinationPath: String)`** — распаковывает `.zip`-архив в указанный каталог.
