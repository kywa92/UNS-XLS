/**
 * The reader of XML that the flight plan files of MSFS go through. It reads
 * files from anywhere, so what matters most is what it does with a file that
 * is not what it should be: it says so in a sentence, and it never throws and
 * never takes long.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { XmlElement } from '../src/core/fpl/formats/xml.ts';
import { childNamed, childrenNamed, readXml, textOfChild, XML_MAX_DEPTH, XML_MAX_ELEMENTS, xmlAttribute, xmlText } from '../src/core/fpl/formats/xml.ts';

function rootOf(source: string): XmlElement {
  const read = readXml(source);
  if ('error' in read) throw new Error(`not read: ${read.error}`);
  return read.root;
}

function errorOf(source: string): string {
  const read = readXml(source);
  assert.ok('error' in read, `read, though it should not have been: ${source.slice(0, 60)}`);
  return read.error;
}

/** A tree as nested lists, for comparing: name, attributes, text, children. */
function shape(element: XmlElement): unknown {
  return [element.name, Object.fromEntries(element.attributes), element.text.trim(), element.children.map(shape)];
}

test('a document is read into its elements, with their attributes, their text and what is inside them', () => {
  const root = rootOf(
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!-- made by hand -->',
      '<Plan kind="test" version=\'1,0\'>',
      '    <Title>KSEA to KLAX</Title>',
      '    <Waypoint id="HQM"><Type>VOR</Type><Empty/><Also /></Waypoint>',
      '    <Waypoint id="RZS" >',
      '        <Type>VOR</Type>',
      '    </Waypoint >',
      '</Plan>',
      '',
    ].join('\r\n'),
  );
  assert.deepEqual(shape(root), [
    'Plan',
    { kind: 'test', version: '1,0' },
    '',
    [
      ['Title', {}, 'KSEA to KLAX', []],
      ['Waypoint', { id: 'HQM' }, '', [['Type', {}, 'VOR', []], ['Empty', {}, '', []], ['Also', {}, '', []]]],
      ['Waypoint', { id: 'RZS' }, '', [['Type', {}, 'VOR', []]]],
    ],
  ]);
});

test('the text of an element is its own: what its children hold is not in it', () => {
  const root = rootOf('<a>one<b>two</b>three<!-- not this --><![CDATA[ <four> & ]]></a>');
  assert.equal(root.text, 'onethree <four> & ');
  assert.equal(root.children[0]?.text, 'two');
  // Text goes on after a CDATA section, and a comment or a line with a question mark may have nothing in it.
  const more = rootOf('<a><![CDATA[x]]>y<b/>z<!----><??></a>');
  assert.deepEqual([more.text, more.children.length], ['xyz', 1]);
});

test('the characters that are written with an ampersand are put back, in text and in attributes', () => {
  const root = rootOf('<a say="&quot;hi&quot; &amp; &apos;bye&apos;">&lt;b&gt; 47&#176; 8&#x27; N &#xB0;</a>');
  assert.equal(root.attributes.get('say'), '"hi" & \'bye\'');
  assert.equal(root.text, '<b> 47\u00b0 8\' N \u00b0');
});

test('an ampersand that begins no such character stays what it is', () => {
  // Files that other programs write for MSFS have a bare ampersand in a name now and then.
  assert.equal(rootOf('<a>R &amp; D, R & D, &nosuch; &#0; &#xD800; &#xDFFF; &#x110000; &#99999999;</a>').text, 'R & D, R & D, &nosuch; &#0; &#xD800; &#xDFFF; &#x110000; &#99999999;');
  // Right up to what cannot be a character, a number is the character.
  assert.equal(rootOf('<a>&#xD7FF;&#xE000;&#x10FFFF;&#1;</a>').text, '\uD7FF\uE000\u{10FFFF}\u0001');
  // And a quotation mark needs no ampersand in text: a position has one after its seconds.
  assert.equal(rootOf('<p>N47° 8\' 0.00",W123° 10\' 0.00"</p>').text, 'N47° 8\' 0.00",W123° 10\' 0.00"');
});

test('a mark at the very beginning that says how the file is written is passed over', () => {
  assert.equal(rootOf('\uFEFF<a>x</a>').text, 'x');
});

test('of an attribute that is there twice the first is taken', () => {
  assert.equal(rootOf('<a id="one" id="two"/>').attributes.get('id'), 'one');
});

test('what is not a document is refused with the line where it goes wrong', () => {
  const cases: Array<[string, string]> = [
    ['', 'line 1: there is no element in it'],
    ['   \n  \n', 'line 3: there is no element in it'],
    ['\n<a>\n<b>', 'line 3: the file ends inside <b>'],
    ['hello <a/>', 'line 1: there is text before the first element'],
    ['<a/>\nmore', 'line 2: there is text after the end of the document'],
    ['<a/><b/>', 'line 1: there is a second document after the first'],
    ['<a>\n<b>\n</a>', 'line 3: </a> stands where </b> has to'],
    ['<a>\n</a>\n</a>', 'line 3: </a> ends an element that was never begun'],
    ['<a>\n<b>\n<c>', 'line 3: the file ends inside <c>'],
    ['<a>\n<!-- never closed', 'line 2: a comment is not closed'],
    ['<?xml version="1.0"', 'line 1: the line that begins with <? is not closed'],
    ['<a><![CDATA[ never closed</a>', 'line 1: a CDATA section is not closed'],
    ['<![CDATA[x]]><a/>', 'line 1: there is text outside the document'],
    ['<a>\n< b>', 'line 2: a < does not begin an element'],
    ['<a>\n  <b id>', 'line 2: the attribute id of <b> has no value'],
    ['<a>\n\n<b id=7>', 'line 3: the value of the attribute id of <b> is not in quotes'],
    ['<a id="never closed>', 'line 1: the value of the attribute id of <a> is not closed'],
    ['<a id="1"x="2">', 'line 1: the element <a> is not written out'],
    ['<a\n  !>', 'line 1: the element <a> is not written out'],
    ['<a></a', 'line 1: the end of an element is not written out'],
  ];
  for (const [source, error] of cases) assert.equal(errorOf(source), error, JSON.stringify(source));
});

test('a document type declaration is refused: that is how a file is made to fetch things and to grow', () => {
  const bomb = '<?xml version="1.0"?>\n<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]>\n<lolz>&lol2;</lolz>';
  assert.equal(errorOf(bomb), 'line 2: it declares a document type, which a flight plan file does not');
  assert.equal(errorOf('<!ELEMENT a (b)>'), 'line 1: it declares a document type, which a flight plan file does not');
});

test('a document that nests deeper or holds more than a flight plan is refused, not followed', () => {
  // Kept here so that a change to either is a change someone meant to make.
  assert.deepEqual([XML_MAX_DEPTH, XML_MAX_ELEMENTS], [32, 20_000]);
  const nested = (depth: number): string => `${'<a>'.repeat(depth)}${'</a>'.repeat(depth)}`;
  assert.ok('root' in readXml(nested(XML_MAX_DEPTH)), 'as deep as allowed');
  assert.equal(errorOf(nested(XML_MAX_DEPTH + 1)), 'line 1: it nests deeper than a flight plan file does');

  const many = (count: number): string => `<a>${'<b/>'.repeat(count - 1)}</a>`;
  assert.equal(rootOf(many(XML_MAX_ELEMENTS)).children.length, XML_MAX_ELEMENTS - 1, 'as many as allowed');
  assert.equal(errorOf(many(XML_MAX_ELEMENTS + 1)), 'line 1: it holds more than a flight plan file does');
});

test('whatever it is given, it answers, and at once', () => {
  const good = '<?xml version="1.0"?>\n<Doc a="1">\n  <!-- c -->\n  <Wpt id="A&amp;B">N47° 8\' 0.00"<![CDATA[x]]></Wpt>\n  <Empty/>\n</Doc>\n';
  let seed = 4711;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pieces = ['<', '>', '/', '"', "'", '&', '!', '?', '-', '[', ']', '=', ' ', '\n', 'a', '<!--', '-->', '<![CDATA[', ']]>', '<?', '?>', '&#', ';', '\u0000', '\uFEFF'];
  let read = 0;
  let refused = 0;
  for (let round = 0; round < 6000; round++) {
    let text = good;
    for (let change = 1 + Math.floor(random() * 3); change > 0; change--) {
      const at = Math.floor(random() * (text.length + 1));
      const piece = pieces[Math.floor(random() * pieces.length)] ?? '';
      const kind = random();
      text = kind < 0.4 ? text.slice(0, at) + piece + text.slice(at) : kind < 0.7 ? text.slice(0, at) + text.slice(at + 1 + Math.floor(random() * 4)) : text.slice(0, at) + piece + text.slice(at + 1);
    }
    const result = readXml(text);
    if ('error' in result) {
      refused++;
      assert.match(result.error, /^line \d+: \S/, text);
    } else {
      read++;
      assert.equal(typeof result.root.name, 'string');
    }
  }
  // The changes are small, so a good part of what they make is still a document: both answers are met often.
  assert.ok(read > 500 && refused > 2000, `${read} read and ${refused} refused`);

  // The longest that a display can send, of the things that could make a reader go round and round.
  const long = 60_000;
  const awkward = [
    '<'.repeat(long),
    `<a ${'b="1" '.repeat(long / 6)}>`,
    `<a>${'&'.repeat(long)}</a>`,
    `<a>${'<!--'.repeat(long / 4)}`,
    `<a${' '.repeat(long)}`,
    `<a b="${'"'.repeat(1)}${'x'.repeat(long)}`,
    `${'<a>'.repeat(long / 3)}`,
    `<a>${'</b>'.repeat(long / 4)}`,
    `<a>${'<![CDATA['.repeat(long / 9)}`,
  ];
  const started = performance.now();
  for (const text of awkward) assert.doesNotThrow(() => readXml(text));
  assert.ok(performance.now() - started < 2000, `it took ${Math.round(performance.now() - started)} ms`);
});

test('children are found by name whatever the case of the letters, and an empty one has no text', () => {
  const root = rootOf('<Doc><ICAOIdent> hqm </ICAOIdent><icaoident>second</icaoident><Blank>  </Blank><Other/></Doc>');
  assert.deepEqual(childrenNamed(root, 'ICAOIDENT').map((child) => child.text), [' hqm ', 'second']);
  assert.equal(childNamed(root, 'icaoIdent')?.text, ' hqm ');
  assert.equal(childNamed(root, 'Missing'), null);
  assert.equal(textOfChild(root, 'ICAOIdent'), 'hqm');
  assert.equal(textOfChild(root, 'Blank'), null);
  assert.equal(textOfChild(root, 'Other'), null);
  assert.equal(textOfChild(root, 'Missing'), null);
});

test('what is written can be read back: text and attributes with every awkward character', () => {
  const awkward = 'R & D <b> "quoted" \'single\' 47\u00b0 ]]> &amp;';
  const root = rootOf(`<a say="${xmlAttribute(awkward)}">${xmlText(awkward)}</a>`);
  assert.equal(root.attributes.get('say'), awkward);
  assert.equal(root.text, awkward);
  assert.equal(xmlText('a < b & c > d "e"'), 'a &lt; b &amp; c &gt; d "e"');
  assert.equal(xmlAttribute('a < b & c > d "e"'), 'a &lt; b &amp; c &gt; d &quot;e&quot;');
});
