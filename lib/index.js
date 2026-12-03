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
      const spice = await import('../solver/spice.mjs')
      const netlist = await import('../web/netlist.js')
      return { solveWithSympy: solve.solveWithSympy, runSpice: spice.runSpice, netlist }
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

  /** 数值 -> 短字符串，和 sympy 那条路径的观感保持一致 */
  const fmtNum = (v) => {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—'
    const a = Math.abs(v)
    if (a !== 0 && (a < 1e-4 || a >= 1e6)) return String(parseFloat(v.toExponential(4)))
    return String(parseFloat(v.toPrecision(6)))
  }

  const toolDefinition = () => ({
    name: 'circuit_solve',
    description:
      '解一份电路。三种用法，按优先级从高到低：\n' +
      '① 不传 netlist / spice → 解画布上当前那张图（首选。模型不可能写错网表，也不用重复描述电路）；\n' +
      '② 传 netlist（结构化）→ 在画布之外验证一个变体，host 会翻成 SPICE 再跑；\n' +
      '③ 传 spice（原始 .cir 文本）→ 只有 ①② 表达不了时才用：自定义 .model 参数、特殊激励、' +
      '.step/.alter 扫描、多分析串联等。**用了它就没有工作区判定和网表核对**，错了只能自己查。\n' +
      '电路含二极管/三极管/MOS 时自动用 ngspice；线性的符号题用 sympy。' +
      '返回里始终附带实际执行的网表，请核对它是不是你要算的电路。',
    parameters: {
      type: 'object',
      properties: {
        engine: {
          type: 'string',
          enum: ['auto', 'symbolic', 'spice'],
          description:
            '求解后端。auto=含二极管/三极管/MOS 时走 ngspice，否则走 sympy 符号求解（默认，推荐）；' +
            'symbolic=强制符号解（只能处理线性电路）；spice=强制 ngspice。',
        },
        domain: {
          type: 'string',
          enum: ['s', 'phasor', 'dc'],
          description: 's=拉普拉斯域（默认，动态电路）；phasor=正弦稳态（d/dt 换成 jω）；dc=直流。spice 后端恒为直流工作点。',
        },
        analysis: {
          type: 'string',
          enum: ['op', 'dc', 'tran', 'ac'],
          description:
            '分析类型。op=直流工作点（默认）；dc=扫一个源画曲线；tran=瞬态；ac=交流扫频（小信号）。' +
            '后三种只走 ngspice，返回曲线序列而不是单个值。',
        },
        sweep: {
          type: 'object',
          description: 'dc 用：{source:"V1", start:0, stop:5, step:0.1}。source 必须是电路里的电压源或电流源。',
        },
        tran: {
          type: 'object',
          description: 'tran 用：{step:"10u", stop:"5m"}。源要写成 PULSE(...) 这类波形，否则整条曲线是平的。',
        },
        ac: {
          type: 'object',
          description: 'ac 用：{start:10, stop:1e6, points:50, kind:"dec"}。kind 可选 dec/oct/lin。',
        },
        netlist: {
          type: 'object',
          description:
            '结构化电路：{ nodes:[], ground:"GND", branches:[{id,type,value,a,b}] }。' +
            '三端/四端器件（NPN/PNP/NMOS/PMOS/OP/TRANSFORMER）用 pins:{C:"x",B:"y",E:"z"} 写全，' +
            '只给 a/b 会报错。省略则使用画布上的电路。',
        },
        spice: {
          type: 'string',
          description:
            '原始 SPICE 网表（完整 .cir 全文，含你自己的 .control 与 print）。' +
            '**优先用前两种**，只有它们表达不了时才写这个。\n' +
            '注意：结果只从 stdout 里读 `name = value` 与 `@dev[param] = value`，' +
            '所以请用 `print` 输出你要的量；`wrdata` 写的文件会被清掉，读不到。\n' +
            '安全限制：`.shell`（执行系统命令）会被拒绝，其余指令不限。',
        },
      },
    },
    execute: async (args, exec) => {
      const sessionId = exec?.agent?.id
      if (!sessionId) return { error: '拿不到会话标识，无法确定要解哪张图' }
      const st = stateOf(sessionId)
      const domain = args?.domain || 's'
      const engineArg = args?.engine || 'auto'
      const analysis = String(args?.analysis || 'op').toLowerCase()

      // 原始 SPICE：最高自由度，原样执行、原样返回。
      // 优先级最低 —— 只有在画布和结构化 netlist 都表达不了时才该走到这里。
      if (typeof args?.spice === 'string' && args.spice.trim()) {
        const r = await runRawSpice(args.spice)
        if (!r.error) st.solution = { ok: true, engine: 'spice', solutions: r.solutions }
        return r
      }

      // 先定用哪张图：模型自带网表，或者画布当前那张
      let canvasDoc = null
      if (args?.netlist && typeof args.netlist === 'object') {
        try {
          canvasDoc = netlistToDoc(args.netlist)
        } catch (error) {
          return { error: 'netlist 解析失败：' + (error && error.message ? error.message : error) }
        }
      } else {
        canvasDoc = st.doc
      }
      if (!canvasDoc) {
        return {
          error: '画布上没有电路，也没有提供 netlist。请让用户在「电路」面板里画一张图，或者自己传 netlist。',
        }
      }

      let built
      try {
        built = await buildFromDoc(canvasDoc)
      } catch (error) {
        return { error: '编译电路失败：' + (error && error.message ? error.message : error) }
      }
      const netlistText = built.text

      try {
        const { solveWithSympy, netlist } = await loadDeps()
        const nonlinear = netlist.hasNonlinear(built.topo)

        if (analysis !== 'op' && engineArg === 'symbolic') {
          return { error: `${analysis} 分析只能走 ngspice；符号求解只做直流工作点，请用 engine="spice" 或去掉 engine` }
        }

        const wantsSpice = engineArg === 'spice' || analysis !== 'op' || (engineArg === 'auto' && nonlinear)

        /* ── 通道 A：ngspice（工作点 / 扫描 / 瞬态 / 交流）──── */
        if (wantsSpice) {
          const sim = await simulateDoc(canvasDoc, {
            analysis,
            sweep: args?.sweep,
            tran: args?.tran,
            ac: args?.ac,
          })
          if (sim.ok === false) {
            return { error: sim.error, netlist: sim.netlist, spiceNetlist: sim.spiceNetlist }
          }

          // 扫描/瞬态：返回曲线
          if (sim.analysis && sim.analysis !== 'op') {
            st.solution = sim
            return {
              engine: 'spice',
              analysis: sim.analysis,
              xName: sim.xName,
              series: sim.series,
              netlist: sim.netlist,
              spiceNetlist: sim.spiceNetlist,
              notes: sim.notes,
              note: '每条曲线最多 80 个降采样点（totalPoints 是实际点数），summary 给的是极值/首末值。' +
                (sim.analysis === 'ac' ? 'ac 的每个点是 [频率, 幅度, 相位(度)]。' : ''),
            }
          }

          st.solution = {
            ok: true,
            engine: 'spice',
            domain: 'dc',
            solutions: sim.solutions,
            operatingPoints: sim.operatingPoints,
          }
          return {
            engine: 'spice',
            domain: 'dc',
            solutions: sim.solutions,
            operatingPoints: sim.operatingPoints,
            netlist: sim.netlist,
            spiceNetlist: sim.spiceNetlist,
            notes: sim.notes,
            note: '这是 ngspice 的直流工作点（.op）数值解，只对数值参数成立。' +
              'operatingPoints 是按器件模型边界条件判定的工作区，附带判据数值。' +
              'netlist / spiceNetlist 是实际仿真所用的电路，请核对。',
          }
        }

        /* ── 通道 B：sympy 符号求解（线性）──────────────────── */
        const result = await solveWithSympy(
          {
            equations: built.payload.equations,
            unknowns: built.payload.unknowns,
            substitutions: built.payload.substitutions || {},
            domain,
          },
          { timeoutMs: cfg.solveTimeoutMs },
        )
        if (result.ok === false) {
          return { error: result.error || '求解失败', netlist: netlistText }
        }
        st.solution = result

        const out = {
          engine: 'symbolic',
          domain: result.domain,
          solutions: result.solutions,
          netlist: netlistText,
          note: 'netlist 是本次实际求解所用的电路，请核对它是否符合题意。',
        }
        // 强制符号解但电路含非线性器件：必须说清这条路解不了
        if (nonlinear) {
          out.warnings = [
            '电路含二极管/三极管/MOS，sympy 只能解线性方程，上面这组解没有计入器件非线性。' +
            '要得到工作点请改用 engine="spice"。',
          ]
        }
        return out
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
      topo,
      doc,
    }
  }

  /**
   * 跑模型自己写的原始 SPICE 网表。
   *
   * 为什么允许：有些东西画布的元件表表达不了 —— 自定义 .model 参数、
   * PWL 激励、.alter 循环、多个分析串在一起。这时候只能让它自己写。
   *
   * 唯一的硬限制是 `.shell`：它在 batch 模式下会执行系统命令，跟电路仿真
   * 毫无关系，纯粹是一条命令执行通道。其余指令一律放行。
   */
  async function runRawSpice(text) {
    const cir = String(text)
    if (cir.length > 200000) return { error: '网表过长（>200KB），已拒绝执行' }
    if (/^[ \t]*\.[ \t]*shell\b/im.test(cir)) {
      return {
        error: '网表里有 .shell（执行系统命令），已拒绝。仿真用不到它；' +
          '要用器件参数把 .model 直接写进网表。',
      }
    }

    const { runSpice } = await loadDeps()
    const sim = await runSpice(cir, { timeoutMs: cfg.solveTimeoutMs })

    if (sim.ok === false) {
      return {
        error: sim.error,
        spiceNetlist: cir.slice(0, 4000),
        stdout: String(sim.stdout || '').slice(0, 2000),
        hint: 'batch 模式下没有 .control/print 会报 no simulations run；' +
          '请用 .control / op / print all / .endc 这种写法。',
      }
    }

    // 原始网表路径不重命名：键就是 ngspice 打印出来的原文，
    // 因为模型可能 print 节点电压、支路电流、.meas 结果，混在一起时加前缀反而误导。
    const solutions = {}
    for (const [k, v] of Object.entries(sim.nodes || {})) solutions[k] = fmtNum(v)
    for (const [k, v] of Object.entries(sim.currents || {})) solutions[k] = fmtNum(v)
    for (const [dev, params] of Object.entries(sim.devices || {})) {
      for (const [p, v] of Object.entries(params)) solutions[`@${dev}[${p}]`] = fmtNum(v)
    }

    return {
      engine: 'spice',
      source: 'model',
      solutions,
      raw: { nodes: sim.nodes || {}, currents: sim.currents || {}, devices: sim.devices || {} },
      spiceNetlist: cir,
      stdout: String(sim.stdout || '').slice(0, 4000),
      note: '这是你给的原始网表跑出来的结果，没经过画布翻译，也没有工作区判定；' +
        'solutions 的键就是 ngspice 打印的原文（节点电压、xxx#branch、.meas 名、@器件[参数]）。' +
        '网表写错了它会给一个精确但错误的答案 —— 请自己核对。',
    }
  }

  /**
   * 跑一次 ngspice 直流工作点。
   *
   * 工具 `circuit_solve` 和画布的「仿真求解」按钮共用这一份 ——
   * 两边对「哪个器件对应哪个未知量」各写一套，迟早会走偏。
   *
   * 只接受画布文档，**不接受现成的 SPICE 文本**：
   * 网表必须由 emitSpice 生成，才能保证里面只有元件行，
   * 不会被塞进 `.shell` 这种能执行本地命令的指令。
   */
  async function simulateDoc(canvasDoc, options = {}) {
    const { runSpice, netlist } = await loadDeps()
    const built = await buildFromDoc(canvasDoc)

    const plan = netlist.emitSpice(built.topo, canvasDoc, options)
    if (plan.problems && plan.problems.length) {
      return {
        ok: false,
        error: '无法转成 SPICE 网表：' + plan.problems.join('；'),
        netlist: built.text,
      }
    }

    const sim = await runSpice(plan.cir, {
      timeoutMs: cfg.solveTimeoutMs,
      readFiles: plan.files || [],
    })
    if (sim.ok === false) {
      return {
        ok: false,
        error: sim.error || 'ngspice 仿真失败',
        netlist: built.text,
        spiceNetlist: plan.cir,
      }
    }

    /* ── 扫描 / 瞬态：返回序列，不是单个工作点 ─────────── */
    if (plan.analysis && plan.analysis !== 'op') {
      const isAc = plan.analysis === 'ac'
      const series = []
      for (let i = 0; i < (plan.vectors || []).length; i++) {
        const rows = netlist.parseWrdata((sim.files || {})[`d${i}.txt`] || '')
        if (!rows.length) continue
        const points = isAc
          ? rows.map((r) => {
            const re = r[1] || 0
            const im = r[2] || 0
            return [r[0], Math.hypot(re, im), (Math.atan2(im, re) * 180) / Math.PI]
          })
          : rows.map((r) => [r[0], r[1]])
        const name = String(plan.vectors[i]).replace(/^v\((.+)\)$/, '$1').toUpperCase()
        series.push({
          name: `v_${name}`,
          totalPoints: points.length,
          summary: netlist.summarize(points, 1),
          points: netlist.downsample(points, 80),
        })
      }
      return {
        ok: true,
        engine: 'spice',
        analysis: plan.analysis,
        xName: plan.xName,
        series,
        notes: plan.notes || [],
        netlist: built.text,
        spiceNetlist: plan.cir,
      }
    }

    /* ── 直流工作点 ──────────────────────────────────── */

    const solutions = {}
    // 节点电压：SPICE 的 n1 -> v_N1，与符号路径同名，调用方不用区分
    for (const [spiceNode, value] of Object.entries(sim.nodes || {})) {
      if (spiceNode === '0') continue
      solutions[`v_${spiceNode.toUpperCase()}`] = fmtNum(value)
    }
    // 电压源支路电流（print all 给的 xxx#branch）；符号约定与 MNA 一致，不取反
    for (const [src, value] of Object.entries(sim.currents || {})) {
      solutions[`i_${src.toUpperCase()}`] = fmtNum(value)
    }
    // 非线性器件的端口电流
    const byLowerId = new Map((canvasDoc.components || []).map((c) => [String(c.id).toLowerCase(), c]))
    for (const [dev, params] of Object.entries(sim.devices || {})) {
      const comp = byLowerId.get(dev)
      if (!comp) continue
      if (comp.type === 'D' && Number.isFinite(params.id)) {
        solutions[`i_${comp.id}`] = fmtNum(params.id)
      } else if (comp.type === 'NPN' || comp.type === 'PNP') {
        if (Number.isFinite(params.ic)) solutions[`i_${comp.id}_C`] = fmtNum(params.ic)
        if (Number.isFinite(params.ib)) solutions[`i_${comp.id}_B`] = fmtNum(params.ib)
      } else if ((comp.type === 'NMOS' || comp.type === 'PMOS') && Number.isFinite(params.id)) {
        solutions[`i_${comp.id}_D`] = fmtNum(params.id)
      }
    }

    return {
      ok: true,
      engine: 'spice',
      domain: 'dc',
      solutions,
      operatingPoints: netlist.describeOperatingPoints(canvasDoc, sim.devices),
      notes: plan.notes || [],
      netlist: built.text,
      spiceNetlist: plan.cir,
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
    // ⚠️ agent/request 是 waterfall（@mode waterfall）：必须 await next()，并把
    // LlmCallConfig 原样返回。只收 payload、不调 next、隐式返回 undefined 会让
    // 整条提案链变成 undefined —— agent-loop 随后读 config.provider 抛 TypeError，
    // 表现是每条消息 1 ms 内「本轮运行失败」，与附件和模型都无关。
    const offRequest = ctx.on('agent/request', async (payload, next) => {
      const config = await next()
      const id = payload?.agent?.id
      if (id) {
        const st = sessions.get(id)
        if (st && (st.exposed || st.dispose)) st.committed = true
      }
      return config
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

      /**
       * 画布的「仿真求解」按钮走这里。
       * 只收画布文档，host 侧自己翻成 SPICE —— 不接受现成的网表文本，
       * 否则这个路由就变成一个能从网页执行任意 SPICE 指令的入口。
       */
      put({
        kind: 'exact',
        auth: 'anonymous',
        path: '/circuit-lab/sim',
        handler: async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
          const body = await readBody(req)
          const doc = body && body.doc
          if (!doc || !Array.isArray(doc.components)) {
            sendJson(res, 400, { ok: false, error: '缺 doc（画布文档）' })
            return
          }
          if (doc.components.length > 500) {
            sendJson(res, 400, { ok: false, error: '元件数超过 500，拒绝仿真' })
            return
          }
          try {
            const result = await simulateDoc(doc, {
              analysis: String(body.analysis || 'op').toLowerCase(),
              sweep: body.sweep,
              tran: body.tran,
              ac: body.ac,
            })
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

/**
 * 把模型给的 { nodes, ground, branches } 转成画布文档，然后复用同一套编译。
 *
 * 二端元件用 a / b；三端四端（三极管、MOS、运放、变压器）必须用 pins: { C:"x", B:"y", E:"z" }，
 * 因为 a/b 只能表达两个端点，BJT 的第三个脚会被静默丢掉 —— 那是最难查的那类错。
 * 每个引脚的节点名会作为 nodeOf 提示带进拓扑，返回的 v_C / v_B 就跟模型写的名字一致。
 */
const NETLIST_PINS = {
  R: ['1', '2'], C: ['1', '2'], L: ['1', '2'], SW: ['1', '2'],
  V: ['+', '-'], I: ['+', '-'],
  VCVS: ['+', '-'], CCVS: ['+', '-'], VCCS: ['+', '-'], CCCS: ['+', '-'],
  D: ['A', 'K'],
  OP: ['+', '-', 'out'],
  NPN: ['B', 'C', 'E'], PNP: ['B', 'C', 'E'],
  NMOS: ['G', 'D', 'S'], PMOS: ['G', 'D', 'S'],
  TRANSFORMER: ['p1', 'p2', 's1', 's2'],
}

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

    const pins = NETLIST_PINS[type]
    if (!pins) throw new Error(`不支持的元件类型 "${type}"（${id}）`)

    const nodeOf = {}
    if (b.pins && typeof b.pins === 'object') {
      for (const p of pins) {
        const n = b.pins[p]
        if (n === undefined || n === null || String(n).trim() === '') {
          throw new Error(`${id}（${type}）缺引脚 ${p} 的连接节点`)
        }
        nodeOf[p] = String(n).trim()
      }
    } else if (pins.length === 2) {
      const a = String(b.a === undefined || b.a === null ? '' : b.a).trim()
      const bb = String(b.b === undefined || b.b === null ? '' : b.b).trim()
      if (!a || !bb) throw new Error(`${id} 缺 a / b 节点`)
      nodeOf[pins[0]] = a
      nodeOf[pins[1]] = bb
    } else {
      const shape = pins.map((p) => `"${p}":"节点"`).join(', ')
      throw new Error(`${id}（${type}）有 ${pins.length} 个引脚，要用 pins: { ${shape} } 写连接`)
    }

    const props = { nodeOf }
    if (b.gain !== undefined && b.gain !== null && b.gain !== '') props.gain = String(b.gain)
    if (b.ctrl) props.ctrl = String(b.ctrl)
    if (b.kp !== undefined && b.kp !== null && b.kp !== '') props.kp = String(b.kp)
    if (b.dot) props.dot = String(b.dot)

    components.push({
      id,
      type,
      value: b.value === undefined || b.value === null ? '' : String(b.value),
      x: 0,
      y: 0,
      props,
    })

    for (const [pin, node] of Object.entries(nodeOf)) push(node, { comp: id, pin })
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
