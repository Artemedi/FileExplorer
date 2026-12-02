"""Install and launch the verified PR #13 artifact on a disposable Windows runner."""

import ctypes
from ctypes import wintypes
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import zipfile


APP_SHA = 'e4ca66740aa4652548322918fd7cfeeb7da274c2'
ZIP_HASH = 'd949fc4092a58da8a3871f5f32f0fae1e0dc3ec091df0abc075bf5809eadeb11'
INSTALLER = 'Explr_0.2.18_x64-setup.exe'
INSTALLER_HASH = '6f52070e4e3100f2d41d8e9496fac0e8f086b7232575012b270c3f4653a4fea1'
MAIN_TITLE = 'Explr'
WM_CLOSE = 0x0010


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def session_id(pid):
    session = wintypes.DWORD()
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    require(kernel.ProcessIdToSessionId(pid, ctypes.byref(session)), 'Cannot identify process session')
    return session.value


class Windows:
    callback_type = None

    def __init__(self):
        self.api = ctypes.WinDLL('user32', use_last_error=True)
        self.callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        self.api.EnumWindows.argtypes = [self.callback_type, wintypes.LPARAM]
        self.api.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        self.api.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        self.api.IsWindowVisible.argtypes = [wintypes.HWND]
        self.api.IsIconic.argtypes = [wintypes.HWND]
        self.api.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
        self.api.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]

    def main_window(self, pid):
        matches = []

        @self.callback_type
        def visit(hwnd, _):
            owner = wintypes.DWORD()
            self.api.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
            if owner.value != pid or not self.api.IsWindowVisible(hwnd) or self.api.IsIconic(hwnd):
                return True
            title = ctypes.create_unicode_buffer(256)
            rect = wintypes.RECT()
            self.api.GetWindowTextW(hwnd, title, len(title))
            if title.value == MAIN_TITLE and self.api.GetClientRect(hwnd, ctypes.byref(rect)):
                width, height = rect.right - rect.left, rect.bottom - rect.top
                if width > 0 and height > 0:
                    matches.append((hwnd, width, height))
            return True

        require(self.api.EnumWindows(visit, 0), 'Could not enumerate top-level windows')
        require(len(matches) <= 1, 'Multiple visible windows matched the main window')
        return matches[0] if matches else None


def wait_for_window(process, windows, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        code = process.poll()
        require(code is None, f'Explr exited before its main window appeared (exit {code})')
        match = windows.main_window(process.pid)
        if match:
            return match
        time.sleep(0.25)
    raise RuntimeError('No visible Explr main window within the launch timeout')


def smoke(work, temp, evidence, receipt):
    archive = temp / 'explr-original-artifact.zip'
    require(hashlib.sha256(archive.read_bytes()).hexdigest() == ZIP_HASH, 'Artifact ZIP hash mismatch')
    with zipfile.ZipFile(archive) as source:
        metadata = json.loads(source.read('build.json').decode('utf-8-sig'))
        require(metadata['application_sha'] == APP_SHA, 'Unexpected application SHA')
        require(str(metadata['run_id']) == '46962058228', 'Unexpected build run ID')
        require(hashlib.sha256(source.read(INSTALLER)).hexdigest() == INSTALLER_HASH, 'Installer hash mismatch')
        installer = Path(source.extract(INSTALLER, work))
    receipt.update(artifact_id=15650248545, application_sha=APP_SHA, installer_sha256=INSTALLER_HASH)

    receipt['runner_session'] = session_id(os.getpid())
    require(receipt['runner_session'] != 0, 'Runner has no interactive process session')
    install_dir = work / 'installed'
    # NSIS requires /D to be the last argument and unquoted, including paths with spaces.
    command = f'"{installer}" /S /D={install_dir}'
    setup = subprocess.run(command, cwd=work, timeout=180)
    receipt['installer_exit'] = setup.returncode
    require(setup.returncode == 0, f'Setup failed with exit {setup.returncode}')
    binary = install_dir / 'explr.exe'
    require(binary.is_file() and binary.stat().st_size > 0, 'Setup did not create an Explr executable')
    receipt['installed_exe_sha256'] = hashlib.sha256(binary.read_bytes()).hexdigest()

    fixture = work / 'fixture'
    fixture.mkdir()
    (fixture / 'SMOKE.txt').write_text('FileExplorer smoke fixture\n', encoding='utf-8')
    data_dir = work / 'data'
    data_dir.mkdir()
    env = dict(os.environ, EXPLR_DATA_DIR=str(data_dir))
    windows = Windows()
    with (evidence / 'app.stdout').open('wb') as out, (evidence / 'app.stderr').open('wb') as err:
        process = subprocess.Popen([str(binary), str(fixture)], cwd=install_dir, env=env, stdout=out, stderr=err)
        try:
            receipt['application_pid'] = process.pid
            receipt['application_session'] = session_id(process.pid)
            require(receipt['application_session'] == receipt['runner_session'], 'App launched in a different session')
            hwnd, width, height = wait_for_window(process, windows, 60)
            receipt['main_window'] = {'title': MAIN_TITLE, 'visible': True, 'client_size': [width, height]}
            require(windows.api.PostMessageW(hwnd, WM_CLOSE, 0, 0), 'Failed to send WM_CLOSE')
            receipt['application_exit'] = process.wait(timeout=20)
            require(process.returncode == 0, f'Explr closed with exit {process.returncode}')
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=10)


def main():
    require(os.name == 'nt' and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted',
            'Run the installer smoke only on a GitHub-hosted Windows runner')
    temp = Path(os.environ['RUNNER_TEMP'])
    evidence = temp / 'explr-smoke-evidence'
    evidence.mkdir()
    receipt = {'run_id': os.environ['GITHUB_RUN_ID'], 'workflow_sha': os.environ['GITHUB_SHA']}
    try:
        # The runner is disposable. Leave the installer sandbox to runner cleanup.
        with tempfile.TemporaryDirectory(prefix='explr-smoke-', dir=temp, ignore_cleanup_errors=True) as work:
            smoke(Path(work), temp, evidence, receipt)
        receipt['result'] = 'PASS'
    except Exception as error:
        receipt.update(result='FAIL', error=str(error))
        raise
    finally:
        data = json.dumps(receipt, indent=2)
        (evidence / 'smoke.json').write_text(data + '\n', encoding='utf-8')
        print(data, flush=True)


if __name__ == '__main__':
    main()
