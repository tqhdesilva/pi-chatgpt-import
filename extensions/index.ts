import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type ChatRole = "user" | "assistant";

interface ImportedMessage {
	index: number;
	id?: string;
	role: ChatRole;
	createdAt?: number;
	text: string;
}

interface ImportResult {
	sourceUrl: string;
	finalUrl: string;
	title: string;
	conversationId?: string;
	createdAt?: number;
	updatedAt?: number;
	messageCount: number;
	transcriptPath: string;
	metadataPath: string;
}

function stripWrappingQuotes(value: string): string {
	const trimmed = value.trim();
	if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function splitFirstArgument(input: string): { first: string; rest: string } | undefined {
	const trimmed = input.trim();
	if (!trimmed) return undefined;

	const quote = trimmed[0];
	if (quote === '"' || quote === "'") {
		let escaped = false;
		for (let index = 1; index < trimmed.length; index += 1) {
			const char = trimmed[index];
			if (escaped) {
				escaped = false;
				continue;
			}
			if (char === "\\") {
				escaped = true;
				continue;
			}
			if (char === quote) {
				return {
					first: trimmed.slice(1, index),
					rest: trimmed.slice(index + 1).trim(),
				};
			}
		}
	}

	const match = trimmed.match(/\s/);
	if (!match || match.index === undefined) {
		return { first: stripWrappingQuotes(trimmed), rest: "" };
	}

	return {
		first: stripWrappingQuotes(trimmed.slice(0, match.index)),
		rest: trimmed.slice(match.index).trim(),
	};
}

function parseShareUrl(value: string): URL {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error("Expected a ChatGPT share URL, for example https://chatgpt.com/share/...");
	}

	const host = url.hostname.toLowerCase();
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new Error("ChatGPT share URL must use http or https.");
	}
	if (host !== "chatgpt.com" && host !== "chat.openai.com") {
		throw new Error("Only chatgpt.com and chat.openai.com share URLs are supported.");
	}
	if (!url.pathname.startsWith("/share/")) {
		throw new Error("Expected a ChatGPT share URL whose path starts with /share/.");
	}

	return url;
}

async function fetchShareHtml(url: URL, signal?: AbortSignal): Promise<{ html: string; finalUrl: string }> {
	const response = await fetch(url.toString(), {
		redirect: "follow",
		signal,
		headers: {
			"user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36",
			accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
			"accept-language": "en-US,en;q=0.9",
		},
	});

	if (!response.ok) {
		throw new Error(`ChatGPT returned HTTP ${response.status} for ${url.toString()}.`);
	}

	return {
		html: await response.text(),
		finalUrl: response.url,
	};
}

function extractReactRouterStream(html: string): string {
	const chunks: string[] = [];
	const needle = "streamController.enqueue(";
	let position = 0;

	while ((position = html.indexOf(needle, position)) !== -1) {
		let cursor = position + needle.length;
		while (/\s/.test(html[cursor] ?? "")) cursor += 1;

		const quote = html[cursor];
		if (quote !== '"' && quote !== "'") {
			position = cursor + 1;
			continue;
		}

		let escaped = false;
		let end = cursor + 1;
		for (; end < html.length; end += 1) {
			const char = html[end];
			if (escaped) {
				escaped = false;
				continue;
			}
			if (char === "\\") {
				escaped = true;
				continue;
			}
			if (char === quote) break;
		}

		if (end >= html.length) break;

		const literal = html.slice(cursor, end + 1);
		try {
			chunks.push(JSON.parse(literal));
		} catch {
			throw new Error("Could not decode the ChatGPT page stream payload.");
		}

		position = end + 1;
	}

	if (chunks.length === 0) {
		throw new Error("Could not find the ChatGPT shared conversation payload in the page.");
	}

	return chunks.join("");
}

function sliceFirstJsonArray(text: string): string {
	const start = text.indexOf("[");
	if (start === -1) throw new Error("Could not find the serialized conversation table.");

	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let index = start; index < text.length; index += 1) {
		const char = text[index];

		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (char === "\\") {
				escaped = true;
			} else if (char === '"') {
				inString = false;
			}
			continue;
		}

		if (char === '"') {
			inString = true;
			continue;
		}
		if (char === "[") {
			depth += 1;
			continue;
		}
		if (char === "]") {
			depth -= 1;
			if (depth === 0) return text.slice(start, index + 1);
		}
	}

	throw new Error("The serialized conversation table was incomplete.");
}

function decodeFlattenedValue(table: unknown[]): unknown {
	const cache = new Map<number, unknown>();

	function hydrate(reference: unknown): unknown {
		if (typeof reference !== "number") return reference;
		if (reference < 0) return undefined;
		if (cache.has(reference)) return cache.get(reference);

		const value = table[reference];

		if (Array.isArray(value)) {
			const array: unknown[] = [];
			cache.set(reference, array);
			for (const item of value) array.push(hydrate(item));
			return array;
		}

		if (value && typeof value === "object") {
			const object: Record<string, unknown> = {};
			cache.set(reference, object);
			for (const [keyReference, valueReference] of Object.entries(value)) {
				const match = keyReference.match(/^_(\d+)$/);
				const key = match ? hydrate(Number(match[1])) : keyReference;
				if (key === undefined) continue;
				object[String(key)] = hydrate(valueReference);
			}
			return object;
		}

		cache.set(reference, value);
		return value;
	}

	return hydrate(0);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

function findConversationData(value: unknown, seen = new Set<unknown>()): Record<string, unknown> | undefined {
	const record = asRecord(value);
	if (!record || seen.has(record)) return undefined;
	seen.add(record);

	if (Array.isArray(record.linear_conversation) && asRecord(record.mapping)) {
		return record;
	}

	for (const child of Object.values(record)) {
		const found = findConversationData(child, seen);
		if (found) return found;
	}

	return undefined;
}

function textFromContent(content: unknown): string {
	const record = asRecord(content);
	if (!record) return "";

	const parts = Array.isArray(record.parts) ? record.parts : [];
	const textParts: string[] = [];

	for (const part of parts) {
		if (typeof part === "string") {
			textParts.push(part);
			continue;
		}

		const partRecord = asRecord(part);
		if (!partRecord) continue;

		if (typeof partRecord.text === "string") {
			textParts.push(partRecord.text);
			continue;
		}

		if (typeof partRecord.name === "string") {
			textParts.push(`[attachment: ${partRecord.name}]`);
			continue;
		}

		const contentType = typeof partRecord.content_type === "string" ? partRecord.content_type : undefined;
		if (contentType) textParts.push(`[${contentType}]`);
	}

	return textParts.join("\n").trim();
}

function shouldSkipMessage(message: Record<string, unknown>, role: string): boolean {
	const metadata = asRecord(message.metadata) ?? {};

	if (metadata.is_visually_hidden_from_conversation) return true;
	if (metadata.is_user_system_message) return true;
	if (metadata.is_thinking_preamble_message) return true;
	if (metadata.is_redacted) return true;

	const channel = typeof metadata.channel === "string" ? metadata.channel : undefined;
	if (role === "assistant" && channel && channel !== "final") return true;

	return false;
}

function extractMessages(data: Record<string, unknown>): ImportedMessage[] {
	const linearConversation = Array.isArray(data.linear_conversation) ? data.linear_conversation : [];
	const messages: ImportedMessage[] = [];

	for (const node of linearConversation) {
		const nodeRecord = asRecord(node);
		const message = asRecord(nodeRecord?.message);
		if (!message) continue;

		const author = asRecord(message.author);
		const role = typeof author?.role === "string" ? author.role : undefined;
		if (role !== "user" && role !== "assistant") continue;
		if (shouldSkipMessage(message, role)) continue;

		const text = textFromContent(message.content);
		if (!text) continue;

		messages.push({
			index: messages.length + 1,
			id: typeof message.id === "string" ? message.id : undefined,
			role,
			createdAt: typeof message.create_time === "number" ? message.create_time : undefined,
			text,
		});
	}

	return messages;
}

function formatDate(seconds: unknown): string | undefined {
	if (typeof seconds !== "number" || !Number.isFinite(seconds)) return undefined;
	return new Date(seconds * 1000).toISOString();
}

function sanitizeTitle(title: unknown): string {
	if (typeof title !== "string" || !title.trim()) return "ChatGPT shared conversation";
	return title.trim();
}

function formatTranscript(sourceUrl: string, finalUrl: string, data: Record<string, unknown>, messages: ImportedMessage[]): string {
	const title = sanitizeTitle(data.title);
	const lines: string[] = [];

	lines.push(`# ${title}`);
	lines.push("");
	lines.push(`Source URL: ${sourceUrl}`);
	if (finalUrl !== sourceUrl) lines.push(`Final URL: ${finalUrl}`);
	if (typeof data.conversation_id === "string") lines.push(`Conversation ID: ${data.conversation_id}`);
	if (formatDate(data.create_time)) lines.push(`Created: ${formatDate(data.create_time)}`);
	if (formatDate(data.update_time)) lines.push(`Updated: ${formatDate(data.update_time)}`);
	lines.push(`Imported: ${new Date().toISOString()}`);
	lines.push(`Messages: ${messages.length}`);
	lines.push("");

	for (const message of messages) {
		const role = message.role === "user" ? "User" : "Assistant";
		lines.push(`## ${message.index}. ${role}`);
		lines.push("");
		const metadata: string[] = [];
		if (message.id) metadata.push(`id: ${message.id}`);
		if (formatDate(message.createdAt)) metadata.push(`created: ${formatDate(message.createdAt)}`);
		if (metadata.length > 0) {
			lines.push(`<!-- ${metadata.join(", ")} -->`);
			lines.push("");
		}
		lines.push(message.text.trimEnd());
		lines.push("");
	}

	return `${lines.join("\n").trimEnd()}\n`;
}

async function importChatGptShare(sourceUrl: URL, signal?: AbortSignal): Promise<ImportResult> {
	const fetched = await fetchShareHtml(sourceUrl, signal);
	const stream = extractReactRouterStream(fetched.html);
	const table = JSON.parse(sliceFirstJsonArray(stream));
	if (!Array.isArray(table)) throw new Error("The ChatGPT payload was not in the expected table format.");

	const decoded = decodeFlattenedValue(table);
	const data = findConversationData(decoded);
	if (!data) throw new Error("Could not locate a conversation inside the ChatGPT shared page.");

	const messages = extractMessages(data);
	if (messages.length === 0) throw new Error("The shared page did not contain any visible user or assistant messages.");

	const tempDirectory = await mkdtemp(path.join(tmpdir(), "pi-chatgpt-import-"));
	const transcriptPath = path.join(tempDirectory, "transcript.md");
	const metadataPath = path.join(tempDirectory, "metadata.json");
	const title = sanitizeTitle(data.title);

	await writeFile(transcriptPath, formatTranscript(sourceUrl.toString(), fetched.finalUrl, data, messages), "utf8");
	await writeFile(
		metadataPath,
		`${JSON.stringify(
			{
				sourceUrl: sourceUrl.toString(),
				finalUrl: fetched.finalUrl,
				title,
				conversationId: typeof data.conversation_id === "string" ? data.conversation_id : undefined,
				createdAt: formatDate(data.create_time),
				updatedAt: formatDate(data.update_time),
				importedAt: new Date().toISOString(),
				transcriptPath,
				messages,
			},
			null,
			2,
		)}\n`,
		"utf8",
	);

	return {
		sourceUrl: sourceUrl.toString(),
		finalUrl: fetched.finalUrl,
		title,
		conversationId: typeof data.conversation_id === "string" ? data.conversation_id : undefined,
		createdAt: typeof data.create_time === "number" ? data.create_time : undefined,
		updatedAt: typeof data.update_time === "number" ? data.update_time : undefined,
		messageCount: messages.length,
		transcriptPath,
		metadataPath,
	};
}

function formatAgentMessage(result: ImportResult, instruction: string): string {
	const lines = [
		"Imported a ChatGPT shared conversation into temp files. The transcript text is not embedded in this message.",
		"",
		`Title: ${result.title}`,
		`Messages: ${result.messageCount}`,
		`Source URL: ${result.sourceUrl}`,
	];

	if (result.finalUrl !== result.sourceUrl) lines.push(`Final URL: ${result.finalUrl}`);
	if (result.conversationId) lines.push(`Conversation ID: ${result.conversationId}`);
	if (formatDate(result.createdAt)) lines.push(`Created: ${formatDate(result.createdAt)}`);
	if (formatDate(result.updatedAt)) lines.push(`Updated: ${formatDate(result.updatedAt)}`);

	lines.push(`Transcript file: ${result.transcriptPath}`);
	lines.push(`Metadata file: ${result.metadataPath}`);
	lines.push("");
	lines.push("Use read, bash, grep, or a subagent against those file paths if you need the chat content. Do not assume the transcript is already in context.");

	if (instruction.trim()) {
		lines.push("");
		lines.push(`User request: ${instruction.trim()}`);
	} else {
		lines.push("");
		lines.push("User request: Keep this imported chat available for follow-up. Acknowledge the import briefly.");
	}

	return lines.join("\n");
}

export default function chatGptImportExtension(pi: ExtensionAPI) {
	pi.registerCommand("chatgpt-import", {
		description: "Import a ChatGPT share URL into a temp transcript file",
		handler: async (args, ctx) => {
			const parsed = splitFirstArgument(args);
			if (!parsed) {
				ctx.ui.notify("Usage: /chatgpt-import <chatgpt-share-url> [request]", "warning");
				return;
			}

			let url: URL;
			try {
				url = parseShareUrl(parsed.first);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(message, "warning");
				return;
			}

			try {
				ctx.ui.notify("Importing ChatGPT shared conversation...", "info");
				const result = await importChatGptShare(url, ctx.signal);
				const agentMessage = formatAgentMessage(result, parsed.rest);

				if (ctx.isIdle()) {
					pi.sendUserMessage(agentMessage);
				} else {
					pi.sendUserMessage(agentMessage, { deliverAs: "followUp" });
					ctx.ui.notify("ChatGPT import queued as a follow-up message.", "info");
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Could not import ChatGPT shared conversation: ${message}`, "error");
			}
		},
	});
}
