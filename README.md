<div align="center">

# 🚀 Explr — Быстрый файловый менеджер

<img src="./src-tauri/assets/images/original.png" alt="Логотип Explr" width="100"/>

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)
[![Release](https://img.shields.io/badge/Release-v0.3.1-blue.svg)](https://github.com/Artemedi/FileExplorer/releases/tag/v0.3.1)

**Высокопроизводительный кроссплатформенный файловый менеджер на Rust, Tauri v2 и React 19**

<img src="./assets/screenshots/01-main-explorer.png" alt="Главное окно Explr" width="1000px"/>

</div>

---

## ✨ Основные возможности

- **📊 Анализатор занятого места диска (WinDirStat):**
  - Многопоточный сканер на базе `jwalk` без прав администратора/root с безопасной кроссплатформенной фильтрацией: пропуск Windows reparse-точек и облачных placeholder-файлов (OneDrive/iCloud), обход строго в пределах одной ФС (`same_file_system`) и дедупликация жёстких ссылок `(dev, ino)` на Linux, защита от двойного учёта APFS (`/System/Volumes/Data`) на macOS.
  - Переключение режима расчёта **Логический размер** / **На диске** (`GetCompressedFileSizeW` / кластерное округление на Windows, `blocks * 512` на Unix).
  - Интерактивная карта **Squarified Treemap** на HiDPI `<canvas>`, дерево каталогов с мгновенным погружением (drill-down) и таблица расширений с цветовой подсветкой.
  - Мгновенное удаление выбранных файлов и папок в системную корзину (`remove_disk_usage_node`) с моментальным пересчётом дерева без повторного сканирования; запуск прямо с карточек дисков в **«Этот компьютер»** и из контекстного меню любой локальной папки.
- **⚡ Ускоренный Win32-листинг и виртуализация больших каталогов:** прямой обход на Windows через `FindFirstFileExW` (`FindExInfoBasic` + `FIND_FIRST_EX_LARGE_FETCH` с корректной поддержкой junction-точек и симлинков), неблокирующая фоновая догрузка счётчиков подпапок (`get_directory_child_counts`), оконная DOM-виртуализация списка `FileList` и `O(1)` индексы выделения, табличные цифры `tabular-nums` и чёткий индикатор клавиатурного фокуса.
- **🗜️ Архивы как виртуальные папки:** прозрачный вход внутрь `.zip`, `.tar`, `.tar.gz`/`.tgz`, `.tar.zst`/`.tzst`, `.7z`, `.gz` и `.zst` без предварительной распаковки (`archive:<путь>::/<внутри>`), потоковый просмотр текста по `F3` окнами по `256 KiB` прямо из архива и выборочное извлечение файлов и папок (`F5` в соседнюю панель, Drag & Drop, `Ctrl+C`/`Ctrl+V` и контекстное меню).
- **🔎 Строка быстрой фильтрации и глобальный поиск:**
  - Встроенная полоса фильтрации текущей панели (`Ctrl+Shift+F`, кнопка фильтра на тулбаре или прямой ввод маски `*.sql` / `*2026*` в адресную строку) с поддержкой масок `*`/`?`, списков через `,`/`;`, подстрок и закрепления при смене папки.
  - Мгновенный поиск строго в текущем каталоге (`search_in_directory`) или глобально по индексу (`Ctrl+K`, ART + Fast Fuzzy + LRU-кэш ~15 мс), жёсткий фильтр по точным расширениям (`sql, log, tar.gz`) и сортировка результатов по релевантности, имени, пути, расширению, размеру и дате.
- **✏️ Массовое переименование (`Bulk Rename`), пакетная корзина и глобальный `Ctrl+Z`:**
  - Двухфазное атомарное переименование (`F2` при выборе 2+ объектов, локально и по SFTP): поиск и замена с `Regex`, префикс/суффикс с сохранением составных расширений (`.tar.gz`, `.sql.zst`), гибкая нумерация `{n}`, смена регистра, удаление лишних пробелов перед расширением и живой предпросмотр `Было → Станет` с детекцией коллизий.
  - Пакетное удаление в системную корзину (`move_items_to_trash`) и глобальный стек отмены **`Ctrl+Z`** (до 30 операций: одиночное и массовое переименование, перемещение, копирование).
- **⏳ Управление фоновыми операциями и атомарная запись:** индикатор `OperationsIndicator` с кнопками **`⏸` Пауза / `▶` Продолжить / `✕` Отменить** (`control_operation`), режимом последовательной очереди **`1×`** (строго по одной задаче), бейджами длительности завершённых задач и атомарной заменой файлов через временный соседний файл с сохранением `mtime`.
- **📋 Нативный системный и RDP / OLE буфер обмена + диагностика блокировок Windows:**
  - Полноценный обмен файлами с Проводником Windows (`CF_HDROP`) и прямая потоковая вставка виртуальных файлов из **RDP-сессий (`CLIPRDR`)** и COM/OLE (`FileGroupDescriptorW` + ANSI `FileGroupDescriptor` + `IStream`, атомарная очистка `.explr-vclip-tmp-*` и режимы конфликтов `Сохранить оба` / `Заменить` / `Пропустить`).
  - Детектор процессов **«Кто держит файл?»** на базе Windows Restart Manager (`get_file_lockers`) в контекстном меню и при ошибках блокировки с кнопкой повторной попытки, а также автоматические повторы при кратковременных `ERROR_SHARING_VIOLATION` и пункт **«Открыть с помощью...»**.
- **📝 Текстовый редактор и просмотрщик больших файлов (`F3`):** быстрое редактирование локальных и SFTP-файлов (`Ctrl+S`, `Ctrl+F`), а для файлов свыше 2 MiB и элементов архивов — потоковое окно по `256 KiB` с постоянным расходом памяти (`BigText`-подход).
- **⚖️ Двухпанельный режим и сравнение каталогов:** параллельная работа в двух панелях, перенос `F5` / `Shift+F6`, Drag & Drop (включая SFTP и извлечение из архивов) и сравнение каталогов по размеру и дате (`Diff Only`).
- **📊 Гибкая группировка, сводка и точный размер каталогов:** выбор компонентов даты в колонке **Modified** (`Год`, `Месяц`, `День`, `Время` с бейджем `Г·М·Д·В`), группировка по **Type** и **Modified**, автоматическая **Сводка каталога** и асинхронный рекурсивный подсчёт размера выбранной папки по запросу в панели `Properties` (`get_directory_stats`).
- **🌐 SFTP, SSH и сетевые диски SMB/UNC:**
  - Аутентификация `Password`, `SSH Key`, `Key + Certificate`, `SSH Agent` и `Guest` с хранением секретов в системном `keyring`.
  - Автоматический `sudo`-fallback, проверка отпечатков хостов и адаптивное сжатие `zstd` / `zlib`.
  - Подключение Windows-шар `\\server\share` с живым мониторингом TCP-доступности.
- **💻 Встроенный терминал (`xterm.js` + WebGL):** вкладки `Local` и `SSH`, полноценный интерактивный SSH PTY (`mc`, `htop`, `sudo`), открепляемые окна с изоляцией прав ACL, автосинхронизация каталогов и авто-повышение прав PTY в `sudo`-каталогах.
- **💾 Менеджер дисков и разделов:** инспекция физических дисков (`GPT`/`MBR`), форматирование (`NTFS`, `exFAT`, `FAT32`, `ReFS`, `ext4`, `xfs`, `btrfs`, `f2fs`, `swap`), изменение размера и создание образов `.img` / `.img.zst` (локально, SMB и SFTP).
- **⚡ Наблюдение в реальном времени:** автоматическое обновление каталогов через движок `notify` и потоковые события Tauri.

> 📖 Подробное описание всех экранов и горячих клавиш см. в [**Руководстве пользователя**](./docs/USER_GUIDE.md) и [**оглавлении документации**](./docs/README.md).

---

## 📸 Скриншоты компонентов

<table>
  <tr>
    <td width="50%">
      <strong>Двухпанельный режим и сравнение</strong><br/>
      <img src="./assets/screenshots/02-dual-pane-compare.png" alt="Двухпанельный режим"/>
    </td>
    <td width="50%">
      <strong>Группировка и форматы даты</strong><br/>
      <img src="./assets/screenshots/03-grouping-and-date-modes.png" alt="Группировка и форматы даты"/>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>Сводка каталога в Properties</strong><br/>
      <img src="./assets/screenshots/04-properties-directory-summary.png" alt="Сводка каталога"/>
    </td>
    <td width="50%">
      <strong>Текстовый редактор по F3</strong><br/>
      <img src="./assets/screenshots/05-text-editor-f3.png" alt="Редактор F3"/>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>Индикатор фоновых операций</strong><br/>
      <img src="./assets/screenshots/06-operations-indicator.png" alt="Индикатор фоновых операций"/>
    </td>
    <td width="50%">
      <strong>Встроенный терминал</strong><br/>
      <img src="./assets/screenshots/07-terminal-ssh.png" alt="Встроенный терминал"/>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>«Этот компьютер» и диски</strong><br/>
      <img src="./assets/screenshots/08-this-pc-and-disks.png" alt="Этот компьютер и диски"/>
    </td>
    <td width="50%">
      <strong>Быстрый глобальный поиск</strong><br/>
      <img src="./assets/screenshots/10-global-search.png" alt="Глобальный поиск"/>
    </td>
  </tr>
</table>

---

## 🏗️ Архитектура

Приложение построено на базе **Tauri v2** (**Rust**-бэкенд + **React 19** фронтенд с JSDoc/TypeScript проверкой и аудитом IPC-контрактов):

- **Бэкенд (`src-tauri/src/`):**
  - `commands/` — модульные Tauri-команды:
    - анализатор занятого места диска (`disk_usage_commands`: параллельный сканер `jwalk` без прав администратора, защита Windows reparse/cloud, Linux `same_file_system` + дедупликация hardlink, macOS APFS guard, кэшированное дерево с мгновенным удалением в корзину без пересканирования);
    - локальная ФС (`file_system_operation_commands`: Win32 `FindFirstFileExW`, фоновый подсчёт потомков и рекурсивного размера папок, атомарная замена файлов, двухфазный `bulk_rename_items`, пакетная корзина);
    - виртуальная ФС архивов (`archive_commands`: `.zip`, `.tar`, `.tar.gz`/`.tgz`, `.tar.zst`/`.tzst`, `.7z`, `.gz`, `.zst`, потоковый `256 KiB` текст и защищённое извлечение);
    - реестр управления фоновыми операциями (`operations_control`: `OperationToken` с кооперативными паузой, возобновлением и отменой);
    - диагностика блокировок файлов (`file_lockers`: Windows Restart Manager `rstrtmgr.dll` с бинарным поиском заблокированных путей в каталогах);
    - системный и виртуальный RDP/OLE буфер обмена (`clipboard_commands`: `CF_HDROP`, `FileGroupDescriptorW`/`A`, потоковый `IStream`);
    - SFTP, SSH PTY и открепляемые окна терминала, тома/диски, поиск, предпросмотр, хэши, шаблоны и интеграция с ОС.
  - `search_engine/` — Adaptive Radix Tree, Fast Fuzzy, LRU-кэш и асинхронный индексатор.
  - `state/` — управление настройками, метаданными, индексатором и атомарной записью конфигурации.
  - `error_handling/` — централизованные структурированные ошибки (`thiserror` + `ErrorCode`).
- **Фронтенд (`src/`):**
  - `providers/` — иерархия контекстов (`FileSystemProvider`, `SftpProvider`, `OperationsProvider`, `UndoProvider`, `ContextMenuProvider`, `HistoryProvider`, `SettingsProvider`, `ThemeProvider`).
  - `components/` — модульные UI-компоненты (`explorer` с оконной виртуализацией `FileList` и полосой фильтрации, `editor`, `terminal`, `thisPc` включая `DiskUsageModal` со Squarified Treemap на HiDPI `<canvas>`, `network`, `search`, `settings`, `preview`, `common` включая `BulkRenameModal`, `FileLockersModal`, `OperationsIndicator`).
  - `utils/` — чистые движки маршрутизации архивных URI (`archivePaths.js`), фильтрации по маскам (`wildcardFilter.js`), предпросмотра массового переименования (`bulkRenameEngine.js`), анализа ошибок блокировки (`fileLockUtils.js`) и алгоритма `squarifiedTreemap.js`.
  - `i18n/` — строго симметричная локализация (`ru.json`, `en.json`), проверяемая автотестами.

---

## 🛠️ Установка

### Готовые сборки (Releases)

Установщики для Windows, macOS и Linux доступны на странице [GitHub Releases](https://github.com/Artemedi/FileExplorer/releases):
- **Windows:** `.exe` (NSIS) и `.msi`
- **macOS:** `.dmg` (Apple Silicon) и `.app.tar.gz`
- **Linux:** `.AppImage`, `.deb` и `.rpm`

### Сборка из исходников

#### Предварительные требования
- [Node.js](https://nodejs.org/) (рекомендуется LTS 22+)
- [Rust](https://www.rust-lang.org/) (stable) и `cargo`
- Tauri CLI v2 (`@tauri-apps/cli` уже включён в `devDependencies`)
- На Linux дополнительно требуются системные библиотеки WebKitGTK (`libwebkit2gtk-4.1-dev`, `libssl-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`).
- На macOS — Xcode Command Line Tools.

```bash
# Установка зависимостей фронтенда
npm ci

# Запуск в режиме разработки
npm run tauri dev

# Продакшн-сборка установщика
npm run tauri build
```

Готовые пакеты появятся в каталоге `src-tauri/target/release/bundle/`.

---

## 🧪 Тестирование и проверки качества

```bash
# Аудит контрактов фронтенд/Rust + тесты Vitest
npm test -- --run

# Проверка типов (tsc --noEmit)
npm run typecheck

# Сборка фронтенда
npm run build

# Проверки Rust-бэкенда
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

---

## 📄 Лицензия

Проект распространяется под лицензией **GPL-3.0**. Подробности — в файле [LICENSE](./LICENSE).
