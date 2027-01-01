'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { safeDownloadName, isAllowedMediaKey } = require('./httpUtil');

test('safeDownloadName strips header-breaking characters', () => {
  assert.equal(safeDownloadName('WB1001_report.pdf'), 'WB1001_report.pdf');
  assert.equal(safeDownloadName('WB 1001\r\n.pdf', 'x.pdf'), 'WB_1001_.pdf');
  assert.equal(safeDownloadName('', 'report.pdf'), 'report.pdf');
});

test('isAllowedMediaKey only allows trip, fill, and site mirror objects', () => {
  assert.equal(isAllowedMediaKey('remote-trips/WB1/arrival_cam-1.jpg'), true);
  assert.equal(isAllowedMediaKey('fill-vehicles/HR55V8041/arrival_cam-1.jpg'), true);
  assert.equal(isAllowedMediaKey('sites/WB-03/mirror/WB1/report.pdf'), true);
  assert.equal(isAllowedMediaKey('secrets/key'), false);
  assert.equal(isAllowedMediaKey('../etc/passwd'), false);
  assert.equal(isAllowedMediaKey('sites/WB-03/../secret'), false);
});
