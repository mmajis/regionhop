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
      // genkey yields a new value every time, so each client gets a distinct key.
      // pubkey always gives the same result for the same key, and fails without one.
      wg: `if [ "$1" = pubkey ]; then read -r key && echo "pub-$key"; exit; fi
        n=$(cat ${root}/n 2>/dev/null || echo 0); echo $((n + 1)) > ${root}/n; echo "key$n="`,
      systemctl: 'exit 0',
      // Logs its arguments, and fails calls matching the pattern in fail-aws
      aws: `echo "$*" >> ${root}/aws.log; ! { [ -f ${root}/fail-aws ] && echo "$*" | grep -qf ${root}/fail-aws; }`,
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

  const failAws = (pattern: string) => fs.writeFileSync(path.join(root, 'fail-aws'), pattern);
  const fixAws = () => fs.rmSync(path.join(root, 'fail-aws'));

  test('adding a client is undone if the backup fails', () => {
    run('add-client.sh', 'laptop');
    const config = read('wg0.conf');
    failAws('s3 sync');

    const result = run('add-client.sh', 'phone');

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('successfully');
    expect(read('wg0.conf')).toBe(config);
    expect(fs.readdirSync(path.join(wgDir, 'clients'))).toEqual(['laptop']);
    fixAws();
    expect(run('add-client.sh', 'phone').status).toBe(0);
    expect(fs.existsSync(path.join(wgDir, 'wg0.conf.tmp'))).toBe(false);
  });

  test.each(['s3 sync', 's3 rm'])('removing a client fails and can be retried if "%s" fails', (command) => {
    run('add-client.sh', 'phone');
    const key = read('clients/phone/client_public_key').trim();
    failAws(command);

    const result = run('remove-client.sh', 'phone');

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('successfully');
    expect(result.stderr).toContain('Run it again');
    // Access on the running server is revoked regardless
    expect(read('wg0.conf')).not.toContain(key);
    fixAws();
    expect(run('remove-client.sh', 'phone').status).toBe(0);
    expect(fs.existsSync(path.join(wgDir, 'clients/phone'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'aws.log'), 'utf8'))
      .toContain('s3 rm s3://bucket/wireguard-config/clients/phone/ --recursive');
  });

  test.each([
    ['public key file', ['client_public_key']],
    ['key files', ['client_public_key', 'client_private_key']],
  ])('a client is still revoked if its %s went missing', (_what, files) => {
    run('add-client.sh', 'laptop');
    run('add-client.sh', 'phone');
    const key = read('clients/phone/client_public_key').trim();
    files.forEach(file => fs.rmSync(path.join(wgDir, 'clients/phone', file)));

    expect(run('remove-client.sh', 'phone').status).toBe(0);

    expect(read('wg0.conf')).not.toContain(key);
    expect(read('wg0.conf')).toContain(read('clients/laptop/client_public_key').trim());
  });

  test('removal fails and changes nothing if no key can be found', () => {
    run('add-client.sh', 'phone');
    const config = read('wg0.conf');
    fs.readdirSync(path.join(wgDir, 'clients/phone')).forEach(file => fs.rmSync(path.join(wgDir, 'clients/phone', file)));
    fs.rmSync(path.join(root, 'aws.log'));

    const result = run('remove-client.sh', 'phone');

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('successfully');
    expect(result.stderr).toContain('No keys found');
    expect(read('wg0.conf')).toBe(config);
    expect(fs.existsSync(path.join(wgDir, 'clients/phone'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'aws.log'))).toBe(false);
  });

  const badNames = ['..', '.', '../../wireguard', 'a/b', '-rf', 'a b', 'a;id', '$(id)', 'a\nb', '*'];

  test.each(badNames)('scripts and hop.sh reject the name %j', (name) => {
    fs.mkdirSync(path.join(wgDir, 'clients'));
    const config = read('wg0.conf');
    for (const script of ['add-client.sh', 'remove-client.sh']) {
      const result = run(script, name);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Invalid client name');
    }
    expect(read('wg0.conf')).toBe(config);
    expect(fs.existsSync(path.join(root, 'aws.log'))).toBe(false);
    expect(validateInHop(name)).toBe(1);
  });

  test.each(['phone', 'My-iPhone_15.2', 'user+laptop@example.com'])('the name %s is accepted', (name) => {
    expect(validateInHop(name)).toBe(0);
    expect(run('add-client.sh', name).status).toBe(0);
    expect(run('remove-client.sh', name).status).toBe(0);
  });

  const validateInHop = (name: string) => spawnSync('bash', [
    '-c', 'source scripts/region-helpers.sh; validate_client_name "$1"', 'bash', name,
  ], { cwd: path.join(__dirname, '..') }).status;
});
