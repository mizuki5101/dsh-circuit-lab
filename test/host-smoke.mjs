/**
 * 宿主侧冒烟测试：不需要真的装进 DSH，用一个假 ctx 把 apply() 跑起来，
 * 然后直接调用注册进去的路由处理函数，检查行为。
 *
 *   node test/host-smoke.mjs
 */

import { apply } from '../lib/index.js'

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

console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
