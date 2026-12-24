# iGS03 Remote Control Server Design

## Overview
- **Product**: iGS03 Remote Control Server Design
- **Date**: Dec, 2026 (Rev. 3)
- **Company**: INGICS TECHNOLOGY CO., LTD.
- **Original**: Based on iGS01S Remote Control Server Design (Mar, 2018)

---

## Architecture

```
┌─────────────────┐         ┌─────────────────┐         ┌─────────────────┐
│     iGS03       │  ──TCP──▶ │   Admin Server  │  ◀──TCP── │   Admin Client  │
│   (Device)      │ Port 5000 │   (Server)      │ Port 5001 │     (PC)        │
└─────────────────┘         └─────────────────┘         └─────────────────┘
                                       │
                              ┌────────┴────────┐
                              │    TLS Support  │
                              │ Ports 5040/5041 │
                              └─────────────────┘
```

---

## Port Configuration

| Port | Protocol | Purpose | Direction |
|------|----------|---------|-----------|
| 5000 | TCP | Remote Control Server | iGS03 → Admin Server |
| 5001 | TCP | Admin Interface | Admin Client → Admin Server |
| 5040 | TLS | Remote Control (Secure) | iGS03 → Admin Server |
| 5041 | TLS | Admin Interface (Secure) | Admin Client → Admin Server |

---

## Remote Control Server Specification

### TCP Connection Settings
- **RCHOST**: IP address or hostname of the Admin Server
- **RCPORT**: Port for device connections (default: 5000)
- **ADMINPORT**: Port for admin client connections (default: 5001)

### Secure Connections (TLS)
- **RCPORT_TLS**: Secure port for device connections (default: 5040)
- **ADMINPORT_TLS**: Secure port for admin connections (default: 5041)

### Protocol Flow
1. iGS03 connects to assigned Admin Server through TCP/TLS connection using RCHOST:RCPORT.
2. Admin Server accepts connection and assigns a Session ID starting at **1001** (counter initialized at `1000`, pre-incremented).
3. iGS03 must send its MAC address for identification within **10 seconds** (unterminated 17-char `XX:XX:XX:XX:XX:XX` or 12-char hex MACs without a trailing newline are flushed and accepted immediately).
4. Upon receiving MAC address, Admin Server responds with:
   - `SYS \n`
   - `SYS DBG \n`
5. Admin Server extracts telemetry fields (`FIRMWARE_VERSION`, `BLE_MAC`, `WIFI_MAC`, `WLAN_VERSION`, `TRACE`) into the session record and broadcasts timestamped `[MGS LINE]` logs to all connected admins.
6. Admin Client connects to Admin Server on ADMINPORT (or uses the local `stdin` CLI).
7. Admin Server issues commands to iGS03 through the established connection.

### Timeouts & Connection Guards
- **Login Validation**: `10000ms` (10 seconds; closes with `Not Valid\n` if MAC address is not received)
- **Keep-Alive**: `120,000ms` (Idle timeout; closes with `Idle Timeout\n`)
- **HTTP Probe Protection**: Incoming HTTP request lines (`GET`, `POST`, `HEAD`, `PUT`, `DELETE`, `OPTIONS`, `PATCH`, `CONNECT`, `PRI` with `HTTP/x.x`) on any device port (`5000`/`5040`, pre-MAC) or admin port (`5001`/`5041`) are immediately logged as `[HTTP DROP]` and disconnected without logging headers or waiting for the 10-second timer.
- **Binary Probe Protection & Output Guard**: Decoded UTF-8 streams allow printable ASCII, valid multi-byte UTF-8, and `\t`/`\r`/`\n`, while flagging ASCII control characters (`0x00–0x08`, `0x0B–0x0C`, `0x0E–0x1F`, `0x7F`), C1 controls (`U+0080–U+009F`), and invalid UTF-8 (`U+FFFD`, including EOF-truncated bytes on `end` flush). Unauthenticated device connections (`5000`/`5040`, pre-MAC) and admin connections (`5001`/`5041`) immediately log `[BINARY DROP]` with a byte count (without raw bytes) and destroy the socket; authenticated device sessions remain connected while suppressing binary lines as `[MGS LINE][<id>][<token>] <binary omitted: <N> bytes>` and skipping metadata regex parsing for those lines.
- **Line Buffer Limit**: `65536` bytes (64 KiB) maximum per line on TCP/TLS streams; oversized lines log `[LINE BUFFER OVERFLOW]` and close the connection.

### Authentication
- The Administration Server should accept connections from iGS03 devices.
- Each server determines its own authentication policy as required.
- Example Administration Server implementation is provided as reference.

---

## Features
- iGS03 can be configured to connect to assigned administration server through TCP or TLS.
- Support for both plaintext (TCP) and encrypted (TLS) connections.
- Administration Server can issue commands to iGS03 through established connections.
- Multi-device management via Admin Client or local `stdin` CLI.
- Case-insensitive command processing with support for decimal and hexadecimal session IDs and colon, hyphen, or 12-hex MAC formats.
- Unterminated login MAC flush (accepts 17-char `XX:XX:XX:XX:XX:XX` or 12-char hex MACs without a trailing newline).
- Immediate HTTP probe dropping (`[HTTP DROP]`) on non-HTTP device and admin TCP/TLS ports.
- UTF-8-aware binary probe dropping (`[BINARY DROP]`) on unauthenticated RC and admin ports, plus safe `<binary omitted: N bytes>` line suppression for authenticated RC sessions.
- 64 KiB line buffer overflow protection and hardened disconnect handling (Node.js / Bun / PM2 compatible).
- Self-contained ESM package (`TLS_KEY_PATH` / `TLS_CERT_PATH` default to `tls/server.{key,crt}` next to `remote-admin.js`).

---

## Revision History

| Version | Date | Changes | Note |
|---------|------|---------|------|
| 1 | Mar, 2018 | Initial release | iGS01S version |
| 2 | Feb, 2026 | Updated to iGS03, added TLS ports 5040/5041 | TLS support |
| 3 | Dec, 2026 | 10s login timeout, newline-less MAC login flush, HTTP probe drop (`[HTTP DROP]`), 64 KiB line buffer cap, self-contained ESM | Current version |

---

## Configuration Example (remote-admin.js)

```javascript
const CONFIG = {
  PORTS: {
    RC: 5000,        // Remote Control (TCP)
    ADMIN: 5001,     // Admin Interface (TCP)
    RC_TLS: 5040,    // Remote Control (TLS)
    ADMIN_TLS: 5041, // Admin Interface (TLS)
  },
  TIMEOUTS: {
    LOGIN_VALIDATION: 10000,
    KEEP_ALIVE: 120000,
  }
};
```

---

## Admin Commands

Available commands through Admin Client on port 5001/5041:

| Command | Description | Example |
|---------|-------------|---------|
| `ls [filter]` | List connected devices with optional substring filter | `ls 1001` |
| `cmd <target1,target2,...> <command>` | Send command to devices by mixed comma-separated Session ID (Dec/Hex) and/or MAC (colon, hyphen, or 12-hex) | `cmd 00:0E:C6:XX:XX:XX,1001 hello` |
| `cmdall <command>` | Broadcast command to all connected devices | `cmdall reset` |
| `drop <id>` | Drop device connection by Session ID (Dec or Hex) | `drop 0x3E9` |

---

**Contact**: SUPPORT@INGICS.COM • WWW.INGICS.COM
