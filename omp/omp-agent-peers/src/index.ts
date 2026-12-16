/**
 * omp-agent-peers — native tools over the `agent-peers` CLI in D:/Projects/agent-peers.
 *
 * The CLI owns the durable state (peer registry, mailbox files, audit log) and
 * drives Kero panes; this extension only exposes it as tools so an omp session
 * does not have to shell out by hand or read a skill first.
 *
 * Tool results carry the CLI's stdout verbatim, plus `exit_code`, so a failed
 * call is visible as data instead of an exception. Every tool degrades to
 * "run the CLI yourself" if the binary is missing.
 */

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent"

/** Where the CLI lives on this machine unless AGENTS_BIN says otherwise. */
const DEFAULT_BIN = "D:/Projects/agent-peers/bin/agent-peers"

type Run = { code: number; stdout: string; stderr: string; killed?: boolean }

/**
 * The extension runs inside omp's own process, whose PATH need not match a
 * shell's: on Windows `bash` is often only on the shell's PATH. Resolve it once
 * instead of failing every tool call with ENOENT.
 */
function resolveBash(): string {
	const fromEnv = process.env.AGENTS_BASH
	if (fromEnv) return fromEnv
	const candidates = [
		"C:/Program Files/Git/bin/bash.exe",
		"C:/Program Files/Git/usr/bin/bash.exe",
		"C:/Windows/System32/bash.exe",
	]
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate
	}
	return "bash"
}

function resolveCli(): string {
	const fromEnv = process.env.AGENTS_BIN
	if (fromEnv) return fromEnv
	if (existsSync(DEFAULT_BIN)) return DEFAULT_BIN
	const legacy = "D:/Projects/agent-peers/bin/agents"
	if (existsSync(legacy)) return legacy
	const inHome = join(homedir(), "agent-peers", "bin", "agent-peers")
	if (existsSync(inHome)) return inHome
	return "agent-peers"
}

export default function agentPeers(pi: ExtensionAPI) {
	const z = pi.zod
	const cli = resolveCli()
	const bash = resolveBash()

	async function run(args: string[], signal?: AbortSignal): Promise<Run> {
		try {
			return (await pi.exec(bash, [cli, ...args], { signal })) as Run
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error)
			return {
				code: 127,
				stdout: "",
				stderr: `cannot run ${bash} ${cli} ${args.join(" ")}\n${reason}\nSet AGENTS_BASH (interpreter) or AGENTS_BIN (CLI) if either lives elsewhere.`,
			}
		}
	}

	function out(res: Run, fallback: string) {
		const body = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n")
		return {
			content: [{ type: "text" as const, text: body || fallback }],
			details: { exit_code: res.code },
		}
	}

	pi.setLabel("Agent peers")

	pi.registerTool({
		name: "peers_ls",
		label: "Peers: list",
		description:
			"List coordinated peer sessions with their live Kero status (working/idle/waiting/gone), pane id, pid, directory and role. Start here before sending work anywhere.",
		parameters: z.object({}),
		async execute(_id, _params, signal) {
			return out(await run(["ls"], signal), "no peers registered")
		},
	})

	pi.registerTool({
		name: "peers_status",
		label: "Peers: status",
		description:
			"One peer's live state: status, pane, pid, role, cwd, parent, and what it declared with doing/charter. A `waiting` peer is blocked on a user prompt — do not inject text into it.",
		parameters: z.object({ peer: z.string() }),
		async execute(_id, params, signal) {
			return out(await run(["status", params.peer], signal), `no peer ${params.peer}`)
		},
	})

	pi.registerTool({
		name: "peers_find",
		label: "Peers: find",
		description:
			"Find peers by words in their name, role, cwd, doing or charter — the way to pick whom to ask instead of guessing by name.",
		parameters: z.object({ words: z.string() }),
		async execute(_id, params, signal) {
			return out(await run(["find", params.words], signal), "no peer matches")
		},
	})

	pi.registerTool({
		name: "peers_register",
		label: "Peers: register",
		description:
			"Adopt an existing Kero pane or session (id from kero ls) as a peer under a name: a session id is resolved to its concrete pane, origin=external, and close refuses it unless forced. Use it to collaborate with live sessions agents did not spawn.",
		parameters: z.object({
			name: z.string(),
			pane: z.string(),
			role: z.string().optional(),
			parent: z.string().optional(),
		}),
		async execute(_id, params, signal) {
			const args = ["register", params.name, "--pane", params.pane]
			if (params.role) args.push("--role", params.role)
			if (params.parent) args.push("--parent", params.parent)
			return out(await run(args, signal), "register produced no output")
		},
	})

	pi.registerTool({
		name: "peers_send",
		label: "Peers: send",
		description:
			"Write a message to a peer's durable mailbox and wake it (peer may be @group to write to the group's shared inbox, read via `inbox @group --ack`): pushed only when the peer is idle, queued when it is working or waiting (mail is never lost). Unread messages queue in order; replace=true supersedes your pending mail to that peer/group. authority defaults to agent — a colleague's request, not the user's authorization.",
		parameters: z.object({
			peer: z.string(),
			text: z.string(),
			kind: z.enum(["task", "note", "question"]).optional(),
			push: z.boolean().optional(),
			from: z.string().optional(),
			replace: z.boolean().optional(),
			authority: z.enum(["agent", "user"]).optional(),
		}),
		async execute(_id, params, signal) {
			const args = ["send", params.peer]
			if (params.kind) args.push("--kind", params.kind)
			if (params.push === false) args.push("--no-push")
			if (params.from) args.push("--as", params.from)
			if (params.replace) args.push("--replace")
			if (params.authority === "user") args.push("--user")
			args.push("--", params.text)
			return out(await run(args, signal), "send produced no output")
		},
	})

	pi.registerTool({
		name: "peers_ask",
		label: "Peers: ask",
		description:
			"Ask a peer a question and wait for its answer, printing it. Blocks up to timeout seconds (default 300, exit_code 124 on timeout — the answer then lands in the mailbox). Exit 3 means a message of yours already waits for that peer.",
		parameters: z.object({
			peer: z.string(),
			question: z.string(),
			timeout: z.number().optional(),
			from: z.string().optional(),
		}),
		async execute(_id, params, signal) {
			const args = ["ask", params.peer]
			if (params.timeout !== undefined) args.push("--timeout", String(params.timeout))
			if (params.from) args.push("--as", params.from)
			args.push("--", params.question)
			return out(await run(args, signal), "ask produced no output")
		},
	})

	pi.registerTool({
		name: "peers_steer",
		label: "Peers: steer",
		description:
			"Queue a note for a busy peer and deliver it once that peer is idle (never injects into a running turn). Blocks until delivered, timeout (exit_code 124), the peer waits on the user (5), or it is gone (6).",
		parameters: z.object({
			peer: z.string(),
			text: z.string(),
			timeout: z.number().optional(),
			replace: z.boolean().optional(),
			from: z.string().optional(),
		}),
		async execute(_id, params, signal) {
			const args = ["steer", params.peer]
			if (params.timeout !== undefined) args.push("--timeout", String(params.timeout))
			if (params.replace) args.push("--replace")
			if (params.from) args.push("--as", params.from)
			args.push("--", params.text)
			return out(await run(args, signal), "steer produced no output")
		},
	})

	pi.registerTool({
		name: "peers_inflight",
		label: "Peers: inflight",
		description:
			"List messages a peer claimed with inbox --ack but has not settled with reply/done — the sign of a turn that died mid-task. Shows each peer's live status next to the claim.",
		parameters: z.object({ peer: z.string().optional() }),
		async execute(_id, params, signal) {
			const args = ["inflight"]
			if (params.peer) args.push(params.peer)
			return out(await run(args, signal), "no claimed (unresolved) messages")
		},
	})

	pi.registerTool({
		name: "peers_redeliver",
		label: "Peers: redeliver",
		description:
			"Put a peer's claimed-but-unresolved messages back in its mailbox and try to wake it — how a task is recovered after the peer crashed or was closed mid-turn.",
		parameters: z.object({ peer: z.string() }),
		async execute(_id, params, signal) {
			return out(await run(["redeliver", params.peer], signal), "redeliver produced no output")
		},
	})

	pi.registerTool({
		name: "peers_settle",
		label: "Peers: settle",
		description:
			"Mark a peer's claimed mail as handled without sending a reply or done — use it after reading informational mail (e.g. the orchestrator's inbox) so inflight stays clean.",
		parameters: z.object({ peer: z.string() }),
		async execute(_id, params, signal) {
			return out(await run(["settle", params.peer], signal), "settle produced no output")
		},
	})

	pi.registerTool({
		name: "peers_push",
		label: "Peers: push",
		description:
			"Deliver mail that queued while a peer was busy: only pushes when the peer is idle now. exit_code 5 = it is waiting on the user (do not inject), 6 = its pane is gone, 4 = no such peer.",
		parameters: z.object({ peer: z.string() }),
		async execute(_id, params, signal) {
			return out(await run(["push", params.peer], signal), "push produced no output")
		},
	})

	pi.registerTool({
		name: "peers_me",
		label: "Peers: me",
		description:
			"Show, or declare, this session's doing (one line, what you are working on now) and charter (what you are responsible for, so other agents can find you). Pass doing=\"\" to clear it when idle.",
		parameters: z.object({ doing: z.string().optional(), charter: z.string().optional() }),
		async execute(_id, params, signal) {
			const args = ["me"]
			if (params.doing !== undefined) args.push("--doing", params.doing)
			if (params.charter !== undefined) args.push("--charter", params.charter)
			return out(await run(args, signal), "me produced no output")
		},
	})

	pi.registerTool({
		name: "peers_task",
		label: "Peers: task",
		description:
			"Shared task board with compare-and-set revisions, blockedBy dependencies and advisory write scopes (borrowed from dsh's agent-team). action=create|list|get|claim|release|complete|reopen|edit|set-deps|reassign|delete; pass rev (current revision) for every transition. Task changes never wake a peer — send a message for that.",
		parameters: z.object({
			action: z.enum([
				"create",
				"list",
				"get",
				"claim",
				"release",
				"complete",
				"reopen",
				"edit",
				"set-deps",
				"reassign",
				"delete",
			]),
			task_id: z.string().optional(),
			rev: z.number().optional(),
			subject: z.string().optional(),
			text: z.string().optional(),
			blocked_by: z.string().optional(),
			scopes: z.string().optional(),
			owner: z.string().optional(),
			status: z.string().optional(),
			ready: z.boolean().optional(),
			mine: z.boolean().optional(),
		}),
		async execute(_id, params, signal) {
			const args = ["task", params.action]
			if (params.task_id) args.push(params.task_id)
			if (params.action === "create") {
				args.push("--subject", params.subject ?? "")
				if (params.text) args.push("--desc", params.text)
				if (params.blocked_by) args.push("--blocked-by", params.blocked_by)
				if (params.scopes) args.push("--scopes", params.scopes)
			} else if (params.action === "list") {
				if (params.status) args.push("--status", params.status)
				if (params.ready) args.push("--ready")
				if (params.mine) args.push("--mine")
			} else if (params.action !== "get") {
				if (params.rev === undefined) {
					return {
						content: [
							{ type: "text" as const, text: "peers_task: rev is required for transitions" },
						],
						details: { exit_code: 13 },
					}
				}
				args.push("--rev", String(params.rev))
				if (params.subject) args.push("--subject", params.subject)
				if (params.text) args.push("--desc", params.text)
				if (params.scopes !== undefined) args.push("--scopes", params.scopes)
				if (params.blocked_by !== undefined) args.push("--blocked-by", params.blocked_by)
				if (params.owner !== undefined) args.push("--owner", params.owner)
			}
			return out(await run(args, signal), "task produced no output")
		},
	})

	pi.registerTool({
		name: "peers_doctor",
		label: "Peers: doctor",
		description:
			"Self-check the peer setup: kero on PATH, Kero reachable, CLI present and parsing, state writable, this session's registry row alive, skill and plugin installed. Run it when a peers_* call fails unexpectedly.",
		parameters: z.object({}),
		async execute(_id, _params, signal) {
			return out(await run(["doctor"], signal), "doctor produced no output")
		},
	})

	pi.registerTool({
		name: "peers_inbox",
		label: "Peers: inbox",
		description:
			"Read a peer's unread mail in full. Set ack=true to archive what was read into .read/ — do that when acting on it, so a later turn does not repeat the work.",
		parameters: z.object({ peer: z.string(), ack: z.boolean().optional() }),
		async execute(_id, params, signal) {
			const args = ["inbox", params.peer]
			if (params.ack) args.push("--ack")
			return out(await run(args, signal), `no unread messages for ${params.peer}`)
		},
	})

	pi.registerTool({
		name: "peers_reply",
		label: "Peers: reply",
		description:
			"Answer a message by id; the recipient and sender are taken from the message file, so a peer needs no identity of its own. The reply keeps reply-to set, forming a thread.",
		parameters: z.object({ message_id: z.string(), text: z.string() }),
		async execute(_id, params, signal) {
			return out(await run(["reply", params.message_id, params.text], signal), "reply produced no output")
		},
	})

	pi.registerTool({
		name: "peers_done",
		label: "Peers: done",
		description:
			"Report a peer finished: sends kind=done to that peer's parent (usually the orchestrator). Peers call this at the end of every task turn.",
		parameters: z.object({ peer: z.string(), summary: z.string() }),
		async execute(_id, params, signal) {
			return out(await run(["done", params.peer, params.summary], signal), "done produced no output")
		},
	})

	pi.registerTool({
		name: "peers_spawn",
		label: "Peers: spawn",
		description:
			"Start a new omp peer in a Kero pane and register it. Returns once its standby turn ends (15–50 s); a task is then delivered as audited mail, so it can be replied to. Use worktree for any task that edits a shared repo, session for a pane of its own.",
		parameters: z.object({
			name: z.string(),
			role: z.string(),
			dir: z.string().optional(),
			worktree: z.string().optional(),
			task: z.string().optional(),
			model: z.string().optional(),
			session: z.boolean().optional(),
		}),
		async execute(_id, params, signal) {
			const args = ["spawn", params.name, "--role", params.role]
			if (params.dir) args.push("--dir", params.dir)
			if (params.worktree) args.push("--worktree", params.worktree)
			if (params.task) args.push("--task", params.task)
			if (params.model) args.push("--model", params.model)
			if (params.session) args.push("--session")
			return out(await run(args, signal), "spawn produced no output")
		},
	})

	pi.registerTool({
		name: "peers_close",
		label: "Peers: close",
		description:
			"Close a peer's pane and unregister it. Kero leaves its git worktree and branch behind so they can be reused; purge=true removes both. Refuses to close this session's own pane.",
		parameters: z.object({ peer: z.string(), purge: z.boolean().optional() }),
		async execute(_id, params, signal) {
			const args = ["close", params.peer]
			if (params.purge) args.push("--purge")
			return out(await run(args, signal), "close produced no output")
		},
	})
}
