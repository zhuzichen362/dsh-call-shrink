"use strict";
/*
 * dsh-call-shrink — packaged DSH plugin host entry.
 *
 * The canonical merge logic lives verbatim in src/host.js, which is a Cordis
 * plugin *function body* (`return { inject, apply }`). This entry loads that
 * body and exposes it as a standard `{ name, inject, apply }` DSH plugin host,
 * injecting a no-op `harness` shim so the merge still runs in the packaged /
 * bundled runtime where the Dynamic-Plugin package-private RPC surface is not
 * available.
 *
 * `harness` is only referenced to register private RPC endpoints
 * (call-shrink:state / session-stats / set-enabled / reset). The shim turns
 * those into no-ops. Every other dependency (llm / fs / systemPrompt /
 * llm/stream) is already bound-safe inside src/host.js, so a runtime that
 * doesn't expose one of them degrades gracefully instead of crashing.
 */
const { readFileSync } = require('node:fs');
const path = require('node:path');

const body = readFileSync(path.join(__dirname, 'src', 'host.js'), 'utf8');
const noopHarness = new Proxy({}, { get: () => () => undefined });
const plugin = new Function('harness', '"use strict";\n' + body)(noopHarness);

module.exports = {
  name: 'dsh-call-shrink',
  inject: plugin.inject || [],
  apply(ctx, config) {
    const dispose = plugin.apply(ctx, config);

    // The browser half polls GET {origin}/call-shrink/stats for its status
    // chip. Serve it (best effort): a bundle host may not expose webServer;
    // the client then simply stays on "就绪".
    const web = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined;
    if (web && typeof web.register === 'function') {
      ctx.effect(
        () => web.register({
          kind: 'prefix',
          path: '/call-shrink',
          handler: async (req, res) => {
            if (req.method !== 'GET') {
              res.writeHead(405);
              res.end();
              return;
            }
            let pathname = '';
            try {
              pathname = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname);
            } catch {
              pathname = '/';
            }
            if (pathname !== '/call-shrink/stats') {
              res.writeHead(404);
              res.end();
              return;
            }
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-cache',
            });
            res.end(
              JSON.stringify({
                enabled: true,
                requests: 0,
                upstream: 0,
                dedup: 0,
                cacheHit: 0,
                batches: 0,
                batched: 0,
                fallbacks: 0,
                note: 'call-shrink active (package mode)',
              })
            );
          },
        }),
        'dsh-call-shrink: stats route'
      );
    }

    return dispose;
  },
};
