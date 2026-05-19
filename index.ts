import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Type } from "typebox";

type ExtensionContext = {
	cwd: string;
	sessionManager: {
		getSessionFile(): string | undefined;
	};
	ui: {
		notify(message: string, level?: "info" | "warning" | "error"): void;
		setStatus(id: string, text: string): void;
	};
	getSystemPrompt(): string;
};

type ToolCallEvent = {
	toolName: string;
	input?: Record<string, unknown>;
};

type ExtensionAPI = {
	on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown | Promise<unknown>): void;
	registerTool(definition: Record<string, unknown>): void;
	registerCommand(name: string, options: { description: string; handler: (args: string, ctx: ExtensionContext) => unknown | Promise<unknown> }): void;
};

type JsonSchema = {
	type?: string;
	description?: string;
	default?: unknown;
	enum?: unknown[];
	items?: JsonSchema;
	properties?: Record<string, JsonSchema>;
	required?: string[];
	additionalProperties?: boolean;
};

type MCPTool = {
	name: string;
	title?: string;
	description?: string;
	inputSchema: JsonSchema & {
		type: "object";
		properties?: Record<string, JsonSchema>;
		required?: string[];
	};
};

type CounterState = {
	read: number;
	grep: number;
};

const EXTENSION_ID = "serena";
const REMIND_READ_THRESHOLD = 3;
const REMIND_GREP_THRESHOLD = 3;
const READ_SUGGESTION = [
	"Too many raw file reads without Serena.",
	"Use Serena symbolic tools instead: `find_symbol`, `get_symbols_overview`, `find_referencing_symbols`, `search_for_pattern`.",
].join(" ");
const GREP_SUGGESTION = [
	"Too many grep/rg searches without Serena.",
	"Use Serena symbolic tools instead: `search_for_pattern`, `find_symbol`, `find_file`, `list_dir`.",
].join(" ");

class SerenaBridge {
	private client: Client | null = null;
	private transport: StdioClientTransport | null = null;
	private tools = new Map<string, MCPTool>();
	private registered = new Set<string>();
	private initPromise: Promise<void> | null = null;
	private cwd: string | null = null;
	private lastError: string | null = null;

	async ensure(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
		if (this.initPromise && this.cwd === ctx.cwd) {
			return this.initPromise;
		}
		this.initPromise = this.connect(pi, ctx);
		return this.initPromise;
	}

	async reconnect(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
		await this.close();
		this.initPromise = this.connect(pi, ctx);
		return this.initPromise;
	}

	private async connect(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
		this.cwd = ctx.cwd;
		this.lastError = null;
		this.tools.clear();

		const transport = new StdioClientTransport({
			command: "serena",
			args: ["start-mcp-server", "--context", "claude-code", "--project-from-cwd"],
			cwd: ctx.cwd,
			stderr: "pipe",
		});
		const stderrChunks: string[] = [];
		if (transport.stderr) {
			transport.stderr.on("data", (chunk: unknown) => {
				stderrChunks.push(String(chunk));
				if (stderrChunks.length > 20) stderrChunks.shift();
			});
		}

		const client = new Client({ name: "pi-serena", version: "0.1.0" }, { capabilities: {} });
		try {
			await client.connect(transport);
			const listed = await client.listTools();
			this.client = client;
			this.transport = transport;
			for (const tool of listed.tools) {
				this.tools.set(tool.name, tool as MCPTool);
				if (this.registered.has(tool.name)) continue;
				this.registered.add(tool.name);
				pi.registerTool(this.makeTool(tool as MCPTool));
			}
			ctx.ui.setStatus(EXTENSION_ID, `serena:${listed.tools.length}`);
		} catch (error) {
			this.lastError = this.formatError(error, stderrChunks);
			ctx.ui.setStatus(EXTENSION_ID, "serena:offline");
			throw new Error(this.lastError);
		}
	}

	private makeTool(tool: MCPTool) {
		const bridge = this;
		return {
			name: tool.name,
			label: tool.title ?? prettifyName(tool.name),
			description: tool.description ?? `Serena tool: ${tool.name}`,
			parameters: jsonSchemaToTypeBox(tool.inputSchema, tool.description),
			promptGuidelines: [
				`Use ${tool.name} when Serena symbolic code navigation or structural editing fits better than repeated raw read/grep/edit calls.`,
			],
			async execute(
				_toolCallId: string,
				params: Record<string, unknown>,
				signal?: AbortSignal,
				_onUpdate?: ((update: { content?: Array<{ type: "text"; text: string }>; details?: unknown }) => void) | undefined,
			): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown }> {
				if (!bridge.client) {
					throw new Error(bridge.lastError ?? "Serena not connected");
				}
				const result = await bridge.client.callTool(
					{ name: tool.name, arguments: params },
					undefined,
					{ signal },
				);
				const content = mcpContentToPi(Array.isArray(result.content) ? (result.content as Array<Record<string, unknown>>) : []);
				if (result.isError) {
					throw new Error(content.map((part) => part.text).join("\n") || `${tool.name} failed`);
				}
				return {
					content: content.length > 0 ? content : [{ type: "text", text: `${tool.name} ok` }],
					details: result,
				};
			},
		};
	}

	async close(): Promise<void> {
		try {
			await this.transport?.close();
		} catch {
			// noop
		}
		this.client = null;
		this.transport = null;
		this.cwd = null;
		this.initPromise = null;
	}

	hasTool(name: string) {
		return this.tools.has(name);
	}

	getStatus() {
		return {
			connected: !!this.client,
			cwd: this.cwd,
			toolCount: this.tools.size,
			error: this.lastError,
		};
	}

	private formatError(error: unknown, stderrChunks: string[]) {
		const head = error instanceof Error ? error.message : String(error);
		const stderr = stderrChunks.join("").trim();
		return stderr ? `${head}\n${stderr}` : head;
	}
}

function prettifyName(name: string) {
	return name
		.split(/[_-]+/g)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

function jsonSchemaToTypeBox(schema: JsonSchema | undefined, description?: string): unknown {
	if (!schema || typeof schema !== "object") {
		return Type.Any({ description });
	}

	if (Array.isArray(schema.enum) && schema.enum.length > 0) {
		const literals = schema.enum
			.filter((value): value is string | number | boolean => ["string", "number", "boolean"].includes(typeof value))
			.map((value) => Type.Literal(value));
		if (literals.length > 0) {
			return literals.length === 1 ? literals[0] : Type.Unsafe({ anyOf: literals, description: schema.description ?? description });
		}
	}

	const options = {
		description: schema.description ?? description,
		default: schema.default,
	};

	switch (schema.type) {
		case "string":
			return Type.String(options);
		case "integer":
			return Type.Integer(options);
		case "number":
			return Type.Number(options);
		case "boolean":
			return Type.Boolean(options);
		case "array":
			return Type.Array(jsonSchemaToTypeBox(schema.items, options.description) as never, options);
		case "object": {
			const properties = schema.properties ?? {};
			const required = new Set(schema.required ?? []);
			const mapped: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(properties)) {
				const converted = jsonSchemaToTypeBox(value, key);
				mapped[key] = required.has(key) ? (converted as never) : Type.Optional(converted as never);
			}
			return Type.Object(mapped as never, {
				...options,
				additionalProperties: schema.additionalProperties === true,
			});
		}
		default:
			return Type.Any(options);
	}
}

function mcpContentToPi(content: Array<Record<string, unknown>>) {
	const out: Array<{ type: "text"; text: string }> = [];
	for (const part of content) {
		if (part.type === "text" && typeof part.text === "string") {
			out.push({ type: "text", text: part.text });
			continue;
		}
		if (part.type === "resource" && part.resource && typeof part.resource === "object") {
			const resource = part.resource as Record<string, unknown>;
			if (typeof resource.text === "string") {
				out.push({ type: "text", text: resource.text });
				continue;
			}
			if (typeof resource.uri === "string") {
				out.push({ type: "text", text: `[resource] ${resource.uri}` });
				continue;
			}
		}
		if (part.type === "resource_link") {
			const name = typeof part.name === "string" ? part.name : "resource";
			const uri = typeof part.uri === "string" ? part.uri : "";
			out.push({ type: "text", text: uri ? `[resource_link] ${name}: ${uri}` : `[resource_link] ${name}` });
			continue;
		}
		out.push({ type: "text", text: JSON.stringify(part, null, 2) });
	}
	return out;
}

function isSearchCommand(command: string) {
	return /(^|\s)(rg|grep|ag|ack|egrep|fgrep)(\s|$)/.test(command);
}

export default function serenaExtension(pi: ExtensionAPI) {
	const bridge = new SerenaBridge();
	const counters = new Map<string, CounterState>();

	function reset(sessionKey: string) {
		counters.set(sessionKey, { read: 0, grep: 0 });
	}

	function getSessionKey(ctx: ExtensionContext) {
		return ctx.sessionManager.getSessionFile() ?? `cwd:${ctx.cwd}`;
	}

	pi.on("session_start", async (_event, ctx) => {
		reset(getSessionKey(ctx));
		try {
			await bridge.ensure(pi, ctx);
		} catch (error) {
			ctx.ui.notify(`Serena unavailable: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		counters.delete(getSessionKey(ctx));
		await bridge.close();
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		try {
			await bridge.ensure(pi, ctx);
		} catch {
			return;
		}
		return {
			systemPrompt:
				ctx.getSystemPrompt() +
				"\n\nSerena symbolic tools are available in this session. Prefer Serena tools for symbol-aware navigation, structural edits, reference search, and code exploration before repeated raw read or grep usage.",
		};
	});

	pi.on("tool_call", async (event, ctx) => {
		const toolEvent = event as ToolCallEvent;
		const sessionKey = getSessionKey(ctx);
		const current = counters.get(sessionKey) ?? { read: 0, grep: 0 };

		if (typeof toolEvent.toolName === "string" && bridge.hasTool(toolEvent.toolName)) {
			reset(sessionKey);
			return;
		}

		if (toolEvent.toolName === "read") {
			current.read += 1;
			current.grep = 0;
			counters.set(sessionKey, current);
			if (current.read >= REMIND_READ_THRESHOLD) {
				reset(sessionKey);
				return { block: true, reason: READ_SUGGESTION };
			}
			return;
		}

		if (
			toolEvent.toolName === "bash" &&
			typeof toolEvent.input?.command === "string" &&
			isSearchCommand(toolEvent.input.command)
		) {
			current.grep += 1;
			current.read = 0;
			counters.set(sessionKey, current);
			if (current.grep >= REMIND_GREP_THRESHOLD) {
				reset(sessionKey);
				return { block: true, reason: GREP_SUGGESTION };
			}
			return;
		}
	});

	pi.registerCommand("serena-status", {
		description: "Show Serena bridge status",
		handler: async (_args, ctx) => {
			const status = bridge.getStatus();
			const lines = [
				`connected: ${status.connected}`,
				`cwd: ${status.cwd ?? "-"}`,
				`toolCount: ${status.toolCount}`,
				`error: ${status.error ?? "-"}`,
			];
			ctx.ui.notify(lines.join(" | "), status.connected ? "info" : "warning");
		},
	});

	pi.registerCommand("serena-reconnect", {
		description: "Reconnect Serena MCP bridge",
		handler: async (_args, ctx) => {
			await bridge.reconnect(pi, ctx);
			ctx.ui.notify("Serena reconnected", "info");
		},
	});
}
