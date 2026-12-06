import { describe, expect, it } from 'vitest';
import {
  discoverListeningPorts,
  parseBsdNetstatListening,
  parseLinuxListening,
  parseLsofListening,
  type PortCommandRunner,
} from '../src/ports.js';

const SS = [
  'LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*',
  'LISTEN 0      511          0.0.0.0:3000       0.0.0.0:*',
  'LISTEN 0      128             [::]:22            [::]:*',
  'LISTEN 0      511             [::]:3000          [::]:*',
].join('\n');

const LINUX_NETSTAT = [
  'Active Internet connections (only servers)',
  'Proto Recv-Q Send-Q Local Address           Foreign Address         State',
  'tcp        0      0 0.0.0.0:8080            0.0.0.0:*               LISTEN',
  'tcp6       0      0 :::22                   :::*                    LISTEN',
].join('\n');

// Captured as vscode in a macOS 27.2.1 guest (vz-macos PoC) with a node server
// on *:3000 and one on [::1]:4100. ARDAgent (Screen Sharing's per-user agent)
// is the box user's too; sshd, kdc and the VNC port are root's and absent.
const LSOF = [
  'p607',
  'f10',
  'n*:3283',
  'p1007',
  'f12',
  'n*:3000',
  'p1009',
  'f12',
  'n[::1]:4100',
  '',
].join('\n');

// `netstat -an -p tcp` in the same guest at the same moment (trimmed).
const BSD_NETSTAT = [
  'Active Internet connections (including servers)',
  'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)    ',
  'tcp4       0      0  192.168.64.18.22       192.168.64.1.56041     ESTABLISHED',
  'tcp6       0      0  ::1.4100               *.*                    LISTEN     ',
  'tcp46      0      0  *.3000                 *.*                    LISTEN     ',
  'tcp46      0      0  *.3283                 *.*                    LISTEN     ',
  'tcp4       0      0  *.88                   *.*                    LISTEN     ',
  'tcp6       0      0  *.88                   *.*                    LISTEN     ',
  'tcp4       0      0  *.5900                 *.*                    LISTEN     ',
  'tcp4       0      0  *.22                   *.*                    LISTEN     ',
  'tcp4       0      0  192.168.64.18.55968    17.111.103.20.443      ESTABLISHED',
].join('\n');

describe('listening port parsers', () => {
  it('reads ss and Linux netstat rows', () => {
    expect(parseLinuxListening(SS)).toEqual([22, 53, 3000]);
    expect(parseLinuxListening(LINUX_NETSTAT)).toEqual([22, 8080]);
  });

  it('reads lsof -Fn name lines, IPv6 brackets included', () => {
    expect(parseLsofListening(LSOF)).toEqual([3000, 3283, 4100]);
    expect(parseLsofListening('')).toEqual([]);
  });

  it('reads BSD netstat, listeners only', () => {
    expect(parseBsdNetstatListening(BSD_NETSTAT)).toEqual([22, 88, 3000, 3283, 4100, 5900]);
  });
});

function fakeExec(answers: Record<string, { exitCode: number; stdout: string }>): {
  exec: PortCommandRunner;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    exec: async (cmd) => {
      calls.push(cmd);
      return answers[cmd] ?? { exitCode: 127, stdout: '' };
    },
  };
}

describe('discoverListeningPorts', () => {
  it('uses ss on Linux and never lsof', async () => {
    const f = fakeExec({ ss: { exitCode: 0, stdout: SS } });
    expect(await discoverListeningPorts('linux', f.exec)).toEqual([22, 53, 3000]);
    expect(f.calls).toEqual(['ss']);
  });

  it('falls back to netstat -ltn on Linux without ss', async () => {
    const f = fakeExec({ netstat: { exitCode: 0, stdout: LINUX_NETSTAT } });
    expect(await discoverListeningPorts('linux', f.exec)).toEqual([22, 8080]);
    expect(f.calls).toEqual(['ss', 'netstat']);
  });

  it('uses lsof on darwin', async () => {
    const f = fakeExec({ lsof: { exitCode: 0, stdout: LSOF } });
    expect(await discoverListeningPorts('darwin', f.exec)).toEqual([3000, 3283, 4100]);
    expect(f.calls).toEqual(['lsof']);
  });

  it('trusts lsof output on exit 1 (nothing matched, or a process it could not read)', async () => {
    const none = fakeExec({ lsof: { exitCode: 1, stdout: '' } });
    expect(await discoverListeningPorts('darwin', none.exec)).toEqual([]);
    expect(none.calls).toEqual(['lsof']);
    const partial = fakeExec({ lsof: { exitCode: 1, stdout: LSOF } });
    expect(await discoverListeningPorts('darwin', partial.exec)).toEqual([3000, 3283, 4100]);
    expect(partial.calls).toEqual(['lsof']);
  });

  it('falls back to BSD netstat on darwin without lsof', async () => {
    const f = fakeExec({ netstat: { exitCode: 0, stdout: BSD_NETSTAT } });
    expect(await discoverListeningPorts('darwin', f.exec)).toEqual([
      22, 88, 3000, 3283, 4100, 5900,
    ]);
    expect(f.calls).toEqual(['lsof', 'netstat']);
  });
});
