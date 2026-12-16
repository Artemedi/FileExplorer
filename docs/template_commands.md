# Команды шаблонов файлов и каталогов

> Формат ошибок описан в [error_structure.md](./error_structure.md).

---

## `get_template_paths_as_json`

Возвращает JSON-массив путей ко всем сохранённым шаблонам из каталога шаблонов приложения.

```js
const jsonPaths = await invoke('get_template_paths_as_json');
const templatePaths = JSON.parse(jsonPaths);
```

---

## `add_template`

Копирует указанный файл или каталог в хранилище шаблонов (исходный объект не изменяется).
- **Параметры:** `templatePath` (`String`) — путь к исходному файлу/каталогу.

---

## `use_template`

Применяет шаблон, копируя его содержимое в целевой каталог.
- **Параметры:**
  - `templatePath` (`String`) — путь к шаблону.
  - `destPath` (`String`) — путь назначения.

---

## `remove_template`

Удаляет шаблон из хранилища шаблонов приложения.
- **Параметры:** `templatePath` (`String`) — путь к удаляемому шаблону.
