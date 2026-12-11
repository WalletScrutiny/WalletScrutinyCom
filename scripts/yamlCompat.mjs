// js-yaml 5 with the load() behaviour our scripts were written against (js-yaml 4):
// unquoted dates load as Date objects, `<<` merge keys work, and empty input
// returns undefined instead of throwing. Everything else is js-yaml 5 as is.
import * as yaml from 'js-yaml';

export * from 'js-yaml';

export const V4_LOAD_SCHEMA = yaml.CORE_SCHEMA.withTags(yaml.timestampTag, yaml.mergeTag);

export function load (source, options) {
  options = { schema: V4_LOAD_SCHEMA, ...options };
  const docs = yaml.loadAll(source, options);
  // more than one document: let load() throw its usual error
  return docs.length > 1 ? yaml.load(source, options) : docs[0];
}
