import assert from 'node:assert/strict';
import test from 'node:test';
import { blocked, mergeApps, usesDevice } from './project.ts';

test('recognizes device actions by script name or a standalone frida command', () => {
  assert.ok(usesDevice('dev', 'node index.js'));
  assert.ok(usesDevice('dev:watch', 'node index.js'));
  assert.ok(usesDevice('attach', 'node prep.js && "frida" -l agent.js'));
  assert.ok(usesDevice('attach', './bin/frida -l agent.js'));
  for (const command of ['frida-compile agent.ts', 'frida-ps -U', 'node my-frida.js']) {
    assert.equal(usesDevice('build', command), false);
  }
});

test('explains readiness and only bypasses server checks', () => {
  const base = { running: [], version: '17.4.4', installed: true, skipServer: false };
  assert.deepEqual(blocked(base), { kind: 'server', message: 'frida-server chưa chạy' });
  assert.deepEqual(blocked({ ...base, running: ['frida-server-17.4.40-android-arm64'] }), {
    kind: 'server', message: 'Đang chạy 17.4.40, máy tính dùng 17.4.4',
  });
  assert.equal(blocked({ ...base, running: ['frida-server-17.4.4-android-arm64'] }), undefined);
  assert.equal(blocked({ ...base, version: null, running: ['frida-server'] }), undefined);
  assert.equal(blocked({ ...base, skipServer: true }), undefined);
  assert.deepEqual(blocked({ ...base, skipServer: true, installed: false }), {
    kind: 'app', message: 'Chưa cài app này',
  });
});

test('merges packages across devices and sorts named apps first', () => {
  assert.deepEqual(mergeApps([
    [
      { package: 'com.example.z', user: false, pids: [] },
      { package: 'com.example.a', user: false, pids: [] },
      { package: 'com.example.b', name: 'Z App', user: true, pids: [] },
    ], [
      { package: 'com.example.z', name: 'A App', user: true, pids: [1] },
      { package: 'com.example.c', user: true, pids: [] },
    ],
  ]), [
    { package: 'com.example.z', name: 'A App', user: true, devices: 2, running: true },
    { package: 'com.example.b', name: 'Z App', user: true, devices: 1, running: false },
    { package: 'com.example.a', user: false, devices: 1, running: false },
    { package: 'com.example.c', user: true, devices: 1, running: false },
  ]);
});
