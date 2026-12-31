import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';

// config.json is gitignored, so supply the settings the stacks need here.
// DNS is off because bundling the DNS updater Lambda needs esbuild or Docker.
jest.mock('../lib/region-config', () => ({
  ...jest.requireActual('../lib/region-config'),
  getVpnPort: () => 51820,
  getVpnSubnetIpv4: () => '10.8.0.0/24',
  getVpnSubnetIpv6: () => 'fd42:42:42::/64',
  hasVpnSubnetIpv4: () => true,
  hasVpnSubnetIpv6: () => true,
  getDeploymentId: () => 'test',
  isDnsManagementEnabled: () => false,
}));

import { RegionHopComputeStack } from '../lib/regionhop-compute-stack';
import { RegionHopInfrastructureStack } from '../lib/regionhop-infrastructure-stack';
import { RegionHopPersistenceStack } from '../lib/regionhop-persistence-stack';

const env = { account: '111111111111', region: 'eu-central-1' };

describe('Instance role hardening', () => {
  let persistence: Template;
  let infrastructure: Template;
  let compute: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const persistenceStack = new RegionHopPersistenceStack(app, 'Persistence', { env });
    const infrastructureStack = new RegionHopInfrastructureStack(app, 'Infrastructure', { env });
    const computeStack = new RegionHopComputeStack(app, 'Compute', {
      env,
      infrastructureStack,
      s3BucketName: 'state-bucket',
    });
    persistence = Template.fromStack(persistenceStack);
    infrastructure = Template.fromStack(infrastructureStack);
    compute = Template.fromStack(computeStack);
  });

  test('IMDSv2 is required with a hop limit of 1', () => {
    compute.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: {
        MetadataOptions: { HttpTokens: 'required', HttpPutResponseHopLimit: 1, HttpProtocolIpv6: 'disabled' },
      },
    });
  });

  test('the server disk is encrypted', () => {
    compute.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: {
        BlockDeviceMappings: [{ DeviceName: '/dev/sda1', Ebs: { Encrypted: true, VolumeSize: 8, VolumeType: 'gp3' } }],
      },
    });
  });

  test('the metadata address is denied before VPN forwarding is allowed', () => {
    const [template] = Object.values(compute.findResources('AWS::EC2::LaunchTemplate'));
    const userData = JSON.stringify(template.Properties.LaunchTemplateData.UserData);
    const allow = userData.indexOf('ufw route allow in on wg0');
    expect(allow).toBeGreaterThan(-1);
    const deny = userData.indexOf('ufw route deny in on wg0 to 169.254.0.0/16');
    expect(deny).toBeGreaterThan(-1);
    expect(deny).toBeLessThan(allow);
  });

  test('the instance can write WireGuard state but not server scripts', () => {
    const [policy] = Object.values(persistence.findResources('AWS::IAM::ManagedPolicy'));
    const statements: any[] = policy.Properties.PolicyDocument.Statement;
    const writes = statements.filter(s => [s.Action].flat().some((a: string) => /Put|Delete|\*/.test(a)));
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(writes[0].Resource)).toContain('/wireguard-config/*');
    persistence.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([Match.objectLike({
          Action: 's3:GetObject',
          Resource: { 'Fn::Join': ['', Match.arrayWith(['/server-scripts/*'])] },
        })]),
      },
    });
  });

  test('WireGuard is the only port open to the internet', () => {
    const [group] = Object.values(infrastructure.findResources('AWS::EC2::SecurityGroup'));
    const ports = group.Properties.SecurityGroupIngress.map((r: any) => `${r.IpProtocol}/${r.FromPort}-${r.ToPort}`);
    expect(ports).toEqual(['udp/51820-51820', 'udp/51820-51820']);
    infrastructure.resourceCountIs('AWS::EC2::SecurityGroupIngress', 0);
  });

  test('servers have no SSH key and do not open the SSH port', () => {
    const [template] = Object.values(compute.findResources('AWS::EC2::LaunchTemplate'));
    expect(template.Properties.LaunchTemplateData.KeyName).toBeUndefined();
    const userData = JSON.stringify(template.Properties.LaunchTemplateData.UserData);
    expect(userData).not.toContain('ufw allow 22');
    expect(userData).toContain('snap start --enable amazon-ssm-agent');
  });

  test('the server role gets only the permissions Session Manager needs', () => {
    const [role] = Object.values(infrastructure.findResources('AWS::IAM::Role'));
    expect(JSON.stringify(role.Properties.ManagedPolicyArns)).not.toContain('AmazonSSM');
    const [policy] = Object.values(infrastructure.findResources('AWS::IAM::Policy'));
    expect(policy.Properties.PolicyDocument.Statement).toEqual([expect.objectContaining({
      Action: [
        'ssm:UpdateInstanceInformation',
        'ssmmessages:CreateControlChannel',
        'ssmmessages:CreateDataChannel',
        'ssmmessages:OpenControlChannel',
        'ssmmessages:OpenDataChannel',
      ],
    })]);
  });

  // Dropping an export that a deployed compute stack still imports fails the deployment
  test('the key pair name stays exported for stacks deployed before Session Manager', () => {
    const exports = Object.values(infrastructure.toJSON().Outputs).map((o: any) => JSON.stringify(o));
    expect(exports.filter(o => /"Ref":"SSHKeyPair.*ExportsOutputRefSSHKeyPair/.test(o))).toHaveLength(1);
  });
});
