/**
 * Test support: a plain `node:http` upstream in a process of its own, for the router's keep-alive spec
 * (upstreamKeepAlive.spec.ts). CFS answers on Node's http server (Express under Nest), so this is the same connection
 * handling CFS has, without the app. It runs in a separate process so its event loop can be held busy while the
 * router's process carries on, as a CFS process busy with a mutation is.
 *
 * argv[2]: the server's keepAliveTimeout in ms. Prints its port on stdout once listening.
 *
 * - `POST /factory/query` (or any other path): reads the body, answers JSON.
 * - `GET /__connections`: how many connections have carried a non-control request.
 * - `GET /__stall?ms=N`: answers, then holds the event loop busy for N ms.
 * - `GET /__slow?ms=N`: answers after N ms, without blocking.
 */
import { createServer } from 'node:http';

const keepAliveTimeout = Number(process.argv[2]);
const served = new Set();

const server = createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://upstream');
  const ms = Number(searchParams.get('ms') ?? 0);
  const answer = (body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (pathname === '/__connections') return answer({ connections: served.size });
  if (pathname === '/__stall') {
    res.on('finish', () => {
      const until = Date.now() + ms;
      while (Date.now() < until);
    });
    return answer({ stalled: ms });
  }
  served.add(req.socket);
  if (pathname === '/__slow') return void setTimeout(() => answer({ slow: ms }), ms);
  let length = 0;
  req.on('data', (chunk) => (length += chunk.length));
  req.on('end', () => answer({ received: length }));
});
server.keepAliveTimeout = keepAliveTimeout;
server.listen(0, '127.0.0.1', () => process.stdout.write(`${server.address().port}\n`));
