# Команды метаданных системы (`meta_data_commands`)

> Формат ошибок описан в [error_structure.md](./error_structure.md).

---

## `get_meta_data_as_json`

Возвращает JSON-строку с системными метаданными среды выполнения и списком томов:
- `current_running_os` — идентификатор ОС (`windows`, `macos`, `linux`).
- `current_cpu_architecture` — архитектура CPU (`x86_64`, `aarch64`).
- `user_home_dir` — домашний каталог пользователя (или `""`, если не определён).
- `all_volumes_with_information` — список томов (размер и свободное место указаны в байтах).

### Пример ответа
```json
{
  "version": "0.2.25",
  "current_running_os": "windows",
  "current_cpu_architecture": "x86_64",
  "user_home_dir": "C:\\Users\\Artem",
  "all_volumes_with_information": [
    {
      "volume_name": "Windows (C:)",
      "mount_point": "C:\\",
      "file_system": "NTFS",
      "size": 512110190592,
      "available_space": 198432112640,
      "is_removable": false
    }
  ]
}
```

## `update_meta_data`

Обновляет кэш системных метаданных (включая актуальный список томов).
