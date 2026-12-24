import { createCan as makeCan } from '@swissspidy/graft-core/runtime';

/**
 * The WordPress `$can` check, shared by the browser runtime and the
 * verifier so both judge permissions the same way.
 *
 * A scope is usable when it is granted and the user has the WordPress
 * capabilities it maps to (computed by the host). On a post object from
 * the Graft abilities, the post's own `can` flags refine the answer.
 */
const objectChecks: Record<string, string> = {
	'posts.status:write': 'publish',
	'posts.review:write': 'edit',
	'posts:write': 'edit',
	'posts.meta:write': 'edit',
	'posts.terms:write': 'edit',
};

export const createCan = (usable: Record<string, boolean>) => makeCan(usable, objectChecks);
