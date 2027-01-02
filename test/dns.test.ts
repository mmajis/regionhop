import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { EC2Client } from '@aws-sdk/client-ec2';
import { Route53Client } from '@aws-sdk/client-route-53';
import { AutoScalingClient } from '@aws-sdk/client-auto-scaling';

const mockHostedZoneId = jest.fn<string | undefined, []>();
jest.mock('../lib/region-config', () => ({
  ...jest.requireActual('../lib/region-config'),
  getVpnPort: () => 51820,
  getVpnSubnetIpv4: () => '10.8.0.0/24',
  getVpnSubnetIpv6: () => 'fd42:42:42::/64',
  getDomain: () => 'Example.com',
  getHostedZoneId: () => mockHostedZoneId(),
  getDnsRecordTtl: () => 30,
  getDeploymentId: () => 'test',
  hasVpnSubnetIpv4: () => true,
  hasVpnSubnetIpv6: () => true,
  isDnsManagementEnabled: () => true,
  getVpnSubdomain: (region: string) => `${region}.regionhop.Example.com`,
}));

// Bundling the Lambda needs esbuild or Docker, so use a placeholder for its code
jest.mock('aws-cdk-lib/aws-lambda-nodejs', () => {
  const lambda = jest.requireActual('aws-cdk-lib/aws-lambda');
  return {
    NodejsFunction: class extends lambda.Function {
      constructor(scope: any, id: string, { entry, ...props }: any) {
        super(scope, id, { ...props, handler: 'index.handler', code: lambda.Code.fromInline('//') });
      }
    },
  };
});

import { handler } from '../lib/dns-updater-lambda';
import { RegionHopComputeStack } from '../lib/regionhop-compute-stack';
import { RegionHopInfrastructureStack } from '../lib/regionhop-infrastructure-stack';

const NAME = 'eu-central-1.regionhop.example.com';

describe('DNS stack resources', () => {
  const synth = (zoneId?: string) => {
    mockHostedZoneId.mockReturnValue(zoneId);
    const app = new cdk.App();
    const env = { account: '111111111111', region: 'eu-central-1' };
    const infrastructureStack = new RegionHopInfrastructureStack(app, 'Infrastructure', { env });
    return Template.fromStack(new RegionHopComputeStack(app, 'Compute', {
      env, infrastructureStack, s3BucketName: 'state-bucket',
    }));
  };
  const statements = (template: Template): any[] =>
    Object.values(template.findResources('AWS::IAM::Policy'))
      .flatMap(policy => policy.Properties.PolicyDocument.Statement);
  const allowing = (template: Template, action: string) =>
    statements(template).filter(s => [s.Action].flat().includes(action));

  test.each([['Z123', 'Z123'], ['/hostedzone/Z123', 'Z123'], [undefined, '*']])(
    'with zone ID %s, only the server\'s own records can be changed', (zoneId, resource) => {
      const template = synth(zoneId);
      const [change, ...others] = allowing(template, 'route53:ChangeResourceRecordSets');
      expect(others).toHaveLength(0);
      expect(JSON.stringify(change.Resource)).toContain(`:route53:::hostedzone/${resource}"`);
      expect(change.Condition).toEqual({
        'ForAllValues:StringEquals': {
          'route53:ChangeResourceRecordSetsNormalizedRecordNames': [NAME],
          'route53:ChangeResourceRecordSetsRecordTypes': ['A', 'AAAA'],
          'route53:ChangeResourceRecordSetsActions': ['UPSERT', 'DELETE'],
        },
      });
      expect(allowing(template, 'route53:ListHostedZonesByName')).toHaveLength(zoneId ? 0 : 1);
    });

  test('terminations reach the Lambda, and the records are removed after the ASG', () => {
    const template = synth('Z123');
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: { 'detail-type': Match.arrayWith(['EC2 Instance Terminate Successful']) },
    });
    const [cleanup] = Object.entries(template.findResources('AWS::CloudFormation::CustomResource'))
      .filter(([id]) => id.startsWith('DnsRecordCleanup'));
    const [asg] = Object.values(template.findResources('AWS::AutoScaling::AutoScalingGroup'));
    expect(asg.DependsOn).toContain(cleanup[0]);
    // A number, not a string: CloudFormation validation warns about the string
    expect(cleanup[1].Properties.ServiceTimeout).toBe(360);
  });
});

describe('DNS updater', () => {
  const aRecord = { Name: `${NAME}.`, Type: 'A', TTL: 30, ResourceRecords: [{ Value: '192.0.2.10' }] };
  const aaaaRecord = { Name: `${NAME}.`, Type: 'AAAA', TTL: 30, ResourceRecords: [{ Value: '2001:db8::10' }] };
  const otherRecord = { Name: 'mail.example.com.', Type: 'A', TTL: 30, ResourceRecords: [{ Value: '192.0.2.99' }] };

  let desiredCapacity: number;
  let calls: string[];
  let changes: any[];
  let changeError: Error | undefined;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    process.env.DOMAIN_NAME = NAME;
    process.env.HOSTED_ZONE_ID = 'Z123';
    process.env.HAS_IPV4_SUBNET = 'true';
    process.env.HAS_IPV6_SUBNET = 'true';
    desiredCapacity = 0;
    calls = [];
    changes = [];
    changeError = undefined;

    const send = async (command: any): Promise<any> => {
      const name = command.constructor.name;
      calls.push(name);
      switch (name) {
        case 'DescribeInstancesCommand':
          return { Reservations: [{ Instances: [{ PublicIpAddress: '192.0.2.10', Ipv6Address: '2001:db8::10' }] }] };
        case 'DescribeAutoScalingGroupsCommand':
          return { AutoScalingGroups: [{ DesiredCapacity: desiredCapacity }] };
        case 'ListResourceRecordSetsCommand':
          return { ResourceRecordSets: [aRecord, aaaaRecord, otherRecord] };
        case 'ChangeResourceRecordSetsCommand':
          if (changeError) throw changeError;
          changes.push(...command.input.ChangeBatch.Changes);
          return {};
        default:
          throw new Error(`Unexpected ${name}`);
      }
    };
    for (const client of [EC2Client, Route53Client, AutoScalingClient]) {
      jest.spyOn(client.prototype as any, 'send').mockImplementation(send);
    }
    fetchMock = jest.fn().mockResolvedValue({ ok: true });
    jest.spyOn(global, 'fetch').mockImplementation(fetchMock);
    jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => { fn(); return 0; }) as any);
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(console, level).mockImplementation(() => {});
    }
  });
  afterEach(() => jest.restoreAllMocks());

  // Auto Scaling sends StatusCode InProgress for both launch and terminate
  const asgEvent = (type: string): any => ({
    'detail-type': type,
    detail: { StatusCode: 'InProgress', AutoScalingGroupName: 'asg', EC2InstanceId: 'i-1' },
  });
  const stackEvent = (RequestType: string): any => ({
    RequestType, ResponseURL: 'https://example.com/secret', StackId: 's', RequestId: 'r',
    LogicalResourceId: 'l', ...(RequestType !== 'Create' && { PhysicalResourceId: 'p' }),
  });
  const deletions = [
    { Action: 'DELETE', ResourceRecordSet: aRecord },
    { Action: 'DELETE', ResourceRecordSet: aaaaRecord },
  ];
  const response = () => JSON.parse(fetchMock.mock.calls[0][1].body);

  test('a launch updates both records', async () => {
    await handler(asgEvent('EC2 Instance Launch Successful'));
    expect(changes.map(c => [c.Action, c.ResourceRecordSet.Type])).toEqual([['UPSERT', 'A'], ['UPSERT', 'AAAA']]);
  });

  test('a stop removes only the server\'s own records', async () => {
    await handler(asgEvent('EC2 Instance Terminate Successful'));
    expect(changes).toEqual(deletions);
    // The order that makes a concurrent launch safe
    expect(calls).toEqual([
      'ListResourceRecordSetsCommand', 'DescribeAutoScalingGroupsCommand', 'ChangeResourceRecordSetsCommand',
    ]);
  });

  test('a spot replacement keeps the records', async () => {
    desiredCapacity = 1;
    await handler(asgEvent('EC2 Instance Terminate Successful'));
    expect(changes).toEqual([]);
  });

  test('a failed removal is thrown so that Lambda retries it', async () => {
    changeError = new Error('denied');
    await expect(handler(asgEvent('EC2 Instance Terminate Successful'))).rejects.toThrow('denied');
  });

  test('a destroy removes the records and tells CloudFormation', async () => {
    await handler(stackEvent('Delete'));
    expect(changes).toEqual(deletions);
    expect(response()).toMatchObject({ Status: 'SUCCESS', PhysicalResourceId: 'p' });
  });

  test('a destroy that cannot remove the records fails', async () => {
    changeError = new Error('denied');
    await handler(stackEvent('Delete'));
    expect(response()).toMatchObject({ Status: 'FAILED', Reason: expect.stringContaining('denied') });
  });

  test.each(['Create', 'Update'])('%s changes nothing', async type => {
    await handler(stackEvent(type));
    expect(calls).toEqual([]);
    expect(response().Status).toBe('SUCCESS');
  });
});
