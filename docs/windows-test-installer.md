# Windows test installer verification

The installer acceptance check passed on December 3, 2026 (Europe/Moscow).
This check covers the hosted test package and its archived evidence.

| Item | Recorded value |
| --- | --- |
| Application | FileExplorer 0.2.18 at `e4ca66740aa4652548322918fd7cfeeb7da274c2` |
| Build workflow | `e4386265935611b22213341354671b9f5c9a501a` |
| Build run | [46962058228](https://github.com/Artemedi/FileExplorer/actions/runs/46962058228), attempt 1, success |
| Artifact | [15650248545](https://github.com/Artemedi/FileExplorer/actions/runs/46962058228/artifacts/15650248545) expires 2026-12-09 23:34:32 MSK |
| Installer | `Explr_0.2.18_x64-setup.exe`, 5,300,587 bytes |
| Installer SHA-256 | `6f52070e4e3100f2d41d8e9496fac0e8f086b7232575012b270c3f4653a4fea1` |
| ZIP SHA-256 | `d949fc4092a58da8a3871f5f32f0fae1e0dc3ec091df0abc075bf5809eadeb11` |
| Verification workflow | `cfcd3d53fb7324360cc89a12435ad2b4f48b7bfc` |
| Verification run | [46973076435](https://github.com/Artemedi/FileExplorer/actions/runs/46973076435), success |

The build job verified the source SHA, installed locked npm dependencies,
ran typecheck and frontend regression, and compiled Tauri with Cargo's
`--locked` flag. The package targets `x86_64-pc-windows-msvc` and was
built on Windows Server 2022 with Node 22.23.5, npm 10.9.9 and Rust 1.100.1.

The verification job downloaded the original archive. It checked the
outer ZIP hash, all three member hashes, the app and workflow SHAs,
and the build run ID. It extracted `explr.exe` with 7-Zip and verified
its PE machine type as x86-64. Installation and GUI startup are covered by the separate smoke below.


## Hosted installation and launch smoke

[Run 46976373752](https://github.com/Artemedi/FileExplorer/actions/runs/46976373752)
completed successfully on Windows Server 2022 using smoke source
`3c4f55583b374d08efd95016f1be5d4713640e91`. The job downloaded the
original artifact and matched the ZIP and installer SHA-256 values above.

| Check | Result |
| --- | --- |
| Silent NSIS installation into a fresh path | Exit 0 |
| Installed `explr.exe` SHA-256 | `e957afc157587d2f2ea2cd95fc643d322e09ac6d132487b329e67e9db67165ae` |
| Started the installed binary with a disposable fixture | Process and runner both in Windows session 2 |
| Main window | PID-owned, visible, titled `Explr`, 1028 × 749 client area |
| Native close | WM_CLOSE, application exit 0 |

[Smoke receipt and process logs](https://github.com/Artemedi/FileExplorer/actions/runs/46976373752/artifacts/15657908151)
expire on December 10, 2026 at 00:38 MSK. The smoke covers installation,
startup, main-window visibility and native close. Detailed in-app
scenarios are outside this smoke.

The hosted package milestone is complete. For local CI, f.9.2c admission
remains BLOCKED and live controls remain NOT_RUN. The CI controller
requires the exact Windows harness revision or immutable manifest and
an independent approval binding that version to the execution scope.
f.9.3 awaits f.9.2c acceptance, followed by observed build and provenance,
native and paired evidence, CI-LOCAL-FIRST-V2, TERM-R5 and then CI-PERF.
