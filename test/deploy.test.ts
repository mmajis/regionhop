import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Runs the real hop.sh with stand-ins for the tools that install, build and deploy.
// The stand-in for `npx cdk deploy` fails for the regions listed in FAIL_REGIONS.
describe('hop.sh deploy', () => {
  let bin: string;

  const deploy = (regions: string, failRegions = '') =>
    spawnSync('bash', ['hop.sh', 'deploy', '--regions', regions], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAIL_REGIONS: failRegions },
    });

  beforeEach(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'regionhop-'));
    for (const name of ['npm', 'aws', 'jq', 'session-manager-plugin', 'sleep']) {
      fs.writeFileSync(path.join(bin, name), '#!/bin/bash\n', { mode: 0o755 });
    }
    fs.writeFileSync(
      path.join(bin, 'npx'),
      '#!/bin/bash\n[[ " $FAIL_REGIONS " != *" $REGIONHOP_REGION "* ]]\n',
      { mode: 0o755 },
    );
  });

  afterEach(() => fs.rmSync(bin, { recursive: true, force: true }));

  test('reports success when every region deploys', () => {
    const result = deploy('eu-central-1,us-east-1');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('All regions deployed successfully!');
    expect(result.stdout).toContain('deployment completed!');
  });

  test.each([
    ['the only region', 'eu-central-1', '0 out of 1'],
    ['one of two regions', 'eu-central-1,us-east-1', '1 out of 2'],
  ])('fails without a success message when %s fails', (_, regions, count) => {
    const result = deploy(regions, 'eu-central-1');
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(1);
    expect(output).toContain(`${count} regions deployed successfully`);
    expect(output).toContain('Deployment failed in: eu-central-1');
    expect(output).not.toContain('deployment completed!');
    expect(output).not.toContain('All regions deployed');
  });
});
