// js-yaml 5 changed what load() returns and how dump() formats. Our scripts were
// written against js-yaml 4 and rewrite tracked files, so v4Compat() wraps a
// js-yaml 5 module to behave like v4 did:
// - load(): unquoted dates load as Date objects, `<<` merge keys work, date keys
//   become strings, and empty input returns undefined instead of throwing.
// - dump(): the same quoting and line folding as v4, byte for byte.
// It takes the module as an argument and imports nothing, so packages with their
// own node_modules (build_server, wallet_discovery) can use it too.

// YAML 1.1 forms js-yaml 4 quoted for compatibility (dumper.js, noCompatMode)
const OLD_BOOLEANS = ['y', 'Y', 'yes', 'Yes', 'YES', 'on', 'On', 'ON', 'n', 'N', 'no', 'No', 'NO', 'off', 'Off', 'OFF'];
const OLD_BASE60 = /^[-+]?[0-9_]+(?::[0-9_]+)+(?:\.[0-9_]*)?$/;
const NOT_PLAIN_FIRST = new Set([...'-?:,[]{}#&*!|=>\'"%@`'].map(c => c.codePointAt(0)));

const isWhitespace = c => c === 0x20 || c === 0x09;
const isPrintable = c => (c >= 0x20 && c <= 0x7E) ||
  (c >= 0xA1 && c <= 0xD7FF && c !== 0x2028 && c !== 0x2029) ||
  (c >= 0xE000 && c <= 0xFFFD && c !== 0xFEFF) ||
  (c >= 0x10000 && c <= 0x10FFFF);
const isNsCharOrWhitespace = c => isPrintable(c) && c !== 0x0D && c !== 0x0A;

// js-yaml 4's isPlainSafeFirst/isPlainSafeLast/isPlainSafe for a single-line string
function v4AllowsPlain (str) {
  const chars = [...str].map(c => c.codePointAt(0));
  if (chars.length === 0) return false;
  const first = chars[0];
  const last = chars[chars.length - 1];
  if (!isPrintable(first) || isWhitespace(first) || NOT_PLAIN_FIRST.has(first)) return false;
  if (isWhitespace(last) || last === 0x3A) return false;
  let prev = null;
  for (const c of chars) {
    const nsChar = isNsCharOrWhitespace(c) && !isWhitespace(c);
    const prevNsChar = prev !== null && isNsCharOrWhitespace(prev) && !isWhitespace(prev);
    const safe = (isNsCharOrWhitespace(c) && c !== 0x23 && !(prev === 0x3A && !nsChar)) ||
      (prevNsChar && c === 0x23) ||
      (prev === 0x3A && nsChar);
    if (!safe) return false;
    prev = c;
  }
  return true;
}

export function v4Compat (yaml) {
  const { SCALAR_STYLE } = yaml;
  const V4_SCHEMA = yaml.CORE_SCHEMA.withTags(yaml.timestampTag, yaml.mergeTag, yaml.legacyMapTag);

  // v4 quoted strings v5 leaves plain
  function quoteLikeV4 (layout) {
    const value = layout.node.value;
    if (layout.style !== SCALAR_STYLE.PLAIN || value.includes('\n')) return;
    if (layout.node.tag !== layout.presenterOptions.schema.defaultScalarTag.tagName) return;
    if (v4AllowsPlain(value) && !OLD_BOOLEANS.includes(value) && !OLD_BASE60.test(value)) return;
    layout.style = layout.presenterOptions.quoteStyle === 'double' ? SCALAR_STYLE.DOUBLE_QUOTED : SCALAR_STYLE.SINGLE_QUOTED;
  }

  // v5's tryLongOrMultilineAsBlock, except that v4 also folded (`>-`) long lines
  // without a space to break at, such as long URLs
  function blockLikeV4 (layout) {
    if (layout.style !== SCALAR_STYLE.PLAIN || layout.isKey) return;
    const value = layout.node.value;
    const multiline = value.includes('\n');
    if ((layout.allowedStylesMask & (1 << SCALAR_STYLE.LITERAL_BLOCK)) === 0) {
      if (multiline) layout.style = SCALAR_STYLE.DOUBLE_QUOTED;
      return;
    }
    const width = layout.presenterOptions.lineWidth;
    if (width === -1) {
      if (multiline) layout.style = SCALAR_STYLE.LITERAL_BLOCK;
      return;
    }
    const available = Math.max(Math.min(width, 40), width - layout.shiftOfContent);
    if (value.split('\n').some(line => line.length > available && line[0] !== ' ')) {
      layout.style = SCALAR_STYLE.FOLDED_BLOCK;
    } else if (multiline) {
      layout.style = SCALAR_STYLE.LITERAL_BLOCK;
    }
  }

  // v4 wrote whitespace-only strings as block scalars, not double-quoted
  const { doubleQuoteWhitespaceOnly, ...rules } = yaml.DEFAULT_SCALAR_STYLE_RULES;
  const V4_SCALAR_STYLE_RULES = Object.values({ ...rules, tryLongOrMultilineAsBlock: blockLikeV4, quoteLikeV4 });

  function load (source, options) {
    options = { schema: V4_SCHEMA, ...options };
    const docs = yaml.loadAll(source, options);
    // more than one document: let load() throw its usual error
    if (docs.length > 1) return yaml.load(source, options);
    // v4: undefined for blank input, null for a document of only comments
    if (docs.length === 0) return /\S/.test(source) ? null : undefined;
    return docs[0];
  }

  function dump (data, options) {
    const out = yaml.dump(data, { schema: V4_SCHEMA, scalarStyleRules: V4_SCALAR_STYLE_RULES, ...options });
    // v5 ends the document with `...` after a trailing `|+` block; v4 did not
    return out.endsWith('\n...\n') ? out.slice(0, -4) : out;
  }

  return { ...yaml, V4_SCHEMA, V4_SCALAR_STYLE_RULES, load, dump };
}
