# Команды SSH-терминала, Sudo, сжатия и открепляемых окон

> Формат ошибок описан в [error_structure.md](./error_structure.md).  
> Модель безопасности и ACL для открепляемых окон описана в [TERM-R4.md](./architecture/terminal/TERM-R4.md).

---

## 1. Интерактивный SSH PTY (встроенный терминал)

- **`ssh_start_pty`** — запускает интерактивную PTY-сессию SSH для вкладки (`tabId`, `host`, `port`, `username`, `password`, `authMethod`, `privateKeyPath`, `passphrase`, `initialPath`, `initSync`, `cols`, `rows`). При `initSync: true` автоматически синхронизирует стартовый каталог проводника.
- **`ssh_write_pty`** — отправляет пользовательский ввод (`data`) в PTY-канал (по `sessionId` / `tabId`).
- **`ssh_write_pty_response`** — отправляет ответ эмулятора терминала (DSR/DA/OSC) с защитой от смешивания с пользовательским вводом.
- **`ssh_resize_pty`** — изменяет размер PTY (`cols`, `rows`) с обработкой `WouldBlock`.
- **`ssh_close_pty`** — корректно завершает PTY-сессию и освобождает ресурсы.
- **`ssh_elevate_pty`** — отправляет `sudo` повышение привилегий в активный PTY при входе в защищённый каталог.
- **`ssh_clear_pty_view`** — очищает буфер отображения PTY.

## 2. Открепляемые окна терминала (`terminal_window_commands`)

Разрешены только команды, явно перечисленные в `src-tauri/permissions/terminal.toml`:
- **`ssh_detach_pty`** — переносит живую PTY-сессию в отдельное нативное окно без разрыва оболочки (`mc`, `htop`, `sudo`).
- **`ssh_detached_read`** — читает накопленный и живой вывод PTY в откреплённом окне.
- **`ssh_detached_ready`** — сигнализирует готовность WebView откреплённого окна.
- **`ssh_attach_pty`** — возвращает PTY обратно во встроенную вкладку главного окна.
- **`ssh_focus_detached`** — фокусирует открытое откреплённое окно.
- **`ssh_pty_view_status`** — возвращает статус владения PTY-представлением и эпоху.

## 3. Неинтерактивные SSH-команды, `sudo` и внешний терминал

- **`ssh_execute_command`** — выполняет одиночную команду по SSH с включённым TCP keepalive (`pty_transport = true`) и параллельным чтением `stdout`/`stderr`.
- **`ssh_sudo_exec`** — выполняет привилегированную операцию через `sudo -S -p ''` (листинг защищённых каталогов `list_dir`, чтение/запись файлов `read_file`/`write_file`, копирование, `chmod`).
- **`ssh_sudo_download_file`** — потоковое скачивание файла из `sudo`-защищённого каталога.
- **`ssh_probe_zstd`** — проверяет наличие утилиты `zstd` на удалённом сервере для адаптивного сжатия.
- **`open_external_ssh_terminal`** — открывает нативный терминал ОС (`wt.exe`, `Terminal.app`, системный терминал Linux) с подключением `ssh` (включая `-i <private_key_path>`).
