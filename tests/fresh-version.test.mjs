// An open tab notices a website update (src/utils/freshVersion.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { entryScript, newVersionAvailable } from '../src/utils/freshVersion.js';

const page = (n) => `<script type="module" crossorigin src="/assets/index-${n}.js"></script>`;
const site = (html, ok = true) => ({ fetchFn: async () => ({ ok, text: async () => html }) });

test('only a different served version counts', async () => {
  const mine = entryScript(page('B-YcSCId'));
  assert.equal(mine, '/assets/index-B-YcSCId.js');
  assert.equal(await newVersionAvailable(mine, site(page('Xnew_123'))), true);
  assert.equal(await newVersionAvailable(mine, site(page('B-YcSCId'))), false);
  assert.equal(await newVersionAvailable(mine, site('error page')), false);
  assert.equal(await newVersionAvailable(mine, site(page('Xnew_123'), false)), false);
  assert.equal(await newVersionAvailable(null, site(page('Xnew_123'))), false);
  assert.equal(await newVersionAvailable(mine, { fetchFn: async () => { throw new TypeError('offline'); } }), false);
});
