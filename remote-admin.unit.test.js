import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  CONFIG,
  state,
  containsBinary,
  createLineBuffer,
  handleRemoteConnection,
  handleAdminConnection,
} from "./remote-admin.js";

class MockSocket extends EventEmitter {
  constructor(remoteAddress = "::ffff:127.0.0.1") {
    super();
    this.remoteAddress = remoteAddress;
    this.destroyed = false;
    this.writable = true;
    this.writableEnded = false;
    this.written = [];
    this.keepAliveCalls = [];
  }

  setKeepAlive(enable, delay) {
    this.keepAliveCalls.push({ enable, delay });
  }

  write(data, cb) {
    this.written.push(data);
    if (typeof cb === "function") cb(null);
    return true;
  }

  end(data) {
    if (data !== undefined) {
      this.written.push(data);
    }
    this.writableEnded = true;
    this.writable = false;
  }

  destroy() {
    this.destroyed = true;
    this.writable = false;
    this.writableEnded = true;
  }
}

describe("containsBinary", () => {
  it("allows printable ASCII, tab, CR, LF, and valid multi-byte UTF-8", () => {
    assert.equal(containsBinary("HELLO WORLD 123 !@#$%^&*()"), false);
    assert.equal(containsBinary("line1\tcol2\r\nline2\n"), false);
    assert.equal(containsBinary("中文測試 🚀 日本語"), false);
    assert.equal(containsBinary(""), false);
  });

  it("flags ASCII control characters, C1 controls, and U+FFFD", () => {
    const samples = [
      "\x00",
      "\x07",
      "\x08",
      "\x0B",
      "\x0C",
      "\x0E",
      "\x1B",
      "\x1F",
      "\x7F",
      "\u0080",
      "\u009B",
      "\u009F",
      "\uFFFD",
      "prefix\x00suffix",
    ];
    for (const s of samples) {
      assert.equal(containsBinary(s), true, `expected binary for ${JSON.stringify(s)}`);
    }
  });

  it("returns false for non-string values", () => {
    assert.equal(containsBinary(null), false);
    assert.equal(containsBinary(undefined), false);
    assert.equal(containsBinary(123), false);
    assert.equal(containsBinary(Buffer.from([0x00])), false);
  });
});

describe("createLineBuffer binary detection", () => {
  it("decodes valid multi-byte UTF-8 split across TCP chunks without flagging binary", () => {
    const lines = [];
    let binaryCalls = 0;
    const lb = createLineBuffer((line) => lines.push(line), {
      onBinary() {
        binaryCalls++;
        return true;
      },
    });

    const payload = Buffer.from("中文測試\n", "utf8");
    // Split in the middle of the first 3-byte UTF-8 character
    lb.feed(payload.subarray(0, 2));
    lb.feed(payload.subarray(2));
    lb.flush();

    assert.equal(binaryCalls, 0);
    assert.deepEqual(lines, ["中文測試"]);
  });

  it("stops immediately on feed when onBinary returns true", () => {
    const lines = [];
    const lengths = [];
    const lb = createLineBuffer((line) => lines.push(line), {
      onBinary(len) {
        lengths.push(len);
        return true;
      },
    });

    lb.feed(Buffer.from("valid line\n"));
    assert.deepEqual(lines, ["valid line"]);

    lb.feed(Buffer.from("JRMI"));
    lb.feed(Buffer.from([0x00, 0x02, 0x4b, 0x0a]));
    lb.feed(Buffer.from("after drop\n"));
    lb.flush();

    assert.deepEqual(lengths, [8]);
    assert.deepEqual(lines, ["valid line"]);
  });

  it("continues splitting lines when onBinary returns false", () => {
    const lines = [];
    let binaryCalls = 0;
    const lb = createLineBuffer((line) => lines.push(line), {
      onBinary() {
        binaryCalls++;
        return false;
      },
    });

    lb.feed(Buffer.from("ok1\n\x00bad\nok2\n", "latin1"));
    lb.flush();

    assert.equal(binaryCalls, 1);
    assert.deepEqual(lines, ["ok1", "\x00bad", "ok2"]);
  });

  it("detects EOF-truncated invalid UTF-8 on flush and emits no line when stopped", () => {
    const lines = [];
    const lengths = [];
    const lb = createLineBuffer((line) => lines.push(line), {
      onBinary(len) {
        lengths.push(len);
        return true;
      },
    });

    lb.feed(Buffer.from([0xe6, 0xb8]));
    assert.equal(lengths.length, 0);

    lb.flush();
    assert.equal(lengths.length, 1);
    assert.ok(lengths[0] > 0);
    assert.deepEqual(lines, []);
  });
});

describe("connection handlers binary protection", () => {
  const originalConsoleLog = console.log;
  const originalConsoleError = console.error;
  let capturedLogs = [];
  let trackedSockets = [];
  let observerAdminSocket = null;

  const trackSocket = (addr) => {
    const s = new MockSocket(addr);
    trackedSockets.push(s);
    return s;
  };

  beforeEach(() => {
    capturedLogs = [];
    trackedSockets = [];
    console.log = (...args) => {
      capturedLogs.push(args.join(" "));
    };
    console.error = () => {};

    observerAdminSocket = trackSocket("::ffff:10.0.0.1");
    handleAdminConnection(observerAdminSocket);
    capturedLogs = [];
    observerAdminSocket.written = [];
  });

  afterEach(() => {
    for (const s of trackedSockets) {
      if (!s.destroyed) {
        s.destroy();
      }
      s.emit("close", false);
    }
    state.sessions.clear();
    state.admins.clear();
    console.log = originalConsoleLog;
    console.error = originalConsoleError;
  });

  const assertNoBinaryInOutputs = () => {
    for (const line of capturedLogs) {
      assert.equal(
        containsBinary(line),
        false,
        `stdout log contained binary: ${JSON.stringify(line)}`,
      );
    }
    for (const msg of observerAdminSocket.written) {
      assert.equal(
        containsBinary(String(msg)),
        false,
        `admin broadcast contained binary: ${JSON.stringify(msg)}`,
      );
    }
  };

  it("drops unauthenticated RC binary probes immediately without leaking raw bytes", () => {
    const probes = [
      {
        name: "TLS ClientHello",
        payload: Buffer.from([0x16, 0x03, 0x01, 0x00, 0x20, 0x01, 0x00, 0xff, 0xfe]),
      },
      {
        name: "MSSQL/TDS",
        payload: Buffer.from([0x12, 0x01, 0x00, 0x58, 0x00, 0x00]),
      },
      {
        name: "newline-less Java RMI",
        payload: Buffer.from("JRMI\x00\x02K", "latin1"),
      },
      {
        name: "HP PJL",
        payload: Buffer.from("\x1b%-12345X@PJL INFO ID\n", "utf8"),
      },
    ];

    for (const probe of probes) {
      capturedLogs = [];
      observerAdminSocket.written = [];
      const socket = trackSocket("::ffff:203.0.113.10");
      handleRemoteConnection(socket);

      socket.emit("data", probe.payload);

      assert.equal(socket.destroyed, true, `${probe.name} should destroy socket`);
      const dropLogs = capturedLogs.filter((l) =>
        l.includes(CONFIG.LOG_PREFIX.BINARY_DROP),
      );
      assert.equal(dropLogs.length, 1, `${probe.name} should emit one BINARY DROP log`);
      assert.match(
        dropLogs[0],
        new RegExp(
          `\\[BINARY DROP\\] ID:\\d+ ::ffff:203\\.0\\.113\\.10 \\(${probe.payload.length} bytes\\)$`,
        ),
      );
      assert.equal(
        capturedLogs.some((l) => l.includes(CONFIG.LOG_PREFIX.MSG_LINE)),
        false,
        `${probe.name} should not emit [MGS LINE]`,
      );
      assertNoBinaryInOutputs();
    }
  });

  it("drops unauthenticated RC when binary arrives in second chunk after ASCII prefix", () => {
    const socket = trackSocket("::ffff:203.0.113.11");
    handleRemoteConnection(socket);
    capturedLogs = [];
    observerAdminSocket.written = [];

    socket.emit("data", Buffer.from("JRMI"));
    assert.equal(socket.destroyed, false);

    socket.emit("data", Buffer.from([0x00, 0x02, 0x4b]));
    assert.equal(socket.destroyed, true);

    const dropLogs = capturedLogs.filter((l) =>
      l.includes(CONFIG.LOG_PREFIX.BINARY_DROP),
    );
    assert.equal(dropLogs.length, 1);
    assert.match(
      dropLogs[0],
      /\[BINARY DROP\] ID:\d+ ::ffff:203\.0\.113\.11 \(7 bytes\)$/,
    );
    assertNoBinaryInOutputs();
  });

  it("drops unauthenticated RC on end flush for truncated invalid UTF-8", () => {
    const socket = trackSocket("::ffff:203.0.113.12");
    handleRemoteConnection(socket);
    capturedLogs = [];
    observerAdminSocket.written = [];

    socket.emit("data", Buffer.from([0xc3]));
    assert.equal(socket.destroyed, false);

    socket.emit("end");
    assert.equal(socket.destroyed, true);

    const dropLogs = capturedLogs.filter((l) =>
      l.includes(CONFIG.LOG_PREFIX.BINARY_DROP),
    );
    assert.equal(dropLogs.length, 1);
    assert.equal(
      capturedLogs.some((l) => l.includes(CONFIG.LOG_PREFIX.MSG_LINE)),
      false,
    );
    assertNoBinaryInOutputs();
  });

  it("drops admin connection on binary payload without echoing drop log to offender", () => {
    const payloads = [
      Buffer.from("CMD\x00DROP", "latin1"),
      Buffer.from("\x1b[31mhi\n", "utf8"),
    ];

    for (const payload of payloads) {
      capturedLogs = [];
      observerAdminSocket.written = [];
      const badAdmin = trackSocket("::ffff:198.51.100.5");
      handleAdminConnection(badAdmin);
      badAdmin.written = [];
      const adminsBefore = state.admins.size;

      badAdmin.emit("data", payload);

      assert.equal(badAdmin.destroyed, true);
      assert.equal(state.admins.size, adminsBefore - 1);
      assert.equal(badAdmin.written.length, 0);

      const dropLogs = capturedLogs.filter((l) =>
        l.includes(CONFIG.LOG_PREFIX.BINARY_DROP),
      );
      assert.equal(dropLogs.length, 1);
      assert.match(
        dropLogs[0],
        new RegExp(
          `\\[BINARY DROP\\] ADMIN ::ffff:198\\.51\\.100\\.5 \\(${payload.length} bytes\\)$`,
        ),
      );
      assertNoBinaryInOutputs();
    }
  });

  it("accepts valid ASCII and multi-byte UTF-8 commands on admin connection", () => {
    const adminSocket = trackSocket("::ffff:10.0.0.2");
    handleAdminConnection(adminSocket);
    capturedLogs = [];
    observerAdminSocket.written = [];

    adminSocket.emit("data", Buffer.from("ls\n", "utf8"));
    adminSocket.emit("data", Buffer.from("ls 測試\n", "utf8"));

    assert.equal(adminSocket.destroyed, false);
    assert.equal(
      capturedLogs.some((l) => l.includes("[ADMIN] ls")),
      true,
    );
    assert.equal(
      capturedLogs.some((l) => l.includes("[ADMIN] ls 測試")),
      true,
    );
    assert.equal(
      capturedLogs.some((l) => l.includes(CONFIG.LOG_PREFIX.BINARY_DROP)),
      false,
    );
    assertNoBinaryInOutputs();
  });

  it("keeps authenticated RC alive, suppresses binary lines before trim, skips metadata regex, and processes valid lines", () => {
    const socket = trackSocket("::ffff:192.0.2.20");
    handleRemoteConnection(socket);
    const sessionId = state.sessionIdCounter;
    const session = state.sessions.get(sessionId);

    socket.emit("data", Buffer.from("8C:4F:00:A5:5C:7C\n", "utf8"));
    assert.equal(session.mac, "8C:4F:00:A5:5C:7C");
    capturedLogs = [];
    observerAdminSocket.written = [];

    const mixedChunk = Buffer.from(
      "FIRMWARE_VERSION=IGS03-v1\nFIRMWARE_VERSION=\x00evil\n\x0B\x0C\nTRACE=ok\n",
      "latin1",
    );
    socket.emit("data", mixedChunk);

    assert.equal(socket.destroyed, false);
    assert.equal(session.fwVer, "IGS03-v1");
    assert.equal(session.trace, "ok");

    assert.equal(
      capturedLogs.some((l) =>
        l.includes(`[MGS LINE][${sessionId}][8C4F00A55C7C] <binary omitted: 22 bytes>`),
      ),
      true,
    );
    assert.equal(
      capturedLogs.some((l) =>
        l.includes(`[MGS LINE][${sessionId}][8C4F00A55C7C] <binary omitted: 2 bytes>`),
      ),
      true,
    );
    assert.equal(
      capturedLogs.some((l) =>
        l.includes(`[MGS LINE][${sessionId}][8C4F00A55C7C] TRACE=ok`),
      ),
      true,
    );
    assert.equal(
      capturedLogs.some((l) => l.includes(CONFIG.LOG_PREFIX.BINARY_DROP)),
      false,
    );
    assertNoBinaryInOutputs();
  });
});
