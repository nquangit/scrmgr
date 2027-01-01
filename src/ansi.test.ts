import assert from 'node:assert/strict';
import test from 'node:test';
import { ansiReader } from './ansi.ts';

test('reads colours and styles, and drops every other sequence', () => {
  const read = ansiReader();
  assert.deepEqual(read('a\x1b[31;1mb\x1b[0mc\x1b[2K\x1b]0;title\x07d'), [
    { text: 'a', style: {} },
    { text: 'b', style: { color: 'var(--ansi-1)', bold: true } },
    { text: 'c', style: {} },
    { text: 'd', style: {} },
  ]);
  const colors = read('\x1b[38;5;196mx\x1b[38;5;244my\x1b[38;2;1;2;3;44mz\x1b[39;49;96mw\x1b[mv');
  assert.deepEqual(colors.map(({ style }) => [style.color, style.background]), [
    ['rgb(255 0 0)', undefined], ['rgb(128 128 128)', undefined], ['rgb(1 2 3)', 'var(--ansi-4)'],
    ['var(--ansi-14)', undefined], [undefined, undefined],
  ]);
});

test('joins a sequence that arrives in pieces', () => {
  const read = ansiReader();
  const parts = ['a\x1b', '[3', '2mb', '\x1b]8;;x', '\x1b', '\\c'].flatMap((piece) => read(piece));
  assert.deepEqual(parts.map(({ text, style }) => [text, style.color]), [
    ['a', undefined], ['b', 'var(--ansi-2)'], ['c', 'var(--ansi-2)'],
  ]);
});
