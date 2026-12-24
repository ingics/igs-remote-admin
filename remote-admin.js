import net from "net";
import readline from "readline";
import moment from "moment";
import tls from "tls";
import fs from "fs";
import { StringDecoder } from "string_decoder";
import path from "path";
import { fileURLToPath } from "url";

/*
 * Remote Server Guest - BLE Gateway Test Lab
 *
 * This server manages remote device connections and admin connections.
 * Compatible with remote-server.js.
 *
 * Available Commands (case-insensitive):
 */

// Configuration
const VERSION = "1.0.0";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Guard against Bun node:net throwing uncaught EPIPE/ECONNRESET from onReadEnd/_writeGeneric on abrupt remote disconnect
process.on("uncaughtException", (err) => {
  if (err && (err.code === "EPIPE" || err.code === "ECONNRESET")) {
    console.error("[NET IGNORED]", err.code, err.message);
    return;
  }
  console.error("[FATAL] Uncaught Exception:", err);
  process.exit(1);
});

function loadTlsFile(filePath, label) {
  try {
    return fs.readFileSync(filePath);
  } catch (e) {
    console.error(`Failed to load server ${label}:`, e.message);
    process.exit(1);
  }
}

const CONFIG = {
  PORTS: {
    RC: 5000, // Remote control port
    ADMIN: 5001, // Admin port
    RC_TLS: 5040, // Remote control TLS port
    ADMIN_TLS: 5041, // Admin TLS port
  },
  TIMEOUTS: {
    LOGIN_VALIDATION: 10000, // Login validation timeout (ms)
    KEEP_ALIVE: 120 * 1000, // Keep-alive timeout (ms)
  },
  SESSION_DEFAULTS: {
    STATUS: "connect",
    TOKEN: "NA",
    MAC: "NA",
    TRACE: "NA",
    FW_VER: "NA",
    BLE_MAC: "NA",
    WIFI_MAC: "NA",
    WLAN_FW_VER: "NA",
  },
  STATUS: {
    CONNECT: "connect",
    CLOSE: "close",
  },
  TLS: {
    key: loadTlsFile(
      process.env.TLS_KEY_PATH || path.join(__dirname, "tls", "server.key"),
      "key",
    ),
    cert: loadTlsFile(
      process.env.TLS_CERT_PATH || path.join(__dirname, "tls", "server.crt"),
      "cert",
    ),
  },
  LOG_PREFIX: {
    CONN: "[CONN]",
    DEV_NOT_VALID: "[DEV NOT VALID]",
    HTTP_DROP: "[HTTP DROP]",
    BINARY_DROP: "[BINARY DROP]",
    MSG_LINE: "[MGS LINE]",
    MAC: "[MAC]",
    ERROR: "[ERROR]",
    CLOSE: "[CLOSE]",
    TIMEOUT: "[TIMEOUT]",
    END: "[END]",
    ADMIN_CONN: "[ADMIN CONN]",
    ADMIN_CLOSE: "[ADMIN CLOSE]",
    ADMIN_ERROR: "[ADMIN ERROR]",
    ADMIN_TIMEOUT: "[ADMIN TIMEOUT]",
    ADMIN_END: "[ADMIN END]",
    ADMIN_CMD: "[ADMIN]",
    CMD: "[CMD]",
    CMD_ERROR: "[CMD ERROR]",
    DROP: "[DROP]",
    DROP_ERROR: "[DROP ERROR]",
    SERVER_START: "[SERVER START]",
    SESS_INFO: "[SESS]",
  },
  COMMANDS: {
    // Command patterns (all case-insensitive)
    LS: /^ls(?:\s+(.*))?$/i,
    CMD: /^cmd\s+(\S+)\s+(.+)$/i,
    MAC_TARGET:
      /^(?:(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}|(?:[0-9a-fA-F]{2}-){5}[0-9a-fA-F]{2}|[0-9a-fA-F]{12})$/,
    ID_TARGET: /^(?:0[xX][0-9a-fA-F]+|[0-9a-fA-F]+)$/,
    CMDALL: /^cmdall\s+(.+)$/i,
    DROP: /^drop\s+((?:0x)?[0-9a-f]+)$/i,
  },
};

const DEVICE_MAC_PATTERN = /([0-9A-Fa-f]{2}[:]?){5}([0-9A-Fa-f]{2})/;
// Unterminated initial login MAC format (e.g., IGS03 sends 17-char XX:XX:XX:XX:XX:XX or 12-char hex without a newline)
const UNTERMINATED_LOGIN_MAC_PATTERN =
  /^\s*(?:(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}|[0-9A-Fa-f]{12})\s*$/;
// Detect HTTP request lines (HTTP/1.0, 1.1, 2.0) sent by scanners to non-HTTP TCP/TLS ports
const HTTP_REQUEST_LINE_PATTERN =
  /^(?:GET|POST|HEAD|PUT|DELETE|OPTIONS|PATCH|CONNECT|PRI)\s+\S+\s+HTTP\/\d(?:\.\d)?$/i;
// Detect control characters (excluding \t, \n, \r) and invalid UTF-8 replacement char U+FFFD to prevent binary probes from polluting logs
const BINARY_CHAR_PATTERN =
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u0080-\u009F\uFFFD]/;
const DEVICE_FIELD_PATTERNS = [
  ["fwVer", /FIRMWARE_VERSION=(.+)/],
  ["bleMac", /BLE_MAC=(.+)/],
  ["wifiMac", /WIFI_MAC=(.+)/],
  ["wlanFwVer", /WLAN_VERSION=(.+)/],
  ["trace", /^TRACE=(.+)/],
];

// Global state management
const state = {
  sessions: new Map(), // Store sessions in Map for efficient ID-based lookup and removal
  admins: new Set(), // Store admin connections in Set for easy add/remove
  sessionIdCounter: 1000, // Session ID counter starting value
};

// --- Helper Functions ---

function removeAdmin(admin) {
  admin.status = CONFIG.STATUS.CLOSE;
  state.admins.delete(admin);
}

function isHttpRequestLine(line) {
  return (
    typeof line === "string" && HTTP_REQUEST_LINE_PATTERN.test(line.trim())
  );
}

function containsBinary(text) {
  return typeof text === "string" && BINARY_CHAR_PATTERN.test(text);
}

function isSocketWritable(socket) {
  return Boolean(
    socket && !socket.destroyed && socket.writable && !socket.writableEnded,
  );
}

function safeWrite(socket, data, onError) {
  if (!isSocketWritable(socket)) {
    return false;
  }
  try {
    socket.write(data, (err) => {
      if (err && onError) {
        onError(err);
      }
    });
    return true;
  } catch (error) {
    if (onError) {
      onError(error);
    }
    return false;
  }
}

// Buffer TCP stream and split by newline instead of readline to avoid Bun EPIPE/ECONNRESET on abrupt remote disconnect
function createLineBuffer(
  onLine,
  { maxBytes = 65536, onOverflow, onError, shouldFlushPartial, onBinary } = {},
) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let discarding = false;
  let stopped = false;

  const isOversized = (str) => Buffer.byteLength(str, "utf8") > maxBytes;

  const triggerOverflow = (terminated) => {
    buffer = "";
    const shouldStop = onOverflow ? onOverflow(maxBytes) === true : false;
    stopped = shouldStop;
    discarding = !shouldStop && !terminated;
    return shouldStop;
  };

  const triggerBinary = (byteLength) => {
    if (!onBinary) return false;
    const shouldStop = onBinary(byteLength) === true;
    if (shouldStop) {
      stopped = true;
      discarding = false;
      buffer = "";
    }
    return shouldStop;
  };

  const emitLine = (rawLine) => {
    const line = rawLine.replace(/\r$/, "");
    if (isOversized(line)) {
      triggerOverflow(true);
      return;
    }
    try {
      onLine(line);
    } catch (error) {
      if (onError) onError(error);
      else console.error("Line handler error:", error);
    }
  };

  const drain = () => {
    while (!stopped) {
      const idx = buffer.indexOf("\n");
      if (idx === -1) {
        if (!discarding && isOversized(buffer)) {
          triggerOverflow(false);
          break;
        }
        if (
          !discarding &&
          buffer &&
          shouldFlushPartial &&
          shouldFlushPartial(buffer)
        ) {
          const partial = buffer;
          buffer = "";
          emitLine(partial);
        }
        break;
      }
      const chunk = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (discarding) discarding = false;
      else emitLine(chunk);
    }
  };

  return {
    feed(chunk) {
      if (stopped || !chunk) return;
      const chunkByteLength =
        typeof chunk === "string"
          ? Buffer.byteLength(chunk, "utf8")
          : chunk.length;
      const decoded = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (
        onBinary &&
        containsBinary(decoded) &&
        triggerBinary(Buffer.byteLength(buffer, "utf8") + chunkByteLength)
      ) {
        return;
      }
      buffer += decoded;
      drain();
    },
    flush() {
      if (stopped) return;
      const trailing = decoder.end();
      if (
        onBinary &&
        containsBinary(trailing) &&
        triggerBinary(
          Buffer.byteLength(buffer, "utf8") +
            Buffer.byteLength(trailing, "utf8"),
        )
      ) {
        return;
      }
      buffer += trailing;
      drain();
      if (!stopped && !discarding && buffer) emitLine(buffer);
      buffer = "";
    },
    stop() {
      stopped = true;
      discarding = false;
      buffer = "";
    },
  };
}

// Send message to all connected admins
function logToAdmins(message) {
  const timestamp = `[${moment().format()}]`;
  const fullMessage = `${timestamp}${message}`;
  console.log(fullMessage); // Local output

  for (const admin of [...state.admins]) {
    const ok = safeWrite(admin.socket, fullMessage + "\n", (err) => {
      console.error("Admin write error:", err.code || err.message, admin.addr);
      removeAdmin(admin);
    });
    if (!ok) {
      removeAdmin(admin);
    }
  }
}

function normalizeMac(mac) {
  return mac.replace(/[:-]/g, "").toUpperCase();
}

// Find session by ID
function findSessionById(id) {
  return state.sessions.get(id);
}

// Find session by MAC address
function findSessionByMac(mac) {
  const normalizedTarget = normalizeMac(mac);
  for (const session of state.sessions.values()) {
    if (
      session.mac !== CONFIG.SESSION_DEFAULTS.MAC &&
      normalizeMac(session.mac) === normalizedTarget
    ) {
      return session;
    }
  }
  return undefined;
}

// Parse ID from string - supports both decimal and hexadecimal
function parseId(idStr) {
  const trimmed = idStr.trim();
  if (!CONFIG.COMMANDS.ID_TARGET.test(trimmed)) {
    return NaN;
  }
  // Auto-detect: if starts with '0x'/'0X' or contains A-F, use hex base
  const isHex = /^0[xX]/.test(trimmed) || /[A-Fa-f]/.test(trimmed);
  return parseInt(trimmed, isHex ? 16 : 10);
}

// Format uptime duration
function formatUptime(startTime) {
  const duration = moment.duration(moment().diff(startTime));
  const days = Math.floor(duration.asDays());
  const timeFormat = moment.utc(duration.asMilliseconds()).format("HH:mm:ss");
  return `${days} days, ${timeFormat}`;
}

// --- Remote Device Connection Handler ---

function handleRemoteConnection(socket) {
  socket.setKeepAlive(true, CONFIG.TIMEOUTS.KEEP_ALIVE);

  const sessionId = ++state.sessionIdCounter;
  const session = {
    id: sessionId,
    status: CONFIG.STATUS.CONNECT,
    token: CONFIG.SESSION_DEFAULTS.TOKEN,
    mac: CONFIG.SESSION_DEFAULTS.MAC,
    trace: CONFIG.SESSION_DEFAULTS.TRACE,
    fwVer: CONFIG.SESSION_DEFAULTS.FW_VER,
    bleMac: CONFIG.SESSION_DEFAULTS.BLE_MAC,
    wifiMac: CONFIG.SESSION_DEFAULTS.WIFI_MAC,
    wlanFwVer: CONFIG.SESSION_DEFAULTS.WLAN_FW_VER,
    addr: socket.remoteAddress,
    socket,
    start: moment(),
  };

  // Register error listener first to avoid uncaught errors if the socket disconnects abruptly after being added to sessions
  socket.on("error", (e) => {
    logToAdmins(
      `${CONFIG.LOG_PREFIX.ERROR} ID:${session.id} ${e} ${session.mac} ${session.addr}`,
    );
    // 'close' usually emitted after 'error'
  });

  state.sessions.set(sessionId, session);
  logToAdmins(`${CONFIG.LOG_PREFIX.CONN} ID:${sessionId} ${session.addr}`);

  // Set login validation timeout
  const validationTimeout = setTimeout(() => {
    if (session.mac === CONFIG.SESSION_DEFAULTS.MAC) {
      logToAdmins(
        `${CONFIG.LOG_PREFIX.DEV_NOT_VALID} ${session.addr} ${session.mac}`,
      );
      socket.end("Not Valid\n"); // Graceful end first
      socket.destroy(); // Ensure complete shutdown
    }
  }, CONFIG.TIMEOUTS.LOGIN_VALIDATION);

  const onDeviceWriteError = (err) => {
    logToAdmins(
      `${CONFIG.LOG_PREFIX.ERROR} ID:${session.id} Write failed (${err.code || err.message}) ${session.mac} ${session.addr}`,
    );
  };

  const handleRemoteLine = (rawLine) => {
    // Check before trim() because trim() strips \x0B and \x0C, which would bypass binary detection
    if (containsBinary(rawLine)) {
      const byteLength = Buffer.byteLength(rawLine, "utf8");
      logToAdmins(
        `${CONFIG.LOG_PREFIX.MSG_LINE}[${session.id}][${session.token}] <binary omitted: ${byteLength} bytes>`,
      );
      return;
    }

    const line = rawLine.trim();
    if (!line) return;

    // Drop HTTP probes immediately before logging headers or waiting for the 5s login timeout
    if (session.mac === CONFIG.SESSION_DEFAULTS.MAC && isHttpRequestLine(line)) {
      remoteLineBuffer.stop();
      clearTimeout(validationTimeout);
      logToAdmins(
        `${CONFIG.LOG_PREFIX.HTTP_DROP} ID:${session.id} ${session.addr} ${line}`,
      );
      socket.destroy();
      return;
    }

    logToAdmins(
      `${CONFIG.LOG_PREFIX.MSG_LINE}[${session.id}][${session.token}] ${line}`,
    );

    const macMatch = line.match(DEVICE_MAC_PATTERN);
    if (macMatch && session.mac === CONFIG.SESSION_DEFAULTS.MAC) {
      session.mac = macMatch[0];
      session.token = normalizeMac(macMatch[0]);
      logToAdmins(`${CONFIG.LOG_PREFIX.MAC} ${session.mac} ${session.addr}`);
      safeWrite(socket, "SYS \n", onDeviceWriteError);
      safeWrite(socket, "SYS DBG \n", onDeviceWriteError);
      clearTimeout(validationTimeout);
    }

    for (const [sessionKey, pattern] of DEVICE_FIELD_PATTERNS) {
      const match = line.match(pattern);
      if (match) session[sessionKey] = match[1];
    }
  };

  const remoteLineBuffer = createLineBuffer(handleRemoteLine, {
    // IGS03 sends its login MAC without a trailing newline; flush immediately once a complete MAC is buffered to avoid the 5s DEV NOT VALID timeout
    shouldFlushPartial: (pending) =>
      session.mac === CONFIG.SESSION_DEFAULTS.MAC &&
      UNTERMINATED_LOGIN_MAC_PATTERN.test(pending),
    onBinary(byteLength) {
      if (session.mac !== CONFIG.SESSION_DEFAULTS.MAC) {
        return false;
      }
      remoteLineBuffer.stop();
      clearTimeout(validationTimeout);
      logToAdmins(
        `${CONFIG.LOG_PREFIX.BINARY_DROP} ID:${session.id} ${session.addr} (${byteLength} bytes)`,
      );
      socket.destroy();
      return true;
    },
    onOverflow(maxBytes) {
      logToAdmins(
        `${CONFIG.LOG_PREFIX.ERROR} ID:${session.id} [LINE BUFFER OVERFLOW] exceeded ${maxBytes} bytes, closing connection ${session.addr}`,
      );
      socket.destroy();
      return true;
    },
    onError(error) {
      console.error(`Data processing error for session ${session.id}:`, error);
    },
  });

  socket.on("data", (chunk) => remoteLineBuffer.feed(chunk));

  // Connection event handlers
  socket.on("close", (hadError) => {
    clearTimeout(validationTimeout); // Clean up timeout to ensure cleanup
    session.status = CONFIG.STATUS.CLOSE;
    logToAdmins(`${CONFIG.LOG_PREFIX.CLOSE} ID:${session.id} ${session.mac} ${session.addr}`);
    state.sessions.delete(sessionId); // Remove from Map
  });

  socket.on("timeout", () => {
    // Keep-alive timeout
    logToAdmins(`${CONFIG.LOG_PREFIX.TIMEOUT} ID:${session.id} ${session.mac} ${session.addr}`);
    socket.end("Idle Timeout\n");
    socket.destroy();
  });

  socket.on("end", () => {
    remoteLineBuffer.flush();
    // Peer closed connection gracefully
    logToAdmins(`${CONFIG.LOG_PREFIX.END} ID:${session.id} ${session.mac} ${session.addr}`);
    // 'close' will be emitted after 'end'
  });
}

// --- Admin Connection Handler ---

function handleAdminConnection(socket) {
  socket.setKeepAlive(true, CONFIG.TIMEOUTS.KEEP_ALIVE);

  const admin = {
    addr: socket.remoteAddress,
    socket: socket,
    status: CONFIG.STATUS.CONNECT,
  };

  // Register error listener first to avoid uncaught write EPIPE if the socket disconnects abruptly after being added to state.admins
  socket.on("error", (e) => {
    removeAdmin(admin);
    console.error(`${CONFIG.LOG_PREFIX.ADMIN_ERROR} ${e} ${admin.addr}`);
  });

  state.admins.add(admin);
  logToAdmins(`${CONFIG.LOG_PREFIX.ADMIN_CONN} ${admin.addr}`);

  const adminLineBuffer = createLineBuffer(
    (line) => {
      const trimmedLine = line.trim();
      if (trimmedLine) {
        if (isHttpRequestLine(trimmedLine)) {
          adminLineBuffer.stop();
          removeAdmin(admin);
          logToAdmins(
            `${CONFIG.LOG_PREFIX.HTTP_DROP} ADMIN ${admin.addr} ${trimmedLine}`,
          );
          socket.destroy();
          return;
        }
        logToAdmins(`${CONFIG.LOG_PREFIX.ADMIN_CMD} ${trimmedLine}`);
        processAdminCommand(trimmedLine);
      }
    },
    {
      onBinary(byteLength) {
        adminLineBuffer.stop();
        removeAdmin(admin);
        logToAdmins(
          `${CONFIG.LOG_PREFIX.BINARY_DROP} ADMIN ${admin.addr} (${byteLength} bytes)`,
        );
        socket.destroy();
        return true;
      },
      onOverflow(maxBytes) {
        logToAdmins(
          `${CONFIG.LOG_PREFIX.ADMIN_ERROR} [LINE BUFFER OVERFLOW] exceeded ${maxBytes} bytes, closing connection ${admin.addr}`,
        );
        removeAdmin(admin);
        socket.destroy();
        return true;
      },
      onError(error) {
        console.error(`Admin command processing error (${admin.addr}):`, error);
      },
    },
  );

  socket.on("data", (chunk) => adminLineBuffer.feed(chunk));

  // Admin connection event handlers
  socket.on("close", (hadError) => {
    removeAdmin(admin);
    logToAdmins(`${CONFIG.LOG_PREFIX.ADMIN_CLOSE} ${admin.addr}`);
  });

  socket.on("timeout", () => {
    removeAdmin(admin);
    logToAdmins(`${CONFIG.LOG_PREFIX.ADMIN_TIMEOUT} ${admin.addr}`);
    socket.end("Admin Idle Timeout\n");
    socket.destroy();
  });

  socket.on("end", () => {
    adminLineBuffer.flush();
    removeAdmin(admin);
    logToAdmins(`${CONFIG.LOG_PREFIX.ADMIN_END} ${admin.addr}`);
  });
}

function resolveCmdTarget(target) {
  if (CONFIG.COMMANDS.MAC_TARGET.test(target)) {
    return { label: `MAC ${target}`, session: findSessionByMac(target) };
  }
  if (CONFIG.COMMANDS.ID_TARGET.test(target)) {
    const id = parseId(target);
    return { label: `ID ${id}`, session: findSessionById(id) };
  }
  return null;
}

function sendCommandToTarget(target, cmd) {
  const resolved = resolveCmdTarget(target);
  if (!resolved) {
    logToAdmins(`${CONFIG.LOG_PREFIX.CMD_ERROR} Invalid target format: ${target}`);
    return;
  }
  const { label, session } = resolved;
  if (!session) {
    logToAdmins(`${CONFIG.LOG_PREFIX.CMD_ERROR} Device ${label} not found.`);
    return;
  }
  if (!isSocketWritable(session.socket)) {
    logToAdmins(
      `${CONFIG.LOG_PREFIX.CMD_ERROR} Device ${label} socket not writable.`,
    );
    return;
  }
  logToAdmins(`${CONFIG.LOG_PREFIX.CMD} ${cmd}`);
  safeWrite(session.socket, cmd + "\n", (err) => {
    logToAdmins(
      `${CONFIG.LOG_PREFIX.CMD_ERROR} Failed to send to ${label}: ${err.code || err.message}`,
    );
  });
}

// --- Process Admin Commands ---

function processAdminCommand(line) {
  const trimmed = line.trim();
  if (!trimmed) return;

  // LS command - List all sessions (case-insensitive)
  const listMatch = trimmed.match(CONFIG.COMMANDS.LS);
  if (listMatch) {
    const opt = (listMatch[1] || "").trim();
    state.sessions.forEach((session) => {
      const uptime = formatUptime(session.start);
      const out = `[SESS][${session.id}][${session.token}] ${uptime} trace: ${session.trace}\t${session.fwVer}\t-- ${session.addr}`;
      if (!opt || out.includes(opt)) logToAdmins(out);
    });
    return;
  }

  // CMD - Send command to device(s) by MAC address and/or ID (supports mixed comma-separated targets)
  const cmdMatch = trimmed.match(CONFIG.COMMANDS.CMD);
  if (cmdMatch) {
    const cmd = cmdMatch[2];
    for (const rawTarget of cmdMatch[1].split(",")) {
      const target = rawTarget.trim();
      if (target) sendCommandToTarget(target, cmd);
    }
    return;
  }

  // CMDALL - Send command to all devices (case-insensitive)
  const cmdAllMatch = trimmed.match(CONFIG.COMMANDS.CMDALL);
  if (cmdAllMatch) {
    const cmd = cmdAllMatch[1];
    state.sessions.forEach((session) => {
      if (!isSocketWritable(session.socket)) return;
      logToAdmins(
        `${CONFIG.LOG_PREFIX.CMD} ${session.id} ${session.addr} ${cmd}`,
      );
      safeWrite(session.socket, cmd + "\n", (err) => {
        logToAdmins(
          `${CONFIG.LOG_PREFIX.CMD_ERROR} Failed to send to ID ${session.id}: ${err.code || err.message}`,
        );
      });
    });
    return;
  }

  // DROP - Drop connection by ID (supports decimal and hexadecimal, case-insensitive)
  const dropMatch = trimmed.match(CONFIG.COMMANDS.DROP);
  if (dropMatch) {
    const id = parseId(dropMatch[1]);
    const session = !isNaN(id) ? findSessionById(id) : undefined;
    if (session) {
      logToAdmins(`${CONFIG.LOG_PREFIX.DROP} ${id}`);
      session.socket.end("Connection dropped by admin.\n");
      session.socket.destroy();
    }
  }
}

// --- Set up CLI Interface ---
function setupCliInterface() {
  const rl = readline.createInterface(process.stdin, process.stdout);
  rl.on("line", processAdminCommand);
}

// --- Initialize Servers ---
function initServers() {
  console.log(`Remote Server Guest v${VERSION}\n`);

  const serverSpecs = [
    {
      name: "RC Server",
      label: "Remote Control server",
      port: CONFIG.PORTS.RC,
      handler: handleRemoteConnection,
      isTls: false,
    },
    {
      name: "Admin Server",
      label: "Admin server",
      port: CONFIG.PORTS.ADMIN,
      handler: handleAdminConnection,
      isTls: false,
    },
    {
      name: "RC TLS Server",
      label: "Remote Control TLS server",
      port: CONFIG.PORTS.RC_TLS,
      handler: handleRemoteConnection,
      isTls: true,
    },
    {
      name: "Admin TLS Server",
      label: "Admin TLS server",
      port: CONFIG.PORTS.ADMIN_TLS,
      handler: handleAdminConnection,
      isTls: true,
    },
  ];

  for (const { name, label, port, handler, isTls } of serverSpecs) {
    const server = isTls
      ? tls.createServer(CONFIG.TLS, handler)
      : net.createServer(handler);
    server.on("error", (err) => console.error(`${name} Error:`, err));
    if (isTls) {
      server.on("tlsClientError", (_err, tlsSocket) => {
        if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy();
      });
    }
    server.listen(port, () => console.log(`${label} listening on port ${port}`));
  }

  logToAdmins(`${CONFIG.LOG_PREFIX.SERVER_START}`);
  console.log(
    `RCPORT: ${CONFIG.PORTS.RC} ADMINPORT: ${CONFIG.PORTS.ADMIN} RCPORT_TLS: ${CONFIG.PORTS.RC_TLS} ADMINPORT_TLS: ${CONFIG.PORTS.ADMIN_TLS}`,
  );
}

export {
  CONFIG,
  state,
  createLineBuffer,
  isHttpRequestLine,
  containsBinary,
  isSocketWritable,
  safeWrite,
  normalizeMac,
  parseId,
  findSessionById,
  findSessionByMac,
  handleRemoteConnection,
  handleAdminConnection,
  processAdminCommand,
};

function isSameFile(fileA, fileB) {
  if (!fileA || !fileB) return false;
  try {
    return fs.realpathSync(fileA) === fs.realpathSync(fileB);
  } catch {
    return path.resolve(fileA) === path.resolve(fileB);
  }
}

function isMainModule() {
  const currentFile = fileURLToPath(import.meta.url);
  if (isSameFile(process.argv[1], currentFile)) {
    return true;
  }
  // When launched via a PM2 ProcessContainer wrapper (e.g., ProcessContainerForkBun.js),
  // process.argv[1] points to the wrapper while process.env.pm_exec_path holds the real entry script
  if (
    process.argv[1] &&
    /^ProcessContainer/i.test(path.basename(process.argv[1])) &&
    isSameFile(process.env.pm_exec_path, currentFile)
  ) {
    return true;
  }
  return false;
}

// --- Start the server ---
if (isMainModule()) {
  initServers(); // Start network servers first
  setupCliInterface(); // Then setup local CLI
}
