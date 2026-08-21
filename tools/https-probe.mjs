/**
 * One HTTPS request, with full certificate verification, reported as JSON.
 *
 *   node tools/https-probe.mjs --host links.example.test --connect 127.0.0.1 \
 *                              --port 8443 --path /abc --ca deploy/pebble/root.pem
 *
 * ## Why this exists rather than a curl invocation
 *
 * `curl` on Windows is built against Schannel, which refuses any chain whose revocation
 * status it cannot determine. Pebble issues with no OCSP responder and no CRL, so a
 * perfectly valid chain fails with `schannel: the revocation status is unknown` — a message
 * about Windows, not about the certificate. Working around it with
 * `--ssl-revoke-best-effort` weakens the very check the test exists to make.
 *
 * Node verifies the chain against the CA it is given, checks the hostname against the SAN,
 * and does not require revocation information. It is also the same TLS stack the service
 * itself uses, so a pass here means something about this deployment rather than about the
 * client that happened to be installed.
 *
 * `--connect` separates *where to connect* from *what name to verify*: the address is
 * 127.0.0.1, while SNI and the Host header carry the real hostname. That is what makes it
 * possible to test a domain nobody owns without touching the hosts file.
 *
 * Omitting `--ca` is a meaningful test on its own: it must fail, and the e2e run asserts
 * that it does. Without that inverse check, a passing verification proves nothing.
 */
import { readFileSync } from 'node:fs';
import { request } from 'node:https';

const args = process.argv.slice(2);
const value = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};

const host = value('host');
const connect = value('connect', '127.0.0.1');
const port = Number(value('port', '8443'));
const path = value('path', '/');
const ca = value('ca');

if (host === undefined) {
  process.stderr.write('--host is required\n');
  process.exit(2);
}

const options = {
  host: connect,
  port,
  path,
  method: 'GET',
  // The name TLS verifies against, and the name SNI offers. Distinct from `host` above,
  // which is only where the socket goes.
  servername: host,
  headers: { host },
  // Never follow the redirect: the destination is somebody else's server.
  ...(ca === undefined ? {} : { ca: readFileSync(ca) }),
};

const report = (payload) => {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(payload.ok === true ? 0 : 1);
};

const req = request(options, (res) => {
  const peer = res.socket.getPeerCertificate?.() ?? {};

  report({
    ok: true,
    status: res.statusCode,
    location: res.headers.location ?? null,
    subject: peer.subject?.CN ?? null,
    issuer: peer.issuer?.CN ?? null,
    validTo: peer.valid_to ?? null,
  });

  res.resume();
});

req.on('error', (error) => {
  report({ ok: false, error: error.message, code: error.code ?? null });
});

req.setTimeout(20_000, () => {
  req.destroy();
  report({ ok: false, error: 'timed out' });
});

req.end();
