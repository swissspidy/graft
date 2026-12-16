import { useMemo, useRef, type CSSProperties, type ReactNode } from 'react';

/**
 * Syntax-highlighted editor for Graft spec files (YAML frontmatter +
 * Markdown with `{#criterion-id}` anchors). Keeps a native `<textarea>`
 * layered over a scroll-synced highlighted `<pre>` so browser undo/redo,
 * selection, accessibility attributes, and automated form filling work
 * without a heavy third-party editor bundle.
 */

export interface EditorDiagnostic {
	severity: 'error' | 'warning';
	message: string;
	line?: number;
}

export interface SpecEditorProps {
	id: string;
	value: string;
	onChange(value: string): void;
	disabled?: boolean;
	diagnostics: EditorDiagnostic[];
	validating?: boolean;
	valid?: boolean;
	describedBy?: string;
}

type TokenKind =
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

interface Token {
	kind: TokenKind;
	text: string;
}

const tokenStyles: Record<TokenKind, CSSProperties> = {
	plain: { color: '#1d2327' },
	delimiter: { color: '#757575', fontWeight: 600 },
	comment: { color: '#6c7781', fontStyle: 'italic' },
	key: { color: '#135e96', fontWeight: 600 },
	punct: { color: '#646970' },
	string: { color: '#116329' },
	number: { color: '#7b2cbf' },
	heading: { color: '#0a4b78', fontWeight: 700 },
	bullet: { color: '#2271b1', fontWeight: 700 },
	criterion: { color: '#6f42c1', backgroundColor: '#f3efff', borderRadius: 3 },
	code: { color: '#9b2c2c', backgroundColor: '#f0f0f1', borderRadius: 3 },
	bold: { color: '#1d2327', fontWeight: 700 },
};

/** Tokenizes a YAML value segment linearly (strings, numbers, booleans, brackets, comments). */
function tokenizeYamlValue(value: string): Token[] {
	const tokens: Token[] = [];
	const push = (kind: TokenKind, text: string) => {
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

function appendTokens(target: Token[], source: Token[]): void {
	for (const token of source) {
		target.push(token);
	}
}

function tokenizeYamlLine(line: string): Token[] {
	if (/^\s*#/.test(line)) {
		return [{ kind: 'comment', text: line }];
	}
	const listMatch = /^(\s*)(-\s+)(.*)$/.exec(line);
	if (listMatch) {
		const [, indent = '', bullet = '', rest = ''] = listMatch;
		const tokens: Token[] = [];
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
		const tokens: Token[] = [];
		if (indent) {
			tokens.push({ kind: 'plain', text: indent });
		}
		tokens.push({ kind: 'key', text: key }, { kind: 'punct', text: colon });
		appendTokens(tokens, tokenizeYamlValue(rest));
		return tokens;
	}
	return tokenizeYamlValue(line);
}

function tokenizeMarkdownInline(text: string): Token[] {
	const tokens: Token[] = [];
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

function tokenizeMarkdownLine(line: string): Token[] {
	if (/^#{1,6}\s/.test(line)) {
		return [{ kind: 'heading', text: line }];
	}
	const listMatch = /^(\s*)([-*]\s+)(.*)$/.exec(line);
	if (listMatch) {
		const [, indent = '', bullet = '', rest = ''] = listMatch;
		const tokens: Token[] = [];
		if (indent) {
			tokens.push({ kind: 'plain', text: indent });
		}
		tokens.push({ kind: 'bullet', text: bullet });
		appendTokens(tokens, tokenizeMarkdownInline(rest));
		return tokens;
	}
	return tokenizeMarkdownInline(line);
}

/** Splits a Graft spec into highlighted token lists, one per line. */
export function tokenizeSpecLines(source: string): Token[][] {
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

const FONT_FAMILY = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';
const LINE_HEIGHT = 21;
const EDITOR_PADDING = 12;

export function SpecEditor({ id, value, onChange, disabled = false, diagnostics, validating = false, valid = false, describedBy }: SpecEditorProps) {
	const preRef = useRef<HTMLPreElement>(null);
	const gutterRef = useRef<HTMLDivElement>(null);

	const tokenizedLines = useMemo(() => tokenizeSpecLines(value), [value]);
	const lineSeverity = useMemo(() => {
		const map = new Map<number, 'error' | 'warning'>();
		for (const d of diagnostics) {
			if (!d.line) {
				continue;
			}
			if (d.severity === 'error' || !map.has(d.line)) {
				map.set(d.line, d.severity);
			}
		}
		return map;
	}, [diagnostics]);

	const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
	const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;

	const syncScroll = (target: HTMLTextAreaElement) => {
		if (preRef.current) {
			preRef.current.style.transform = `translate3d(${-target.scrollLeft}px, ${-target.scrollTop}px, 0)`;
		}
		if (gutterRef.current) {
			gutterRef.current.style.transform = `translateY(${-target.scrollTop}px)`;
		}
	};

	const statusBadge = (): ReactNode => {
		if (validating) {
			return (
				<span style={{ fontSize: 12, color: '#646970', background: '#f0f0f1', padding: '2px 8px', borderRadius: 999 }}>
					Checking…
				</span>
			);
		}
		if (errorCount > 0) {
			return (
				<span style={{ fontSize: 12, color: '#8a1c1c', background: '#fcf0f1', border: '1px solid #f0b8b8', padding: '2px 8px', borderRadius: 999, fontWeight: 500 }}>
					{errorCount} {errorCount === 1 ? 'error' : 'errors'}
				</span>
			);
		}
		if (warningCount > 0) {
			return (
				<span style={{ fontSize: 12, color: '#614200', background: '#fcf9e8', border: '1px solid #f0d78c', padding: '2px 8px', borderRadius: 999, fontWeight: 500 }}>
					Valid · {warningCount} {warningCount === 1 ? 'warning' : 'warnings'}
				</span>
			);
		}
		if (valid) {
			return (
				<span style={{ fontSize: 12, color: '#005c12', background: '#edfaef', border: '1px solid #b8e6bf', padding: '2px 8px', borderRadius: 999, fontWeight: 500 }}>
					Valid for this site
				</span>
			);
		}
		return null;
	};

	const sharedTextStyle: CSSProperties = {
		fontFamily: FONT_FAMILY,
		fontSize: 13,
		lineHeight: `${LINE_HEIGHT}px`,
		padding: EDITOR_PADDING,
		margin: 0,
		tabSize: 2,
		whiteSpace: 'pre',
		overflowWrap: 'normal',
		wordBreak: 'normal',
		boxSizing: 'border-box',
	};

	return (
		<div
			className="graft-spec-editor"
			style={{
				border: `1px solid ${!validating && errorCount > 0 ? '#d63638' : '#c3c4c7'}`,
				borderRadius: 6,
				overflow: 'hidden',
				background: '#fff',
			}}
		>
			<div
				style={{
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'space-between',
					gap: 8,
					padding: '8px 12px',
					background: '#f6f7f7',
					borderBottom: '1px solid #dcdcde',
					flexWrap: 'wrap',
				}}
			>
				<div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
					<label htmlFor={id} style={{ fontWeight: 600, color: '#1d2327' }}>
						Spec
					</label>
					<span id={`${id}-hint`} className="description" style={{ fontSize: 12, margin: 0 }}>
						Markdown with YAML frontmatter
					</span>
				</div>
				{statusBadge()}
			</div>
			<div
				style={{
					display: 'grid',
					gridTemplateColumns: '44px 1fr',
					height: 400,
					position: 'relative',
					background: disabled ? '#f6f7f7' : '#fff',
				}}
			>
				<div
					aria-hidden="true"
					style={{
						overflow: 'hidden',
						background: '#f6f7f7',
						borderRight: '1px solid #e2e4e7',
						userSelect: 'none',
						fontFamily: FONT_FAMILY,
						fontSize: 12,
						lineHeight: `${LINE_HEIGHT}px`,
						color: '#8c8f94',
						textAlign: 'right',
						position: 'relative',
					}}
				>
					<div ref={gutterRef} style={{ padding: `${EDITOR_PADDING}px 0`, willChange: 'transform' }}>
						{tokenizedLines.map((_, idx) => {
							const lineNum = idx + 1;
							const severity = lineSeverity.get(lineNum);
							return (
								<div
									key={lineNum}
									data-graft-line-status={severity}
									style={{
										paddingRight: 10,
										height: LINE_HEIGHT,
										color: severity === 'error' ? '#d63638' : severity === 'warning' ? '#996800' : '#8c8f94',
										fontWeight: severity ? 700 : 400,
										background: severity === 'error' ? 'rgba(214, 54, 56, 0.10)' : severity === 'warning' ? 'rgba(219, 166, 23, 0.14)' : 'transparent',
									}}
								>
									{lineNum}
								</div>
							);
						})}
					</div>
				</div>
				<div style={{ position: 'relative', overflow: 'hidden' }}>
					<pre
						ref={preRef}
						aria-hidden="true"
						style={{
							...sharedTextStyle,
							position: 'absolute',
							top: 0,
							left: 0,
							minWidth: '100%',
							minHeight: '100%',
							overflow: 'visible',
							pointerEvents: 'none',
							background: 'transparent',
							willChange: 'transform',
						}}
					>
						{tokenizedLines.map((tokens, idx) => {
							const lineNum = idx + 1;
							const severity = lineSeverity.get(lineNum);
							return (
								<div
									key={lineNum}
									style={{
										minHeight: LINE_HEIGHT,
										background: severity === 'error' ? 'rgba(214, 54, 56, 0.08)' : severity === 'warning' ? 'rgba(219, 166, 23, 0.10)' : 'transparent',
									}}
								>
									{tokens.length > 0
										? tokens.map((token, t) => (
												<span key={t} style={tokenStyles[token.kind]}>
													{token.text}
												</span>
											))
										: '\u200b'}
								</div>
							);
						})}
					</pre>
					<textarea
						id={id}
						value={value}
						onChange={(event) => onChange(event.target.value)}
						onScroll={(event) => syncScroll(event.currentTarget)}
						spellCheck={false}
						autoCapitalize="none"
						autoCorrect="off"
						wrap="off"
						aria-describedby={describedBy ? `${id}-hint ${describedBy}` : `${id}-hint`}
						aria-invalid={!validating && errorCount > 0 ? true : undefined}
						disabled={disabled}
						style={{
							...sharedTextStyle,
							position: 'absolute',
							inset: 0,
							width: '100%',
							height: '100%',
							border: 0,
							outline: 'none',
							boxShadow: 'none',
							resize: 'none',
							overflow: 'auto',
							background: 'transparent',
							color: 'transparent',
							caretColor: '#1d2327',
							WebkitTextFillColor: 'transparent',
						}}
					/>
				</div>
			</div>
		</div>
	);
}
