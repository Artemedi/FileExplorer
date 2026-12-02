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
its PE machine type as x86-64. Runtime installation and GUI testing are
outside this package check.

The hosted package milestone is complete. For local CI, f.9.2c admission
remains BLOCKED and live controls remain NOT_RUN. The CI controller
requires the exact Windows harness revision or immutable manifest and
an independent approval binding that version to the execution scope.
f.9.3 awaits f.9.2c acceptance, followed by observed build and provenance,
native and paired evidence, CI-LOCAL-FIRST-V2, TERM-R5 and then CI-PERF.
