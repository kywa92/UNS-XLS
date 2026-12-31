/**
 * As much of XML as a flight plan file of MSFS needs, read into a tree of
 * elements. Written here because the project takes in no package for it, and
 * because what reads a file from anywhere should be small enough to be read
 * itself.
 *
 * What it knows: elements with attributes, text, comments, the declaration at
 * the top, CDATA sections, and the five named characters (`&lt;` and so on)
 * with the numbered ones (`&#176;`). What it refuses: a document type
 * declaration, which is how XML is made to fetch things and to grow without
 * end, and which no flight plan file has.
 *
 * It never throws and never takes longer than the length of what it is given
 * warrants: it goes through the text once, and a document that nests deeper
 * or holds more elements than any flight plan is refused, not followed.
 *
 * Where a file is not quite XML it is read as what it plainly means: an `&`
 * that begins no known character is an `&`. Files written by other programs
 * for MSFS have such things in them.
 */

export interface XmlElement {
  name: string;
  attributes: Map<string, string>;
  children: XmlElement[];
  /** The text directly inside the element: what its own children hold is not in it. */
  text: string;
}

/** The tree, or why there is none: a sentence that names the line. */
export type XmlRead = { root: XmlElement } | { error: string };

/** A flight plan of a hundred waypoints is a few hundred elements, four deep. */
export const XML_MAX_ELEMENTS = 20_000;
export const XML_MAX_DEPTH = 32;

const NAME = /[A-Za-z_:][A-Za-z0-9_:.-]*/y;
const SPACE = /\s*/y;

const NAMED: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** Text with its `&...;` characters put back. What begins with `&` and is none of them stays as it is. */
function decode(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9A-Fa-f]{1,6}|#\d{1,7}|[a-z]{2,4});/g, (whole, body: string) => {
    if (!body.startsWith('#')) return NAMED[body] ?? whole;
    const code = body[1] === 'x' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
    // A character that cannot be in a document is not made out of its number either.
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
    return String.fromCodePoint(code);
  });
}

export function readXml(source: string): XmlRead {
  // A mark at the very beginning that says how the file is written counts as space, and is passed over as space is.
  let at = 0;
  const fail = (what: string, where: number = at): XmlRead => {
    let line = 1;
    for (let i = source.indexOf('\n'); i >= 0 && i < where; i = source.indexOf('\n', i + 1)) line++;
    return { error: `line ${line}: ${what}` };
  };
  /** The text from `at` up to `end`, which is skipped too. Null if `end` never comes. */
  const upTo = (end: string, from: number): string | null => {
    const found = source.indexOf(end, from);
    if (found < 0) return null;
    const text = source.slice(from, found);
    at = found + end.length;
    return text;
  };
  const match = (pattern: RegExp): string => {
    pattern.lastIndex = at;
    const found = pattern.exec(source)?.[0] ?? '';
    at += found.length;
    return found;
  };

  let root: XmlElement | null = null;
  const open: XmlElement[] = [];
  let elements = 0;

  while (at < source.length) {
    const current = open.at(-1);
    if (source[at] !== '<') {
      const next = source.indexOf('<', at);
      const text = source.slice(at, next < 0 ? source.length : next);
      if (current !== undefined) current.text += decode(text);
      // Said of the line the text is on, not of the line the space in front of it began on.
      else if (text.trim() !== '') return fail(root === null ? 'there is text before the first element' : 'there is text after the end of the document', at + text.search(/\S/));
      at += text.length;
      continue;
    }
    if (source.startsWith('<!--', at)) {
      if (upTo('-->', at + 4) === null) return fail('a comment is not closed');
      continue;
    }
    if (source.startsWith('<?', at)) {
      if (upTo('?>', at + 2) === null) return fail('the line that begins with <? is not closed');
      continue;
    }
    if (source.startsWith('<![CDATA[', at)) {
      const start = at;
      const text = upTo(']]>', at + 9);
      if (text === null) return fail('a CDATA section is not closed', start);
      if (current === undefined) return fail('there is text outside the document', start);
      current.text += text;
      continue;
    }
    if (source.startsWith('<!', at)) return fail('it declares a document type, which a flight plan file does not');

    if (source.startsWith('</', at)) {
      const start = at;
      at += 2;
      const name = match(NAME);
      match(SPACE);
      if (source[at] !== '>') return fail('the end of an element is not written out', start);
      at += 1;
      if (current === undefined || current.name !== name) {
        return fail(current === undefined ? `</${name}> ends an element that was never begun` : `</${name}> stands where </${current.name}> has to`, start);
      }
      open.pop();
      continue;
    }

    // An element begins.
    const start = at;
    at += 1;
    const name = match(NAME);
    if (name === '') return fail('a < does not begin an element', start);
    if (root !== null && current === undefined) return fail('there is a second document after the first', start);
    if (open.length >= XML_MAX_DEPTH) return fail('it nests deeper than a flight plan file does', start);
    if (++elements > XML_MAX_ELEMENTS) return fail('it holds more than a flight plan file does', start);
    const element: XmlElement = { name, attributes: new Map(), children: [], text: '' };
    let closed = false;
    for (;;) {
      const gap = match(SPACE);
      if (source[at] === '>') {
        at += 1;
        break;
      }
      if (source.startsWith('/>', at)) {
        at += 2;
        closed = true;
        break;
      }
      const attribute = gap === '' ? '' : match(NAME);
      if (attribute === '') return fail(`the element <${name}> is not written out`, start);
      match(SPACE);
      if (source[at] !== '=') return fail(`the attribute ${attribute} of <${name}> has no value`, start);
      at += 1;
      match(SPACE);
      const quote = source[at];
      if (quote !== '"' && quote !== "'") return fail(`the value of the attribute ${attribute} of <${name}> is not in quotes`, start);
      const value = upTo(quote, at + 1);
      if (value === null) return fail(`the value of the attribute ${attribute} of <${name}> is not closed`, start);
      if (!element.attributes.has(attribute)) element.attributes.set(attribute, decode(value));
    }
    if (current !== undefined) current.children.push(element);
    else root = element;
    if (!closed) open.push(element);
  }

  const unclosed = open.at(-1);
  if (unclosed !== undefined) return fail(`the file ends inside <${unclosed.name}>`, source.length);
  if (root === null) return fail('there is no element in it', source.length);
  return { root };
}

// ------------------------------------------------------------------- reading

/** The children of that name, whatever the case of its letters, in their order. */
export function childrenNamed(element: XmlElement, name: string): XmlElement[] {
  const wanted = name.toLowerCase();
  return element.children.filter((child) => child.name.toLowerCase() === wanted);
}

/** The first child of that name, or null. */
export function childNamed(element: XmlElement, name: string): XmlElement | null {
  return childrenNamed(element, name)[0] ?? null;
}

/** The text of the first child of that name, without the space around it. Null if there is no such child, or it is empty. */
export function textOfChild(element: XmlElement, name: string): string | null {
  const text = childNamed(element, name)?.text.trim() ?? '';
  return text === '' ? null : text;
}

// ------------------------------------------------------------------- writing

/** Text as it stands between two tags. */
export function xmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Text as it stands in an attribute that is written in double quotes. */
export function xmlAttribute(text: string): string {
  return xmlText(text).replace(/"/g, '&quot;');
}
