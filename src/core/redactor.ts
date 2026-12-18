/**
 * Outbound secret redactor.
 *
 * Every payload that leaves the process for an LLM provider (the initial error
 * context, `read_file` content, `search_text` matches, ...) should pass through
 * {@link redactSecrets} first. The redactor is intentionally conservative: it
 * avoids touching ordinary source code and placeholders that are already
 * masked (`[REDACTED]`, `<token>`, `your-api-key`, `xxx`, `${ENV_VAR}`), and
 * applying it twice is idempotent.
 */

export interface RedactResult {
  text: string;
  redactedCount: number;
}

const REDACTED = '[REDACTED]';
const REDACTED_PRIVATE_KEY = '[REDACTED_PRIVATE_KEY]';

const BEGIN_MARKER = '-----BEGIN ';
const END_MARKER = '-----END ';
const PRIVATE_KEY_SUFFIX = 'PRIVATE KEY-----';

/**
 * Key names that commonly hold credentials. Matching is case-insensitive and
 * ignores punctuation / `_` / `-` / `.` separators, so `API_KEY`, `api_key`,
 * `api-key`, `apiKey`, `X-Api-Key` and `spring.datasource.password` all match.
 */
const SECRET_KEYWORDS = [
  'API_KEY',
  'API_SECRET',
  'SECRET_KEY',
  'ACCESS_TOKEN',
  'AUTH_TOKEN',
  'PRIVATE_KEY',
  'DB_PASSWORD',
  'PASSWORD',
] as const;

const NORMALIZED_SECRET_KEYWORDS = SECRET_KEYWORDS.map((keyword) =>
  keyword.replace(/[^a-z0-9]/gi, '').toLowerCase(),
);

/**
 * Placeholder values that must never be treated as real secrets. This covers
 * the common shapes used in docs, templates and already-redacted payloads.
 * `${ENV_VAR}` is handled separately so shell defaults with literal values
 * (e.g. `${DB_PASS:-hunter22secret}`) are not blindly trusted.
 */
const PLACEHOLDER_EXACT_RE =
  /^(?:\[REDACTED(?:_[A-Z0-9_]+)?\]|<[^<>]+>|\$[A-Z_][A-Z0-9_]*|%[A-Z_][A-Z0-9_]*%|your(?:[-_].*)?|x{3,}|\*{2,}|\.{3,}|placeholder|changeme|change[-_]?me|example|dummy|fake|redacted|todo|none|null|undefined|true|false)$/i;

const SIMPLE_ENV_REF_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const SHELL_DEFAULT_REF_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::?[-=+?])([^}]*)\}$/;

const REDACTION_MARKER_RE = /\[REDACTED(?:_[A-Z0-9_]+)?\]/;

const TOKEN_PREFIX_RE = /^(?:sk-ant-|sk-|gh[pousr]_|github_pat_|AKIA)/;

/** Prefixes of common API keys / tokens. */
const API_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})(?![A-Za-z0-9_])/g;

/** HTTP `Authorization: Bearer <token>` credentials. */
const BEARER_RE = /(?<![A-Za-z0-9_-])(Bearer)[ \t]+([^\s"'<>`[\]{}]+)/gi;
const BEARER_TRAILING_PUNCTUATION_RE = /^([\s\S]*?)([.,;:!?\])}]*)$/;
const BEARER_MIN_LENGTH = 16;

/** URLs with embedded credentials; only the password part is masked. */
const URL_CREDENTIALS_RE =
  /(?<![A-Za-z0-9_])((?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):(?:\\?\/){2}[^\s/?#@:"'`<>(),;|\[\]{}]*:)([^\s/?#"'`<>(),;|\[\]{}]+)(@)(?=[^\s/@?#"'`<>(),;|])/gi;

/**
 * Candidate secret assignments: optional quoted key or unquoted (possibly
 * dotted / `$`-prefixed) key, then `=` / `:` / `:=` / typed-declaration
 * `: Type =` operator. The value is parsed separately from the match end so
 * non-secret keys can resume scanning without consuming embedded assignments.
 *
 * Groups:
 *   1 quote around a quoted key (or empty)
 *   2 quoted key content (or undefined)
 *   3 unquoted key (or undefined)
 *   4 operator + surrounding whitespace (preserving e.g. `: string = `)
 */
const SECRET_ASSIGNMENT_CANDIDATE_RE =
  /(?<![A-Za-z0-9_$])(?:(["'])((?:(?!\1)[^\\\r\n]|\\.){1,128})\1|(\$?[A-Za-z_][A-Za-z0-9_-]{0,47}(?:\.[A-Za-z_][A-Za-z0-9_-]{0,47}){0,6}))([ \t]*(?::[ \t]*[A-Za-z_$][A-Za-z0-9_$]{0,47}(?:[ \t]*[|&<>\[\],.?][ \t]*(?:[A-Za-z_$][A-Za-z0-9_$]{0,47})?){0,12}[ \t]*=[ \t]*|(?::=|:(?!:)|=(?![=>]))[ \t]*))/g;

const FALLBACK_ASSIGNMENT_RE =
  /(?<![A-Za-z0-9_$])(?:(["'])((?:(?!\1)[^\\\r\n]|\\.){1,128})\1|(\$?[A-Za-z_][A-Za-z0-9_-]{0,47}(?:\.[A-Za-z_][A-Za-z0-9_-]{0,47}){0,6}))([ \t]*(?::=|:(?!:)|=(?![=>]))[ \t]*)([^\r\n;]{0,500}?(?:\|\||\?\?)[ \t]*)(["'])((?:(?!\6)[^\\\r\n]|\\.)*)\6/g;

const BRACKET_ASSIGNMENT_CANDIDATE_RE =
  /(?<![A-Za-z0-9_$])(\$?[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\[[ \t]*(?:(["'])([^"'\\\r\n]{1,128})\2|([A-Za-z_][A-Za-z0-9_.:-]{0,127}))[ \t]*\])([ \t]*(?::=|:(?!:)|=(?![=>]))[ \t]*)/g;

const BARE_VALUE_STOP_CHARS = new Set([
  ',',
  ';',
  '"',
  "'",
  '`',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '<',
  '>',
]);

/** Unquoted values that are clearly code expressions rather than literals. */
const REFERENCE_EDGE_RE =
  /^(?:(?:process|env|config|settings|options|params|ctx|req|res|request|response|data|body|headers|payload|result|session|user|auth|client|service|store|state|props|this|self|window|document|globalThis|localStorage|sessionStorage|os|System|Deno|Bun|import|module|source|entry|record|item|node)\??\.)/;

/** Same-line continuations that always turn an unquoted value into an expression. */
const HARD_EXPRESSION_FOLLOWER_RE = /^(?:\(|\[|\?|\+|===|!==|==|!=|=>)/;

/** Shell separators / JS logical fallbacks — code-like only when in code context. */
const BRANCH_FOLLOWER_RE = /^(?:\|\||&&)/;

/** Declaration / modifier prefixes that mean an unquoted identifier is code. */
const DECLARATION_PREFIX_RE =
  /\b(?:const|let|var|final|val|readonly|static|public|private|protected)\b[^=\r\n]*$/;

const PLAIN_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const DOTTED_CHAIN_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:[!?]{0,2}\.[A-Za-z_$][A-Za-z0-9_$]*)+$/;
const TYPE_VALUE_RE = /^[A-Z][A-Za-z0-9_$.?\[\]]*$/;
const TYPE_FOLLOWER_RE = /^\s*(?:[;,})\]]|\||&|=>|::|<|\[)/;
const ENV_STYLE_KEY_RE = /^[A-Z][A-Z0-9_-]*$/;
const CODE_OBJECT_PREFIX_RE = /[{,(]$/;
const PREFIX_WINDOW = 500;

/** Whether a bounded prefix has an unclosed `(`, `{` or `[` (call/object context). */
function hasUnclosedContainer(prefix: string): boolean {
  let parens = 0;
  let braces = 0;
  let brackets = 0;
  let quote: string | null = null;
  for (let index = 0; index < prefix.length; index++) {
    const ch = prefix[index];
    if (quote !== null) {
      if (ch === '\\') {
        index += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '(') {
      parens += 1;
    } else if (ch === ')') {
      parens = Math.max(0, parens - 1);
    } else if (ch === '{') {
      braces += 1;
    } else if (ch === '}') {
      braces = Math.max(0, braces - 1);
    } else if (ch === '[') {
      brackets += 1;
    } else if (ch === ']') {
      brackets = Math.max(0, brackets - 1);
    }
  }
  return parens > 0 || braces > 0 || brackets > 0;
}

/** LHS receivers that indicate JavaScript/TypeScript property assignment. */
const CODE_RECEIVER_ROOTS = new Set([
  'this',
  'self',
  'super',
  'window',
  'document',
  'globalThis',
  'process',
  'module',
  'import',
  'config',
  'settings',
  'options',
  'params',
  'ctx',
  'req',
  'res',
  'request',
  'response',
  'data',
  'body',
  'headers',
  'user',
  'session',
  'store',
  'state',
  'props',
  'result',
  'payload',
]);

const OPTIONAL_CHAIN_RECEIVER_RE = /(\$?[A-Za-z_][A-Za-z0-9_$]*)\??\.$/;

function isPlaceholderValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  if (PLACEHOLDER_EXACT_RE.test(trimmed)) return true;
  if (SIMPLE_ENV_REF_RE.test(trimmed)) return true;
  const shellDefault = SHELL_DEFAULT_REF_RE.exec(trimmed);
  if (shellDefault) {
    // `${VAR:-literal}` hides a literal default whenever the default is non-empty.
    return (shellDefault[1] ?? '').trim().length === 0;
  }
  // Masked values made only of x / asterisks / dots / dashes / underscores.
  if (/^[xX*._-]+$/.test(trimmed)) return true;
  return false;
}

function isPlaceholderToken(token: string): boolean {
  const body = token.replace(TOKEN_PREFIX_RE, '');
  return isPlaceholderValue(body);
}

function isSecretKeyName(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
  return NORMALIZED_SECRET_KEYWORDS.some((keyword) => normalized.includes(keyword));
}

function keyReceiver(key: string): string | null {
  const clean = key.replace(/^\$/, '');
  const dotIndex = clean.indexOf('.');
  if (dotIndex === -1) return null;
  return clean.slice(0, dotIndex).toLowerCase();
}

interface RuleResult {
  text: string;
  count: number;
}

/**
 * Parse a `-----BEGIN/END [A-Z ]*PRIVATE KEY-----` marker starting at `start`
 * and return the index just past its trailing `-----`, or `null` when the
 * marker is malformed. The label only ever contains uppercase letters/spaces,
 * so scanning stops at the first other character and stays linear per marker.
 */
function parseKeyMarkerEnd(input: string, start: number, prefix: string): number | null {
  let index = start + prefix.length;
  const runStart = index;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    if (!((code >= 65 && code <= 90) || input[index] === ' ')) break;
    index += 1;
  }
  const run = input.slice(runStart, index);
  if (run.length < 11 || !run.endsWith('PRIVATE KEY')) return null;
  if (!input.startsWith('-----', index)) return null;
  return index + 5;
}

function findEndMarker(input: string, from: number): number | null {
  let search = from;
  while (search < input.length) {
    const endStart = input.indexOf(END_MARKER, search);
    if (endStart === -1) return null;
    const end = parseKeyMarkerEnd(input, endStart, END_MARKER);
    if (end !== null) return end;
    search = endStart + END_MARKER.length;
  }
  return null;
}

function findBeginMarker(input: string, from: number): { start: number; end: number } | null {
  let search = from;
  while (search < input.length) {
    const start = input.indexOf(BEGIN_MARKER, search);
    if (start === -1) return null;
    const end = parseKeyMarkerEnd(input, start, BEGIN_MARKER);
    if (end !== null) return { start, end };
    search = start + BEGIN_MARKER.length;
  }
  return null;
}

/**
 * Rule 1: PEM private key blocks → `[REDACTED_PRIVATE_KEY]`.
 *
 * Uses a linear scan instead of a lazy global regex so hostile input with many
 * unclosed BEGIN headers cannot trigger quadratic backtracking. An unterminated
 * block (e.g. a key cut by log truncation) is masked through the end of input.
 */
function redactPrivateKeys(input: string): RuleResult {
  if (!input.includes(PRIVATE_KEY_SUFFIX)) {
    return { text: input, count: 0 };
  }

  let output = '';
  let cursor = 0;
  let search = 0;
  let count = 0;

  while (search < input.length) {
    const begin = findBeginMarker(input, search);
    if (!begin) break;

    const end = findEndMarker(input, begin.end);
    if (end === null) {
      output += input.slice(cursor, begin.start) + REDACTED_PRIVATE_KEY;
      cursor = input.length;
      count += 1;
      break;
    }

    output += input.slice(cursor, begin.start) + REDACTED_PRIVATE_KEY;
    cursor = end;
    count += 1;
    search = end;
  }

  if (count === 0) return { text: input, count: 0 };
  output += input.slice(cursor);
  return { text: output, count };
}

interface SplitValue {
  inner: string;
  quote: '' | '"' | "'" | '`';
}

function splitValue(rawValue: string): SplitValue {
  const first = rawValue[0];
  if (first === '"' || first === "'" || first === '`') {
    if (rawValue.length >= 2 && rawValue.endsWith(first)) {
      return { inner: rawValue.slice(1, -1), quote: first };
    }
    return { inner: rawValue.slice(1), quote: first };
  }
  return { inner: rawValue, quote: '' };
}

interface AssignmentCandidate {
  keyQuote: string;
  key: string;
  operator: string;
}

function parseAssignmentCandidate(match: RegExpExecArray): AssignmentCandidate | null {
  const keyQuote = match[1] ?? '';
  const key = match[2] ?? match[3];
  const operator = match[4] ?? '';
  if (key === undefined || key.length === 0) return null;
  return { keyQuote, key, operator };
}

interface ParsedAssignmentValue {
  rawValue: string;
  end: number;
}

/** Parse the value that starts at `start`; mirrors the assignment value grammar. */
function parseAssignmentValue(
  input: string,
  start: number,
  stopAtQueryDelimiter: boolean,
): ParsedAssignmentValue {
  if (start >= input.length) return { rawValue: '', end: start };

  const first = input[start]!;
  if (first === '"' || first === "'" || first === '`') {
    let index = start + 1;
    while (index < input.length) {
      const ch = input[index]!;
      if (ch === '\\') {
        const next = input[index + 1];
        if (next !== undefined && next !== '\r' && next !== '\n') {
          index += 2;
          continue;
        }
        break;
      }
      if (ch === '\r' || ch === '\n') break;
      if (ch === first) {
        index += 1;
        return { rawValue: input.slice(start, index), end: index };
      }
      index += 1;
    }
    return { rawValue: input.slice(start, index), end: index };
  }

  let index = start;
  while (index < input.length) {
    const ch = input[index]!;
    if (ch === '$' && input[index + 1] === '{') {
      const close = input.indexOf('}', index + 2);
      if (close !== -1 && !/[\r\n]/.test(input.slice(index + 2, close))) {
        index = close + 1;
        continue;
      }
      break;
    }
    if (/\s/.test(ch) || BARE_VALUE_STOP_CHARS.has(ch)) break;
    if (stopAtQueryDelimiter && (ch === '&' || ch === '#')) break;
    index += 1;
  }
  return { rawValue: input.slice(start, index), end: index };
}

/**
 * Rule 5: secret assignments such as `API_KEY=...`, `"db_password": "..."`,
 * `const secretKey = '...'`, `spring.datasource.password=...` or
 * `const apiKey: string = '...'`. The key, type annotation and any quotes are
 * preserved; only the value is replaced with `[REDACTED]`.
 *
 * Candidates are scanned manually so that rejected (non-secret or code-like)
 * matches resume inside the candidate text instead of swallowing nested
 * assignments such as `error: API_KEY=...` or `?api_key=...`.
 */
function redactAssignments(input: string): RuleResult {
  if (input.length === 0) return { text: input, count: 0 };

  const regex = SECRET_ASSIGNMENT_CANDIDATE_RE;
  regex.lastIndex = 0;

  let output = '';
  let cursor = 0;
  let count = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(input)) !== null) {
    const offset = match.index;
    const candidate = parseAssignmentCandidate(match);
    if (!candidate) {
      regex.lastIndex = offset + 1;
      continue;
    }

    const { keyQuote, key, operator } = candidate;
    const afterKey = offset + keyQuote.length + key.length + keyQuote.length;
    const valueStart = regex.lastIndex;

    if (!isSecretKeyName(key)) {
      // Do not let a non-secret prefix consume a nested secret assignment.
      regex.lastIndex = Math.max(afterKey, offset + 1);
      continue;
    }

    const queryContext = offset > 0 && (input[offset - 1] === '?' || input[offset - 1] === '&');
    const { rawValue, end: valueEnd } = parseAssignmentValue(input, valueStart, queryContext);

    if (rawValue.length === 0) {
      regex.lastIndex = Math.max(valueStart, offset + 1);
      continue;
    }

    const { inner, quote } = splitValue(rawValue);
    const tooShort = inner.length < 8;
    const placeholder =
      isPlaceholderValue(inner) ||
      isPlaceholderToken(inner) ||
      REDACTION_MARKER_RE.test(inner);

    if (tooShort || placeholder) {
      regex.lastIndex = Math.max(valueStart, offset + 1);
      continue;
    }

    let skip = false;

    if (quote === '`' && inner.includes('${')) {
      skip = true;
    } else if (quote === '') {
      const windowStart = Math.max(0, offset - PREFIX_WINDOW);
      const beforeWindow = input.slice(windowStart, offset);
      const lastNewline = beforeWindow.lastIndexOf('\n');
      const linePrefix = lastNewline === -1 ? beforeWindow : beforeWindow.slice(lastNewline + 1);
      const trimmedBefore = beforeWindow.replace(/\s+$/, '');
      const startsWithColon = operator.trimStart().startsWith(':');
      const typedDeclaration = startsWithColon && operator.includes('=') && !operator.includes(':=');
      const receiver = keyReceiver(key);
      const receiverIsCode = receiver !== null && CODE_RECEIVER_ROOTS.has(receiver);
      const endsWithDot = offset > 0 && input[offset - 1] === '.';
      const optionalReceiver = endsWithDot
        ? (OPTIONAL_CHAIN_RECEIVER_RE.exec(beforeWindow)?.[1] ?? '').replace(/^\$/, '').toLowerCase()
        : '';
      const optionalReceiverIsCode =
        optionalReceiver.length > 0 && CODE_RECEIVER_ROOTS.has(optionalReceiver);
      const declarationContext = DECLARATION_PREFIX_RE.test(linePrefix);
      const objectOrCallPrefix = CODE_OBJECT_PREFIX_RE.test(trimmedBefore);
      const envStyleKey = ENV_STYLE_KEY_RE.test(key.replace(/^\$/, ''));
      const objectGuard =
        objectOrCallPrefix &&
        hasUnclosedContainer(beforeWindow) &&
        (startsWithColon || !envStyleKey);
      const followedBy = input.slice(valueEnd).replace(/^[ \t]+/, '');
      const branchFollowing = BRANCH_FOLLOWER_RE.test(followedBy);
      const semicolonFollowing = followedBy.startsWith(';');

      let statementTerminated = false;
      if (branchFollowing) {
        const newline = input.indexOf('\n', valueEnd);
        const lineEnd = newline === -1 ? input.length : newline;
        let back = lineEnd - 1;
        while (back >= valueEnd && /\s/.test(input[back] ?? '')) back -= 1;
        statementTerminated = back >= valueEnd && input[back] === ';';
        if (statementTerminated) {
          for (let scan = valueEnd; scan < lineEnd; scan++) {
            const ch = input[scan];
            if (ch === '"' || ch === "'" || ch === '`') {
              statementTerminated = false;
              break;
            }
          }
        }
      }

      const structuralCodeContext =
        declarationContext ||
        typedDeclaration ||
        receiverIsCode ||
        optionalReceiverIsCode ||
        statementTerminated ||
        semicolonFollowing;

      if (HARD_EXPRESSION_FOLLOWER_RE.test(followedBy)) {
        skip = true;
      } else if (branchFollowing && structuralCodeContext) {
        skip = true;
      } else if (REFERENCE_EDGE_RE.test(inner)) {
        skip = true;
      } else if (
        DOTTED_CHAIN_RE.test(inner) &&
        (structuralCodeContext || objectGuard || branchFollowing)
      ) {
        skip = true;
      } else if (typedDeclaration && PLAIN_IDENTIFIER_RE.test(inner)) {
        // `const API_KEY: string = userValue` / `PASSWORD: str = env_value`
        skip = true;
      } else if (
        startsWithColon &&
        !typedDeclaration &&
        PLAIN_IDENTIFIER_RE.test(inner) &&
        TYPE_FOLLOWER_RE.test(followedBy)
      ) {
        // Type annotations: `password: PasswordHash;`, `password: AccessToken | null`,
        // `password: Record<string, unknown>;`, indented interface members, ...
        skip = true;
      } else if (
        startsWithColon &&
        !typedDeclaration &&
        TYPE_VALUE_RE.test(inner) &&
        TYPE_FOLLOWER_RE.test(followedBy)
      ) {
        skip = true;
      } else if (PLAIN_IDENTIFIER_RE.test(inner)) {
        if (
          receiverIsCode ||
          optionalReceiverIsCode ||
          declarationContext ||
          objectGuard
        ) {
          skip = true;
        } else if (!startsWithColon && semicolonFollowing && !envStyleKey) {
          skip = true;
        } else if (
          startsWithColon &&
          !typedDeclaration &&
          keyQuote === '' &&
          /^[A-Za-z]+$/.test(inner) &&
          offset > 0 &&
          /["'`]/.test(input[offset - 1] ?? '')
        ) {
          // Prose inside a string literal such as `"password: required"`.
          skip = true;
        }
      }
    }

    if (skip) {
      regex.lastIndex = Math.max(valueStart, offset + 1);
      continue;
    }

    const replacement = `${keyQuote}${key}${keyQuote}${operator}${quote}${REDACTED}${quote}`;
    output += input.slice(cursor, offset) + replacement;
    cursor = valueEnd;
    count += 1;
    regex.lastIndex = valueEnd;
  }

  if (count === 0) return { text: input, count: 0 };
  output += input.slice(cursor);
  return { text: output, count };
}

/**
 * Redact bracket-notation secret assignments such as
 * `process.env["API_KEY"] = "..."` or `os.environ['DB_PASSWORD'] = "..."`.
 */
function redactBracketAssignments(input: string): RuleResult {
  if (input.length === 0) return { text: input, count: 0 };

  const regex = BRACKET_ASSIGNMENT_CANDIDATE_RE;
  regex.lastIndex = 0;

  let output = '';
  let cursor = 0;
  let count = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(input)) !== null) {
    const offset = match.index;
    const lhs = match[1] ?? '';
    const key = match[3] ?? match[4] ?? '';
    const operator = match[5] ?? '';
    const afterLhs = offset + lhs.length;
    const valueStart = regex.lastIndex;

    if (!isSecretKeyName(key)) {
      regex.lastIndex = Math.max(afterLhs, offset + 1);
      continue;
    }

    const { rawValue, end: valueEnd } = parseAssignmentValue(input, valueStart, false);
    if (rawValue.length === 0) {
      regex.lastIndex = Math.max(valueStart, offset + 1);
      continue;
    }

    const { inner, quote } = splitValue(rawValue);
    if (
      inner.length < 8 ||
      isPlaceholderValue(inner) ||
      isPlaceholderToken(inner) ||
      REDACTION_MARKER_RE.test(inner)
    ) {
      regex.lastIndex = Math.max(valueStart, offset + 1);
      continue;
    }

    let skip = false;

    if (quote === '`' && inner.includes('${')) {
      skip = true;
    } else if (quote === '') {
      const windowStart = Math.max(0, offset - PREFIX_WINDOW);
      const beforeWindow = input.slice(windowStart, offset);
      const lastNewline = beforeWindow.lastIndexOf('\n');
      const linePrefix = lastNewline === -1 ? beforeWindow : beforeWindow.slice(lastNewline + 1);
      const trimmedBefore = beforeWindow.replace(/\s+$/, '');
      const startsWithColon = operator.trimStart().startsWith(':');
      const declarationContext = DECLARATION_PREFIX_RE.test(linePrefix);
      const objectOrCallPrefix = CODE_OBJECT_PREFIX_RE.test(trimmedBefore);
      const envStyleKey = ENV_STYLE_KEY_RE.test(key);
      const objectGuard =
        objectOrCallPrefix &&
        hasUnclosedContainer(beforeWindow) &&
        (startsWithColon || !envStyleKey);
      const followedBy = input.slice(valueEnd).replace(/^[ \t]+/, '');
      const branchFollowing = BRANCH_FOLLOWER_RE.test(followedBy);
      const semicolonFollowing = followedBy.startsWith(';');
      const root = (lhs.replace(/^\$/, '').split('[')[0] ?? '').split('.')[0]?.toLowerCase() ?? '';
      const rootIsCode = CODE_RECEIVER_ROOTS.has(root);

      let statementTerminated = false;
      if (branchFollowing) {
        const newline = input.indexOf('\n', valueEnd);
        const lineEnd = newline === -1 ? input.length : newline;
        let back = lineEnd - 1;
        while (back >= valueEnd && /\s/.test(input[back] ?? '')) back -= 1;
        statementTerminated = back >= valueEnd && input[back] === ';';
        if (statementTerminated) {
          for (let scan = valueEnd; scan < lineEnd; scan++) {
            const ch = input[scan];
            if (ch === '"' || ch === "'" || ch === '`') {
              statementTerminated = false;
              break;
            }
          }
        }
      }

      if (HARD_EXPRESSION_FOLLOWER_RE.test(followedBy)) {
        skip = true;
      } else if (
        branchFollowing &&
        (declarationContext || rootIsCode || statementTerminated)
      ) {
        skip = true;
      } else if (REFERENCE_EDGE_RE.test(inner)) {
        skip = true;
      } else if (
        DOTTED_CHAIN_RE.test(inner) &&
        (declarationContext || rootIsCode || semicolonFollowing || objectGuard)
      ) {
        skip = true;
      } else if (PLAIN_IDENTIFIER_RE.test(inner)) {
        if (
          declarationContext ||
          rootIsCode ||
          objectGuard ||
          (!startsWithColon && semicolonFollowing && !envStyleKey)
        ) {
          skip = true;
        }
      }
    }

    if (skip) {
      regex.lastIndex = Math.max(valueStart, offset + 1);
      continue;
    }

    const replacement = `${lhs}${operator}${quote}${REDACTED}${quote}`;
    output += input.slice(cursor, offset) + replacement;
    cursor = valueEnd;
    count += 1;
    regex.lastIndex = valueEnd;
  }

  if (count === 0) return { text: input, count: 0 };
  output += input.slice(cursor);
  return { text: output, count };
}

/**
 * Redact hardcoded fallback literals in secret assignments, e.g.
 * `process.env.API_KEY || "fallbacksecret123"` or `cfg.apiKey ?? "..."`.
 * Runs after the main assignment rule so already-redacted literals are skipped.
 * Non-secret candidate prefixes are re-scanned so nested fallbacks are found.
 */
function redactFallbackLiterals(input: string): RuleResult {
  if (input.length === 0) return { text: input, count: 0 };

  const regex = FALLBACK_ASSIGNMENT_RE;
  regex.lastIndex = 0;

  let output = '';
  let cursor = 0;
  let count = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(input)) !== null) {
    const offset = match.index;
    const fullMatch = match[0];
    const keyQuote = match[1] ?? '';
    const key = match[2] ?? match[3] ?? '';
    const literalQuote = match[6] ?? '"';
    const literalInner = match[7] ?? '';
    const afterKey = offset + keyQuote.length + key.length + keyQuote.length;

    if (!isSecretKeyName(key)) {
      regex.lastIndex = Math.max(afterKey, offset + 1);
      continue;
    }

    if (
      literalInner.length < 8 ||
      isPlaceholderValue(literalInner) ||
      isPlaceholderToken(literalInner) ||
      REDACTION_MARKER_RE.test(literalInner)
    ) {
      regex.lastIndex = Math.max(afterKey, offset + 1);
      continue;
    }

    const literalStart = offset + fullMatch.length - (literalInner.length + 2);
    output +=
      input.slice(cursor, literalStart) + `${literalQuote}${REDACTED}${literalQuote}`;
    cursor = offset + fullMatch.length;
    count += 1;
    regex.lastIndex = cursor;
  }

  if (count === 0) return { text: input, count: 0 };
  output += input.slice(cursor);
  return { text: output, count };
}

/** Rule 2: standalone OpenAI, GitHub and AWS keys / tokens → `[REDACTED]`. */
function redactApiTokens(input: string): RuleResult {
  let count = 0;
  const text = input.replace(API_TOKEN_RE, (token: string) => {
    if (isPlaceholderToken(token)) return token;
    count += 1;
    return REDACTED;
  });
  return { text, count };
}

/** Rule 3: `Bearer <token>` → `Bearer [REDACTED]`. */
function redactBearerTokens(input: string): RuleResult {
  let count = 0;
  const text = input.replace(
    BEARER_RE,
    (match: string, scheme: string, rawToken: string) => {
      const parts = BEARER_TRAILING_PUNCTUATION_RE.exec(rawToken);
      const core = parts?.[1] ?? rawToken;
      const suffix = parts?.[2] ?? '';
      if (core.length < BEARER_MIN_LENGTH) return match;
      if (isPlaceholderToken(core)) return match;
      count += 1;
      return `${scheme} [REDACTED]${suffix}`;
    },
  );
  return { text, count };
}

/** Rule 4: `scheme://user:password@host` → `scheme://user:[REDACTED]@host`. */
function redactUrlCredentials(input: string): RuleResult {
  let count = 0;
  const text = input.replace(
    URL_CREDENTIALS_RE,
    (match: string, prefix: string, password: string, at: string) => {
      if (isPlaceholderValue(password)) return match;
      if (REDACTION_MARKER_RE.test(password)) return match;
      count += 1;
      return `${prefix}[REDACTED]${at}`;
    },
  );
  return { text, count };
}

const REDACTION_RULES: Array<(input: string) => RuleResult> = [
  redactPrivateKeys,
  redactAssignments,
  redactBracketAssignments,
  redactFallbackLiterals,
  redactApiTokens,
  redactBearerTokens,
  redactUrlCredentials,
];

/**
 * Redact secrets from a text payload before sending it to an external model.
 *
 * Rules are applied in order: private key blocks → credential assignments →
 * API keys / tokens → Bearer headers → credentialed URLs. `redactedCount` is
 * the total number of individual replacements performed. Empty input and input
 * without matches are returned unchanged with `redactedCount: 0`.
 */
export function redactSecrets(input: string): RedactResult {
  if (typeof input !== 'string' || input.length === 0) {
    return { text: typeof input === 'string' ? input : '', redactedCount: 0 };
  }

  let text = input;
  let redactedCount = 0;
  for (const rule of REDACTION_RULES) {
    const result = rule(text);
    text = result.text;
    redactedCount += result.count;
  }
  return { text, redactedCount };
}
