import { expect, test } from 'bun:test';
import { hcSender } from '../extensions/hc-inbox.ts';

test('hcSender reads the hc envelope first, then the message prefix', () => {
  expect(hcSender('<hc from="t5">HC agent message from t5:\n\nDone</hc>')).toBe('t5');
  expect(hcSender('<hc from="t5 review">HC agent message from t1:\n\nDone</hc>')).toBe('t5');
  expect(hcSender('HC agent message from t5:\n\nDone')).toBe('t5');
  expect(hcSender('<hc from="t5">Fix the tests</hc>')).toBeUndefined();
  expect(hcSender('Please look at HC agent message from t5: later')).toBeUndefined();
});
