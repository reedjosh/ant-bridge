import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { importBridgeModule } from "./helpers/pi-loader.mjs";

const { AcpDriver } = await importBridgeModule("src/acp/driver.ts");
const { loadConfig, saveConfig } = await importBridgeModule("src/config.ts");

const RELAY_SCRIPT = `
import net from "node:net";

const port = Number(process.env.FAKE_ACP_PORT);
const sock = net.createConnection({ host: "127.0.0.1", port });
sock.setEncoding("utf8");
process.stdin.setEncoding("utf8");

let connected = false;
const queued = [];
let stdinBuf = "";

process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  const lines = stdinBuf.split("\\n");
  stdinBuf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    if (connected) sock.write(line + "\\n");
    else queued.push(line);
  }
});

sock.on("connect", () => {
  connected = true;
  while (queued.length > 0) sock.write(queued.shift() + "\\n");
});

let sockBuf = "";
sock.on("data", (chunk) => {
  sockBuf += chunk;
  const lines = sockBuf.split("\\n");
  sockBuf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    process.stdout.write(line + "\\n");
  }
});

sock.on("close", () => process.exit(0));
sock.on("error", () => process.exit(1));
`;

async function createFakeAcpServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-idle-recycle-"));
  const relayPath = path.join(tmpDir, "fake-acp-relay.mjs");
  const launcherPath = path.join(tmpDir, "fake-agy.sh");
  fs.writeFileSync(relayPath, RELAY_SCRIPT, "utf8");
  fs.writeFileSync(
    launcherPath,
    `#!/bin/sh\nexec "${process.execPath}" "${relayPath}" "$@"\n`,
    { mode: 0o755 },
  );

  const received = [];
  const sockets = new Set();
  let sessionCounter = 0;

  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    sockets.add(sock);
    let buf = "";
    const send = (frame) => {
      if (!sock.destroyed) sock.write(JSON.stringify(frame) + "\n");
    };
    sock.on("data", (chunk) => {
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        received.push(msg);
        if (msg.method === "initialize") {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: 1, agentInfo: { name: "fake-agy", version: "1.5.16" } },
          });
        } else if (msg.method === "session/new") {
          sessionCounter += 1;
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: `sess-${sessionCounter}`, configOptions: [] },
          });
        } else if (msg.method === "session/load") {
          send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
        } else if (msg.method === "session/set_config_option") {
          send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
        } else if (msg.method === "session/prompt") {
          const sid = msg.params.sessionId;
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
            },
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }
    });
    sock.on("close", () => sockets.delete(sock));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    launcherPath,
    port,
    received,
    activeSockets: () => sockets.size,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function runSimpleTurn(driver, cwd, conversationId) {
  const handle = await driver.run({
    prompt: "hello",
    cwd,
    model: "gemini-4-neon",
    mode: "accept-edits",
    skipPermissions: true,
    conversationId,
  });
  while ((await handle.next()) !== null) {
    // drain activities
  }
  return handle.outcome;
}

async function waitUntil(pred, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail("timed out waiting for condition");
}

test("idle ACP server is recycled after idleRecycleMs and next turn resumes via session/load", async () => {
  const harness = await createFakeAcpServer();
  const events = [];
  const driver = new AcpDriver({
    bin: harness.launcherPath,
    binArgs: ["acp"],
    extraEnv: { FAKE_ACP_PORT: String(harness.port) },
    idleRecycleMs: 120,
    log: (msg, data) => events.push({ msg, data }),
  });

  try {
    const out1 = await runSimpleTurn(driver, process.cwd());
    assert.equal(out1.status, "OK");
    assert.equal(out1.conversationId, "sess-1");
    assert.equal(driver.snapshot().state, "ready");
    assert.equal(driver.snapshot().stats.spawns, 1);

    await waitUntil(() => driver.snapshot().state === "idle" && driver.snapshot().pid === undefined);
    assert.equal(driver.snapshot().conversationId, "sess-1");
    assert.ok(events.some((e) => e.msg === "idle-recycle"));

    const out2 = await runSimpleTurn(driver, process.cwd(), out1.conversationId);
    assert.equal(out2.status, "OK");
    assert.equal(out2.conversationId, "sess-1");
    assert.equal(driver.snapshot().stats.spawns, 2);
    assert.equal(driver.snapshot().acp.sessionsLoaded, 1);
    assert.ok(
      harness.received.some((m) => m.method === "session/load" && m.params?.sessionId === "sess-1"),
    );
  } finally {
    await driver.close("shutdown");
    await harness.close();
  }
});

test("starting a new turn before idleRecycleMs reuses the existing ACP server", async () => {
  const harness = await createFakeAcpServer();
  const driver = new AcpDriver({
    bin: harness.launcherPath,
    binArgs: ["acp"],
    extraEnv: { FAKE_ACP_PORT: String(harness.port) },
    idleRecycleMs: 400,
  });

  try {
    const out1 = await runSimpleTurn(driver, process.cwd());
    const pid1 = driver.snapshot().pid;
    assert.ok(pid1);

    await new Promise((r) => setTimeout(r, 80));
    const out2 = await runSimpleTurn(driver, process.cwd(), out1.conversationId);
    assert.equal(out2.status, "OK");
    assert.equal(driver.snapshot().stats.spawns, 1);
    assert.equal(driver.snapshot().pid, pid1);
  } finally {
    await driver.close("shutdown");
    await harness.close();
  }
});

test("canIdleRecycle returning false defers recycling until background work clears", async () => {
  const harness = await createFakeAcpServer();
  let allowRecycle = false;
  const driver = new AcpDriver({
    bin: harness.launcherPath,
    binArgs: ["acp"],
    extraEnv: { FAKE_ACP_PORT: String(harness.port) },
    idleRecycleMs: 80,
    canIdleRecycle: () => allowRecycle,
  });

  try {
    const out1 = await runSimpleTurn(driver, process.cwd());
    assert.equal(out1.status, "OK");

    await new Promise((r) => setTimeout(r, 220));
    assert.equal(driver.snapshot().state, "ready");
    assert.ok(driver.snapshot().pid);

    allowRecycle = true;
    await waitUntil(() => driver.snapshot().state === "idle" && driver.snapshot().pid === undefined);
  } finally {
    await driver.close("shutdown");
    await harness.close();
  }
});

test("idleRecycleMin config defaults to 20, persists via saveConfig, and honors AGY_IDLE_RECYCLE_MIN", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ant-cfg-idle-"));
  const cfgPath = path.join(tmpDir, "config.json");
  const prevEnv = process.env.AGY_IDLE_RECYCLE_MIN;
  try {
    delete process.env.AGY_IDLE_RECYCLE_MIN;
    assert.equal(loadConfig(cfgPath).idleRecycleMin, 20);

    saveConfig({ idleRecycleMin: 15 }, cfgPath);
    assert.equal(loadConfig(cfgPath).idleRecycleMin, 15);

    saveConfig({ idleRecycleMin: 0 }, cfgPath);
    assert.equal(loadConfig(cfgPath).idleRecycleMin, 0);

    process.env.AGY_IDLE_RECYCLE_MIN = "45";
    assert.equal(loadConfig(cfgPath).idleRecycleMin, 45);
  } finally {
    if (prevEnv === undefined) delete process.env.AGY_IDLE_RECYCLE_MIN;
    else process.env.AGY_IDLE_RECYCLE_MIN = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
