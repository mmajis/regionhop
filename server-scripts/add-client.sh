#!/bin/bash

# Source environment variables
source "$(dirname "$0")/env.sh"

if [ -z "$1" ]; then
  echo "Usage: $0 <client-name>"
  exit 1
fi

CLIENT_NAME=$1

# The name becomes part of file paths, so it must not be able to leave clients/
if [[ ! "$CLIENT_NAME" =~ ^[A-Za-z0-9_@+][A-Za-z0-9_@+.-]*$ ]]; then
  echo "Error: Invalid client name. Use letters, digits and . _ - @ + (not starting with . or -)." >&2
  exit 1
fi

CLIENT_DIR="/etc/wireguard/clients/$CLIENT_NAME"
SERVER_PUBLIC_KEY=$(cat /etc/wireguard/server_public_key)

# Adding a name twice would replace the stored keys but keep the old peer in
# wg0.conf, where remove-client.sh could no longer find it to revoke it
if [ -e "$CLIENT_DIR" ]; then
  echo "Error: Client $CLIENT_NAME already exists. Remove it first to issue new keys." >&2
  exit 1
fi

# Assign client IPv4 address (if IPv4 subnet is enabled)
get_next_available_ipv4() {
  if [ "$HAS_IPV4_SUBNET" != "true" ] || [ -z "$VPN_SUBNET_IPV4_BASE" ]; then
    return 1  # IPv4 not enabled
  fi
  
  local subnet_base="$VPN_SUBNET_IPV4_BASE"
  local start_ip=2  # Server uses .1
  local max_ip=254
  
  local used_ips=$(get_used_ips)
  
  # Find the first available IP
  for ip in $(seq $start_ip $max_ip); do
    local test_ip="${subnet_base}${ip}"
    if ! echo "$used_ips" | grep -qxF "$test_ip"; then
      echo "$test_ip"
      return 0
    fi
  done
  
  # If no IP available, return error
  echo "ERROR: No available IPv4 IPs in subnet $VPN_SUBNET_IPV4" >&2
  return 1
}

# List every client address in wg0.conf, one per line without the prefix length.
# Dual-stack peers have both on one line: AllowedIPs = 10.8.0.2/32,fd42:42:42::2/128
get_used_ips() {
  sed -n 's/^AllowedIPs *= *//p' /etc/wireguard/wg0.conf | tr ',' '\n' | sed 's|/.*||; s/ //g'
}

# Assign client IPv6 address (if IPv6 subnet is enabled)
get_next_available_ipv6() {
  if [ "$HAS_IPV6_SUBNET" != "true" ] || [ -z "$VPN_SUBNET_IPV6" ]; then
    return 1  # IPv6 not enabled
  fi
  
  # For IPv6, we'll use a simple sequential assignment starting from ::2
  # Extract the prefix from VPN_SUBNET_IPV6 (e.g., "fd42:42:42::" from "fd42:42:42::/64")
  local ipv6_prefix=$(echo "$VPN_SUBNET_IPV6" | sed 's|/64||')
  local start_ip=2
  local max_ip=65534  # Reasonable limit for client IPs
  
  local used_ips=$(get_used_ips)
  
  # Find the first available IP
  for ip in $(seq $start_ip $max_ip); do
    local test_ip="${ipv6_prefix}${ip}"
    if ! echo "$used_ips" | grep -qxF "$test_ip"; then
      echo "$test_ip"
      return 0
    fi
  done
  
  # If no IP available, return error
  echo "ERROR: No available IPv6 IPs in subnet $VPN_SUBNET_IPV6" >&2
  return 1
}

# Get client addresses
CLIENT_IPV4=""
CLIENT_IPV6=""

if [ "$HAS_IPV4_SUBNET" = "true" ]; then
  CLIENT_IPV4=$(get_next_available_ipv4)
  if [ $? -ne 0 ]; then
    echo "Failed to assign IPv4 address" >&2
    exit 1
  fi
fi

if [ "$HAS_IPV6_SUBNET" = "true" ]; then
  CLIENT_IPV6=$(get_next_available_ipv6)
  if [ $? -ne 0 ]; then
    echo "Failed to assign IPv6 address" >&2
    exit 1
  fi
fi

# Ensure at least one IP address is assigned
if [ -z "$CLIENT_IPV4" ] && [ -z "$CLIENT_IPV6" ]; then
  echo "ERROR: No IP subnets are configured" >&2
  exit 1
fi

# Create the client only once addresses are assigned, so a failure above leaves
# nothing behind. Plain mkdir fails if the name was taken in the meantime.
mkdir -p /etc/wireguard/clients
mkdir "$CLIENT_DIR" || exit 1
cd "$CLIENT_DIR" || exit 1

# Generate client keys
wg genkey | tee client_private_key | wg pubkey > client_public_key
CLIENT_PUBLIC_KEY=$(cat client_public_key)
CLIENT_PRIVATE_KEY=$(cat client_private_key)

# Build client address list
CLIENT_ADDRESSES=()
if [ -n "$CLIENT_IPV4" ]; then
  CLIENT_ADDRESSES+=("$CLIENT_IPV4/24")
fi
if [ -n "$CLIENT_IPV6" ]; then
  CLIENT_ADDRESSES+=("$CLIENT_IPV6/64")
fi

# Route all client traffic into the VPN, including IPv6 when the VPN itself is
# IPv4-only. Otherwise the client's IPv6 traffic would bypass the VPN.
CLIENT_ALLOWED_IPS="0.0.0.0/0, ::/0"
CLIENT_DNS="1.1.1.1, 8.8.8.8, 2606:4700:4700::1111, 2606:4700:4700::1001"

if [ "$HAS_IPV6_SUBNET" != "true" ]; then
  # The server drops this IPv6 traffic, because the address below is not in the
  # peer's AllowedIPs in wg0.conf. The client still needs an IPv6 address on the
  # tunnel: with a private one, it prefers IPv4 instead of waiting for IPv6 to
  # time out. All clients can share it, since it is never routed.
  CLIENT_ADDRESSES+=("fd52:6567:686f::2/64")
  CLIENT_DNS="1.1.1.1, 8.8.8.8"
fi

# Build AllowedIPs for server config (client's assigned IPs)
SERVER_ALLOWED_IPS=()
if [ -n "$CLIENT_IPV4" ]; then
  SERVER_ALLOWED_IPS+=("$CLIENT_IPV4/32")
fi
if [ -n "$CLIENT_IPV6" ]; then
  SERVER_ALLOWED_IPS+=("$CLIENT_IPV6/128")
fi

# Create client configuration
cat > ${CLIENT_NAME}.conf << CLIENTEOF
[Interface]
PrivateKey = $CLIENT_PRIVATE_KEY
Address = $(IFS=', '; echo "${CLIENT_ADDRESSES[*]}")
DNS = $CLIENT_DNS

[Peer]
PublicKey = $SERVER_PUBLIC_KEY
Endpoint = $SERVER_ENDPOINT:$VPN_PORT
AllowedIPs = $CLIENT_ALLOWED_IPS
PersistentKeepalive = 25
CLIENTEOF

qrencode -t ansiutf8 < "$CLIENT_DIR/${CLIENT_NAME}.conf" > "$CLIENT_DIR/${CLIENT_NAME}.conf.qr"

# Add client to server configuration
cp -p /etc/wireguard/wg0.conf /etc/wireguard/wg0.conf.tmp || exit 1
cat >> /etc/wireguard/wg0.conf << CLIENTEOF

[Peer]
PublicKey = $CLIENT_PUBLIC_KEY
AllowedIPs = $(IFS=', '; echo "${SERVER_ALLOWED_IPS[*]}")
CLIENTEOF

# Back up to S3 before the client goes live. Without a backup it would stop
# working when the server is replaced, so undo everything if this fails.
if ! aws s3 sync /etc/wireguard "s3://$S3_BUCKET/wireguard-config/" --exclude "*.tmp" --region "$AWS_REGION"; then
  mv /etc/wireguard/wg0.conf.tmp /etc/wireguard/wg0.conf
  rm -rf "$CLIENT_DIR"
  echo "Error: Backup to S3 failed, so client $CLIENT_NAME was not added. Try again." >&2
  exit 1
fi
rm -f /etc/wireguard/wg0.conf.tmp
echo "Configuration backed up to S3"

# Restart WireGuard to apply changes
systemctl restart wg-quick@wg0

echo "Client $CLIENT_NAME created successfully!"
echo "Configuration file: $CLIENT_DIR/${CLIENT_NAME}.conf"
echo "QR Code:"
cat "$CLIENT_DIR/${CLIENT_NAME}.conf.qr"
