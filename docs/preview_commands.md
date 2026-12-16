# Команды предпросмотра (`build_preview`)

> Формат ошибок описан в [error_structure.md](./error_structure.md).

## `build_preview`

Формирует предпросмотр для файла или каталога (изображения, текстовые файлы, PDF, видео, аудио, каталоги).

### Параметры
- `path` (`String`) — путь к файлу или каталогу.

### Варианты ответа (`PreviewPayload`)
- **Изображения (PNG, JPEG, GIF, WebP):**
  `{ kind: "Image", name, data_uri, bytes }`
- **PDF:**
  `{ kind: "Pdf", name, path }`
- **Видео (MP4, MOV):**
  `{ kind: "Video", name, path }`
- **Аудио (MP3, WAV):**
  `{ kind: "Audio", name, path }`
- **Текстовые файлы:**
  `{ kind: "Text", name, text, truncated }` (до 200 000 символов; для полноразмерного просмотра больших файлов > 2 MiB используется `read_text_file_window` в редакторе `F3`).
- **Каталоги:**
  возвращает сводку по содержимому каталога.

### Пример вызова
```js
const payload = await invoke('build_preview', { path: 'E:\\Projects\\Explr\\architecture.png' });
```
