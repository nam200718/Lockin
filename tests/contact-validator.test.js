import test from 'node:test';
import assert from 'node:assert/strict';
import { validateContactHandle } from '../src/core/contact-validator.js';

test('validateContactHandle accepts valid phone numbers (VN & E.164)', () => {
  const vn = validateContactHandle('0912 345 678');
  assert.equal(vn.ok, true);
  assert.equal(vn.type, 'phone');

  const intl = validateContactHandle('+84 987 654 321');
  assert.equal(intl.ok, true);
  assert.equal(intl.type, 'phone');
});

test('validateContactHandle detects Zalo, Messenger, Facebook, Email, Telegram, Discord, Instagram', () => {
  assert.equal(validateContactHandle('https://zalo.me/0912345678').type, 'zalo');
  assert.equal(validateContactHandle('Zalo: 0912345678').type, 'zalo');
  assert.equal(validateContactHandle('https://m.me/alice.study').type, 'messenger');
  assert.equal(validateContactHandle('https://facebook.com/alice.nguyen').type, 'facebook');
  assert.equal(validateContactHandle('Alice.Study@Example.com').type, 'email');
  assert.equal(validateContactHandle('https://t.me/alice_study').type, 'telegram');
  assert.equal(validateContactHandle('Discord: alice#1234').type, 'discord');
  assert.equal(validateContactHandle('https://instagram.com/alice.study').type, 'instagram');
});

test('validateContactHandle rejects placeholders, empty strings, unsafe schemes, and oversized input', () => {
  for (const bad of ['', '   ', 'test', 'none', 'N/A', '123456', '0000000000', 'javascript:alert(1)', 'data:text/html,hi', 'x'.repeat(201), 'ab', 'hello']) {
    const res = validateContactHandle(bad);
    assert.equal(res.ok, false, `Expected "${bad}" to be rejected`);
  }
});
