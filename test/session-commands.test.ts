import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Runs the real helpers against a stand-in for `aws` that treats the command the way
// Session Manager does: split into words without a shell, stdout and stderr merged and
// surrounded by the plugin's messages, exit code always 0, and no session if stdin is
// at end-of-file.
describe('run_on_server', () => {
  let root: string;

  const run = (script: string) =>
    spawnSync('bash', ['-c', `set -e; source scripts/region-helpers.sh; ${script}`], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, PATH: `${path.join(root, 'bin')}:${process.env.PATH}` },
    });
  const stub = (name: string, body: string) =>
    fs.writeFileSync(path.join(root, 'bin', name), body, { mode: 0o755 });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'regionhop-'));
    fs.mkdirSync(path.join(root, 'bin'));
    stub('sudo', '#!/bin/bash\nexec "$@"\n');
    stub('session-manager-plugin', '#!/bin/bash\n');
    stub('aws', `#!/usr/bin/env python3
import json, select, shlex, subprocess, sys
args = sys.argv[1:]
if args[:2] == ['ec2', 'describe-instances']:
    print('i-0123456789abcdef0')
    sys.exit()
assert args[:2] == ['ssm', 'start-session'], args
assert args[args.index('--target') + 1] == 'i-0123456789abcdef0'
print('\\nStarting session with SessionId: test-0123')
if select.select([sys.stdin], [], [], 0)[0]:
    print('Cannot perform start session: EOF')
    sys.exit()
command = json.loads(args[args.index('--parameters') + 1])['command'][0]
sys.stdout.flush()
subprocess.run(shlex.split(command), stdin=subprocess.DEVNULL, stderr=subprocess.STDOUT)
print('\\n\\nExiting session with sessionId: test-0123.\\n')
`);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('passes output through unchanged and keeps stderr separate', () => {
    const file = path.join(root, 'client.conf');
    const content = '[Interface]\nREGIONHOP_EXIT:7\n\n\u2588\u2580 \u001b[40m\n\n';
    fs.writeFileSync(file, content);
    const result = run(`run_on_server eu-central-1 bash -c 'cat "$1"; echo oops >&2' _ ${file}`);
    expect(result.stdout).toBe(content);
    expect(result.stderr).toBe('oops\n');
    expect(result.status).toBe(0);
  });

  test('returns the exit code of the command', () => {
    expect(run('run_on_server eu-central-1 bash -c "exit 3"').status).toBe(3);
  });

  test('passes arguments literally instead of letting the server interpret them', () => {
    const args = ['two words', "it's", '$(id)', '; echo injected', '"', '*'];
    const quoted = args.map(a => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
    expect(run(`run_on_server eu-central-1 printf '%s\\n' ${quoted}`).stdout).toBe(args.join('\n') + '\n');
  });

  test('leaves the input of the calling loop alone', () => {
    const result = run(`printf 'a\\nb\\nc\\n' | while read -r c; do run_on_server eu-central-1 echo "$c"; done`);
    expect(result.stdout).toBe('a\nb\nc\n');
  });

  test('returns 255 when the session does not run the command', () => {
    stub('aws', '#!/bin/bash\n[ "$1" = ec2 ] && echo i-0123456789abcdef0 && exit\necho TargetNotConnected >&2\nexit 254\n');
    const result = run('run_on_server eu-central-1 true');
    expect(result.status).toBe(255);
    expect(result.stderr).toContain('TargetNotConnected');
  });

  test('returns 255 when no server is running', () => {
    stub('aws', '#!/bin/bash\necho None\n');
    const result = run('run_on_server eu-central-1 true');
    expect(result.status).toBe(255);
    expect(result.stderr).toContain('No running VPN server');
  });

  test('client configs are saved readable only by the current user', () => {
    const work = path.join(root, 'work');
    const dir = path.join(work, 'client-configs');
    const mode = (file: string) => (fs.statSync(file).mode & 0o777).toString(8);
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(path.join(root, 'remote.conf'), 'PrivateKey = secret\n');
    fs.writeFileSync(path.join(dir, 'old.conf'), 'old');
    fs.chmodSync(path.join(dir, 'old.conf'), 0o644);

    const result = run(`umask 022; cd ${work}; prepare_client_config_dir
      for name in old new; do
        download_client_file eu-central-1 ${root}/remote.conf client-configs/$name.conf
      done
      download_client_file eu-central-1 ${root}/missing client-configs/missing.conf`);

    expect(result.status).toBe(1);
    expect(mode(dir)).toBe('700');
    for (const name of ['old', 'new']) {
      expect(mode(path.join(dir, `${name}.conf`))).toBe('600');
      expect(fs.readFileSync(path.join(dir, `${name}.conf`), 'utf8')).toBe('PrivateKey = secret\n');
    }
  });
});
