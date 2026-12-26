import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import * as XLSX from 'xlsx';

test('background workbook writer replaces a complete readable snapshot', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'caller-workbook-'));
  const file = path.join(dir, 'isolated.xlsx');
  const worker = new Worker(new URL('../src/workbookWriter.js', import.meta.url));
  t.after(async () => {
    await worker.terminate();
    await fs.unlink(file);
    await fs.rmdir(dir);
  });
  for (const Status of ['Calling', 'Completed']) {
    worker.postMessage({ rows: [{ Status }], columns: ['Status'], file });
    const [error] = await once(worker, 'message');
    assert.equal(error, null);
    const workbook = XLSX.read(await fs.readFile(file), { type: 'buffer' });
    assert.equal(workbook.Sheets.Clients.A2.v, Status);
  }
});
