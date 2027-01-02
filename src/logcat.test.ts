import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LogParser, fromApp, matches, textFilter } from './logcat.ts';

const line = (pid: number, level: string, message: string) => `01-02 03:04:05.678  ${pid}  99 ${level} ${message}\r\n`;

test('joins log lines split across chunks', () => {
  const log = new LogParser();
  const text = line(10, 'I', 'Tag: one') + line(10, 'E', 'Tag: two');
  assert.equal(log.push(text.slice(0, 50)).length + log.push(text.slice(50)).length, 2);
  assert.deepEqual(log.lines.map((l) => l.level), ['I', 'E']);
  assert.ok(log.lines[1].text.endsWith('Tag: two'));
});

test('follows an app across restarts', () => {
  const log = new LogParser();
  log.push(line(10, 'I', 'Tag: before'));
  log.setProcesses([{ package: 'com.example.app', pids: [10] }]);
  log.push(line(1, 'I', 'ActivityManager: Start proc 20:com.example.app:push/u0a1 for service')
    + line(20, 'I', 'Tag: after') + line(1, 'I', 'ActivityManager: Start proc 10:com.other/u0a2 for activity') + line(10, 'I', 'Tag: reused'));
  const shown = log.lines.filter((l) => matches(l, { level: 'V', package: 'com.example.app', exact: true, text: textFilter('') }));
  assert.deepEqual(shown.map((l) => l.text.split('Tag: ')[1]), ['before', 'after']);
});

test('finds apps by a part of their name, or one by its whole name', () => {
  const log = new LogParser();
  log.setProcesses([{ package: 'com.example.app', pids: [1] }, { package: 'com.example.app.beta', pids: [2] }, { package: 'org.other', pids: [3] }]);
  log.push([1, 2, 3, 4].map((pid) => line(pid, 'I', 'Tag: text')).join(''));
  const pids = (name: string, exact: boolean) => log.lines.filter((l) => matches(l, { level: 'V', package: name, exact, text: textFilter('') })).map((l) => l.pid);
  assert.deepEqual(pids('Example', false), ['1', '2']);
  assert.deepEqual(pids('com.example.app', true), ['1']);
});

test('filters by level and text, and keeps only the newest lines', () => {
  const log = new LogParser(3);
  log.push('--------- beginning of main\n' + ['V', 'D', 'W', 'F'].map((level) => line(5, level, `Tag: Value ${level}`)).join(''));
  assert.equal(log.lines.length, 3);
  const count = (level: 'V' | 'W', text: string) => log.lines.filter((l) => matches(l, { level, package: '', exact: false, text: textFilter(text) })).length;
  assert.equal(count('W', ''), 2);
  assert.equal(count('V', 'value f'), 1);
});

test('leaves out words and understands regular expressions', () => {
  const shown = (input: string) => ['GET /login 200', 'GET /image 200', 'POST /login 500'].filter(textFilter(input)).length;
  assert.equal(shown('get'), 2);
  assert.equal(shown('-image'), 2);
  assert.equal(shown('/login -post'), 1);
  assert.equal(shown('/login|image/'), 3);
  assert.equal(shown('/ 5\\d\\d$/'), 1);
  assert.equal(shown('/(/'), 0);
  assert.equal(shown('/login'), 2);
});

test('drops the lines of other apps first', () => {
  const log = new LogParser(4);
  log.setProcesses([{ package: 'com.example.app', pids: [1] }, { package: 'org.other', pids: [2] }]);
  log.keep = (l) => fromApp(l, { package: 'com.example.app', exact: true });
  const push = (...pids: number[]) => log.push(pids.map((pid) => line(pid, 'I', 'Tag: text')).join(''));
  const pids = () => log.lines.map((l) => l.pid).join('');
  push(1, 2, 1, 2, 2, 2);
  assert.equal(pids(), '1122');
  push(1, 1);
  assert.equal(pids(), '1111');
  push(1, 2);
  assert.equal(pids(), '1111');
});
