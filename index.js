export const name = 'dsh-vision-default'
export const inject = ['llm', 'loader']

const unsupported = /(?:does not support|doesn't support|unsupported) (?:image(?:s| input)?|vision)\b(?! (?:format|size|type|resolution))|image (?:inputs?|modality) (?:is |are )?not supported|模型不支持(?:图片|图像|视觉)/i
const key = (p, m) => JSON.stringify([p, m])

export function apply(ctx) {
  const blocked = new Set()
  const hooks = new Map()
  let active = true
  function eligible(p, m) {
    if (!active || blocked.has(key(p, m))) return false
    try {
      const route = ctx.loader.resolve('llm-pi-ai').options.config.providers[p]
      if (route.defaultInput !== undefined) return false
      const row = route.models.find(x => x.id === m)
      return !!row && row.input === undefined
    } catch { return false }
  }
  function upgrade(p, model) {
    if (model?.input?.length === 1 && model.input[0] === 'text' && eligible(p, model.id)) {
      return { ...model, input: ['text', 'image'] }
    }
    return model
  }
  function attach(adapter) {
    const current = adapter.current
    const stream = adapter.stream
    // Keep provider snapshots immutable and bind private methods to the original registry.
    function wrappedCurrent() {
      const snapshot = current.call(this)
      const models = new Proxy(snapshot.models, {
        get(target, prop) {
          if (prop === 'getModel') return (p, id) => upgrade(p, target.getModel(p, id))
          if (prop === 'getModels') return p => target.getModels(p).map(m => upgrade(p, m))
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
      return { ...snapshot, models }
    }
    async function* wrappedStream(options) {
      const {provider, model} = options
      const inferred = eligible(provider, model) && current.call(this).models.getModel(provider, model)?.input?.join() === 'text'
      try {
        yield* stream.call(this, options)
      } catch (error) {
        if (active && inferred && unsupported.test(error?.message ?? '')) {
          blocked.add(key(provider, model))
          ctx.logger.warn('默认识图：%s/%s 已恢复原始输入能力', provider, model)
          ctx.llm.emitAdaptersUpdated?.()
        }
        throw error
      }
    }
    const ownCurrent = Object.hasOwn(adapter, 'current')
    const ownStream = Object.hasOwn(adapter, 'stream')
    adapter.current = wrappedCurrent
    adapter.stream = wrappedStream
    hooks.set(adapter, () => {
      if (adapter.current === wrappedCurrent) {
        if (ownCurrent) adapter.current = current
        else delete adapter.current
      }
      if (adapter.stream === wrappedStream) {
        if (ownStream) adapter.stream = stream
        else delete adapter.stream
      }
    })
  }
  function sync() {
    if (!active) return
    const live = new Set()
    for (const {adapter} of ctx.llm.adapters?.values?.() ?? []) {
      if (typeof adapter?.streamWithSnapshot !== 'function' || typeof adapter.current !== 'function' || typeof adapter.modelOf !== 'function') continue
      live.add(adapter)
      if (!hooks.has(adapter)) attach(adapter)
    }
    for (const [adapter, undo] of hooks) {
      if (!live.has(adapter)) { undo(); hooks.delete(adapter) }
    }
  }
  ctx.on('llm/adapters-updated', sync)
  ctx.effect(() => {
    sync()
    if (!hooks.size) ctx.logger.warn('默认识图：等待兼容的 pi-ai 适配器')
    else ctx.llm.emitAdaptersUpdated?.()
    return () => {
      active = false
      for (const undo of hooks.values()) undo()
      hooks.clear()
      ctx.llm.emitAdaptersUpdated?.()
    }
  })
}
