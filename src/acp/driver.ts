// AcpDriver: the ACP turn engine. Implements the same TurnDriver surface as
// the stream-json driver (see src/driver-types.ts) so provider.ts and
// the G9 round-trip store work unchanged.
//
// Engine differences vs stream-json, all verified live (docs/ACP-PROTOCOL-REFERENCE.md):
//   - no process recycle on profile drift: one server process, sessions
//     selected per turn via session/new / session/load
//   - model and thought_level are separate session/set_config_option calls
//   - config does NOT persist across server restarts: re-applied every turn
//   - session/load replays history as full-text notification pairs BEFORE its
//     response; the connection suppresses updates while loading
//   - session/cancel is a notification; teardown remains the safety net
//   - overall-timer pause uses remaining-budget semantics on G9 parks (never a
//     fresh cap); every park carries its own timeout (BRIDGE_TIMEOUT_MS)
//   - request_permission: skipPermissions turns answer the first allow option
//     synchronously; otherwise an optional human handler (extension dialog)
//     PARKS the request with the turn budget paused; no handler = deny
//     fail-closed. Approvals-mode parity: a permissionPolicy override maps
//     approvals.mode allow to the same synchronous auto path

import { randomUUID } from "node:crypto";
import { PI_BRIDGE_SERVER_RE } from "../bridge-catalog.js";
import type { UsageEstimate } from "../config.js";
import type { LogLevel } from "../daily-log.js";
import {
	AcpAuthError,
	AcpConnection,
	type AcpMcpServer,
	type AcpPermissionRequest,
} from "./connection.js";
import type { AcpPermissionHandler } from "./connection.js";
import type { StageAcpHomeOptions } from "./home.js";
import {
	callMcpServerArg,
	mapStopReason,
	mapUpdate,
	TextAccumulator,
	type AcpEditDiff,
	type AcpToolLocation,
} from "./events.js";
import { estimateTokens, synthesizeUsage } from "./usage-estimate.js";
import type {
	AgyUsage,
	DriverActivity,
	DriverSnapshot,
	DriverState,
	DriverTurnRequest,
	TurnDriver,
	TurnHandle,
	TurnOutcome,
} from "../driver-types.js";

const LIFECYCLE_LIMIT = 24;
const DEFAULT_STEER_GRACE_MS = 1_500;
const DEFAULT_CANCEL_SAFETY_MS = 10_000;

export interface AcpDriverOptions {
	/** agy CLI binary. Tests may substitute node with a fake-server script. */
	bin: string | (() => string);
	/** Extra argv (production: ["acp"]; tests: fake-server script). */
	binArgs?: string[] | (() => string[]);
	/** Native agy only: isolate inherited global MCP from other pi sessions. */
	isolateHome?: boolean | StageAcpHomeOptions | (() => boolean | StageAcpHomeOptions);
	/** Optional custom agent name passed via `--agent <name>`. */
	agent?: string | (() => string | undefined);
	extraEnv?: Record<string, string>;
	/** Bridge registration for session/new AND session/load. */
	mcpServers?: () => AcpMcpServer[];
	/** Gate B stopgap: how ACP turns synthesize usage while the server sends
	 *  none. A function is resolved per turn (follows live config, like bin).
	 *  Default "estimate". */
	usageEstimate?: UsageEstimate | (() => UsageEstimate);
	/** Human gate for ACP request_permission on non-skip turns. Forwarded to
	 *  the connection; the driver parks the turn budget around each call
	 *  (dialog time does not eat the deadline). */
	onPermissionRequest?: AcpPermissionHandler;
	/** Park budget for one permission dialog (tests shrink it). */
	permissionParkMs?: number;
	/** Default grace window (ms) for in-flight native tools on steer cancel (default 1500). */
	steerGraceMs?: number;
	/** Safety-net timeout (ms) after session/cancel before tearing down the server (default 10000). */
	cancelSafetyMs?: number;
	/** Between-turn idle window (ms) before killing an idle `agy acp` process to free memory
	 *  (0 or undefined disables). Next turn respawns and resumes via `session/load`. */
	idleRecycleMs?: number | (() => number);
	/** Optional predicate checked before idle-recycling the server (for example, deferring while
	 *  native background tasks are active). Returning false re-arms the idle recycle timer. */
	canIdleRecycle?: () => boolean;
	/** Standing policy consulted when the turn is not skipPermissions:
	 *  "auto" answers the first allow option synchronously, "deny" consults
	 *  the human handler or fail-closes. Default deny. */
	permissionPolicy?: () => "auto" | "deny";
	log?: (msg: string, data?: unknown, level?: LogLevel) => void;
}

interface ActiveTurn {
	id: string;
	request: DriverTurnRequest;
	sessionId: string;
	buffer: DriverActivity[];
	wake: (() => void)[];
	closed: boolean;
	resolve: (o: TurnOutcome) => void;
	outcome: Promise<TurnOutcome>;
	response: TextAccumulator;
	/** Usage-synthesis counters: per-delta token sums (estimate mode) and
	 *  delta counts (direct mode). Sums are taken per delta, never over the
	 *  joined text, so a word split across chunks stays two words. */
	textTokens: number;
	thoughtTokens: number;
	textDeltas: number;
	thoughtDeltas: number;
	/** Estimated once, not re-tokenized for every streaming delta. */
	estimatedInputTokens: number;
	/** Native tool_call batches seen this turn: parallel calls in one
	 *  inference collapse to one batch. A batch opens on the first tool_call
	 *  after model output (text/thought) and stays open until the next output
	 *  frame, so interleaved completions cannot split it. Proxies how many
	 *  times the model inferred; feeds the PromptResponse.usage context
	 *  correction (issue #12). */
	toolBatches: number;
	/** True between the first tool_call of an inference and the next model
	 *  output frame. tool-only inferences keep it open and merge into the
	 *  previous batch: the divisor shrinks, the total over-reads (safe). */
	toolBatchOpen: boolean;
	/** Last usage_update occupancy this turn. Authoritative over every
	 *  derived total; native agy 1.5.4 never sends it (probe 2026-11-10). */
	contextUsed: number | undefined;
	sawResult: boolean;
	/** True once the prompt RPC was issued. Abort before this point has
	 *  nothing to cancel: probing would risk a success-as-noop answer from a
	 *  future cancel-capable server stranding the turn in the safety-net
	 *  wait, so the driver tears down instead. */
	promptStarted: boolean;
	aborted: boolean;
	abortedBy: "signal" | "timer" | null;
	steered: boolean;
	steerCancelSent: boolean;
	steerGraceMs: number;
	steerGraceTimer?: ReturnType<typeof setTimeout>;
	steerSafetyTimer?: ReturnType<typeof setTimeout>;
	abortSafetyTimer?: ReturnType<typeof setTimeout>;
	parks: number;
	/** Wall-clock deadline of the overall timer; null while paused. */
	overallDeadline: number | null;
	overallRemainingMs: number | null;
	overallTimer?: ReturnType<typeof setTimeout>;
	idleTimer?: ReturnType<typeof setTimeout>;
	/** toolCallId -> tool name + args + optional location/diff (carried on
	 *  the pending tool_call frame; completed updates may omit them). */
	toolCalls: Map<
		string,
		{
			name: string;
			args: Record<string, unknown>;
			location?: AcpToolLocation;
			diff?: AcpEditDiff;
			mcpServer?: string;
		}
	>;
}

/** Map our config knobs onto ACP session modes. skipPermissions=false also
 *  fail-closes the in-connection permission handler (reject options), so the
 *  modes keep their server-side meaning. Provider plan turns are refused
 *  because agy does not enforce review-only writes. */
export function acpMode(mode: string, skipPermissions: boolean): string {
	if (skipPermissions) return "accept-edits";
	return mode === "plan" ? "plan" : mode === "accept-edits" ? "accept-edits" : "default";
}

export class AcpDriver implements TurnDriver {
	#opts: AcpDriverOptions;
	#state: DriverState = "idle";
	#conn: AcpConnection | undefined;
	#generation = 0;
	#active: ActiveTurn | undefined;
	#queueTail: Promise<void> = Promise.resolve();
	#lifecycle: string[] = [];
	#onTurnEnd: ((outcome: TurnOutcome) => void) | undefined;
	#stats = {
		spawns: 0,
		turns: 0,
		sessionsCreated: 0,
		sessionsLoaded: 0,
		kills: 0,
	};
	#serverVersion: string | undefined;
	#lastSessionId: string | undefined;
	#agentInfo: { name?: string; title?: string } | undefined;
	#idleRecycleTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(opts: AcpDriverOptions) {
		this.#opts = opts;
		this.#log("driver-created", { bin: typeof opts.bin === "function" ? "(resolved per turn)" : opts.bin });
	}

	get state(): DriverState {
		return this.#state;
	}

	get activeHandle(): TurnHandle | null {
		const t = this.#active;
		return t && !t.closed ? this.#makeHandle(t) : null;
	}

	set onTurnEnd(fn: ((outcome: TurnOutcome) => void) | undefined) {
		this.#onTurnEnd = fn;
	}

	/** Inject a synthetic activity into the live turn (bridge inbox). Parks the
	 *  turn: suspends the idle timer and pauses the overall deadline. */
	pushExternal(activity: DriverActivity): void {
		const t = this.#active;
		if (!t || t.closed) return;
		if (activity.type === "bridge_call") {
			t.parks += 1;
			this.#clearIdle(t);
			this.#pauseOverall(t);
			if (t.steered && !t.steerCancelSent) {
				if (t.steerGraceTimer) {
					clearTimeout(t.steerGraceTimer);
					t.steerGraceTimer = undefined;
				}
				t.steered = false;
			}
		}
		this.#emit(t, activity);
	}

	/** Interrupt a live non-parked turn so Pi can drain a queued steer message. */
	interruptForSteer(opts?: { toolGraceMs?: number }): boolean {
		const turn = this.#active;
		if (!turn || turn.closed || turn.aborted || turn.parks > 0) return false;
		if (turn.steered) return true;
		const graceMs = opts?.toolGraceMs ?? this.#opts.steerGraceMs ?? DEFAULT_STEER_GRACE_MS;
		turn.steered = true;
		turn.steerGraceMs = graceMs;
		this.#log("steer-interrupt-requested", {
			sessionId: turn.sessionId || null,
			promptStarted: turn.promptStarted,
			activeTools: turn.toolCalls.size,
			graceMs,
		});
		if (turn.promptStarted) {
			this.#dispatchSteerCancel(turn, graceMs);
		}
		return true;
	}

	/** Run the human permission dialog with the turn parked: same budget
	 *  semantics as bridge parks (dialog time does not consume the deadline).
	 *  The finally unparks the CAPTURED turn, never whatever is active at
	 *  exit: the turn can close mid-dialog (abort, server death) and a new
	 *  turn must not inherit this park's accounting. */
	async #parkForPermission(req: AcpPermissionRequest): Promise<string | null | undefined> {
		const t = this.#active;
		const parked = t !== undefined && !t.closed;
		if (parked) {
			t.parks += 1;
			this.#clearIdle(t);
			this.#pauseOverall(t);
		}
		try {
			return await this.#opts.onPermissionRequest!(req);
		} finally {
			if (parked && !t.closed && t.parks > 0) {
				t.parks -= 1;
				if (t.parks === 0) {
					this.#armIdle(t);
					this.#resumeOverall(t);
					this.#log("unparked");
				}
			}
		}
	}

	kickIdle(): void {
		const t = this.#active;
		if (!t || t.closed) return;
		if (t.parks > 0) t.parks -= 1;
		if (t.parks === 0) {
			this.#armIdle(t);
			this.#resumeOverall(t);
			this.#log("unparked");
		}
	}

	/** Turns are serialized; a parked turn stays open and the continuation
	 *  path uses reentry() (same contract as the stream-json driver). */
	run(request: DriverTurnRequest): Promise<TurnHandle> {
		let release!: () => void;
		const prev = this.#queueTail;
		this.#queueTail = new Promise<void>((r) => (release = r));
		return prev
			.then(() => this.#runExclusive(request))
			.then((handle) => {
				void handle.outcome.catch(() => {}).then(() => release());
				return handle;
			})
			.catch((err) => {
				release();
				throw err;
			});
	}

	reentry(): TurnHandle | null {
		return this.activeHandle;
	}

	#runExclusive(request: DriverTurnRequest): Promise<TurnHandle> {
		// No shutdown latch here: pi fires session_shutdown on /new, /resume and
		// /fork (not only process exit), so a closed driver must respawn on the
		// next turn instead of rejecting forever. Regression 2026-09-07:
		// /compact after a model switch failed with "ACP driver is shut down."
		if (request.signal?.aborted) return Promise.reject(new Error("aborted before start"));
		this.#clearIdleRecycleTimer();

		const turn = this.#createTurn(request);
		this.#active = turn;
		this.#state = "running";
		this.#stats.turns += 1;
		this.#log("turn-start", {
			model: request.model,
			effort: request.effort,
			mode: request.mode,
			conversation: request.conversationId ?? null,
			images: request.images?.length ?? 0,
			contextBlock: request.contextBlock ? true : undefined,
		});

		// Abort wiring first: a kill during session setup must still settle the
		// turn (Gate D teardown applies from the first request).
		if (request.signal) {
			const onAbort = () => void this.#abortTurn(turn);
			if (request.signal.aborted) {
				onAbort();
			} else {
				request.signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		// Execute asynchronously: the handle returns as soon as the prompt is
		// dispatched, and activities stream through next() (stream-json contract).
		void this.#executeTurn(turn).catch((err: unknown) => {
			this.#failTurn(turn, `ACP turn failed: ${describe(err)}`);
		});
		return Promise.resolve(this.#makeHandle(turn));
	}

	async #executeTurn(turn: ActiveTurn): Promise<void> {
		const request = turn.request;
		const conn = await this.#ensureConnection(request);

		// Session: load (resume) or create. Load failures fall back to a fresh
		// session — a missing conversation must not fail the turn (9.4).
		try {
			if (request.conversationId) {
				this.#log("session-load", { sessionId: request.conversationId });
				this.#stats.sessionsLoaded += 1;
				await conn.loadSession(request.conversationId, request.cwd);
				turn.sessionId = request.conversationId;
			} else {
				const created = await conn.newSession(request.cwd);
				turn.sessionId = created.sessionId;
				this.#stats.sessionsCreated += 1;
				this.#log("session-new", { sessionId: created.sessionId });
			}
		} catch (err) {
			if (turn.aborted) {
				this.#settle(turn, { status: "OK", aborted: true });
				return;
			}
			if (request.conversationId) {
				this.#log("session-load-failed-creating-fresh", {
					sessionId: request.conversationId,
					message: err instanceof Error ? err.message : String(err),
				});
				try {
					const created = await conn.newSession(request.cwd);
					turn.sessionId = created.sessionId;
					this.#stats.sessionsCreated += 1;
				} catch (err2) {
					this.#failTurn(turn, `ACP session failed: ${describe(err2)}`);
					return;
				}
			} else {
				this.#failTurn(turn, `ACP session failed: ${describe(err)}`);
				return;
			}
		}
		if (turn.closed) return;
		if (conn.nativeQuestionSeen) {
			this.#log("session-blocked-native-question", { sessionId: turn.sessionId });
			this.#settle(turn, {
				status: "ERROR",
				error: "Native ask_question blocked this ACP conversation; a fresh session is required.",
				retryInFreshSession: true,
			});
			return;
		}

		// Config: model + mode. Model failure fails the turn (wrong-model turns
		// are a parity break); mode failure is best-effort (auto policy makes
		// the modes converge anyway).
		try {
			await conn.setConfigOption(turn.sessionId, "model", request.model);
			if (request.effort) await conn.setConfigOption(turn.sessionId, "thought_level", request.effort);
		} catch (err) {
			this.#failTurn(turn, `ACP model selection failed: ${describe(err)}`);
			return;
		}
		try {
			await conn.setConfigOption(turn.sessionId, "mode", acpMode(request.mode, request.skipPermissions));
		} catch (err) {
			this.#log("mode-apply-failed", { message: describe(err) });
		}
		if (turn.closed) return;

		// Timers: overall (turn deadline, pause-aware) + idle (inactivity).
		this.#armOverall(turn);
		this.#armIdle(turn);
		// Estimates cover servers without exact PromptResponse.usage. Native
		// agy replaces them with exact counts when the prompt completes.
		this.#emitLiveEstimate(turn);

		// Prompt. Updates stream through the connection's onUpdate callback.
		try {
			// Nothing to cancel before the prompt RPC exists; see promptStarted.
			turn.promptStarted = true;
			const promptPromise = conn.prompt(
				turn.sessionId,
				request.prompt,
				request.images,
				request.contextBlock,
			);
			if (turn.steered && !turn.aborted) {
				this.#dispatchSteerCancel(turn, turn.steerGraceMs);
			}
			const result = await promptPromise;
			if (turn.closed) return;
			turn.sawResult = true;
			// Exact PromptResponse.usage supersedes every partial estimate, but
			// its total is a billing sum over all inferences, not context (see
			// #derivedContextTokens): correct it before it reaches pi's gauge.
			let settleUsage: AgyUsage | undefined;
			if (result.usage) {
				settleUsage = this.#contextCorrectedUsage(turn, result.usage);
				this.#emit(turn, { type: "usage", usage: settleUsage });
			}
			if (turn.aborted) {
				this.#settle(turn, { status: "OK", usage: settleUsage, aborted: true });
				return;
			}
			if (turn.steered && (result.stopReason === "cancelled" || result.stopReason === "end_turn")) {
				this.#settle(turn, { status: "OK", usage: settleUsage, steered: true });
				return;
			}
			const mapped = mapStopReason(result.stopReason);
			this.#settle(turn, {
				status: mapped.status,
				usage: settleUsage,
				error: mapped.error,
				aborted: mapped.aborted,
				...(turn.steered && mapped.status === "OK" && !mapped.aborted ? { steered: true } : {}),
			});
		} catch (err) {
			if (turn.closed) return;
			if (turn.aborted) {
				this.#settle(turn, { status: "OK", aborted: true });
				return;
			}
			if (turn.steered && !(err instanceof AcpAuthError)) {
				this.#settle(turn, { status: "OK", steered: true });
				return;
			}
			this.#settle(turn, { status: "ERROR", error: `ACP prompt failed: ${describe(err)}` });
		}
	}

	#makeHandle(turn: ActiveTurn): TurnHandle {
		return {
			id: turn.id,
			outcome: turn.outcome,
			next: () => this.#nextActivity(turn),
			pushExternal: (activity) => this.pushExternal(activity),
		};
	}

	async #nextActivity(turn: ActiveTurn): Promise<DriverActivity | null> {
		for (;;) {
			if (turn.buffer.length > 0) return turn.buffer.shift() ?? null;
			if (turn.closed) return null;
			await new Promise<void>((r) => turn.wake.push(r));
		}
	}

	#emit(turn: ActiveTurn, activity: DriverActivity): void {
		if (turn.closed) return;
		if (turn.wake.length > 0) turn.wake.shift()!();
		turn.buffer.push(activity);
	}

	#onConnectionUpdate(sessionId: string | null, update: unknown): void {
		const turn = this.#active;
		if (!turn || turn.closed) return;
		if (sessionId !== null && sessionId !== turn.sessionId) return;
		if (turn.idleTimer) turn.idleTimer.refresh();
		const mapped = mapUpdate(update);
		if (!mapped) return;
		switch (mapped.kind) {
			case "text": {
				const emit = turn.response.append(mapped.delta);
				if (emit) {
					turn.textDeltas += 1;
					turn.textTokens += estimateTokens(emit);
					turn.toolBatchOpen = false;
					this.#emitLiveEstimate(turn);
					this.#emit(turn, { type: "text", delta: emit });
				}
				return;
			}
			case "thought": {
				if (!mapped.delta) return;
				turn.thoughtDeltas += 1;
				turn.thoughtTokens += estimateTokens(mapped.delta);
				turn.toolBatchOpen = false;
				this.#emitLiveEstimate(turn);
				this.#emit(turn, { type: "thought", delta: mapped.delta });
				return;
			}
			case "usage": {
				// Occupancy frames are real server data, not the Gate B synthetic:
				// surface them live so pi's gauge tracks the turn (toPiUsage only
				// overwrites the fields the activity carries).
				turn.contextUsed = mapped.used;
				this.#emit(turn, { type: "usage", usage: { total_tokens: mapped.used } });
				return;
			}
			case "tool_start": {
				// One inference can issue several calls in parallel (and complete
				// them out of order); the divisor must count inference batches, not
				// frames. A batch opens on the first tool_call after model output
				// and only model output closes it, so interleaved completions and
				// duplicate tool_call frames never split or re-open one.
				if (!turn.toolBatchOpen) {
					turn.toolBatches += 1;
					turn.toolBatchOpen = true;
				}
				const entry = {
					name: mapped.name,
					args: mapped.args,
					location: mapped.location,
					diff: mapped.diff,
					mcpServer: mapped.mcpServer,
				};
				turn.toolCalls.set(mapped.toolCallId, entry);
				this.#syncIdle(turn);
				this.#emit(turn, {
					type: "tool_start",
					name: mapped.name,
					args: mapped.args,
					...(mapped.location ? { location: mapped.location } : {}),
					mcpServer: mapped.mcpServer,
					toolCallId: mapped.toolCallId,
				});
				return;
			}
			case "tool_update": {
				const entry = turn.toolCalls.get(mapped.toolCallId);
				if (entry) {
					if (mapped.args) entry.args = { ...entry.args, ...mapped.args };
					if (mapped.location) entry.location = mapped.location;
					entry.mcpServer =
						mapped.mcpServer ??
						entry.mcpServer ??
						(entry.name === "call_mcp_tool" ? callMcpServerArg(entry.args) : undefined);
					this.#syncIdle(turn);
				}
				return;
			}
			case "tool_done":
			case "tool_error": {
				const { entry, name, args, location, mcpServer } = this.#consumeToolCall(turn, mapped);
				if (mapped.kind === "tool_done") {
					// Native diff from the stored tool_call frame; the update's own
					// diff (future builds) wins when present.
					this.#emit(turn, {
						type: "tool_done",
						name,
						args: args ?? {},
						...(location ? { location } : {}),
						output: mapped.output,
						diff: mapped.diff ?? entry?.diff,
						mcpServer,
						toolCallId: mapped.toolCallId,
					});
				} else {
					this.#emit(turn, {
						type: "tool_error",
						name,
						message: mapped.message,
						...(args ? { args } : {}),
						...(location ? { location } : {}),
						mcpServer,
						toolCallId: mapped.toolCallId,
					});
				}
				this.#maybeSteerCancel(turn);
				return;
			}
			case "tool_discard": {
				turn.toolCalls.delete(mapped.toolCallId);
				this.#syncIdle(turn);
				this.#maybeSteerCancel(turn);
				return;
			}
			case "replay_user":
				return; // load replay: history, never live text
		}
	}

	#consumeToolCall(
		turn: ActiveTurn,
		mapped: {
			toolCallId: string;
			args?: Record<string, unknown>;
			location?: { path: string; line?: number };
			mcpServer?: string;
		},
	) {
		let entry = turn.toolCalls.get(mapped.toolCallId);
		if (!entry && turn.toolCalls.size === 1) {
			// The server can finish an approved tool under a different id; adopt
			// only when one call is pending so concurrent edits don't cross-wire.
			entry = turn.toolCalls.values().next().value;
			turn.toolCalls.clear();
		}
		turn.toolCalls.delete(mapped.toolCallId);
		this.#syncIdle(turn);
		const name = entry?.name ?? "tool";
		const args = mapped.args ? { ...(entry?.args ?? {}), ...mapped.args } : entry?.args;
		const location = mapped.location ?? entry?.location;
		const mcpServer =
			mapped.mcpServer ??
			entry?.mcpServer ??
			(name === "call_mcp_tool" && args ? callMcpServerArg(args) : undefined);
		return { entry, name, args, location, mcpServer };
	}

	#maybeSteerCancel(turn: ActiveTurn): void {
		if (turn.steered && !turn.steerCancelSent && turn.promptStarted && turn.toolCalls.size === 0) {
			this.#sendSteerCancel(turn);
		}
	}

	#onConnectionExit(conn: AcpConnection, info: { code: number | null; signal: string | null; stderrTail: string }): void {
		if (this.#conn !== conn) {
			// A replaced connection can report its death after the replacement
			// spawns: its turn is long gone and the new connection owns the
			// driver state. Clobbering #conn here would orphan the live one.
			this.#log("stale-connection-exited", { tail: info.stderrTail.slice(-200) });
			return;
		}
		const turn = this.#active;
		this.#clearIdleRecycleTimer();
		this.#conn = undefined;
		this.#state = "dead";
		// Teardown exits (abort kill, shutdown, idle recycle) are deliberate:
		// their stderr tail must never reach the UI. Only a live turn dying
		// mid-flight is user-reportable, and it surfaces as a normal turn
		// error, not as raw console noise.
		const steeredActive = Boolean(turn?.steered && turn.promptStarted);
		const turnActive = Boolean(
			turn && !turn.closed && !turn.aborted && !steeredActive && !turn.sawResult,
		);
		this.#log(
			"connection-exited",
			{
				expected: !turnActive,
				code: info.code,
				signal: info.signal,
				tail: info.stderrTail.slice(-200),
			},
			turnActive ? "error" : "debug",
		);
		if (!turn || turn.closed) return;
		if (turn.aborted || turn.sawResult) {
			this.#settle(turn, {
				status: turn.response.text.length > 0 || turn.sawResult ? "OK" : "UNKNOWN",
				aborted: turn.aborted,
			});
			return;
		}
		if (steeredActive) {
			this.#settle(turn, { status: "OK", steered: true });
			return;
		}
		// A silent death (no stderr) leaves only the exit code/signal as a
		// clue; surface it so the failure is not a bare "exited unexpectedly".
		const where = info.signal ? ` (signal ${info.signal})` : info.code !== null ? ` (code ${info.code})` : "";
		this.#failTurn(turn, `Antigravity session exited unexpectedly${where}; it restarts on the next turn`);
	}

	#ensureConnection(request: DriverTurnRequest): Promise<AcpConnection> {
		if (this.#conn?.alive) return Promise.resolve(this.#conn);
		this.#generation += 1;
		this.#state = "starting";
		this.#stats.spawns += 1;
		const conn = new AcpConnection({
			bin: typeof this.#opts.bin === "function" ? this.#opts.bin() : this.#opts.bin,
			binArgs: typeof this.#opts.binArgs === "function" ? this.#opts.binArgs() : this.#opts.binArgs,
			isolateHome: this.#opts.isolateHome,
			agent: this.#opts.agent,
			extraEnv: this.#opts.extraEnv,
			cwd: request.cwd,
			mcpServers: this.#opts.mcpServers,
			log: (msg, data) => this.#log(msg, data),
			// Fail-closed permissions: skipPermissions answers allow; a standing
			// policy override (approvals.mode allow) may widen that; everything
			// else goes to the human handler or denies.
			permissions: () =>
				this.#active?.request.skipPermissions
					? "auto"
					: (this.#opts.permissionPolicy?.() ?? "deny"),
			onPermissionRequest: this.#opts.onPermissionRequest
				? (req) => this.#parkForPermission(req)
				: undefined,
			permissionParkMs: this.#opts.permissionParkMs,
			onUpdate: (sessionId, update) => this.#onConnectionUpdate(sessionId, update),
			onExit: (info) => this.#onConnectionExit(conn, info),
		});
		this.#conn = conn;
		this.#log("spawn", { bin: typeof this.#opts.bin === "function" ? this.#opts.bin() : this.#opts.bin });
		return conn
			.start()
			.then(() => {
				this.#serverVersion = conn.serverVersion();
				const info = conn.agentInfo as { name?: unknown; title?: unknown } | undefined;
				this.#agentInfo = {
					name: typeof info?.name === "string" ? info.name : undefined,
					title: typeof info?.title === "string" ? info.title : undefined,
				};
				this.#state = "ready";
				return conn;
			})
			.catch((err) => {
				// A server that spawned but failed the handshake (init timeout,
				// auth hang) must not leak: it is detached, so it outlives pi.
				this.#state = "dead";
				this.#conn = undefined;
				conn.kill();
				this.#log("start-failed", { message: describe(err) }, "error");
				throw err;
			});
	}

	/** Send native cancellation, then wait for the prompt or tear down. */
	async #abortTurn(turn: ActiveTurn): Promise<void> {
		if (turn.closed) return;
		turn.aborted = true;
		turn.abortedBy = "signal";
		this.#clearSteerTimers(turn);
		const conn = this.#conn;
		// No session yet (killed during setup), no live connection, or a server
		// already known not to implement cancel: teardown directly.
		if (!conn?.alive || turn.sessionId === "" || !turn.promptStarted) {
			this.#teardownAbort(turn);
			return;
		}
		const safetyMs = this.#opts.cancelSafetyMs ?? DEFAULT_CANCEL_SAFETY_MS;
		try {
			conn.cancel(turn.sessionId);
			// Cancel accepted: the prompt result (stopReason cancelled) settles
			// the turn through the normal path. Safety net below in case the
			// server never answers.
			if (turn.abortSafetyTimer) clearTimeout(turn.abortSafetyTimer);
			turn.abortSafetyTimer = setTimeout(() => {
				turn.abortSafetyTimer = undefined;
				if (!turn.closed) this.#teardownAbort(turn);
			}, safetyMs);
		} catch (err) {
			this.#log("cancel-failed", { message: describe(err) });
			this.#teardownAbort(turn);
		}
	}

	/** Dispatch steer cancellation immediately, or after a bounded grace window
	 *  when native file/shell tool calls are currently mid-flight. */
	#dispatchSteerCancel(turn: ActiveTurn, graceMs = DEFAULT_STEER_GRACE_MS): void {
		if (turn.closed || turn.aborted || turn.parks > 0 || turn.steerCancelSent) return;
		if (turn.toolCalls.size === 0 || graceMs <= 0) {
			this.#sendSteerCancel(turn);
			return;
		}
		if (turn.steerGraceTimer) return;
		turn.steerGraceTimer = setTimeout(() => {
			turn.steerGraceTimer = undefined;
			this.#sendSteerCancel(turn);
		}, graceMs);
	}

	/** Send session/cancel for a steered turn and arm the safety-net timeout. */
	#sendSteerCancel(turn: ActiveTurn): void {
		if (turn.steerGraceTimer) {
			clearTimeout(turn.steerGraceTimer);
			turn.steerGraceTimer = undefined;
		}
		if (turn.closed || turn.aborted || turn.steerCancelSent) return;
		if (turn.parks > 0) {
			turn.steered = false;
			return;
		}
		const conn = this.#conn;
		if (!conn?.alive || turn.sessionId === "" || !turn.promptStarted) {
			this.#teardownSteer(turn);
			return;
		}
		turn.steerCancelSent = true;
		const safetyMs = this.#opts.cancelSafetyMs ?? DEFAULT_CANCEL_SAFETY_MS;
		try {
			this.#log("steer-cancel-sent", { sessionId: turn.sessionId });
			conn.cancel(turn.sessionId);
			turn.steerSafetyTimer = setTimeout(() => {
				turn.steerSafetyTimer = undefined;
				if (turn.closed || turn.aborted || !turn.steered) return;
				this.#teardownSteer(turn);
			}, safetyMs);
		} catch (err) {
			this.#log("cancel-failed", { message: describe(err) });
			this.#teardownSteer(turn);
		}
	}

	/** Safety-net teardown for steer cancel: kill the unresponsive server and
	 *  settle as steered (not aborted) unless Esc abort intervened. */
	#teardownSteer(turn: ActiveTurn): void {
		if (turn.closed) return;
		if (turn.aborted) {
			this.#teardownAbort(turn);
			return;
		}
		this.#stats.kills += 1;
		this.#log("teardown-steer", { sessionId: turn.sessionId });
		const conn = this.#conn;
		this.#conn = undefined;
		this.#state = "dead";
		conn?.abortAll("steer: connection torn down");
		conn?.kill();
		this.#settle(turn, { status: "OK", steered: true });
	}

	#clearSteerTimers(turn: ActiveTurn): void {
		if (turn.steerGraceTimer) {
			clearTimeout(turn.steerGraceTimer);
			turn.steerGraceTimer = undefined;
		}
		if (turn.steerSafetyTimer) {
			clearTimeout(turn.steerSafetyTimer);
			turn.steerSafetyTimer = undefined;
		}
	}

	/** Gate D teardown: reject everything pending, kill the process. The turn
	 *  settles through the connection-exit path as aborted. */
	#teardownAbort(turn: ActiveTurn): void {
		this.#stats.kills += 1;
		this.#log("teardown-abort", { sessionId: turn.sessionId });
		turn.aborted = true;
		this.#clearSteerTimers(turn);
		this.#conn?.abortAll("abort: connection torn down");
		this.#conn?.kill();
	}

	#createTurn(request: DriverTurnRequest): ActiveTurn {
		let resolve!: (o: TurnOutcome) => void;
		const outcome = new Promise<TurnOutcome>((r) => (resolve = r));
		const turn: ActiveTurn = {
			id: randomUUID().slice(0, 8),
			request,
			sessionId: "",
			buffer: [],
			wake: [],
			closed: false,
			resolve,
			outcome,
			response: new TextAccumulator(),
			textTokens: 0,
			thoughtTokens: 0,
			textDeltas: 0,
			thoughtDeltas: 0,
			estimatedInputTokens: estimateTokens(request.contextBlock?.text ? `${request.prompt}\n${request.contextBlock.text}` : request.prompt),
			toolBatches: 0,
			toolBatchOpen: false,
			contextUsed: undefined,
			sawResult: false,
			promptStarted: false,
			aborted: false,
			abortedBy: null,
			steered: false,
			steerCancelSent: false,
			steerGraceMs: DEFAULT_STEER_GRACE_MS,
			parks: 0,
			overallDeadline: null,
			overallRemainingMs: null,
			toolCalls: new Map(),
		};
		return turn;
	}

	// --- timers ----------------------------------------------------------------

	#overallBudgetMs(turn: ActiveTurn): number {
		return (turn.request.timeoutMin ?? 10) * 60_000;
	}

	#idleBudgetMs(turn: ActiveTurn): number {
		return (turn.request.inactivityMin ?? 5) * 60_000;
	}

	#nowMs(): number {
		return Date.now();
	}

	#armOverall(turn: ActiveTurn): void {
		const budget = this.#overallBudgetMs(turn);
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		// Parked before timers armed (setup-time park): the turn is PAUSED from
		// birth. Keep the pause invariant (deadline === null) and store the full
		// budget; kickIdle() resumes the timer on unpark. A stale non-null
		// deadline here would make the next #pauseOverall recompute the
		// remaining budget against a wall-clock instant that never ran.
		if (turn.parks > 0) {
			turn.overallDeadline = null;
			turn.overallRemainingMs = budget;
			return;
		}
		turn.overallRemainingMs = null;
		this.#startOverallTimer(turn, budget);
	}

	#startOverallTimer(turn: ActiveTurn, ms: number): void {
		// 0 disables the deadline (config turnTimeoutMin: 0). setTimeout(fn, 0)
		// would fire instantly and kill every turn, guard or not.
		if (ms <= 0) return;
		// The deadline lives HERE, not just in the callers: the running branch
		// of #armOverall never assigns it, and #pauseOverall keys off
		// `deadline !== null` to do anything at all. Without this line every
		// post-arm park is a silent no-op and the timer ticks through the park.
		turn.overallDeadline = this.#nowMs() + ms;
		turn.overallTimer = setTimeout(() => {
			if (turn.closed) return;
			turn.abortedBy = "timer";
			const timeoutMs = this.#overallBudgetMs(turn);
			this.#log(
				"timeout",
				{
					sessionId: turn.sessionId,
					timeoutMs,
					activeTools: turn.toolCalls.size,
					parks: turn.parks,
				},
				"error",
			);
			this.#conn?.abortAll("turn deadline");
			this.#conn?.kill();
			this.#failTurn(turn, `ACP turn exceeded the ${(timeoutMs / 60_000) | 0}m deadline`);
		}, ms);
	}

	/** Pause WITHOUT resetting the deadline (remaining-budget semantics: the
	 *  overall timer is a turn deadline, not an inactivity guard). */
	#pauseOverall(turn: ActiveTurn): void {
		if (turn.overallDeadline === null) return;
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		turn.overallTimer = undefined;
		turn.overallRemainingMs = Math.max(0, turn.overallDeadline - this.#nowMs());
		// Null the deadline: a nested park (parks > 1) must not recompute the
		// remaining budget against a stale wall-clock instant — parked time does
		// not consume budget.
		turn.overallDeadline = null;
	}

	#resumeOverall(turn: ActiveTurn): void {
		if (turn.overallRemainingMs === null) return;
		const remaining = turn.overallRemainingMs;
		turn.overallRemainingMs = null;
		this.#startOverallTimer(turn, remaining);
	}

	/** True when an in-flight non-bridge, non-daemon native tool (such as a long
	 *  run_command, background task, or schedule timer) is currently running inside
	 *  agy. agy acp emits zero session/update frames while waiting on these tools
	 *  and only sends tool_call_update(completed|failed) when they settle, so the
	 *  inactivity stall guard must pause until they finish while overallTimer still
	 *  enforces any configured turn deadline. */
	#hasActiveNativeTool(turn: ActiveTurn): boolean {
		for (const entry of turn.toolCalls.values()) {
			if (entry.mcpServer && PI_BRIDGE_SERVER_RE.test(entry.mcpServer)) continue;
			if (isDaemonToolArgs(entry.args)) continue;
			return true;
		}
		return false;
	}

	#shouldSuspendIdle(turn: ActiveTurn): boolean {
		return turn.parks > 0 || this.#hasActiveNativeTool(turn);
	}

	#syncIdle(turn: ActiveTurn): void {
		if (turn.closed) return;
		if (this.#shouldSuspendIdle(turn)) {
			this.#clearIdle(turn);
		} else {
			this.#armIdle(turn);
		}
	}

	#armIdle(turn: ActiveTurn): void {
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		turn.idleTimer = undefined;
		if (this.#shouldSuspendIdle(turn)) return; // parked or waiting on active native tool
		const idleMs = this.#idleBudgetMs(turn);
		// 0 disables the stall guard (config inactivityTimeoutMin: 0).
		if (idleMs <= 0) return;
		turn.idleTimer = setTimeout(() => {
			if (turn.closed) return;
			this.#log(
				"stall",
				{
					sessionId: turn.sessionId,
					idleMs,
					activeTools: turn.toolCalls.size,
					parks: turn.parks,
				},
				"error",
			);
			this.#conn?.abortAll("idle stall");
			this.#conn?.kill();
			this.#failTurn(turn, `ACP stalled for ${(idleMs / 60_000) | 0}m with no output`);
		}, idleMs);
	}

	#clearIdle(turn: ActiveTurn): void {
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		turn.idleTimer = undefined;
	}

	// --- settling ----------------------------------------------------------------

	#settle(
		turn: ActiveTurn,
		partial: Omit<TurnOutcome, "conversationId" | "response" | "finished" | "aborted"> &
			Partial<Pick<TurnOutcome, "conversationId" | "response" | "finished" | "aborted">>,
	): void {
		if (turn.closed) return;
		const outcome: TurnOutcome = {
			conversationId: turn.sessionId,
			response: turn.response.text,
			finished: true,
			aborted: false,
			...partial,
		};
		const flushed = turn.response.flush();
		if (flushed) {
			turn.textDeltas += 1;
			turn.textTokens += estimateTokens(flushed);
			this.#emit(turn, { type: "text", delta: flushed });
		}
		outcome.response = turn.response.text;
		if (outcome.status === "OK" && !outcome.aborted && this.#conn?.nativeQuestionSeen) {
			outcome.pendingNativeQuestion = true;
		}
		// Gate B stopgap: synthesize usage on clean turns while the server sends
		// none. Runs BEFORE close so the usage activity drains through the
		// normal #nextActivity loop (provider maps it onto partial.usage).
		if (outcome.status === "OK" && !outcome.aborted && outcome.usage === undefined) {
			const usage = this.#syntheticUsage(turn);
			if (usage) {
				outcome.usage = usage;
				this.#emit(turn, { type: "usage", usage });
			}
		}
		turn.closed = true;
		if (turn.overallTimer) clearTimeout(turn.overallTimer);
		if (turn.idleTimer) clearTimeout(turn.idleTimer);
		this.#clearSteerTimers(turn);
		if (turn.abortSafetyTimer) {
			clearTimeout(turn.abortSafetyTimer);
			turn.abortSafetyTimer = undefined;
		}
		this.#active = undefined;
		this.#state = this.#conn?.alive ? "ready" : "dead";
		if (outcome.conversationId) this.#lastSessionId = outcome.conversationId;
		if (this.#conn?.alive) this.#armIdleRecycleTimer();
		for (const wake of turn.wake) wake();
		turn.wake = [];
		if (outcome.aborted && turn.abortedBy === null) turn.abortedBy = "signal";
		turn.resolve(outcome);
		try {
			this.#onTurnEnd?.(outcome);
		} catch {
			/* listener errors must not break settling */
		}
	}

	#failTurn(turn: ActiveTurn, message: string): void {
		this.#settle(turn, { status: "ERROR", error: message, aborted: turn.aborted });
	}

	/** Usage synthesis mode, resolved per turn (follows live config). */
	#usageMode(): UsageEstimate {
		const opt = this.#opts.usageEstimate;
		return (typeof opt === "function" ? opt() : opt) ?? "estimate";
	}

	/** Update Pi's partial usage before the next visible text/thought delta.
	 *  This is not provider-reported billing or an exact context-window count. */
	#emitLiveEstimate(turn: ActiveTurn): void {
		const usage = this.#syntheticUsage(turn);
		if (usage) this.#emit(turn, { type: "usage", usage });
	}

	#syntheticUsage(turn: ActiveTurn): AgyUsage | undefined {
		const mode = this.#usageMode();
		if (mode === "off") return undefined;
		// Superseded only by EXACT PromptResponse.usage. Diagnostic usage-shaped
		// frames (context windows, occupancy) must not silence the estimates:
		// the connection outlives turns and no exact data ever replaces them
		// on servers without PromptResponse.usage.
		if (this.#conn?.exactUsageSeen) return undefined;
		const usage = synthesizeUsage({
			mode,
			prompt: turn.request.prompt,
			contextText: turn.request.contextBlock?.text,
			inputTokens: turn.estimatedInputTokens,
			textTokens: turn.textTokens,
			thoughtTokens: turn.thoughtTokens,
			textDeltas: turn.textDeltas,
			thoughtDeltas: turn.thoughtDeltas,
		});
		// Observed occupancy outranks the synthetic gauge guess; the estimate's
		// in/out still feed the status line on servers without PromptResponse.usage.
		if (usage && turn.contextUsed !== undefined) return { ...usage, total_tokens: turn.contextUsed };
		return usage;
	}

	/** Normalize PromptResponse.usage from multi-inference turn sums to
	 *  single-turn prompt + context counts. PromptResponse.usage sums
	 *  input_tokens, cache_read_tokens, and output_tokens across every internal
	 *  inference of one session/prompt call, whereas Pi treats AssistantMessage
	 *  usage as a single inference: isContextOverflow checks
	 *  (input + cacheRead > contextWindow), footer/cache-stats compute prompt
	 *  cache hit rate from input + cacheRead, and shouldCompact reads
	 *  totalTokens as live context occupancy. Averaging input and cacheRead
	 *  over the turn's inference batches preserves cache-hit ratio, keeps
	 *  input + cacheRead <= totalTokens (exact at 1 batch), and avoids
	 *  re-counting uncached tails across N tool loops. */
	#contextCorrectedUsage(turn: ActiveTurn, usage: AgyUsage): AgyUsage {
		const batches = turn.toolBatches + 1;
		const output = usage.output_tokens ?? 0;
		let input = Math.ceil((usage.input_tokens ?? 0) / batches);
		let cacheRead =
			usage.cache_read_tokens !== undefined ? Math.ceil(usage.cache_read_tokens / batches) : undefined;
		if (turn.contextUsed !== undefined) {
			const promptSum = input + (cacheRead ?? 0);
			if (promptSum > turn.contextUsed) {
				const scale = turn.contextUsed / promptSum;
				input = Math.floor(input * scale);
				if (cacheRead !== undefined) {
					cacheRead = Math.min(turn.contextUsed - input, Math.floor(cacheRead * scale));
				}
			}
			return {
				...usage,
				input_tokens: input,
				...(cacheRead === undefined ? {} : { cache_read_tokens: cacheRead }),
				total_tokens: turn.contextUsed,
			};
		}
		return {
			...usage,
			input_tokens: input,
			...(cacheRead === undefined ? {} : { cache_read_tokens: cacheRead }),
			total_tokens: input + (cacheRead ?? 0) + output,
		};
	}

	#log(msg: string, data?: unknown, level?: LogLevel): void {
		const line = `${new Date().toISOString().slice(11, 19)} ${msg}${data !== undefined ? ` ${JSON.stringify(data)}` : ""}`;
		this.#lifecycle.push(line);
		if (this.#lifecycle.length > LIFECYCLE_LIMIT) this.#lifecycle.shift();
		this.#opts.log?.(msg, data, level);
	}

	#idleRecycleBudgetMs(): number {
		const opt = this.#opts.idleRecycleMs;
		const ms = typeof opt === "function" ? opt() : opt;
		return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 0;
	}

	#clearIdleRecycleTimer(): void {
		if (!this.#idleRecycleTimer) return;
		clearTimeout(this.#idleRecycleTimer);
		this.#idleRecycleTimer = undefined;
	}

	#armIdleRecycleTimer(): void {
		this.#clearIdleRecycleTimer();
		const ms = this.#idleRecycleBudgetMs();
		if (ms <= 0 || this.#active || !this.#conn?.alive) return;
		const timer = setTimeout(() => {
			this.#idleRecycleTimer = undefined;
			if (this.#active || !this.#conn?.alive) return;
			if (this.#opts.canIdleRecycle && !this.#opts.canIdleRecycle()) {
				this.#armIdleRecycleTimer();
				return;
			}
			const conn = this.#conn;
			this.#log("idle-recycle", {
				pid: conn.pid ?? null,
				sessionId: this.#lastSessionId ?? null,
				idleMs: ms,
			});
			this.#conn = undefined;
			this.#state = "idle";
			conn.abortAll("idle recycle");
			conn.kill();
		}, ms);
		timer.unref?.();
		this.#idleRecycleTimer = timer;
	}

	// --- TurnDriver surface ----------------------------------------------------

	async close(reason: "recycle" | "shutdown", cause?: string): Promise<void> {
		this.#log(`close:${reason}${cause ? `:${cause}` : ""}`);
		this.#clearIdleRecycleTimer();
		const turn = this.#active;
		if (turn && !turn.closed) {
			this.#settle(turn, {
				status: "ERROR",
				error: `ACP driver ${reason === "recycle" ? "recycled" : "shut down"} mid-turn${cause ? ` (${cause})` : ""}`,
			});
		}
		this.#conn?.abortAll(`driver ${reason}`);
		this.#conn?.kill();
		this.#conn = undefined;
		this.#state = "dead";
	}

	snapshot(): DriverSnapshot {
		return {
			state: this.#state,
			pid: this.#conn?.pid,
			conversationId: this.#active?.sessionId ?? this.#lastSessionId,
			stats: {
				spawns: this.#stats.spawns,
				turns: this.#stats.turns,
				recycles: this.#stats.kills,
			},
			lifecycle: [...this.#lifecycle],
			engine: "acp",
			acp: {
				sessionId: this.#active?.sessionId ?? this.#lastSessionId,
				prompts: this.#stats.turns,
				sessionsCreated: this.#stats.sessionsCreated,
				sessionsLoaded: this.#stats.sessionsLoaded,
				kills: this.#stats.kills,
				serverVersion: this.#serverVersion,
				// Connections beyond the first are server restarts (Gate D kills,
				// stale-exit replacements) = reconnects.
				reconnects: Math.max(0, this.#stats.spawns - 1),
				agentName: this.#agentInfo?.name,
				agentTitle: this.#agentInfo?.title,
				usageSeen: this.#conn?.usageSeen ?? false,
				exactUsageSeen: this.#conn?.exactUsageSeen ?? false,
			},
		};
	}
}

function isDaemonToolArgs(args: Record<string, unknown>): boolean {
	const v = args.IsDaemon ?? args.isDaemon ?? args.is_daemon;
	return v === true || v === "true";
}

function describe(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}

// re-exported for the extension's doctor (server version display)
export type { AcpMcpServer } from "./connection.js";
