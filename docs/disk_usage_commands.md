# Анализатор занятого места диска (`disk_usage_commands`)

> Формат ошибок описан в [error_structure.md](./error_structure.md).

Модуль `disk_usage_commands` реализует многопоточный кроссплатформенный анализатор занятого места диска (в стиле WinDirStat) на базе `jwalk`, без требования прав администратора или `root`. Результаты до **3 последних сканирований** кэшируются в памяти (`ScanCache`) для мгновенной навигации (drill-down) и пересчёта после удаления объектов.

## Безопасность обхода по платформам
- **Windows:** пропускаются reparse-точки (`FILE_ATTRIBUTE_REPARSE_POINT`, включая junction и симлинки), оффлайн-файлы (`FILE_ATTRIBUTE_OFFLINE`) и облачные placeholder-файлы (`FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS`, например OneDrive/iCloud), чтобы не провоцировать скачивание файлов из облака. В режиме `useAllocatedSize: true` для сжатых и разреженных файлов вызывается `GetCompressedFileSizeW`, а для обычных файлов выполняется округление вверх до кластера `4096` байт.
- **Linux:** обход ограничивается текущей файловой системой (`md.dev() == root_dev`), исключаются виртуальные ФС (`/proc`, `/sys`, `/dev`, `/run`), а жёсткие ссылки с `nlink > 1` дедуплицируются по паре `(dev, ino)`. В режиме `useAllocatedSize: true` используется `md.blocks() * 512`.
- **macOS:** исключаются `/dev` и `/Volumes`, а при сканировании корня `/` дополнительно пропускается `/System/Volumes/Data` для предотвращения двойного учёта APFS.

---

## `start_disk_usage_scan`

Запускает асинхронное многопоточное сканирование указанного локального каталога или диска в пуле `spawn_blocking`, публикует события прогресса `disk-usage-progress` и сохраняет построенное дерево в кэше сессий.

### Параметры (IPC camelCase)
- `rootPath` (`String`) — абсолютный путь к существующему локальному каталогу или корню диска.
- `scanId` (`String`) — уникальный идентификатор сессии сканирования, задаваемый клиентом (используется для сопоставления событий прогресса, отмены и последующих запросов к дереву).
- `useAllocatedSize` (`Option<bool>`) — режим расчёта размера: `false` (по умолчанию) — логический размер файлов; `true` — фактический размер на диске.

### Возвращаемое значение
`DiskUsageScanSummary`:
- `scan_id` (`String`) — идентификатор сессии.
- `root_path` (`String`) — корневой путь сканирования.
- `total_bytes` (`u64`) — суммарный объём в байтах.
- `scanned_files` (`u64`), `scanned_dirs` (`u64`) — количество просканированных файлов и каталогов.
- `skipped_entries` (`u64`) — число пропущенных недоступных, специальных или облачных элементов.
- `cancelled` (`bool`) — `true`, если сканирование было прервано через `cancel_disk_usage_scan` (возвращается частичный снимок).
- `use_allocated_size` (`bool`) — использованный режим расчёта размера.
- `duration_ms` (`u64`) — длительность сканирования в миллисекундах.
- `extensions` (`Vec<DiskUsageExtensionStat>`) — топ-24 расширений (+ агрегированный элемент `other`) с поддержкой составных расширений (`.tar.gz`, `.tar.bz2`, `.tar.xz`, `.tar.zst`, `.tar.lz4`, `.tar.br`).
- `root_view` (`DiskUsageNodeView`) — готовое представление корневого узла (`children`, `breadcrumbs`, `extensions`, `treemap_items`).

---

## `cancel_disk_usage_scan`

Кооперативно отменяет активное сканирование по его идентификатору. Активный `start_disk_usage_scan` завершает обход на ближайшей итерации и возвращает накопленный частичный результат с `cancelled: true`.

### Параметры (IPC camelCase)
- `scanId` (`String`) — идентификатор активной сессии сканирования.

### Возвращаемое значение
`Ok(())`.

---

## `get_disk_usage_node`

Возвращает представление (`DiskUsageNodeView`) для любого каталога внутри ранее кэшированного сканирования без повторного обращения к файловой системе.

### Параметры (IPC camelCase)
- `scanId` (`String`) — идентификатор кэшированного сканирования.
- `nodePath` (`String`) — путь дочернего каталога или корня внутри данного сканирования.

### Возвращаемое значение
`DiskUsageNodeView`:
- `scan_id`, `root_path`, `node_path`, `name` (`String`)
- `total_bytes`, `file_count`, `dir_count` (`u64`)
- `children` (`Vec<DiskUsageChildEntry>`) — до 250 крупнейших прямых потомков (остаток агрегируется в `Other (N items)` с `is_aggregated_other: true`).
- `breadcrumbs` (`Vec<DiskUsageBreadcrumb>`) — цепочка от корня сканирования до текущего узла.
- `extensions` (`Vec<DiskUsageExtensionStat>`) — распределение расширений в поддереве текущего узла.
- `treemap_items` (`Vec<DiskUsageTreemapItem>`) — до 400 крупнейших ненулевых элементов (+ `Other`) для построения Squarified Treemap на `<canvas>`.

---

## `remove_disk_usage_node`

Безопасно перемещает выбранный файл или подкаталог в системную корзину (на Windows с автоматическими повторами `trash_delete_with_retry` при кратковременных блокировках), удаляет узел из кэшированного дерева, пересчитывает `size`, `file_count` и `dir_count` у всех предков до корня и возвращает обновлённый `DiskUsageNodeView` родительского каталога. Удаление самого корня сканирования (`idx == 0`) запрещено (`InvalidInput`).

### Параметры (IPC camelCase)
- `scanId` (`String`) — идентификатор кэшированного сканирования.
- `nodePath` (`String`) — путь удаляемого файла или подкаталога (не может совпадать с корнем сканирования).

### Возвращаемое значение
Обновлённый `DiskUsageNodeView` родительского узла после вычитания удалённого поддерева.

---

## Событие `disk-usage-progress`

Во время работы `start_disk_usage_scan` бэкенд публикует троттлируемое событие `disk-usage-progress` (не чаще одного раза в `150 мс`) со структурой `DiskUsageProgressPayload`:

```json
{
  "scan_id": "du-1735370000000",
  "scanned_files": 42180,
  "scanned_dirs": 3890,
  "total_bytes": 18432901120,
  "skipped_entries": 12,
  "current_path": "C:\\Users\\Artem\\Projects"
}
```
