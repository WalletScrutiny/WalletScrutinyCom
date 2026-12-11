// js-yaml 5 behaving like js-yaml 4 (see yamlV4Compat.mjs), for the root scripts:
// import * as yaml from './yamlCompat.mjs';
import * as jsYaml from 'js-yaml';
import { v4Compat } from './yamlV4Compat.mjs';

export * from 'js-yaml';
export const { V4_SCHEMA, V4_SCALAR_STYLE_RULES, load, dump } = v4Compat(jsYaml);
