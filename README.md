<div align="center">

# 🚀 Explr — Быстрый файловый менеджер

<img src="./src-tauri/assets/images/original.png" alt="Логотип Explr" width="100"/>

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)
[![Release](https://img.shields.io/badge/Release-v0.2.28-blue.svg)](https://github.com/Artemedi/FileExplorer/releases/tag/v0.2.28)

**Высокопроизводительный кроссплатформенный файловый менеджер на Rust, Tauri v2 и React 19**

<img src="./assets/screenshots/01-main-explorer.png" alt="Главное окно Explr" width="1000px"/>

</div>

---

## ✨ Основные возможности

- **🚀 Быстрый поиск по каталогу и по индексу:** мгновенный поиск строго в текущем каталоге (`search_in_directory`) или глобально по индексу (ART + Fast Fuzzy + LRU-кэш ~15 мс), жёсткий фильтр по точным расширениям (`sql, log, tar.gz`) и сортировка результатов по имени, пути, расширению, размеру, дате и релевантности.
- **📁 Полный набор файловых операций:** копирование, перемещение, удаление, переименование, архивирование `.zip`, интерактивное разрешение конфликтов (`Заменить` / `Вставить дубликат` / `Переименовать оригинал` / `Пропустить`) и пункт контекстного меню **«Открыть с помощью...»** для Windows.
- **📝 Текстовый редактор и просмотрщик больших файлов (`F3`):** быстрое редактирование локальных и SFTP-файлов (`Ctrl+S`, `Ctrl+F`), а для файлов свыше 2 MiB — потоковое окно по `256 KiB` с постоянным расходом памяти (`BigText`-подход).
- **⚖️ Двухпанельный режим и сравнение каталогов:** параллельная работа в двух панелях, перенос `F5` / `Shift+F6`, Drag & Drop и сравнение каталогов по размеру и дате (`Diff Only`).
- **📊 Гибкая группировка и сводка каталога:** компактный выбор отображаемых частей даты в колонке **Modified** (`Год`, `Месяц`, `День`, `Время` с однострочным бейджем `Г·М·Д·В`), группировка по **Type** и **Modified**, а также автоматическая **Сводка каталога** в панели `Properties` с защитой от переполнения кардинальности.
- **⏳ Индикатор фоновых операций:** компактная пилюля в верхней панели с раскрывающимся списком для одновременного отслеживания десятков операций (копирование, SFTP-передачи, архивация).
- **🌐 SFTP, SSH и сетевые диски SMB/UNC:**
  - Аутентификация `Password`, `SSH Key`, `Key + Certificate`, `SSH Agent` и `Guest` с хранением секретов в системном `keyring`.
  - Автоматический `sudo`-fallback, проверка отпечатков хостов и адаптивное сжатие `zstd` / `zlib`.
  - Подключение Windows-шар `\\server\share` с живым мониторингом TCP-доступности.
- **💻 Встроенный терминал (`xterm.js` + WebGL):** вкладки `Local` и `SSH`, полноценный интерактивный SSH PTY (`mc`, `htop`, `sudo`), автосинхронизация каталогов при подключении и авто-повышение прав PTY при работе в `sudo`-каталогах.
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

Приложение построено на базе **Tauri v2** (**Rust**-бэкенд + **React 19** фронтенд с JSDoc/TypeScript проверкой):

- **Бэкенд (`src-tauri/src/`):**
  - `commands/` — модульные Tauri-команды (ФС, SFTP, SSH PTY, тома/диски, поиск, предпросмотр, хэши, шаблоны, буфер обмена, интеграция с ОС).
  - `search_engine/` — Adaptive Radix Tree, Fast Fuzzy, LRU-кэш и асинхронный индексатор.
  - `state/` — управление настройками, индексатором и атомарной записью.
  - `error_handling/` — централизованные структурированные ошибки (`thiserror` + `ErrorCode`).
- **Фронтенд (`src/`):**
  - `providers/` — иерархия контекстов (`FileSystemProvider`, `SftpProvider`, `OperationsProvider`, `ContextMenuProvider`, `HistoryProvider`, `SettingsProvider`, `ThemeProvider`).
  - `components/` — модульные UI-компоненты (`explorer`, `editor`, `terminal`, `thisPc`, `network`, `search`, `settings`, `preview`, `common`).
  - `i18n/` — симметричная локализация (`ru.json`, `en.json`).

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
