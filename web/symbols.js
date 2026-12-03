/**
 * symbols.js — 元件符号库
 *
 * 约定：
 *   - 每个元件在局部坐标系里绘制，中心为 (0,0)，未旋转时「引脚 1 / 输入侧」在上或左。
 *   - 引脚一律落在 ±20 的整数倍上，栅格 GRID=20，因此中心吸附栅格后引脚必然也在栅格上。
 *   - 符号只描述几何，位号/参数/选中态由 app.js 渲染，避免耦合。
 */

export const GRID = 20

export const snap = (v) => Math.round(v / GRID) * GRID

export function rotatePoint(x, y, deg) {
  const r = ((deg || 0) * Math.PI) / 180
  const c = Math.cos(r)
  const s = Math.sin(r)
  return { x: x * c - y * s, y: x * s + y * c }
}

/** 引脚在世界坐标中的位置 */
export function pinWorld(comp, pinName) {
  const def = SYMBOLS[comp.type]
  if (!def) return null
  const pin = def.pins.find((p) => p.n === pinName)
  if (!pin) return null
  const p = rotatePoint(pin.x, pin.y, comp.rot || 0)
  return { x: comp.x + p.x, y: comp.y + p.y }
}

export function allPins(comp) {
  const def = SYMBOLS[comp.type]
  if (!def) return []
  return def.pins.map((p) => {
    const w = rotatePoint(p.x, p.y, comp.rot || 0)
    return { n: p.n, x: comp.x + w.x, y: comp.y + w.y }
  })
}

const S = 'stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"'

/* ── 各元件绘制 ─────────────────────────────────────────────── */

const draw = {
  R: () => `
    <path d="M0,-20 L0,-14 M0,14 L0,20" ${S}/>
    <rect x="-7" y="-14" width="14" height="28" ${S}/>`,

  C: () => `
    <path d="M0,-20 L0,-5 M0,5 L0,20" ${S}/>
    <path d="M-11,-5 L11,-5 M-11,5 L11,5" ${S}/>`,

  L: () => `
    <path d="M0,-20 L0,-14" ${S}/>
    <path d="M0,-14 a7 7 0 0 1 0 9.4 a7 7 0 0 1 0 9.3 a7 7 0 0 1 0 9.3" ${S}/>
    <path d="M0,14 L0,20" ${S}/>`,

  V: () => `
    <path d="M0,-20 L0,-14 M0,14 L0,20" ${S}/>
    <circle cx="0" cy="0" r="14" ${S}/>
    <path d="M-6,0 L6,0 M0,-6 L0,6" ${S} stroke-width="1.3"/>`,

  I: () => `
    <path d="M0,-20 L0,-14 M0,14 L0,20" ${S}/>
    <circle cx="0" cy="0" r="14" ${S}/>
    <path d="M0,7 L0,-7 M-4.5,-2.5 L0,-7 L4.5,-2.5" ${S} stroke-width="1.3"/>`,

  // 受控源：菱形 + 内部字母（E/H/G/F 是电路教材通用记号）
  VCVS: () => sourceDiamond('E'),
  CCVS: () => sourceDiamond('H'),
  VCCS: () => sourceDiamond('G'),
  CCCS: () => sourceDiamond('F'),

  SW: () => `
    <path d="M0,-20 L0,-10 M0,10 L0,20" ${S}/>
    <circle cx="0" cy="-10" r="2.2" fill="currentColor"/>
    <circle cx="0" cy="10" r="2.2" fill="currentColor"/>
    <path d="M0,-10 L8,-3" ${S}/>`,

  D: () => `
    <path d="M0,-20 L0,-9 M0,9 L0,20" ${S}/>
    <path d="M-8,-9 L8,-9 L0,9 Z" ${S}/>
    <path d="M-8,9 L8,9" ${S}/>`,

  // 理想运放：三角形朝右，in+ 在左上、in- 在左下
  OP: () => `
    <path d="M-12,-18 L-12,18 L18,0 Z" ${S}/>
    <path d="M-20,-8 L-12,-8 M-20,8 L-12,8 M18,0 L20,0" ${S}/>
    <path d="M-9,-8 L-3,-8 M-6,-11 L-6,-5" ${S} stroke-width="1.2"/>
    <path d="M-9,8 L-3,8" ${S} stroke-width="1.2"/>`,

  NPN: () => bjt(true),
  PNP: () => bjt(false),

  NMOS: () => mos(false),
  PMOS: () => mos(true),

  // 折点：导线拐弯处的坐标锚点。本体不画东西 —— 拐点应该是看不出来的，
  // 只有「末端悬空」时由画布额外画一个小方块提示这条线还没接上。
  WP: () => '',

  // 连接点：用来做 T 型连接。不是器件，只是三条线的公共端点。
  JUNC: () => `
    <circle cx="0" cy="0" r="4.2" fill="currentColor" stroke="none"/>`,

  GND: () => `
    <path d="M0,0 L0,8 M-11,8 L11,8 M-6.5,13 L6.5,13 M-2.5,18 L2.5,18" ${S}/>`,

  // 理想变压器：四端元件，初级在左、次级在右，中间双线铁芯
  // props.dot: 'same' = 两个同名端都在上；'opposite' = 初级上、次级下
  TRANSFORMER: (comp) => {
    const dot = comp && comp.props && comp.props.dot === 'opposite' ? 'opposite' : 'same'
    const coil = (x, sweep) => {
      let d = ''
      for (let k = 0; k < 5; k++) d += ` a6.6 6.6 0 0 ${sweep} 0 13.2`
      return `<path d="M${x},-33${d}" ${S}/>`
    }
    return `
      <path d="M-20,-40 L-14,-33" ${S}/>
      ${coil(-14, 0)}
      <path d="M-14,33 L-20,40" ${S}/>
      <path d="M-3,-32 L-3,32 M3,-32 L3,32" ${S} stroke-width="1.3"/>
      <path d="M20,-40 L14,-33" ${S}/>
      ${coil(14, 1)}
      <path d="M14,33 L20,40" ${S}/>
      <circle cx="-19" cy="-36" r="2.4" fill="currentColor" stroke="none"/>
      <circle cx="19" cy="${dot === 'opposite' ? 36 : -36}" r="2.4" fill="currentColor" stroke="none"/>`
  },
}

function sourceDiamond(letter) {
  return `
    <path d="M0,-20 L0,-14 M0,14 L0,20" ${S}/>
    <path d="M0,-14 L14,0 L0,14 L-14,0 Z" ${S}/>
    <text x="0" y="4.5" text-anchor="middle" font-size="11" font-weight="600"
          fill="currentColor" stroke="none">${letter}</text>`
}

function bjt(isNpn) {
  // B 左，C 上，E 下
  const arrow = isNpn
    ? '<path d="M1.5,10 L6.5,16 M6.5,16 L1.2,15.2" ' + S + ' stroke-width="1.3"/>'
    : '<path d="M-4.5,-11 L0,-16.5 M-4.5,-11 L-6,-15.5" ' + S + ' stroke-width="1.3"/>'
  return `
    <circle cx="-1" cy="0" r="18" ${S} stroke-width="1.2" opacity="0.55"/>
    <path d="M-20,0 L-9,0" ${S}/>
    <path d="M-9,-10 L-9,10" ${S} stroke-width="2.2"/>
    <path d="M-9,-5 L0,-13 L0,-20" ${S}/>
    <path d="M-9,5 L0,13 L0,20" ${S}/>
    ${arrow}`
}

function mos(isPmos) {
  const arrow = isPmos
    ? '<path d="M-8,0 L-2,0 M-5,-3 L-2,0 L-5,3" ' + S + ' stroke-width="1.3"/>'
    : '<path d="M-2,0 L-8,0 M-5,-3 L-8,0 L-5,3" ' + S + ' stroke-width="1.3"/>'
  return `
    <path d="M-20,0 L-11,0" ${S}/>
    <path d="M-11,-9 L-11,9" ${S} stroke-width="1.8"/>
    <path d="M-7,-10 L-7,-4 M-7,-3 L-7,3 M-7,4 L-7,10" ${S} stroke-width="2.2"/>
    <path d="M-7,-7 L0,-7 L0,-20" ${S}/>
    <path d="M-7,7 L0,7 L0,20" ${S}/>
    <path d="M-7,0 L0,0" ${S}/>
    ${arrow}`
}

/* ── 元件表 ────────────────────────────────────────────────── */

export const SYMBOLS = {
  R: { label: '电阻', short: 'R', pins: [{ n: '1', x: 0, y: -20 }, { n: '2', x: 0, y: 20 }], body: draw.R, valueHint: '10kΩ' },
  C: { label: '电容', short: 'C', pins: [{ n: '1', x: 0, y: -20 }, { n: '2', x: 0, y: 20 }], body: draw.C, valueHint: '10μF' },
  L: { label: '电感', short: 'L', pins: [{ n: '1', x: 0, y: -20 }, { n: '2', x: 0, y: 20 }], body: draw.L, valueHint: '1mH' },
  V: { label: '电压源', short: 'V', pins: [{ n: '+', x: 0, y: -20 }, { n: '-', x: 0, y: 20 }], body: draw.V, valueHint: '5V' },
  I: { label: '电流源', short: 'I', pins: [{ n: '+', x: 0, y: -20 }, { n: '-', x: 0, y: 20 }], body: draw.I, valueHint: '1mA' },
  VCVS: { label: '压控电压源', short: 'E', pins: [{ n: '+', x: 0, y: -20 }, { n: '-', x: 0, y: 20 }], body: draw.VCVS, valueHint: 'μ=10', needsCtrl: 'V' },
  CCVS: { label: '流控电压源', short: 'H', pins: [{ n: '+', x: 0, y: -20 }, { n: '-', x: 0, y: 20 }], body: draw.CCVS, valueHint: 'r=2kΩ', needsCtrl: 'I' },
  VCCS: { label: '压控电流源', short: 'G', pins: [{ n: '+', x: 0, y: -20 }, { n: '-', x: 0, y: 20 }], body: draw.VCCS, valueHint: 'g=2mS', needsCtrl: 'V' },
  CCCS: { label: '流控电流源', short: 'F', pins: [{ n: '+', x: 0, y: -20 }, { n: '-', x: 0, y: 20 }], body: draw.CCCS, valueHint: 'β=50', needsCtrl: 'I' },
  SW: { label: '开关', short: 'S', pins: [{ n: '1', x: 0, y: -20 }, { n: '2', x: 0, y: 20 }], body: draw.SW, valueHint: '闭合/断开' },
  D: { label: '二极管', short: 'D', pins: [{ n: 'A', x: 0, y: -20 }, { n: 'K', x: 0, y: 20 }], body: draw.D, valueHint: '导通0.7V' },
  OP: {
    label: '理想运放',
    short: 'U',
    pins: [{ n: '+', x: -20, y: -8 }, { n: '-', x: -20, y: 8 }, { n: 'out', x: 20, y: 0 }],
    body: draw.OP,
    valueHint: '理想',
  },
  NPN: {
    label: 'NPN三极管',
    short: 'Q',
    pins: [{ n: 'B', x: -20, y: 0 }, { n: 'C', x: 0, y: -20 }, { n: 'E', x: 0, y: 20 }],
    body: draw.NPN,
    valueHint: 'β=100',
  },
  PNP: {
    label: 'PNP三极管',
    short: 'Q',
    pins: [{ n: 'B', x: -20, y: 0 }, { n: 'C', x: 0, y: -20 }, { n: 'E', x: 0, y: 20 }],
    body: draw.PNP,
    valueHint: 'β=100',
  },
  NMOS: {
    label: 'NMOS',
    short: 'M',
    pins: [{ n: 'G', x: -20, y: 0 }, { n: 'D', x: 0, y: -20 }, { n: 'S', x: 0, y: 20 }],
    body: draw.NMOS,
    valueHint: 'Vth=2V KP=1m',
  },
  PMOS: {
    label: 'PMOS',
    short: 'M',
    pins: [{ n: 'G', x: -20, y: 0 }, { n: 'D', x: 0, y: -20 }, { n: 'S', x: 0, y: 20 }],
    body: draw.PMOS,
    valueHint: 'Vth=-2V KP=1m',
  },
  GND: { label: '接地', short: 'GND', pins: [{ n: '0', x: 0, y: 0 }], body: draw.GND, valueHint: '' },
  JUNC: { label: '连接点', short: 'J', pins: [{ n: '0', x: 0, y: 0 }], body: draw.JUNC, valueHint: '' },
  WP: { label: '折点', short: 'P', pins: [{ n: '0', x: 0, y: 0 }], body: draw.WP, valueHint: '' },
  TRANSFORMER: {
    label: '理想变压器',
    short: 'T',
    pins: [
      { n: 'p1', x: -20, y: -40 }, { n: 'p2', x: -20, y: 40 },
      { n: 's1', x: 20, y: -40 }, { n: 's2', x: 20, y: 40 },
    ],
    body: draw.TRANSFORMER,
    valueHint: '1:5',
  },
}

/** 元件在画布上的可视范围（用于选中框/包围盒/自动缩放） */
export function bounds(comp) {
  const pts = allPins(comp)
  const xs = pts.map((p) => p.x)
  const ys = pts.map((p) => p.y)
  return {
    x1: Math.min(...xs) - 20,
    y1: Math.min(...ys) - 20,
    x2: Math.max(...xs) + 20,
    y2: Math.max(...ys) + 20,
  }
}

/** 渲染单个元件的 SVG 片段（不含位号与选中态） */
export function renderSymbol(comp) {
  const def = SYMBOLS[comp.type]
  if (!def) return ''
  const rot = comp.rot || 0
  return `<g transform="translate(${comp.x},${comp.y}) rotate(${rot})">${def.body(comp)}</g>`
}

/** 调色板分组 */
export const PALETTE = [
  { group: '无源', types: ['R', 'C', 'L'] },
  { group: '独立源', types: ['V', 'I'] },
  { group: '受控源', types: ['VCVS', 'CCVS', 'VCCS', 'CCCS'] },
  { group: '半导体', types: ['D', 'NPN', 'PNP', 'NMOS', 'PMOS'] },
  { group: '其他', types: ['OP', 'TRANSFORMER', 'SW', 'GND', 'JUNC'] },
]
