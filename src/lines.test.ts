import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OutputLines } from './lines.ts';

const plain = (text: string) => [{ text, style: {} }];

test('does not mix unfinished lines of two sources', () => {
  const output = new OutputLines<string>();
  output.write('a', plain('first '));
  output.write('b', plain('other\r\n\nprompt> '));
  output.write('a', [{ text: 'half', style: { bold: true } }, { text: '\nnext\n', style: {} }]);
  output.write('b', plain('typed'));
  assert.deepEqual(output.lines.map(({ source, text }) => [source, text]),
    [['a', 'first half'], ['b', 'other'], ['b', ''], ['b', 'prompt> typed'], ['a', 'next']]);
  assert.deepEqual(output.lines[0].parts.map(({ style }) => style), [{}, { bold: true }]);
  assert.equal(output.isOpen('a'), false);
  assert.equal(output.isOpen('b'), true);
});

test('limits each source on its own', () => {
  const output = new OutputLines<string>(3, 10);
  output.write('quiet', plain('kept\n'));
  const { changed, dropped } = output.write('busy', plain('1\n2\n3\n4\n5\n'));
  assert.deepEqual([...changed].map(({ text }) => text), ['3', '4', '5']);
  assert.deepEqual([...dropped].map(({ text }) => text), ['1', '2']);
  output.write('busy', plain('x'.repeat(12)));
  assert.deepEqual(output.lines.map(({ text }) => text), ['kept', 'x'.repeat(12)]);
  output.write('busy', plain('end'));
  assert.deepEqual(output.lines.map(({ text }) => text), ['kept', 'end']);
  output.remove('busy');
  assert.deepEqual(output.lines.map(({ text }) => text), ['kept']);
});
