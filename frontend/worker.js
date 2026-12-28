const API_ORIGIN = 'https://api.verginjose.cloud';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const target = new URL(url.pathname + url.search, API_ORIGIN);
      const headers = new Headers(request.headers);
      headers.set('Host', target.host);
      const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
      return fetch(new Request(target, {
        method: request.method,
        headers,
        body: hasBody ? request.body : null,
        redirect: 'manual',
      }));
    }
    return env.ASSETS.fetch(request);
  },
};
