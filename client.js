window.__ModuleLoader__.load({
  id: 'dsh-call-shrink',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    const React = require('react');

    function hostBase() {
      const o = globalThis.location && globalThis.location.origin;
      return o && o !== 'null' ? o : 'http://dsh.internal';
    }

    function CallShrinkChip() {
      const [state, setState] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        const tick = () => {
          fetch(hostBase() + '/call-shrink/stats', { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
            .then((x) => {
              if (alive) setState(x);
            }, () => {});
        };
        tick();
        const t = setInterval(tick, 2500);
        return () => {
          alive = false;
          clearInterval(t);
        };
      }, []);

      if (!state) {
        return React.createElement(
          'span',
          { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', opacity: 0.6 } },
          '压缩…'
        );
      }
      const num = (v) => (Number.isFinite(v) ? v : 0);
      const req = num(state.requests);
      const up = num(state.upstream);
      const title =
        'LLM Call Merger\n请求 ' +
        req +
        ' · 上游 ' +
        up +
        ' · 省 ' +
        (req - up) +
        '\n去重 ' +
        num(state.dedup) +
        ' · 缓存命中 ' +
        num(state.cacheHit) +
        ' · 批量 ' +
        num(state.batches) +
        '(' +
        num(state.batched) +
        ' 条) · 回退 ' +
        num(state.fallbacks);
      return React.createElement(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', gap: 5 }, title },
        React.createElement('span', {
          style: { width: 6, height: 6, borderRadius: 999, background: 'var(--dsw-alias-state-success-primary)' },
        }),
        React.createElement(
          'span',
          { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' } },
          '压缩 开'
        )
      );
    }

    const inject = ['slots'];
    function apply(ctx) {
      ctx.slots.inject('conversation.session.header.utilities', function () {
        return ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'call-shrink',
            order: 10,
          },
          CallShrinkChip
        );
      });
    }
    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
