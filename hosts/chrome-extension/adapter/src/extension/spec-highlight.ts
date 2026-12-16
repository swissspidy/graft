/**
 * Lightweight syntax highlighter for Graft spec files (YAML frontmatter +
 * Markdown + `{#criterion-id}` anchors) used by the Chrome extension options
 * page. Mirrors the WordPress SpecEditor token grammar with zero dependencies.
 */

export type SpecTokenKind =
	| 'plain'
	| 'delimiter'
	| 'comment'
	| 'key'
	| 'punct'
	| 'string'
	| 'number'
	| 'heading'
	| 'bullet'
	| 'criterion'
	| 'code'
	| 'bold';

export interface SpecToken {
	kind: SpecTokenKind;
	text: string;
}

function tokenizeYamlValue(value: string): SpecToken[] {
	const tokens: SpecToken[] = [];
	const push = (kind: SpecTokenKind, text: string) => {
		if (!text) {
			return;
		}
		const prev = tokens[tokens.length - 1];
		if (prev && prev.kind === kind) {
			prev.text += text;
		} else {
			tokens.push({ kind, text });
		}
	};

	let i = 0;
	const n = value.length;
	while (i < n) {
		const ch = value[i]!;

		// Whitespace run: consume once; if followed by '#', the rest of the line is a comment.
		if (ch === ' ' || ch === '\t') {
			let end = i + 1;
			while (end < n && (value[end] === ' ' || value[end] === '\t')) {
				end++;
			}
			if (end < n && value[end] === '#') {
				push('comment', value.slice(i));
				break;
			}
			push('plain', value.slice(i, end));
			i = end;
			continue;
		}

		// Quoted string (double or single): scan linearly, respecting escapes.
		if (ch === '"' || ch === "'") {
			let end = i + 1;
			while (end < n) {
				if (ch === '"' && value[end] === '\\' && end + 1 < n) {
					end += 2;
					continue;
				}
				if (value[end] === ch) {
					end++;
					break;
				}
				end++;
			}
			push('string', value.slice(i, end));
			i = end;
			continue;
		}

		// Punctuation.
		if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ',' || ch === ':') {
			push('punct', ch);
			i++;
			continue;
		}

		// Word / scalar token up to next delimiter.
		let end = i + 1;
		while (end < n) {
			const c = value[end]!;
			if (c === ' ' || c === '\t' || c === '"' || c === "'" || c === '{' || c === '}' || c === '[' || c === ']' || c === ',' || c === ':') {
				break;
			}
			end++;
		}
		const word = value.slice(i, end);
		if (word === 'true' || word === 'false' || word === 'null' || /^\d+(?:\.\d+)?$/.test(word)) {
			push('number', word);
		} else {
			push('plain', word);
		}
		i = end;
	}
	return tokens;
}

function appendTokens(target: SpecToken[], source: SpecToken[]): void {
	for (const token of source) {
		target.push(token);
	}
}

function tokenizeYamlLine(line: string): SpecToken[] {
	if (/^\s*#/.test(line)) {
		return [{ kind: 'comment', text: line }];
	}
	const listMatch = /^(\s*)(-\s+)(.*)$/.exec(line);
	if (listMatch) {
		const [, indent = '', bullet = '', rest = ''] = listMatch;
		const tokens: SpecToken[] = [];
		if (indent) {
			tokens.push({ kind: 'plain', text: indent });
		}
		tokens.push({ kind: 'bullet', text: bullet });
		const kv = /^([A-Za-z0-9_.-]+)(:)(.*)$/.exec(rest);
		if (kv) {
			tokens.push({ kind: 'key', text: kv[1]! }, { kind: 'punct', text: kv[2]! });
			appendTokens(tokens, tokenizeYamlValue(kv[3]!));
		} else {
			appendTokens(tokens, tokenizeYamlValue(rest));
		}
		return tokens;
	}
	const kvMatch = /^(\s*)([A-Za-z0-9_.-]+)(:)(.*)$/.exec(line);
	if (kvMatch) {
		const [, indent = '', key = '', colon = '', rest = ''] = kvMatch;
		const tokens: SpecToken[] = [];
		if (indent) {
			tokens.push({ kind: 'plain', text: indent });
		}
		tokens.push({ kind: 'key', text: key }, { kind: 'punct', text: colon });
		appendTokens(tokens, tokenizeYamlValue(rest));
		return tokens;
	}
	return tokenizeYamlValue(line);
}

function tokenizeMarkdownInline(text: string): SpecToken[] {
	const tokens: SpecToken[] = [];
	const regex = /(\{#[a-z0-9][a-z0-9-]*\})|(`[^`]+`)|(\*\*[^*]+\*\*)/g;
	let last = 0;
	for (const match of text.matchAll(regex)) {
		const index = match.index ?? 0;
		if (index > last) {
			tokens.push({ kind: 'plain', text: text.slice(last, index) });
		}
		if (match[1]) {
			tokens.push({ kind: 'criterion', text: match[1] });
		} else if (match[2]) {
			tokens.push({ kind: 'code', text: match[2] });
		} else if (match[3]) {
			tokens.push({ kind: 'bold', text: match[3] });
		}
		last = index + match[0].length;
	}
	if (last < text.length) {
		tokens.push({ kind: 'plain', text: text.slice(last) });
	}
	return tokens;
}

function tokenizeMarkdownLine(line: string): SpecToken[] {
	if (/^#{1,6}\s/.test(line)) {
		return [{ kind: 'heading', text: line }];
	}
	const listMatch = /^(\s*)([-*]\s+)(.*)$/.exec(line);
	if (listMatch) {
		const [, indent = '', bullet = '', rest = ''] = listMatch;
		const tokens: SpecToken[] = [];
		if (indent) {
			tokens.push({ kind: 'plain', text: indent });
		}
		tokens.push({ kind: 'bullet', text: bullet });
		appendTokens(tokens, tokenizeMarkdownInline(rest));
		return tokens;
	}
	return tokenizeMarkdownInline(line);
}

export function tokenizeSpecLines(source: string): SpecToken[][] {
	const lines = source.split('\n');
	let inFrontmatter = false;
	let frontmatterClosed = false;

	return lines.map((line, index) => {
		if (index === 0 && line.trim() === '---') {
			inFrontmatter = true;
			return [{ kind: 'delimiter', text: line }];
		}
		if (inFrontmatter && !frontmatterClosed && line.trim() === '---') {
			inFrontmatter = false;
			frontmatterClosed = true;
			return [{ kind: 'delimiter', text: line }];
		}
		if (inFrontmatter) {
			return tokenizeYamlLine(line);
		}
		return tokenizeMarkdownLine(line);
	});
}

export function renderHighlightedSpec(
	source: string,
	pre: HTMLPreElement,
	gutter: HTMLElement,
	lineSeverity: Map<number, 'error' | 'warning'>,
): void {
	const lines = tokenizeSpecLines(source);
	const preFrag = document.createDocumentFragment();
	const gutterFrag = document.createDocumentFragment();

	lines.forEach((tokens, idx) => {
		const lineNum = idx + 1;
		const severity = lineSeverity.get(lineNum);

		const gutterLine = document.createElement('div');
		gutterLine.textContent = String(lineNum);
		if (severity) {
			gutterLine.dataset.severity = severity;
		}
		gutterFrag.append(gutterLine);

		const codeLine = document.createElement('div');
		if (severity) {
			codeLine.dataset.severity = severity;
		}
		if (tokens.length === 0) {
			codeLine.textContent = '\u200b';
		} else {
			for (const token of tokens) {
				const span = document.createElement('span');
				span.className = `tok-${token.kind}`;
				span.textContent = token.text;
				codeLine.append(span);
			}
		}
		preFrag.append(codeLine);
	});

	pre.replaceChildren(preFrag);
	gutter.replaceChildren(gutterFrag);
}
