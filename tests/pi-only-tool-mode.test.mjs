import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { importBridgeModule, jiti } from "./helpers/pi-loader.mjs";

const { cleanupSessionResources } = await jiti.import("@earendil-works/pi-ai");
const { loadConfig, saveConfig } = await importBridgeModule("src/config.ts");
const { default: registerExtension } = await importBridgeModule("extensions/index.ts");
const {
  bridgedPiTools,
  bridgedTranscriptTools,
  formatCompactToolSchemas,
} = await importBridgeModule("src/bridge-catalog.ts");
const {
  PI_ONLY_AGENT_NAME,
  acpSessionHomeDir,
  buildPiOnlyAgentMarkdown,
  removeStagedAcpHome,
  stageAcpHome,
} = await importBridgeModule("src/acp/home.ts");
const { AcpConnection } = await importBridgeModule("src/acp/connection.ts");
const {
  DELEGATION_ESCALATE_MS,
  PI_ONLY_TOOL_PRIORITY_NOTE,
  TOOL_PRIORITY_NOTE,
  buildFullPrompt,
  defaultEscalateAfterMs,
} = await importBridgeModule("src/provider.ts");

test("loadConfig and saveConfig support toolMode with hybrid default and AGY_TOOL_MODE override", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ant-bridge-toolmode-cfg-"));
  const cfgPath = path.join(tmp, "config.json");
  const prevEnv = process.env.AGY_TOOL_MODE;
  delete process.env.AGY_TOOL_MODE;
  try {
    assert.equal(loadConfig(cfgPath).toolMode, "hybrid");
    const saved = saveConfig({ toolMode: "pi-only" }, cfgPath);
    assert.equal(saved.toolMode, "pi-only");
    assert.equal(loadConfig(cfgPath).toolMode, "pi-only");

    process.env.AGY_TOOL_MODE = "hybrid";
    assert.equal(loadConfig(cfgPath).toolMode, "hybrid");

    process.env.AGY_TOOL_MODE = "pi-only";
    assert.equal(loadConfig(cfgPath).toolMode, "pi-only");
  } finally {
    if (prevEnv === undefined) delete process.env.AGY_TOOL_MODE;
    else process.env.AGY_TOOL_MODE = prevEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("bridgedPiTools and bridgedTranscriptTools include core file/shell builtins in pi-only mode", () => {
  const all = [
    { name: "read", sourceInfo: { path: "builtin:read", source: "builtin" } },
    { name: "bash", sourceInfo: { path: "builtin:bash", source: "builtin" } },
    { name: "edit", sourceInfo: { path: "builtin:edit", source: "builtin" } },
    { name: "write", sourceInfo: { path: "builtin:write", source: "builtin" } },
    { name: "codemode", sourceInfo: { path: "builtin:codemode", source: "builtin" } },
    { name: "subagent", sourceInfo: { path: "npm:pi-subagents", source: "npm" } },
  ];
  const active = all.map((t) => t.name);

  assert.deepEqual(
    bridgedPiTools(all, active, "all", new Set(), "hybrid").map((t) => t.name),
    ["codemode", "subagent"],
  );
  assert.deepEqual(
    bridgedPiTools(all, active, "all", new Set(), "pi-only").map((t) => t.name),
    ["read", "bash", "edit", "write", "codemode", "subagent"],
  );
  assert.deepEqual(
    bridgedTranscriptTools(all, "all", "hybrid").map((t) => t.name),
    ["codemode", "subagent"],
  );
  assert.deepEqual(
    bridgedTranscriptTools(all, "all", "pi-only").map((t) => t.name),
    ["read", "bash", "edit", "write", "codemode", "subagent"],
  );
});

test("formatCompactToolSchemas prioritizes core builtins, expands nested shapes, and groups namespaced servers", () => {
  const tools = [
    {
      name: "subagent",
      description: "Launch a child agent",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string" },
          workflow: { type: "string", enum: ["single", "parallel"] },
        },
        required: ["prompt"],
      },
    },
    {
      name: "edit",
      description: "Make precise file edits",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          edits: {
            type: "array",
            items: {
              type: "object",
              properties: { oldText: { type: "string" }, newText: { type: "string" } },
              required: ["oldText", "newText"],
            },
          },
        },
        required: ["path", "edits"],
      },
    },
    {
      name: "read",
      description: "Read file contents",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, offset: { type: "number" } },
        required: ["path"],
      },
    },
    {
      name: "mcp__linear__get_issue",
      description: "Fetch a Linear issue",
      parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    },
  ];
  const text = formatCompactToolSchemas(tools, "pi-bridge");
  assert.ok(text.includes('Server "pi-bridge":'));
  assert.ok(text.includes("- read(path: string, offset?: number): Read file contents"));
  assert.ok(
    text.includes(
      "- edit(path: string, edits: { oldText: string, newText: string }[]): Make precise file edits",
    ),
  );
  assert.ok(
    text.includes('- subagent(prompt: string, workflow?: "single"|"parallel"): Launch a child agent'),
  );
  assert.ok(text.includes('Server "pi-bridge-linear":'));
  assert.ok(text.includes("- get_issue(id: string): Fetch a Linear issue"));
  assert.ok(text.indexOf("- read(") < text.indexOf("- subagent("));
});

test("stageAcpHome stages stable per-process and slotted homes, refreshes in place, and isolates concurrent slots", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ant-bridge-pionly-home-"));
  try {
    const geminiHome = path.join(tmp, "gemini");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(path.join(geminiHome, "config", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(geminiHome, "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          "pi-bridge": { url: "http://127.0.0.1:9999/stale" },
          "user-server": { url: "https://example.com/mcp" },
        },
      }),
    );
    fs.writeFileSync(path.join(geminiHome, "config", "agents", "other.md"), "# global\n");

    const agentMd = buildPiOnlyAgentMarkdown('Server "pi-bridge":\n  - read(path: string)');
    const staged = stageAcpHome({
      geminiHome,
      parentDir: stateDir,
      perSession: true,
      extraMcpServers: {
        "pi-bridge": { url: "http://127.0.0.1:43210/mcp", headers: { "x-bridge-token": "tok" } },
      },
      agentDefinition: { name: PI_ONLY_AGENT_NAME, content: agentMd },
    });

    assert.equal(staged, acpSessionHomeDir(stateDir));
    assert.equal(path.basename(staged), `acp-home-${process.pid}`);
    const appDataLink = path.join(staged, "antigravity-cli");
    const firstLinkIno = fs.lstatSync(appDataLink).ino;
    assert.equal(
      fs.realpathSync(appDataLink),
      fs.realpathSync(path.join(geminiHome, "antigravity-cli")),
    );

    const mcpCfg = JSON.parse(fs.readFileSync(path.join(staged, "config", "mcp_config.json"), "utf8"));
    assert.deepEqual(mcpCfg.mcpServers["pi-bridge"], {
      url: "http://127.0.0.1:43210/mcp",
      headers: { "x-bridge-token": "tok" },
    });
    assert.deepEqual(mcpCfg.mcpServers["user-server"], { url: "https://example.com/mcp" });

    const stagedAgent = fs.readFileSync(
      path.join(staged, "config", "agents", `${PI_ONLY_AGENT_NAME}.md`),
      "utf8",
    );
    assert.ok(stagedAgent.includes("tools: [read_file]"));
    assert.ok(stagedAgent.includes("inheritMcp: true"));
    assert.ok(stagedAgent.includes("- read(path: string)"));
    assert.equal(fs.existsSync(path.join(staged, "config", "agents", "other.md")), false);

    // Re-staging in place keeps the same path and symlink inode while atomically refreshing config/agent.
    const updatedAgentMd = buildPiOnlyAgentMarkdown('Server "pi-bridge":\n  - bash(command: string)');
    const restaged = stageAcpHome({
      geminiHome,
      parentDir: stateDir,
      perSession: true,
      extraMcpServers: {
        "pi-bridge": { url: "http://127.0.0.1:43211/mcp", headers: { "x-bridge-token": "tok2" } },
      },
      agentDefinition: { name: PI_ONLY_AGENT_NAME, content: updatedAgentMd },
    });
    assert.equal(restaged, staged);
    assert.equal(fs.lstatSync(appDataLink).ino, firstLinkIno);
    const updatedMcp = JSON.parse(fs.readFileSync(path.join(restaged, "config", "mcp_config.json"), "utf8"));
    assert.deepEqual(updatedMcp.mcpServers["pi-bridge"], {
      url: "http://127.0.0.1:43211/mcp",
      headers: { "x-bridge-token": "tok2" },
    });
    const refreshedAgent = fs.readFileSync(
      path.join(restaged, "config", "agents", `${PI_ONLY_AGENT_NAME}.md`),
      "utf8",
    );
    assert.ok(refreshedAgent.includes("- bash(command: string)"));
    assert.equal(refreshedAgent.includes("- read(path: string)"), false);

    // A slotted driver gets an isolated path that is also stable across re-stages.
    const childStaged = stageAcpHome({
      geminiHome,
      parentDir: stateDir,
      perSession: true,
      sessionSlot: "c1",
      extraMcpServers: {
        [`pi-bridge-s${process.pid}-c1`]: { url: "http://127.0.0.1:43212/mcp" },
      },
      agentDefinition: { name: PI_ONLY_AGENT_NAME, content: agentMd },
    });
    assert.equal(childStaged, acpSessionHomeDir(stateDir, "c1"));
    assert.equal(path.basename(childStaged), `acp-home-${process.pid}-c1`);
    assert.notEqual(childStaged, staged);
    assert.equal(
      stageAcpHome({
        geminiHome,
        parentDir: stateDir,
        perSession: true,
        sessionSlot: "c1",
      }),
      childStaged,
    );

    removeStagedAcpHome(childStaged);
    assert.equal(fs.existsSync(childStaged), false);
    assert.equal(fs.existsSync(staged), true);

    removeStagedAcpHome(staged);
    assert.equal(fs.existsSync(staged), false);
    assert.equal(fs.existsSync(path.join(geminiHome, "config", "agents", "other.md")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("defaultEscalateAfterMs grants bash/powershell 120s and buildFullPrompt switches note in pi-only mode", () => {
  assert.equal(defaultEscalateAfterMs("bash"), DELEGATION_ESCALATE_MS);
  assert.equal(defaultEscalateAfterMs("powershell"), DELEGATION_ESCALATE_MS);

  assert.equal(/[^\x20-\x7E]/.test(PI_ONLY_TOOL_PRIORITY_NOTE), false);
  assert.doesNotMatch(PI_ONLY_TOOL_PRIORITY_NOTE, /  /);

  const hybridPrompt = buildFullPrompt("Rules.", "", "Hi", "hybrid");
  assert.ok(hybridPrompt.includes(TOOL_PRIORITY_NOTE));
  assert.equal(hybridPrompt.includes(PI_ONLY_TOOL_PRIORITY_NOTE), false);

  const piOnlyPrompt = buildFullPrompt("Rules.", "", "Hi", "pi-only");
  assert.ok(piOnlyPrompt.includes(PI_ONLY_TOOL_PRIORITY_NOTE));
  assert.equal(piOnlyPrompt.includes(TOOL_PRIORITY_NOTE), false);
});

test("AcpConnection forwards dynamic --agent and preserves stable per-session staged home across respawns", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ant-bridge-pionly-conn-"));
  const geminiHome = path.join(tmp, "gemini");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(path.join(geminiHome, "config"), { recursive: true });
  const argsOut = path.join(tmp, "argv.json");
  const fakeServer = path.join(tmp, "fake-acp.mjs");
  fs.writeFileSync(
    fakeServer,
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import readline from "node:readline";',
      `fs.writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify(process.argv.slice(2)));`,
      'const idx = process.argv.indexOf("--gemini-dir");',
      'const geminiDir = idx >= 0 ? process.argv[idx + 1] : "";',
      "const rl = readline.createInterface({ input: process.stdin });",
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    const offloaded = path.join(geminiDir, "antigravity-cli", "brain", "conv-1", ".system_generated", "steps", "1", "output.txt");',
      "    fs.mkdirSync(path.dirname(offloaded), { recursive: true });",
      '    if (!fs.existsSync(offloaded)) fs.writeFileSync(offloaded, "step-1-offloaded");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "fake", version: "1.5.18" } } }) + "\\n");',
      "  }",
      "});",
    ].join("\n"),
  );

  const runCycle = async (port, schemaLine) => {
    let exited;
    const exitDone = new Promise((r) => {
      exited = r;
    });
    const conn = new AcpConnection({
      cwd: tmp,
      bin: process.execPath,
      binArgs: [fakeServer],
      isolateHome: () => ({
        geminiHome,
        parentDir: stateDir,
        perSession: true,
        extraMcpServers: {
          "pi-bridge": { url: `http://127.0.0.1:${port}/mcp`, headers: { "x-bridge-token": `tok-${port}` } },
        },
        agentDefinition: {
          name: PI_ONLY_AGENT_NAME,
          content: buildPiOnlyAgentMarkdown(schemaLine),
        },
      }),
      agent: () => PI_ONLY_AGENT_NAME,
      log: () => {},
      onUpdate: () => {},
      onExit: () => exited(),
    });
    await conn.start();
    const argv = JSON.parse(fs.readFileSync(argsOut, "utf8"));
    const geminiIdx = argv.indexOf("--gemini-dir");
    assert.ok(geminiIdx >= 0);
    const stagedDir = argv[geminiIdx + 1];
    const agentIdx = argv.indexOf("--agent");
    assert.equal(argv[agentIdx + 1], PI_ONLY_AGENT_NAME);

    conn.kill();
    await exitDone;
    return stagedDir;
  };

  try {
    const stagedDir1 = await runCycle(44001, 'Server "pi-bridge":\n  - read(path: string)');
    assert.equal(stagedDir1, acpSessionHomeDir(stateDir));
    assert.equal(fs.existsSync(stagedDir1), true);

    const offloadedViaStaged = path.join(
      stagedDir1,
      "antigravity-cli",
      "brain",
      "conv-1",
      ".system_generated",
      "steps",
      "1",
      "output.txt",
    );
    const offloadedUrl = pathToFileURL(offloadedViaStaged).href;
    assert.equal(fs.readFileSync(fileURLToPath(offloadedUrl), "utf8"), "step-1-offloaded");

    // Respawning after kill/stall reuses the exact same staged home path and refreshes config in place.
    const stagedDir2 = await runCycle(44002, 'Server "pi-bridge":\n  - edit(path: string)');
    assert.equal(stagedDir2, stagedDir1);
    assert.equal(fs.readFileSync(fileURLToPath(offloadedUrl), "utf8"), "step-1-offloaded");
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(stagedDir2, "config", "mcp_config.json"), "utf8"));
    assert.equal(mcpCfg.mcpServers["pi-bridge"].url, "http://127.0.0.1:44002/mcp");
    const agentMd = fs.readFileSync(
      path.join(stagedDir2, "config", "agents", `${PI_ONLY_AGENT_NAME}.md`),
      "utf8",
    );
    assert.ok(agentMd.includes("- edit(path: string)"));
    assert.equal(agentMd.includes("- read(path: string)"), false);

    removeStagedAcpHome(stagedDir2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("process exit cleans up per-session staged acp-home directories automatically", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ant-bridge-exit-home-"));
  try {
    const geminiHome = path.join(tmp, "gemini");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(path.join(geminiHome, "config"), { recursive: true });
    const loaderUrl = pathToFileURL(path.resolve("tests/helpers/pi-loader.mjs")).href;
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `import fs from "node:fs";`,
          `import { importBridgeModule } from ${JSON.stringify(loaderUrl)};`,
          `const { stageAcpHome } = await importBridgeModule("src/acp/home.ts");`,
          `const staged = stageAcpHome({ geminiHome: ${JSON.stringify(geminiHome)}, parentDir: ${JSON.stringify(stateDir)}, perSession: true });`,
          `if (!fs.existsSync(staged)) throw new Error("not staged");`,
          `process.stdout.write(staged);`,
        ].join("\n"),
      ],
      { encoding: "utf8" },
    );
    assert.equal(child.status, 0, child.stderr);
    const stagedPath = child.stdout.trim();
    assert.match(path.basename(stagedPath), /^acp-home-\d+$/);
    assert.equal(fs.existsSync(stagedPath), false);
    assert.equal(fs.existsSync(path.join(stateDir, "acp-homes")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extension isolates concurrent in-process child staged homes in pi-only mode and cleans child slot on dispose", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ant-bridge-pionly-ext-"));
  const fakeHome = path.join(tmp, "home");
  const agentDir = path.join(tmp, "agent");
  const spawnLog = path.join(tmp, "spawns.jsonl");
  const fakeAgyScript = path.join(tmp, "fake-agy.mjs");
  const launcher = path.join(tmp, "fake-agy.sh");
  fs.mkdirSync(path.join(fakeHome, ".gemini", "config"), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    fakeAgyScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'if (process.argv[2] === "models") { process.stdout.write("gemini-4-carbon-high  Gemini 4 Carbon (High)\\n"); process.exit(0); }',
      'if (process.argv[2] === "--version") { process.stdout.write("1.5.18\\n"); process.exit(0); }',
      'const idx = process.argv.indexOf("--gemini-dir");',
      'const geminiDir = idx >= 0 ? process.argv[idx + 1] : "";',
      `fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ geminiDir, argv: process.argv.slice(2) }) + "\\n");`,
      "let sid = 0;",
      "const rl = readline.createInterface({ input: process.stdin });",
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "fake-agy", version: "1.5.18" } } }) + "\\n");',
      '  } else if (msg.method === "session/new") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `s-${++sid}`, configOptions: [] } }) + "\\n");',
      '  } else if (msg.method === "session/set_config_option" || msg.method === "session/load") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } }) + "\\n");',
      '  } else if (msg.method === "session/prompt") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");',
      "  }",
      "});",
    ].join("\n"),
  );
  fs.writeFileSync(
    launcher,
    `#!/bin/sh\nexec "${process.execPath}" "${fakeAgyScript}" "$@"\n`,
    { mode: 0o755 },
  );

  const prevHome = process.env.HOME;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevAgyBin = process.env.AGY_BIN;
  const prevSubagentChild = process.env.PI_SUBAGENT_CHILD;
  const prevToolMode = process.env.AGY_TOOL_MODE;
  process.env.HOME = fakeHome;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.AGY_BIN = launcher;
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.AGY_TOOL_MODE;

  const handlers = new Map();
  const providers = new Map();
  const mockTools = [
    {
      name: "read",
      description: "Read file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      sourceInfo: { source: "builtin", path: "builtin:read" },
    },
  ];
  const mockPi = {
    registerProvider(id, spec) {
      providers.set(id, spec);
    },
    registerCommand() {},
    registerTool() {},
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getAllTools: () => mockTools,
    getActiveTools: () => mockTools.map((t) => t.name),
    getCommands: () => [],
    appendEntry() {},
    sendMessage() {},
    events: { emit() {}, on() {} },
  };
  const sessionCtx = {
    hasUI: false,
    mode: "print",
    cwd: tmp,
    ui: { theme: { fg: (_c, s) => s, bold: (s) => s }, notify() {}, setStatus() {} },
    isProjectTrusted: () => false,
    sessionManager: {
      getSessionId: () => "parent-pionly-sess",
      getCwd: () => tmp,
      getEntries: () => [],
      getBranch: () => [],
    },
  };

  try {
    saveConfig({ bridgeTools: "all", toolMode: "pi-only" });
    await registerExtension(mockPi);
    for (const fn of handlers.get("session_start") ?? []) {
      await fn({ type: "session_start", reason: "startup" }, sessionCtx);
    }

    const provider = providers.get("antigravity");
    const model = provider.models[0];
    const parentTurn = provider.streamSimple(
      model,
      { messages: [{ role: "user", content: "Parent turn", timestamp: 1 }] },
      { cwd: tmp, sessionId: "parent-pionly-sess" },
    );
    const childTurn = provider.streamSimple(
      model,
      {
        messages: [
          {
            role: "system",
            content: "Child system",
            toolsAdded: [{ name: "read", description: "Read file" }],
            timestamp: 0,
          },
          { role: "user", content: "Child turn", timestamp: 2 },
        ],
      },
      { cwd: tmp, sessionId: "child-pionly-1" },
    );

    const [parentRes, childRes] = await Promise.all([parentTurn.result(), childTurn.result()]);
    assert.equal(parentRes.stopReason, "stop");
    assert.equal(childRes.stopReason, "stop");

    const spawns = fs
      .readFileSync(spawnLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const stateDir = path.join(agentDir, "antigravity-bridge");
    const primaryHome = acpSessionHomeDir(stateDir);
    const childHome = acpSessionHomeDir(stateDir, "c1");
    assert.deepEqual(
      spawns.map((s) => s.geminiDir).sort(),
      [primaryHome, childHome].sort(),
    );

    const primaryMcp = JSON.parse(
      fs.readFileSync(path.join(primaryHome, "config", "mcp_config.json"), "utf8"),
    );
    const childMcp = JSON.parse(
      fs.readFileSync(path.join(childHome, "config", "mcp_config.json"), "utf8"),
    );
    assert.ok(primaryMcp.mcpServers["pi-bridge"]);
    assert.equal(primaryMcp.mcpServers[`pi-bridge-s${process.pid}-c1`], undefined);
    assert.ok(childMcp.mcpServers[`pi-bridge-s${process.pid}-c1`]);
    assert.equal(childMcp.mcpServers["pi-bridge"], undefined);

    // Disposing the child session removes only the child's slotted home, preserving primary acp-home-<pid>.
    cleanupSessionResources("child-pionly-1");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fs.existsSync(childHome), false);
    assert.equal(fs.existsSync(primaryHome), true);
  } finally {
    for (const fn of handlers.get("session_shutdown") ?? []) {
      await fn({ type: "session_shutdown" }, sessionCtx);
    }
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevAgyBin;
    if (prevSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevSubagentChild;
    if (prevToolMode === undefined) delete process.env.AGY_TOOL_MODE;
    else process.env.AGY_TOOL_MODE = prevToolMode;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
