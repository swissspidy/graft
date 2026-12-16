/**
 * Stamps version and Update URI headers/constants into hosts/wordpress/plugin/graft.php
 * when building a nightly WordPress plugin archive.
 */

export function stampPluginPhp(source: string, version?: string, updateUri?: string): string {
	let result = source;
	if (version) {
		result = replaceRequired(result, /^(\s*\* Version:\s+).+$/m, (_, prefix) => `${prefix}${version}`, 'Version header');
		result = replaceRequired(result, /(const VERSION = ')[^']+(';)/, (_, prefix, suffix) => `${prefix}${version}${suffix}`, 'VERSION constant');
	}
	if (updateUri) {
		result = replaceRequired(result, /^(\s*\* Update URI:\s+).+$/m, (_, prefix) => `${prefix}${updateUri}`, 'Update URI header');
		result = replaceRequired(
			result,
			/(define\(\s*'GRAFT_UPDATE_URI',\s*')[^']*('\s*\);)/,
			(_, prefix, suffix) => `${prefix}${updateUri}${suffix}`,
			'GRAFT_UPDATE_URI',
		);
	}
	return result;
}

function replaceRequired(text: string, pattern: RegExp, replacement: (match: string, ...groups: string[]) => string, what: string): string {
	if (!pattern.test(text)) {
		throw new Error(`hosts/wordpress/plugin/graft.php is missing ${what}`);
	}
	return text.replace(pattern, replacement);
}
