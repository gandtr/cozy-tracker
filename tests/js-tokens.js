// A small JavaScript scanner for the tests: enough to tell code from comments, strings and
// regular expressions when a test searches the sources for a pattern.

const REGEX_AFTER = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do',
  'else', 'yield', 'await', 'extends']);

/**
 * Splits JavaScript source into tokens in one pass, without a parser: identifiers ('id'), string
 * literals ('str', with `v` the text between the quotes), template literals ('tpl': `v` is the text
 * of one without substitutions, null otherwise), numbers, regular expressions and single
 * punctuation characters ('p'). Comments and the insides of strings, templates and regular
 * expressions never become tokens. A template's `${…}` expressions are scanned as code (their
 * tokens follow the template's own token), with nested braces, strings and templates.
 *
 * The one ambiguity a scanner cannot settle is `/`: a regular expression or a division. A `/`
 * starts a regular expression at the start of the source, after punctuation other than `)`, `]`
 * and `}`, and after a keyword such as `return` or `typeof`; otherwise it divides. The body of a
 * regular expression is skipped (quotes in it included, and `/` inside a `[…]` class). Known
 * limit: a regular expression written right after `)` or `}` (`if (x) /'/.test(y)`, or one opening
 * a statement after a block), or a division right after `++`/`--`, is misread. The damage stays on
 * that line: strings and regular expressions end at a line break here.
 */
export function jsTokens(source) {
  const s = source, n = s.length, toks = [];
  const closers = []; // for each open `${`, the brace depth its `}` closes at
  let i = 0, depth = 0;
  if (s.startsWith('#!')) { const e = s.indexOf('\n'); i = e < 0 ? n : e; }
  // Reads template text from i to the closing backtick (end: true) or to a `${` (end: false).
  const template = () => {
    const from = i;
    while (i < n) {
      if (s[i] === '\\') i += 2;
      else if (s[i] === '`') { i++; return { text: s.slice(from, i - 1), end: true }; }
      else if (s[i] === '$' && s[i + 1] === '{') { i += 2; return { text: null, end: false }; }
      else i++;
    }
    return { text: s.slice(from), end: true }; // unterminated
  };
  const regexAllowed = () => {
    const p = toks[toks.length - 1];
    if (!p) return true;
    if (p.t === 'id') return REGEX_AFTER.has(p.v);
    if (p.t === 'p') return p.v !== ')' && p.v !== ']' && p.v !== '}';
    return false; // after a string, template, number or regular expression
  };
  while (i < n) {
    const c = s[i];
    if (c === '/' && s[i + 1] === '/') { const e = s.indexOf('\n', i); i = e < 0 ? n : e; continue; }
    if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") {
      const from = ++i;
      while (i < n && s[i] !== c && s[i] !== '\n') i += s[i] === '\\' ? 2 : 1;
      toks.push({ t: 'str', v: s.slice(from, i) });
      i++;
      continue;
    }
    if (c === '`') {
      i++;
      const { text, end } = template();
      toks.push({ t: 'tpl', v: end ? text : null });
      if (!end) closers.push(depth);
      continue;
    }
    if (c === '}' && closers.length && closers[closers.length - 1] === depth) {
      closers.pop();
      i++;
      const { end } = template();
      if (!end) closers.push(depth);
      else toks.push({ t: 'tpl', v: null }); // the template ends here: a value, as far as `/` goes
      continue;
    }
    if (/[A-Za-z_$\u0080-￿]/.test(c)) {
      const from = i;
      while (i < n && /[\w$\u0080-￿]/.test(s[i])) i++;
      toks.push({ t: 'id', v: s.slice(from, i) });
      continue;
    }
    if (/[0-9]/.test(c)) {
      const from = i;
      while (i < n && /[\w.]/.test(s[i])) i++;
      toks.push({ t: 'num', v: s.slice(from, i) });
      continue;
    }
    if (c === '/' && regexAllowed()) {
      let inClass = false;
      for (i++; i < n && s[i] !== '\n'; i++) {
        if (s[i] === '\\') i++;
        else if (s[i] === '[') inClass = true;
        else if (s[i] === ']') inClass = false;
        else if (s[i] === '/' && !inClass) { i++; break; }
      }
      while (i < n && /[a-z]/i.test(s[i])) i++;
      toks.push({ t: 're' });
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    toks.push({ t: 'p', v: c });
    i++;
  }
  return toks;
}
