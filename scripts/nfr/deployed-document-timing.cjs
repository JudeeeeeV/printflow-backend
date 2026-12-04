// NFR-PERF-03: a 20 MB document is checked and converted within 3 s on the
// deployed build.
//
//   STUDENT_TOKEN=<token> node scripts/nfr/deployed-document-timing.cjs \
//     https://<api> <folder with the 20mb-* files> [runs]
//
// Create the files with document-timing.cjs. Use a test student account: each
// upload becomes a draft, which is deleted again. No shop sees a draft.
//
// The API reports two times in its Server-Timing header, measured on the server
// after the whole upload has arrived, so your internet speed does not count:
//   convert  checking the file and converting it to the PDF that is printed
//   save     writing that PDF to storage, which is in another region
// The guide measures until the PDF is saved, so the result uses convert + save.
const { readFileSync, readdirSync } = require('node:fs');
const https = require('node:https');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');

const [api, folder, runsText] = process.argv.slice(2);
const token = process.env.STUDENT_TOKEN;
const RUNS = Number(runsText || 10);
const TARGET_MS = 3000;
// The upload endpoint allows 10 requests per minute.
const PAUSE_MS = 6500;
const TYPES = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
if (!api?.startsWith('https://') || !folder || !token) {
  console.error('Usage: STUDENT_TOKEN=<token> node scripts/nfr/deployed-document-timing.cjs https://<api> <folder> [runs]');
  process.exit(2);
}

function send(method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const request = https.request(new URL(path, api), {
      method, timeout: 300_000,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Length': body.length } : {}), ...headers },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let data; try { data = JSON.parse(text); } catch { data = text.slice(0, 200); }
        const part = (name) => Number(new RegExp(`${name};dur=(\d+)`).exec(response.headers['server-timing'] || '')?.[1] ?? NaN);
        resolve({ status: response.statusCode, data, convert: part('convert'), save: part('save') });
      });
    });
    request.on('timeout', () => request.destroy(new Error('timed out')));
    request.on('error', reject);
    request.end(body);
  });
}

function form(fields, name, type, bytes) {
  const boundary = `----printflow${randomUUID()}`;
  const parts = Object.entries(fields).map(([key, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`);
  return {
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body: Buffer.concat([Buffer.from(`${parts.join('')}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]),
  };
}

const percentile = (values, share) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * share) - 1];
const median = (values) => (percentile(values, 0.5) + [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]) / 2;

(async () => {
  const shops = await send('GET', '/shops');
  const shopId = shops.data?.[0]?.id;
  if (shops.status !== 200 || !shopId) throw new Error(`Could not read the shops: ${shops.status}`);
  console.log(`NFR-PERF-03 on the deployed build ${api}, ${new Date().toISOString()}, ${RUNS} runs per file\n`);
  let failed = false;
  for (const name of readdirSync(folder).filter((file) => /^20mb-/.test(file)).sort()) {
    const bytes = readFileSync(join(folder, name));
    const times = [];
    for (let run = 0; run < RUNS; run++) {
      const upload = form({ shopId, isDraft: 'true', paperSize: 'A4', printColorMode: 'COLOR', orderName: 'NFR-PERF-03 test', orientation: 'PORTRAIT', copies: '1' }, name, TYPES[name.split('.').pop()], bytes);
      const result = await send('POST', '/orders', { body: upload.body, headers: { ...upload.headers, 'Idempotency-Key': randomUUID() } });
      if (result.status !== 201 || !result.data.orderId) throw new Error(`${name}: ${result.status} ${JSON.stringify(result.data).slice(0, 300)}`);
      times.push(result);
      const removed = await send('DELETE', `/orders/${result.data.orderId}/draft`);
      if (removed.status !== 200) throw new Error(`Draft ${result.data.orderId} was not deleted: ${removed.status}. Delete it in My Drafts.`);
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }
    if (times.some((time) => Number.isNaN(time.convert + time.save))) throw new Error('The API did not report its processing time.');
    const total = times.map((time) => time.convert + time.save);
    const line = (name) => `${name.padEnd(8)} median ${median(times.map((time) => time[name]))} ms, runs: ${times.map((time) => time[name]).join(', ')}`;
    const middle = median(total);
    if (middle >= TARGET_MS) failed = true;
    console.log(`${middle < TARGET_MS ? 'PASS' : 'FAIL'}  ${name} (${(bytes.length / 1048576).toFixed(1)} MB): median ${middle} ms, max ${Math.max(...total)} ms\n      ${line('convert')}\n      ${line('save')}`);
  }
  console.log(`\nResult: ${failed ? 'FAILED' : 'PASSED'} (median under ${TARGET_MS} ms for every file type)`);
  process.exitCode = failed ? 1 : 0;
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
