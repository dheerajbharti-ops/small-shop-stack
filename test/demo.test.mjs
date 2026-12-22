// Runs the full demo (real SQL, real function handlers, local HTTP) and checks the story.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDemo } from '../demo/run-demo.mjs';

test('the demo runs end to end', async () => {
  const r = await runDemo({ log: () => {} });
  assert.equal(r.webTotal, 2520);
  assert.equal(r.firstPay, 'paid');
  assert.equal(r.secondPay, 'already_paid');
  assert.equal(r.oversellStatus, 409);
  assert.equal(r.counterTotal, 3200);
  assert.equal(r.staffSeesCost, false);
  assert.equal(r.managerSeesCost, true);
  assert.equal(r.visitorOrdersStatus, 400);
  assert.equal(r.orders, 2);
  assert.equal(r.health.paid_last_24h, 2);
  assert.equal(r.health.takings_last_24h_cents, 5720);
});
