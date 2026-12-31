import { CloudFormationCustomResourceEvent, EventBridgeEvent } from 'aws-lambda';
import { EC2Client, DescribeInstancesCommand } from '@aws-sdk/client-ec2';
import { Route53Client, ChangeResourceRecordSetsCommand, ListHostedZonesByNameCommand, ListResourceRecordSetsCommand, ChangeAction } from '@aws-sdk/client-route-53';
import { AutoScalingClient, DescribeAutoScalingGroupsCommand } from '@aws-sdk/client-auto-scaling';

const ec2Client = new EC2Client({});
const route53Client = new Route53Client({});
const autoscalingClient = new AutoScalingClient({});

type DnsEvent = EventBridgeEvent<string, any> | CloudFormationCustomResourceEvent;

export const handler = async (event: DnsEvent): Promise<void> => {
  if ('RequestType' in event) {
    await handleStackEvent(event);
  } else {
    await handleAutoScalingEvent(event);
  }
};

/**
 * Instance launched: point DNS at it. Instance terminated: remove the records,
 * unless a replacement is on its way. Errors are thrown so that Lambda retries.
 */
async function handleAutoScalingEvent(event: EventBridgeEvent<string, any>): Promise<void> {
  console.log('Received event:', JSON.stringify(event, null, 2));

  const { AutoScalingGroupName: asgName, EC2InstanceId: instanceId } = event.detail;
  const { domainName, hostedZoneId } = getDnsSettings();

  switch (event['detail-type']) {
    case 'EC2 Instance Launch Successful': {
      const ttl = parseInt(process.env.DNS_RECORD_TTL || '30', 10);
      const hasIpv4Subnet = process.env.HAS_IPV4_SUBNET === 'true';
      const hasIpv6Subnet = process.env.HAS_IPV6_SUBNET === 'true';

      // Wait a bit for instance to be fully ready
      await new Promise(resolve => setTimeout(resolve, 10000));

      const addresses = await getInstanceAddresses(instanceId, hasIpv4Subnet, hasIpv6Subnet);
      await updateDnsRecords(domainName, addresses, hostedZoneId, ttl);
      break;
    }
    case 'EC2 Instance Terminate Successful':
      await deleteDnsRecords(domainName, hostedZoneId, async () => {
        const result = await autoscalingClient.send(new DescribeAutoScalingGroupsCommand({
          AutoScalingGroupNames: [asgName],
        }));
        // Keep the records during a spot replacement: resolvers would cache the
        // missing name for longer than the replacement takes.
        return (result.AutoScalingGroups?.[0]?.DesiredCapacity ?? 0) === 0;
      });
      break;
    default:
      console.log(`Nothing to do for ${event['detail-type']}`);
  }
}

/**
 * Custom resource lifecycle: remove the records when the stack is destroyed.
 * CloudFormation waits for the response, so one is sent whatever happens.
 */
async function handleStackEvent(event: CloudFormationCustomResourceEvent): Promise<void> {
  // The event itself is not logged because ResponseURL is a presigned URL
  console.log(`Received stack event: ${event.RequestType}`);

  let status = 'SUCCESS';
  let reason = '';
  try {
    if (event.RequestType === 'Delete') {
      const { domainName, hostedZoneId } = getDnsSettings();
      await deleteDnsRecords(domainName, hostedZoneId);
    }
  } catch (error) {
    console.error('Error removing DNS records:', error);
    status = 'FAILED';
    reason = `Could not remove DNS records: ${error}`;
  }

  const response = await fetch(event.ResponseURL, {
    method: 'PUT',
    // The presigned URL is signed without a content type
    headers: { 'content-type': '' },
    body: JSON.stringify({
      Status: status,
      Reason: reason,
      PhysicalResourceId: 'PhysicalResourceId' in event ? event.PhysicalResourceId : 'dns-record-cleanup',
      StackId: event.StackId,
      RequestId: event.RequestId,
      LogicalResourceId: event.LogicalResourceId,
    }),
  });
  if (!response.ok) {
    throw new Error(`CloudFormation did not accept the response: ${response.status}`);
  }
}

function getDnsSettings(): { domainName: string; hostedZoneId?: string } {
  const domainName = process.env.DOMAIN_NAME;
  if (!domainName) {
    throw new Error('Missing required environment variable DOMAIN_NAME');
  }
  return { domainName, hostedZoneId: process.env.HOSTED_ZONE_ID };
}

interface InstanceAddresses {
  ipv4?: string;
  ipv6?: string;
}

async function getInstanceAddresses(instanceId: string, needsIpv4: boolean, needsIpv6: boolean): Promise<InstanceAddresses> {
  try {
    const command = new DescribeInstancesCommand({
      InstanceIds: [instanceId],
    });

    const result = await ec2Client.send(command);
    const addresses: InstanceAddresses = {};

    if (result.Reservations && result.Reservations.length > 0) {
      const instance = result.Reservations[0].Instances?.[0];

      // Get IPv4 address if needed
      if (needsIpv4) {
        if (instance?.PublicIpAddress) {
          addresses.ipv4 = instance.PublicIpAddress;
          console.log(`Found public IPv4 ${instance.PublicIpAddress} for instance ${instanceId}`);
        } else {
          console.warn(`No public IPv4 found for instance ${instanceId}`);
        }
      }

      // Get IPv6 address if needed
      if (needsIpv6) {
        // Check for IPv6 address
        if (instance?.Ipv6Address) {
          addresses.ipv6 = instance.Ipv6Address;
          console.log(`Found public IPv6 ${instance.Ipv6Address} for instance ${instanceId}`);
        } else if (instance?.NetworkInterfaces) {
          // Check NetworkInterfaces for IPv6 addresses
          for (const ni of instance.NetworkInterfaces) {
            if (ni.Ipv6Addresses && ni.Ipv6Addresses.length > 0) {
              const ipv6 = ni.Ipv6Addresses[0].Ipv6Address;
              if (ipv6) {
                addresses.ipv6 = ipv6;
                console.log(`Found IPv6 ${ipv6} for instance ${instanceId}`);
                break;
              }
            }
          }
        }
        
        if (!addresses.ipv6) {
          console.warn(`No public IPv6 found for instance ${instanceId}`);
        }
      }
    }

    // Ensure we found at least one required address
    if ((needsIpv4 && !addresses.ipv4) && (needsIpv6 && !addresses.ipv6)) {
      throw new Error(`Could not find any required IP addresses for instance: ${instanceId}`);
    }

    return addresses;
  } catch (error) {
    console.error(`Failed to get instance addresses: ${error}`);
    throw error;
  }
}

async function updateDnsRecords(
  domainName: string,
  addresses: InstanceAddresses,
  hostedZoneId?: string,
  ttl: number = 30
): Promise<void> {
  try {
    // Find hosted zone if not provided
    let zoneId = hostedZoneId;
    if (!zoneId) {
      zoneId = await findHostedZoneId(domainName);
    }

    if (!zoneId) {
      throw new Error(`Could not find hosted zone for domain: ${domainName}`);
    }

    const changes: any[] = [];

    // Add A record for IPv4 if available
    if (addresses.ipv4) {
      changes.push({
        Action: ChangeAction.UPSERT,
        ResourceRecordSet: {
          Name: domainName,
          Type: 'A' as const,
          TTL: ttl,
          ResourceRecords: [
            {
              Value: addresses.ipv4,
            },
          ],
        },
      });
      console.log(`Preparing A record: ${domainName} -> ${addresses.ipv4}`);
    }

    // Add AAAA record for IPv6 if available
    if (addresses.ipv6) {
      changes.push({
        Action: ChangeAction.UPSERT,
        ResourceRecordSet: {
          Name: domainName,
          Type: 'AAAA' as const,
          TTL: ttl,
          ResourceRecords: [
            {
              Value: addresses.ipv6,
            },
          ],
        },
      });
      console.log(`Preparing AAAA record: ${domainName} -> ${addresses.ipv6}`);
    }

    if (changes.length === 0) {
      console.warn('No DNS records to update - no valid IP addresses found');
      return;
    }

    // Update DNS records
    const changeParams = {
      HostedZoneId: zoneId,
      ChangeBatch: {
        Changes: changes,
      },
    };

    const command = new ChangeResourceRecordSetsCommand(changeParams);
    const result = await route53Client.send(command);

    console.log(`DNS records updated for ${domainName} (TTL: ${ttl}s):`);
    if (addresses.ipv4) console.log(`  A record: ${addresses.ipv4}`);
    if (addresses.ipv6) console.log(`  AAAA record: ${addresses.ipv6}`);
    console.log(`Change ID: ${result.ChangeInfo?.Id}`);
  } catch (error) {
    console.error(`Failed to update DNS records: ${error}`);
    throw error;
  }
}

/**
 * Delete the VPN server's A and AAAA records. A DELETE only succeeds if it names
 * the current value, so the records are read before shouldDelete is checked: a
 * launch that updates them in between makes the delete fail instead of removing
 * the new server's address.
 */
async function deleteDnsRecords(
  domainName: string,
  hostedZoneId?: string,
  shouldDelete: () => Promise<boolean> = async () => true
): Promise<void> {
  const zoneId = hostedZoneId || await findHostedZoneId(domainName);
  if (!zoneId) {
    console.warn(`No hosted zone found for ${domainName}, so there are no records to remove`);
    return;
  }

  const result = await route53Client.send(new ListResourceRecordSetsCommand({
    HostedZoneId: zoneId,
    StartRecordName: domainName,
    MaxItems: 10,
  }));
  const records = (result.ResourceRecordSets ?? []).filter(record =>
    record.Name === `${domainName.toLowerCase()}.` && (record.Type === 'A' || record.Type === 'AAAA'));

  if (records.length === 0) {
    console.log(`No DNS records to remove for ${domainName}`);
    return;
  }
  if (!await shouldDelete()) {
    console.log(`Keeping DNS records for ${domainName}: a replacement instance is expected`);
    return;
  }

  await route53Client.send(new ChangeResourceRecordSetsCommand({
    HostedZoneId: zoneId,
    ChangeBatch: {
      Changes: records.map(record => ({ Action: ChangeAction.DELETE, ResourceRecordSet: record })),
    },
  }));
  console.log(`Removed DNS records for ${domainName}`);
}

async function findHostedZoneId(domainName: string): Promise<string | undefined> {
  try {
    // Extract the root domain from the subdomain
    const domainParts = domainName.split('.');
    let rootDomain = domainName;

    if (domainParts.length > 2) {
      rootDomain = domainParts.slice(-2).join('.');
    }

    const command = new ListHostedZonesByNameCommand({
      DNSName: rootDomain,
    });

    const result = await route53Client.send(command);

    if (result.HostedZones && result.HostedZones.length > 0) {
      // Find exact match for the root domain
      const zone = result.HostedZones.find(z => z.Name === `${rootDomain}.`);
      return zone?.Id?.replace('/hostedzone/', '');
    }

    return undefined;
  } catch (error) {
    console.error(`Failed to find hosted zone: ${error}`);
    throw error;
  }
}
