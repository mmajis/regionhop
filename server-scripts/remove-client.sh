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

# Check if client exists
if [ ! -d "$CLIENT_DIR" ]; then
  echo "Error: Client $CLIENT_NAME does not exist" >&2
  exit 1
fi

# Get the client's public key, which identifies its peer in wg0.conf. If the file
# is missing or empty, work it out from the client's private key instead.
CLIENT_PUBLIC_KEY=$(cat "$CLIENT_DIR/client_public_key" 2>/dev/null)
if [ -z "$CLIENT_PUBLIC_KEY" ]; then
  CLIENT_PUBLIC_KEY=$(wg pubkey < "$CLIENT_DIR/client_private_key" 2>/dev/null)
fi
if [ -z "$CLIENT_PUBLIC_KEY" ]; then
  CLIENT_PUBLIC_KEY=$(sed -n 's/^PrivateKey *= *//p' "$CLIENT_DIR/$CLIENT_NAME.conf" 2>/dev/null | wg pubkey 2>/dev/null)
fi
if [ -z "$CLIENT_PUBLIC_KEY" ]; then
  echo "Error: No keys found for client $CLIENT_NAME, so its access cannot be revoked. Nothing was changed." >&2
  echo "On the server, remove its [Peer] section from /etc/wireguard/wg0.conf if there is one, then delete $CLIENT_DIR," >&2
  echo "restart wg-quick@wg0 and add or remove any other client to update the S3 backup." >&2
  exit 1
fi

# Create backup of current config
cp /etc/wireguard/wg0.conf /etc/wireguard/wg0.conf.backup.$(date +%s)

# Remove client peer from server configuration
# Use grep to find the PublicKey line
PEER_LINE=$(grep -n "PublicKey = $CLIENT_PUBLIC_KEY" /etc/wireguard/wg0.conf | cut -d: -f1)
if [ -n "$PEER_LINE" ]; then
  # Find [Peer] section start (search backwards from PublicKey line)
  PEER_START=$(head -n $PEER_LINE /etc/wireguard/wg0.conf | tac | grep -n "^\[Peer\]$" | head -1 | cut -d: -f1)
  if [ -n "$PEER_START" ]; then
    PEER_START=$((PEER_LINE - PEER_START + 1))
    # Find next section or end of file
    PEER_END=$(tail -n +$((PEER_LINE + 1)) /etc/wireguard/wg0.conf | grep -n "^\[" | head -1 | cut -d: -f1)
    if [ -n "$PEER_END" ]; then
      PEER_END=$((PEER_LINE + PEER_END - 1))
    else
      PEER_END=$(wc -l < /etc/wireguard/wg0.conf)
    fi
    # Create new config without the peer section
    head -n $((PEER_START - 1)) /etc/wireguard/wg0.conf > /tmp/wg0_temp
    tail -n +$((PEER_END + 1)) /etc/wireguard/wg0.conf >> /tmp/wg0_temp
    mv /tmp/wg0_temp /etc/wireguard/wg0.conf
  fi
fi

# Restart WireGuard to apply changes
FAILED=false
if ! systemctl restart wg-quick@wg0; then
  echo "Error: WireGuard did not restart, so client $CLIENT_NAME may still be connected." >&2
  FAILED=true
fi

# Update the S3 backup. A replaced server restores from it, so a stale backup
# would give the client access again.
S3_CONFIG="s3://$S3_BUCKET/wireguard-config"
if ! aws s3 sync /etc/wireguard "$S3_CONFIG/" --exclude "*.tmp" --exclude "*.backup.*" --region "$AWS_REGION" --delete ||
   ! aws s3 rm "$S3_CONFIG/clients/$CLIENT_NAME/" --recursive --region "$AWS_REGION"; then
  echo "Error: The S3 backup was not updated, so client $CLIENT_NAME may get access again when the server is replaced." >&2
  FAILED=true
fi

# Keep the client's files until everything has succeeded, so removal can be retried
if [ "$FAILED" = "true" ]; then
  echo "Removal of client $CLIENT_NAME is incomplete. Run it again to retry." >&2
  exit 1
fi
rm -rf "$CLIENT_DIR"

echo "Client $CLIENT_NAME removed successfully!"
echo "WireGuard service restarted and configuration backed up to S3"
