import type { Handle } from '@sveltejs/kit';

// adapter-node does not add Vercel-style HTML cache headers. Keep pages
// revalidatable (ETag / 304 still applies) without touching responses that
// already declare their own cache policy.
const HTML_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

export const handle: Handle = async ({ event, resolve }) => {
  const response = await resolve(event);
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.startsWith('text/html') && !response.headers.has('cache-control')) {
    const headers = new Headers(response.headers);
    headers.set('cache-control', HTML_CACHE_CONTROL);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  return response;
};
