# Правила участия в разработке (Contributing)

Перед отправкой Pull Request соблюдайте несколько простых правил:
- Перед началом работы над задачей оставьте комментарий в соответствующем Issue и согласуйте назначение, чтобы избежать дублирующих PR.
- Поддерживайте стиль кода, принятый в проекте (для Rust — `cargo fmt` и `cargo clippy`, для фронтенда — JSDoc/TypeScript `npm run typecheck` и `npm test`).
- Обязательно проверяйте локально:
  - `cargo fmt --manifest-path src-tauri/Cargo.toml --check`
  - `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
  - `cargo test --manifest-path src-tauri/Cargo.toml`
  - `npm test -- --run`
  - `npm run typecheck`
- При добавлении новых Tauri-команд обязательно регистрируйте их в `src-tauri/src/main.rs` (`generate_handler![]`), добавляйте разрешения в `src-tauri/permissions/terminal.toml` и проверяйте контракт в `tests/codebase_audit.test.mjs`.

Спасибо за вклад в развитие **Explr**!
