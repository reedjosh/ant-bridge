import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bridgeStateDir } from "../agy-paths.js";
import { PI_BRIDGE_SERVER_RE } from "../bridge-catalog.js";
import { isPidAlive } from "../mcp-server.js";

type McpConfig = { mcpServers: Record<string, unknown> };

function record(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${label} must contain a JSON object`);
	}
	return value as Record<string, unknown>;
}

/** Tolerant read of global mcp_config.json: strips a UTF-8 BOM and treats a
 *  fresh-install 0-byte file as empty config. Missing files throw ENOENT. */
export function readGlobalMcpConfig(file: string): McpConfig {
	const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
	const parsed = raw.trim() === "" ? { mcpServers: {} } : JSON.parse(raw);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("mcp_config.json is not an object");
	}
	return parsed as McpConfig;
}

let tmpSeq = 0;

function writeFileAtomic(target: string, content: string, mode: number): void {
	const tmp = `${target}.${process.pid}.${++tmpSeq}.tmp`;
	try {
		fs.writeFileSync(tmp, content, { mode });
		if (process.platform !== "win32") fs.chmodSync(tmp, mode);
		fs.renameSync(tmp, target);
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// Best-effort cleanup of temp file.
		}
		throw err;
	}
}

function copyFileAtomic(source: string, target: string): void {
	try {
		if (fs.lstatSync(target).isDirectory()) {
			fs.rmSync(target, { recursive: true, force: true });
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	const tmp = `${target}.${process.pid}.${++tmpSeq}.tmp`;
	try {
		fs.copyFileSync(source, tmp);
		fs.renameSync(tmp, target);
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// Best-effort cleanup of temp file.
		}
		throw err;
	}
}

function ensureDirectoryLink(source: string, target: string): void {
	const resolvedSource = path.resolve(source);
	try {
		const stat = fs.lstatSync(target);
		if (stat.isSymbolicLink()) {
			const existing = fs.readlinkSync(target);
			if (path.resolve(path.dirname(target), existing) === resolvedSource) {
				return;
			}
		} else if (stat.isDirectory()) {
			fs.rmSync(target, { recursive: true, force: true });
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}

	const tmp = `${target}.${process.pid}.${++tmpSeq}.tmp`;
	try {
		fs.symlinkSync(resolvedSource, tmp, "junction");
		fs.renameSync(tmp, target);
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// Best-effort cleanup of temp symlink.
		}
		throw err;
	}
}

function removeEntry(entryPath: string): void {
	try {
		if (fs.lstatSync(entryPath).isDirectory()) {
			fs.rmSync(entryPath, { recursive: true, force: true });
		} else {
			fs.unlinkSync(entryPath);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
}

export function acpHomeDir(baseDir: string = bridgeStateDir()): string {
	return path.join(baseDir, "acp-home");
}

export function acpHomeStagingDir(baseDir: string = bridgeStateDir()): string {
	return path.join(baseDir, "acp-homes");
}

function normalizeSessionSlot(slot?: string): string | undefined {
	if (!slot) return undefined;
	const normalized = slot
		.trim()
		.replace(/[^a-zA-Z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return normalized.length > 0 ? normalized : undefined;
}

export function acpSessionHomeDir(
	baseDir: string = bridgeStateDir(),
	slot?: string,
	pid: number = process.pid,
): string {
	const safeSlot = normalizeSessionSlot(slot);
	const dirName = safeSlot ? `acp-home-${pid}-${safeSlot}` : `acp-home-${pid}`;
	return path.join(acpHomeStagingDir(baseDir), dirName);
}

export const PI_ONLY_AGENT_NAME = "pi-bridge";

/** Build the custom agent definition used in `pi-only` tool mode (`tools: [read_file]`,
 *  `inheritMcp: true`). MCP servers registered in the staged `config/mcp_config.json` are
 *  exposed via `call_mcp_tool`, while all native `agy` write/edit/shell/subagent/schedule/
 *  question tools are withheld. Native `read_file` stays enabled solely so the model can view
 *  images and `.system_generated/` files when `agy` offloads large MCP responses or media. */
export function buildPiOnlyAgentMarkdown(schemaSummary?: string): string {
	const lines = [
		"---",
		`name: ${PI_ONLY_AGENT_NAME}`,
		"description: Calls Pi tools over MCP (native read_file kept for images and offloaded MCP outputs)",
		"mainAgent: true",
		"subagent: false",
		"tools: [read_file]",
		"inheritMcp: true",
		"---",
		"Use call_mcp_tool to run workspace text/code reads, edits, writes, shell commands, extensions, MCP tools, subagents, and skills through Pi.",
		"Use native read_file ONLY to view image files (PNG, JPEG, WebP, GIF, screenshots) or .system_generated/ files that agy offloaded from a call_mcp_tool response (such as media_0.* or output.txt).",
		"Never call manage_task. If a bridged call returns STILL RUNNING with a callId, poll bridge_poll_result until it settles.",
	];
	if (schemaSummary && schemaSummary.trim().length > 0) {
		lines.push("", schemaSummary.trim());
	}
	lines.push("");
	return lines.join("\n");
}

export interface StagedMcpServerEntry {
	url: string;
	headers?: Record<string, string>;
}

export interface StageAcpHomeOptions {
	geminiHome?: string;
	parentDir?: string;
	stagingDir?: string;
	/** Stage under `<baseDir>/acp-homes/acp-home-<pid>/` (or `acp-home-<pid>-<slot>/` when
	 *  `sessionSlot` is set) so concurrent sessions/drivers do not collide on
	 *  `config/mcp_config.json` or `config/agents/`, while keeping the path stable across
	 *  connection respawns. */
	perSession?: boolean;
	/** Optional per-driver slot suffix (e.g. `c1` for an in-process child runtime) to isolate
	 *  concurrent drivers inside the same Pi process while keeping each driver's path stable. */
	sessionSlot?: string;
	/** Additional MCP server entries to write into the staged `config/mcp_config.json`. */
	extraMcpServers?: Record<string, StagedMcpServerEntry>;
	/** Optional custom agent markdown file to write under `<staged>/config/agents/<name>.md`. */
	agentDefinition?: { name: string; content: string };
}

const processStagedHomes = new Set<string>();
let exitCleanupRegistered = false;

function trackProcessStagedHome(staged: string): void {
	processStagedHomes.add(path.resolve(staged));
	if (exitCleanupRegistered) return;
	exitCleanupRegistered = true;
	process.once("exit", () => {
		for (const dir of [...processStagedHomes]) {
			removeStagedAcpHome(dir);
			const parent = path.dirname(dir);
			if (path.basename(parent) === "acp-homes") {
				try {
					fs.rmdirSync(parent);
				} catch {
					// Still holds other live acp-home-* entries or already removed.
				}
			}
		}
	});
}

/** Isolate `agy acp` from any stale `pi-bridge*` entries in ~/.gemini/config/mcp_config.json
 *  while linking ~/.gemini/antigravity-cli so OAuth credentials, brain conversations, and
 *  artifact/transcript file:// links persist across reloads and restarts. */
export function stageAcpHome(opts: StageAcpHomeOptions = {}): string {
	const geminiHome = opts.geminiHome ?? path.join(os.homedir(), ".gemini");
	const globalConfigDir = path.join(geminiHome, "config");
	const globalMcpPath = path.join(globalConfigDir, "mcp_config.json");
	let config: Record<string, unknown> = { mcpServers: {} };
	try {
		config = record(readGlobalMcpConfig(globalMcpPath), globalMcpPath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
			const detail = err instanceof Error ? err.message : String(err);
			throw new Error(`Cannot isolate inherited MCP config ${globalMcpPath}: ${detail}`);
		}
	}
	const servers = record(config.mcpServers ?? {}, `${globalMcpPath} mcpServers`);
	const filtered: Record<string, unknown> = Object.fromEntries(
		Object.entries(servers).filter(([name]) => !PI_BRIDGE_SERVER_RE.test(name)),
	);
	if (opts.extraMcpServers) {
		for (const [name, entry] of Object.entries(opts.extraMcpServers)) {
			filtered[name] = entry;
		}
	}

	const baseDir = opts.parentDir ?? opts.stagingDir ?? bridgeStateDir();
	const staged = opts.perSession
		? acpSessionHomeDir(baseDir, opts.sessionSlot)
		: acpHomeDir(baseDir);
	const stagedConfigDir = path.join(staged, "config");
	fs.mkdirSync(staged, { recursive: true, mode: 0o700 });
	if (opts.perSession) {
		trackProcessStagedHome(staged);
	}
	fs.mkdirSync(stagedConfigDir, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") {
		fs.chmodSync(staged, 0o700);
		fs.chmodSync(stagedConfigDir, 0o700);
	}

	writeFileAtomic(
		path.join(stagedConfigDir, "mcp_config.json"),
		JSON.stringify({ ...config, mcpServers: filtered }),
		0o600,
	);

	// Ensure the persistent antigravity-cli directory exists before symlinking so a brand-new
	// install always writes conversations and auth state inside ~/.gemini/antigravity-cli.
	const appData = path.join(geminiHome, "antigravity-cli");
	fs.mkdirSync(appData, { recursive: true, mode: 0o700 });
	sweepStaleChildMcpDirs(path.join(appData, "mcp"));
	ensureDirectoryLink(appData, path.join(staged, "antigravity-cli"));

	const instructions = path.join(geminiHome, "GEMINI.md");
	const stagedInstructions = path.join(staged, "GEMINI.md");
	let hasInstructions = false;
	try {
		hasInstructions = fs.statSync(instructions).isFile();
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	if (hasInstructions) {
		copyFileAtomic(instructions, stagedInstructions);
	} else {
		removeEntry(stagedInstructions);
	}

	const keepConfigEntries = new Set<string>(["mcp_config.json"]);
	if (opts.agentDefinition) {
		const agentsDir = path.join(stagedConfigDir, "agents");
		try {
			if (!fs.lstatSync(agentsDir).isDirectory()) {
				removeEntry(agentsDir);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		fs.mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
		if (process.platform !== "win32") fs.chmodSync(agentsDir, 0o700);
		const agentFile = `${opts.agentDefinition.name}.md`;
		writeFileAtomic(
			path.join(agentsDir, agentFile),
			opts.agentDefinition.content,
			0o600,
		);
		for (const existing of fs.readdirSync(agentsDir)) {
			if (existing === agentFile || /\.\d+\.\d+\.tmp$/.test(existing)) continue;
			removeEntry(path.join(agentsDir, existing));
		}
		keepConfigEntries.add("agents");
	}
	if (fs.existsSync(globalConfigDir)) {
		for (const entry of fs.readdirSync(globalConfigDir, { withFileTypes: true })) {
			if (entry.name === "mcp_config.json") continue;
			if (opts.agentDefinition && entry.name === "agents") continue;
			const source = path.join(globalConfigDir, entry.name);
			const target = path.join(stagedConfigDir, entry.name);
			let stat: fs.Stats | fs.Dirent = entry;
			if (entry.isSymbolicLink()) {
				try {
					stat = fs.statSync(source);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
					throw err;
				}
			}
			if (stat.isDirectory()) {
				ensureDirectoryLink(source, target);
				keepConfigEntries.add(entry.name);
			} else if (stat.isFile()) {
				copyFileAtomic(source, target);
				keepConfigEntries.add(entry.name);
			}
		}
	}
	for (const existing of fs.readdirSync(stagedConfigDir)) {
		if (keepConfigEntries.has(existing) || /\.\d+\.\d+\.tmp$/.test(existing)) continue;
		removeEntry(path.join(stagedConfigDir, existing));
	}

	return staged;
}

function sweepStagedAcpHomesDir(homesDir: string, alive: (pid: number) => boolean): void {
	let entries: string[];
	try {
		entries = fs.readdirSync(homesDir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (name === "acp-home") continue;
		const match = /^acp-home-(\d+)(?:-|$)/.exec(name);
		if (!match) continue;
		const pid = Number(match[1]);
		if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || alive(pid)) continue;
		removeStagedAcpHome(path.join(homesDir, name));
	}
}

export function sweepStaleChildMcpDirs(
	mcpDir: string,
	alive: (pid: number) => boolean = isPidAlive,
): void {
	let entries: string[];
	try {
		entries = fs.readdirSync(mcpDir);
	} catch {
		return;
	}
	for (const name of entries) {
		const match = /^pi-bridge-s(\d+)(?:-|$)/.exec(name);
		if (!match) continue;
		const pid = Number(match[1]);
		if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || alive(pid)) continue;
		const target = path.join(mcpDir, name);
		try {
			if (!fs.lstatSync(target).isDirectory()) continue;
			fs.rmSync(target, { recursive: true, force: true });
		} catch {
			// Best-effort sweep of dead child subagent MCP schema directory.
		}
	}
}

/** Remove `~/.gemini/antigravity-cli/mcp/<serverPrefix>*` directories when an in-process
 *  child session runtime disposes so long-lived parent sessions do not accumulate schemas. */
export function removeChildMcpDirsByPrefix(
	serverPrefix: string,
	geminiHome: string = path.join(os.homedir(), ".gemini"),
): void {
	if (!/^pi-bridge-s\d+-c\d+$/.test(serverPrefix)) return;
	const mcpDir = path.join(geminiHome, "antigravity-cli", "mcp");
	let entries: string[];
	try {
		entries = fs.readdirSync(mcpDir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (name !== serverPrefix && !name.startsWith(`${serverPrefix}-`)) continue;
		const target = path.join(mcpDir, name);
		try {
			if (!fs.lstatSync(target).isDirectory()) continue;
			fs.rmSync(target, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of disposed in-process child MCP schema directory.
		}
	}
}

export function sweepStaleAcpHomes(
	stateDir: string = bridgeStateDir(),
	alive: (pid: number) => boolean = isPidAlive,
): void {
	if (path.basename(stateDir) === "acp-homes") {
		sweepStagedAcpHomesDir(stateDir, alive);
		return;
	}

	const homesDir = acpHomeStagingDir(stateDir);
	sweepStagedAcpHomesDir(homesDir, alive);
	try {
		fs.rmdirSync(homesDir);
	} catch {
		// Missing or still holds live acp-home-* entries.
	}

	let entries: string[];
	try {
		entries = fs.readdirSync(stateDir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (name === "acp-home") continue;
		const match = /^agy-mcp-(\d+)$/.exec(name);
		if (!match) continue;
		const pid = Number(match[1]);
		if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || alive(pid)) continue;
		const target = path.join(stateDir, name);
		try {
			if (!fs.lstatSync(target).isDirectory()) continue;
			fs.rmSync(target, { recursive: true, force: true });
		} catch {
			// Best-effort sweep of legacy 1.x per-PID MCP directory.
		}
	}
}

export function removeStagedAcpHome(staged: string): void {
	const name = path.basename(staged);
	if (name !== "acp-home" && !name.startsWith("acp-home-")) return;
	processStagedHomes.delete(path.resolve(staged));
	try {
		if (!fs.lstatSync(staged).isDirectory()) return;
		fs.rmSync(staged, { recursive: true, force: true });
	} catch {
		// Explicit cleanup and startup sweeps are best-effort.
	}
}
