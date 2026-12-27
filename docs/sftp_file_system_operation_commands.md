# Операции SFTP и хранение SSH-учётных данных

> Формат ошибок описан в [error_structure.md](./error_structure.md).  
> Команды SSH-терминала и `sudo` описаны в [ssh_and_terminal_commands.md](./ssh_and_terminal_commands.md).

---

## Общие параметры подключения

Большинство SFTP-команд принимают параметры профиля подключения:
`host`, `port`, `username`, `password`, `authMethod` (`password` | `key` | `key_cert` | `agent` | `guest`), `privateKeyPath`, `passphrase`, `compressionMode` (`auto` | `always` | `off`).

## Операции с каталогами и файлами

- **`load_dir`** — читает удалённый каталог через SFTP (`sftp.realpath` для `.` и относительных путей, разрешение целей симлинков, `size_in_bytes`, `last_modified`, `is_symlink`).
- **`open_file_sftp`** / **`download_and_open_sftp_file`** — скачивает файл во временный каталог и открывает его (с последующей очисткой через `cleanup_sftp_temp_files`).
- **`save_file_sftp`** *(v0.2.25)* — сохраняет текстовое содержимое напрямую в удалённый SFTP-файл для редактора `F3`.
- **`create_file_sftp`** / **`create_directory_sftp`** — создание файла или каталога.
- **`delete_file_sftp`** / **`delete_directory_sftp`** — удаление файла или итеративное рекурсивное удаление непустого каталога (без перехода по симлинкам).
- **`rename_file_sftp`** / **`rename_directory_sftp`** — переименование / перемещение на сервере.
- **`copy_file_sftp`** / **`copy_directory_sftp`** — копирование файлов и каталогов на сервере.
- **`move_file_sftp`** / **`move_directory_sftp`** — перемещение файлов и каталогов.

## Потоковая передача с прогрессом, управлением операциями и `sudo`

- **`download_sftp_item`** — потоковое скачивание файла или каталога с буфером `256 KiB`, событиями `operation-progress` (`operationId`), кооперативной поддержкой паузы/возобновления/отмены через [`control_operation`](./file_system_operation_commands.md#управление-фоновыми-операциями-и-диагностика-блокировок-v030) и атомарной записью локальных файлов. Учитывает `stat.perm` и `sftp.stat` fallback.
- **`upload_sftp_item`** — потоковая загрузка файла или рекурсивно каталога на сервер с событиями `operation-progress` и управлением паузой/отменой по `operationId`.
- **`build_preview_sftp`** — построение предпросмотра для удалённых файлов (изображения, текст, PDF и др.).
- **Пакетное переименование SFTP (`BulkRenameModal` / `UndoProvider`, v0.3.0)** — использует `rename_file_sftp` / `rename_directory_sftp` с двухфазной промежуточной стадией `.explr-bren-*` при пересечении имён внутри пакета и полным откатом по `Ctrl+Z`.

## Права доступа, учётные данные и ключи хостов

- **`get_sftp_permissions`** / **`set_sftp_permissions`** — получение и изменение POSIX-прав (`chmod`, с автоматическим `sudo`-fallback на уровне `SftpProvider`).
- **`store_sftp_credentials`** / **`remove_sftp_credentials`** / **`has_sftp_credentials`** — безопасное сохранение, удаление и проверка секретов в системном `keyring`.
- **`trust_sftp_host_key`** — добавление или обновление отпечатка сервера в `known_hosts` при `HOST_KEY_UNTRUSTED` / `HOST_KEY_MISMATCH`.
- **`store_ssh_profile`** — сохранение метаданных профиля SSH для внешнего терминала.
