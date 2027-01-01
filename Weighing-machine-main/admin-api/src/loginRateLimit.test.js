'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loginRateLimit, resetLoginRateLimit, MAX_ATTEMPTS } = require('./loginRateLimit');

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test('loginRateLimit allows a burst then blocks', () => {
  resetLoginRateLimit();
  const req = { socket: { remoteAddress: '127.0.0.1' }, body: { email: 'ops@example.com' } };
  for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
    let called = false;
    loginRateLimit(req, mockRes(), () => {
      called = true;
    });
    assert.equal(called, true);
  }
  const res = mockRes();
  let blockedNext = false;
  loginRateLimit(req, res, () => {
    blockedNext = true;
  });
  assert.equal(blockedNext, false);
  assert.equal(res.statusCode, 429);
});
