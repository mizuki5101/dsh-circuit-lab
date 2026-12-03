/**
 * netlist.js — 从画布文档推导电路拓扑，生成网表、方程与最终提示词。
 *
 * 纯函数，不碰 DOM，可单独 node 跑测试。
 *
 * 设计要点：
 *   1. 拓扑不信坐标，只信连接：画布上的 wire 是「引脚到引脚」，推导用并查集，
 *      不存在「差几个像素没连上」这种模糊判定。
 *   2. 方程用改进节点法（MNA）：节点电压 + 电压型支路电流作未知量，
 *      KCL 机械生成。不引入超节点技巧，避免自动化时出错。
 *   3. 三端器件（运放/BJT/MOS）不做器件级建模推导，只给「工作区假设下的器件关系」，
 *      并在输出里显式标注这是假设 —— 宁可不做，也不要给一个悄悄错的方程。
 */

/* ── 数值解析 ─────────────────────────────────────────────── */

const PREFIX = {
  G: 1e9, M: 1e6, k: 1e3, K: 1e3,
  m: 1e-3, u: 1e-6, 'μ': 1e-6, 'µ': 1e-6,
  n: 1e-9, p: 1e-12,
}

/** "10kΩ" -> 10000 · "4.7k" -> 4700 · "1mA" -> 0.001 · "β=100" 取 100 */
export function parseValue(raw) {
  if (raw === undefined || raw === null) return null
  const text = String(raw).trim()
  if (text === '') return null

  // "β=100" / "μ=10" / "r=2kΩ" 这类带等号的，取等号右边
  const eq = text.indexOf('=')
  const body = eq >= 0 ? text.slice(eq + 1).trim() : text

  // 指数记法（1e-3）必须支持：模型给的网表里很常见，漏了会被截成 "1"
  const m = body.match(/^([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*([GMkKmuμµnp]?)/)
  if (!m) return null
  const n = parseFloat(m[1])
  if (!Number.isFinite(n)) return null
  const p = m[2] ? PREFIX[m[2]] : 1
  return n * (p === undefined ? 1 : p)
}

const NUM = (v) => {
  if (v === null || v === undefined) return null
  if (Number.isInteger(v)) return String(v)
  const a = Math.abs(v)
  if (a !== 0 && (a < 1e-4 || a >= 1e6)) return String(parseFloat(v.toExponential(4)))
  return String(parseFloat(v.toPrecision(6)))
}

/** "1:5" -> 0.2（= n1/n2）；无法解析返回 null */
export function parseRatio(raw) {
  if (!raw) return null
  const m = String(raw).replace('：', ':').match(/(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)/)
  if (!m) return null
  const n1 = parseFloat(m[1])
  const n2 = parseFloat(m[2])
  if (!n1 || !n2) return null
  return n1 / n2
}

/* ── 并查集 ───────────────────────────────────────────────── */

class DSU {
  constructor() { this.parent = new Map() }
  add(x) { if (!this.parent.has(x)) this.parent.set(x, x) }
  find(x) {
    this.add(x)
    let root = x
    while (this.parent.get(root) !== root) root = this.parent.get(root)
    while (this.parent.get(x) !== root) { const nx = this.parent.get(x); this.parent.set(x, root); x = nx }
    return root
  }
  union(a, b) {
    const ra = this.find(a); const rb = this.find(b)
    if (ra !== rb) this.parent.set(ra, rb)
  }
}

/* ── 拓扑推导 ─────────────────────────────────────────────── */

const VOLTAGE_TYPE = new Set(['V', 'VCVS', 'CCVS', 'L'])
const TWO_TERMINAL = new Set(['R', 'C', 'L', 'V', 'I', 'VCVS', 'CCVS', 'VCCS', 'CCCS', 'SW', 'D'])
const THREE_TERMINAL = new Set(['OP', 'NPN', 'PNP', 'NMOS', 'PMOS'])

const TYPE_NAME = {
  R: '电阻', C: '电容', L: '电感', V: '独立电压源', I: '独立电流源',
  VCVS: '压控电压源', CCVS: '流控电压源', VCCS: '压控电流源', CCCS: '流控电流源',
  SW: '开关', D: '二极管', OP: '理想运放', NPN: 'NPN三极管', PNP: 'PNP三极管',
  NMOS: 'NMOS', PMOS: 'PMOS', GND: '接地', TRANSFORMER: '理想变压器', JUNC: '连接点', WP: '折点',
}

export function buildTopology(doc) {
  const comps = (doc.components || []).filter((c) => c && c.type)
  const byId = new Map(comps.map((c) => [c.id, c]))
  const dsu = new DSU()
  const warnings = []

  // 顶点 = 元件.引脚
  const vertex = (compId, pin) => `${compId}:${pin}`
  for (const c of comps) {
    const def = SYMBOLS_PINS[c.type]
    if (!def) { warnings.push(`未知元件类型 ${c.type}（${c.id}）`); continue }
    for (const p of def) dsu.add(vertex(c.id, p))
  }

  // 接地元件全部并到一起
  const gndRoots = []
  for (const c of comps.filter((c) => c.type === 'GND')) {
    const v = vertex(c.id, '0')
    dsu.add(v)
    gndRoots.push(v)
  }
  for (let i = 1; i < gndRoots.length; i++) dsu.union(gndRoots[0], gndRoots[i])

  // 导线
  for (const w of doc.wires || []) {
    if (!w || !w.a || !w.b) continue
    const va = vertex(w.a.comp, w.a.pin)
    const vb = vertex(w.b.comp, w.b.pin)
    if (!dsu.parent.has(va) || !dsu.parent.has(vb)) {
      warnings.push(`导线端点不存在：${w.a.comp}.${w.a.pin} — ${w.b.comp}.${w.b.pin}`)
      continue
    }
    dsu.union(va, vb)
  }

  // 归组
  const groups = new Map()
  for (const v of dsu.parent.keys()) {
    const r = dsu.find(v)
    if (!groups.has(r)) groups.set(r, [])
    groups.get(r).push(v)
  }

  // 接线端点上的「节点名提示」：模型自带网表时写了 a/b/c 这些名字，
  // 就让节点也叫这个名字，而不是一律 N1/N2 —— 否则返回的 v_N1 对不上它自己写的 A。
  const labelHint = new Map()
  for (const c of comps) {
    const no = c.props && c.props.nodeOf
    if (!no || typeof no !== 'object') continue
    for (const [pin, label] of Object.entries(no)) {
      const v = vertex(c.id, pin)
      const text = label === undefined || label === null ? '' : String(label).trim()
      // 只有合法标识符才拿来当节点名，否则退回 N 编号（节点名会进方程）
      if (dsu.parent.has(v) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) labelHint.set(v, text)
    }
  }

  const isGndRoot = gndRoots.length > 0 ? dsu.find(gndRoots[0]) : null
  const roots = [...groups.keys()]
  // 参考地排最前，其余按首次出现顺序
  roots.sort((a, b) => (a === isGndRoot ? -1 : b === isGndRoot ? 1 : 0))

  const nets = []
  let counter = 0
  const usedIds = new Set(['GND'])
  for (const r of roots) {
    const isGnd = r === isGndRoot
    let id = 'GND'
    if (!isGnd) {
      let label = null
      for (const v of groups.get(r)) {
        if (labelHint.has(v)) { label = labelHint.get(v); break }
      }
      id = label && !usedIds.has(label) ? label : `N${++counter}`
      usedIds.add(id)
    }
    const pins = groups.get(r).map((v) => {
      const [comp, pin] = v.split(':')
      // 连接点不是电气端点，打个标记，渲染时过滤掉（但拓扑里保留，连通性靠它）
      const t = byId.get(comp)?.type
      // 连接点和折点都不是电气端点，渲染时过滤掉（拓扑里保留，连通性靠它们）
      return { comp, pin, isJunc: t === 'JUNC' || t === 'WP' }
    })
    // 稳定排序：先按位号，再按引脚
    pins.sort((a, b) => (a.comp === b.comp ? a.pin.localeCompare(b.pin) : a.comp.localeCompare(b.comp)))
    nets.push({ id, isGnd, pins, root: r })
  }

  const netOf = (compId, pin) => {
    const v = vertex(compId, pin)
    if (!dsu.parent.has(v)) return null
    const r = dsu.find(v)
    return nets.find((n) => n.root === r) || null
  }

  // 支路与终端
  const branches = []
  const terminals = []
  const transformers = []
  for (const c of comps) {
    if (c.type === 'GND') continue
    const def = SYMBOLS_PINS[c.type]
    if (!def) continue

    if (TWO_TERMINAL.has(c.type)) {
      const [p1, p2] = def
      let na = netOf(c.id, p1)
      let nb = netOf(c.id, p2)
      if (!na || !nb) continue
      // 参考方向拆成两个维度，因为在题目里它们可以不一致（非关联参考方向）：
      //   refDirV 决定 v_X 的正负极性 —— 直接把支路两端对调，下游方程代码不用改
      //   refDirI 决定 i_X 的正方向 —— 记成符号，KCL 里按它取正负
      // 都没填时按关联参考方向处理（两者同向）。
      const dv = c.refDirV === undefined ? (c.refDir === -1 ? -1 : 1) : c.refDirV
      const di = c.refDirI === undefined ? dv : c.refDirI
      if (dv === -1) { const t = na; na = nb; nb = t }
      branches.push({
        id: c.id, type: c.type, value: c.value, props: c.props || {},
        a: na.id, b: nb.id, comp: c,
        reversed: dv === -1,
        currentSign: dv === di ? 1 : -1,
        symbolV: (c.props && c.props.symbolV) || '',
        symbolI: (c.props && c.props.symbolI) || '',
      })
      if (na.id === nb.id && na.id !== 'GND') {
        warnings.push(`${c.id} 两端接在同一节点 ${na.id}，被短路`)
      } else if (na.id === nb.id && na.id === 'GND') {
        warnings.push(`${c.id} 两端都接地，被短路`)
      }
    } else if (THREE_TERMINAL.has(c.type)) {
      for (const p of def) {
        const n = netOf(c.id, p)
        if (!n) continue
        terminals.push({ comp: c.id, pin: p, type: c.type, net: n.id, cell: c })
      }
    } else if (c.type === 'TRANSFORMER') {
      const p1 = netOf(c.id, 'p1')
      const p2 = netOf(c.id, 'p2')
      const s1 = netOf(c.id, 's1')
      const s2 = netOf(c.id, 's2')
      if (!p1 || !p2 || !s1 || !s2) {
        warnings.push(`${c.id} 有引脚未连接，变压器方程会失效`)
        continue
      }
      transformers.push({
        id: c.id,
        p1: p1.id, p2: p2.id, s1: s1.id, s2: s2.id,
        ratio: c.value, comp: c,
      })
    }
  }

  // 悬空检查
  for (const c of comps) {
    if (c.type === 'GND') continue
    const def = SYMBOLS_PINS[c.type] || []
    const touches = (doc.wires || []).filter((w) => w && w.a && w.b)
      .some((w) => (w.a.comp === c.id || w.b.comp === c.id))
    if (def.length > 1 && !touches) warnings.push(`${c.id} 没有连接任何导线`)
  }
  if (gndRoots.length === 0 && comps.length > 0) warnings.push('电路中没有接地符号，参考节点未指定')

  // 拓扑不变量：n 节点(含参考), b 二端支路, 独立回路 = b - (n-1)
  // 理想变压器是二端口，等效为初、次边各一条支路，计入后回路数才对得上
  const nodeCount = nets.length
  const branchCount = branches.length
  const effectiveBranches = branchCount + 2 * transformers.length
  const independentLoops = effectiveBranches > 0 && nodeCount > 1
    ? Math.max(0, effectiveBranches - (nodeCount - 1))
    : 0

  return {
    comps, nets, branches, terminals, transformers, warnings,
    stats: { nodeCount, branchCount, transformerCount: transformers.length, independentLoops },
  }
}

// 从 symbols.js 复制的引脚表（避免 netlist.js 依赖渲染模块，方便 node 单测）
const SYMBOLS_PINS = {
  R: ['1', '2'], C: ['1', '2'], L: ['1', '2'],
  V: ['+', '-'], I: ['+', '-'],
  VCVS: ['+', '-'], CCVS: ['+', '-'], VCCS: ['+', '-'], CCCS: ['+', '-'],
  SW: ['1', '2'], D: ['A', 'K'],
  OP: ['+', '-', 'out'],
  NPN: ['B', 'C', 'E'], PNP: ['B', 'C', 'E'],
  NMOS: ['G', 'D', 'S'], PMOS: ['G', 'D', 'S'],
  GND: ['0'],
  JUNC: ['0'],
  WP: ['0'],
  TRANSFORMER: ['p1', 'p2', 's1', 's2'],
}

/* ── 方程生成（改进节点法）──────────────────────────────────── */

const v = (netId) => `v_${netId}`
const i = (compId) => `i_${compId}`
const it = (compId, pin) => `i_${compId}_${pin}`

/** 支路电流的显示名：题面给了符号（如 I1）就用题面的 */
const iOf = (br) => (br && br.symbolV !== undefined && br.symbolI ? br.symbolI : i(br.id))

/**
 * 参数名的取法：题面把参数写成符号（R、C、L、u_S）时，方程里也应该叫这个名字，
 * 否则解出来是 R1、C1 混着 u_S，人看不懂。数值参数（10kΩ）才退回位号。
 */
function paramName(br) {
  const v = String(br.value || '').trim()
  if (!v) return br.id
  if (/^[A-Za-z\u0391-\u03c9][A-Za-z0-9_]*$/.test(v) && parseValue(v) === null) return v
  return br.id
}

/** 两点电位差；接地侧直接折成 0，保证方程里不出现 v_GND */
function vdiff(a, b) {
  const ag = a === 'GND'
  const bg = b === 'GND'
  if (ag && bg) return '0'
  if (ag) return `-${v(b)}`
  if (bg) return v(a)
  return `${v(a)} - ${v(b)}`
}

/** 表达式顶层是否有加减号（决定拼进 KCL 时要不要再加括号） */
function needsParen(expr) {
  let depth = 0
  for (let k = 0; k < expr.length; k++) {
    const ch = expr[k]
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (depth === 0 && (ch === '+' || ch === '-') && k > 0) return true
  }
  return false
}

/** 支路电流的表达式（a→b 为正），返回 { expr, needsVar } */
function branchCurrentExpr(br, numeric) {
  const R = numeric ? parseValue(br.value) : null
  const vab = vdiff(br.a, br.b)
  switch (br.type) {
    case 'R':
      return { expr: `(${vab})/${paramName(br)}`, num: R !== null ? `(${vab})/${NUM(R)}` : null, isVar: false }
    case 'C':
      return { expr: `${paramName(br)}*d(${vab})/dt`, num: null, isVar: false }
    case 'L':
    case 'V':
    case 'VCVS':
    case 'CCVS':
      return { expr: iOf(br), num: null, isVar: true }
    case 'I':
      return { expr: `${br.id}`, num: `${NUM(parseValue(br.value))}`, isVar: false }
    case 'VCCS': {
      const c = controlExprOf(br, doc_ref.compsById, false)
      return { expr: `${br.id}*(${c || '?'})`, num: null, isVar: false }
    }
    case 'CCCS': {
      const c = controlExprOf(br, doc_ref.compsById, false)
      return { expr: `${br.id}*(${c || '?'})`, num: null, isVar: false }
    }
    case 'SW':
      return { expr: `(${vab})/R_${br.id}`, num: null, isVar: false }
    case 'D':
      return { expr: iOf(br), num: null, isVar: true }
    default:
      return { expr: `?${br.id}`, num: null, isVar: false }
  }
}

let doc_ref = { compsById: new Map() }

/** 受控源的控制量表达式 */
function controlExprOf(br, byId, numeric) {
  const ctrl = br.props && br.props.ctrl
  if (!ctrl) return null
  const target = byId.get(ctrl)
  if (!target) return null
  const kind = br.type === 'VCVS' || br.type === 'VCCS' ? 'V' : 'I'
  const topo = doc_ref.topo
  if (!topo) return null
  const tb = topo.branches.find((b) => b.id === ctrl)
  if (!tb) return null
  if (kind === 'V') return vdiff(tb.a, tb.b)
  // 电流控制：若控制支路是电阻，直接展开成电压差/阻值
  if (tb.type === 'R') {
    const R = numeric ? parseValue(tb.value) : null
    const base = `(${vdiff(tb.a, tb.b)})`
    return numeric && R !== null ? `${base}/${NUM(R)}` : `${base}/${tb.id}`
  }
  return iOf(tb)
}

function branchVoltageExpr(br, byId) {
  const vab = vdiff(br.a, br.b)
  switch (br.type) {
    case 'V': {
      const V = parseValue(br.value)
      const label = br.symbolV || (V !== null ? NUM(V) : (br.value || br.id))
      return `${vab} = ${label}`
    }
    case 'VCVS': {
      const c = controlExprOf(br, byId, false)
      const mu = parseValue(br.props && br.props.gain !== undefined ? br.props.gain : br.value)
      return `${vab} = ${mu !== null ? NUM(mu) : 'μ'}*(${c || '?'})`
    }
    case 'CCVS': {
      const c = controlExprOf(br, byId, false)
      const r = parseValue(br.props && br.props.gain !== undefined ? br.props.gain : br.value)
      return `${vab} = ${r !== null ? NUM(r) : 'r'}*(${c || '?'})`
    }
    case 'L':
      return `${vab} = ${paramName(br)}*d(${iOf(br)})/dt`
    case 'D':
      return `二极管 ${br.id}：导通时 ${vab} ≈ 0.7，截止时 ${i(br.id)} = 0（需先判断工作状态）`
    default:
      return null
  }
}

function terminalConstraint(t, byId, allTerminals) {
  const c = t.cell
  if (t.type === 'OP') {
    const name = c.id
    const plusNet = allTerminals.find((x) => x.comp === name && x.pin === '+')?.net
    const minusNet = allTerminals.find((x) => x.comp === name && x.pin === '-')?.net
    if (!plusNet || !minusNet) return []
    return [
      `${name} 虚短：${vdiff(plusNet, minusNet)} = 0`,
      `${name} 虚断：${it(name, '+')} = 0，${it(name, '-')} = 0`,
    ]
  }
  if (t.type === 'NPN' || t.type === 'PNP') {
    if (t.pin !== 'B') return []
    const beta = parseValue(c.props && c.props.gain !== undefined ? c.props.gain : c.value)
    const npn = t.type === 'NPN'
    const vbe = npn ? 0.7 : -0.7
    return [
      `${c.id}（假设工作于放大区）：v_BE = ${vbe} V，i_C = ${beta !== null ? NUM(beta) : 'β'}·i_B；` +
      `不满足放大区时应改按饱和/截止重列`,
    ]
  }
  if (t.type === 'NMOS' || t.type === 'PMOS') {
    if (t.pin !== 'G') return []
    const vth = parseValue(c.props && c.props.vth !== undefined ? c.props.vth : c.value)
    return [
      `${c.id}（假设工作于饱和区）：v_GS = ${NUM(vth ?? 0)} + v_ov，i_D 按平方律；` +
      `不满足饱和区时应改按线性区/截止重列`,
    ]
  }
  return []
}

export function buildEquations(topo, doc) {
  doc_ref = { compsById: new Map((doc.components || []).map((c) => [c.id, c])), topo }

  const unknownNodes = topo.nets.filter((n) => !n.isGnd)
  const voltageBranches = topo.branches.filter((b) => VOLTAGE_TYPE.has(b.type) || b.type === 'D')
  const opTerminals = topo.terminals.filter((t) => t.type === 'OP')

  const unknowns = [
    ...unknownNodes.map((n) => v(n.id)),
    ...voltageBranches.map((b) => iOf(b)),
  ]
  // 运放输出端电流是未知量；输入端的虚断已经固定为 0
  for (const t of opTerminals.filter((x) => x.pin === 'out')) {
    unknowns.push(it(t.comp, 'out'))
  }
  // 其他三端器件的终端电流
  for (const t of topo.terminals) {
    if (t.type === 'OP') continue
    const u = it(t.comp, t.pin)
    if (!unknowns.includes(u)) unknowns.push(u)
  }
  // 理想变压器：每台引入初、次边电流各一个未知量
  const trs = topo.transformers || []
  for (const tr of trs) {
    unknowns.push(`i_${tr.id}_p`, `i_${tr.id}_s`)
  }

  // KCL：每个非参考节点
  const kcl = []
  for (const net of unknownNodes) {
    const terms = []
    const netId = net.id

    for (const br of topo.branches) {
      const { expr } = branchCurrentExpr(br, false)
      // currentSign = -1 表示 i_X 的正方向与 a→b 相反（非关联参考方向）
      const cs = br.currentSign || 1
      if (br.a === netId) terms.push({ sign: +1 * cs, expr, br })
      if (br.b === netId) terms.push({ sign: -1 * cs, expr, br })
    }
    for (const t of topo.terminals) {
      if (t.net !== netId) continue
      if (t.type === 'OP' && (t.pin === '+' || t.pin === '-')) continue // 虚断，电流为 0
      terms.push({ sign: -1, expr: it(t.comp, t.pin), terminal: t })
    }
    for (const tr of trs) {
      if (tr.p1 === netId) terms.push({ sign: +1, expr: `i_${tr.id}_p` })
      if (tr.p2 === netId) terms.push({ sign: -1, expr: `i_${tr.id}_p` })
      if (tr.s1 === netId) terms.push({ sign: +1, expr: `i_${tr.id}_s` })
      if (tr.s2 === netId) terms.push({ sign: -1, expr: `i_${tr.id}_s` })
    }

    if (terms.length === 0) {
      kcl.push({ net: netId, text: `KCL(${v(netId)})：该节点无电流支路` })
      continue
    }
    const body = terms
      .map((t, idx) => {
        const sign = t.sign > 0 ? (idx === 0 ? '' : ' + ') : (idx === 0 ? '-' : ' - ')
        const wrap = needsParen(t.expr) ? `(${t.expr})` : t.expr
        return `${sign}${wrap}`
      })
      .join('')
    kcl.push({ net: netId, text: `KCL(${v(netId)})：${body} = 0` })
  }

  // 支路约束
  const constraints = []
  for (const br of voltageBranches) {
    const text = branchVoltageExpr(br, doc_ref.compsById)
    if (text) constraints.push(`${br.id}：${text}`)
  }
  // 理想变压器约束：电压比 + 安匝平衡
  // 同名端位置决定次级电压取 v_s1-v_s2 还是反向 —— 取错整个答案符号就反了
  for (const tr of trs) {
    const k = parseRatio(tr.ratio)
    if (k === null) {
      constraints.push(`${tr.id}：匝比 "${tr.ratio || ''}" 无法解析，请填成 n1:n2（如 1:5）`)
      continue
    }
    const dot = tr.comp && tr.comp.props && tr.comp.props.dot === 'opposite' ? 'opposite' : 'same'
    const u1 = vdiff(tr.p1, tr.p2)
    const u2 = dot === 'opposite' ? vdiff(tr.s2, tr.s1) : vdiff(tr.s1, tr.s2)
    const dotText = dot === 'opposite' ? '同名端 p1(上) 与 s2(下)，异名端' : '同名端 p1 与 s1，同侧'
    constraints.push(`${tr.id} 电压比（匝比 ${tr.ratio}，${dotText}）：${u1} = ${NUM(k)}*(${u2})`)
    constraints.push(`${tr.id} 安匝平衡：i_${tr.id}_p + ${NUM(1 / k)}*i_${tr.id}_s = 0`)
  }

  // 多端器件约束：按器件去重，一个器件只出一次
  const seenDevice = new Set()
  for (const t of topo.terminals) {
    const key = `${t.comp}:${t.type}`
    if (seenDevice.has(key)) continue
    seenDevice.add(key)
    for (const line of terminalConstraint(t, doc_ref.compsById, topo.terminals)) constraints.push(line)
  }

  return { unknowns, kcl, constraints }
}

/* ── 网表文本 ─────────────────────────────────────────────── */

const AUX_TYPES = new Set(['WP', 'JUNC'])

/**
 * 一条导线实际连接的是哪两个引脚。
 *
 * 折线和 T 型连接会把一条线拆成好几段，标注可能落在中间某一段上，
 * 直接打印端点就会出现 P1.0 这种内部编号。这里沿着辅助节点往回走，
 * 找回两端真正的引脚。
 */
function wireRealEnds(doc, w) {
  const byId = new Map((doc.components || []).map((c) => [c.id, c]))
  const wires = (doc.wires || []).filter((x) => x && x.a && x.b)
  const isAux = (ref) => {
    const c = byId.get(ref.comp)
    return !!c && AUX_TYPES.has(c.type)
  }
  const same = (x, y) => x.comp === y.comp && x.pin === y.pin

  const walk = (start, prev) => {
    let cur = start
    let back = prev
    for (let guard = 0; guard < 100; guard++) {
      if (!isAux(cur)) return cur
      const next = wires.find((x) => {
        const touchesCur = same(x.a, cur) || same(x.b, cur)
        if (!touchesCur) return false
        const other = same(x.a, cur) ? x.b : x.a
        return !same(other, back)
      })
      if (!next) return cur
      const far = same(next.a, cur) ? next.b : next.a
      back = cur
      cur = far
    }
    return cur
  }

  return { a: walk(w.a, w.b), b: walk(w.b, w.a) }
}

function netPinsText(net) {
  // 连接点（JUNC）只是 T 型连接用的拓扑工具，不该出现在「节点包含哪些引脚」里，
  // 否则每做一次分支就多一个 J1.0，读起来像多了一个器件。
  return net.pins
    .filter((p) => !p.isJunc)
    .map((p) => `${p.comp}.${p.pin}`)
    .join('、')
}

function branchConnection(br) {
  return `${br.a} → ${br.b}`
}

function branchValue(br) {
  if (br.props && br.props.gain !== undefined && br.props.gain !== '') {
    return `${br.value ? br.value + ' ' : ''}（增益 ${br.props.gain}）`.trim()
  }
  return br.value || '—'
}

export function renderNetlist(topo, eqs) {
  const lines = []
  lines.push(
    `节点数 ${topo.stats.nodeCount}（含参考地）、支路数 ${topo.stats.branchCount}` +
    (topo.stats.transformerCount ? `、变压器 ${topo.stats.transformerCount} 台` : '') +
    `、独立回路数 ${topo.stats.independentLoops}`,
  )
  lines.push('')

  lines.push('### 节点')
  for (const net of topo.nets) {
    lines.push(`- ${net.id}${net.isGnd ? '（参考地）' : ''}：${netPinsText(net) || '（空）'}`)
  }

  lines.push('')
  lines.push('### 支路')
  for (const br of topo.branches) {
    const sym = []
    if (br.symbolV) sym.push('电压=' + br.symbolV)
    if (br.symbolI) sym.push('电流=' + br.symbolI)
    lines.push(`- ${br.id}｜${TYPE_NAME[br.type] || br.type}｜${branchValue(br)}｜${branchConnection(br)}${sym.length ? '｜' + sym.join(' ') : ''}`)
  }

  if (topo.transformers && topo.transformers.length) {
    lines.push('')
    lines.push('### 变压器')
    for (const tr of topo.transformers) {
      const dot = tr.comp && tr.comp.props && tr.comp.props.dot === 'opposite' ? 'opposite' : 'same'
      lines.push(`- ${tr.id}｜理想变压器｜匝比 ${tr.ratio || '?'}｜初级 p1=${tr.p1}, p2=${tr.p2}；次级 s1=${tr.s1}, s2=${tr.s2}｜同名端：${dot === 'opposite' ? 'p1 与 s2（异侧）' : 'p1 与 s1（同侧）'}`)
    }
  }

  const multi = topo.terminals
  if (multi.length) {
    lines.push('')
    lines.push('### 多端器件引脚')
    for (const t of multi) {
      lines.push(`- ${t.comp}.${t.pin}（${TYPE_NAME[t.type] || t.type}）→ ${t.net}`)
    }
  }

  if (eqs) {
    lines.push('')
    lines.push('### 待解方程（改进节点法 MNA，未化简）')
    lines.push(`未知量：${eqs.unknowns.join('、') || '无'}`)
    lines.push('')
    for (const k of eqs.kcl) lines.push(`- ${k.text}`)
    for (const c of eqs.constraints) lines.push(`- ${c}`)
  }

  return lines.join('\n')
}

/* ── SPICE 网表（给 ngspice 批处理用）──────────────────────── */

/**
 * 为什么要有这一层：
 * sympy 只解线性电路，二极管/三极管/MOS 必须交给 ngspice 迭代。
 * 但**不能让模型自己写 SPICE** —— 那等于把「你画，我不猜」的护栏拆了。
 * 所以画布这份拓扑，由这里翻成 SPICE，模型只说「解画布这张图」。
 *
 * 翻译原则：
 *   - 只翻译，不补参数。值不是数值就报错，不猜。
 *   - 每次翻译都记录探针，返回时把器件工作点一并取回来。
 *   - 近似的地方（开关当电阻、理想运放当 1e6 增益源、变压器用互感）显式写进 notes。
 */

const SPICE_NODE = (netId) => (netId === 'GND' ? '0' : String(netId).toLowerCase())

const SPICE_PREFIX = {
  R: 'R', C: 'C', L: 'L', V: 'V', I: 'I', D: 'D',
  VCVS: 'E', CCVS: 'H', VCCS: 'G', CCCS: 'F', SW: 'S', NPN: 'Q', PNP: 'Q', NMOS: 'M', PMOS: 'M',
}

/** SPICE 认元件名的首字母，位号不对就补前缀（模型自带网表时常见） */
function spiceName(id, type) {
  const pref = SPICE_PREFIX[type] || 'X'
  const text = String(id)
  return text.toUpperCase().startsWith(pref) ? text : pref + text
}

/**
 * 位号会原样写进网表文件，所以必须卡死字符集。
 * 不卡的话，一个带换行的位号就能往网表里加一行 `.shell` —— 那是本地命令执行。
 */
const SAFE_SPICE_ID = /^[A-Za-z0-9_]+$/

/** 从 "Vth=2V" / "-2" / "导通0.7V" 里抠第一个数（parseValue 对中文前缀会返回 null） */
function firstNumber(raw) {
  const m = String(raw === undefined || raw === null ? '' : raw)
    .match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/)
  return m ? parseFloat(m[0]) : null
}

/** SPICE 数值格式：大/小数量级走指数，其余保持短 */
function spiceNum(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null
  const a = Math.abs(v)
  if (a !== 0 && (a < 1e-4 || a >= 1e6)) return v.toExponential(6)
  return String(parseFloat(v.toPrecision(8)))
}

const THERMAL_V = 0.025852 // 27°C 的热电压 kT/q

/**
 * 反推二极管的 Is，使「1mA 时正向压降 ≈ vf」。
 * 教学题给的是「导通 0.7V」，SPICE 的模型参数是 Is/N，两者要能对上，
 * 否则解出来的 v_D 会是 0.6V 而不是题目要的 0.7V。
 */
function diodeSaturationCurrent(vf) {
  return 1e-3 * Math.exp(-vf / THERMAL_V)
}

/** 画布没给 MOS 的跨导系数，用 mA/V² 量级的默认值，并写进 notes */
const DEFAULT_MOS_KP = 1e-3

/** 时间/频率参数允许直接写 "10u" 这种工程记法 */
const numOf = (raw) => parseValue(raw)

/**
 * 校验并规整分析参数。
 * 参数不全就直接报错 —— 不猜步长、不猜扫频范围，猜出来的曲线比没有更误导。
 */
function buildAnalysisSpec(analysis, options, problems) {
  if (analysis === 'op') return { kind: 'op' }

  if (analysis === 'dc') {
    const s = (options && options.sweep) || {}
    const source = String(s.source || '').trim()
    if (!source) {
      problems.push('直流扫描要指定 sweep.source，例如 {"sweep":{"source":"V1","start":0,"stop":5,"step":0.1}}')
      return null
    }
    const start = numOf(s.start)
    const stop = numOf(s.stop)
    const step = numOf(s.step)
    if (start === null || stop === null || step === null) {
      problems.push('sweep 的 start / stop / step 都要是数值')
      return null
    }
    if (step === 0) { problems.push('sweep.step 不能为 0'); return null }
    const count = Math.abs((stop - start) / step)
    if (count > 20000) { problems.push(`扫描点数过多（${Math.round(count)}），请放大步长`); return null }
    return { kind: 'dc', source, start, stop, step }
  }

  if (analysis === 'tran') {
    const t = (options && options.tran) || {}
    const step = numOf(t.step)
    const stop = numOf(t.stop)
    if (step === null || stop === null) {
      problems.push('瞬态要指定 tran: {"step":"10u","stop":"5m"}')
      return null
    }
    if (step <= 0 || stop <= 0) { problems.push('tran.step / tran.stop 必须为正'); return null }
    if (stop / step > 2e6) { problems.push('瞬态点数过多（stop/step > 2e6），请放大步长'); return null }
    return { kind: 'tran', step, stop }
  }

  if (analysis === 'ac') {
    const a = (options && options.ac) || {}
    const start = numOf(a.start)
    const stop = numOf(a.stop)
    if (start === null || stop === null) {
      problems.push('交流扫描要指定 ac: {"start":10,"stop":1e6,"points":50}')
      return null
    }
    if (start <= 0 || stop <= 0) { problems.push('ac 的频率必须为正'); return null }
    const scale = ['dec', 'oct', 'lin'].includes(String(a.kind || '').toLowerCase())
      ? String(a.kind).toLowerCase() : 'dec'
    const pts = numOf(a.points)
    const points = pts === null ? 50 : Math.max(2, Math.min(1000, Math.round(pts)))
    return { kind: 'ac', start, stop, points, scale }
  }

  problems.push(`不认识的分析类型 "${analysis}"（可选 op / dc / tran / ac）`)
  return null
}

/** 波形类源（PULSE/SIN/...）原样写进网表，其余按直流值处理 */
const WAVEFORM_RE = /^(PULSE|SIN|SINE|PWL|EXP|AM)\s*\(/i

/** 交流源也原样写（"AC 1"），否则 .ac 分析激励为 0，整条曲线贴地 */
const AC_SOURCE_RE = /^AC\b/i

/** 所有非地节点的 SPICE 向量名，用于 wrdata */
function nodeVectors(topo) {
  return topo.nets
    .filter((n) => !n.isGnd)
    .map((n) => `v(${SPICE_NODE(n.id)})`)
}

/**
 * 把拓扑翻成一份可批处理的 SPICE 网表。
 * @param {{analysis?:'op'|'dc'|'tran'|'ac', sweep?:object, tran?:object, ac?:object}} options
 * @returns {{cir:string, probes:string[], notes:string[], problems:string[],
 *            files:string[], xName:string, analysis:string}}
 */
export function emitSpice(topo, doc, options = {}) {
  const analysis = String((options && options.analysis) || 'op').toLowerCase()
  const lines = ['* dsh-circuit-lab (generated from canvas)', '']
  const models = []
  const probes = []
  const notes = []
  const problems = []
  const files = []

  // 分析参数先校验：参数不对就没必要往下翻网表
  const spec = buildAnalysisSpec(analysis, options, problems)
  if (!spec) return { cir: '', probes: [], notes, problems, files: [], xName: '', analysis }

  const S = SPICE_NODE
  const termNet = (comp, pin) => {
    const t = topo.terminals.find((x) => x.comp === comp && x.pin === pin)
    return t ? t.net : null
  }
  const num = (raw) => parseValue(raw)

  // ── 二端元件 ────────────────────────────────────────────
  for (const br of topo.branches) {
    if (!SAFE_SPICE_ID.test(String(br.id))) {
      problems.push(`${br.id} 的位号含非法字符（只允许字母、数字、下划线），无法写进 SPICE 网表`)
      continue
    }
    const a = S(br.a)
    const b = S(br.b)
    const name = spiceName(br.id, br.type)
    const val = num(br.value)
    const need = () => {
      if (val === null) {
        problems.push(`${br.id} 的值「${br.value || '空'}」不是数值，ngspice 无法处理（请填 10kΩ / 5V 这类具体值）`)
        return false
      }
      return true
    }

    switch (br.type) {
      case 'R':
      case 'C':
      case 'L':
        if (!need()) break
        lines.push(`${name} ${a} ${b} ${spiceNum(val)}`)
        break

      case 'V': {
        const rawV = String(br.value || '').trim()
        if (WAVEFORM_RE.test(rawV) || AC_SOURCE_RE.test(rawV)) {
          // PULSE/SIN 这类波形和 AC 激励原样交给 SPICE ——
          // 瞬态要有变化的激励，交流分析要有非零的 AC 幅度，否则曲线是平的/贴地
          lines.push(`${name} ${a} ${b} ${rawV.replace(/，/g, ',')}`)
          break
        }
        if (!need()) break
        // 极性已经由 refDirV 折算进 br.a/br.b：br.a 就是 + 端
        lines.push(`${name} ${a} ${b} DC ${spiceNum(val)}`)
        break
      }

      case 'I': {
        const rawI = String(br.value || '').trim()
        if (WAVEFORM_RE.test(rawI) || AC_SOURCE_RE.test(rawI)) {
          lines.push(`${name} ${b} ${a} ${rawI.replace(/，/g, ',')}`)
          break
        }
        if (!need()) break
        // 方向要翻：SPICE 的电流是「从 n+ 经源内部流向 n-」，
        // 即外部电流 n- → n+。而这里 a→b 为正，所以写成 b a。
        lines.push(`${name} ${b} ${a} DC ${spiceNum(val)}`)
        break
      }

      case 'D': {
        const vf = firstNumber(br.value)
        const vfd = vf !== null && vf > 0 && vf < 5 ? vf : 0.7
        if (vf === null) notes.push(`${br.id} 没填压降，按硅管 0.7V 建模`)
        lines.push(`${name} ${a} ${b} MD_${br.id}`)
        models.push(`.model MD_${br.id} D(Is=${spiceNum(diodeSaturationCurrent(vfd))} N=1)`)
        probes.push(`@${name.toLowerCase()}[id]`, `@${name.toLowerCase()}[vd]`)
        break
      }

      case 'VCVS':
      case 'VCCS': {
        const ctrl = topo.branches.find((x) => x.id === (br.props && br.props.ctrl))
        if (!ctrl) {
          problems.push(`${br.id} 没有指定控制量（props.ctrl），spice 无法建方程`)
          break
        }
        const gainRaw = br.props && br.props.gain !== undefined && br.props.gain !== ''
          ? br.props.gain : br.value
        const gain = num(gainRaw)
        if (gain === null) {
          problems.push(`${br.id} 的增益「${gainRaw || '空'}」不是数值`)
          break
        }
        lines.push(`${name} ${a} ${b} ${S(ctrl.a)} ${S(ctrl.b)} ${spiceNum(gain)}`)
        break
      }

      case 'CCVS':
      case 'CCCS': {
        const ctrl = topo.branches.find((x) => x.id === (br.props && br.props.ctrl))
        if (!ctrl) {
          problems.push(`${br.id} 没有指定控制量（props.ctrl）`)
          break
        }
        if (ctrl.type !== 'V') {
          problems.push(`${br.id} 的流控量取自 ${ctrl.id}（不是电压源），SPICE 需额外插 0V 采样源，暂不支持`)
          break
        }
        const gainRaw = br.props && br.props.gain !== undefined && br.props.gain !== ''
          ? br.props.gain : br.value
        const gain = num(gainRaw)
        if (gain === null) {
          problems.push(`${br.id} 的增益「${gainRaw || '空'}」不是数值`)
          break
        }
        lines.push(`${name} ${a} ${b} ${spiceName(ctrl.id, ctrl.type)} ${spiceNum(gain)}`)
        break
      }

      case 'SW': {
        const closed = /闭合|导通|合|on|close|^1$/i.test(String(br.value || '').trim())
        lines.push(`RSW_${br.id} ${a} ${b} ${closed ? '1e-3' : '1e9'}`)
        notes.push(`${br.id}（开关）按欧姆近似：${closed ? '闭合 1mΩ' : '断开 1GΩ'}`)
        break
      }

      default:
        problems.push(`${br.id} 的类型 ${br.type} 没有 SPICE 等价物`)
    }
  }

  // ── 三端器件：三极管 / MOS / 运放 ───────────────────────
  for (const comp of doc.components || []) {
    if (!comp || !comp.type) continue
    if (['NPN', 'PNP', 'NMOS', 'PMOS', 'OP'].includes(comp.type) && !SAFE_SPICE_ID.test(String(comp.id))) {
      problems.push(`${comp.id} 的位号含非法字符（只允许字母、数字、下划线），无法写进 SPICE 网表`)
      continue
    }

    if (comp.type === 'NPN' || comp.type === 'PNP') {
      const c = termNet(comp.id, 'C')
      const b = termNet(comp.id, 'B')
      const e = termNet(comp.id, 'E')
      if (!c || !b || !e) {
        problems.push(`${comp.id} 有引脚未连接，无法仿真`)
        continue
      }
      const rawGain = comp.props && comp.props.gain !== undefined && comp.props.gain !== ''
        ? comp.props.gain : comp.value
      const beta = num(rawGain)
      const bf = beta !== null && beta > 0 ? beta : 100
      if (beta === null) notes.push(`${comp.id} 没填 β，按 100 建模`)
      const name = spiceName(comp.id, comp.type)
      // SPICE 的 BJT 节点顺序固定是 C B E
      lines.push(`${name} ${S(c)} ${S(b)} ${S(e)} MQ_${comp.id}`)
      models.push(`.model MQ_${comp.id} ${comp.type} (BF=${spiceNum(bf)} IS=${spiceNum(1.73e-15)})`)
      const n = name.toLowerCase()
      probes.push(`@${n}[ic]`, `@${n}[ib]`, `@${n}[vbe]`, `@${n}[vbc]`)
      continue
    }

    if (comp.type === 'NMOS' || comp.type === 'PMOS') {
      const d = termNet(comp.id, 'D')
      const g = termNet(comp.id, 'G')
      const s = termNet(comp.id, 'S')
      if (!d || !g || !s) {
        problems.push(`${comp.id} 有引脚未连接，无法仿真`)
        continue
      }
      const rawVth = comp.props && comp.props.vth !== undefined && comp.props.vth !== ''
        ? comp.props.vth : comp.value
      const vthRaw = firstNumber(rawVth)
      const vth = vthRaw === null ? (comp.type === 'PMOS' ? -2 : 2) : vthRaw
      if (vthRaw === null) notes.push(`${comp.id} 没填 Vth，按 ${vth}V 建模`)
      const rawKp = comp.props && comp.props.kp !== undefined && comp.props.kp !== ''
        ? comp.props.kp : null
      // KP 也可以直接写在参数框里（"Vth=2V KP=1m"），画布不强制用户去另一个字段填
      let kp = num(rawKp)
      if (kp === null) {
        const m = /KP\s*=\s*([^\s,;，；]+)/i.exec(String(comp.value || ''))
        if (m) kp = num(m[1])
      }
      if (kp === null) notes.push(`${comp.id} 没填跨导系数 KP，按 ${DEFAULT_MOS_KP} A/V² 建模`)
      const name = spiceName(comp.id, comp.type)
      // SPICE 的 MOS 节点顺序固定是 D G S B；画布没有衬底引脚，衬底接源极
      lines.push(`${name} ${S(d)} ${S(g)} ${S(s)} ${S(s)} MM_${comp.id}`)
      models.push(`.model MM_${comp.id} ${comp.type} (VTO=${spiceNum(vth)} KP=${spiceNum(kp === null ? DEFAULT_MOS_KP : kp)})`)
      const n = name.toLowerCase()
      probes.push(`@${n}[id]`, `@${n}[vgs]`, `@${n}[vds]`, `@${n}[vbs]`)
      continue
    }

    if (comp.type === 'OP') {
      const out = termNet(comp.id, 'out')
      const plus = termNet(comp.id, '+')
      const minus = termNet(comp.id, '-')
      if (!out || !plus || !minus) {
        problems.push(`${comp.id} 有引脚未连接，无法仿真`)
        continue
      }
      lines.push(`E${comp.id} ${S(out)} 0 ${S(plus)} ${S(minus)} 1e6`)
      notes.push(`${comp.id}（理想运放）用 1e6 增益的压控电压源近似；输出对地求值`)
    }
  }

  // ── 变压器：互感近似 ────────────────────────────────────
  for (const tr of topo.transformers || []) {
    const k = parseRatio(tr.ratio)
    if (k === null) {
      problems.push(`${tr.id} 匝比「${tr.ratio || ''}」无法解析，请填成 n1:n2`)
      continue
    }
    // 同名端在 s1 侧时正接；异侧时把次级两端对调
    const opposite = tr.comp && tr.comp.props && tr.comp.props.dot === 'opposite'
    const sA = S(opposite ? tr.s2 : tr.s1)
    const sB = S(opposite ? tr.s1 : tr.s2)
    lines.push(`LT_${tr.id}_p ${S(tr.p1)} ${S(tr.p2)} 1`)
    lines.push(`LT_${tr.id}_s ${sA} ${sB} ${spiceNum(k * k)}`)
    lines.push(`K${tr.id} LT_${tr.id}_p LT_${tr.id}_s 1`)
    notes.push(`${tr.id}（变压器）用 1H 励磁电感的互感近似，励磁电流不为零`)
  }

  const abort = (message) => {
    problems.push(message)
    return { cir: '', probes: [], notes, problems, files: [], vectors: [], xName: '', analysis }
  }

  if (problems.length) return abort('（元件参数有问题，见上）')

  lines.push('')
  lines.push(...models)
  lines.push('')

  let xName = ''
  const vectors = []
  lines.push('.control')

  if (spec.kind === 'op') {
    lines.push('op')
    lines.push('print all')
    for (const p of probes) lines.push(`print ${p}`)
  } else {
    const vecs = nodeVectors(topo)
    if (!vecs.length) return abort('电路里没有非参考节点，无法做扫描分析')

    if (spec.kind === 'dc') {
      const src = topo.branches.find((b) => b.id === spec.source)
      if (!src) return abort(`扫描源 ${spec.source} 不在电路里`)
      if (src.type !== 'V' && src.type !== 'I') {
        return abort(`扫描源 ${spec.source} 必须是电压源或电流源（当前是 ${src.type}）`)
      }
      lines.push(`dc ${spiceName(src.id, src.type)} ${spiceNum(spec.start)} ${spiceNum(spec.stop)} ${spiceNum(spec.step)}`)
      xName = spec.source
    } else if (spec.kind === 'tran') {
      lines.push(`tran ${spiceNum(spec.step)} ${spiceNum(spec.stop)}`)
      xName = 'time'
    } else {
      lines.push(`ac ${spec.scale} ${spec.points} ${spiceNum(spec.start)} ${spiceNum(spec.stop)}`)
      xName = 'frequency'
    }

    // 一个向量一个文件。wrdata 多向量时 scale 列会重复，列数还随实数/复数变化；
    // 分开写每份固定 2 列（实数）或 3 列（复数），解析不用猜。
    vecs.forEach((vec, i) => {
      const name = `d${i}.txt`
      lines.push(`wrdata ${name} ${vec}`)
      files.push(name)
      vectors.push(vec)
    })
  }

  lines.push('.endc')
  lines.push('.end')

  return { cir: lines.join('\n'), probes, notes, problems, files, vectors, xName, analysis }
}

/* ── 工作状态判定 ─────────────────────────────────────────── */

/** 拓扑里有没有需要迭代的非线性器件 */
const NONLINEAR_TYPES = new Set(['D', 'NPN', 'PNP', 'NMOS', 'PMOS'])

export function hasNonlinear(topo) {
  if (!topo) return false
  return (topo.branches || []).some((b) => NONLINEAR_TYPES.has(b.type)) ||
    (topo.terminals || []).some((t) => NONLINEAR_TYPES.has(t.type))
}

/** 工程记法：0.00376 -> 3.76m */
function si(v, unit = '') {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  const a = Math.abs(v)
  if (a === 0) return `0${unit}`
  const scales = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'μ'], [1e-9, 'n'], [1e-12, 'p']]
  for (const [s, p] of scales) {
    if (a >= s) return `${parseFloat((v / s).toPrecision(4))}${p}${unit}`
  }
  return `${v.toExponential(3)}${unit}`
}

/**
 * 把 ngspice 的器件参数翻成「工作区」结论。
 *
 * 这里只做判据，不做重新求解：数值来自 ngspice 的 .op，判据是器件模型的边界条件。
 * 每条都带上依据的数值，方便人复核 —— 结论错了要能一眼看出是哪条判据错了。
 *
 * @param {object} doc      画布文档（取 Vth / β 等参数）
 * @param {object} devices  ngspice 解析出的器件量，key 已小写
 */
export function describeOperatingPoints(doc, devices) {
  const out = []
  const devs = devices || {}

  for (const comp of doc.components || []) {
    if (!comp || !NONLINEAR_TYPES.has(comp.type)) continue
    const d = devs[String(comp.id).toLowerCase()]
    if (!d) continue

    if (comp.type === 'D') {
      const id = d.id ?? 0
      const vd = d.vd ?? null
      const on = Math.abs(id) > 1e-9
      out.push({
        id: comp.id,
        type: 'D',
        state: on ? '导通' : '截止',
        detail: `v_D=${si(vd, 'V')}，i_D=${si(id, 'A')}`,
        basis: on ? 'i_D > 0，正向导通' : 'i_D ≈ 0，反向截止',
      })
      continue
    }

    if (comp.type === 'NPN' || comp.type === 'PNP') {
      const pnp = comp.type === 'PNP'
      const ic = d.ic ?? null
      const ib = d.ib ?? null
      const vbe = d.vbe ?? null
      const vbc = d.vbc ?? null
      // PNP 的电流与电压极性整体取反后再用同一套判据
      const s = pnp ? -1 : 1
      const icA = ic === null ? null : ic * s
      const ibA = ib === null ? null : ib * s
      const vbeA = vbe === null ? null : vbe * s
      const vbcA = vbc === null ? null : vbc * s

      let state
      let basis
      if (icA !== null && ibA !== null && Math.abs(icA) < 1e-12 && Math.abs(ibA) < 1e-12) {
        state = '截止'
        basis = 'i_B ≈ 0 且 i_C ≈ 0，两个结都未正偏'
      } else if (vbcA !== null && vbcA > 0) {
        state = '饱和'
        basis = 'v_BC > 0，集电结正偏'
      } else {
        state = '放大区'
        basis = 'v_BE > 0 且 v_BC < 0，发射结正偏、集电结反偏'
      }
      const beta = icA !== null && ibA && Math.abs(ibA) > 1e-15 ? icA / ibA : null
      out.push({
        id: comp.id,
        type: comp.type,
        state,
        detail: `v_BE=${si(vbe, 'V')}，v_BC=${si(vbc, 'V')}，i_C=${si(ic, 'A')}，i_B=${si(ib, 'A')}` +
          (beta === null ? '' : `，β=${parseFloat(beta.toPrecision(4))}`),
        basis,
      })
      continue
    }

    if (comp.type === 'NMOS' || comp.type === 'PMOS') {
      const pmos = comp.type === 'PMOS'
      const vgs = d.vgs ?? null
      const vds = d.vds ?? null
      const id = d.id ?? null
      const rawVth = comp.props && comp.props.vth !== undefined && comp.props.vth !== ''
        ? comp.props.vth : comp.value
      const vthNum = firstNumber(rawVth)
      const vth = vthNum === null ? (pmos ? -2 : 2) : vthNum

      const vgsA = vgs === null ? null : vgs * (pmos ? -1 : 1)
      const vdsA = vds === null ? null : vds * (pmos ? -1 : 1)
      const vthA = vth * (pmos ? -1 : 1)
      const ov = vgsA === null ? null : vgsA - vthA

      let state
      let basis
      if (ov === null || ov <= 0) {
        state = '截止'
        basis = `v_GS ${si(vgsA, 'V')} ≤ Vth ${si(vthA, 'V')}`
      } else if (vdsA !== null && vdsA < ov) {
        state = '可变电阻区'
        basis = `v_DS ${si(vdsA, 'V')} < v_GS − Vth ${si(ov, 'V')}`
      } else {
        state = '饱和区'
        basis = `v_DS ${si(vdsA, 'V')} ≥ v_GS − Vth ${si(ov, 'V')}`
      }
      out.push({
        id: comp.id,
        type: comp.type,
        state,
        detail: `v_GS=${si(vgs, 'V')}，v_DS=${si(vds, 'V')}，i_D=${si(id, 'A')}`,
        basis,
      })
    }
  }

  return out
}

/* ── 扫描/瞬态结果处理 ────────────────────────────────────── */

/**
 * 解析 wrdata 的文本输出。
 * 实数分析每行 [x, y]；交流分析每行 [x, re, im]，由调用方按 analysis 区分。
 */
export function parseWrdata(text) {
  const rows = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    const nums = t.split(/\s+/).map(Number)
    if (!nums.length || nums.some((n) => !Number.isFinite(n))) continue
    rows.push(nums)
  }
  return rows
}

/** 等间隔降采样，保留首尾点（返回给模型的数据不能是一条几万点的表） */
export function downsample(points, max = 80) {
  if (!Array.isArray(points) || points.length <= max) return points || []
  const out = []
  const step = (points.length - 1) / (max - 1)
  for (let i = 0; i < max; i++) out.push(points[Math.round(i * step)])
  return out
}

/** 一条曲线的概览：极值、首尾。曲线太长时，这几行比原始数据更有用 */
export function summarize(points, column = 1) {
  const ys = points.map((p) => p[column]).filter((v) => Number.isFinite(v))
  if (!ys.length) return null
  let min = ys[0]
  let max = ys[0]
  for (const v of ys) {
    if (v < min) min = v
    if (v > max) max = v
  }
  return {
    min: parseFloat(min.toPrecision(6)),
    max: parseFloat(max.toPrecision(6)),
    start: parseFloat(ys[0].toPrecision(6)),
    final: parseFloat(ys[ys.length - 1].toPrecision(6)),
  }
}

/* ── 最终提示词 ───────────────────────────────────────────── */

export const DEFAULT_TEMPLATE = {
  role: '你是一位电路分析专家，擅长把一道结构化的电路题完整求解出来。',
  rules: [
    '先核对拓扑是否与题干自洽；若发现矛盾，明确指出，并以题干文字为准。',
    '求解方法自行选择，不必拘泥于给出的 MNA 方程。',
    '每一步注明依据（KCL/KVL/元件约束/器件假设）。',
    '最终结果给出数值、单位，保留 3 位有效数字；若为符号题则给出符号表达式。',
  ],
}

/**
 * 渲染电路描述。
 * template 传 null 时只输出电路本身（节点、支路、方程、求解结果），
 * 不带任何「你是专家，请按 1234 步解题」之类的指令 —— 插件不该替调用方决定用途。
 */
export function renderPrompt(doc, topo, eqs, template = DEFAULT_TEMPLATE, solution = null) {
  const T = template
  const out = []

  if (T) {
    out.push(T.role)
    out.push('')
    out.push('下面是一道电路题的结构化描述。原题图片没有随附，全部信息都在文字里；')
    out.push('图中的元件位置关系已转成连接关系，请以连接关系为准。')
    out.push('')
  }

  const title = (doc.title || '').trim()
  if (title) {
    out.push('## 题干')
    out.push(title)
    out.push('')
  }

  out.push('## 电路拓扑')
  out.push(
    `共 ${topo.stats.nodeCount} 个节点（含参考地 GND）、${topo.stats.branchCount} 条二端支路` +
    (topo.stats.transformerCount ? `、${topo.stats.transformerCount} 台理想变压器` : '') +
    `、${topo.stats.independentLoops} 个独立回路。`,
  )
  out.push('')
  out.push('| 节点 | 相连引脚 |')
  out.push('|---|---|')
  for (const net of topo.nets) {
    out.push(`| ${net.id}${net.isGnd ? ' ★' : ''} | ${netPinsText(net) || '—'} |`)
  }
  out.push('')

  out.push('| 支路 | 类型 | 参数 | 连接 | 题面符号 |')
  out.push('|---|---|---|---|---|')
  for (const br of topo.branches) {
    const sym = []
    if (br.symbolV) sym.push('电压 ' + br.symbolV)
    if (br.symbolI) sym.push('电流 ' + br.symbolI)
    out.push(`| ${br.id} | ${TYPE_NAME[br.type] || br.type} | ${branchValue(br)} | ${branchConnection(br)} | ${sym.join('，') || '—'} |`)
  }
  // 题面符号：题目里用 I1、u_L 这些名字，必须明确告诉下游模型它们对应哪个量
  const symLines = []
  for (const br of topo.branches) {
    if (br.symbolV) {
      symLines.push(`- ${br.symbolV}：${br.id} 两端的电压，+ 极在 ${br.a} 侧，即 ${br.symbolV} = ${vdiff(br.a, br.b)}`)
    }
    if (br.symbolI) {
      let expr = null
      if (br.type === 'R') expr = `(${vdiff(br.a, br.b)})/${br.id}`
      else if (VOLTAGE_TYPE.has(br.type) || br.type === 'D') expr = iOf(br)
      else if (br.type === 'I') expr = `${br.id}`
      if (expr) {
        symLines.push(`- ${br.symbolI}：${br.id} 的电流，正方向 ${br.a} → ${br.b}，即 ${br.symbolI} = ${expr}`)
      }
    }
  }
  if (symLines.length) {
    out.push('## 题面符号')
    out.push('题目里出现的记号对应下面这些量，解题时请直接用题目的记号作答：')
    out.push('')
    for (const line of symLines) out.push(line)
    out.push('')
  }

  const labelledWires = (doc.wires || []).filter((w) => w && w.label)
  if (labelledWires.length) {
    out.push('')
    out.push('导线上标注的电流（题目里的记号）：')
    for (const w of labelledWires) {
      const ends = wireRealEnds(doc, w)
      const ra = `${ends.a.comp}.${ends.a.pin}`
      const rb = `${ends.b.comp}.${ends.b.pin}`
      const dirText = w.dir === -1 ? `由 ${rb} 指向 ${ra}` : `由 ${ra} 指向 ${rb}`
      out.push(`- ${w.label}：标在 ${ra} — ${rb} 这段导线上，${dirText}`)
    }
  }

  if (topo.transformers && topo.transformers.length) {
    out.push('')
    out.push('变压器：')
    for (const tr of topo.transformers) {
      const dot = tr.comp && tr.comp.props && tr.comp.props.dot === 'opposite' ? 'opposite' : 'same'
      out.push(`- ${tr.id}：理想变压器，匝比 ${tr.ratio || '?'}，初级 p1→${tr.p1}、p2→${tr.p2}，次级 s1→${tr.s1}、s2→${tr.s2}；同名端在 ${dot === 'opposite' ? 'p1 与 s2 侧（异侧，即初级端子与次级下端为同名端）' : 'p1 与 s1 侧（同侧）'}`)
    }
  }
  if (topo.terminals.length) {
    out.push('')
    out.push('多端器件引脚：')
    for (const t of topo.terminals) {
      out.push(`- ${t.comp}.${t.pin}（${TYPE_NAME[t.type] || t.type}）→ 节点 ${t.net}`)
    }
  }
  out.push('')

  if (eqs && (eqs.kcl.length || eqs.constraints.length)) {
    out.push('## 已生成的方程（未化简，供参考）')
    out.push(`未知量：${eqs.unknowns.join('、')}`)
    out.push('')
    for (const k of eqs.kcl) out.push(`- ${k.text}`)
    for (const c of eqs.constraints) out.push(`- ${c}`)
    out.push('')
    out.push('符号约定：v_N 表示节点 N 对参考地的电压；支路表里 "A → B" 表示该元件电流的参考方向（A 到 B），')
    out.push('v_X 表示该元件在 A 侧相对 B 侧的电压（即 + 极在 A 侧）。这些参考方向是题目或画图时指定的，不是计算结果。')
    out.push('')
  }

  if (topo.warnings.length) {
    out.push('## 需要注意')
    for (const w of topo.warnings) out.push(`- ${w}`)
    out.push('')
  }

  // 扫描/瞬态的结果是曲线，不是一组工作点，单独一段
  if (solution && solution.ok && Array.isArray(solution.series) && solution.series.length) {
    const fmt = (v) => (Number.isFinite(v) ? String(parseFloat(v.toPrecision(4))) : '—')
    out.push(`## 求解器结果（ngspice ${solution.analysis} 分析）`)
    out.push(`横轴：${solution.xName}。下面每条曲线给出概览和少量采样点 ——`)
    out.push('这是仿真结果，不是推导过程，请当作一次独立校验；与你的推导不一致时，先查网表和器件参数。')
    out.push('')
    for (const s of solution.series) {
      const sm = s.summary || {}
      out.push(`### ${s.name}（共 ${s.totalPoints} 点）`)
      out.push(`- 最小 ${fmt(sm.min)}，最大 ${fmt(sm.max)}，起始 ${fmt(sm.start)}，末值 ${fmt(sm.final)}`)
      const sample = downsample(s.points, 6)
      const isAc = s.points[0] && s.points[0].length === 3
      out.push(`- 采样${isAc ? ' [x, 幅度, 相位°]' : ' [x, y]'}：` +
        sample.map((p) => `(${p.map(fmt).join(', ')})`).join(' '))
      out.push('')
    }
  }

  if (solution && solution.ok && solution.solutions && Object.keys(solution.solutions).length) {
    const spice = solution.engine === 'spice'
    out.push('## 求解器结果（独立校验用）')
    out.push(spice
      ? '下面这些量由 ngspice 对上面这份网表求直流工作点得到，不是推导过程。请把它当作一次独立校验：'
      : '下面这些量由 sympy 对上面这份网表直接求解得到，不是推导过程。请把它当作一次独立校验：')
    out.push('- 与你的推导一致 → 可以放心采用；')
    out.push('- 不一致 → 请明确指出分歧在哪一步，并判断谁更可能对。注意求解器只会忠实地解这份网表，')
    out.push('  如果网表本身画错了，它会给出一个精确但错误的答案；这种情形下以物理判断为准。')
    out.push('')
    for (const [name, value] of Object.entries(solution.solutions)) {
      out.push(`- ${name} = ${value}`)
    }

    // 非线性的价值有一半在「它落在哪个工作区」，只给电压电流是不够的
    if (spice && Array.isArray(solution.operatingPoints) && solution.operatingPoints.length) {
      out.push('')
      out.push('器件工作状态（按器件模型边界条件判定，判据附在每行后面）：')
      for (const p of solution.operatingPoints) {
        out.push(`- ${p.id}（${p.type}）：${p.state}。${p.detail}；判据：${p.basis}`)
      }
    }

    if (solution.domain === 's') {
      out.push('')
      out.push('以上是拉普拉斯域（s 域）结果。若题目为正弦稳态，令 s = jω；若为直流，令 s = 0。')
    } else if (spice) {
      out.push('')
      out.push('以上是直流工作点（.op）的数值解，只对数值参数成立；换一组参数要重算。')
    }
    out.push('')
  }

  if (T) {
    out.push('## 请完成')
    T.rules.forEach((r, idx) => out.push(`${idx + 1}. ${r}`))
  }

  return out.join('\n')
}

/* ── 一次性构建 ───────────────────────────────────────────── */

export function build(doc) {
  const topo = buildTopology(doc)
  const eqs = buildEquations(topo, doc)
  return { topo, eqs }
}

/* ── 导出给符号求解器 ─────────────────────────────────────── */

/** 从给人看的方程文本里剥出纯方程（去掉 "KCL(v_N1)：" 这类前缀） */
function stripLabel(text) {
  const i = String(text).lastIndexOf('：')
  return i >= 0 ? String(text).slice(i + 1).trim() : String(text)
}

/** sympy 标识符只认字母数字下划线，引脚名里的 +/- 会毁掉解析 */
function sanitizeNames(text) {
  return String(text).replace(/_\+/g, '_p').replace(/_-/g, '_n')
}

export function collectEquations(topo, eqs) {
  const equations = []

  for (const k of eqs.kcl) {
    const body = sanitizeNames(stripLabel(k.text))
    if (body.includes('无电流支路')) continue
    if (body.includes('=')) equations.push(body)
  }

  for (const c of eqs.constraints) {
    const body = sanitizeNames(stripLabel(c))
    // 一段约束里可能塞了多条方程（如运放虚断），也可能全是提示性文字
    for (const part of body.split(/[，,；;]/)) {
      const t = part.trim()
      if (!t.includes('=')) continue
      if (/假设|导通时|截止时|不满足|需先判断/.test(t)) continue
      equations.push(t)
    }
  }

  // 数值参数（10kΩ、5V）要连同取值一起交出去，否则 sympy 会把 R1 当成自由符号，
  // 解出来的就是 5*R2/(R1+R2) 这种带符号的式子，而不是 2.5V。
  const substitutions = {}
  for (const br of topo.branches) {
    // 独立源的值走约束方程，不能当参数替换 ——
    // 否则支路 id 叫 I1 时，substitutions 里的 I1=0.001 会把「电流未知量 I1」直接替换掉，
    // 方程悄悄变成恒等式，解出来是错的但看起来很正常。
    if (br.type === 'V' || br.type === 'I') continue
    const name = paramName(br)
    const value = parseValue(br.value)
    if (value !== null) substitutions[name] = value
  }

  return {
    equations,
    unknowns: eqs.unknowns.map(sanitizeNames),
    substitutions,
  }
}

/** 把解按拓扑里的量名整理回可读形式 */
export function describeSolution(solution) {
  if (!solution || !solution.solutions) return ''
  const lines = []
  for (const [name, value] of Object.entries(solution.solutions)) {
    lines.push(`${name} = ${value}`)
  }
  return lines.join('\n')
}
