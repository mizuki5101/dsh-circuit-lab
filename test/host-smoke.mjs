/**
 * 宿主侧冒烟测试：不需要真的装进 DSH，用一个假 ctx 把 apply() 跑起来，
 * 然后直接调用注册进去的路由处理函数，检查行为。
 *
 *   node test/host-smoke.mjs
 */

import { apply } from '../lib/index.js'
import { applyParameterHints } from '../web/extract.js'
import { emitSpice, renderPrompt } from '../web/netlist.js'

const routes = []
const handlers = {}
const registered = []
const disposed = []

const agent = {
  id: 'sess-1',
  ctx: {
    tools: {
      register(definition) {
        registered.push(definition)
        return () => disposed.push(definition.name)
      },
    },
  },
}

const ctx = {
  get(key) {
    if (key === 'webServer') {
      return {
        register(route) {
          routes.push(route)
          return () => {}
        },
      }
    }
    if (key === 'agents') return { list: () => [agent] }
    return undefined
  },
  effect(fn) {
    const cleanup = fn()
    if (typeof cleanup === 'function') handlers.__cleanup = cleanup
  },
  on(event, fn) {
    handlers[event] = fn
    return () => { delete handlers[event] }
  },
  logger: { warn() {}, debug() {}, info() {} },
}

apply(ctx, { trace: false })

/* ── 断言工具 ─────────────────────────────────────────────── */

let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`PASS  ${name}${extra ? '   ' + extra : ''}`) }
  else { fail++; console.log(`FAIL  ${name}${extra ? '   ' + extra : ''}`) }
}

const findRoute = (path) => routes.find((r) => r.path === path)

function fakeRes() {
  const res = {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers || {}) },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk) },
  }
  return res
}

function fakeReq(body) {
  const listeners = {}
  const req = {
    method: 'POST',
    headers: {},
    on(event, fn) { (listeners[event] ||= []).push(fn) },
    pipe() {},
  }
  setImmediate(() => {
    if (body !== undefined) (listeners.data || []).forEach((fn) => fn(JSON.stringify(body)))
    ;(listeners.end || []).forEach((fn) => fn())
  })
  return req
}

/* ── 1. 路由注册 ──────────────────────────────────────────── */

ok('注册了 app 静态路由', !!findRoute('/circuit-lab/app'))
ok('注册了 sync 路由', !!findRoute('/circuit-lab/sync'))
ok('注册了 tool 路由', !!findRoute('/circuit-lab/tool'))
ok('注册了 solve 路由', !!findRoute('/circuit-lab/solve'))

/* ── 2. 默认不注册任何工具 ───────────────────────────────── */

ok('初始状态没有注册工具', registered.length === 0, `registered=${registered.length}`)

/* ── 3. 开启工具 ─────────────────────────────────────────── */

const toolRoute = findRoute('/circuit-lab/tool')
{
  const res = fakeRes()
  const req = fakeReq({ sessionId: 'sess-1', enabled: true })
  await toolRoute.handler(req, res)
  await new Promise((r) => setTimeout(r, 10))
  ok('开启后注册了 circuit_solve', registered.length === 1 && registered[0].name === 'circuit_solve')
  ok('返回值 ok', JSON.parse(res.body).ok === true, res.body)
}

/* ── 4. 对话开始前关闭 → 撤销 ───────────────────────────── */

{
  const res = fakeRes()
  const req = fakeReq({ sessionId: 'sess-1', enabled: false })
  await toolRoute.handler(req, res)
  await new Promise((r) => setTimeout(r, 10))
  ok('未开始对话时关闭会撤销工具', disposed.length === 1, `disposed=${disposed.length}`)
}

/* ── 5. 对话已开始后关闭 → 保留 ─────────────────────────── */

{
  // 重新开
  const res1 = fakeRes()
  await toolRoute.handler(fakeReq({ sessionId: 'sess-1', enabled: true }), res1)
  await new Promise((r) => setTimeout(r, 10))

  // 模拟模型发起过一次请求
  handlers['agent/request']?.({ agent })
  ok('agent/request 有监听', typeof handlers['agent/request'] === 'function')

  const before = disposed.length
  const res2 = fakeRes()
  await toolRoute.handler(fakeReq({ sessionId: 'sess-1', enabled: false }), res2)
  await new Promise((r) => setTimeout(r, 10))
  const parsed = JSON.parse(res2.body)
  ok('对话开始后关闭不撤销', disposed.length === before, `disposed ${before} -> ${disposed.length}`)
  ok('返回值标记 kept', parsed.kept === true, res2.body)
}

/* ── 6. 同步电路文档 ─────────────────────────────────────── */

{
  const doc = {
    title: '分压',
    components: [
      { id: 'V1', type: 'V', value: '5V', x: 0, y: 0 },
      { id: 'R1', type: 'R', value: '10kΩ', x: 0, y: 0 },
      { id: 'R2', type: 'R', value: '10kΩ', x: 0, y: 0 },
      { id: 'G1', type: 'GND', x: 0, y: 0 },
    ],
    wires: [
      { a: { comp: 'V1', pin: '+' }, b: { comp: 'R1', pin: '1' } },
      { a: { comp: 'V1', pin: '-' }, b: { comp: 'G1', pin: '0' } },
      { a: { comp: 'R1', pin: '2' }, b: { comp: 'R2', pin: '1' } },
      { a: { comp: 'R2', pin: '2' }, b: { comp: 'G1', pin: '0' } },
    ],
  }
  const res = fakeRes()
  await findRoute('/circuit-lab/sync').handler(fakeReq({ sessionId: 'sess-1', doc }), res)
  await new Promise((r) => setTimeout(r, 10))
  ok('sync 接受电路文档', JSON.parse(res.body).ok === true)

  const stateRes = fakeRes()
  await findRoute('/circuit-lab/state').handler(
    { method: 'GET', headers: {}, url: '/circuit-lab/state?sessionId=sess-1' },
    stateRes,
  )
  const st = JSON.parse(stateRes.body).value
  ok('state 报告已有电路', st.hasDoc === true, JSON.stringify(st))
}

/* ── 7. 工具能解出画布上的电路 ───────────────────────────── */

{
  const def = registered[0]
  const result = await def.execute({}, { agent })
  ok('circuit_solve 不传参数时用画布电路', !!result.solutions, JSON.stringify(result).slice(0, 160))
  const values = result.solutions || {}
  ok('分压解出 v_N2 = 2.5', String(values.v_N2 || '').includes('2.5'), values.v_N2)
  ok('返回值带网表描述', typeof result.netlist === 'string' && result.netlist.includes('R1'), (result.netlist || '').slice(0, 60))
}

/* ── 8. 模型自带 netlist ─────────────────────────────────── */

{
  const def = registered[0]
  const custom = {
    nodes: ['A', 'B'],
    ground: 'GND',
    branches: [
      { id: 'V1', type: 'V', value: '3', a: 'B', b: 'GND' },
      { id: 'R1', type: 'R', value: '1k', a: 'B', b: 'GND' },
      { id: 'I1', type: 'I', value: '1e-3', a: 'A', b: 'B' },
    ],
  }
  const result = await def.execute({ netlist: custom }, { agent })
  // 以前这条只断言「有响应」，等于什么都没测 —— 路径整条坏掉也能过。
  // 现在要求真的解出东西，且电压源的值进了方程（接地的对面节点应为 3V）。
  // TODO 已记录：解出的量名是内部 v_N1，不是模型传入的节点名 A/B，需要做一层名字映射。
  const sol = result.solutions || {}
  const vals = Object.values(sol).map(String)
  ok('自带 netlist 能解出结果', Object.keys(sol).length > 0, JSON.stringify(sol).slice(0, 120))
  ok('自带 netlist 的源值进方程', vals.some((v) => v.startsWith('3')), JSON.stringify(sol).slice(0, 120))
}

/* ── 8b. 模型自带网表里的三端器件（pins 形式）─────────────── */

{
  const def = registered[0]
  const result = await def.execute({
    netlist: {
      ground: 'GND',
      branches: [
        { id: 'VCC', type: 'V', value: '12', a: 'vcc', b: 'GND' },
        { id: 'RC', type: 'R', value: '3k', a: 'vcc', b: 'C' },
        { id: 'RB', type: 'R', value: '300k', a: 'vcc', b: 'B' },
        { id: 'Q1', type: 'NPN', value: 'β=100', pins: { C: 'C', B: 'B', E: 'GND' } },
      ],
    },
  }, { agent })
  const sol = result.solutions || {}
  ok('三端器件能用 pins 表达', !!sol.v_C && !!sol.v_B, JSON.stringify(sol).slice(0, 140))
  ok('三端解出放大区', (result.operatingPoints || []).find((p) => p.id === 'Q1')?.state === '放大区',
    JSON.stringify(result.operatingPoints || []).slice(0, 120))
  ok('i_C 约 3.76mA', Math.abs(parseFloat(sol.i_Q1_C) - 0.00376) < 2e-4, String(sol.i_Q1_C))

  // 只给 a/b 而不给第三脚，必须明确报错，不能静默丢引脚
  const bad = await def.execute({
    netlist: {
      ground: 'GND',
      branches: [
        { id: 'V1', type: 'V', value: '1', a: 'A', b: 'GND' },
        { id: 'Q1', type: 'NPN', value: 'β=100', a: 'A', b: 'GND' },
      ],
    },
  }, { agent })
  ok('三端器件缺脚要报错', /有 3 个引脚/.test(bad.error || ''), String(bad.error).slice(0, 100))
}

/* ── 9. 非线性：二极管自动切到 ngspice ───────────────────── */

{
  const doc = {
    title: '二极管钳位',
    components: [
      { id: 'V1', type: 'V', value: '5V', x: 0, y: 0 },
      { id: 'R1', type: 'R', value: '1k', x: 0, y: 0 },
      { id: 'D1', type: 'D', value: '0.7V', x: 0, y: 0 },
      { id: 'G1', type: 'GND', x: 0, y: 0 },
    ],
    wires: [
      { a: { comp: 'V1', pin: '+' }, b: { comp: 'R1', pin: '1' } },
      { a: { comp: 'V1', pin: '-' }, b: { comp: 'G1', pin: '0' } },
      { a: { comp: 'R1', pin: '2' }, b: { comp: 'D1', pin: 'A' } },
      { a: { comp: 'D1', pin: 'K' }, b: { comp: 'G1', pin: '0' } },
    ],
  }
  await findRoute('/circuit-lab/sync').handler(fakeReq({ sessionId: 'sess-1', doc }), fakeRes())
  await new Promise((r) => setTimeout(r, 10))

  const def = registered[0]
  const result = await def.execute({}, { agent })
  const point = (result.operatingPoints || [])[0] || {}
  ok('二极管电路自动走 ngspice', result.engine === 'spice', String(result.engine))
  ok('判定二极管导通', point.state === '导通', JSON.stringify(point).slice(0, 120))
  ok('压降落在 0.65~0.8V', parseFloat(result.solutions?.v_N2) > 0.65 && parseFloat(result.solutions?.v_N2) < 0.8,
    String(result.solutions?.v_N2))
  ok('返回工作区判据', /i_D > 0/.test(point.basis || ''), point.basis)
  ok('带 SPICE 网表可核对', typeof result.spiceNetlist === 'string' && result.spiceNetlist.includes('D1'), '')
}

/* ── 10. 非线性：BJT 工作区 ─────────────────────────────── */

{
  const doc = {
    title: '共射偏置',
    components: [
      { id: 'VCC', type: 'V', value: '12V', x: 0, y: 0 },
      { id: 'RC', type: 'R', value: '3k', x: 0, y: 0 },
      { id: 'RB', type: 'R', value: '300k', x: 0, y: 0 },
      { id: 'Q1', type: 'NPN', value: 'β=100', x: 0, y: 0 },
      { id: 'G1', type: 'GND', x: 0, y: 0 },
    ],
    wires: [
      { a: { comp: 'VCC', pin: '+' }, b: { comp: 'RC', pin: '1' } },
      { a: { comp: 'VCC', pin: '-' }, b: { comp: 'G1', pin: '0' } },
      { a: { comp: 'RC', pin: '2' }, b: { comp: 'Q1', pin: 'C' } },
      { a: { comp: 'VCC', pin: '+' }, b: { comp: 'RB', pin: '1' } },
      { a: { comp: 'RB', pin: '2' }, b: { comp: 'Q1', pin: 'B' } },
      { a: { comp: 'Q1', pin: 'E' }, b: { comp: 'G1', pin: '0' } },
    ],
  }
  await findRoute('/circuit-lab/sync').handler(fakeReq({ sessionId: 'sess-1', doc }), fakeRes())
  await new Promise((r) => setTimeout(r, 10))

  const def = registered[0]
  const result = await def.execute({}, { agent })
  const q = (result.operatingPoints || []).find((p) => p.id === 'Q1') || {}
  ok('BJT 判定为放大区', q.state === '放大区', JSON.stringify(q).slice(0, 140))
  ok('集电极电流约 3.76mA', Math.abs(parseFloat(result.solutions?.i_Q1_C) - 0.00376) < 2e-4,
    String(result.solutions?.i_Q1_C))
}

/* ── 11. 显式指定后端 ───────────────────────────────────── */

{
  const def = registered[0]
  const result = await def.execute({
    engine: 'spice',
    netlist: {
      nodes: ['A', 'B'],
      ground: 'GND',
      branches: [
        { id: 'V1', type: 'V', value: '5', a: 'A', b: 'GND' },
        { id: 'R1', type: 'R', value: '10k', a: 'A', b: 'B' },
        { id: 'R2', type: 'R', value: '10k', a: 'B', b: 'GND' },
      ],
    },
  }, { agent })
  ok('强制 spice 能解纯线性电路', Math.abs(parseFloat(result.solutions?.v_B) - 2.5) < 1e-6,
    JSON.stringify(result.solutions))
  ok('节点名跟着网表走', Object.keys(result.solutions || {}).includes('v_B'), JSON.stringify(result.solutions))
}

/* ── 12. 参数不是数值时如实报错，不猜 ───────────────────── */

{
  const def = registered[0]
  const result = await def.execute({
    netlist: {
      nodes: ['A', 'B'],
      ground: 'GND',
      branches: [
        { id: 'V1', type: 'V', value: '5', a: 'A', b: 'GND' },
        { id: 'R1', type: 'R', value: 'R', a: 'A', b: 'B' },
        { id: 'D1', type: 'D', value: '0.7', a: 'B', b: 'GND' },
      ],
    },
  }, { agent })
  ok('符号参数不静默通过', /不是数值/.test(result.error || ''), String(result.error).slice(0, 100))
}

/* ── 13. 题干参数回填（A+B 的纯函数部分）────────────────── */

{
  const comps = [
    { id: 'R1', type: 'R', value: '' },          // 图上空白
    { id: 'R2', type: 'R', value: 'R' },         // 符号题，只有类型字母
    { id: 'Q1', type: 'NPN', value: 'β=100' },   // 图上已经标了
    { id: 'D1', type: 'D', value: '' },
  ]
  const notes = applyParameterHints(comps, {
    values: { R1: '10kΩ', R2: '4.7kΩ', Q1: 'β=50', D1: '0.3V', X9: '1k' },
    notes: ['题干「所有电阻均为 10kΩ」是按整体推断的'],
  })
  ok('空值按题干补齐', comps[0].value === '10kΩ', comps[0].value)
  ok('符号占位也补齐', comps[1].value === '4.7kΩ', comps[1].value)
  ok('图上标注不被覆盖', comps[2].value === 'β=100', comps[2].value)
  ok('冲突写进 notes', notes.some((n) => /Q1/.test(n) && /请核对/.test(n)), String(notes))
  ok('不存在的位号被拒绝', notes.some((n) => /X9/.test(n)), '')
  ok('透传模型自己的说明', notes.some((n) => /所有电阻/.test(n)), '')
}

/* ── 14. 画布「仿真求解」按钮走这个路由 ─────────────────── */

{
  ok('注册了 sim 路由', !!findRoute('/circuit-lab/sim'))

  const doc = {
    title: '二极管钳位',
    components: [
      { id: 'V1', type: 'V', value: '5V', x: 0, y: 0 },
      { id: 'R1', type: 'R', value: '1k', x: 0, y: 0 },
      { id: 'D1', type: 'D', value: '0.7V', x: 0, y: 0 },
      { id: 'G1', type: 'GND', x: 0, y: 0 },
    ],
    wires: [
      { a: { comp: 'V1', pin: '+' }, b: { comp: 'R1', pin: '1' } },
      { a: { comp: 'V1', pin: '-' }, b: { comp: 'G1', pin: '0' } },
      { a: { comp: 'R1', pin: '2' }, b: { comp: 'D1', pin: 'A' } },
      { a: { comp: 'D1', pin: 'K' }, b: { comp: 'G1', pin: '0' } },
    ],
  }
  const res = fakeRes()
  await findRoute('/circuit-lab/sim').handler(fakeReq({ doc }), res)
  const data = JSON.parse(res.body)
  ok('sim 返回 spice 结果', data.ok === true && data.engine === 'spice', res.body.slice(0, 120))
  ok('sim 带工作状态', (data.operatingPoints || [])[0]?.state === '导通', JSON.stringify(data.operatingPoints || []).slice(0, 120))

  // 缺 doc 要 400，不能悄悄去跑一个空电路
  const bad = fakeRes()
  await findRoute('/circuit-lab/sim').handler(fakeReq({}), bad)
  ok('缺 doc 返回 400', bad.status === 400, String(bad.status))
}

/* ── 15. 网表注入防护 ───────────────────────────────────── */

{
  const plan = emitSpice(
    {
      branches: [{ id: 'R1\n.shell calc', type: 'R', value: '1k', a: 'N1', b: 'GND' }],
      terminals: [],
      transformers: [],
    },
    { components: [] },
  )
  ok('位号含换行被拒绝', plan.problems.length > 0 && /非法字符/.test(plan.problems[0]), String(plan.problems))
  ok('被拒时不出网表', plan.cir === '', plan.cir.slice(0, 40))
}

/* ── 16. 提示词里要带上器件工作状态 ─────────────────────── */

{
  const topo = {
    stats: { nodeCount: 2, branchCount: 1, independentLoops: 0, transformerCount: 0 },
    nets: [], branches: [], terminals: [], transformers: [], warnings: [],
  }
  const text = renderPrompt({ title: '', components: [], wires: [] }, topo, null, null, {
    ok: true,
    engine: 'spice',
    domain: 'dc',
    solutions: { v_N1: '0.738' },
    operatingPoints: [{ id: 'D1', type: 'D', state: '导通', detail: 'v_D=737.9mV', basis: 'i_D > 0' }],
  })
  ok('提示词注明来自 ngspice', /由 ngspice 对上面这份网表求直流工作点/.test(text), '')
  ok('提示词带工作状态与判据', /D1（D）：导通/.test(text) && /判据：i_D > 0/.test(text), text.slice(-260))
}

/* ── 17. 直流扫描 / 瞬态 / 交流 ─────────────────────────── */

{
  const def = registered[0]

  // 二极管伏安特性
  const dc = await def.execute({
    analysis: 'dc',
    netlist: {
      ground: 'GND',
      branches: [
        { id: 'V1', type: 'V', value: '0', a: 'A', b: 'GND' },
        { id: 'R1', type: 'R', value: '1k', a: 'A', b: 'B' },
        { id: 'D1', type: 'D', value: '0.7', a: 'B', b: 'GND' },
      ],
    },
    sweep: { source: 'V1', start: 0, stop: 5, step: 0.5 },
  }, { agent })
  const vb = (dc.series || []).find((s) => s.name === 'v_B')
  ok('dc 返回曲线', dc.analysis === 'dc' && !!vb, JSON.stringify(dc).slice(0, 130))
  ok('二极管伏安有钳位特征', vb && vb.summary.max > 0.6 && vb.summary.max < 1.0, JSON.stringify(vb && vb.summary))

  // RC 充电：PULSE 源 + 1ms 时间常数
  const tr = await def.execute({
    analysis: 'tran',
    netlist: {
      ground: 'GND',
      branches: [
        { id: 'V1', type: 'V', value: 'PULSE(0 5 0 1n 1n 10m 20m)', a: 'IN', b: 'GND' },
        { id: 'R1', type: 'R', value: '1k', a: 'IN', b: 'A' },
        { id: 'C1', type: 'C', value: '1u', a: 'A', b: 'GND' },
      ],
    },
    tran: { step: '50u', stop: '5m' },
  }, { agent })
  const va = (tr.series || []).find((s) => s.name === 'v_A')
  ok('tran 返回曲线', tr.analysis === 'tran' && !!va, JSON.stringify(tr).slice(0, 130))
  ok('RC 充电到 5V 附近', va && va.summary.final > 4.5, JSON.stringify(va && va.summary))
  ok('瞬态点做了降采样', va && va.points.length <= 80 && va.totalPoints > 80,
    va ? `${va.points.length}/${va.totalPoints}` : '')

  // RC 低通幅频
  const ac = await def.execute({
    analysis: 'ac',
    netlist: {
      ground: 'GND',
      branches: [
        { id: 'V1', type: 'V', value: 'AC 1', a: 'IN', b: 'GND' },
        { id: 'R1', type: 'R', value: '1k', a: 'IN', b: 'A' },
        { id: 'C1', type: 'C', value: '1u', a: 'A', b: 'GND' },
      ],
    },
    ac: { start: 10, stop: 1e5, points: 20 },
  }, { agent })
  const vacc = (ac.series || []).find((s) => s.name === 'v_A')
  ok('ac 返回幅频', ac.analysis === 'ac' && !!vacc, JSON.stringify(ac).slice(0, 130))
  ok('低通高频衰减', vacc && vacc.summary.min < 0.05, JSON.stringify(vacc && vacc.summary))
  ok('ac 点是 [f, 幅度, 相位]', vacc && vacc.points[0].length === 3, JSON.stringify(vacc && vacc.points[0]))

  // 参数缺失要报错，不能猜一个步长跑出条假曲线
  const bare = await def.execute({
    analysis: 'tran',
    netlist: {
      ground: 'GND',
      branches: [
        { id: 'V1', type: 'V', value: '1', a: 'A', b: 'GND' },
        { id: 'R1', type: 'R', value: '1k', a: 'A', b: 'GND' },
      ],
    },
  }, { agent })
  ok('缺 tran 参数要报错', /要指定 tran/.test(bare.error || ''), String(bare.error).slice(0, 90))

  // 符号后端做不了瞬态
  const conflict = await def.execute({ analysis: 'tran', engine: 'symbolic' }, { agent })
  ok('符号后端拒绝瞬态', /只能走 ngspice/.test(conflict.error || ''), String(conflict.error).slice(0, 90))
}

/* ── 18. 曲线也进提示词 ─────────────────────────────────── */

{
  const topo = {
    stats: { nodeCount: 2, branchCount: 1, independentLoops: 0, transformerCount: 0 },
    nets: [], branches: [], terminals: [], transformers: [], warnings: [],
  }
  const text = renderPrompt({ title: '', components: [], wires: [] }, topo, null, null, {
    ok: true,
    engine: 'spice',
    analysis: 'tran',
    xName: 'time',
    series: [{
      name: 'v_A',
      totalPoints: 129,
      summary: { min: 0, max: 5, start: 0, final: 4.9663 },
      points: [[0, 0], [1e-3, 3.16], [5e-3, 4.9663]],
    }],
  })
  ok('提示词带曲线概览', /ngspice tran 分析/.test(text), '')
  ok('曲线给出末值与采样', /末值 4\.966/.test(text) && /\(0, 0\)/.test(text), text.slice(-320))
}

/* ── 19. 原始 SPICE 网表（模型自己写，完整权限）────────── */

{
  const def = registered[0]

  const cir = `* model-authored
V1 in 0 DC 5
R1 in a 1k
D1 a 0 Dmod
.model Dmod D(Is=1.7e-15 N=1)
.control
op
print all
print @d1[id]
.endc
.end`
  const r = await def.execute({ spice: cir }, { agent })
  ok('原始网表能跑', !!r.solutions && r.solutions.a !== undefined, JSON.stringify(r.solutions || {}).slice(0, 160))
  ok('原始网表标记 source=model', r.source === 'model', String(r.source))
  ok('原始网表能取器件内部量', r.solutions && r.solutions['@d1[id]'] !== undefined,
    Object.keys(r.solutions || {}).join(','))
  ok('原始网表回传 stdout 供核对', typeof r.stdout === 'string' && r.stdout.length > 0, String(r.stdout).length)

  const bad = await def.execute({ spice: 'V1 a 0 DC 1\n.shell whoami\nR1 a 0 1k\n.end' }, { agent })
  ok('.shell 被拒绝', /\.shell/.test(bad.error || ''), String(bad.error).slice(0, 90))

  // .meas：模型自己决定怎么从瞬态里取数
  const tr = await def.execute({
    spice: `* tran by model
V1 in 0 PULSE(0 5 0 1n 1n 10m 20m)
R1 in a 1k
C1 a 0 1u
.control
tran 100u 3m
meas tran vfinal FIND v(a) AT=3m
.endc
.end`,
  }, { agent })
  ok('原始网表的 .meas 能读回', !!tr.solutions && Math.abs(parseFloat(tr.solutions.vfinal) - 4.75) < 0.1,
    JSON.stringify(tr.solutions || {}).slice(0, 140))
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
