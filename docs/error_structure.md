# Структура ошибок IPC

## Коды ошибок (`ErrorCode`)

| Код | Название (`ErrorCode`) | Значение |
|-----|------------------------|----------|
| 401 | `Unauthorized` | Ошибка авторизации или нехватка прав |
| 404 | `NotFound` | Сущность не найдена |
| 405 | `ResourceNotFound` | Файл или каталог не существует |
| 406 | `NotImplementedForOS` | Не поддерживается в текущей ОС |
| 407 | `NotImplemented` | Функционал не реализован |
| 408 | `InvalidInput` | Некорректные входные параметры |
| 409 | `ResourceAlreadyExists` | Целевой файл или каталог уже существует |
| 500 | `InternalError` | Внутренняя ошибка бэкенда / ОС |

---

## Формат JSON-ответа при ошибке

Все Tauri-команды возвращают `Result<T, String>`, где `Err(String)` сериализуется в JSON следующей структуры:

```json
{
  "error_code": 401,
  "error_message": "Unauthorized",
  "custom_message": "Подробное описание ошибки"
}
```

### Пример формирования в Rust

```rust
fs::create_dir_all(parent).map_err(|e| {
    Error::new(
        ErrorCode::InternalError,
        format!("Не удалось создать родительский каталог '{}': {}", parent.display(), e),
    )
    .to_json()
})?;
```
