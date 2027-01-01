'use strict';

const express = require('express');
const { verifyLogin } = require('../auth');
const { loginRateLimit } = require('../loginRateLimit');

const router = express.Router();

router.post('/login', loginRateLimit, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim();
    const password = String(req.body?.password || '');
    if (!email || !password) {
      return res.status(400).json({ ok: false, error: 'Email and password required' });
    }
    if (email.length > 120 || password.length > 200) {
      return res.status(400).json({ ok: false, error: 'Invalid email or password' });
    }
    const result = await verifyLogin(email, password);
    if (!result.ok) {
      return res.status(401).json(result);
    }
    return res.json(result);
  } catch (err) {
    console.error('[auth] login failed', err.message);
    return res.status(500).json({ ok: false, error: 'Login failed' });
  }
});

module.exports = router;
