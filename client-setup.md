# WireGuard VPN Client Setup for macOS

## Step 1: Wait for Server Setup
The server needs 2-3 minutes to complete setup after deployment.

## Step 2: Download WireGuard App
Download the official WireGuard app from the Mac App Store.

## Step 3: Open a Shell on the Server
```bash
./hop.sh shell <region>
```

## Step 4: Get Client Configuration
```bash
sudo cat /etc/wireguard/clients/macos-client/macos-client.conf
```

## Step 5: Import to WireGuard App
1. Copy the configuration text
2. Open WireGuard app
3. Click "Import tunnel(s) from file"
4. Create a new .conf file and paste the content
5. Import the file

## Step 6: Connect
Click the toggle switch in WireGuard app to connect.

## Troubleshooting
If you have issues, check the server status:
```bash
sudo /etc/wireguard/vpn-status.sh
```
