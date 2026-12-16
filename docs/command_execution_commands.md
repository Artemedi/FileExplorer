# Команды выполнения локальных команд

> Формат ошибок описан в [error_structure.md](./error_structure.md).

## Содержание
- [`execute_command`](#execute_command)
- [`execute_command_improved`](#execute_command_improved)
- [`execute_command_with_timeout`](#execute_command_with_timeout)

---

## `execute_command`

Выполняет команду оболочки и возвращает объединённый вывод.

### Параметры
- `command` (`String`) — строка команды (разбивается на программу и аргументы).
- `working_directory` (`Option<String>`) — рабочий каталог.

### Возвращаемое значение
`Ok(String)` — JSON-строка с полями `stdout`, `stderr`, `status`, `exec_time_in_ms`:
```json
{
  "stdout": "hello world\n",
  "stderr": "",
  "status": 0,
  "exec_time_in_ms": 3
}
```

---

## `execute_command_improved`

Улучшенный вариант `execute_command`: использует PowerShell на Windows и `bash`/`sh` на Unix с корректной настройкой `PATH`, локали и отчётностью об ошибках.

### Параметры
- `command` (`String`) — команда для выполнения.
- `working_directory` (`Option<String>`) — рабочий каталог.

---

## `execute_command_with_timeout`

Выполняет команду с ограничением по времени (по умолчанию 30 секунд). При превышении таймаута принудительно завершает дочерний процесс.

### Параметры
- `command` (`String`) — команда для выполнения.
- `working_directory` (`Option<String>`) — рабочий каталог.
- `timeout_seconds` (`Option<u64>`) — таймаут в секундах (по умолчанию `30`).

### Пример вызова
```js
const result = await invoke('execute_command_with_timeout', {
  command: 'ping example.com',
  timeoutSeconds: 10,
});
```
