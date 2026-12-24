/**
 * Removes a row from the arrays in a data source result, matching by
 * identity or by `id`. Rows that stay are not searched, so nested records
 * that happen to share the id are left alone. Used for `remove-row:` by
 * renderers and the verifier alike.
 */
export function removeRow(value: unknown, row: unknown): unknown {
	const id = typeof row === 'object' && row !== null ? (row as { id?: unknown }).id : undefined;
	const matches = (item: unknown) =>
		item === row || (id !== undefined && typeof item === 'object' && item !== null && (item as { id?: unknown }).id === id);
	if (Array.isArray(value)) {
		return value.filter((item) => !matches(item));
	}
	if (typeof value === 'object' && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, removeRow(item, row)]));
	}
	return value;
}

/**
 * The value that identifies a row in an action key: its `id`, else a digest of
 * what the row holds. Never its position: a click on a list that changed
 * meanwhile would then land on whatever row took that place.
 */
export function rowKey(row: unknown): string {
	const id = typeof row === 'object' && row !== null ? (row as { id?: unknown }).id : undefined;
	if (typeof id === 'string' || typeof id === 'number') {
		// Content keys start with "~". An id that does too (or with the "=" that marks it) is marked, so that
		// an id which happens to read like a row's content is never that row; every other id is itself.
		const key = String(id);
		return key.startsWith('~') || key.startsWith('=') ? `=${key}` : key;
	}
	// A short row is its own key. A longer one is cut down to two independent 32-bit hashes (FNV-1a and
	// djb2) and its length: two different rows sharing all three is not something a list will meet.
	const text = JSON.stringify(row) ?? '';
	if (text.length <= 64) {
		return `~${text}`;
	}
	let a = 0x811c9dc5;
	let b = 5381;
	for (const char of text) {
		const code = char.codePointAt(0)!;
		a = Math.imul(a ^ code, 0x01000193) >>> 0;
		b = (Math.imul(b, 33) + code) >>> 0;
	}
	return `~${a.toString(36)}.${b.toString(36)}.${text.length.toString(36)}`;
}
