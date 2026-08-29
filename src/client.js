return {
  inject: ['timer'],
  apply(ctx) {
    const slots = ctx.get('slots')
    if (slots === undefined) return
    slots.inject('conversation.session.header.utilities', () => slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: 'call-shrink',
        order: 10,
        label: '调用压缩',
      },
      function CallShrinkUtility(props) {
        const N = String.fromCharCode(10)
        const sessionId = (props && typeof props.sessionId === 'string') ? props.sessionId : null
        const [state, setState] = React.useState(null)
        const refresh = React.useCallback(() => {
          host.call('call-shrink:session-stats', { sessionId: sessionId }).then((p) => { setState(p) }, () => {})
        }, [sessionId])
        React.useEffect(() => {
          refresh()
          const dispose = ctx.interval(() => refresh(), 2500)
          return dispose
        }, [refresh])
        const toggle = () => {
          if (state === null) return
          host.call('call-shrink:set-enabled', { enabled: !state.global.enabled }).then((g) => {
            setState((prev) => (prev === null ? null : { session: prev.session, global: g }))
          }, () => {})
        }
        const reset = () => {
          host.call('call-shrink:reset').then((g) => {
            setState((prev) => (prev === null ? null : { session: { present: false, steps: 0, api: 0, apiSingle: 0, apiMerged: 0, cacheHit: 0, dedup: 0, merged: 0 }, global: g }))
          }, () => {})
        }
        if (state === null) {
          return React.createElement('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', opacity: 0.6 } }, '加载中…')
        }
        const g = state.global
        const gs = g.stats
        const daily = g.daily || { date: '', api: 0, budget: 500, over: false }
        const sess = state.session || { present: false, steps: 0, api: 0, apiSingle: 0, apiMerged: 0, cacheHit: 0, dedup: 0, merged: 0 }
        const green = 'var(--dsw-alias-state-success-primary)'
        const warn = 'var(--dsw-alias-state-warn-primary)'
        const err = 'var(--dsw-alias-state-error-primary)'
        const trackEnabled = 'var(--dsw-alias-brand-primary)'
        const trackDisabled = 'var(--dsw-alias-border-l2)'
        const apiText = typeof sess.api === 'number' ? String(sess.api) : '0'
        let mainLabel = '调用压缩 关'
        if (g.enabled) { mainLabel = '今日 ' + daily.api + '/' + daily.budget + (sessionId !== null ? ' · 本对话 ' + apiText + ' 次' : '') }
        const dotColor = !g.enabled ? trackDisabled : (daily.over ? err : (daily.api >= daily.budget * 0.8 ? warn : green))
        const savedSession = sess.steps - sess.api
        return React.createElement('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
          React.createElement('button', {
            onClick: toggle,
            title: '调用压缩' + N + '今日 API ' + daily.api + '/' + daily.budget + (daily.over ? '(已超限)' : '') + N + '本对话:请求 ' + sess.steps + ' · API ' + apiText + ' 次(单发 ' + sess.apiSingle + ' + 合并 ' + sess.apiMerged + ') · 省 ' + Math.round(savedSession * 10) / 10 + ' · 去重 ' + sess.dedup + ' · 缓存命中 ' + sess.cacheHit + ' · 参与合并 ' + sess.merged + N + N + '全局:请求 ' + gs.requests + ' · 上游 ' + gs.upstream + ' · 去重 ' + gs.dedup + ' · 缓存 ' + gs.cacheHit + ' · 批量 ' + gs.batches + '(' + gs.batched + ') · 回退 ' + gs.fallbacks + ' · 缓存条目 ' + g.cacheEntries + ' · 已恢复 ' + g.restored,
            style: {
              display: 'inline-flex', alignItems: 'center', gap: 7, height: 24, padding: '0 9px',
              border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6,
              background: 'var(--dsw-alias-bg-layer-1)', cursor: 'pointer', fontFamily: 'inherit',
            },
          },
            React.createElement('span', {
              style: { position: 'relative', width: 26, height: 14, borderRadius: 999, background: g.enabled ? trackEnabled : trackDisabled, transition: 'background 0.15s ease', flexShrink: 0 },
            },
              React.createElement('span', { style: { position: 'absolute', top: 2, left: g.enabled ? 13 : 2, width: 10, height: 10, borderRadius: 999, background: '#ffffff', transition: 'left 0.15s ease' } }),
            ),
            React.createElement('span', { style: { fontSize: 12, color: !g.enabled ? 'var(--dsw-alias-label-secondary)' : (daily.over ? err : 'var(--dsw-alias-label-primary)'), whiteSpace: 'nowrap' } }, mainLabel),
            React.createElement('span', { style: { width: 6, height: 6, borderRadius: 999, background: dotColor, flexShrink: 0 } }),
          ),
          React.createElement('button', {
            onClick: reset,
            title: '清空缓存并重置统计(含所有会话与今日计数)',
            style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6, background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', fontSize: 13, lineHeight: 1, fontFamily: 'inherit' },
          }, '↺'),
        )
      },
    ))
  },
}