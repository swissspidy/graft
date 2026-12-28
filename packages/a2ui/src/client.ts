/**
 * What a browser renderer needs, without @swissspidy/graft-core's validation
 * (JSON Schema, yaml): the Graft catalog on web_core, the verifier's seeding of the data
 * model, table fields, event inputs and the build's types. Keeps a page
 * that draws A2UI builds small.
 */
export { BASE_COMPONENTS, createGraftCatalog, PROTOCOL, PROTOCOL_VERSION } from './catalog.ts';
export { pathOf, seed, truthy, writesLoaded } from './walk.ts';
export { tableField } from './table.ts';
export { withContext } from './events.ts';
export type { A2UIBuild, A2UIComponent, A2UISurface, EventBinding, EventStep } from './types.ts';
