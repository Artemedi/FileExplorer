# Системный буфер обмена и виртуальные файлы RDP / OLE (`clipboard_commands`)

> Формат ошибок описан в [error_structure.md](./error_structure.md).

Модуль `clipboard_commands` интегрирует Explr с системным файловым буфером обмена Windows (`CF_HDROP`, `Preferred DropEffect`) и виртуальными файлами Windows OLE / RDP (`CLIPRDR`: `FileGroupDescriptorW`, ANSI `FileGroupDescriptor` и потоки `FileContents` `IStream` / `HGLOBAL`).

---

## `clipboard_set_files`

Помещает список локальных путей в системный буфер обмена Windows в форматах `CF_HDROP` (`DROPFILES` UTF-16LE), `Preferred DropEffect` (`DROPEFFECT_COPY` или `DROPEFFECT_MOVE`) и `CF_UNICODETEXT`.

### Параметры (IPC camelCase)
- `paths` (`Vec<String>`) — список локальных путей к файлам и папкам.
- `cut` (`bool`) — `true` для операции вырезания (`Ctrl+X`), `false` для копирования (`Ctrl+C`).

### Возвращаемое значение
`Ok(u32)` — актуальный номер последовательности буфера обмена (`GetClipboardSequenceNumber`). На ОС кроме Windows возвращает `Err("unsupported")`.

---

## `clipboard_get_files`

Читает файловое содержимое системного буфера обмена Windows (с автоматическими повторами открытия буфера при кратковременной блокировке со стороны `rdpclip.exe`).

### Возвращаемое значение
`Ok(Option<SystemClipboardFiles>)`, где `SystemClipboardFiles`:
- `paths` (`Vec<String>`) — реальные локальные пути из `CF_HDROP` (если буфер содержит обычные файлы).
- `virtual_names` (`Vec<String>`) — санитизированные относительные пути виртуальных объектов из `FileGroupDescriptorW` или legacy ANSI `FileGroupDescriptor` (`FILEDESCRIPTORA`, 332 байта, декодирование через системную кодовую страницу `CP_ACP`).
- `has_virtual_files` (`bool`) — `true`, если в буфере находятся виртуальные файлы RDP / OLE (например, скопированные внутри окна `mstsc.exe` или из Outlook/7-Zip).
- `cut` (`bool`) — признак операции перемещения (`DROPEFFECT_MOVE`).

На ОС кроме Windows возвращает `Ok(None)`.

---

## `clipboard_paste_virtual_files`

Потоково принимает виртуальные файлы и каталоги из COM-объекта `IDataObject` (`OleGetClipboard` на выделенном STA-потоке) и сохраняет их в локальный каталог с поддержкой прогресса, паузы/отмены и режимов разрешения конфликтов.

### Параметры (IPC camelCase)
- `destinationDir` (`String`) — локальный каталог назначения.
- `operationId` (`Option<String>`) — идентификатор фоновой операции для публикации событий `operation-progress` (`OperationsIndicator`) и управления паузой/отменой через [`control_operation`](./file_system_operation_commands.md#управление-фоновыми-операциями-и-диагностика-блокировок-v030).
- `conflictMode` (`Option<String>`) — стратегия при совпадении имён в каталоге назначения:
  - `"keep_both"` (по умолчанию; также принимает `"duplicate"`, `"rename"`) — сохраняет оба объекта, подбирая суффикс `имя (n).расш` и удерживая единое переименование корневой папки для всех её вложенных файлов;
  - `"overwrite"` (или `"replace"`) — атомарно заменяет существующие файлы;
  - `"skip"` — пропускает конфликтующие файлы и целые конфликтующие поддеревья каталогов.

### Возвращаемое значение
`Ok(Vec<String>)` — список созданных локальных путей (может быть передан в стек `Ctrl+Z` `UndoProvider` для отмены вставки).

### Безопасность и атомарность
- Все относительные пути из дескрипторов проходят проверку `sanitize_virtual_relative_path` (блокируются сегменты `..` и префиксы дисков `C:`).
- Чтение каждого `IStream` / `HGLOBAL` выполняется блоками по `256 KiB` во временный соседний файл `.explr-vclip-tmp-<pid>-<seq>` с проверкой `OperationToken::checkpoint()`. Целевой файл создаётся или заменяется через `MoveFileExW` только после успешного достижения EOF; при обрыве RDP-канала или нажатии `✕ Отменить` временный файл гарантированно удаляется.

---

## `clipboard_sequence_number`

Возвращает текущее значение `GetClipboardSequenceNumber()` (`u32`, на не-Windows — `0`), позволяя фронтенду мгновенно определять внешние изменения системного буфера обмена и сбрасывать устаревший внутренний буфер приложения.
