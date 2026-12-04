// New purchase: expiry is typed in one number box.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../public/expiry.js';

const p = globalThis.parseExpiry; const t = globalThis.expiryText;

test('reads the ways expiry is printed on boxes', () => {
  const cases = {
    '0529': '2029-05-00', '05/29': '2029-05-00', '05/2029': '2029-05-00', '5/29': '2029-05-00', '052029': '2029-05-00',
    '15052029': '2029-05-15', '15/05/2029': '2029-05-15', '15-05-29': '2029-05-15', '150529': '2029-05-15',
    '20290513': '2029-05-13', '2029-05-13': '2029-05-13', '2029-05': '2029-05-00', '2029/5': '2029-05-00', '2029-05-00': '2029-05-00',
    '20122030': '2030-12-20', '০৫২৯': '2029-05-00',
  };
  for (const [raw, want] of Object.entries(cases)) assert.equal(p(raw), want, raw);
  for (const bad of ['', '13/29', '1329', '31022029', '2029', '12345', 'abc', '3102202']) assert.equal(p(bad), '', bad);
  assert.equal(t('2029-05-00'), '05/2029'); assert.equal(t('2029-05-15'), '15/05/2029');
  assert.equal(p(t('2029-05-15')), '2029-05-15'); assert.equal(p(t('2029-05-00')), '2029-05-00');
});
