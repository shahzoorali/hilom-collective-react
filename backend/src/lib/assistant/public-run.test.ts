import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toPublicRun, scrubAnswer } from './public-run.js';

test('toPublicRun drops steps and the raw error, keeps a count', () => {
  const out = toPublicRun({
    id: 'r1',
    status: 'error',
    steps: [{ tool: 'query_db', label: 'SELECT * FROM orders', preview: '[{"email":"x"}]', ok: true, ms: 5 }],
    answer: null,
    error: 'relation "orders_x" does not exist: SELECT * FROM orders_x',
  });
  const json = JSON.stringify(out);
  assert.equal(out.step_count, 1);
  assert.ok(!('steps' in out));
  assert.ok(!json.includes('SELECT'));
  assert.ok(!json.includes('query_db'));
  assert.match(String(out.error), /could not finish/);
});

test('scrubAnswer removes SQL fences but keeps other text', () => {
  const a = 'There are 3.\n\n```sql\nSELECT count(*) FROM orders;\n```\n\n```\nplain\n```';
  const s = scrubAnswer(a);
  assert.ok(!s.includes('SELECT'));
  assert.ok(s.includes('There are 3.'));
  assert.ok(s.includes('plain'));
});
