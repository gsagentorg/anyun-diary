/** Response cache headers: HTML hook defaults and /api/live no-store. Run with vite-node. */
import assert from 'node:assert/strict';
import { handle } from '../src/hooks.server.ts';
import { GET as getLive } from '../src/routes/api/live/+server.ts';

let checks = 0;
const ok = (value, message) => { assert.ok(value, message); checks++; };
const eq = (actual, expected, message) => { assert.deepEqual(actual, expected, message); checks++; };
const htmlCache = 'public, max-age=0, must-revalidate';
const runHandle = async (response) => {
  const event = { request: new Request('https://fixture.invalid/') };
  const result = await handle({ event, resolve: async () => response });
  return result;
};

// Plain SSR HTML from adapter-node gains the revalidation header and keeps body/status.
const htmlResponse = await runHandle(new Response('<h1>fixture</h1>', {
  status: 200,
  headers: { 'content-type': 'text/html; charset=utf-8', etag: '"fixture"' },
}));
eq(htmlResponse.status, 200, 'html status preserved');
eq(htmlResponse.headers.get('cache-control'), htmlCache, 'html default cache-control added');
eq(htmlResponse.headers.get('etag'), '"fixture"', 'html etag preserved');
eq(await htmlResponse.text(), '<h1>fixture</h1>', 'html body preserved');
ok(htmlResponse.headers.get('content-type').includes('text/html'), 'html content-type preserved');

// Existing cache policies are never overwritten.
for (const existing of ['no-store', 'public, max-age=60', 'private, no-cache']) {
  const response = await runHandle(new Response('<p>fixture</p>', {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': existing },
  }));
  eq(response.headers.get('cache-control'), existing, 'existing html cache-control preserved: ' + existing);
}

// Error HTML pages also get the default when they have no policy.
const missingPage = await runHandle(new Response('<h1>not found</h1>', {
  status: 404,
  headers: { 'content-type': 'text/html' },
}));
eq(missingPage.headers.get('cache-control'), htmlCache, 'html 404 default cache-control added');
eq(missingPage.status, 404, 'html 404 status preserved');

// JSON/API and static asset responses are left alone.
for (const [contentType, cacheControl] of [
  ['application/json; charset=utf-8', null],
  ['text/javascript', 'public, max-age=31536000, immutable'],
  ['application/json; charset=utf-8', 'no-store'],
]) {
  const headers = { 'content-type': contentType };
  if (cacheControl) headers['cache-control'] = cacheControl;
  const response = await runHandle(new Response('{}', { headers }));
  eq(response.headers.get('cache-control'), cacheControl, 'non-html cache-control unchanged: ' + contentType);
}

// /api/live serves cached server-side data and must not be stored by browsers/CDNs.
const live = await getLive({});
eq(live.status, 200, 'api live status');
ok(live.headers.get('content-type').includes('application/json'), 'api live json content-type');
eq(live.headers.get('cache-control'), 'no-store', 'api live cache-control no-store');
const liveBody = await live.json();
ok('checkedAt' in liveBody, 'api live payload shape');

console.log('response-cache-headers: ' + checks + ' checks passed');
