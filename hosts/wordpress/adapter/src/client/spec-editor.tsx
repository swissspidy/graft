import type { ReactNode } from 'react';

/**
 * Plain monospace editor for Graft spec files (YAML frontmatter + Markdown
 * with `{#criterion-id}` anchors) with a live validation status badge.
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

const FONT_FAMILY = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';

export function SpecEditor({ id, value, onChange, disabled = false, diagnostics, validating = false, valid = false, describedBy }: SpecEditorProps) {
	const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
	const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;

	const statusBadge = (): ReactNode => {
		if (validating) {
			return (
				<span style={{ fontSize: 12, color: '#646970' }} data-graft-editor-status="checking">
					Checking…
				</span>
			);
		}
		if (errorCount > 0) {
			return (
				<span
					style={{
						fontSize: 12,
						fontWeight: 600,
						color: '#8a1c1c',
						background: '#fcf0f1',
						border: '1px solid #f0b8b8',
						borderRadius: 999,
						padding: '2px 8px',
					}}
					data-graft-editor-status="error"
				>
					{errorCount} {errorCount === 1 ? 'error' : 'errors'}
				</span>
			);
		}
		if (warningCount > 0) {
			return (
				<span
					style={{
						fontSize: 12,
						fontWeight: 600,
						color: '#614200',
						background: '#fcf9e8',
						border: '1px solid #f0d78c',
						borderRadius: 999,
						padding: '2px 8px',
					}}
					data-graft-editor-status="warning"
				>
					{warningCount} {warningCount === 1 ? 'warning' : 'warnings'}
				</span>
			);
		}
		if (valid) {
			return (
				<span
					style={{
						fontSize: 12,
						fontWeight: 600,
						color: '#005c12',
						background: '#edfaef',
						border: '1px solid #8fd19e',
						borderRadius: 999,
						padding: '2px 8px',
					}}
					data-graft-editor-status="valid"
				>
					Valid spec
				</span>
			);
		}
		return null;
	};

	return (
		<div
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
					fontSize: 13,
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
			<textarea
				id={id}
				value={value}
				onChange={(event) => onChange(event.target.value)}
				spellCheck={false}
				autoCapitalize="none"
				autoCorrect="off"
				rows={16}
				aria-describedby={describedBy ? `${id}-hint ${describedBy}` : `${id}-hint`}
				aria-invalid={!validating && errorCount > 0 ? true : undefined}
				disabled={disabled}
				style={{
					display: 'block',
					width: '100%',
					minHeight: 340,
					padding: 12,
					margin: 0,
					border: 0,
					outline: 'none',
					boxShadow: 'none',
					resize: 'vertical',
					boxSizing: 'border-box',
					background: disabled ? '#f6f7f7' : '#fff',
					color: '#1d2327',
					fontFamily: FONT_FAMILY,
					fontSize: 13,
					lineHeight: '20px',
					tabSize: 2,
				}}
			/>
		</div>
	);
}
