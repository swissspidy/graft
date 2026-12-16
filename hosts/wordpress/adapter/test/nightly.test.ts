import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { stampPluginPhp } from '../src/stamp.ts';

describe('stampPluginPhp', () => {
	it('stamps Version, VERSION constant, Update URI header, and GRAFT_UPDATE_URI into graft.php', () => {
		const source = readFileSync(new URL('../../plugin/graft.php', import.meta.url), 'utf8');
		const stamped = stampPluginPhp(
			source,
			'0.1.0.20261216.120000-abc1234',
			'https://swissspidy.github.io/graft/wordpress/update.json',
		);

		expect(stamped).toContain(' * Version:           0.1.0.20261216.120000-abc1234');
		expect(stamped).toContain("const VERSION = '0.1.0.20261216.120000-abc1234';");
		expect(stamped).toContain(' * Update URI:        https://swissspidy.github.io/graft/wordpress/update.json');
		expect(stamped).toContain("define( 'GRAFT_UPDATE_URI', 'https://swissspidy.github.io/graft/wordpress/update.json' );");
	});
});
