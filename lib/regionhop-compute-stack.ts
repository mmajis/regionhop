import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { RegionHopInfrastructureStack } from './regionhop-infrastructure-stack';
import { getVpnSubnetIpv4, getVpnSubnetIpv6, hasVpnSubnetIpv4, hasVpnSubnetIpv6, getVpnPort, getDomain, getHostedZoneId, getDnsRecordTtl, getVpnSubdomain, isDnsManagementEnabled } from './region-config';

export interface RegionHopComputeStackProps extends cdk.StackProps {
  infrastructureStack: RegionHopInfrastructureStack;
  s3BucketName: string;
}

export class RegionHopComputeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: RegionHopComputeStackProps) {
    super(scope, id, props);

    const { infrastructureStack, s3BucketName } = props;

    // Get the target region from the stack's environment
    const targetRegion = this.region;

    // Use Ubuntu 24.04 LTS AMI (works across all regions)
    const ubuntuAmi = ec2.MachineImage.fromSsmParameter(
      '/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id',
      {
        os: ec2.OperatingSystemType.LINUX,
      }
    );

    // Get VPN configuration from region config
    const vpnSubnetIpv4 = getVpnSubnetIpv4();
    const vpnSubnetIpv6 = getVpnSubnetIpv6();
    const hasIpv4 = hasVpnSubnetIpv4();
    const hasIpv6 = hasVpnSubnetIpv6();
    const vpnPort = getVpnPort();
    
    // Calculate IPv4 addresses if IPv4 subnet is configured
    let vpnServerIpv4: string | undefined;
    let vpnSubnetIpv4Base: string | undefined;
    if (hasIpv4 && vpnSubnetIpv4) {
      vpnServerIpv4 = vpnSubnetIpv4.replace('/24', '').replace(/\d+$/, '1'); // 10.8.0.1
      vpnSubnetIpv4Base = vpnSubnetIpv4.replace('/24', '').replace(/\.\d+$/, '.'); // 10.8.0.
    }
    
    // Calculate IPv6 addresses if IPv6 subnet is configured
    let vpnServerIpv6: string | undefined;
    if (hasIpv6 && vpnSubnetIpv6) {
      // For IPv6, use ::1 as the server address within the subnet
      vpnServerIpv6 = vpnSubnetIpv6.replace('/64', '1'); // fd42:42:42::1
    }

    // Deploy server scripts to S3 bucket
    const s3Bucket = s3.Bucket.fromBucketName(this, 'StateBackupBucket', s3BucketName);

    const scriptDeployment = new s3deploy.BucketDeployment(this, 'ServerScriptsDeployment', {
      sources: [s3deploy.Source.asset('./server-scripts')],
      destinationBucket: s3Bucket,
      destinationKeyPrefix: 'server-scripts/',
      prune: true, // Remove files not present in source
      retainOnDelete: false, // Clean up on stack deletion
    });

    // Build the user data commands array
    const commands: string[] = [
      '#!/bin/bash',
      'set -e',
      '',
      '# Update system packages',
      'apt-get update -y',
      'apt-get upgrade -y',
      '',
      '# Install required packages',
      'apt-get install -y wireguard-tools ufw curl qrencode iproute2 unattended-upgrades',
      'snap install aws-cli --classic',
      'aws configure set use_dualstack_endpoint true',
      '',
      '# Administration goes through Session Manager, so sshd is not needed',
      'systemctl disable --now ssh.socket ssh.service || true',
      '# The Ubuntu AMI ships with the SSM Agent; install it only if that changes',
      'snap list amazon-ssm-agent >/dev/null 2>&1 || snap install amazon-ssm-agent --classic',
      // The agent uses IPv4-only endpoints by default, which a server without IPv4 can't reach
      ...(hasIpv4 ? [] : [
        'snap refresh amazon-ssm-agent || true',
        'mkdir -p /etc/amazon/ssm',
        'echo \'{"Agent":{"UseDualStackEndpoint":true}}\' > /etc/amazon/ssm/amazon-ssm-agent.json',
        'snap restart amazon-ssm-agent',
      ]),
      'snap start --enable amazon-ssm-agent',
      '',
      '# Preconfigure debconf to enable auto updates',
      'echo unattended-upgrades unattended-upgrades/enable_auto_updates boolean true | sudo debconf-set-selections',

      '# Run reconfigure non-interactively',
      'sudo dpkg-reconfigure -f noninteractive unattended-upgrades',
      '',
      '# Set APT periodic settings (daily update and upgrade)',
      'sudo tee /etc/apt/apt.conf.d/20auto-upgrades > /dev/null <<EOF',
      'APT::Periodic::Update-Package-Lists "1";',
      'APT::Periodic::Unattended-Upgrade "1";',
      'APT::Periodic::AutocleanInterval "7";',
      'EOF',
      '',
      '# Enable auto reboot with scheduled reboot time',
      'sudo tee -a /etc/apt/apt.conf.d/50unattended-upgrades > /dev/null <<EOF',
      'Unattended-Upgrade::Automatic-Reboot "true";',
      'Unattended-Upgrade::Automatic-Reboot-Time "02:30";',
      'Unattended-Upgrade::Remove-Unused-Dependencies "true";',
      'EOF',
      '',
      '# Check for existing WireGuard configuration in S3 bucket',
      `S3_BUCKET="${s3BucketName}"`,
      `AWS_REGION="${targetRegion}"`,
      'WIREGUARD_CONFIG_EXISTS=false',
      '',
      '# Function to check if S3 objects exist',
      'check_s3_config() {',
      '    aws s3api head-object --bucket "$S3_BUCKET" --key "wireguard-config/server_private_key" --region "$AWS_REGION" >/dev/null 2>&1 && \\',
      '    aws s3api head-object --bucket "$S3_BUCKET" --key "wireguard-config/server_public_key" --region "$AWS_REGION" >/dev/null 2>&1 && \\',
      '    aws s3api head-object --bucket "$S3_BUCKET" --key "wireguard-config/wg0.conf" --region "$AWS_REGION" >/dev/null 2>&1',
      '}',
      '',
      '# Check if WireGuard configuration exists in S3',
      'echo "Checking for existing WireGuard configuration in S3 bucket: $S3_BUCKET"',
      'if check_s3_config; then',
      '    echo "Existing WireGuard configuration found in S3. Restoring from backup..."',
      '    WIREGUARD_CONFIG_EXISTS=true',
      '    ',
      '    # Create wireguard directory if it doesn\'t exist',
      '    mkdir -p /etc/wireguard',
      '    ',
      '    # Restore WireGuard configuration from S3 (only /etc/wireguard files)',
      '    # Scripts are never restored from here: this prefix is writable by the instance,',
      '    # so they always come from the read-only server-scripts/ prefix below',
      '    aws s3 sync "s3://$S3_BUCKET/wireguard-config/" /etc/wireguard --exclude "*.sh" --region "$AWS_REGION"',
      '    ',
      '    # Ensure proper permissions on private key',
      '    chmod 600 /etc/wireguard/server_private_key 2>/dev/null || true',
      '    chmod 600 /etc/wireguard/client_private_key 2>/dev/null || true',
      '    find /etc/wireguard/clients -name "client_private_key" -exec chmod 600 {} \\; 2>/dev/null || true',
      '    ',
      '    echo "WireGuard configuration restored successfully from S3"',
      'else',
      '    echo "No existing WireGuard configuration found in S3. Will create new configuration."',
      'fi',
      '',
      '# Configure UFW firewall',
      'ufw --force reset',
      'ufw default deny incoming',
      'ufw default allow outgoing',
      `ufw allow ${vpnPort}/udp`,
      '# Link-local AWS services are for the server itself, not for forwarded traffic.',
      '# Must come before the allow rule below: ufw uses the first match.',
      'ufw route deny in on wg0 to 169.254.0.0/16',
      'ufw route allow in on wg0 out on ens5',
      'ufw --force enable',
      '',
      '# Enable IP forwarding',
      'echo "net.ipv4.ip_forward=1" >> /etc/sysctl.conf',
      'echo "net.ipv6.conf.all.forwarding=1" >> /etc/sysctl.conf',
      'sysctl -p',
      '',
      '# Only create new WireGuard configuration if it doesn\'t exist in S3',
      'if [ "$WIREGUARD_CONFIG_EXISTS" = "false" ]; then',
      '    echo "Creating new WireGuard server configuration..."',
      '    ',
      '    # Generate WireGuard server keys',
      '    cd /etc/wireguard',
      '    wg genkey | tee server_private_key | wg pubkey > server_public_key',
      '    chmod 600 server_private_key',
      '    ',
      '    # Get server addresses using IMDSv2',
      '    TOKEN=$(curl -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 21600" -s)',
      '    # Try to get IPv6 address (primary for external endpoint)',
      '    SERVER_IPV6=$(curl -H "X-aws-ec2-metadata-token: $TOKEN" -s http://169.254.169.254/latest/meta-data/ipv6 2>/dev/null || echo "")',
      '    # Get private IPv4 for internal operations',
      '    SERVER_PRIVATE_IP=$(curl -H "X-aws-ec2-metadata-token: $TOKEN" -s http://169.254.169.254/latest/meta-data/local-ipv4)',
      '    ',
      '    # Log the addresses for debugging',
      '    echo "Server IPv6: $SERVER_IPV6" >> /var/log/wireguard-setup.log',
      '    echo "Server Private IPv4: $SERVER_PRIVATE_IP" >> /var/log/wireguard-setup.log',
      '    ',
      '    # Create WireGuard server configuration',
      '    printf "[Interface]\\n" > /etc/wireguard/wg0.conf',
      '    printf "PrivateKey = \$(cat server_private_key)\\n" >> /etc/wireguard/wg0.conf'
    ];

    // Build the Address line with IPv4 and/or IPv6 addresses
    const addresses: string[] = [];
    if (hasIpv4 && vpnServerIpv4) {
      addresses.push(`${vpnServerIpv4}/24`);
    }
    if (hasIpv6 && vpnServerIpv6) {
      addresses.push(`${vpnServerIpv6}/64`);
    }
    
    // Add single Address line with comma-separated addresses
    if (addresses.length > 0) {
      commands.push(`    printf "Address = ${addresses.join(', ')}\\n" >> /etc/wireguard/wg0.conf`);
    }

    // Continue with common WireGuard configuration
    commands.push(
      `    printf "ListenPort = ${vpnPort}\\n" >> /etc/wireguard/wg0.conf`
    );

    // Add IPv4 firewall rules if enabled
    if (hasIpv4) {
      commands.push(
        '    printf "PostUp = iptables -A FORWARD -i wg0 -j ACCEPT; iptables -t nat -A POSTROUTING -o ens5 -j MASQUERADE\\n" >> /etc/wireguard/wg0.conf',
        '    printf "PostDown = iptables -D FORWARD -i wg0 -j ACCEPT; iptables -t nat -D POSTROUTING -o ens5 -j MASQUERADE\\n" >> /etc/wireguard/wg0.conf'
      );
    }

    // Add IPv6 firewall rules if enabled
    if (hasIpv6) {
      commands.push(
        '    printf "PostUp = ip6tables -A FORWARD -i wg0 -j ACCEPT; ip6tables -t nat -A POSTROUTING -o ens5 -j MASQUERADE\\n" >> /etc/wireguard/wg0.conf',
        '    printf "PostDown = ip6tables -D FORWARD -i wg0 -j ACCEPT; ip6tables -t nat -D POSTROUTING -o ens5 -j MASQUERADE\\n" >> /etc/wireguard/wg0.conf'
      );
    }

    // Continue with remaining commands
    commands.push(
      'fi',
      '',
      '# Start and enable services',
      'systemctl enable wg-quick@wg0',
      'systemctl start wg-quick@wg0',
      '',
      '# Sync server scripts from S3 and generate dynamic environment variables',
      'echo "Syncing server scripts from S3..."',
      `aws s3 sync s3://${s3BucketName}/server-scripts/ /etc/wireguard/ --region ${targetRegion}`,
      '',
      '# Generate dynamic environment variables file',
      'echo "Generating environment variables..."'
    );

    // Without DNS, clients connect to the instance's own address. Look it up before
    // writing env.sh: the heredoc below expands variables while it is being written,
    // so a lookup inside it would not work. curl needs -f because the metadata service
    // answers with an error page when the instance has no such address.
    if (!isDnsManagementEnabled()) {
      commands.push(
        'TOKEN=$(curl -sf -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 21600" || true)',
        'SERVER_ENDPOINT=$(curl -sf -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/public-ipv4 || true)',
        'if [ -z "$SERVER_ENDPOINT" ]; then',
        '    SERVER_IPV6=$(curl -sf -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/ipv6 || true)',
        '    if [ -n "$SERVER_IPV6" ]; then',
        '        SERVER_ENDPOINT="[$SERVER_IPV6]"  # IPv6 needs brackets',
        '    else',
        '        echo "WARNING: No public address found, so new client configs will have no server address"',
        '    fi',
        'fi'
      );
    }

    commands.push(
      'cat > /etc/wireguard/env.sh << EOF',
      '#!/bin/bash',
      '',
      '# Environment variables for WireGuard server scripts',
      '# This file is dynamically generated during EC2 instance startup',
      '',
      '# AWS Configuration',
      `export S3_BUCKET="${s3BucketName}"`,
      `export AWS_REGION="${targetRegion}"`,
      '',
      '# VPN Configuration',
      `export VPN_PORT="${vpnPort}"`
    );

    // Add IPv4 environment variables if enabled
    if (hasIpv4 && vpnSubnetIpv4) {
      commands.push(
        `export VPN_SUBNET_IPV4="${vpnSubnetIpv4}"`,
        `export VPN_SUBNET_IPV4_BASE="${vpnSubnetIpv4Base}"`,
        `export VPN_SERVER_IPV4="${vpnServerIpv4}"`
      );
    }

    // Add IPv6 environment variables if enabled
    if (hasIpv6 && vpnSubnetIpv6) {
      commands.push(
        `export VPN_SUBNET_IPV6="${vpnSubnetIpv6}"`,
        `export VPN_SERVER_IPV6="${vpnServerIpv6}"`
      );
    }

    // Add subnet flags
    commands.push(
      `export HAS_IPV4_SUBNET="${hasIpv4}"`,
      `export HAS_IPV6_SUBNET="${hasIpv6}"`
    );

    // Add server endpoint configuration
    const serverEndpoint = isDnsManagementEnabled() ? getVpnSubdomain(targetRegion) : '$SERVER_ENDPOINT';
    commands.push(`export SERVER_ENDPOINT="${serverEndpoint}"`);

    // Finish the environment file and complete setup
    commands.push(
      'EOF',
      '',
      '# Make scripts executable',
      'chmod +x /etc/wireguard/add-client.sh',
      'chmod +x /etc/wireguard/remove-client.sh',
      'chmod +x /etc/wireguard/vpn-status.sh',
      'chmod +x /etc/wireguard/env.sh',
      '',
      'echo "Server scripts deployed and configured successfully!"',
      'echo "Backup WireGuard configuration to S3..."',
      `aws s3 sync /etc/wireguard s3://${s3BucketName}/wireguard-config/ --region "${targetRegion}"`,
      'echo "RegionHop VPN server setup completed!"'
    );

    // WireGuard server installation and configuration script
    const userDataScript = ec2.UserData.forLinux();
    userDataScript.addCommands(...commands);

    // Create Launch Template for spot instances
    const launchTemplate = new ec2.LaunchTemplate(this, 'WireGuardLaunchTemplate', {
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.NANO),
      machineImage: ubuntuAmi,
      securityGroup: infrastructureStack.securityGroup,
      role: infrastructureStack.serverRole,
      userData: userDataScript,
      // Instance metadata is for the server itself only, never for forwarded traffic
      httpTokens: ec2.LaunchTemplateHttpTokens.REQUIRED,
      httpPutResponseHopLimit: 1,
      httpProtocolIpv6: false,
      // The disk holds the WireGuard keys. Same device name, size and type as the
      // Ubuntu AMI's root volume, so this only adds encryption (AWS-managed key).
      blockDevices: [{
        deviceName: '/dev/sda1',
        volume: ec2.BlockDeviceVolume.ebs(8, {
          encrypted: true,
          volumeType: ec2.EbsDeviceVolumeType.GP3,
        }),
      }],
      spotOptions: {
        requestType: ec2.SpotRequestType.ONE_TIME,
        // Set a reasonable spot price limit (optional - if not set, uses on-demand price as max)
        //maxPrice: 0.01, // $0.01 per hour - adjust as needed
      },
    });

    // Create Auto Scaling Group for spot instances with 0 initial capacity
    let autoScalingGroup = new autoscaling.AutoScalingGroup(this, 'WireGuardAutoScalingGroup', {
      vpc: infrastructureStack.vpc,
      launchTemplate: launchTemplate,
      minCapacity: 0,
      maxCapacity: 1,
      vpcSubnets: {
        subnetType: ec2.SubnetType.PUBLIC,
      },
    });

    // Create EventBridge rule for ASG events
    const asgEventRule = new events.Rule(this, 'ASGEventRule', {
      eventPattern: {
        source: ['aws.autoscaling'],
        detailType: ['EC2 Instance Launch Successful', 'EC2 Instance Launch Unsuccessful', 'EC2 Instance Terminate Successful'],
        detail: {
          AutoScalingGroupName: [autoScalingGroup.autoScalingGroupName],
        },
      },
      description: 'Trigger DNS update when ASG instances change',
    });

    // Create a custom resource to set the desired capacity after EventBridge is set up
    const setDesiredCapacityLambda = new lambda.Function(this, 'SetDesiredCapacityLambda', {
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
import boto3
import json
import cfnresponse

def handler(event, context):
    try:
        if event['RequestType'] == 'Create':
            autoscaling = boto3.client('autoscaling')
            asg_name = event['ResourceProperties']['AutoScalingGroupName']

            # Set desired capacity to 1 to launch the instance
            autoscaling.set_desired_capacity(
                AutoScalingGroupName=asg_name,
                DesiredCapacity=1
            )

        cfnresponse.send(event, context, cfnresponse.SUCCESS, {})
    except Exception as e:
        print(f"Error: {str(e)}")
        cfnresponse.send(event, context, cfnresponse.FAILED, {})
`),
      timeout: cdk.Duration.minutes(5),
    });

    // Grant permissions to update ASG
    setDesiredCapacityLambda.addToRolePolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'autoscaling:SetDesiredCapacity',
        'autoscaling:UpdateAutoScalingGroup',
      ],
      resources: [autoScalingGroup.autoScalingGroupArn],
    }));

    // Create custom resource that depends on the EventBridge rule
    const setDesiredCapacityResource = new cdk.CustomResource(this, 'SetDesiredCapacityResource', {
      serviceToken: setDesiredCapacityLambda.functionArn,
      properties: {
        AutoScalingGroupName: autoScalingGroup.autoScalingGroupName,
      },
    });

    // Ensure the custom resource depends on the EventBridge rule
    setDesiredCapacityResource.node.addDependency(asgEventRule);    

    if (isDnsManagementEnabled()) {
      const vpnDomain = getVpnSubdomain(targetRegion);
      const dnsRecordTtl = getDnsRecordTtl();
      const hostedZoneId = getHostedZoneId()?.replace('/hostedzone/', '');

      // Create Lambda function for DNS management
      const dnsUpdaterLambda = new lambdaNodejs.NodejsFunction(this, 'DnsUpdaterLambda', {
        entry: 'lib/dns-updater-lambda.ts',
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        environment: {
          DOMAIN_NAME: vpnDomain,
          HOSTED_ZONE_ID: hostedZoneId || '',
          DNS_RECORD_TTL: dnsRecordTtl.toString(),
          HAS_IPV4_SUBNET: hasIpv4.toString(),
          HAS_IPV6_SUBNET: hasIpv6.toString(),
        },
        timeout: cdk.Duration.minutes(5),
        memorySize: 256,
      });

      // Grant permissions to Lambda
      dnsUpdaterLambda.addToRolePolicy(new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'ec2:DescribeInstances',
        ],
        resources: ['*'],
      }));

      // Only this server's own A and AAAA records can be changed. Without a
      // configured zone ID the zone is looked up at run time, so the record name
      // is what limits the zone.
      const hostedZoneArn = this.formatArn({
        service: 'route53',
        region: '',
        account: '',
        resource: 'hostedzone',
        resourceName: hostedZoneId || '*',
      });

      dnsUpdaterLambda.addToRolePolicy(new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['route53:ChangeResourceRecordSets'],
        resources: [hostedZoneArn],
        conditions: {
          'ForAllValues:StringEquals': {
            'route53:ChangeResourceRecordSetsNormalizedRecordNames': [vpnDomain.toLowerCase()],
            'route53:ChangeResourceRecordSetsRecordTypes': ['A', 'AAAA'],
            'route53:ChangeResourceRecordSetsActions': ['UPSERT', 'DELETE'],
          },
        },
      }));

      dnsUpdaterLambda.addToRolePolicy(new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['route53:ListResourceRecordSets'],
        resources: [hostedZoneArn],
      }));

      // These actions do not support resource-level permissions
      dnsUpdaterLambda.addToRolePolicy(new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'autoscaling:DescribeAutoScalingGroups',
          ...(hostedZoneId ? [] : ['route53:ListHostedZonesByName']),
        ],
        resources: ['*'],
      }));

      // Add Lambda as target for EventBridge rule
      asgEventRule.addTarget(new targets.LambdaFunction(dnsUpdaterLambda));

      // Route 53 records are created and managed by the Lambda function, so
      // CloudFormation needs this resource to remove them on destroy. The ASG
      // depends on it so that the instance is gone before the records are.
      const cleanupTimeout = cdk.Duration.minutes(6);
      const dnsRecordCleanup = new cdk.CustomResource(this, 'DnsRecordCleanup', {
        serviceToken: dnsUpdaterLambda.functionArn,
        serviceTimeout: cleanupTimeout,
      });
      // The CDK writes the timeout as a string, which CloudFormation validation warns about
      (dnsRecordCleanup.node.defaultChild as cdk.CfnResource)
        .addPropertyOverride('ServiceTimeout', cleanupTimeout.toSeconds());
      autoScalingGroup.node.addDependency(dnsRecordCleanup);
    }

    // Output important information
    if (isDnsManagementEnabled()) {
      const vpnDomain = getVpnSubdomain(targetRegion);

      new cdk.CfnOutput(this, 'VPNServerDomain', {
        value: vpnDomain,
        description: `VPN Server Domain Name - ${targetRegion}`,
      });

      new cdk.CfnOutput(this, 'DNSManagementEnabled', {
        value: 'DNS records will be automatically updated when spot instances are replaced',
        description: 'DNS auto-update status',
      });
    }

    new cdk.CfnOutput(this, 'VPNServerAutoScalingGroup', {
      value: autoScalingGroup.autoScalingGroupName,
      description: `VPN Server Auto Scaling Group Name - ${targetRegion}`,
    });
  }
}