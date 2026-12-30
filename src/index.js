// Cloudflare Worker entrypoint (ESM, 0 dependencies)

import { applySecurityHeaders } from './security.js';
import { getSettings, releaseExpiredOrders } from './storage.js';
import { ensureBootstrapAdmin, getNow, handleApiRequest } from './api.js';
import { renderAppHtml } from './ui.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith('/api/')) {
      return handleApiRequest(request, env, ctx);
    }

    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    let settings = {};
    if (env?.DB) {
      await ensureBootstrapAdmin(env.DB, env, getNow(env));
      settings = await getSettings(env.DB, env);
    }

    const html = renderAppHtml(settings, env);
    const headers = new Headers({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    applySecurityHeaders(headers, { isHtml: true });
    return new Response(method === 'HEAD' ? null : html, { status: 200, headers });
  },

  async scheduled(event, env, ctx) {
    if (env?.DB) {
      const work = releaseExpiredOrders(env.DB, getNow(env));
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(work);
      } else {
        await work;
      }
    }
  },
};
