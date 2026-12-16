# История изменений (Changelog)

## [0.2.25] - 2026-12-16

### Добавлено и улучшено
- **Пункт контекстного меню «Открыть с помощью...» (Windows):**
  - Добавлена команда `open_with_dialog` (`rundll32.exe shell32.dll,OpenAs_RunDLL`) и пункт меню `Open with...` в `ContextMenuProvider.jsx` для одиночных локальных файлов на Windows.
- **Лёгкий текстовый редактор и просмотрщик больших файлов (`F3`):**
  - Добавлен компонент `TextEditorModal.jsx` (горячая клавиша `F3` в `MainLayout.jsx` и `DualPane.jsx`, а также пункт меню `View / Edit (F3)`) с поиском (`Ctrl+F`), сохранением (`Ctrl+S`), поддержкой SFTP (`save_file_sftp`, `saveSftpFile` с `sudo`-fallback) и BigText-чтением окнами по `256 KiB` с постоянным расходом памяти (`read_text_file_window`, `save_text_file`) для файлов > 2 MiB.
- **Вариации отображения даты `Modified` и группировка:**
  - Контекстные меню правым кликом по заголовкам колонок `Modified` (`По умолчанию`, `Только год`, `Только месяц`, `Только время`, `Год + месяц`, `Год + месяц + время`, `Группировать по дате`) и `Type` (`Группировать по типу`) со сворачиваемыми секциями в `FileList.jsx` / `FileItem.jsx` и `fileGrouping.js`.
- **Сводка каталога в панели `Properties`:**
  - Если ни один объект не выбран, `DetailsPanel.jsx` отображает **Сводку каталога** (число файлов и папок, общий размер, разбивку **По типу** и **По дате** с автоматическим укрупнением `year-month-time`/`time` → `year-month` → `year` при превышении 10 уникальных корзин).

### Исправлено
- **Устаревшее выделение в панели `Properties`:**
  - Сброс `selectedItems` / `focusedItem` при смене каталога в `FileSystemProvider.jsx`, синхронизация активной панели `DualPane.jsx` с `MainLayout.jsx` и разрешение открытия `Properties` при 0 выбранных элементов.
- **Автосинхронизация SSH-терминала и повышение прав (`sudo`):**
  - Автоматическая начальная синхронизация каталога проводника при первом SFTP-подключении (`init_sync` в `ssh_start_pty`) и автоматическое повышение прав PTY (`ssh_elevate_pty`) при переходе в `sudo`-каталоги.

## [0.2.24] - 2026-12-14

### Добавлено и улучшено
- **Индикатор фоновых операций (`OperationsIndicator`):**
  - Добавлен `OperationsProvider` и раскрывающийся индикатор в верхней панели (`MainLayout.jsx`) для отслеживания 10+ параллельных файловых, SFTP, архивных и SSH-операций.
  - Реализованы троттлируемые события `operation-progress` для `copy_file_or_dir` и SFTP `download_sftp_item` / `upload_sftp_item` с буферами `256 KiB`.

### Исправлено
- **Таймауты SSH без PTY и блокировка `stderr`:**
  - Включён TCP keepalive (`pty_transport = true`) и параллельное неблокирующее чтение `stdout`/`stderr` в `ssh_execute_command` и `ssh_sudo_exec`.
- **Операции с каталогами SFTP и маршрутизация `DualPane`:**
  - Итеративное рекурсивное удаление каталогов в `delete_directory_sftp_impl` (без перехода по симлинкам).
  - Разрешение целей симлинков в `load_dir_impl`, учёт `stat.perm` и `sftp.stat` fallback в `download_sftp_item_impl`, отображение `—` вместо `0 items` для SFTP-папок в `FileItem.jsx`.
  - Маршрутизация SFTP `Delete`, `Move to Opposite` и Drag & Drop в `DualPane.jsx` через `SftpProvider`.

## [0.2.23] - 2026-12-11

### Исправлено и улучшено
- **Восстановление при несовпадении ключа хоста SSH:**
  - Добавлен `handleHostKeyChallenge` в `SftpProvider.jsx` (для `invokeSftp` и `Test Connection` в `AddSftpConnectionView`) с диалогом подтверждения обновления `known_hosts` при `HOST_KEY_MISMATCH`.
- **Исправления поиска (`GlobalSearch` и фильтр `DualPane`):**
  - Заменена 24-часовая блокировка автоиндексации в `MainLayout.jsx` на сессионную проверку `trie_size === 0`.
  - Передан `searchQuery` из `MainLayout.jsx` в `DualPane.jsx` для фильтрации в двухпанельном режиме.

## [0.2.22] - 2026-12-11

### Исправлено и улучшено
- **Метаданные SFTP-каталогов и абсолютные пути:** заполнены `size_in_bytes`, `last_modified`, `is_symlink` в `load_dir_impl`; относительные пути дочерних элементов разрешаются через `realpath`.
- **Относительные пути при синхронизации терминала:** `cd` для относительных SFTP-путей разрешается относительно `$HOME` / `~/`.
- **Sudo-fallback для прав и скачивания SFTP:** `sudo stat_mode` в `getSftpPermissions` и потоковое `ssh_sudo_download_file` в `downloadSftpItem`.
- **Протокол клиентского логирования:** добавлены команды `log_client_event` / `get_log_file_path`, `clientLogger.js` и кнопка `Open Client Log` в настройках.

## [0.2.21] - 2026-12-11

### Исправлено и улучшено
- **Копирование/вставка SFTP ↔ Локальная ФС:** реализованы `download_sftp_item` и `upload_sftp_item` в `ContextMenuProvider` и `DualPane` (`F5`).
- **Навигация «Вверх» по SFTP и хлебные крошки:** сохранение ведущего `/` в `NavigationButtons`, `MainLayout.handleGoUp`, `PathBreadcrumb`; разрешение `.` через `sftp.realpath`.
- **Редактирование SFTP-подключений** без потери сохранённых паролей/ключей в `keyring`.
- **Двусторонняя синхронизация Проводник ↔ SSH-терминал** при нажатии `Sync`.

## [0.2.20] - 2026-12-11

### Исправлено и улучшено
- **Копирование SFTP и права доступа (`chmod` + `sudo`):** защита `copy_file_sftp` от создания пустого файла при вызове на каталоге; добавлен пункт `Change Permissions...` (`PermissionsModal`, `get_sftp_permissions`, `set_sftp_permissions`) с `sudo chmod` fallback.
- **Доступная кнопка «Каталог вверх»** в `NavigationButtons` и `DualPane` с отключением в корневых каталогах.

## [0.2.19] - 2026-12-11

Полное закрытие этапа стабилизации терминала (R1–R4), усиление кроссплатформенного CI, приёмка нативных GUI-сценариев и исправление поиска.

### Терминал и SSH
- Независимые SSH-сессии, дублирование вкладок и открепляемые нативные окна с сохранением живого PTY.
- Владение PTY-представлением, проверка эпох, отсечение устаревших событий, ограниченный VT-replay, непрерывность DSR/DA/DECRQSS/OSC.
- Двусторонняя синхронизация каталогов между проводником и терминалом для POSIX-оболочек, `sudo`, `su` и TUI-приложений.
- ACL для откреплённых окон и блокировка неавторизованных команд.

### Проводник, поиск и платформы
- Исправлено завершение сжатого radix-дерева на границах префиксов.
- Восстановлен OpenSSL SSH-бэкенд на Windows.
- Отмена отложенных обновлений при потере фокуса в `GlobalSearch`.

## [0.2.18] - 2026-11-24

- Исправлены замечания `rustfmt` и `cargo clippy --all-targets -- -D warnings` на Windows, Linux и macOS.
- В `.github/workflows/release.yml` добавлены обязательные предварительные проверки фронтенда и Rust на 3 ОС перед релизной сборкой.

## [0.2.17] - 2026-11-24

- Добавлен `StatusBar` с полными метаданными и индикатором `sudo`, а также `middleEllipsis` в режиме сетки.
- Добавлен системный буфер обмена Windows (`CF_HDROP`, `clipboard_set_files` / `clipboard_get_files`) для обмена файлами с Проводником Windows и RDP.
- Добавлен SFTP `sudo` листинг каталогов (`list_dir` в `ssh_sudo_exec`) с сессионным кэшем пароля.
- Добавлена настройка `terminal_sync_explorer_to_terminal` и улучшен парсинг `OSC 7` / `OSC 0/2` / `mc`.

## [0.2.16] - 2026-11-20

- **Менеджер дисков и разделов (`This PC` → `Disks & Partitions`):** `get_physical_disks_info`, создание/изменение размера/удаление/форматирование разделов (`NTFS`, `exFAT`, `FAT32`, `ReFS`, `ext4`, `xfs`, `btrfs`, `f2fs`, `swap`), образы `.img` и `.img.zst` (локально, SMB, SFTP), клонирование и защита системных дисков.
- **Сетевые диски SMB/UNC:** подключение `\\server\share` через `WNetAddConnection2W`, мониторинг доступности и группировка `0-9 · A-Z · А-Я`.
- **Полноценный SSH/SFTP клиент и встроенный терминал `xterm.js` + WebGL:** аутентификация (`Password`, `SSH Key`, `Key + Certificate`, `SSH Agent`, `Guest`), адаптивное сжатие `zstd`/`zlib`, `Ext SSH` и интерактивное разрешение конфликтов (`ConflictResolutionModal`).
