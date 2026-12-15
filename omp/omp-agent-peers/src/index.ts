/**
 * omp-agent-peers — native tools over the `agents` CLI in D:/Projects/agent-peers.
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
const DEFAULT_BIN = "D:/Projects/agent-peers/bin/agents"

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
	const inHome = join(homedir(), "agent-peers", "bin", "agents")
	if (existsSync(inHome)) return inHome
	return "agents"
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
			"One peer's live state: status, pane, pid, role, cwd, parent. A `waiting` peer is blocked on a user prompt — do not inject text into it.",
		parameters: z.object({ peer: z.string() }),
		async execute(_id, params, signal) {
			return out(await run(["status", params.peer], signal), `no peer ${params.peer}`)
		},
	})

	pi.registerTool({
		name: "peers_send",
		label: "Peers: send",
		description:
			"Write a message to a peer's durable mailbox and wake it: pushed only when the peer is idle, queued when it is working or waiting (mail is never lost). Returns the message id — cite it when the peer replies.",
		parameters: z.object({
			peer: z.string(),
			text: z.string(),
			kind: z.enum(["task", "note", "question"]).optional(),
			push: z.boolean().optional(),
			from: z.string().optional(),
		}),
		async execute(_id, params, signal) {
			const args = ["send", params.peer]
			if (params.kind) args.push("--kind", params.kind)
			if (params.push === false) args.push("--no-push")
			if (params.from) args.push("--as", params.from)
			args.push("--", params.text)
			return out(await run(args, signal), "send produced no output")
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
