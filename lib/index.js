/**
 * dsh-circuit-lab — 电路图 ↔ 网表 的翻译器 + 求解器。
 *
 * 插件只做两件事：
 *   ① 画布：把题目照片翻成可人工检查和修正的网表（client 侧，iframe）
 *   ② 求解器：接受网表，用 sympy 回解（host 侧，可选暴露给模型）
 *
 * 刻意不做的事：不生成提示词、不给解题指令、不决定下游怎么用。
 * 输出只是一份电路描述，怎么用它由调用方决定。
 *
 * 工具默认**不注册**。新对话里模型看不到 circuit_solve，
 * 只有用户在画布里手动打开开关、并且该会话存在时才会注册。
 * 一旦对话已经开始（该 agent 已经拿到过工具表），关闭开关也不撤销 ——
 * 定义的成本已经付过了，中途抽走工具只会让模型的工具表和现实对不上。
 */

import { readFile } from 'node:fs/promises'
import { existsSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'

/**
 * 惰性加载：这两块以前是顶层静态 import。
 * 只要其中任何一个在加载期出问题，整个 host 插件就装不上，
 * 进而把 client 侧的核心 entry 一起拖死（代价是一整轮无法启动）。
 * 现在改成第一次真正用到时才加载 —— 启动路径上不碰它们。
 */
let depsPromise = null
function loadDeps() {
  if (!depsPromise) {
    depsPromise = (async () => {
      const solve = await import('../solve.mjs')
      const netlist = await import('../web/netlist.js')
      return { solveWithSympy: solve.solveWithSympy, netlist }
    })().catch((error) => {
      depsPromise = null
      throw error
    })
  }
  return depsPromise
}

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const WEB_DIR = path.join(ROOT, 'web')

export const name = 'dsh-circuit-lab'
export const inject = []

const CONFIG_DEFAULTS = {
  /** 视觉模型端点：默认走本机 llama-swap，可在 profile 里覆盖 */
  visionEndpoint: 'http://127.0.0.1:8080/v1',
  /** 求解超时（毫秒） */
  solveTimeoutMs: 60000,
  trace: false,
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
}

/** 每个会话的运行时状态。key 是 sessionId（= agent.id） */
const sessions = new Map()

/**
 * @typedef {object} SessionState
 * @property {object|null} doc      画布同步过来的电路文档
 * @property {object|null} solution 最近一次求解结果
 * @property {Function|null} dispose 已注册工具的注销函数
 * @property {boolean} exposed      用户是否打开了「允许模型调用求解器」
 * @property {boolean} committed    该会话的工具表是否已经被模型看到过
 */

function stateOf(sessionId) {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, {
      doc: null,
      solution: null,
      dispose: null,
      exposed: false,
      committed: false,
    })
  }
  return sessions.get(sessionId)
}

export function apply(ctx, config) {
  try {
    // 临时诊断：确认 apply 有没有真的被调用
    try { appendFileSync('C:/Temp/circuit-lab-boot.log', new Date().toISOString() + ' apply called\n') } catch { /* ignore */ }
    applyInner(ctx, config)
  } catch (error) {
    // 这个插件的 host 半部挂不上也不该影响 DSH 启动
    try { ctx.logger?.warn?.(`[circuit-lab] host 初始化失败，已跳过：${error?.message ?? error}`) } catch { /* ignore */ }
  }
}

function applyInner(ctx, config) {
  const cfg = { ...CONFIG_DEFAULTS, ...(config || {}) }
  const trace = (event, detail) => {
    if (!cfg.trace) return
    try {
      ctx.logger?.debug?.(`[circuit-lab] ${event} ${JSON.stringify(detail || {})}`)
    } catch {
      /* ignore */
    }
  }

  /* ── 工具定义 ─────────────────────────────────────────── */

  const toolDefinition = () => ({
    name: 'circuit_solve',
    description:
      '解一份电路网表，返回各节点电压与支路电流。' +
      '不传 netlist 时，解的是用户在电路画布里当前画的那张图（推荐，优先用这个）。' +
      '只有画布不存在、或你想验证一个变体电路时，才自己写 netlist。' +
      '返回结果里会附带实际求解用的网表，请核对它是不是你要算的电路。',
    parameters: {
      type: 'object',
      properties: {
        domain: {
          type: 'string',
          enum: ['s', 'phasor', 'dc'],
          description: 's=拉普拉斯域（默认，动态电路）；phasor=正弦稳态（d/dt 换成 jω）；dc=直流',
        },
        netlist: {
          type: 'object',
          description:
            '可选。自己指定的电路，形如 { nodes:[], ground:"GND", branches:[{id,type,value,a,b}] }。' +
            '省略则使用画布上的电路。',
        },
      },
    },
    execute: async (args, exec) => {
      const sessionId = exec?.agent?.id
      if (!sessionId) return { error: '拿不到会话标识，无法确定要解哪张图' }
      const st = stateOf(sessionId)
      const domain = args?.domain || 's'

      let source
      let netlistText
      if (args?.netlist && typeof args.netlist === 'object') {
        // 模型自己写的网表：转成画布文档再走同一套编译，避免两套 MNA 各算各的
        try {
          const doc = netlistToDoc(args.netlist)
          const built = await buildFromDoc(doc)
          source = built.payload
          netlistText = built.text
        } catch (error) {
          return { error: 'netlist 解析失败：' + (error && error.message ? error.message : error) }
        }
      } else {
        if (!st.doc) {
          return {
            error: '画布上没有电路，也没有提供 netlist。请让用户在「电路」面板里画一张图，或者自己传 netlist。',
          }
        }
        const built = await buildFromDoc(st.doc)
        source = built.payload
        netlistText = built.text
      }

      try {
        const { solveWithSympy } = await loadDeps()
        const result = await solveWithSympy(
          {
            equations: source.equations,
            unknowns: source.unknowns,
            substitutions: source.substitutions || {},
            domain,
          },
          { timeoutMs: cfg.solveTimeoutMs },
        )
        if (result.ok === false) {
          return { error: result.error || '求解失败', netlist: netlistText }
        }
        st.solution = result
        return {
          domain: result.domain,
          solutions: result.solutions,
          netlist: netlistText,
          note: 'netlist 是本次实际求解所用的电路，请核对它是否符合题意。',
        }
      } catch (error) {
        return { error: String(error && error.message ? error.message : error) }
      }
    },
  })

  /**
   * 把画布文档编译成方程。直接复用 web 端那份 netlist.js ——
   * 同一份代码出题给求解器，和画布上看到的网表就不会对不上。
   */
  async function buildFromDoc(doc) {
    const { netlist } = await loadDeps()
    const { topo, eqs } = netlist.build(doc)
    // 注意别解构丢字段：substitutions 丢了，数值参数就会退化成自由符号
    const compiled = netlist.collectEquations(topo, eqs)
    return {
      payload: compiled,
      text: netlist.renderNetlist(topo, eqs),
    }
  }

  /* ── 按会话注册 / 注销工具 ─────────────────────────────── */

  const findAgent = (sessionId) => {
    const list = ctx.get('agents')?.list?.() ?? []
    return list.find((a) => a && a.id === sessionId) || null
  }

  const exposeTool = (sessionId, on) => {
    const st = stateOf(sessionId)
    if (on) {
      if (st.dispose) { st.exposed = true; return { ok: true, already: true } }
      const agent = findAgent(sessionId)
      if (!agent?.ctx?.tools?.register) return { ok: false, error: '这个会话还没开始，无法注册工具' }
      try {
        st.dispose = agent.ctx.tools.register(toolDefinition())
        st.exposed = true
        trace('tool-exposed', { sessionId })
        return { ok: true }
      } catch (error) {
        return { ok: false, error: String(error && error.message ? error.message : error) }
      }
    }

    // 关闭：如果这个会话的工具表已经被模型看到过，就不撤销
    st.exposed = false
    if (st.committed) {
      trace('tool-keep', { sessionId, reason: 'conversation-started' })
      return { ok: true, kept: true, note: '对话已开始，工具保留到会话结束' }
    }
    if (st.dispose) {
      try { st.dispose() } catch { /* ignore */ }
      st.dispose = null
      trace('tool-disposed', { sessionId })
    }
    return { ok: true, kept: false }
  }

  // 会话销毁时清理
  ctx.effect(() => {
    try {
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      const st = agent?.id ? stateOf(agent.id) : null
      if (!st) return
      st.committed = false
    })

    /**
     * 「工具已经付出过成本」的判据：模型发起过一次请求。
     * 这一刻工具定义已经进了上下文，再抽走只会让它的工具表和现实对不上，
     * 所以之后再关闭开关就不撤销，保留到会话结束。
     */
    const offRequest = ctx.on('agent/request', ({ agent }) => {
      const id = agent?.id
      if (!id) return
      const st = sessions.get(id)
      if (st && (st.exposed || st.dispose)) st.committed = true
    })
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      const id = agent?.id
      if (!id) return
      const st = sessions.get(id)
      if (st?.dispose) { try { st.dispose() } catch { /* ignore */ } }
      sessions.delete(id)
    })
    return () => {
      offCreated?.()
      offRequest?.()
      offDisposed?.()
    }
    } catch (error) {
      try { ctx.logger?.warn?.('[circuit-lab] agent 生命周期监听未能挂上：' + (error && error.message ? error.message : error)) } catch { /* ignore */ }
      return undefined
    }
  }, 'circuit-lab: agent lifecycle')

  /* ── HTTP 路由 ────────────────────────────────────────── */

  const routes = []
  const web = () => ctx.get('webServer')

  const sendJson = (res, status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(value))
  }

  const readBody = (req) => new Promise((resolve) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}) } catch { resolve({}) }
    })
  })

  const serveStatic = async (res, pathname) => {
    const rel = pathname.replace(/^\/circuit-lab\/app\/?/, '') || 'index.html'
    const filePath = path.join(WEB_DIR, path.normalize(rel).replace(/^([/\\])+/, ''))
    if (!filePath.startsWith(WEB_DIR) || !existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    const data = await readFile(filePath)
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' })
    res.end(data)
  }

  /**
   * 路由注册抽成函数，供两条路径复用。
   * 关键：ctx.get('webServer') 在服务还没就绪时返回 undefined —— 之前我只写了这一条路径，
   * 拿不到就直接 return，结果一条路由都没注册，画布里的请求全是 404。
   * 正确做法是拿不到时用 ctx.inject(['webServer'], cb) 等服务就绪再注册。
   */
  const mountRoutes = (ownerCtx, server) => {
    if (!server || typeof server.register !== 'function') {
      try { ctx.logger?.warn?.('[circuit-lab] webServer 不可用，画布路由无法注册') } catch { /* ignore */ }
      return
    }

    ownerCtx.effect(() => {
      const disposers = []

      const put = (route) => {
        try {
          const dispose = server.register(route)
          if (typeof dispose === 'function') disposers.push(dispose)
        } catch (error) {
          try { ctx.logger?.warn?.(`[circuit-lab] 路由 ${route.path} 注册失败：${error?.message ?? error}`) } catch { /* ignore */ }
        }
      }

      // 静态资源：prefix 路由（path 是前缀，不带 /*）
      put({
        kind: 'prefix',
        auth: 'anonymous',
        path: '/circuit-lab/app',
        handler: async (req, res) => {
          const u = new URL(req.url || '/', 'http://localhost')
          await serveStatic(res, u.pathname)
        },
      })

      put({
        kind: 'exact',
        auth: 'anonymous',
        path: '/circuit-lab/base',
        handler: async (req, res) => {
          let origin = ''
          let error = ''
          try {
            origin = typeof server.getOrigin === 'function' ? String(server.getOrigin() || '') : ''
          } catch (e) {
            error = String(e && e.message ? e.message : e)
          }
          let keys = []
          try { keys = Object.keys(server).slice(0, 24) } catch { keys = [] }
          sendJson(res, 200, {
            ok: true,
            origin,
            error,
            hasGetOrigin: typeof server.getOrigin === 'function',
            keys,
            webDirExists: existsSync(WEB_DIR),
          })
        },
      })

      put({
        kind: 'exact',
        auth: 'anonymous',
        path: '/circuit-lab/sync',
        handler: async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
          const body = await readBody(req)
          const id = String(body.sessionId || '')
          if (!id) { sendJson(res, 400, { ok: false, error: '缺 sessionId' }); return }
          const st = stateOf(id)
          st.doc = body.doc || null
          st.solution = body.solution || null
          sendJson(res, 200, { ok: true })
        },
      })

      put({
        kind: 'exact',
        auth: 'anonymous',
        path: '/circuit-lab/tool',
        handler: async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
          const body = await readBody(req)
          const id = String(body.sessionId || '')
          if (!id) { sendJson(res, 400, { ok: false, error: '缺 sessionId' }); return }
          sendJson(res, 200, exposeTool(id, !!body.enabled))
        },
      })

      put({
        kind: 'exact',
        auth: 'anonymous',
        path: '/circuit-lab/state',
        handler: async (req, res) => {
          const u = new URL(req.url || '/', 'http://localhost')
          const id = String(u.searchParams.get('sessionId') || '')
          const st = id ? sessions.get(id) : null
          sendJson(res, 200, {
            ok: true,
            value: {
              hasDoc: !!st?.doc,
              exposed: !!st?.exposed,
              kept: !!st?.dispose && !!st?.committed,
              hasSolution: !!st?.solution,
            },
          })
        },
      })

      put({
        kind: 'exact',
        auth: 'anonymous',
        path: '/circuit-lab/solve',
        handler: async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
          const body = await readBody(req)
          try {
            const { solveWithSympy } = await loadDeps()
            // substitutions 一定要带上：漏了的话 10kΩ 会退化成自由符号 R1，
          // 解出来是 5*R2/(R1+R2) 而不是 2.5V。
          const result = await solveWithSympy(
            {
              equations: body.equations || [],
              unknowns: body.unknowns || [],
              substitutions: body.substitutions || {},
              domain: body.domain || 's',
            },
            { timeoutMs: cfg.solveTimeoutMs },
          )
            sendJson(res, 200, result)
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
          }
        },
      })

      put({
        kind: 'prefix',
        auth: 'anonymous',
        path: '/circuit-lab/v1',
        handler: (req, res) => {
          const u = new URL(req.url || '/', 'http://localhost')
          const target = new URL(cfg.visionEndpoint)
          const upstream = http.request(
            {
              hostname: target.hostname,
              port: target.port || 80,
              path: u.pathname.replace('/circuit-lab/v1', '/v1') + u.search,
              method: req.method,
              headers: { ...req.headers, host: target.host },
              timeout: 180000,
            },
            (up) => {
              res.writeHead(up.statusCode || 502, up.headers)
              up.pipe(res)
            },
          )
          upstream.on('error', (error) => {
            if (res.headersSent) { res.end(); return }
            sendJson(res, 502, { error: `连不上 ${cfg.visionEndpoint}：${error.message}` })
          })
          req.pipe(upstream)
        },
      })

      try { ctx.logger?.info?.(`[circuit-lab] 已注册 ${disposers.length} 条路由`) } catch { /* ignore */ }

      return () => {
        for (const d of disposers.splice(0)) {
          try { d() } catch { /* ignore */ }
        }
      }
    }, 'circuit-lab: routes')
  }

  // 先试直连（服务已在根作用域时最快），拿不到就等注入
  let directServer
  try {
    directServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer
  } catch {
    directServer = undefined
  }
  try { appendFileSync('C:/Temp/circuit-lab-boot.log', '  webServer direct=' + (directServer ? 'yes' : 'no') + ' type=' + typeof directServer + '\n') } catch { /* ignore */ }
  if (directServer !== undefined && directServer !== null) {
    mountRoutes(ctx, directServer)
  } else {
    ctx.inject(['webServer'], (serviceCtx) => {
      mountRoutes(serviceCtx, serviceCtx.webServer)
    })
  }
}

/* ── 网表描述 ───────────────────────────────────────────── */

/** 把模型给的 { nodes, ground, branches } 转成画布文档，然后复用同一套编译 */
function netlistToDoc(net) {
  const components = []
  const connections = new Map()
  const push = (node, ref) => {
    if (!node) return
    if (!connections.has(node)) connections.set(node, [])
    connections.get(node).push(ref)
  }

  const branches = Array.isArray(net.branches) ? net.branches : []
  if (!branches.length) throw new Error('branches 为空')

  for (const b of branches) {
    const id = String(b.id || '')
    const type = String(b.type || '').toUpperCase()
    if (!id) throw new Error('有支路缺 id')
    components.push({ id, type, value: b.value === undefined || b.value === null ? '' : String(b.value), x: 0, y: 0 })
    const pins = type === 'V' || type === 'I' ? ['+', '-'] : ['1', '2']
    push(String(b.a || ''), { comp: id, pin: pins[0] })
    push(String(b.b || ''), { comp: id, pin: pins[1] })
  }

  const ground = String(net.ground || 'GND')
  const gndId = 'GND_ref'
  components.push({ id: gndId, type: 'GND', x: 0, y: 0 })
  push(ground, { comp: gndId, pin: '0' })

  // 同一节点上的所有引脚串成一条链，并查集会把它们归成同一个 net
  const wires = []
  for (const pins of connections.values()) {
    for (let i = 1; i < pins.length; i++) wires.push({ a: pins[0], b: pins[i] })
  }

  return { title: '', components, wires, notes: [] }
}

function describeRawNetlist(net) {
  const lines = []
  const branches = Array.isArray(net.branches) ? net.branches : []
  lines.push(`节点：${(net.nodes || []).join('、') || '（未声明）'}；参考地：${net.ground || 'GND'}`)
  for (const b of branches) {
    const ref = b.symbol ? `（题中记作 ${b.symbol}）` : ''
    lines.push(`${b.id}｜${b.type}｜${b.value ?? ''}｜${b.a} → ${b.b}${ref}`)
  }
  return lines.join('\n')
}
