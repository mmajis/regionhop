import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { getExportName, getResourceName, getVpnPort, hasVpnSubnetIpv4, hasVpnSubnetIpv6 } from './region-config';

export interface RegionHopInfrastructureStackProps extends cdk.StackProps {
  bucketAccessPolicyArn?: string;
}

export class RegionHopInfrastructureStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly securityGroup: ec2.SecurityGroup;
  public readonly serverRole: iam.Role;

  constructor(scope: Construct, id: string, props: RegionHopInfrastructureStackProps = {}) {
    super(scope, id, props);

    // Get the target region from the stack's environment
    const targetRegion = this.region;
    
    // Check which IP versions are configured
    const hasIpv4 = hasVpnSubnetIpv4();
    const hasIpv6 = hasVpnSubnetIpv6();
    
    console.log(`Infrastructure Stack - IPv4: ${hasIpv4}, IPv6: ${hasIpv6}`);

    // Create VPC with public subnet for VPN server
    this.vpc = new ec2.Vpc(this, 'VPC', {
      maxAzs: 1, // Single AZ for cost optimization
      natGateways: 0, // No NAT gateway needed for public subnet
      enableDnsHostnames: true,
      enableDnsSupport: true,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    // Add IPv6 CIDR block to VPC only if IPv6 is configured
    let ipv6CidrBlock: ec2.CfnVPCCidrBlock | undefined;
    if (hasIpv6) {
      ipv6CidrBlock = new ec2.CfnVPCCidrBlock(this, 'VpcIpv6CidrBlock', {
        vpcId: this.vpc.vpcId,
        amazonProvidedIpv6CidrBlock: true,
      });
    }

    // Configure subnets based on IP version requirements
    this.vpc.publicSubnets.forEach((subnet, index) => {
      const cfnSubnet = subnet.node.defaultChild as ec2.CfnSubnet;

      // Configure IPv6 if enabled
      if (hasIpv6 && ipv6CidrBlock) {
        // Add IPv6 CIDR block to subnet
        cfnSubnet.ipv6CidrBlock = cdk.Fn.select(index, cdk.Fn.cidr(
          cdk.Fn.select(0, this.vpc.vpcIpv6CidrBlocks),
          256,
          '64'
        ));

        // Enable IPv6 address assignment
        cfnSubnet.assignIpv6AddressOnCreation = true;
        cfnSubnet.addResourceDependency(ipv6CidrBlock);
      }

      // Configure IPv4 public IP assignment based on IPv4 configuration
      // If only IPv6 is enabled, disable IPv4 public IP assignment
      // If IPv4 is enabled (with or without IPv6), enable IPv4 public IP assignment
      cfnSubnet.mapPublicIpOnLaunch = hasIpv4;
    });

    // Add IPv6 route to Internet Gateway only if IPv6 is configured
    if (hasIpv6) {
      this.vpc.publicSubnets.forEach((subnet, index) => {
        new ec2.CfnRoute(this, `Ipv6Route${index}`, {
          routeTableId: subnet.routeTable.routeTableId,
          destinationIpv6CidrBlock: '::/0',
          gatewayId: this.vpc.internetGatewayId,
        });
      });
    }

    this.securityGroup = new ec2.SecurityGroup(this, 'VPNServerSecurityGroup', {
      vpc: this.vpc,
      description: `Security group for RegionHop VPN server - ${targetRegion}`,
      allowAllOutbound: true,
      allowAllIpv6Outbound: hasIpv6, // Only allow IPv6 outbound if IPv6 is configured
      securityGroupName: getResourceName('RegionHop', targetRegion) + '-SG',
    });

    const vpnPort = this.getValidatedVpnPort();

    // WireGuard is the only open port. Administration goes through Session Manager,
    // which the server connects out to.

    // Add IPv4 rules only if IPv4 is configured
    if (hasIpv4) {
      // Allow WireGuard VPN traffic - IPv4
      // Security Note: WireGuard uses strong cryptographic authentication,
      // making it safe to expose to 0.0.0.0/0. Only authenticated peers can connect.
      this.securityGroup.addIngressRule(
        ec2.Peer.anyIpv4(),
        ec2.Port.udp(vpnPort),
        `WireGuard VPN traffic on port ${vpnPort} (IPv4)`
      );
    }

    // Add IPv6 rules only if IPv6 is configured
    if (hasIpv6) {
      // Allow WireGuard VPN traffic - IPv6
      this.securityGroup.addIngressRule(
        ec2.Peer.anyIpv6(),
        ec2.Port.udp(vpnPort),
        `WireGuard VPN traffic on port ${vpnPort} (IPv6)`
      );
    }

    // Add resource tags for better management and cost tracking
    cdk.Tags.of(this.securityGroup).add('Purpose', 'RegionHop-VPN');
    cdk.Tags.of(this.securityGroup).add('Protocol', 'WireGuard');
    cdk.Tags.of(this.securityGroup).add('Port', vpnPort.toString());

    // Create IAM role for EC2 instance
    this.serverRole = new iam.Role(this, 'VPNServerRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: `IAM role for RegionHop VPN server - ${targetRegion}`,
    });

    // Add CloudWatch agent permissions for monitoring
    this.serverRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('CloudWatchAgentServerPolicy')
    );

    // Add S3 bucket access policy if provided
    if (props.bucketAccessPolicyArn) {
      this.serverRole.addManagedPolicy(
        iam.ManagedPolicy.fromManagedPolicyArn(this, 'S3BucketAccessPolicy', props.bucketAccessPolicyArn)
      );
    }

    // Session Manager access. The AWS managed policy for this also allows reading every
    // Parameter Store value in the account, so grant only what sessions need.
    this.serverRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'ssm:UpdateInstanceInformation',
        'ssmmessages:CreateControlChannel',
        'ssmmessages:CreateDataChannel',
        'ssmmessages:OpenControlChannel',
        'ssmmessages:OpenDataChannel',
      ],
      resources: ['*'], // These actions don't support resource-level permissions
    }));

    // Servers no longer use this key pair. Compute stacks deployed before the move to
    // Session Manager still import its name, and CloudFormation refuses to remove an export
    // that is in use. Delete the key pair and this export once those stacks are updated.
    const keyPair = new ec2.KeyPair(this, 'SSHKeyPair', {
      keyPairName: getResourceName('regionhop-vpn-key', targetRegion),
      type: ec2.KeyPairType.RSA,
      format: ec2.KeyPairFormat.PEM,
    });
    this.exportValue(keyPair.keyPairName);

    // Outputs for cross-stack references
    new cdk.CfnOutput(this, 'VPCId', {
      value: this.vpc.vpcId,
      description: `VPC ID for RegionHop VPN - ${targetRegion}`,
      exportName: getExportName('VPC-ID', targetRegion),
    });

    new cdk.CfnOutput(this, 'SecurityGroupId', {
      value: this.securityGroup.securityGroupId,
      description: `Security Group ID for RegionHop VPN - ${targetRegion}`,
      exportName: getExportName('SecurityGroup-ID', targetRegion),
    });

    new cdk.CfnOutput(this, 'ServerRoleArn', {
      value: this.serverRole.roleArn,
      description: `IAM Role ARN for VPN server - ${targetRegion}`,
      exportName: getExportName('ServerRole-ARN', targetRegion),
    });
  }

  /**
   * Validates and returns the VPN port from configuration
   * @returns The validated VPN port number
   * @throws Error if port is invalid
   */
  private getValidatedVpnPort(): number {
    try {
      const port = getVpnPort();

      // Validate port range (1-65535, avoiding well-known ports below 1024)
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error(`Invalid VPN port: ${port}. Port must be between 1024-65535`);
      }

      // Additional validation for common WireGuard ports
      if (port !== 51820 && (port < 51800 || port > 51830)) {
        cdk.Annotations.of(this).addWarning(
          `Non-standard WireGuard port ${port} detected. Standard port is 51820.`
        );
      }

      return port;
    } catch (error) {
      // Fallback to standard WireGuard port with warning
      const fallbackPort = 51820;
      cdk.Annotations.of(this).addWarning(
        `Failed to load VPN port configuration: ${error}. Using fallback port ${fallbackPort}`
      );
      return fallbackPort;
    }
  }
}