// A JSON Schema (draft 2020-12) evaluator for exactly the keywords schema/*.schema.json use, so the
// tests can check songs against the published schemas without a dependency. A schema that uses any
// other keyword is refused (an unknown keyword would otherwise be ignored and pass everything).
//
// Assertions: type, enum, const, pattern, minLength, maxLength, minimum, maximum,
// exclusiveMinimum, exclusiveMaximum, items, prefixItems, minItems, maxItems, uniqueItems,
// properties, patternProperties, additionalProperties, propertyNames, required, minProperties,
// maxProperties, allOf, anyOf, oneOf, not, if/then/else, and $ref to "#" or "#/$defs/<name>".
// Annotations, ignored: $schema, $id, $comment, $defs, title, description, default, examples,
// markdownDescription.
//
// Values are what JSON.parse returns. Lengths count code points, as the specification says.

const ASSERTIONS = new Set(['type', 'enum', 'const', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum',
  'exclusiveMinimum', 'exclusiveMaximum', 'items', 'prefixItems', 'minItems', 'maxItems', 'uniqueItems', 'properties',
  'patternProperties', 'additionalProperties', 'propertyNames', 'required', 'minProperties', 'maxProperties', 'allOf',
  'anyOf', 'oneOf', 'not', 'if', 'then', 'else', '$ref']);
const ANNOTATIONS = new Set(['$schema', '$id', '$comment', '$defs', 'title', 'description', 'default', 'examples', 'markdownDescription']);
export const KEYWORDS = Object.freeze([...ASSERTIONS, ...ANNOTATIONS]);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => Object.hasOwn(o, k);

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isFinite(v) ? 'number' : 'non-JSON number';
  if (typeof v === 'object') return 'object';
  return typeof v; // boolean, string (anything else is not JSON)
}
function hasType(v, t) {
  if (t === 'integer') return Number.isInteger(v);
  return typeOf(v) === t;
}

/** JSON equality: same type, same numbers and strings, arrays item by item, objects key by key in any order. */
export function jsonEqual(a, b) {
  if (a === b) return true;
  const ta = typeOf(a), tb = typeOf(b);
  if (ta !== tb) return false;
  if (ta === 'array') return a.length === b.length && a.every((x, i) => jsonEqual(x, b[i]));
  if (ta === 'object') {
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => own(b, k) && jsonEqual(a[k], b[k]));
  }
  return false;
}

const codePoints = (s) => { let n = 0; for (const _ of s) n++; return n; };
const pointer = (path) => (path.length ? '/' + path.map((p) => String(p).replace(/~/g, '~0').replace(/\//g, '~1')).join('/') : '');

/** Throws on a keyword outside the subset, a malformed $ref, or a $ref to a missing definition. */
export function checkSubset(root) {
  const visit = (s, at) => {
    if (typeof s === 'boolean') return;
    if (!isObject(s)) throw new Error(`${at}: a schema must be an object or a boolean`);
    for (const k of Object.keys(s)) if (!ASSERTIONS.has(k) && !ANNOTATIONS.has(k)) throw new Error(`${at}: keyword ${k} is outside the subset`);
    if (own(s, '$ref')) resolveRef(root, s.$ref);
    for (const k of ['items', 'additionalProperties', 'propertyNames', 'not', 'if', 'then', 'else']) if (own(s, k)) visit(s[k], `${at}/${k}`);
    for (const k of ['prefixItems', 'allOf', 'anyOf', 'oneOf']) if (own(s, k)) s[k].forEach((x, i) => visit(x, `${at}/${k}/${i}`));
    for (const k of ['properties', 'patternProperties', '$defs']) if (own(s, k)) for (const [n, x] of Object.entries(s[k])) visit(x, `${at}/${k}/${n}`);
  };
  visit(root, '#');
}

function resolveRef(root, ref) {
  if (ref === '#') return root;
  const m = /^#\/\$defs\/([^/]+)$/.exec(ref);
  if (!m || !isObject(root.$defs) || !own(root.$defs, m[1])) throw new Error(`unsupported or missing $ref ${ref}`);
  return root.$defs[m[1]];
}

/**
 * Validate `value` against `schema`. Returns a list of errors, `{ path, keyword, message }`
 * (path a JSON pointer into the value); empty when it validates. `limit` stops after that many.
 */
const checked = new WeakSet();
export function validate(schema, value, { limit = 50 } = {}) {
  if (typeof schema === 'object' && !checked.has(schema)) { checkSubset(schema); checked.add(schema); }
  const regexes = new Map();
  const re = (p) => { let r = regexes.get(p); if (!r) regexes.set(p, (r = new RegExp(p, 'u'))); return r; };
  const errors = [];

  // Whether v matches s; when `out` is a list, the failures are pushed there.
  function check(s, v, path, out) {
    if (s === true) return true;
    if (s === false) { out?.push({ path: pointer(path), keyword: 'false', message: 'no value is allowed here' }); return false; }
    let ok = true;
    const fail = (keyword, message) => { ok = false; out?.push({ path: pointer(path), keyword, message }); };
    // Sub-schemas whose own failures count only as this keyword's (anyOf, oneOf, not, if).
    const quiet = (sub, x, p = path) => check(sub, x, p, null);
    // Sub-schemas that report their own failures at their own path.
    const loud = (sub, x, p) => { if (!check(sub, x, p, out)) ok = false; };

    if (own(s, '$ref')) loud(resolveRef(schema, s.$ref), v, path);
    if (own(s, 'type')) {
      const types = Array.isArray(s.type) ? s.type : [s.type];
      if (!types.some((t) => hasType(v, t))) fail('type', `expected ${types.join(' or ')}, got ${typeOf(v)}`);
    }
    if (own(s, 'enum') && !s.enum.some((e) => jsonEqual(e, v))) fail('enum', `expected one of ${JSON.stringify(s.enum).slice(0, 200)}`);
    if (own(s, 'const') && !jsonEqual(s.const, v)) fail('const', `expected ${JSON.stringify(s.const)}`);
    if (typeof v === 'string') {
      if (own(s, 'pattern') && !re(s.pattern).test(v)) fail('pattern', `does not match ${s.pattern}`);
      if (own(s, 'minLength') || own(s, 'maxLength')) {
        const n = codePoints(v);
        if (own(s, 'minLength') && n < s.minLength) fail('minLength', `shorter than ${s.minLength}`);
        if (own(s, 'maxLength') && n > s.maxLength) fail('maxLength', `longer than ${s.maxLength}`);
      }
    }
    if (typeOf(v) === 'number') {
      if (own(s, 'minimum') && !(v >= s.minimum)) fail('minimum', `below ${s.minimum}`);
      if (own(s, 'maximum') && !(v <= s.maximum)) fail('maximum', `above ${s.maximum}`);
      if (own(s, 'exclusiveMinimum') && !(v > s.exclusiveMinimum)) fail('exclusiveMinimum', `not above ${s.exclusiveMinimum}`);
      if (own(s, 'exclusiveMaximum') && !(v < s.exclusiveMaximum)) fail('exclusiveMaximum', `not below ${s.exclusiveMaximum}`);
    }
    if (Array.isArray(v)) {
      if (own(s, 'minItems') && v.length < s.minItems) fail('minItems', `fewer than ${s.minItems} items`);
      if (own(s, 'maxItems') && v.length > s.maxItems) fail('maxItems', `more than ${s.maxItems} items`);
      const prefix = own(s, 'prefixItems') ? s.prefixItems : [];
      for (let i = 0; i < Math.min(prefix.length, v.length); i++) loud(prefix[i], v[i], [...path, i]);
      if (own(s, 'items')) for (let i = prefix.length; i < v.length; i++) {
        loud(s.items, v[i], [...path, i]);
        if (out && out.length >= limit) break;
      }
      if (s.uniqueItems === true) {
        outer: for (let i = 1; i < v.length; i++) for (let j = 0; j < i; j++) if (jsonEqual(v[i], v[j])) { fail('uniqueItems', `items ${j} and ${i} are equal`); break outer; }
      }
    }
    if (isObject(v)) {
      const keys = Object.keys(v);
      if (own(s, 'required')) for (const k of s.required) if (!own(v, k)) fail('required', `missing ${k}`);
      if (own(s, 'minProperties') && keys.length < s.minProperties) fail('minProperties', `fewer than ${s.minProperties} properties`);
      if (own(s, 'maxProperties') && keys.length > s.maxProperties) fail('maxProperties', `more than ${s.maxProperties} properties`);
      const props = own(s, 'properties') ? s.properties : {};
      const patterns = own(s, 'patternProperties') ? Object.entries(s.patternProperties) : [];
      for (const k of keys) {
        if (own(s, 'propertyNames') && !quiet(s.propertyNames, k)) fail('propertyNames', `property name ${JSON.stringify(k).slice(0, 80)} is not allowed`);
        let matched = false;
        if (own(props, k)) { matched = true; loud(props[k], v[k], [...path, k]); }
        for (const [p, sub] of patterns) if (re(p).test(k)) { matched = true; loud(sub, v[k], [...path, k]); }
        if (!matched && own(s, 'additionalProperties')) {
          if (s.additionalProperties === false) fail('additionalProperties', `unknown property ${JSON.stringify(k).slice(0, 80)}`);
          else loud(s.additionalProperties, v[k], [...path, k]);
        }
        if (out && out.length >= limit) break;
      }
    }
    if (own(s, 'allOf')) for (const sub of s.allOf) loud(sub, v, path);
    if (own(s, 'anyOf') && !s.anyOf.some((sub) => quiet(sub, v))) fail('anyOf', 'matches none of the alternatives');
    if (own(s, 'oneOf')) {
      const n = s.oneOf.filter((sub) => quiet(sub, v)).length;
      if (n !== 1) fail('oneOf', n === 0 ? 'matches none of the alternatives' : `matches ${n} alternatives, expected exactly one`);
    }
    if (own(s, 'not') && quiet(s.not, v)) fail('not', 'matches a schema it must not match');
    if (own(s, 'if')) {
      if (quiet(s.if, v)) { if (own(s, 'then')) loud(s.then, v, path); }
      else if (own(s, 'else')) loud(s.else, v, path);
    }
    return ok;
  }

  check(schema, value, [], errors);
  return errors.slice(0, limit);
}

/** Whether `value` validates against `schema`. */
export const valid = (schema, value) => validate(schema, value, { limit: 1 }).length === 0;
