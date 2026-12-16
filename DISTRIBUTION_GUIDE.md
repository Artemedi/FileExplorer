# Explr — Руководство по сборке и распространению

## Автоматическая сборка релизов (GitHub Actions)

Основной способ выпуска релизов **Explr** — теги `v*` (например, `v0.2.25`), запускающие workflow `.github/workflows/release.yml`:
1. `frontend-check`: `npm ci`, `npm run typecheck`, `npm test`, `npm run build`.
2. `rust-check` (`ubuntu-latest`, `windows-latest`, `macos-latest`): `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`.
3. `release` (`macos-latest`, `ubuntu-22.04`, `windows-latest`): сборка Tauri-пакетов и публикация в GitHub Releases:
   - **Windows:** `.exe` (NSIS) и `.msi`
   - **macOS:** `.dmg` (`aarch64`) и `.app.tar.gz`
   - **Linux:** `.AppImage`, `.deb` и `.rpm`

---

## Локальная сборка под macOS

### Универсальная сборка (Apple Silicon + Intel)

```bash
./build-universal.sh
# или через npm
npm run dist
```

### Сборка под конкретную архитектуру

```bash
# Только Apple Silicon (M1/M2/M3/M4)
npm run tauri:build:macos

# Только Intel Macs
npm run tauri:build:intel
```

#### Как определить архитектуру Mac

```bash
uname -m
# arm64 = Apple Silicon → используйте *_aarch64.dmg
# x86_64 = Intel → используйте *_x86_64.dmg
```

---

## Подпись и нотаризация (macOS, опционально)

Для распространения без предупреждений Gatekeeper:

```bash
# 1. Подпись бандла (требуется Apple Developer ID)
codesign --force --deep --sign "Developer ID Application: Your Name" path/to/Explr.app

# 2. Нотаризация DMG
xcrun notarytool submit Explr.dmg --keychain-profile "AC_PASSWORD" --wait
```

---

## Контрольный список перед релизом

- [ ] Версии синхронизированы во всех 6 файлах: `package.json`, `package-lock.json`, `src-tauri/Cargo.toml`, `Cargo.lock`, `src-tauri/src/constants.rs`, `src-tauri/tauri.conf.json`.
- [ ] Обновлён `CHANGELOG.md`.
- [ ] Пройдены все локальные проверки (`cargo fmt --check`, `cargo clippy`, `cargo test`, `npm test`, `npm run typecheck`, `npm run build`).
- [ ] Создан и отправлен тег `vX.Y.Z`, все джобы GitHub Actions завершились со статусом `success`.
