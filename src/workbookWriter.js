import { parentPort } from 'node:worker_threads';
import fs from 'node:fs';
import * as XLSX from 'xlsx';

parentPort.on('message', ({ rows, columns, file }) => {
  const temp = file + '.' + process.pid + '.tmp.xlsx';
  try {
    const sheet = XLSX.utils.json_to_sheet(rows, { header: columns });
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, 'Clients');
    XLSX.writeFile(workbook, temp);
    fs.renameSync(temp, file);
    parentPort.postMessage(null);
  } catch (error) {
    parentPort.postMessage(error.message);
  }
});
