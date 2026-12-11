import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const { mockInvoke, mockListen, mockStart, mockWrite, mockSnapshot, mockFlush, mockRegister, mockNavigation } = vi.hoisted(() => ({
    mockInvoke: vi.fn(),
    mockListen: vi.fn(),
    mockStart: vi.fn(),
    mockWrite: vi.fn(),
    mockSnapshot: vi.fn(),
    mockFlush: vi.fn(),
    mockRegister: vi.fn(),
    mockNavigation: { path: "sftp:Test:/test", load: vi.fn(), navigate: vi.fn(), execute: vi.fn() },
}));
const connection = { name: 'Test', host: 'test.invalid', username: 'test', port: 22 };

vi.mock('@tauri-apps/api/core', () => ({ invoke: mockInvoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mockListen }));
vi.mock('../src/providers/HistoryProvider', () => ({
    useHistory: () => ({ currentPath: mockNavigation.path, navigateTo: mockNavigation.navigate }),
}));
vi.mock('../src/providers/FileSystemProvider', () => ({
    useFileSystem: () => ({ loadDirectory: mockNavigation.load }),
}));
vi.mock('../src/providers/SettingsProvider', () => ({
    useSettings: () => ({ settings: { terminal_height: 240, terminal_sync_explorer_to_terminal: true } }),
}));
vi.mock('../src/providers/SftpProvider', () => ({
    useSftp: () => ({
        isSftpPath: (path) => path?.startsWith('sftp:'),
        parseSftpPath: (path) => {
            const [, name, remotePath] = path.split(':');
            return { connection: { ...connection, name }, remotePath };
        },
        createSftpUrl: (conn, dir) => 'sftp:' + conn.name + ':' + dir,
        executeSshCommand: mockNavigation.execute,
        startSshPty: mockStart,
    }),
}));
vi.mock('../src/components/terminal/XtermSshView', () => ({
    default: ({ sessionId, isVisible, registerController, onData, onProtocolResponse }) => {
        React.useEffect(() => {
            mockRegister(sessionId, () => registerController(sessionId, { write: (data) => mockWrite(data, sessionId), getBufferText: mockSnapshot, flushBufferText: mockFlush }));
            return () => registerController(sessionId, null);
        }, [sessionId]);
        return <div data-testid={sessionId} style={{ display: isVisible ? undefined : "none" }}><button onClick={() => onData("test input")}>Send input</button><button onClick={() => onData("sudo -i\r")}>Elevate</button><button onClick={() => onData("\x1b[A")}>Send cursor key</button><button onClick={() => onData("\x01")}>Send control key</button><button onClick={() => onData("\r")}>Submit input</button><button onClick={() => onData("界".repeat(350000))}>Send oversized input</button><button onClick={() => onProtocolResponse("\x1b[3;4R")}>VT reply</button></div>;
    },
}));

vi.mock('../src/utils/NotificationSystem', () => ({
    showConfirm: vi.fn(),
    showWarning: vi.fn(),
}));
import { showConfirm, showWarning } from '../src/utils/NotificationSystem';
import Terminal from '../src/components/terminal/Terminal';
import { ExplorerTabsContext } from '../src/components/tabs/TabManager';

describe('TERM-R1 PTY lifecycle', () => {
    let listeners;
    const emit = (event, payload) => act(() => listeners[event]({ payload }));

    beforeEach(() => {
        vi.clearAllMocks();
        listeners = {};
        mockInvoke.mockResolvedValue(null);
        showConfirm.mockReset().mockResolvedValue(true);
        showWarning.mockClear();
        mockSnapshot.mockReset().mockReturnValue('');
        mockFlush.mockReset().mockResolvedValue('');
        mockRegister.mockReset().mockImplementation((_, register) => register());
        mockStart.mockReset().mockResolvedValue('pty-1');
        mockNavigation.path = 'sftp:Test:/test';
        mockNavigation.load.mockReset().mockResolvedValue(true);
        mockNavigation.navigate.mockReset();
        mockNavigation.execute.mockReset().mockResolvedValue({ exit_code: 0, stdout: '/test' });
        mockListen.mockImplementation(async (name, handler) => {
            listeners[name] = handler;
            return () => delete listeners[name];
        });
    });

    afterEach(cleanup);

    test('UR-FINAL-010 main VT replies bypass view freeze, never ordinary user writes', async () => {
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const view = await screen.findByTestId('pty-1');
        emit('ssh-pty-window', { session_id: 'pty-1', phase: 'detaching', epoch: 1, label: 'terminal-pty-1-1' });
        fireEvent.click(view.querySelector('button:nth-of-type(1)'));
        fireEvent.click(view.querySelector('button:last-child'));
        await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('ssh_write_pty_response', {
            sessionId: 'pty-1', data: '\x1b[3;4R',
        }));
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_write_pty', expect.anything());
        emit('ssh-pty-window', { session_id: 'pty-1', phase: 'detached', epoch: 2, label: 'terminal-pty-1-1' });
        fireEvent.click(view.querySelector('button:last-child'));
        await waitFor(() => expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === 'ssh_write_pty_response')).toHaveLength(2));
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_write_pty', expect.anything());
    });

    test('hide and show preserves the PTY and terminal view; unmount closes it', async () => {
        const { rerender, unmount } = render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const view = await screen.findByTestId('pty-1');
        rerender(<Terminal isOpen={false} onToggle={vi.fn()} />);
        expect(view).not.toBeVisible();
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_close_pty', expect.anything());
        rerender(<Terminal isOpen={true} onToggle={vi.fn()} />);
        expect(screen.getByTestId('pty-1')).toBe(view);
        expect(mockStart).toHaveBeenCalledTimes(1);
        unmount();
        expect(mockInvoke).toHaveBeenCalledWith('ssh_close_pty', { sessionId: 'pty-1' });
    });

    test('exit enables explicit reconnect; stale exit cannot clear the new PTY', async () => {
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2');
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        emit('ssh-pty-exit', { session_id: 'pty-1', reason: 'transport lost' });
        const reconnect = await screen.findByRole('button', { name: 'Reconnect' });
        expect(mockStart).toHaveBeenCalledTimes(1);
        fireEvent.click(reconnect);
        await screen.findByTestId('pty-2');
        emit('ssh-pty-exit', { session_id: 'pty-1', reason: 'stale event' });
        expect(screen.getByTestId('pty-2')).toBeVisible();
        expect(mockStart).toHaveBeenCalledTimes(2);
    });

    test('connecting tab cannot launch twice and late completion after close is released', async () => {
        let resolve;
        mockStart.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const connecting = await screen.findByRole('button', { name: 'Connecting…' });
        expect(connecting).toBeDisabled();
        fireEvent.click(connecting);
        expect(mockStart).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByText('SSH: Test').parentElement.querySelector('[title="Close terminal tab"]'));
        await act(async () => resolve('late-pty'));
        expect(mockInvoke).toHaveBeenCalledWith('ssh_close_pty', { sessionId: 'late-pty' });
        expect(screen.queryByTestId('late-pty')).not.toBeInTheDocument();
    });

    test('early output is replayed and an exit before the start response is not lost', async () => {
        let resolve;
        mockStart.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByRole('button', { name: 'Connecting…' });
        emit('ssh-pty-output', { session_id: 'pty-early', data: 'early text' });
        await act(async () => resolve('pty-early'));
        await screen.findByTestId('pty-early');
        expect(mockWrite).toHaveBeenCalledWith('early text', 'pty-early');
        emit('ssh-pty-exit', { session_id: 'pty-early', reason: 'closed' });
        mockStart.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
        fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }));
        await screen.findByRole('button', { name: 'Connecting…' });
        emit('ssh-pty-exit', { session_id: 'pty-fast', reason: 'early exit' });
        await act(async () => resolve('pty-fast'));
        expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeEnabled();
        expect(screen.queryByTestId('pty-fast')).not.toBeInTheDocument();
    });

    test('UR-FINAL-005: exit waits for parsed xterm output before unmount', async () => {
        let finish;
        mockSnapshot.mockReturnValue('prior line');
        mockFlush.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const view = await screen.findByTestId('pty-1');
        emit('ssh-pty-output', { session_id: 'pty-1', data: 'LAST-LINE' });
        emit('ssh-pty-exit', { session_id: 'pty-1', reason: 'closed' });
        expect(mockFlush).toHaveBeenCalledTimes(1);
        expect(view).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
        await act(async () => finish('prior line\nLAST-LINE'));
        expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeEnabled();
        expect(screen.getByText('LAST-LINE', { exact: false })).toBeInTheDocument();
        expect(screen.queryByTestId('pty-1')).not.toBeInTheDocument();
    });

    test('UR-FINAL-005: overflowing pre-controller output retains final tail and reports loss on early exit', async () => {
        let resolve;
        mockStart.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByRole('button', { name: 'Connecting…' });
        emit('ssh-pty-output', { session_id: 'pty-early', data: 'A'.repeat(256 * 1024) });
        emit('ssh-pty-output', { session_id: 'pty-early', data: '\nFINAL-TAIL' });
        emit('ssh-pty-exit', { session_id: 'pty-early', reason: 'closed' });
        await act(async () => resolve('pty-early'));
        expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeEnabled();
        const history = document.querySelector('.terminal-content').textContent;
        expect(history.includes('FINAL-TAIL')).toBe(true);
        expect(history).toContain('SSH startup output truncated');
    });

    test('UR-FINAL-005: finalization revokes writes, ignores duplicate exit and reports flush failure', async () => {
        let register;
        let reject;
        mockRegister.mockImplementationOnce((_, registerController) => { register = registerController; });
        mockSnapshot.mockReturnValue('last parsed text');
        const pendingFlush = new Promise((_, r) => { reject = r; });
        mockFlush.mockReturnValueOnce(pendingFlush);
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const view = await screen.findByTestId('pty-1');
        await waitFor(() => expect(register).toEqual(expect.any(Function)));
        act(() => register());
        emit('ssh-pty-exit', { session_id: 'pty-1', reason: 'transport lost' });
        expect(screen.getByRole('button', { name: 'Finishing…' })).toBeDisabled();
        emit('ssh-pty-exit', { session_id: 'pty-1', reason: 'duplicate' });
        emit('ssh-pty-output', { session_id: 'pty-1', data: 'late output' });
        fireEvent.click(screen.getByRole('button', { name: 'Send input' }));
        expect(mockFlush).toHaveBeenCalledTimes(1);
        expect(mockWrite).not.toHaveBeenCalledWith('late output', 'pty-1');
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_write_pty', { sessionId: 'pty-1', data: 'test input' });
        expect(view).toBeInTheDocument();
        await act(async () => reject(new Error('Terminal flush timed out')));
        expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeEnabled();
        expect(screen.getByText('last parsed text')).toBeInTheDocument();
        expect(screen.getByText(/SSH final output incomplete/)).toBeInTheDocument();
        expect(screen.queryByText(/SSH PTY exited: duplicate/)).not.toBeInTheDocument();
    });

    test('UR-FINAL-005: closing a finishing tab cannot restore it or overwrite a new PTY', async () => {
        let finish;
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2');
        mockFlush.mockImplementationOnce(() => new Promise(r => { finish = r; }));
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        fireEvent.click(screen.getByRole('button', { name: 'Duplicate SSH' }));
        await screen.findByTestId('pty-2');
        emit('ssh-pty-exit', { session_id: 'pty-1', reason: 'closed' });
        fireEvent.click(screen.getByText('SSH: Test').parentElement.querySelector('[title="Close terminal tab"]'));
        expect(screen.queryByTestId('pty-1')).not.toBeInTheDocument();
        await act(async () => finish('STALE-SNAPSHOT'));
        expect(screen.getByTestId('pty-2')).toBeVisible();
        expect(screen.queryByText('STALE-SNAPSHOT')).not.toBeInTheDocument();
        expect(screen.queryByTestId('pty-1')).not.toBeInTheDocument();
    });

    test('UR-FINAL-005: startup tail replay is bounded and keeps truncation warning after mount', async () => {
        let resolve;
        mockStart.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByRole('button', { name: 'Connecting…' });
        const limit = 256 * 1024;
        emit('ssh-pty-output', { session_id: 'pty-early', data: '😀' + 'a'.repeat(limit - 2) });
        emit('ssh-pty-output', { session_id: 'pty-early', data: 'Z' });
        await act(async () => resolve('pty-early'));
        await screen.findByTestId('pty-early');
        const replay = mockWrite.mock.calls.find(([, sid]) => sid === 'pty-early')[0];
        const [warning, tail] = replay.split('\r\n');
        expect(warning).toContain('SSH startup output truncated');
        expect(tail).toBe('a'.repeat(limit - 2) + 'Z');
        expect(tail.length).toBeLessThanOrEqual(limit);
        mockFlush.mockResolvedValueOnce('newest parsed line');
        emit('ssh-pty-exit', { session_id: 'pty-early', reason: 'closed' });
        await screen.findByRole('button', { name: 'Reconnect' });
        expect(screen.getByText(/SSH startup output truncated/)).toBeInTheDocument();
        expect(screen.getByText('newest parsed line')).toBeInTheDocument();
    });

    test('AUDIT-008: scheduled shell integration must not submit an automatic command while user has a partial line', async () => {
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        fireEvent.click(screen.getByRole('button', { name: 'Send input' }));
        expect(mockInvoke).toHaveBeenCalledWith('ssh_write_pty', { sessionId: 'pty-1', data: 'test input' });
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]133;A\x07' });
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)); });
        const writes = mockInvoke.mock.calls.filter(([cmd, args]) => cmd === 'ssh_write_pty' && args.sessionId === 'pty-1').map(([, args]) => args.data);
        console.log('AUDIT-008 writes:', writes.map(data => data === 'test input' ? 'user partial line' : 'automatic command'));
        expect(writes).toEqual(['test input']);
    });

    test.each(['Send cursor key', 'Submit input'])('R3.5: startup hook yields to user input (%s)', async (name) => {
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        fireEvent.click(screen.getByRole('button', { name }));
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]133;A\x07' });
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)); });
        const writes = mockInvoke.mock.calls.filter(([cmd, args]) => cmd === 'ssh_write_pty' && args.sessionId === 'pty-1');
        expect(writes).toHaveLength(1);
    });

    test('R3.5: elevated prompt lookalike must not trigger automatic shell input', async () => {
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]133;A\x07' });
        await act(async () => {});
        mockInvoke.mockClear();
        fireEvent.click(screen.getByRole('button', { name: 'Elevate' }));
        emit('ssh-pty-output', { session_id: 'pty-1', data: 'root@db:# ' });
        fireEvent.click(screen.getByRole('button', { name: 'Send input' }));
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
        const writes = mockInvoke.mock.calls.filter(([cmd, args]) => cmd === 'ssh_write_pty' && args.sessionId === 'pty-1').map(([,args]) => args.data);
        expect(writes).toEqual(['sudo -i\r', 'test input']);
    });

    test('R3.5: existing prompt integration does not trigger a redundant hook', async () => {
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]133;A\x07' });
        await act(async () => {});
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]133;A\x07' });
        await act(async () => {});
        const writes = mockInvoke.mock.calls.filter(([cmd, args]) => cmd === 'ssh_write_pty' && args.sessionId === 'pty-1').map(([,args]) => args.data);
        expect(writes).toEqual([]);
    });

    test('R3.5: manual Sync never appends to partial input', async () => {
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        fireEvent.click(screen.getByRole('button', { name: 'Send input' }));
        fireEvent.click(screen.getByRole('button', { name: 'Sync', exact: true }));
        await act(async () => {});
        const writes = mockInvoke.mock.calls.filter(([cmd, args]) => cmd === 'ssh_write_pty' && args.sessionId === 'pty-1').map(([,args]) => args.data);
        expect(writes).toEqual(['test input']);
    });

    test('R3.5: unverified startup does not inject; manual Sync requires confirmation', async () => {
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        emit('ssh-pty-output', { session_id: 'pty-1', data: 'Password: ' });
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)); });
        expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === 'ssh_write_pty')).toHaveLength(0);
        showConfirm.mockResolvedValueOnce(false);
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Sync', exact: true })));
        expect(showConfirm).toHaveBeenCalledTimes(1);
        expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === 'ssh_write_pty')).toHaveLength(0);
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Sync', exact: true })));
        const writes = mockInvoke.mock.calls.filter(([cmd]) => cmd === 'ssh_write_pty');
        expect(writes).toHaveLength(1);
        expect(writes[0][1].data).toContain('__explr_osc7');
    });

    test('R3.5: pending manual confirmation is invalidated by subsequent user input', async () => {
        let resolve;
        showConfirm.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        fireEvent.click(screen.getByRole('button', { name: 'Sync', exact: true }));
        await waitFor(() => expect(resolve).toBeTypeOf('function'));
        fireEvent.click(screen.getByRole('button', { name: 'Submit input' }));
        await act(async () => resolve(true));
        expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === 'ssh_write_pty').map(([,args]) => args.data)).toEqual(['\r']);
    });

    test('R3.5: stale idle marker cannot allow automatic cd over a partial line', async () => {
        const { rerender } = render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]133;A\x07' });
        await act(async () => {});
        fireEvent.click(screen.getByRole('button', { name: 'Send control key' }));
        await act(async () => {});
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]133;A\x07' });
        mockNavigation.path = 'sftp:Test:/next';
        rerender(<Terminal isOpen={true} onToggle={vi.fn()} />);
        expect(mockInvoke.mock.calls.filter(([cmd,args]) => cmd === 'ssh_write_pty' && args.data.startsWith(' cd -- '))).toHaveLength(0);
    });

    test('rejected input is visible, pauses subsequent input and is never replayed', async () => {
        mockInvoke.mockImplementation(async (command, args) => {
            if (command === 'ssh_write_pty' && args.data === 'test input') {
                throw new Error('queue full');
            }
            return null;
        });
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const send = await screen.findByRole('button', { name: 'Send input' });
        fireEvent.click(send);
        expect(await screen.findByRole('alert')).toHaveTextContent('queue full');
        fireEvent.click(send);
        expect(mockInvoke.mock.calls.filter(([cmd, args]) =>
            cmd === 'ssh_write_pty' && args.data === 'test input')).toHaveLength(1);
        mockInvoke.mockResolvedValue(null);
        fireEvent.click(screen.getByRole('button', { name: 'Resume input' }));
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(mockInvoke.mock.calls.filter(([cmd, args]) =>
            cmd === 'ssh_write_pty' && args.data === 'test input')).toHaveLength(1);
        fireEvent.click(send);
        await waitFor(() => expect(mockInvoke.mock.calls.filter(([cmd, args]) =>
            cmd === 'ssh_write_pty' && args.data === 'test input')).toHaveLength(2));
    });

    test('R3.4: pending user input is serialized and discarded on IPC failure', async () => {
        let rejectFirst;
        mockInvoke.mockImplementation(async (command, args) => {
            if (command === 'ssh_write_pty' && args.data === 'test input') {
                return new Promise((_, reject) => { rejectFirst = reject; });
            }
            return null;
        });
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const send = await screen.findByRole('button', { name: 'Send input' });
        const writes = () => mockInvoke.mock.calls.filter(([cmd, args]) =>
            cmd === 'ssh_write_pty' && args.data === 'test input');
        fireEvent.click(send);
        fireEvent.click(send);
        fireEvent.click(send);
        expect(writes()).toHaveLength(1);
        await act(async () => rejectFirst(new Error('queue full')));
        expect(await screen.findByRole('alert')).toHaveTextContent('queue full');
        fireEvent.click(send);
        mockInvoke.mockResolvedValue(null);
        fireEvent.click(screen.getByRole('button', { name: 'Resume input' }));
        expect(writes()).toHaveLength(1);
        fireEvent.click(send);
        await waitFor(() => expect(writes()).toHaveLength(2));
    });

    test('R3.4: item limit includes in-flight write and Resume never replays dropped items', async () => {
        let finishFirst;
        let writes = 0;
        mockInvoke.mockImplementation(async (command, args) => {
            if (command === 'ssh_write_pty' && args.data === 'test input') {
                if (++writes === 1) return new Promise(resolve => { finishFirst = resolve; });
            }
            return null;
        });
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const send = await screen.findByRole('button', { name: 'Send input' });
        act(() => {
            for (let i = 0; i < 1024; i++) fireEvent.click(send);
        });
        expect(writes).toBe(1);
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        fireEvent.click(send);
        expect(await screen.findByRole('alert')).toHaveTextContent('queue is full');
        fireEvent.click(send);
        fireEvent.click(screen.getByRole('button', { name: 'Resume input' }));
        fireEvent.click(send);
        expect(writes).toBe(1);
        await act(async () => finishFirst(null));
        await waitFor(() => expect(writes).toBe(2));
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    test('R3.4: UTF-8 byte limit rejects an oversized paste before IPC', async () => {
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Send oversized input' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('queue');
        expect(mockInvoke.mock.calls.some(([cmd, args]) => cmd === 'ssh_write_pty' &&
            args.data.length === 350000)).toBe(false);
        fireEvent.click(screen.getByRole('button', { name: 'Resume input' }));
        fireEvent.click(screen.getByRole('button', { name: 'Send input' }));
        await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('ssh_write_pty', {
            sessionId: 'pty-1', data: 'test input',
        }));
    });

    test('failed startup is not retried automatically and can be retried explicitly', async () => {
        mockStart.mockRejectedValueOnce(new Error('authentication failed')).mockResolvedValueOnce('pty-retry');
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const reconnect = await screen.findByRole('button', { name: 'Reconnect' });
        expect(mockStart).toHaveBeenCalledTimes(1);
        fireEvent.click(reconnect);
        await screen.findByTestId('pty-retry');
        expect(mockStart).toHaveBeenCalledTimes(2);
    });

    test('R2: duplicate same profile and confirmed cwd creates three isolated PTYs', async () => {
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2').mockResolvedValueOnce('pty-3');
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const original = await screen.findByTestId('pty-1');
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]7;file://db/test\x07\x1b]133;C\x07' });
        fireEvent.click(screen.getByRole('button', { name: 'Duplicate SSH' }));
        const second = await screen.findByTestId('pty-2');
        expect(second).toBeVisible();
        expect(original).not.toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Duplicate SSH' }));
        const third = await screen.findByTestId('pty-3');
        expect(third).toBeVisible();
        expect(second).not.toBeVisible();
        expect(mockStart).toHaveBeenCalledTimes(3);
        expect(mockStart.mock.calls.map((args) => args[1])).toEqual(['/test', '/test', '/test']);
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_close_pty', expect.anything());
        for (const id of ['pty-1', 'pty-2', 'pty-3']) {
            emit('ssh-pty-output', { session_id: id, data: 'output:' + id });
            // The DOM can be committed before the passive xterm registration.
            await waitFor(() => expect(mockWrite).toHaveBeenCalledWith('output:' + id, id));
            expect(mockWrite.mock.calls.filter(([data, sid]) => data === 'output:' + id && sid === id)).toHaveLength(1);
        }
        fireEvent.click(screen.getByRole('button', { name: 'Send input' }));
        expect(mockInvoke).toHaveBeenCalledWith('ssh_write_pty', { sessionId: 'pty-3', data: 'test input' });
        fireEvent.click(screen.getByText('SSH: Test'));
        expect(original).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Send input' }));
        expect(mockInvoke).toHaveBeenCalledWith('ssh_write_pty', { sessionId: 'pty-1', data: 'test input' });
        fireEvent.click(screen.getByText('SSH: Test #2').parentElement.querySelector('[title="Close terminal tab"]'));
        expect(mockInvoke).toHaveBeenCalledWith('ssh_close_pty', { sessionId: 'pty-2' });
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_close_pty', { sessionId: 'pty-1' });
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_close_pty', { sessionId: 'pty-3' });
        expect(screen.getByTestId('pty-1')).toBe(original);
        expect(screen.getByTestId('pty-3')).toBe(third);
    });

    test('R2: output before third controller registration is replayed exactly once', async () => {
        let registerThird;
        mockRegister.mockImplementation((sid, register) => {
            if (sid === 'pty-3') registerThird = register;
            else register();
        });
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2').mockResolvedValueOnce('pty-3');
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        fireEvent.click(screen.getByRole('button', { name: 'Duplicate SSH' }));
        await screen.findByTestId('pty-2');
        fireEvent.click(screen.getByRole('button', { name: 'Duplicate SSH' }));
        const third = await screen.findByTestId('pty-3');
        expect(third).toBeVisible();
        await waitFor(() => expect(registerThird).toEqual(expect.any(Function)));
        emit('ssh-pty-output', { session_id: 'pty-3', data: 'output:pty-3' });
        // The original immediate assertion would fail at this boundary.
        expect(mockWrite).not.toHaveBeenCalledWith('output:pty-3', 'pty-3');
        act(() => registerThird());
        await waitFor(() => expect(mockWrite).toHaveBeenCalledWith('output:pty-3', 'pty-3'));
        expect(mockWrite.mock.calls.filter(([data]) => data === 'output:pty-3')).toEqual([['output:pty-3', 'pty-3']]);
    });

    test('R2: confirmed directory belongs to its shell; independent shell never drives explorer', async () => {
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2').mockResolvedValueOnce('pty-3');
        const { rerender } = render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]7;file://db/confirmed\x07' });
        await waitFor(() => expect(mockNavigation.load).toHaveBeenCalledWith('sftp:Test:/confirmed', expect.objectContaining({ isCurrent: expect.any(Function) })));
        fireEvent.click(screen.getByRole('button', { name: 'Duplicate SSH' }));
        await screen.findByTestId('pty-2');
        expect(mockStart.mock.calls[1][1]).toBe('/confirmed');
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
        mockNavigation.load.mockClear();
        mockNavigation.navigate.mockClear();
        mockInvoke.mockClear();
        emit('ssh-pty-output', { session_id: 'pty-2', data: '\x1b]7;file://db/independent\x07\x1b]133;A\x07' });
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]7;file://db/background\x07\x1b]133;A\x07' });
        expect(mockNavigation.load).not.toHaveBeenCalled();
        expect(mockNavigation.navigate).not.toHaveBeenCalled();
        mockNavigation.path = 'sftp:Test:/elsewhere';
        rerender(<Terminal isOpen={true} onToggle={vi.fn()} />);
        expect(screen.getByTestId('pty-2')).toBeVisible();
        expect(mockInvoke.mock.calls.filter(([cmd, args]) =>
            cmd === 'ssh_write_pty' && args.data?.startsWith(' cd -- '))).toHaveLength(0);
        fireEvent.click(screen.getByRole('button', { name: 'Duplicate SSH' }));
        await screen.findByTestId('pty-3');
        expect(mockStart.mock.calls[2][1]).toBe('/independent');
    });

    test('R2: repeated explicit SSH opens create independent sessions even in one render', async () => {
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2').mockResolvedValueOnce('pty-3');
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        act(() => {
            window.dispatchEvent(new CustomEvent('open-ssh-terminal', { detail: { connection } }));
            window.dispatchEvent(new CustomEvent('open-ssh-terminal', { detail: { connection } }));
        });
        expect(await screen.findByTestId('pty-2')).not.toBeVisible();
        expect(await screen.findByTestId('pty-3')).toBeVisible();
        expect(mockStart).toHaveBeenCalledTimes(3);
        expect(mockStart.mock.calls.map((args) => args[1])).toEqual(['/test', '.', '.']);
    });

    test('R2: exit and reconnect one independent tab leaves other PTYs alive', async () => {
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2').mockResolvedValueOnce('pty-3');
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const original = await screen.findByTestId('pty-1');
        fireEvent.click(screen.getByRole('button', { name: 'Duplicate SSH' }));
        await screen.findByTestId('pty-2');
        emit('ssh-pty-exit', { session_id: 'pty-2', reason: 'transport lost' });
        fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }));
        expect(await screen.findByTestId('pty-3')).toBeVisible();
        expect(screen.getByText('SSH: Test #2')).toBeInTheDocument();
        emit('ssh-pty-output', { session_id: 'pty-2', data: 'stale output' });
        emit('ssh-pty-exit', { session_id: 'pty-2', reason: 'stale exit' });
        expect(mockWrite).not.toHaveBeenCalledWith('stale output', expect.anything());
        expect(screen.getByTestId('pty-1')).toBe(original);
        expect(screen.getByTestId('pty-3')).toBeVisible();
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_close_pty', { sessionId: 'pty-1' });
    });

    test('R2: reopening an explorer terminal after closing it does not reuse its logical ID', async () => {
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2');
        const { rerender } = render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        await screen.findByTestId('pty-1');
        fireEvent.click(screen.getByText('SSH: Test').parentElement.querySelector('[title="Close terminal tab"]'));
        mockNavigation.path = 'sftp:Test:/new';
        rerender(<Terminal isOpen={true} onToggle={vi.fn()} />);
        expect(await screen.findByTestId('pty-2')).toBeVisible();
        expect(mockStart.mock.calls[1][1]).toBe('/new');
        emit('ssh-pty-exit', { session_id: 'pty-1', reason: 'stale exit' });
        expect(screen.getByTestId('pty-2')).toBeVisible();
    });

    test('R2: different saved profiles at the same endpoint have different linked shells', async () => {
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2');
        const { rerender } = render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const original = await screen.findByTestId('pty-1');
        mockNavigation.path = 'sftp:Other:/test';
        rerender(<Terminal isOpen={true} onToggle={vi.fn()} />);
        expect(await screen.findByTestId('pty-2')).toBeVisible();
        expect(original).not.toBeVisible();
        expect(mockStart.mock.calls.map(([conn]) => conn.name)).toEqual(['Test', 'Other']);
        mockNavigation.path = 'sftp:Test:/test';
        rerender(<Terminal isOpen={true} onToggle={vi.fn()} />);
        expect(original).toBeVisible();
        expect(mockStart).toHaveBeenCalledTimes(2);
    });

    test('R3: same path in two Explorer tabs selects independent linked PTYs; closing one unlinks it', async () => {
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2');
        let scope = { tabId: 'A', revision: 1, switching: false };
        let tabs = [{ id: 'A', path: mockNavigation.path }, { id: 'B', path: mockNavigation.path }];
        const tree = () => (
            <ExplorerTabsContext.Provider value={{ scope, getScope: () => scope, tabs }}>
                <Terminal isOpen={true} onToggle={vi.fn()} />
            </ExplorerTabsContext.Provider>
        );
        const { rerender } = render(tree());
        const first = await screen.findByTestId('pty-1');
        scope = { tabId: 'B', revision: 2, switching: false };
        rerender(tree());
        const second = await screen.findByTestId('pty-2');
        expect(second).toBeVisible();
        expect(first).not.toBeVisible();
        expect(mockStart.mock.calls.map((args) => args[1])).toEqual(['/test', '/test']);
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]7;file://db/background\x07' });
        expect(mockNavigation.load).not.toHaveBeenCalled();
        tabs = tabs.filter((tab) => tab.id !== 'A');
        rerender(tree());
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_close_pty', { sessionId: 'pty-1' });
        expect(screen.getByTestId('pty-1')).toBe(first);
        expect(screen.getByTestId('pty-2')).toBe(second);
        fireEvent.click(screen.getByText('SSH: Test #1'));
        expect(first).toBeVisible();
        expect(screen.getByRole('button', { name: 'Refresh CWD' })).toBeVisible();
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]7;file://db/unlinked\x07' });
        expect(mockNavigation.load).not.toHaveBeenCalled();
    });

    test('R3.2: Attach transfers binding to an existing shell and Unlink preserves both PTYs', async () => {
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2');
        const scope = { tabId: 'A', revision: 1, switching: false };
        const tabs = [{ id: 'A', path: mockNavigation.path }];
        render(
            <ExplorerTabsContext.Provider value={{ scope, getScope: () => scope, tabs }}>
                <Terminal isOpen={true} onToggle={vi.fn()} />
            </ExplorerTabsContext.Provider>
        );
        const first = await screen.findByTestId('pty-1');
        fireEvent.click(screen.getByRole('button', { name: 'Duplicate SSH' }));
        const second = await screen.findByTestId('pty-2');
        expect(second).toBeVisible();
        const writes = () => mockInvoke.mock.calls.filter(([cmd]) => cmd === 'ssh_write_pty').length;
        const before = writes();
        fireEvent.click(screen.getByRole('button', { name: 'Attach' }));
        expect(screen.getByRole('button', { name: 'Unlink' })).toBeVisible();
        expect(writes()).toBe(before);
        expect(mockStart).toHaveBeenCalledTimes(2);
        expect(screen.getByTestId('pty-1')).toBe(first);
        expect(screen.getByTestId('pty-2')).toBe(second);

        fireEvent.click(screen.getByText('SSH: Test #1'));
        expect(first).toBeVisible();
        expect(screen.getByRole('button', { name: 'Attach' })).toBeEnabled();
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]7;file://db/independent\x07' });
        expect(mockNavigation.load).not.toHaveBeenCalled();

        fireEvent.click(screen.getByText('SSH: Test #2'));
        emit('ssh-pty-output', { session_id: 'pty-2', data: '\x1b]7;file://db/attached\x07' });
        await waitFor(() => expect(mockNavigation.load).toHaveBeenCalledWith(
            'sftp:Test:/attached', expect.objectContaining({ isCurrent: expect.any(Function) })
        ));
        mockNavigation.load.mockClear();
        fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
        emit('ssh-pty-output', { session_id: 'pty-2', data: '\x1b]7;file://db/unlinked\x07' });
        expect(mockNavigation.load).not.toHaveBeenCalled();
        expect(mockStart).toHaveBeenCalledTimes(2);
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_close_pty', expect.anything());
        expect(screen.getByTestId('pty-2')).toBe(second);
        expect(second).toBeVisible();
    });

    test('R3.2: Unlink and reattach revoke an in-flight navigation even with the same owner and PTY', async () => {
        const scope = { tabId: 'A', revision: 1, switching: false };
        const tabs = [{ id: 'A', path: mockNavigation.path }];
        let resolve;
        mockNavigation.load.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
        render(
            <ExplorerTabsContext.Provider value={{ scope, getScope: () => scope, tabs }}>
                <Terminal isOpen={true} onToggle={vi.fn()} />
            </ExplorerTabsContext.Provider>
        );
        const original = await screen.findByTestId('pty-1');
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]7;file://db/old/child\x07' });
        await waitFor(() => expect(mockNavigation.load).toHaveBeenCalledTimes(1));
        const guard = mockNavigation.load.mock.calls[0][1].isCurrent;
        expect(guard()).toBe(true);
        fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
        expect(guard()).toBe(false);
        fireEvent.click(screen.getByRole('button', { name: 'Attach' }));
        expect(guard()).toBe(false);
        await act(async () => resolve(false));
        expect(mockNavigation.load).toHaveBeenCalledTimes(1);
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]7;file://db/fresh\x07' });
        await waitFor(() => expect(mockNavigation.load).toHaveBeenCalledTimes(2));
        expect(mockNavigation.load.mock.calls[1][0]).toBe('sftp:Test:/fresh');
        expect(mockNavigation.load.mock.calls[1][1].isCurrent()).toBe(true);
        expect(screen.getByTestId('pty-1')).toBe(original);
        expect(mockStart).toHaveBeenCalledTimes(1);
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_close_pty', expect.anything());
    });

    test('R3.2: Attach is disabled for another SSH profile and while Explorer is hidden', async () => {
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2');
        const scope = { tabId: 'A', revision: 1, switching: false };
        const tabs = [{ id: 'A', path: mockNavigation.path }];
        const tree = (visible = true) => (
            <ExplorerTabsContext.Provider value={{ scope, getScope: () => scope, tabs }}>
                <Terminal isOpen={true} onToggle={vi.fn()} explorerVisible={visible} />
            </ExplorerTabsContext.Provider>
        );
        const { rerender } = render(tree());
        await screen.findByTestId('pty-1');
        act(() => window.dispatchEvent(new CustomEvent('open-ssh-terminal', { detail: {
            connection: { ...connection, name: 'Other' },
        } })));
        await screen.findByTestId('pty-2');
        expect(screen.getByRole('button', { name: 'Attach' })).toBeDisabled();
        fireEvent.click(screen.getByText('SSH: Test'));
        fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
        expect(screen.getByRole('button', { name: 'Attach' })).toBeEnabled();
        rerender(tree(false));
        expect(screen.getByRole('button', { name: 'Attach' })).toBeDisabled();
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]7;file://db/home-hidden\x07' });
        expect(mockNavigation.load).not.toHaveBeenCalled();
        expect(mockStart).toHaveBeenCalledTimes(2);
    });

    test('R3.1: late non-PTY cd cannot navigate after A to B to A', async () => {
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2');
        let scope = { tabId: 'A', revision: 1, switching: false };
        const tabs = [{ id: 'A', path: mockNavigation.path }, { id: 'B', path: mockNavigation.path }];
        let resolve;
        mockNavigation.execute.mockImplementation((conn, command) => {
            if (command.includes('cd ')) return new Promise((r) => { resolve = r; });
            return Promise.resolve({ exit_code: 0, stdout: '/test' });
        });
        const tree = () => (
            <ExplorerTabsContext.Provider value={{ scope, getScope: () => scope, tabs }}>
                <Terminal isOpen={true} onToggle={vi.fn()} />
            </ExplorerTabsContext.Provider>
        );
        const { rerender } = render(tree());
        await screen.findByTestId('pty-1');
        fireEvent.click(screen.getByRole('button', { name: 'Stop PTY' }));
        const input = screen.getByRole('textbox');
        fireEvent.change(input, { target: { value: 'cd /late' } });
        fireEvent.submit(input.closest('form'));
        await waitFor(() => expect(resolve).toBeTypeOf('function'));
        scope = { tabId: 'B', revision: 2, switching: false };
        rerender(tree());
        await screen.findByTestId('pty-2');
        scope = { tabId: 'A', revision: 3, switching: false };
        rerender(tree());
        await act(async () => resolve({ exit_code: 0, stdout: '/late' }));
        expect(mockNavigation.load).not.toHaveBeenCalled();
        expect(screen.getByText('[SSH] Directory: /late')).toBeInTheDocument();
    });

    test('R3: A to B to A rejects late navigation even when the path and owner match again', async () => {
        mockStart.mockResolvedValueOnce('pty-1').mockResolvedValueOnce('pty-2');
        let scope = { tabId: 'A', revision: 1, switching: false };
        const tabs = [{ id: 'A', path: mockNavigation.path }, { id: 'B', path: mockNavigation.path }];
        let resolve;
        mockNavigation.load.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
        const tree = () => (
            <ExplorerTabsContext.Provider value={{ scope, getScope: () => scope, tabs }}>
                <Terminal isOpen={true} onToggle={vi.fn()} />
            </ExplorerTabsContext.Provider>
        );
        const { rerender } = render(tree());
        const first = await screen.findByTestId('pty-1');
        emit('ssh-pty-output', { session_id: 'pty-1', data: '\x1b]7;file://db/old/child\x07' });
        await waitFor(() => expect(mockNavigation.load).toHaveBeenCalledTimes(1));
        const guard = mockNavigation.load.mock.calls[0][1].isCurrent;
        expect(guard()).toBe(true);
        scope = { tabId: 'B', revision: 2, switching: true };
        rerender(tree());
        expect(guard()).toBe(false);
        expect(mockStart).toHaveBeenCalledTimes(1);
        scope = { ...scope, switching: false };
        rerender(tree());
        await screen.findByTestId('pty-2');
        scope = { tabId: 'A', revision: 3, switching: false };
        rerender(tree());
        expect(first).toBeVisible();
        expect(guard()).toBe(false);
        await act(async () => resolve(false));
        expect(mockNavigation.load).toHaveBeenCalledTimes(1);
        expect(mockNavigation.navigate).not.toHaveBeenCalled();
    });

    test('UR-FINAL-011 Detach waits for ordinary input acknowledgements, not VT replies', async () => {
        const writes = [];
        let finishReply;
        mockInvoke.mockImplementation(async (command, args) => {
            if (command === 'ssh_write_pty' && args.data === 'test input') {
                return new Promise(resolve => writes.push(resolve));
            }
            if (command === 'ssh_write_pty_response') {
                return new Promise(resolve => { finishReply = resolve; });
            }
            if (command === 'ssh_detach_pty') return { epoch: 1, phase: 'detaching', label: 'terminal-pty-1-1' };
            return null;
        });
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const view = await screen.findByTestId('pty-1');
        const detach = screen.getByRole('button', { name: 'Detach to Window' });
        expect(detach).toBeEnabled();
        fireEvent.click(view.querySelector('button'));
        fireEvent.click(view.querySelector('button'));
        expect(writes).toHaveLength(1);
        expect(detach).toBeDisabled();
        fireEvent.click(detach);
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_detach_pty', expect.anything());
        await act(async () => writes[0](null));
        expect(writes).toHaveLength(2);
        expect(detach).toBeDisabled();
        fireEvent.click(view.querySelector('button:last-child'));
        await act(async () => writes[1](null));
        expect(finishReply).toBeTypeOf('function');
        expect(detach).toBeEnabled();
        fireEvent.click(detach);
        await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('ssh_detach_pty', { sessionId: 'pty-1' }));
        await act(async () => finishReply(null));
        expect(mockStart).toHaveBeenCalledTimes(1);
    });

    test('UR-FINAL-011 write failure keeps Detach disabled until explicit Resume', async () => {
        let rejectWrite;
        mockInvoke.mockImplementation(async (command, args) => {
            if (command === 'ssh_write_pty' && args.data === 'test input') {
                return new Promise((_, reject) => { rejectWrite = reject; });
            }
            return null;
        });
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const view = await screen.findByTestId('pty-1');
        const detach = screen.getByRole('button', { name: 'Detach to Window' });
        fireEvent.click(view.querySelector('button'));
        await act(async () => rejectWrite(new Error('queue full')));
        expect(screen.getByRole('alert')).toHaveTextContent('queue full');
        expect(detach).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Resume input' }));
        expect(detach).toBeEnabled();
    });

    test('R4 transfers only the view, blocks main input, and rejects stale ownership events', async () => {
        mockInvoke.mockImplementation(async (command) => {
            if (command === 'ssh_detach_pty') return { epoch: 1, phase: 'detaching', label: 'terminal-pty-1-1' };
            return null;
        });
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const view = await screen.findByTestId('pty-1');
        await waitFor(() => expect(mockRegister).toHaveBeenCalledWith('pty-1', expect.any(Function)));
        fireEvent.click(screen.getByRole('button', { name: 'Detach to Window' }));
        await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('ssh_detach_pty', { sessionId: 'pty-1' }));
        emit('ssh-pty-window', { session_id: 'pty-1', epoch: 2, phase: 'detached', label: 'terminal-pty-1-1' });
        expect(view).not.toBeVisible();
        const focus = await screen.findByRole('button', { name: 'Focus detached window' });
        fireEvent.click(focus);
        expect(mockInvoke).toHaveBeenCalledWith('ssh_focus_detached', { sessionId: 'pty-1' });
        fireEvent.click(view.querySelector('button'));
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_write_pty', expect.anything());
        emit('ssh-pty-window', { session_id: 'pty-1', epoch: 1, phase: 'attached' });
        expect(view).not.toBeVisible();
        emit('ssh-pty-window', { session_id: 'pty-1', epoch: 3, phase: 'attached', label: null });
        await waitFor(() => expect(view).toBeVisible());
        fireEvent.click(view.querySelector('button'));
        await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('ssh_write_pty', {
            sessionId: 'pty-1', ownerEpoch: 3, data: 'test input',
        }));
        expect(mockStart).toHaveBeenCalledTimes(1);
        expect(mockInvoke).not.toHaveBeenCalledWith('ssh_close_pty', expect.anything());
    });

    test('R4 window creation failure restores main input without a new SSH session', async () => {
        mockInvoke.mockImplementation(async (command) => {
            if (command === 'ssh_detach_pty') throw new Error('window creation failed');
            if (command === 'ssh_pty_view_status') return { epoch: 2, phase: 'attached', label: null };
            return null;
        });
        render(<Terminal isOpen={true} onToggle={vi.fn()} />);
        const view = await screen.findByTestId('pty-1');
        fireEvent.click(screen.getByRole('button', { name: 'Detach to Window' }));
        await waitFor(() => expect(showWarning).toHaveBeenCalledWith('Error: window creation failed'));
        await waitFor(() => expect(view).toBeVisible());
        fireEvent.click(view.querySelector('button'));
        await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('ssh_write_pty', {
            sessionId: 'pty-1', ownerEpoch: 2, data: 'test input',
        }));
        expect(mockStart).toHaveBeenCalledTimes(1);
    });
});
