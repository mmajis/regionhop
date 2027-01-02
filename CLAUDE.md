# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

RegionHop is an AWS CDK app that deploys a self-hosted WireGuard VPN to any AWS region, using spot t4g.nano instances for cost efficiency and S3 for state backup/restore across spot instance replacement. Deployment and day-to-day operation is driven through the `hop.sh` CLI script rather than raw `cdk`/`aws` commands.

## Commands

```bash
npm run build      # tsc compile (lib/*.ts, bin/*.ts -> .js + .d.ts, checked into the tree)
npm run watch       # tsc -w
npm test            # jest (test/ — instance role hardening, client add/remove scripts, running commands over Session Manager)
npx cdk diff        # diff against a deployed stack (needs REGIONHOP_REGION env, see below)
```

There is no lint script. `.js`/`.d.ts` files next to each `.ts` file are committed build output — after editing a `.ts` file under `lib/` or `bin/`, run `npm run build` so the compiled output stays in sync.

### hop.sh — the primary interface

`./hop.sh <command>` wraps CDK/AWS CLI calls with region-aware naming, prerequisite checks (node, npm, aws cli, jq, valid AWS credentials), and Session Manager/status helpers. Command implementations live in `hop.sh`; shared helpers (colored output, stack name/status lookups, running commands on the server, connectivity checks) live in `scripts/region-helpers.sh`, sourced by `hop.sh` at startup.

Key commands: `deploy [region|--regions r1,r2]`, `destroy <region>`, `bootstrap <region>`, `start`/`stop <region>` (sets ASG desired capacity to 1/0), `status [region] [-v]`, `deployed`, `shell <region>`, `add-client/remove-client/list-clients/download-client <region> ...`. Run `./hop.sh help` or `./hop.sh <command> --help` for full usage.

Deployed regions are discovered dynamically by scanning CloudFormation for stacks named `RegionHop-*` in every AWS region — there is no static region allowlist (`supportedRegions` was removed; see git history/TODO for context on why).

### Direct CDK usage (alternative to hop.sh)

```bash
export REGIONHOP_REGION=eu-central-1        # required — selects deploy target
export REGIONHOP_DEPLOYMENT_ID=mydeployment # optional — keeps S3 bucket names unique across parallel deployments
npx cdk deploy --all
```

## Configuration

Runtime config comes from `config.json` (gitignored; copy from `config-template.json`), read by `lib/region-config.ts`. Every setting has an environment variable override with higher priority (e.g. `REGIONHOP_DOMAIN`, `REGIONHOP_SUBNET_IPV4`, `REGIONHOP_HOSTED_ZONE_ID`, `REGIONHOP_DNS_TTL`, `REGIONHOP_DEPLOYMENT_ID`, `REGIONHOP_DISABLE_DNS`). All config accessors funnel through `region-config.ts` — add new settings there, not by reading `config.json` directly elsewhere.

Two independent optional features are driven by presence/absence of config, each affecting CDK synthesis and generated user-data:
- **DNS mode vs IP-only mode** (`isDnsManagementEnabled()`): if `domain` is unset/empty or `REGIONHOP_DISABLE_DNS=true`, the compute stack skips the Route53/DNS-updater Lambda entirely and the VPN server's `SERVER_ENDPOINT` is derived from the instance's own public IP at boot instead of a DNS name.
- **IPv4 vs IPv6 vs dual-stack** (`hasVpnSubnetIpv4()` / `hasVpnSubnetIpv6()`): whichever subnets are configured determines VPC subnet IPv6 CIDR allocation, security group rules, WireGuard `wg0.conf` `Address`/`PostUp`/`PostDown` lines, and which address family the DNS updater Lambda writes (A vs AAAA).

When touching compute-stack user-data or the DNS Lambda, changes usually need to be threaded through both the IPv4 and IPv6 branches, and both the DNS-enabled and IP-only branches, since they're independent toggles.

## Architecture

Three CDK stacks are synthesized per region (`bin/regionhop.ts`), all named `RegionHop-<region>-<StackName>` via `getStackName()`, with an explicit dependency chain: **Persistence → Infrastructure → Compute**.

1. **`RegionHopPersistenceStack`** (`lib/regionhop-persistence-stack.ts`) — encrypted, versioned S3 bucket (`regionhop-state-backup-<region>-<deploymentId>`) that backs up `/etc/wireguard` (server + client keys, `wg0.conf`) so a replaced spot instance can restore full VPN state on boot. Exports the bucket name/ARN and an IAM managed policy ARN for EC2 access.

2. **`RegionHopInfrastructureStack`** (`lib/regionhop-infrastructure-stack.ts`) — single-AZ VPC/public subnet (no NAT), security group with conditional IPv4/IPv6 WireGuard ingress rules (no SSH), EC2 IAM role (imports the persistence stack's bucket-access policy, plus the minimal Session Manager permissions). Exports VPC/SG/role IDs for the compute stack.

3. **`RegionHopComputeStack`** (`lib/regionhop-compute-stack.ts`) — the largest stack. Builds a large inline user-data bash script (Ubuntu 24.04 arm64 AMI) that: installs WireGuard/ufw/aws-cli, restores `/etc/wireguard` from S3 if present (else generates fresh server keys and `wg0.conf`), configures UFW + IP forwarding, deploys `server-scripts/` to S3 and syncs them onto the instance, writes a generated `/etc/wireguard/env.sh` with the runtime config the scripts need, and re-backs-up to S3. Runs this on a spot-backed Auto Scaling Group (min 0 / max 1, `t4g.nano`) so a terminated spot instance is relaunched with the same disk-independent state pulled from S3. An EventBridge rule reacts to ASG launch events; when DNS mode is enabled it targets `lib/dns-updater-lambda.ts`, which reads the new instance's public IPv4/IPv6 and upserts Route53 A/AAAA records under `<region>.regionhop.<domain>`. The same Lambda removes the records when an instance terminates with ASG desired capacity 0 (`stop`), and on `destroy` through the `DnsRecordCleanup` custom resource. Its IAM policy only allows changes to that one record name. A one-shot custom-resource Lambda (`SetDesiredCapacityLambda`, inline Python) sets ASG desired capacity to 1 immediately after stack creation, after the EventBridge rule exists — see git history around "ASG desiredCapacity" for why the ordering matters.

Client lifecycle (`add-client`/`remove-client`/`list-clients`/`download-client` in `hop.sh`) doesn't touch CDK at all — it runs commands on the instance through Session Manager (`run_on_server` in `scripts/region-helpers.sh`) and invokes `server-scripts/add-client.sh` / `server-scripts/remove-client.sh` / `vpn-status.sh` (deployed via `BucketDeployment` and synced onto the instance during boot), then pulls the resulting `.conf`/`.conf.qr` files back to the local `client-configs/` directory (gitignored).

`get_vpn_server_ip` in `scripts/region-helpers.sh` is the one place that branches on DNS-vs-IP-only mode client-side: it resolves the `VPNServerDomain` stack output via `dig`/`nslookup` if present, otherwise queries EC2 directly for the running instance's public IP by `aws:cloudformation:stack-name` tag.

## Sensitive local files

`config.json`, `*.pem` (SSH private keys that earlier versions downloaded per region), and `client-configs/` (WireGuard client configs/keys/QR codes) are gitignored and must stay untracked — never add them.
