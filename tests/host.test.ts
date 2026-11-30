import { expect, test } from 'bun:test';
import { isOmpHost } from '../extensions/host.ts';

test.each([
  'C:\\Users\\u\\scoop\\apps\\oh-my-pi\\current\\omp.exe',
  'C:\\Tools\\OMP.EXE',
  '/usr/local/bin/omp',
])('isOmpHost is true for %s', (path) => {
  expect(isOmpHost(path)).toBe(true);
});

test.each([
  'C:\\Program Files\\nodejs\\node.exe',
  '/home/u/.bun/bin/bun',
  '/opt/pi/pi',
  '/opt/bin/omp-dev',
  '/opt/bin/somp',
])('isOmpHost is false for %s', (path) => {
  expect(isOmpHost(path)).toBe(false);
});

test('isOmpHost is false under the Bun test runner', () => {
  expect(isOmpHost()).toBe(false);
});
