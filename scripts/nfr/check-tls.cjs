// NFR-SEC-04: the deployed hosts must refuse TLS 1.0/1.1, accept TLS 1.2 and
// 1.3, redirect http to https, and serve WebSockets over the same TLS endpoint.
// Usage: node scripts/nfr/check-tls.cjs <api-host> <portal-host> <admin-host>
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');
const { randomBytes } = require('node:crypto');

const [api, ...portals] = process.argv.slice(2);
if (!api) {
  console.error('Usage: node scripts/nfr/check-tls.cjs <api-host> [portal-host ...]');
  process.exit(2);
}

function handshake(host, version, port = 443) {
  return new Promise((resolve) => {
    const socket = tls.connect({
      host,
      port,
      servername: host,
      minVersion: version,
      maxVersion: version,
      // Without this, modern OpenSSL refuses old TLS itself and every server
      // would look secure.
      ciphers: 'ALL:@SECLEVEL=0',
      timeout: 20_000,
    });
    const done = (result) => { socket.destroy(); resolve(result); };
    socket.once('secureConnect', () => done({ accepted: true, detail: `${socket.getProtocol()} ${socket.getCipher().name}` }));
    // Only a TLS alert from the server proves a refusal; a timeout proves nothing.
    socket.once('error', (error) => done({ accepted: false, refused: /ALERT/i.test(`${error.code} ${error.message}`), detail: error.code || error.message }));
    socket.once('timeout', () => done({ accepted: false, refused: false, detail: 'timeout' }));
  });
}

function redirect(host) {
  return new Promise((resolve) => {
    http.get({ host, path: '/', timeout: 60_000 }, (response) => {
      response.resume();
      resolve({ status: response.statusCode, location: response.headers.location || '' });
    }).on('error', (error) => resolve({ status: 0, location: error.message }));
  });
}

function webSocket(host) {
  return new Promise((resolve) => {
    const request = https.get({
      host,
      path: '/socket.io/?EIO=4&transport=websocket',
      minVersion: 'TLSv1.2',
      timeout: 60_000,
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    });
    request.on('upgrade', (response, socket) => { const protocol = socket.getProtocol(); socket.destroy(); resolve({ ok: response.statusCode === 101, detail: `101 over ${protocol}` }); });
    request.on('response', (response) => { response.resume(); resolve({ ok: false, detail: `HTTP ${response.statusCode}` }); });
    request.on('error', (error) => resolve({ ok: false, detail: error.message }));
  });
}

(async () => {
  let failed = false;
  const report = (ok, text) => { if (!ok) failed = true; console.log(`${ok ? 'PASS' : 'FAIL'}  ${text}`); };
  console.log(`NFR-SEC-04 TLS check, ${new Date().toISOString()}, Node ${process.version}, OpenSSL ${process.versions.openssl}\n`);

  console.log('Control: this client can speak old TLS to a server that allows it');
  for (const [version, host, port] of [['TLSv1', 'tls-v1-0.badssl.com', 1010], ['TLSv1.1', 'tls-v1-1.badssl.com', 1011]]) {
    const result = await handshake(host, version, port);
    report(result.accepted, `${version} to ${host}: ${result.detail}`);
  }
  for (const host of [api, ...portals]) {
    console.log(`\n${host}`);
    for (const version of ['TLSv1', 'TLSv1.1']) {
      const result = await handshake(host, version);
      report(!result.accepted && result.refused, `${version} refused by the server: ${result.detail}`);
    }
    for (const version of ['TLSv1.2', 'TLSv1.3']) {
      const result = await handshake(host, version);
      report(result.accepted, `${version} accepted: ${result.detail}`);
    }
    const { status, location } = await redirect(host);
    report([301, 308].includes(status) && location.startsWith(`https://${host}`), `http redirects to https: ${status} ${location}`);
  }
  const socket = await webSocket(api);
  console.log(`\nWebSocket on ${api}`);
  report(socket.ok, `wss upgrade: ${socket.detail}`);
  console.log(`\nResult: ${failed ? 'FAILED' : 'PASSED'}`);
  process.exitCode = failed ? 1 : 0;
})();
