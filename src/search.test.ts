import assert from 'node:assert/strict';
import test from 'node:test';
import { fold, search } from './search.ts';

const entry = (name: string, rest = '') => ({ name: fold(name), text: fold(`${name} ${rest}`), id: `${name} ${rest}`.trim() });
const find = (query: string, entries: ReturnType<typeof entry>[]) => search(query, entries).map(({ id }) => id);

test('finds Vietnamese names typed with or without marks', () => {
  const entries = [entry('Đọc sách'), entry('Ví mẫu')];
  assert.deepEqual(find('doc sach', entries), ['Đọc sách']);
  assert.deepEqual(find('VÍ', entries), ['Ví mẫu']);
  assert.deepEqual(find('wifi', [entry('Kết nối Wi-Fi')]), ['Kết nối Wi-Fi']);
});

test('needs every word, and one of them in the name', () => {
  const entries = [entry('Ví mẫu', 'xem log'), entry('Ví mẫu', 'dừng app'), entry('Nhạc', 'xem log')];
  assert.deepEqual(find('log vi', entries), ['Ví mẫu xem log']);
  assert.deepEqual(find('log', entries), []);
});

test('puts the best match first and keeps the order of equal ones', () => {
  const entries = [entry('com.example.service'), entry('Ngân hàng ví'), entry('Ví mẫu', 'b'), entry('Ví mẫu', 'a')];
  assert.deepEqual(find('vi', entries), ['Ví mẫu b', 'Ví mẫu a', 'Ngân hàng ví', 'com.example.service']);
});
