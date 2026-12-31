import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Runs copies of the server scripts against a temporary directory instead of
// /etc/wireguard, with the system commands they call replaced by stubs.
describe('client scripts', () => {
  let root: string;
  let wgDir: string;

  const run = (script: string, client: string) =>
    spawnSync('bash', [path.join(wgDir, script), client], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(root, 'bin')}:${process.env.PATH}` },
    });
  const read = (file: string) => fs.readFileSync(path.join(wgDir, file), 'utf8');

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'regionhop-'));
    wgDir = path.join(root, 'wireguard');
    fs.mkdirSync(wgDir);
    fs.mkdirSync(path.join(root, 'bin'));

    for (const script of ['add-client.sh', 'remove-client.sh']) {
      const source = fs.readFileSync(path.join(__dirname, '..', 'server-scripts', script), 'utf8');
      fs.writeFileSync(path.join(wgDir, script), source
        .replace(/\/etc\/wireguard/g, wgDir)
        .replace(/\/tmp\/wg0_temp/g, path.join(root, 'wg0_temp')));
    }

    const stubs: Record<string, string> = {
      // Every call yields a new value, so each client gets a distinct key
      wg: `n=$(cat ${root}/n 2>/dev/null || echo 0); echo $((n + 1)) > ${root}/n; echo "key$n="`,
      systemctl: 'exit 0',
      aws: 'exit 0',
      qrencode: 'cat',
    };
    for (const [name, body] of Object.entries(stubs)) {
      fs.writeFileSync(path.join(root, 'bin', name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    }

    fs.writeFileSync(path.join(wgDir, 'env.sh'), [
      'S3_BUCKET=bucket', 'AWS_REGION=eu-central-1', 'VPN_PORT=51820', 'SERVER_ENDPOINT=vpn.example.com',
      'HAS_IPV4_SUBNET=true', 'HAS_IPV6_SUBNET=false',
      'VPN_SUBNET_IPV4=10.8.0.0/24', 'VPN_SUBNET_IPV4_BASE=10.8.0.',
    ].join('\n'));
    fs.writeFileSync(path.join(wgDir, 'server_public_key'), 'serverkey=\n');
    fs.writeFileSync(path.join(wgDir, 'wg0.conf'), '[Interface]\nListenPort = 51820\n');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('adding an existing client fails and changes nothing', () => {
    expect(run('add-client.sh', 'phone').status).toBe(0);
    const config = read('wg0.conf');
    const key = read('clients/phone/client_public_key');

    const again = run('add-client.sh', 'phone');

    expect(again.status).toBe(1);
    expect(again.stderr).toContain('already exists');
    expect(read('wg0.conf')).toBe(config);
    expect(read('clients/phone/client_public_key')).toBe(key);
  });

  test('a removed client has no peer left, and its name can be reused', () => {
    run('add-client.sh', 'laptop');
    run('add-client.sh', 'phone');
    run('add-client.sh', 'phone');
    const phoneKey = read('clients/phone/client_public_key').trim();

    expect(run('remove-client.sh', 'phone').status).toBe(0);

    expect(read('wg0.conf')).not.toContain(phoneKey);
    expect(read('wg0.conf').match(/^\[Peer\]$/gm)).toHaveLength(1);
    expect(run('add-client.sh', 'phone').status).toBe(0);
  });
});
