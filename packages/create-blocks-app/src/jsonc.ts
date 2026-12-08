// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Just enough JSONC for the platform config: parse a config with comments and trailing
 * commas, and report where each string value sits in the ORIGINAL text, so an
 * edit can replace one value and leave every comment and byte around it alone.
 */

/** A string value in the source, with its key path and its span (quotes included). */
export interface JsoncString {
  path: string[];
  value: string;
  start: number;
  end: number;
}

export class JsoncError extends Error {}

/**
 * Blank out comments with a string-aware state machine. Offsets are kept
 * (each comment character becomes a space, newlines stay), so positions in the
 * result are positions in the original.
 */
export function blankComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"') {
      const end = stringEnd(src, i);
      out += src.slice(i, end);
      i = end;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') { out += ' '; i++; }
    } else if (c === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      if (close < 0) throw new JsoncError('unterminated /* comment');
      for (; i < close + 2; i++) out += src[i] === '\n' ? '\n' : ' ';
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Index just past the closing quote of the string that starts at `start`. */
function stringEnd(src: string, start: number): number {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === '\\') i += 2;
    else if (src[i] === '"') return i + 1;
    else if (src[i] === '\n') break;
    else i++;
  }
  throw new JsoncError(`unterminated string at offset ${start}`);
}

/**
 * Parse JSONC and collect every string value with its key path. Throws
 * JsoncError on anything that isn't valid JSON once comments and trailing
 * commas are allowed.
 */
export function parseJsonc(src: string): { value: unknown; strings: JsoncString[] } {
  const text = blankComments(src);
  const strings: JsoncString[] = [];
  let i = 0;

  const ws = () => { while (i < text.length && /\s/.test(text[i])) i++; };
  const fail = (what: string): never => { throw new JsoncError(`${what} at offset ${i}`); };

  const readString = (): { value: string; start: number; end: number } => {
    if (text[i] !== '"') fail('expected a string');
    const start = i;
    const end = stringEnd(text, i);
    i = end;
    return { value: JSON.parse(text.slice(start, end)), start, end };
  };

  const value = (path: string[]): unknown => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const obj: Record<string, unknown> = {};
      ws();
      while (text[i] !== '}') {
        const key = readString().value;
        ws();
        if (text[i] !== ':') fail('expected ":"');
        i++;
        obj[key] = value([...path, key]);
        ws();
        if (text[i] === ',') { i++; ws(); } else if (text[i] !== '}') fail('expected "," or "}"');
      }
      i++;
      return obj;
    }
    if (c === '[') {
      i++;
      const arr: unknown[] = [];
      ws();
      while (text[i] !== ']') {
        arr.push(value([...path, String(arr.length)]));
        ws();
        if (text[i] === ',') { i++; ws(); } else if (text[i] !== ']') fail('expected "," or "]"');
      }
      i++;
      return arr;
    }
    if (c === '"') {
      const s = readString();
      strings.push({ path, ...s });
      return s.value;
    }
    const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
    if (!m) fail('unexpected token');
    i += m![0].length;
    return JSON.parse(m![0]);
  };

  const result = value([]);
  ws();
  if (i < text.length) fail('unexpected content after the value');
  return { value: result, strings };
}

/** Replace one string value in the original text, keeping everything else. */
export function replaceString(src: string, at: JsoncString, newValue: string): string {
  return src.slice(0, at.start) + JSON.stringify(newValue) + src.slice(at.end);
}

/**
 * Re-serialize a JSON file, keeping its indent and whether it ends in a
 * newline. Defaults to 2 spaces for a file with no indented line.
 */
export function stringifyLike(original: string, value: unknown): string {
  const indent = /\n([ \t]+)\S/.exec(original)?.[1] ?? '  ';
  return JSON.stringify(value, null, indent) + (original.endsWith('\n') ? '\n' : '');
}
