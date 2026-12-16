# Explr — Исправление запуска GUI-интерфейса на macOS

## Описание проблемы

При установке Explr из `.dmg` на macOS приложение могло запускаться как фоновый процесс без отображения окна интерфейса из-за особенностей конфигурации Launch Services в `.app`-бандле.

### Симптомы
- Процесс приложения появляется в Мониторе системы (Activity Monitor), но окно интерфейса не открывается.
- Приложение не реагирует на взаимодействие через Dock или строку меню.

## Причина
1. В `Info.plist` внутри `.app`-бандла отсутствовали или были некорректны ключи, идентифицирующие приложение как GUI-программу (`LSUIElement = false`, `LSBackgroundOnly = false`, `NSHighResolutionCapable = true`).
2. После модификации ресурсов внутри `.app` требовалась повторная локальная ad-hoc подпись (`codesign --force --deep --sign -`).

## Решение

Скрипт `src-tauri/scripts/post-build.sh` (вызывается из `npm run tauri:build:macos` и `npm run tauri:build:intel`) автоматически:
1. Распаковывает или находит собранный `.app`-бандл.
2. Обновляет `Contents/Info.plist` корректными ключами Launch Services.
3. Переподписывает бандл (`codesign --force --deep --sign -`) и пересобирает `.dmg`.

### Ручная диагностика
```bash
# Проверка ключей Info.plist внутри собранного бандла
defaults read /Applications/Explr.app/Contents/Info.plist

# Проверка подписи
codesign -vvv --deep --strict /Applications/Explr.app
```
