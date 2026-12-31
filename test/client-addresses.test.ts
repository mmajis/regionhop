import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const IPV4 = ['HAS_IPV4_SUBNET=true', 'VPN_SUBNET_IPV4=10.8.0.0/24', 'VPN_SUBNET_IPV4_BASE=10.8.0.'];
const IPV6 = ['HAS_IPV6_SUBNET=true', 'VPN_SUBNET_IPV6=fd42:42:42::/64'];

// Runs a copy of add-client.sh against a temporary directory instead of
// /etc/wireguard, with the system commands it calls replaced by stubs.
describe('client address allocation', () => {
  let root: string;
  let config: string;

  const setup = (env: string[], peers: string[] = []) => {
    fs.writeFileSync(path.join(root, 'env.sh'), env.join('\n'));
    fs.writeFileSync(config, '[Interface]\nAddress = 10.8.0.1/24, fd42:42:42::1/64\n' +
      peers.map((ips, i) => `\n[Peer]\nPublicKey = old${i}=\nAllowedIPs = ${ips}\n`).join(''));
  };
  const addClient = (name: string) => {
    const result = spawnSync('bash', [path.join(root, 'add-client.sh'), name], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(root, 'bin')}:${process.env.PATH}` },
    });
    expect(result.status).toBe(0);
  };
  const peerIps = () => [...fs.readFileSync(config, 'utf8').matchAll(/^AllowedIPs = (.*)$/gm)].map(m => m[1]);

  const clientConfig = (name: string) => Object.fromEntries(
    [...fs.readFileSync(path.join(root, 'clients', name, `${name}.conf`), 'utf8').matchAll(/^(\w+) = (.*)$/gm)]
      .map(m => [m[1], m[2]]));

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'regionhop-'));
    config = path.join(root, 'wg0.conf');
    const source = fs.readFileSync(path.join(__dirname, '..', 'server-scripts', 'add-client.sh'), 'utf8');
    fs.writeFileSync(path.join(root, 'add-client.sh'), source.replace(/\/etc\/wireguard/g, root));
    fs.writeFileSync(path.join(root, 'server_public_key'), 'serverkey=\n');
    fs.mkdirSync(path.join(root, 'bin'));
    for (const command of ['wg', 'systemctl', 'aws', 'qrencode']) {
      fs.writeFileSync(path.join(root, 'bin', command), '#!/bin/bash\necho stub\n', { mode: 0o755 });
    }
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test.each([
    ['dual-stack', [...IPV4, ...IPV6], (n: number) => `10.8.0.${n}/32,fd42:42:42::${n}/128`],
    ['IPv4-only', IPV4, (n: number) => `10.8.0.${n}/32`],
    ['IPv6-only', IPV6, (n: number) => `fd42:42:42::${n}/128`],
  ])('%s clients get distinct addresses', (_mode, env, ips) => {
    setup(env);
    ['a', 'b', 'c'].forEach(addClient);
    expect(peerIps()).toEqual([ips(2), ips(3), ips(4)]);
  });

  test('IPv4-only clients send IPv6 into the VPN, where the server drops it', () => {
    setup(IPV4);
    addClient('a');
    expect(clientConfig('a')).toMatchObject({
      Address: '10.8.0.2/24,fd52:6567:686f::2/64',
      DNS: '1.1.1.1, 8.8.8.8',
      AllowedIPs: '0.0.0.0/0, ::/0',
    });
    // The server accepts only the client's IPv4 address
    expect(peerIps()).toEqual(['10.8.0.2/32']);
  });

  test('dual-stack clients use their assigned addresses for both protocols', () => {
    setup([...IPV4, ...IPV6]);
    addClient('a');
    expect(clientConfig('a')).toMatchObject({
      Address: '10.8.0.2/24,fd42:42:42::2/64',
      DNS: '1.1.1.1, 8.8.8.8, 2606:4700:4700::1111, 2606:4700:4700::1001',
      AllowedIPs: '0.0.0.0/0, ::/0',
    });
  });

  test('a freed address is reused, and similar addresses are not confused', () => {
    // .2 and .4 are free; .20 and .23 must not count as .2
    const used = ['10.8.0.3/32, fd42:42:42::3/128', '10.8.0.20/32,fd42:42:42::20/128', '10.8.0.23/32,fd42:42:42::23/128'];
    setup([...IPV4, ...IPV6], used);
    ['a', 'b'].forEach(addClient);
    expect(peerIps().slice(used.length)).toEqual([
      '10.8.0.2/32,fd42:42:42::2/128',
      '10.8.0.4/32,fd42:42:42::4/128',
    ]);
  });

  test('clients added after switching to dual-stack avoid addresses already in use', () => {
    setup([...IPV4, ...IPV6], ['10.8.0.2/32', '10.8.0.3/32']);
    addClient('a');
    expect(peerIps().pop()).toBe('10.8.0.4/32,fd42:42:42::2/128');
  });
});
