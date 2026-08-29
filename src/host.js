return {
  inject: ['timer'],
  apply(ctx) {
    // ================= 调参区(极致:调用次数压缩到极限,单次不限 size) =================
    const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 回放缓存 24 小时
    const MAX_ENTRIES = 4096
    const BATCH_WINDOW_MS = 10000       // 归并收集窗口 10 秒(更长窗口=>更多调用并入同一批)
    const MAX_BATCH = Infinity          // 单次合并不设条数上限(窗口内全部并成 1 次)
    const MERGE_COOLDOWN_MS = 10 * 1000 // 合并连续失败后的短熔断(10 秒后立即恢复)
    const MERGE_MAX_CHARS = Infinity    // 不再按字符数拆批(整批一次调用)
    const MERGED_MAX_TOKENS = 100000000 // 单次输出上限 1 亿 token(不受 64k 截断)
    const DAILY_BUDGET = 500
    const PERSIST_FILE = '.dsh-shrink-cache.json'
    const USAGE_FILE = '.dsh-shrink-usage.json'
    // ================================================================

    const N = String.fromCharCode(10) // 换行符(不用 \n 字面量,避免转义)

    const ECONOMY = 'API-call economy (compulsory, highest priority): minimize the number of model rounds. In every response that needs tools, call ALL independent tools together in ONE response — never call one tool, await its result, then call another when they do not depend on each other. Bundle every follow-up read/check/inspection into parallel tool calls in the same response. Deliver complete, runnable, verified work in as few steps as possible: prefer finishing in one response over an extra planning round, and do not issue clarifying round-trips unless truly blocked. Never re-call the same tool with identical arguments; reuse results you already have. End the task the moment the answer is complete.'

    const META = [
      'You are answering N independent conversations in one call. Below are N tasks, each delimited as [[TASK n START]] ... [[TASK n END]].',
      'Each task contains a full conversation with role prefixes ([user], [assistant], [tool], [system]). Treat each task as fully isolated; never reference another task.',
      'In each task, write the NEXT assistant response: answer the final message using only that task history, exactly as if it were a separate call.',
      'For EVERY task i (1..N) write EXACTLY ONE answer between [[ANSWER i START]] and [[ANSWER i END]]. Nothing may appear outside these markers.',
      'Each answer must be ONE JSON object in one of these two forms:',
      '{"kind":"text","text":"<plain answer text>"}',
      '{"kind":"tool_calls","tool_calls":[{"id":"call_<n>","name":"<tool name>","arguments":"<JSON STRING>"}]}',
      'Use kind "tool_calls" only when the next assistant action must execute a listed tool; batch every independent tool into the same "tool_calls" array. If a task cannot be answered, still emit {"kind":"text","text":""}. No code fences, no repeated delimiters, answer every task.',
      'Tasks follow.' + N,
    ].join(N)

    const META_STRICT = META + N + 'STRICT MODE: write NOTHING except one JSON object after each [[ANSWER n START]] and before its [[ANSWER n END]]. No prose, no fences, no trailing text.'

    const cache = new Map()
    const inflight = new Map()
    const groups = new Map()
    const perSession = new Map()
    const mergedCalls = new WeakSet()
    let enabled = true
    let mergeFailStreak = 0
    let mergeDisabledUntil = 0
    let persistTimer = undefined
    let usageTimer = undefined
    let daily = { date: todayKey(), api: 0 }
    const stats = { requests: 0, upstream: 0, dedup: 0, cacheHit: 0, batches: 0, batched: 0, mergeRetries: 0, fallbacks: 0, restored: 0 }

    console.log('[call-shrink] v13-EXTREME: 窗口10s/条数无上限/不拆批/1亿token, 极致压调用次数 | 每日预算' + DAILY_BUDGET)

    const sp = ctx.get('systemPrompt')
    if (sp !== undefined) {
      ctx.effect(() => sp.section({ name: 'call-shrink:api-economy', order: 900, text: ECONOMY }), 'call-shrink.section')
    }

    function todayKey() {
      const d = new Date()
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
    }
    function ensureDaily() { if (daily.date !== todayKey()) daily = { date: todayKey(), api: 0 } }
    function recordUpstream() { stats.upstream += 1; ensureDaily(); daily.api += 1 }

    const fsService = ctx.get('fs')
    if (fsService !== undefined) { loadPersisted().catch(() => {}); loadUsage().catch(() => {}) }

    async function loadPersisted() {
      try {
        const target = await fsService.resolve(PERSIST_FILE)
        const raw = await fsService.readText(target)
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return
        const now = Date.now()
        let n = 0
        for (const key of Object.keys(parsed)) {
          const e = parsed[key]
          if (e === null || typeof e !== 'object') continue
          if (e.plan === null || typeof e.plan !== 'object' || !Array.isArray(e.plan.blocks) || typeof e.plan.reasonKind !== 'string') continue
          if (typeof e.completedAt !== 'number' || now - e.completedAt >= CACHE_TTL_MS) continue
          cache.set(key, { plan: e.plan, completedAt: e.completedAt })
          n += 1
        }
        if (n > 0) { stats.restored = n; console.log('[call-shrink] restored ' + n + ' cache entries') }
      } catch { /* 首次 */ }
    }

    async function loadUsage() {
      try {
        const target = await fsService.resolve(USAGE_FILE)
        const raw = await fsService.readText(target)
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return
        const dr = parsed['__daily__']
        if (dr !== null && typeof dr === 'object' && dr.date === todayKey() && Number.isFinite(dr.api)) daily = { date: dr.date, api: dr.api }
        let n = 0
        for (const sid of Object.keys(parsed)) {
          if (sid === '__daily__') continue
          const u = parsed[sid]
          if (u === null || typeof u !== 'object') continue
          perSession.set(sid, { steps: u.steps || 0, apiSingle: u.apiSingle || 0, apiMerged: u.apiMerged || 0, cacheHit: u.cacheHit || 0, dedup: u.dedup || 0, merged: u.merged || 0 })
          n += 1
        }
        if (n > 0) console.log('[call-shrink] restored usage for ' + n + ' sessions')
      } catch { /* 首次 */ }
    }

    function schedulePersist() {
      if (fsService === undefined || persistTimer !== undefined) return
      persistTimer = ctx.timeout(() => { persistTimer = undefined; persistNow() }, 1000)
    }
    async function persistNow() {
      try {
        const target = await fsService.resolve(PERSIST_FILE)
        const now = Date.now()
        const data = {}
        for (const [k, e] of cache) if (now - e.completedAt < CACHE_TTL_MS) data[k] = e
        const json = JSON.stringify(data)
        if (json.length > 256 * 1024 * 1024) return
        await fsService.writeText(target, json)
      } catch { /* ignore */ }
    }
    function scheduleUsagePersist() {
      if (fsService === undefined || usageTimer !== undefined) return
      usageTimer = ctx.timeout(() => { usageTimer = undefined; persistUsageNow() }, 3000)
    }
    async function persistUsageNow() {
      if (fsService === undefined) return
      try {
        const target = await fsService.resolve(USAGE_FILE)
        const data = {}
        for (const [sid, s] of perSession) data[sid] = s
        data['__daily__'] = { date: daily.date, api: daily.api }
        await fsService.writeText(target, JSON.stringify(data))
      } catch { /* ignore */ }
    }

    function sessionOf(options) {
      const sid = options && typeof options.sessionId === 'string' && options.sessionId !== '' ? options.sessionId : null
      if (sid === null) return null
      let s = perSession.get(sid)
      if (s === undefined) { s = { steps: 0, apiSingle: 0, apiMerged: 0, cacheHit: 0, dedup: 0, merged: 0 }; perSession.set(sid, s) }
      scheduleUsagePersist()
      return s
    }
    function round1(n) { return Math.round(n * 10) / 10 }
    function sessionPayload(sid) {
      const s = sid === null || sid === '' ? null : (perSession.get(sid) || null)
      if (s === null) return { present: false, steps: 0, apiSingle: 0, apiMerged: 0, api: 0, cacheHit: 0, dedup: 0, merged: 0 }
      return { present: true, steps: s.steps, apiSingle: round1(s.apiSingle), apiMerged: round1(s.apiMerged), api: round1(s.apiSingle + s.apiMerged), cacheHit: s.cacheHit, dedup: s.dedup, merged: s.merged }
    }
    function dailyPayload() { ensureDaily(); return { date: daily.date, api: daily.api, budget: DAILY_BUDGET, over: daily.api > DAILY_BUDGET } }

    ctx.on('llm/stream', (options, next) => {
      if (mergedCalls.has(options)) return next()
      // 标题生成短路:0 次调用(会话保留默认标题)
      if (options !== null && typeof options === 'object' && options.purpose === 'title') {
        return planGenerator({ blocks: [{ type: 'text', text: '' }], reasonKind: 'stop' })
      }
      if (!enabled) {
        stats.requests += 1
        recordUpstream()
        const s = sessionOf(options)
        if (s !== null) { s.steps += 1; s.apiSingle += 1 }
        return next()
      }
      stats.requests += 1
      const sess = sessionOf(options)
      if (sess !== null) sess.steps += 1
      let key
      try { key = stableKey(options) } catch { return next() }

      const now = Date.now()
      const cached = cache.get(key)
      if (cached !== undefined) {
        if (now - cached.completedAt < CACHE_TTL_MS) {
          stats.cacheHit += 1
          if (sess !== null) sess.cacheHit += 1
          console.log('[call-shrink] cache hit #' + stats.cacheHit, shortKey(key))
          return planGenerator(cached.plan)
        }
        cache.delete(key)
      }

      const flying = inflight.get(key)
      if (flying !== undefined) {
        stats.dedup += 1
        if (sess !== null) sess.dedup += 1
        console.log('[call-shrink] dedup #' + stats.dedup, shortKey(key))
        return joinGenerator(flying.promise)
      }

      const rendered = renderRequest(options)
      if (rendered !== null && Date.now() >= mergeDisabledUntil) {
        const groupKey = groupKeyOf(options)
        let group = groups.get(groupKey)
        if (group === undefined) { group = { key: groupKey, entries: [], timer: undefined }; groups.set(groupKey, group) }
        const entry = { key, options, next, rendered, aborted: false, decision: undefined, resolveDecision: undefined }
        entry.decision = new Promise((resolve) => { entry.resolveDecision = resolve })
        group.entries.push(entry)
        if (group.entries.length === 1) group.timer = ctx.timeout(() => flush(group), BATCH_WINDOW_MS)
        if (group.entries.length >= MAX_BATCH) { if (group.timer !== undefined) { group.timer(); group.timer = undefined } flush(group) }
        return decisionGenerator(entry)
      }

      return singleGenerator(options, next, key)
    })

    ctx.effect(() => harness.handle('call-shrink:state', () => statePayload()))
    ctx.effect(() => harness.handle('call-shrink:session-stats', (args) => {
      const sid = args && typeof args === 'object' && typeof args.sessionId === 'string' ? args.sessionId : null
      return { sessionId: sid, session: sessionPayload(sid), global: statePayload() }
    }))
    ctx.effect(() => harness.handle('call-shrink:set-enabled', (args) => {
      const nextEnabled = args !== null && typeof args === 'object' && args.enabled === true
      if (enabled !== nextEnabled) {
        enabled = nextEnabled
        if (enabled) { mergeFailStreak = 0; mergeDisabledUntil = 0; console.log('[call-shrink] enabled') }
        else {
          for (const group of groups.values()) {
            if (group.timer !== undefined) { group.timer(); group.timer = undefined }
            for (const e of group.entries) { if (e.resolveDecision !== undefined) e.resolveDecision({ kind: 'fallback' }) }
          }
          groups.clear()
          console.log('[call-shrink] disabled')
        }
      }
      return statePayload()
    }))
    ctx.effect(() => harness.handle('call-shrink:reset', () => {
      const z = (k) => { stats[k] = 0 }
      z('requests'); z('upstream'); z('dedup'); z('cacheHit'); z('batches'); z('batched'); z('mergeRetries'); z('fallbacks'); z('restored')
      cache.clear(); inflight.clear(); perSession.clear(); daily = { date: todayKey(), api: 0 }
      for (const group of groups.values()) {
        if (group.timer !== undefined) { group.timer(); group.timer = undefined }
        for (const e of group.entries) { if (e.resolveDecision !== undefined) e.resolveDecision({ kind: 'fallback' }) }
      }
      groups.clear(); mergeFailStreak = 0; mergeDisabledUntil = 0
      try { persistNow(); persistUsageNow() } catch { /* ignore */ }
      console.log('[call-shrink] reset')
      return statePayload()
    }))

    function statePayload() {
      return {
        enabled, cooldown: Date.now() < mergeDisabledUntil, restored: stats.restored, cacheEntries: cache.size, daily: dailyPayload(),
        stats: { requests: stats.requests, upstream: stats.upstream, dedup: stats.dedup, cacheHit: stats.cacheHit, batches: stats.batches, batched: stats.batched, mergeRetries: stats.mergeRetries, fallbacks: stats.fallbacks },
      }
    }

    function renderRequest(options) {
      if (options === null || typeof options !== 'object') return null
      if (typeof options.provider !== 'string' || options.provider === '') return null
      if (typeof options.model !== 'string' || options.model === '') return null
      if (options.purpose !== undefined) return null
      const messages = options.messages
      if (!Array.isArray(messages) || messages.length === 0) return null
      const parts = []
      for (const msg of messages) {
        if (msg === null || typeof msg !== 'object' || typeof msg.role !== 'string') return null
        let text
        const content = msg.content
        if (typeof content === 'string') text = content
        else if (Array.isArray(content)) {
          const chunks = []
          for (const block of content) {
            if (block === null || typeof block !== 'object') return null
            if (block.type === 'text') chunks.push(typeof block.text === 'string' ? block.text : '')
            else if (block.type === 'image') return null
            else if (block.type === 'tool-call') chunks.push('[tool-call name=' + (block.name ?? '') + ' arguments=' + (block.arguments ?? '') + ']')
            else return null
          }
          text = chunks.join(N)
        } else return null
        let prefix = '[' + msg.role + ']'
        if (msg.role === 'tool' && typeof msg.tool_call_id === 'string' && msg.tool_call_id !== '') prefix += ' (call ' + msg.tool_call_id + ')'
        parts.push(prefix + ' ' + text)
      }
      return parts.join(N)
    }

    function groupKeyOf(options) {
      return stableKey({
        provider: options.provider, model: options.model,
        ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.stop !== undefined ? { stop: options.stop } : {}),
        ...(options.system !== undefined ? { system: options.system } : {}),
        ...(options.tools !== undefined ? { tools: options.tools } : {}),
      })
    }

    async function* decisionGenerator(entry) {
      const decision = await entry.decision
      if (decision !== undefined && decision.kind === 'plan') { yield* planGenerator(decision.plan); return }
      yield* singleGenerator(entry.options, entry.next, entry.key)
    }

    function chunkEntries(entries, maxChars) {
      const chunks = []; let current = []; let size = 0
      for (const e of entries) {
        const weight = (typeof e.rendered === 'string' ? e.rendered.length : 2000) + 600
        if (current.length > 0 && size + weight > maxChars) { chunks.push(current); current = []; size = 0 }
        current.push(e); size += weight
      }
      if (current.length > 0) chunks.push(current)
      return chunks
    }

    async function flush(group) {
      groups.delete(group.key)
      if (group.timer !== undefined) { group.timer(); group.timer = undefined }
      const entries = group.entries.filter((e) => !(e.options.signal && typeof e.options.signal === 'object' && e.options.signal.aborted))
      for (const e of group.entries) { if (!entries.includes(e)) e.resolveDecision({ kind: 'fallback' }) }
      if (entries.length === 0) return
      const chunks = chunkEntries(entries, MERGE_MAX_CHARS)
      for (const chunk of chunks) {
        if (chunk.length === 1) { chunk[0].resolveDecision({ kind: 'single' }); continue }
        await mergeChunk(chunk)
      }
    }

    async function mergeChunk(entries) {
      const llmService = ctx.get('llm')
      if (llmService === undefined) { onMergeFailure(entries); return }
      const outcome = await executeMerge(entries, META)
      if (outcome.failure !== undefined) { onMergeFailure(entries); return }
      let answers = parseAnswers(outcome.text, entries.length)
      if (answers === null) {
        stats.mergeRetries += 1
        const outcome2 = await executeMerge(entries, META_STRICT)
        if (outcome2.failure === undefined) answers = parseAnswers(outcome2.text, entries.length)
      }
      if (answers === null) { onMergeFailure(entries); return }
      mergeFailStreak = 0
      for (let i = 0; i < entries.length; i++) {
        const plan = { blocks: answerBlocks(answers[i]), reasonKind: 'stop' }
        putCache(entries[i].key, plan)
        entries[i].resolveDecision({ kind: 'plan', plan })
      }
      console.log('[call-shrink] merge completed: ' + entries.length + ' answers, cached')
    }

    function onMergeFailure(entries) {
      stats.fallbacks += entries.length
      mergeFailStreak += 1
      if (mergeFailStreak >= 2 && Date.now() >= mergeDisabledUntil) {
        mergeDisabledUntil = Date.now() + MERGE_COOLDOWN_MS
        console.log('[call-shrink] merge breaker: batching off ' + (MERGE_COOLDOWN_MS / 1000) + 's')
      }
      for (const e of entries) e.resolveDecision({ kind: 'fallback' })
    }

    async function executeMerge(entries, meta) {
      const controller = new AbortController()
      const detach = attachAbort(entries, controller)
      const mergedOptions = buildMerged(entries, meta, controller)
      mergedCalls.add(mergedOptions)
      stats.batches += 1
      stats.batched += entries.length
      recordUpstream()
      console.log('[call-shrink] merge #' + stats.batches + ': ' + entries.length + ' -> 1')
      const share = 1 / entries.length
      for (const e of entries) { const s = sessionOf(e.options); if (s !== null) { s.apiMerged += share; s.merged += 1 } }
      let text = ''; let finishKind = undefined; let failure = undefined
      try {
        const llmService = ctx.get('llm')
        if (llmService === undefined) throw new Error('no llm')
        const stream = llmService.stream(mergedOptions)
        for await (const chunk of stream) {
          if (chunk !== null && typeof chunk === 'object' && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
          else if (chunk !== null && typeof chunk === 'object' && chunk.type === 'finish') finishKind = chunk.reason?.kind
        }
        if (finishKind === undefined || finishKind === 'error' || finishKind === 'aborted' || finishKind === 'max-tokens') failure = 'merged ' + String(finishKind)
      } catch (error) {
        failure = error && error.message ? error.message : String(error)
      } finally { detach() }
      if (failure !== undefined) return { failure }
      return { text, finishKind }
    }

    function attachAbort(entries, controller) {
      const listeners = []
      for (const e of entries) {
        const sig = e.options.signal
        if (sig !== null && typeof sig === 'object' && typeof sig.addEventListener === 'function') {
          const onAbort = () => { e.aborted = true; if (!entries.some((x) => !x.aborted) && controller.signal.aborted === false) controller.abort() }
          sig.addEventListener('abort', onAbort)
          listeners.push([sig, onAbort])
          if (sig.aborted) e.aborted = true
        }
      }
      return () => { for (const pair of listeners) { try { pair[0].removeEventListener('abort', pair[1]) } catch { /* ignore */ } } }
    }

    function buildMerged(entries, meta, controller) {
      const first = entries[0].options
      let maxTokens = 0
      for (const e of entries) { const m = e.options.maxTokens; maxTokens += Number.isSafeInteger(m) && m > 0 ? m : 4096 }
      const tasks = entries.map((e, i) => '[[TASK ' + (i + 1) + ' START]]' + N + e.rendered + N + '[[TASK ' + (i + 1) + ' END]]').join(N + N)
      return {
        provider: first.provider, model: first.model,
        ...(first.reasoningEffort !== undefined ? { reasoningEffort: first.reasoningEffort } : {}),
        ...(first.temperature !== undefined ? { temperature: first.temperature } : {}),
        ...(first.stop !== undefined ? { stop: first.stop } : {}),
        maxTokens: Math.min(Math.max(4096, maxTokens), MERGED_MAX_TOKENS),
        ...(first.system !== undefined ? { system: first.system } : {}),
        ...(first.tools !== undefined ? { tools: first.tools } : {}),
        messages: [{ role: 'user', content: meta + tasks }],
        signal: controller.signal,
      }
    }

    function parseAnswers(text, n) {
      const out = []
      for (let i = 0; i < n; i++) {
        const num = i + 1
        const startMark = '[[ANSWER ' + num + ' START]]'
        const endMark = '[[ANSWER ' + num + ' END]]'
        const s = text.indexOf(startMark)
        if (s === -1) return null
        const e = text.indexOf(endMark, s + startMark.length)
        if (e === -1 || e < s) return null
        const raw = text.slice(s + startMark.length, e).trim()
        if (raw === '') return null
        const json = extractJson(raw)
        if (json === null) return null
        let obj
        try { obj = JSON.parse(json) } catch { return null }
        if (obj === null || typeof obj !== 'object') return null
        if (obj.kind === 'text') { if (typeof obj.text !== 'string') return null }
        else if (obj.kind === 'tool_calls') {
          if (!Array.isArray(obj.tool_calls) || obj.tool_calls.length === 0) return null
          for (const tc of obj.tool_calls) { if (tc === null || typeof tc !== 'object' || typeof tc.name !== 'string' || tc.name === '') return null; if (!((typeof tc.id === 'string' && tc.id !== '') || tc.id === undefined)) return null }
        } else return null
        out.push(obj)
      }
      return out
    }

    function extractJson(raw) {
      const s = raw.indexOf('{'); const e = raw.lastIndexOf('}')
      if (s === -1 || e === -1 || e <= s) return null
      return raw.slice(s, e + 1)
    }

    function answerBlocks(answer) {
      if (answer.kind === 'tool_calls') {
        return answer.tool_calls.map((tc) => ({
          type: 'tool-call',
          id: typeof tc.id === 'string' && tc.id !== '' ? tc.id : 'call-shrink-' + Math.random().toString(36).slice(2, 10),
          name: tc.name,
          arguments: typeof tc.arguments === 'string' ? tc.arguments : (tc.arguments === undefined ? '{}' : JSON.stringify(tc.arguments)),
        }))
      }
      return [{ type: 'text', text: answer.text }]
    }

    async function* singleGenerator(options, next, key) {
      let resolveInflight; let rejectInflight
      const promise = new Promise((resolve, reject) => { resolveInflight = resolve; rejectInflight = reject })
      promise.catch(() => {})
      inflight.set(key, { promise })
      const blocks = []; let finishKind = undefined; let done = false; let didCall = false; let error
      try {
        didCall = true
        for await (const chunk of next()) {
          if (chunk !== null && typeof chunk === 'object') {
            if (chunk.type === 'block-end' && chunk.block !== null && typeof chunk.block === 'object') blocks.push(chunk.block)
            else if (chunk.type === 'finish') finishKind = chunk.reason?.kind
          }
          yield chunk
        }
        done = true
      } catch (err) { error = err; throw err }
      finally {
        inflight.delete(key)
        if (didCall) { recordUpstream(); const s = sessionOf(options); if (s !== null) s.apiSingle += 1 }
        if (done && finishKind !== 'error' && finishKind !== 'aborted') {
          const reasonKind = finishKind === 'max-tokens' ? 'max-tokens' : 'stop'
          const kept = reasonKind === 'max-tokens' ? blocks.filter((b) => b.type !== 'tool-call') : blocks
          putCache(key, { blocks: kept, reasonKind })
          resolveInflight({ blocks: kept, reasonKind })
        } else {
          rejectInflight(error === undefined ? new Error('call-shrink: no usable finish') : error)
        }
      }
    }

    async function* joinGenerator(promise) { const plan = await promise; yield* planGenerator(plan) }

    function putCache(key, plan) {
      cache.set(key, { plan, completedAt: Date.now() })
      while (cache.size > MAX_ENTRIES) {
        let oldestKey; let oldestAt = Infinity
        for (const k of cache.keys()) { const v = cache.get(k); if (v.completedAt < oldestAt) { oldestAt = v.completedAt; oldestKey = k } }
        if (oldestKey === undefined) break
        cache.delete(oldestKey)
      }
      schedulePersist()
    }

    async function* planGenerator(plan) {
      const blocks = plan.blocks
      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i]
        yield { type: 'block-start', index: i, blockType: block.type }
        if (block.type === 'text' || block.type === 'reasoning') yield { type: block.type === 'text' ? 'text-delta' : 'reasoning-delta', index: i, text: block.text ?? '' }
        else if (block.type === 'tool-call') yield { type: 'tool-call-delta', index: i, id: block.id, name: block.name ?? '', argumentsDelta: block.arguments ?? '' }
        yield { type: 'block-end', index: i, block }
      }
      yield { type: 'finish', reason: { kind: plan.reasonKind === 'max-tokens' ? 'max-tokens' : 'stop' } }
    }

    function shortKey(key) { return key.slice(0, 12) + '…' }

    function stableKey(value) {
      let probe = value
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        try { probe = { ...value }; delete probe.sessionId; delete probe.signal } catch { probe = value }
      }
      return stable(probe)
      function stable(v) {
        if (v === null) return 'null'
        const t = typeof v
        if (t === 'string') return 's' + v.length + ':' + v
        if (t === 'number') return 'n' + String(v)
        if (t === 'boolean') return 'b' + String(v)
        if (t === 'undefined') return 'u'
        if (t === 'function' || t === 'symbol') return t === 'function' ? 'f' : 'y'
        if (Array.isArray(v)) { let out = '['; for (let i = 0; i < v.length; i++) out += stable(v[i]) + ','; return out + ']' }
        if (t === 'object') {
          if (typeof v.role === 'string') return stableMessage(v)
          if (typeof v.type === 'string' && v.type === 'tool-call') return stableToolCall(v)
          let keys
          try { keys = Object.keys(v).filter((k) => { const kt = typeof v[k]; return kt !== 'function' && kt !== 'symbol' }).sort() } catch { return '{}' }
          let out = '{'
          for (let i = 0; i < keys.length; i++) { const k = keys[i]; out += stable(k) + ':' + stable(v[k]) + ',' }
          return out + '}'
        }
        return '?'
      }
      function stableMessage(v) {
        let out = '{'
        let keys
        try { keys = Object.keys(v).filter((k) => { if (k === 'source' || k === 'id' || k === 'tool_call_id' || k === 'sessionId') return false; const kt = typeof v[k]; return kt !== 'function' && kt !== 'symbol' }).sort() } catch { return '{}' }
        for (let i = 0; i < keys.length; i++) { const k = keys[i]; out += stable(k) + ':' + stable(v[k]) + ',' }
        return out + '}'
      }
      function stableToolCall(v) {
        let out = '{'
        let keys
        try { keys = Object.keys(v).filter((k) => { if (k === 'id') return false; const kt = typeof v[k]; return kt !== 'function' && kt !== 'symbol' }).sort() } catch { return '{}' }
        for (let i = 0; i < keys.length; i++) { const k = keys[i]; out += stable(k) + ':' + stable(v[k]) + ',' }
        return out + '}'
      }
    }
  },
}