# Управление томами, дисками, разделами и образами

> Формат ошибок описан в [error_structure.md](./error_structure.md).

---

## Тома и сетевые шары

- **`get_system_volumes_information_as_json`** / **`get_system_volumes_information`** — возвращает список смонтированных томов (`volume_name`, `mount_point`, `file_system`, `size`, `available_space`, `is_removable`, `total_written_bytes`, `total_read_bytes`).
- **`get_user_directories`** — возвращает стандартные каталоги пользователя (`Desktop`, `Documents`, `Downloads`, `Pictures`, `Music`, `Videos`).
- **`eject_volume(mountPoint: String)`** — безопасное извлечение съёмного носителя.
- **`connect_network_share(uncPath: String, username: Option<String>, password: Option<String>)`** — подключение Windows SMB/UNC-шары (`\\server\share`) через `WNetAddConnection2W` с опциональным сохранением учётных данных.
- **`check_network_endpoints(endpoints: Vec<String>)`** — параллельная проверка TCP-доступности и задержки (`ms`) для списка сетевых узлов.

## Физические диски и разделы

- **`get_physical_disks_info`** — список физических дисков (`device_id`, `model`, `size_bytes`, `partition_style` `GPT`/`MBR`, `bus_type`, `is_system_disk`, массив `partitions`).
- **`get_supported_filesystems`** — список поддерживаемых ФС для текущей ОС (Windows: `NTFS`, `exFAT`, `FAT32`, `ReFS`; Linux: `ext4`, `ext3`, `ext2`, `xfs`, `btrfs`, `f2fs`, `vfat`, `exfat`, `ntfs`, `swap`).
- **`get_partition_supported_size`** — минимальный и максимальный допустимый размер для изменения раздела.
- **`initialize_disk`** — инициализация диска в `GPT` или `MBR` (с блокировкой системного диска).
- **`create_partition`** / **`resize_partition`** / **`delete_partition`** / **`format_partition`** — операции управления разделами с защитой системных/загрузочных разделов и проверкой токена подтверждения (`DISK-N`, `PART-N-M`).
- **`create_disk_image`** — создание сырого (`.img`) или сжатого Zstandard (`.img.zst`) образа диска/раздела локально, на SMB/UNC или напрямую по SFTP с событиями `disk-image-progress`.
- **`clone_or_restore_disk`** — клонирование диска/раздела или восстановление из `.img` / `.img.zst` с проверкой ёмкости цели.
