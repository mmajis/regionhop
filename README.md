# RegionHop VPN

<img align="right" src="images/logo_readme.png" alt="RegionHop VPN Logo" width="200" style="margin-left: 20px; margin-bottom: 20px;" />

Don't trust a random VPN provider? Run your own VPN on AWS with RegionHop!

RegionHop is a simple WireGuard VPN setup with multi-region support. Deploys to any AWS region with CDK. Uses the lowest cost spot instances for cost efficiency. Configuration is backed up to S3 for persistence across spot instance cycles.

Manage your VPN with the `hop.sh` script, which allows you to deploy, manage clients, and download configurations easily.

## 🎯 Quick Start with `hop.sh`

Copy `config-template.json` to `config.json` and edit it to your liking.

You can choose to leave the domain blank to use direct IP address based connectivity. If you do provide a domain, RegionHop will create A records under the `regionhop` subdomain there for each region you deploy. A deployment in `eu-central-1` will create a record `eu-central-1.regionhop.example.com`. The record is removed when you stop or destroy the region, and created again on start. After a start, a device that looked up the name while the server was stopped can take up to 15 minutes to find it again.

The Route 53 hosted zone is looked up from the domain. Set `hostedZoneId` in `config.json` to limit the DNS function's access to that one zone.

Use the **`hop.sh`** script to manage your RegionHop VPN:

```bash
./hop.sh deploy                    # Deploy VPN to default region
```

After deployment, add a client: 
```bash
./hop.sh add-client <your region> <client-name>
```

The command will output a QR code with which you can add the client to the WireGuard app on your phone. To use the client configuration on a computer, download it: 

```bash
./hop.sh download-client <your region> <client-name>
```

Import the downloaded configuration to your WireGuard app.

## 📋 Prerequisites

- Active AWS account with permissions to create VPC, EC2, and IAM resources
- AWS CLI configured with appropriate credentials
- [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) for the AWS CLI, for `hop.sh shell`, `status -v` and the client commands
- Node.js (v22 or later)

If your AWS user isn't an administrator, it needs `ssm:StartSession` on the server instance and on the `AWS-StartInteractiveCommand` and `AWS-StartNonInteractiveCommand` documents. Anyone with that permission has root access to the VPN server.

## 🚀 Features

- **Modern VPN Protocol**: WireGuard for high performance and security
- **Multi-Region Support**: Deploy to any AWS region
- **Automated Setup**: One-command deployment with `hop.sh` management script
- **Client Management**: Easy client configuration generation
- **Region Management**: Deploy, manage, and destroy regions independently

## 🏗️ Architecture

```mermaid
flowchart TD
    subgraph "CDK Stack Architecture"
        direction TB
        subgraph PersistenceStack[📦 Persistence Stack]
            S3Bucket[🗂️ Encrypted S3 Bucket<br/>WireGuard State Backup]
        end
        
        subgraph InfrastructureStack[🏗️ Infrastructure Stack]
            VPCRes[☁️ VPC & Subnets]
            SecurityGroups[🛡️ Security Groups]
            IAMRoles[👤 IAM Roles]
        end
        
        subgraph ComputeStack[⚡ Compute Stack]
            EC2Instances[💻 EC2 Instance]
            ASG[📈 Auto Scaling Group]
            Lambda[⚡ Lambda Functions<br/>DNS Updater]
        end
        
        InfrastructureStack --> PersistenceStack 
        ComputeStack --> InfrastructureStack
        ComputeStack --> PersistenceStack
    end 
```

### Three-Stack Architecture

The deployment consists of three CDK stacks per region:

1. **Persistence Stack**: Encrypted S3 bucket for WireGuard state backup
2. **Infrastructure Stack**: VPC, security groups, and IAM roles
3. **Compute Stack**: EC2 instances, Auto Scaling Groups, and Lambda functions

## 🛠️ Deployment

### Deploy with Hop

Use the **`hop`** script to manage your RegionHop deployments:

```bash
# Deploy to default region (eu-central-1)
./hop.sh deploy

# Deploy to specific region
./hop.sh deploy us-east-1

# Deploy to multiple regions
./hop.sh deploy --regions us-east-1,eu-central-1,ap-southeast-1

# List available regions
./hop.sh regions

# Check deployment status
./hop.sh status
```

### Alternative: Deploy with AWS CDK

```bash
# Bootstrap CDK for target region (first-time only)
npx cdk bootstrap --region eu-central-1

# Set region environment variable
export REGIONHOP_REGION=eu-central-1

# Optional: Set deployment ID for unique resource naming (prevents conflicts)
export REGIONHOP_DEPLOYMENT_ID=mydeployment

# Deploy the stacks
npx cdk deploy --all
```

### Configuration Options

#### Deployment ID (Important for Multiple Deployments)
The system includes a configurable `deploymentId` to ensure unique S3 bucket names and prevent conflicts when multiple instances of this app are deployed in the same regions:

**Configuration Methods:**
1. **Environment Variable**: `export REGIONHOP_DEPLOYMENT_ID=myuniqueid`
2. **Config File**: Edit `deploymentId` in `config.json` (default: `"default"`)

**Why This Matters:**
- S3 bucket names must be globally unique across all AWS accounts
- Without unique deployment IDs, multiple deployments would conflict
- Each deployment gets its own isolated S3 bucket: `regionhop-state-backup-{region}-{deploymentId}`

**Example Usage:**
```bash
export REGIONHOP_DEPLOYMENT_ID=myuniqueid
./hop.sh deploy us-east-1
```

## 📱 Client Setup

### 1. Download WireGuard App

Download the official WireGuard app and use the client configuration files to import the configuration.

### 2. Manage VPN Clients

First, add a VPN client to a region:
```bash
# Add a new client (e.g., for your iPhone)
./hop.sh add-client us-east-1 iphone

# Add another client (e.g., for your laptop)
./hop.sh add-client us-east-1 laptop
```

Client names can use letters, digits and `. _ - @ +`, and cannot start with `.` or `-`.

List available clients in a region:
```bash
./hop.sh list-clients us-east-1
```

Remove a client when no longer needed:
```bash
# Remove a specific client (will prompt for confirmation)
./hop.sh remove-client us-east-1 old-phone

# This will:
# • Remove client configuration files from server
# • Remove client keys and certificates
# • Remove peer configuration from WireGuard
# • Update S3 backup to reflect changes
# • Clean up local config files
```

### 3. Download Client Configurations

Download specific client configuration:
```bash
# Download configuration for a specific client
./hop.sh download-client us-east-1 iphone

# Download all client configurations from a region
./hop.sh download-client us-east-1 --all
```

This will create configuration files like `iphone-us-east-1.conf` that you can directly import into the WireGuard app.

### 4. Manual Configuration (Advanced)

Open a shell on your server in a specific region:
```bash
./hop.sh shell eu-central-1
```

Retrieve a specific client configuration:
```bash
sudo cat /etc/wireguard/clients/CLIENT_NAME/CLIENT_NAME.conf
```

### 5. Import Configuration

1. Open WireGuard app
2. Click "Import tunnel(s) from file"
3. Select the `CLIENT_NAME-<region>.conf` file
4. Import the file
5. Repeat for each region you want to use

#### IPv6 on an IPv4-only VPN

If only `vpnSubnetIpv4` is configured, client configurations still route IPv6 into the VPN, where the server drops it. This keeps IPv6 traffic from bypassing the VPN, and apps use IPv4 instead.

Client configurations created before this was added don't do this. Either remove and re-add the client, or edit the tunnel on the device:
- `Address`: append `, fd52:6567:686f::2/64`
- `DNS`: keep only `1.1.1.1, 8.8.8.8`
- `AllowedIPs`: set to `0.0.0.0/0, ::/0`

### 6. Connect

Click the toggle switch in WireGuard app to connect to your chosen region.

## 🔧 Management Commands

Use the **hop** tool for all VPN management tasks:

```bash
# Infrastructure Management
./hop.sh deploy                    # Deploy to default region
./hop.sh deploy us-east-1          # Deploy to specific region
./hop.sh destroy us-west-2         # Destroy region deployment
./hop.sh bootstrap ap-northeast-1  # Bootstrap CDK for region

# Status & Information
./hop.sh list                      # List all regions with status
./hop.sh deployed                  # Show only deployed regions
./hop.sh regions                   # Show available regions
./hop.sh status                    # Show deployment status (all regions)
./hop.sh status us-east-1          # Show status for specific region
./hop.sh health                    # Health check all deployed regions

# Connection & Access
./hop.sh shell us-east-1           # Open a shell on the VPN server
./hop.sh config eu-central-1       # Download client configuration (deprecated)
./hop.sh add-client us-east-1 iphone # Add new VPN client to region
./hop.sh remove-client us-east-1 oldphone # Remove VPN client from region
./hop.sh list-clients us-east-1    # List all VPN clients in region
./hop.sh download-client us-east-1 iphone  # Download specific client config
./hop.sh download-client us-east-1 --all   # Download all client configs
```

### Server Management Commands
Once connected with `./hop.sh shell <region>`:

```bash
# Check VPN Status
sudo /etc/wireguard/vpn-status.sh

# Add New Client
sudo /etc/wireguard/add-client.sh client-name

# Remove Client
sudo /etc/wireguard/remove-client.sh client-name

# View Connected Clients
sudo wg show

# Check Server Logs
sudo journalctl -u wg-quick@wg0 -f
```

## 🔐 Security Features

### Firewall (UFW)
- Only allows WireGuard (port 51820)
- Blocks all other incoming traffic
- Allows all outgoing traffic

### Server Access
- No SSH: `hop.sh` connects through AWS Systems Manager Session Manager, which needs no open port
- Access is controlled by IAM, and AWS CloudTrail records each session

### Key Management
- Server keys generated automatically
- Client keys unique per client

## 💸 Runtime cost

The VPN should be rather cheap with t4g.nano spot EC2 instances. Something like ~$1 per month. Data transfer costs depend on usage.

## 🔧 Troubleshooting

Check status and try to restart:
```bash
# Check status
./hop.sh status <your region>
# Restart the EC2 instance
./hop.sh stop <your region>
./hop.sh start <your region> # Might need to wait a few seconds after stopping before running start

Log locations on the EC2 instance. Use `./hop.sh shell <your region>` to get to the instance.
- **WireGuard**: `sudo journalctl -u wg-quick@wg0`
- **SSM Agent**: `sudo tail -f /var/log/amazon/ssm/amazon-ssm-agent.log`
- **UFW**: `sudo tail -f /var/log/ufw.log`
- **System**: `sudo tail -f /var/log/syslog`
- **Cloud Init**: `sudo tail -f /var/log/cloud-init-output.log`

If `hop.sh` can't open a session on a server that is running, it may have been started before RegionHop moved from SSH to Session Manager. Restart it with `stop` and `start`. The VPN configuration is restored from S3.

## 🔄 Backup and Recovery

### S3 State Backup (Automated)

Each region includes an S3 bucket for secure state backup. The EC2 instances have permissions to sync WireGuard configurations:

```bash
# Backup WireGuard configuration to S3 (automated via cron)
aws s3 sync /etc/wireguard s3://regionhop-state-backup-REGION/wireguard-config/ --exclude "*.tmp" --delete --region REGION

# Restore WireGuard configuration from S3
aws s3 sync s3://regionhop-state-backup-REGION/wireguard-config/ /etc/wireguard --delete --region REGION
```

### Manual Backup (Local)
```bash
# Create local backup directory
sudo mkdir -p /backup/wireguard

# Backup WireGuard configuration locally
sudo cp -r /etc/wireguard /backup/wireguard/
sudo cp /etc/ufw/user.rules /backup/wireguard/

# Create tar archive
sudo tar -czf /backup/wireguard-backup-$(date +%Y%m%d).tar.gz /backup/wireguard/
```

### Restore Configuration
```bash
# From S3 (recommended)
aws s3 sync s3://regionhop-state-backup-REGION/wireguard-config/ /etc/wireguard --delete --region REGION

# From local backup
sudo tar -xzf wireguard-backup-YYYYMMDD.tar.gz -C /

# Restart services after restore
sudo systemctl restart wg-quick@wg0
sudo ufw reload
```

## 📚 Additional Resources

- [WireGuard Documentation](https://www.wireguard.com/)
- [AWS CDK Documentation](https://docs.aws.amazon.com/cdk/)

## 🤝 Contributing

Feel free to submit issues and pull requests to improve RegionHop.

## 📄 License

This project is licensed under the MIT License - see the LICENSE file for details.

## Acknowledgements
Vibe coded using tools provided by [Nitor](https://www.nitor.com).
