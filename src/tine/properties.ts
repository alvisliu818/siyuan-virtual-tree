/**
 * Obsidian YAML frontmatter ⇄ Tine page properties.
 *
 * Tine is a Logseq editor: a page's properties are the `key:: value` lines at
 * the top of the page (its "preamble"). Obsidian keeps the same information in
 * the YAML frontmatter instead, and the property panel, search, tags and
 * dataviews all read it from there.
 *
 * The bridge shows the frontmatter to Tine as a preamble and folds the edited
 * preamble back into the header on save, so a property changed in Tine is a
 * property Obsidian sees — and a header written in Obsidian shows up as page
 * properties in Tine.
 *
 * Only what both sides can express takes part:
 *
 *   - scalars (`title: x`, `rating: 5`, `done: true`, dates), empty values and
 *     sequences of scalars (`tags`, flow or block style);
 *   - multi-line values (block scalars), nested maps, lists of maps, anchors
 *     and values carrying a YAML comment stay in the header untouched — Tine
 *     never sees them, so a save can never drop them;
 *   - `tine.*` keys are Tine's own page metadata and stay hidden too.
 *
 * The header is edited line by line, not re-serialized, so comments, ordering,
 * quoting and every untouched key survive a save byte for byte. Keys added in
 * Tine are appended, keys deleted there are removed. A list written in block
 * style comes back in flow style (`[a, b]`): that is the one formatting change
 * made on purpose, because it is what makes the list editable in Tine.
 */

export interface FrontmatterParts {
	/** The whole header, both `---` fences included. */
	raw: string;
	/** The text between the fences. */
	yaml: string;
	/** Everything after the header. */
	body: string;
}

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function splitFrontmatter(text: string): FrontmatterParts {
	const match = FRONTMATTER.exec(text);
	if (!match) return { raw: "", yaml: "", body: text };
	return { raw: match[0], yaml: match[1], body: text.slice(match[0].length) };
}

/** A Logseq page-property line: column zero, `key:: value`. */
const PROPERTY_LINE = /^([^\s:#][^:]*?)[ \t]*::[ \t]?(.*)$/;

/** A YAML top-level key. Column zero, no list dash, no comment. */
const YAML_KEY = /^(?![\s#-])([^:]+?)[ \t]*:(?:[ \t]*(.*))?$/;

const BLOCK_ITEM = /^[ \t]*-[ \t]+(.+)$/;

type ValueType = "scalar" | "list" | "null" | "other";

interface HeaderEntry {
	kind: "entry";
	key: string;
	type: ValueType;
	/** Inline value text as written, without the key and colon. */
	value: string;
	/** Items of a `list` entry, unquoted. */
	items: string[];
	/** The physical lines this entry owns, first line included. */
	lines: string[];
}

interface HeaderRaw {
	kind: "raw";
	lines: string[];
}

type HeaderBlock = HeaderEntry | HeaderRaw;

function isHiddenKey(key: string): boolean {
	return key.trim().toLowerCase().startsWith("tine.");
}

/** Strip YAML quoting from a scalar as written in the header. */
function unquote(text: string): string {
	const value = text.trim();
	if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
		try {
			return JSON.parse(value) as string;
		} catch {
			return value.slice(1, -1);
		}
	}
	if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
		return value.slice(1, -1).replace(/''/g, "'");
	}
	return value;
}

/** Split a flow sequence body (`a, "b, c"`) on its separating commas. */
function splitFlowItems(body: string): string[] | null {
	const items: string[] = [];
	let current = "";
	let quote: string | null = null;
	for (let i = 0; i < body.length; i++) {
		const char = body[i];
		if (quote) {
			current += char;
			if (char === quote && body[i - 1] !== "\\") quote = null;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			current += char;
			continue;
		}
		// Nested collections are not a scalar sequence.
		if (char === "[" || char === "{" || char === "]") return null;
		if (char === ",") {
			items.push(current.trim());
			current = "";
			continue;
		}
		current += char;
	}
	if (quote) return null;
	items.push(current.trim());
	return items;
}

/** Whether this inline value is something the preamble can represent. */
function classifyValue(valueText: string): ValueType {
	const value = valueText.trim();
	if (!value) return "null";
	if (value === "~" || /^null$/i.test(value)) return "null";
	if (/^[|>&*!{]/.test(value)) return "other";
	// A trailing ` # comment` would silently become part of the value.
	if (/[ \t]#/.test(value) && !/^["']/.test(value)) return "other";
	if (value.startsWith("[")) {
		if (!value.endsWith("]")) return "other";
		return splitFlowItems(value.slice(1, -1)) ? "list" : "other";
	}
	return "scalar";
}

function parseHeader(yaml: string): HeaderBlock[] {
	const lines = yaml.split(/\r?\n/);
	const blocks: HeaderBlock[] = [];
	let index = 0;
	while (index < lines.length) {
		const line = lines[index];
		const match = line.trim() && !line.startsWith(" ") && !line.startsWith("\t") ? YAML_KEY.exec(line) : null;
		if (!match) {
			blocks.push({ kind: "raw", lines: [line] });
			index++;
			continue;
		}
		const entry: HeaderEntry = {
			kind: "entry",
			key: match[1].trim(),
			type: "scalar",
			value: match[2] ?? "",
			items: [],
			lines: [line],
		};
		index++;
		// Continuation lines: indented text, block-list items, block scalars.
		while (index < lines.length) {
			const next = lines[index];
			if (next.startsWith(" ") || next.startsWith("\t") || BLOCK_ITEM.test(next)) {
				entry.lines.push(next);
				index++;
				continue;
			}
			break;
		}
		if (entry.lines.length > 1) {
			const items = entry.lines.slice(1).map((next) => BLOCK_ITEM.exec(next));
			const blockList = items.every((item) => item) && !entry.value.trim();
			if (blockList) {
				entry.type = "list";
				entry.items = items.map((item) => unquote(item?.[1] ?? ""));
			} else {
				entry.type = "other";
			}
		} else {
			entry.type = classifyValue(entry.value);
			if (entry.type === "list") {
				const flow = splitFlowItems(entry.value.trim().slice(1, -1)) ?? [];
				entry.items = flow.map(unquote);
			}
		}
		blocks.push(entry);
	}
	return blocks;
}

/** The value Tine shows for one representable entry. */
function propertyValueOf(entry: HeaderEntry): string {
	if (entry.type === "list") return entry.items.join(", ");
	if (entry.type === "null") return "";
	return unquote(entry.value);
}

function representable(entry: HeaderEntry): boolean {
	return entry.type !== "other" && !isHiddenKey(entry.key);
}

/** The preamble Tine should see for a header, in header order. */
export function headerToPreamble(header: string): string {
	if (!header) return "";
	const blocks = parseHeader(splitFrontmatter(header).yaml);
	const lines: string[] = [];
	for (const block of blocks) {
		if (block.kind !== "entry" || !representable(block)) continue;
		const value = propertyValueOf(block);
		lines.push(value ? `${block.key}:: ${value}` : `${block.key}::`);
	}
	return lines.join("\n");
}

/** `preamble` + blank line + `body`, or the body alone when nothing shows. */
export function pageTextForTine(header: string, body: string): string {
	const preamble = headerToPreamble(header);
	if (!preamble) return body;
	return `${preamble}\n\n${trimLeadingBlankLines(body)}`;
}

interface Preamble {
	entries: Array<[string, string]>;
	body: string;
}

/** Split the text Tine saved into its property lines and the body. */
export function splitPreamble(text: string): Preamble {
	const lines = text.split(/\r?\n/);
	const entries: Array<[string, string]> = [];
	let index = 0;
	while (index < lines.length) {
		const match = PROPERTY_LINE.exec(lines[index]);
		if (!match) break;
		entries.push([match[1].trim(), match[2].trim()]);
		index++;
	}
	return { entries, body: trimLeadingBlankLines(lines.slice(index).join("\n")) };
}

type ScalarKind = "number" | "boolean" | "string";

function scalarKind(entry: HeaderEntry): ScalarKind {
	const text = entry.value.trim();
	if (/^-?\d+(?:\.\d+)?$/.test(text)) return "number";
	if (/^(?:true|false)$/i.test(text)) return "boolean";
	return "string";
}

const RESERVED = /^(?:true|false|null|yes|no|on|off|~)$/i;
const NUMERIC = /^-?\d+(?:\.\d+)?$/;
const UNSAFE = /[:#[\]{}&*!|>'"%@`,]/;

/** Keys Obsidian reads as lists, for properties first written in Tine. */
const LIST_KEYS = new Set(["tags", "tag", "aliases", "alias", "cssclasses"]);

/** One scalar as YAML, quoted only when it must be. */
function yamlText(value: string): string {
	if (!value) return '""';
	if (!UNSAFE.test(value) && !RESERVED.test(value) && !NUMERIC.test(value) && !/^[\s]|[\s]$/.test(value)) {
		return value;
	}
	return JSON.stringify(value);
}

/** Keep the original type when the new text still fits it. */
function formatScalar(text: string, kind: ScalarKind): string {
	const value = text.trim();
	if (!value) return '""';
	if (kind === "number" && NUMERIC.test(value)) return value;
	if (kind === "boolean" && /^(?:true|false)$/i.test(value)) return value.toLowerCase();
	return yamlText(value);
}

function formatListEntry(key: string, value: string): string {
	const items = value
		.split(",")
		.map((item) => item.trim())
		.filter((item) => item !== "");
	if (!items.length) return `${key}: []`;
	return `${key}: [${items.map((item) => yamlText(item)).join(", ")}]`;
}

function rewriteEntry(entry: HeaderEntry, value: string): string {
	if (entry.type === "list") return formatListEntry(entry.key, value);
	if (entry.type === "null") {
		return value.trim() ? `${entry.key}: ${yamlText(value.trim())}` : `${entry.key}:`;
	}
	return `${entry.key}: ${formatScalar(value, scalarKind(entry))}`;
}

export interface MergedNote {
	/** The new header, fences included; empty when there are no properties. */
	header: string;
	/** The body, without the blank lines the header used to sit behind. */
	body: string;
}

function trimLeadingBlankLines(text: string): string {
	return text.replace(/^(?:[ \t]*\r?\n)+/, "");
}

/** The representable entries of a YAML block, as property lines see them. */
function yamlEntries(yaml: string): Array<[string, string]> {
	const entries: Array<[string, string]> = [];
	for (const block of parseHeader(yaml)) {
		if (block.kind !== "entry" || !representable(block)) continue;
		entries.push([block.key, propertyValueOf(block)]);
	}
	return entries;
}

/**
 * Fold what Tine saved back into the note's frontmatter.
 *
 * `originalHeader` is the header the page was opened with (empty for a note
 * that had none), so keys removed in Tine disappear and keys added there
 * appear, while every key Tine never saw is kept exactly as it was.
 *
 * Tine may hand the page back either as `key:: value` lines (its own model) or
 * as a `---` fenced block once the header has been edited in place, so both
 * shapes are accepted as the property source.
 */
export function mergeProperties(originalHeader: string, savedText: string): MergedNote {
	const wrapped = splitFrontmatter(savedText);
	const preamble = splitPreamble(savedText);
	const entries: Array<[string, string]> = wrapped.raw ? yamlEntries(wrapped.yaml) : preamble.entries;
	const body = wrapped.raw ? trimLeadingBlankLines(wrapped.body) : preamble.body;
	const hadHeader = FRONTMATTER.test(originalHeader);
	if (!hadHeader && !entries.length) return { header: "", body: savedText };

	const blocks = hadHeader ? parseHeader(splitFrontmatter(originalHeader).yaml) : [];
	const saved = new Map<string, string>();
	for (const [key, value] of entries) saved.set(key, value);
	const written = new Set<string>();
	const lines: string[] = [];

	for (const block of blocks) {
		if (block.kind === "raw" || !representable(block)) {
			lines.push(...block.lines);
			continue;
		}
		const value = saved.get(block.key);
		if (value === undefined) continue; // deleted in Tine
		written.add(block.key);
		lines.push(rewriteEntry(block, value));
	}
	for (const [key, value] of entries) {
		if (written.has(key) || isHiddenKey(key)) continue;
		if (!value) {
			lines.push(`${key}:`);
			continue;
		}
		// Keys Obsidian itself reads as lists: a comma list typed in Tine is
		// meant as a list here too.
		if (LIST_KEYS.has(key.trim().toLowerCase())) {
			lines.push(formatListEntry(key, value));
			continue;
		}
		lines.push(`${key}: ${yamlText(value)}`);
	}

	while (lines.length && lines[0].trim() === "") lines.shift();
	while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
	if (!lines.length) return { header: "", body };
	return { header: `---\n${lines.join("\n")}\n---\n`, body };
}
