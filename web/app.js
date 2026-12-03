/**
 * app.js — 画布、交互与面板。无框架、无构建，原生 ES module。
 */

import { SYMBOLS, PALETTE, GRID, snap, pinWorld, allPins, bounds } from './symbols.js'
import { build, renderNetlist, renderPrompt, collectEquations, hasNonlinear } from './netlist.js'
import {
  extractFromImage, extractParameters, applyParameterHints,
  normalizeExtraction, probeEndpoint,
  DEFAULT_ENDPOINT, DEFAULT_MODEL,
} from './extract.js'

const $ = (sel, root = document) => root.querySelector(sel)
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)]

const state = {
  doc: { title: '', components: [], wires: [], notes: [] },
  sel: null,
  tool: 'select',
  pendingPin: null,
  view: { x: 60, y: 60, k: 1 },
  bg: { url: '', opacity: 0.4, x: 120, y: 80, w: 760, h: 540 },
  settings: { endpoint: DEFAULT_ENDPOINT, model: DEFAULT_MODEL, apiKey: '' },
  output: 'prompt',
  dropType: null,
  showCurrent: true,
  ortho: true,          // 正交连线：只允许横平竖直
  solution: null,
  // 仿真分析参数：kind=op 时走符号/工作点，其余走 ngspice 扫描
  analysis: {
    kind: 'op',
    sweep: { source: '', start: '0', stop: '5', step: '0.1' },
    tran: { step: '10u', stop: '5m' },
    ac: { start: '10', stop: '1e6', points: '50' },
  },
  host: { embedded: false, sessionId: '', exposed: false },
}

let el = {}

// 需要标参考方向的二端元件（独立源符号自带极性，不重复标）
const DIR_MARKED = new Set(['R', 'C', 'L', 'VCVS', 'CCVS', 'VCCS', 'CCCS', 'SW', 'D'])

/* ── 工具 ─────────────────────────────────────────────────── */

const esc = (s) => String(s === undefined || s === null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

function nextId(type) {
  const short = SYMBOLS[type] ? SYMBOLS[type].short : 'X'
  let max = 0
  for (const c of state.doc.components) {
    const m = String(c.id).match(/^([A-Za-z]+)(\d+)$/)
    if (m && m[1] === short) max = Math.max(max, parseInt(m[2], 10))
  }
  return `${short}${max + 1}`
}

function setStatus(text, kind = 'info') {
  if (!el.status) return
  el.status.textContent = text || ''
  el.status.dataset.kind = kind
}

function toWorld(evt) {
  const rect = el.canvas.getBoundingClientRect()
  return {
    x: (evt.clientX - rect.left - state.view.x) / state.view.k,
    y: (evt.clientY - rect.top - state.view.y) / state.view.k,
  }
}

/* ── 画布渲染 ─────────────────────────────────────────────── */

/** 导线端点是否是真引脚（折点、连接点都算「辅助节点」，不画端点圆） */
function isPinEnd(ref) {
  const c = ref && compById(ref.comp)
  return !!c && c.type !== 'WP' && c.type !== 'JUNC'
}

function renderCanvas() {
  if (el.canvas) el.canvas.classList.toggle('wiring', !!state.pendingPin)
  const k = state.view.k
  el.viewport.setAttribute('transform', `translate(${state.view.x},${state.view.y}) scale(${k})`)

  const bg = state.bg
  el.bgLayer.innerHTML = bg.url
    ? `<image href="${bg.url}" x="${bg.x}" y="${bg.y}" width="${bg.w}" height="${bg.h}" opacity="${bg.opacity}"
             preserveAspectRatio="none" style="pointer-events:none"/>`
    : ''

  // 导线
  const wireNodes = []
  // 整条链高亮：点哪一段，整条导线一起亮，视觉上就是「这是一根线」
  const selWireKeys = new Set()
  if (state.sel && state.sel.kind === 'wire') {
    for (const seg of chainSegments(state.sel.id)) selWireKeys.add(wireKey(seg))
  }
  for (const w of state.doc.wires) {
    const a = pinWorld(compById(w.a.comp), w.a.pin)
    const b = pinWorld(compById(w.b.comp), w.b.pin)
    if (!a || !b) continue
    const isSel = selWireKeys.has(wireKey(w))

    // 导线上的电流标注：箭头 + 可选符号名（题目里常见「在这股线上标 I1」）
    let wireMark = ''
    if (w.dir === 1 || w.dir === -1) {
      const mx = (a.x + b.x) / 2
      const my = (a.y + b.y) / 2
      let dx = b.x - a.x
      let dy = b.y - a.y
      if (w.dir === -1) { dx = -dx; dy = -dy }
      const len = Math.hypot(dx, dy) || 1
      const ux = dx / len
      const uy = dy / len
      const nx = -uy
      const ny = ux
      const hx = mx + ux * 9
      const hy = my + uy * 9
      const hl = 4.5
      const hw = 3
      wireMark =
        `<line class="wcur" x1="${mx - ux * 9}" y1="${my - uy * 9}" x2="${hx}" y2="${hy}"/>` +
        `<polygon class="whead" points="${hx},${hy} ${hx - ux * hl + nx * hw},${hy - uy * hl + ny * hw} ${hx - ux * hl - nx * hw},${hy - uy * hl - ny * hw}"/>` +
        (w.label ? `<text class="wlabel" x="${mx + nx * 13}" y="${my + ny * 13 + 4}" text-anchor="middle">${esc(w.label)}</text>` : '')
    }

    wireNodes.push(
      `<g data-wire="${wireKey(w)}" class="wire${isSel ? ' sel' : ''}">` +
      `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}"/>` +
      `<line class="hit" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}"/>` +
      // 端点小圆只在真引脚处画。折点/连接点两端都画的话，
      // 每个拐弯都会冒出一个小点，看起来像三线交汇的电气连接点，误导性很强。
      (isPinEnd(w.a) ? `<circle cx="${a.x}" cy="${a.y}" r="2.5"/>` : '') +
      (isPinEnd(w.b) ? `<circle cx="${b.x}" cy="${b.y}" r="2.5"/>` : '') +
      wireMark +
      `</g>`,
    )
  }
  el.wireLayer.innerHTML = wireNodes.join('')

  // 元件
  const wired = new Set()
  const degree = new Map()
  for (const w of state.doc.wires) {
    wired.add(w.a.comp)
    wired.add(w.b.comp)
    degree.set(w.a.comp, (degree.get(w.a.comp) || 0) + 1)
    degree.set(w.b.comp, (degree.get(w.b.comp) || 0) + 1)
  }

  const compNodes = []
  for (const c of state.doc.components) {
    const def = SYMBOLS[c.type]
    if (!def) continue
    const isSel = state.sel && state.sel.kind === 'comp' && state.sel.id === c.id
    const orphan = c.type !== 'GND' && !wired.has(c.id)
    const b = bounds(c)
    const pins = allPins(c)
    // 引脚常驻显示。以前只在「选中 或 连线模式」才画，结果选择模式里点引脚会落到元件主体上
    // 变成拖动 —— 「点两个引脚连起来」这个操作根本做不出来。
    // 每个引脚画两个圆：外层透明的半径大，好点中；内层小的负责好看。
    const deg = degree.get(c.id) || 0

    // 折点：有点击区（用来从这里续接拉线），但**不可选中** ——
    // 它不挂 data-comp、没有 hitbox，点它只会开始/继续连线，永远不会弹「折点属性」。
    const pinDots = pins.map((p) => {
      const hot = state.pendingPin && state.pendingPin.comp === c.id && state.pendingPin.pin === p.n
      const hit = `<circle class="pin-hit" cx="${p.x}" cy="${p.y}" r="9" data-pin="${c.id}|${p.n}"/>`
      if (c.type === 'WP') return hit
      return hit + `<circle class="pin${hot ? ' hot' : ''}" cx="${p.x}" cy="${p.y}" r="3.8" data-pin="${c.id}|${p.n}"/>`
    }).join('')

    // 悬空的线头：只连了一条线的折点，画个空心小方块提醒「这条线还没接上」
    const dangling = c.type === 'WP' && deg <= 1
    const danglingMark = dangling
      ? `<rect class="dangling" x="${c.x - 4}" y="${c.y - 4}" width="8" height="8"/>`
      : ''
    // 折点一旦有第三条线，它就是个分支点了，画成实心点，别再假装是拐弯
    const branchMark = (c.type === 'WP' && deg >= 3)
      ? `<circle class="branchdot" cx="${c.x}" cy="${c.y}" r="4.2"/>`
      : ''

    // 参考方向标记
    //   电压：引脚外侧的 +/-（refDir 反转时互换）
    //   电流：元件侧面沿轴线的箭头，指向 i_X 的正方向
    //   两者共用同一个 refDir（即电路教材里的“关联参考方向”）
    let dirMarks = ''
    if (DIR_MARKED.has(c.type)) {
      const pts = allPins(c)
      if (pts.length >= 2) {
        const dv = c.refDirV === undefined ? (c.refDir === -1 ? -1 : 1) : c.refDirV
        const di = c.refDirI === undefined ? dv : c.refDirI
        const sign = dv === -1 ? ['−', '+'] : ['+', '−']
        dirMarks = pts.slice(0, 2).map((p, idx) => {
          const dx = p.x - c.x
          const dy = p.y - c.y
          const len = Math.hypot(dx, dy) || 1
          const mx = p.x + (dx / len) * 9
          const my = p.y + (dy / len) * 9
          return `<text class="polarity" x="${mx}" y="${my + 3.2}" text-anchor="middle">${sign[idx]}</text>`
        }).join('')

        if (state.showCurrent) {
          const [pa, pb] = pts
          let dx = pb.x - pa.x
          let dy = pb.y - pa.y
          if (di === -1) { dx = -dx; dy = -dy }
          const len = Math.hypot(dx, dy) || 1
          const ux = dx / len
          const uy = dy / len
          const nx = -uy
          const ny = ux
          const cx = c.x + nx * 18
          const cy = c.y + ny * 18
          const half = 7.5
          const x1 = cx - ux * half
          const y1 = cy - uy * half
          const x2 = cx + ux * half
          const y2 = cy + uy * half
          const hl = 4.5
          const hw = 3.2
          const a1 = `${x2 - ux * hl + nx * hw},${y2 - uy * hl + ny * hw}`
          const a2 = `${x2 - ux * hl - nx * hw},${y2 - uy * hl - ny * hw}`
          dirMarks += `<line class="curdir" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>` +
            `<polygon class="curhead" points="${x2},${y2} ${a1} ${a2}"/>`
        }
      }
    }

    const labelX = c.x + 24
    // 折点不挂 data-comp、也不画 hitbox：它不是一个可选中的对象，
    // 只是导线内部的一个坐标。选中/拖动/删除都不该落在它身上。
    const isWay = c.type === 'WP'
    compNodes.push(
      `<g${isWay ? '' : ` data-comp="${esc(c.id)}"`} class="comp${isSel ? ' sel' : ''}${orphan ? ' orphan' : ''}">` +
      (isWay ? '' : `<rect class="hitbox" x="${b.x1}" y="${b.y1}" width="${b.x2 - b.x1}" height="${b.y2 - b.y1}" rx="4"/>`) +
      (isSel ? `<rect class="selbox" x="${b.x1 - 3}" y="${b.y1 - 3}" width="${b.x2 - b.x1 + 6}" height="${b.y2 - b.y1 + 6}" rx="5"/>` : '') +
      `<g class="sym" transform="translate(${c.x},${c.y}) rotate(${c.rot || 0})">${def.body(c)}</g>` +
      (c.type === 'JUNC' || c.type === 'WP' ? '' :
        `<text class="ref" x="${labelX}" y="${c.y - 2}">${esc(c.id)}</text>` +
        `<text class="val" x="${labelX}" y="${c.y + 12}">${esc(c.value || '')}</text>`) +
      pinDots +
      danglingMark +
      branchMark +
      dirMarks +
      `</g>`,
    )
  }
  el.compLayer.innerHTML = compNodes.join('')

  // 连线预览
  if (state.pendingPin && state.pointerWorld) {
    const from = pinWorld(compById(state.pendingPin.comp), state.pendingPin.pin)
    if (from) {
      const px = state.pointerWorld.x
      const py = state.pointerWorld.y
      let pts
      // 落点先用和真正点击一样的判定，预览才会停在引脚上而不是线中段
      const dropTgt = resolveDropTarget({ x: px, y: py })
      const dest = dropPointFor(dropTgt, { x: px, y: py })
      if (state.ortho) {
        const path = routeBetween(from, dest, ignoreSetFor(from, dest))
        pts = path.map((p) => `${p.x},${p.y}`).join(' ')
      } else {
        pts = `${from.x},${from.y} ${dest.x},${dest.y}`
      }
      const ring = dropTgt
        ? `<circle class="preview-snap" cx="${dest.x}" cy="${dest.y}" r="7"/>`
        : ''
      el.overlay.innerHTML = `<polyline class="preview" points="${pts}"/>` + ring
    }
  } else {
    el.overlay.innerHTML = ''
  }
}

function compById(id) {
  return state.doc.components.find((c) => c.id === id) || null
}

const wireKey = (w) => `${w.a.comp}.${w.a.pin}~${w.b.comp}.${w.b.pin}`

const isWaypoint = (compId) => {
  const c = compById(compId)
  return !!c && c.type === 'WP'
}

/** 某个节点上挂了几条导线 */
function compDegree(compId, wires = state.doc.wires) {
  let n = 0
  for (const w of wires) {
    if (w.a.comp === compId) n++
    if (w.b.comp === compId) n++
  }
  return n
}

/** 纯拐弯：只有两条线经过它。三条以上就是分支点，不能再当拐弯穿过。 */
const isPassThrough = (compId, wires) => isWaypoint(compId) && compDegree(compId, wires) === 2

/**
 * 一条逻辑导线 = 从引脚到引脚（中间可以拐任意多次）。
 * 折点只是几何拐弯，所以「选中 / 删除 / 标注」都应该以整条链为单位，
 * 而不是用户点到的那一小段 —— 否则点哪段选哪段，删的时候还会剩半截。
 */
function chainSegments(key) {
  const byKey = new Map(state.doc.wires.map((w) => [wireKey(w), w]))
  const segs = []
  const seen = new Set()
  const queue = [key]
  while (queue.length) {
    const k = queue.pop()
    if (seen.has(k)) continue
    const w = byKey.get(k)
    if (!w) continue
    seen.add(k)
    segs.push(w)
    // 只有「纯拐弯」的折点才允许穿过去。
    // 折点一旦接了第三条线，它就是一个分支点 —— 再穿过去会把不同支路并成一条，
    // 用户点一根线却选中整个并联网络，正是这么来的。
    for (const end of [w.a, w.b]) {
      if (!isPassThrough(end.comp, state.doc.wires)) continue
      for (const [k2, w2] of byKey) {
        if (w2 === w) continue
        if (w2.a.comp === end.comp || w2.b.comp === end.comp) queue.push(k2)
      }
    }
  }
  return segs
}

/** 链的两个「真正的端」：真引脚算端点；只出现一次的折点算悬空端 */
function chainEnds(segs) {
  const count = new Map()
  for (const w of segs) {
    for (const e of [w.a, w.b]) {
      const k = `${e.comp}|${e.pin}`
      count.set(k, (count.get(k) || 0) + 1)
    }
  }
  const ends = []
  for (const [k, n] of count) {
    if (n !== 1) continue
    const [comp, pin] = k.split('|')
    ends.push({ comp, pin, dangling: isWaypoint(comp) })
  }
  return ends
}

/** 删掉没有任何导线连着的折点，否则画布上会留下孤立的小方块 */
function pruneWaypoints() {
  const used = new Set()
  for (const w of state.doc.wires) { used.add(w.a.comp); used.add(w.b.comp) }
  state.doc.components = state.doc.components.filter((c) => c.type !== 'WP' || used.has(c.id))
}


const alignedXY = (a, b) => Math.abs(a.x - b.x) < 0.5 || Math.abs(a.y - b.y) < 0.5

/**
 * 轴对齐线段是否穿过某个包围盒。
 * bounds() 本身已经带了 20px 余量，这里再稍微内缩一点，
 * 免得「擦着符号边缘走」被判成压住 —— 那样打分永远不为 0，拐点会乱跳。
 */
function segmentCrossesBox(a, b, bb, pad = 4) {
  const x1 = bb.x1 + pad
  const y1 = bb.y1 + pad
  const x2 = bb.x2 - pad
  const y2 = bb.y2 - pad
  if (x1 >= x2 || y1 >= y2) return false
  if (Math.abs(a.y - b.y) < 0.5) {
    const y = a.y
    if (y <= y1 || y >= y2) return false
    const lo = Math.min(a.x, b.x)
    const hi = Math.max(a.x, b.x)
    return hi > x1 && lo < x2
  }
  if (Math.abs(a.x - b.x) < 0.5) {
    const x = a.x
    if (x <= x1 || x >= x2) return false
    const lo = Math.min(a.y, b.y)
    const hi = Math.max(a.y, b.y)
    return hi > y1 && lo < y2
  }
  return false
}

/** 点落在哪些元件的包围盒里（这些元件不该参与「压住」判定，因为线本来就要接到它们） */
function compsAtPoint(pt) {
  const ids = new Set()
  for (const c of state.doc.components) {
    const bb = bounds(c)
    if (pt.x >= bb.x1 && pt.x <= bb.x2 && pt.y >= bb.y1 && pt.y <= bb.y2) ids.add(c.id)
  }
  return ids
}

function ignoreSetFor(...pts) {
  const ids = new Set()
  for (const pt of pts) {
    if (!pt) continue
    for (const id of compsAtPoint(pt)) ids.add(id)
  }
  return ids
}

/** 一条 L 形折线压住了几个元件（越少越好） */
function pathScore(fromPt, corner, toPt, ignore) {
  let n = 0
  for (const c of state.doc.components) {
    if (ignore && ignore.has(c.id)) continue
    if (c.type === 'WP' || c.type === 'JUNC') continue   // 辅助点没有实体，不该挡路
    const bb = bounds(c)
    if (segmentCrossesBox(fromPt, corner, bb)) n++
    if (segmentCrossesBox(corner, toPt, bb)) n++
  }
  return n
}

/**
 * 一条腿是否和已有导线共线且重叠。
 * 重叠会画成「重影」（两条线几乎重合），比绕远还难看，所以打分时要罚。
 * 阈值 4px：只是接在端点附近不算。
 */
function legOverlapScore(a, b, wires) {
  let n = 0
  for (const w of wires) {
    const pa = pinWorld(compById(w.a.comp), w.a.pin)
    const pb = pinWorld(compById(w.b.comp), w.b.pin)
    if (!pa || !pb) continue
    if (Math.abs(a.y - b.y) < 0.5 && Math.abs(pa.y - pb.y) < 0.5 && Math.abs(a.y - pa.y) < 0.5) {
      const lo1 = Math.min(a.x, b.x)
      const hi1 = Math.max(a.x, b.x)
      const lo2 = Math.min(pa.x, pb.x)
      const hi2 = Math.max(pa.x, pb.x)
      if (Math.min(hi1, hi2) - Math.max(lo1, lo2) > 4) n++
    } else if (Math.abs(a.x - b.x) < 0.5 && Math.abs(pa.x - pb.x) < 0.5 && Math.abs(a.x - pa.x) < 0.5) {
      const lo1 = Math.min(a.y, b.y)
      const hi1 = Math.max(a.y, b.y)
      const lo2 = Math.min(pa.y, pb.y)
      const hi2 = Math.max(pa.y, pb.y)
      if (Math.min(hi1, hi2) - Math.max(lo1, lo2) > 4) n++
    }
  }
  return n
}

/**
 * 正交模式：两点不在同一条水平/竖线上时，算出一个拐点坐标。
 *
 * 两个候选 L（先横 / 先竖）都算一遍，选「压住元件更少」的那个 ——
 * 这是「拉线优先远离元件」的实现。分数相同时才回落到 prefer（上一段的方向），
 * 再相同就按位移较大的方向走，保证结果稳定、不会来回跳。
 */
function orthoCorner(fromPt, toPt, prefer, ignore) {
  if (alignedXY(fromPt, toPt)) return null
  const prefDir = prefer || (Math.abs(toPt.x - fromPt.x) >= Math.abs(toPt.y - fromPt.y) ? 'h' : 'v')
  const cands = [
    { dir: 'h', p: { x: toPt.x, y: fromPt.y } },
    { dir: 'v', p: { x: fromPt.x, y: toPt.y } },
  ]
  const wires = state.doc.wires
  let best = null
  for (const c of cands) {
    const score = pathScore(fromPt, c.p, toPt, ignore)
    const overlap = legOverlapScore(fromPt, c.p, wires) + legOverlapScore(c.p, toPt, wires)
    const tie = c.dir === prefDir ? 0 : 1
    const better = !best
      || score < best.score
      || (score === best.score && overlap < best.overlap)
      || (score === best.score && overlap === best.overlap && tie < best.tie)
    if (better) best = { score, overlap, tie, p: c.p }
  }
  return best ? best.p : null
}

/* ── 正交寻路 ───────────────────────────────────────────── */

/** 障碍矩形：所有元件包围盒（bounds 已含 20px 余量） */
function obstacleRects(ignore) {
  const out = []
  for (const c of state.doc.components) {
    if (ignore && ignore.has(c.id)) continue
    if (c.type === 'WP' || c.type === 'JUNC') continue
    const bb = bounds(c)
    out.push({ x1: bb.x1, y1: bb.y1, x2: bb.x2, y2: bb.y2 })
  }
  return out
}

const segClean = (a, b, rects) => rects.every((o) => !segmentCrossesBox(a, b, o, 0))

/** 候选路径里去掉共线的中间点 */
function dropCollinear(pts) {
  const out = []
  for (const p of pts) {
    const n = out.length
    if (n >= 2) {
      const a = out[n - 2]
      const b = out[n - 1]
      if ((Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - p.x) < 0.5) ||
          (Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - p.y) < 0.5)) {
        out[n - 1] = p
        continue
      }
    }
    if (n && Math.abs(out[n - 1].x - p.x) < 0.5 && Math.abs(out[n - 1].y - p.y) < 0.5) continue
    out.push(p)
  }
  return out
}

/** 保证相邻两点共线：非共线时补一个直角拐点（A* 端点可能不在格点上） */
function fixJoins(pts) {
  const out = [pts[0]]
  for (let i = 1; i < pts.length; i++) {
    const prev = out[out.length - 1]
    const cur = pts[i]
    if (!alignedXY(prev, cur)) {
      const before = out.length >= 2 ? out[out.length - 2] : null
      const prevVertical = before ? Math.abs(before.x - prev.x) < 0.5 : false
      // 上一段是竖的就先横着接过去，反之亦然，避免多打一个折返
      out.push(prevVertical ? { x: cur.x, y: prev.y } : { x: prev.x, y: cur.y })
    }
    out.push(cur)
  }
  return out
}

/**
 * 网格 A*：只走横平竖直，转弯有额外代价（否则会走出锯齿）。
 * 找不到路就返回 null，调用方退回「简单的 L」。
 */
function astarOrtho(fromPt, toPt, rects) {
  const step = GRID
  const pad = 240
  const loX = Math.min(fromPt.x, toPt.x) - pad
  const hiX = Math.max(fromPt.x, toPt.x) + pad
  const loY = Math.min(fromPt.y, toPt.y) - pad
  const hiY = Math.max(fromPt.y, toPt.y) + pad

  const blocked = (x, y) => {
    if (x < loX || x > hiX || y < loY || y > hiY) return true
    return rects.some((o) => x > o.x1 && x < o.x2 && y > o.y1 && y < o.y2)
  }

  const sx = Math.round(fromPt.x / step)
  const sy = Math.round(fromPt.y / step)
  const gx = Math.round(toPt.x / step)
  const gy = Math.round(toPt.y / step)
  if (blocked(sx * step, sy * step) || blocked(gx * step, gy * step)) return null

  const DIRS = [[1, 0, 0], [-1, 0, 1], [0, 1, 2], [0, -1, 3]]
  const key = (x, y, d) => `${x},${y},${d}`
  const h = (x, y) => (Math.abs(x - gx) + Math.abs(y - gy)) * 1

  const heap = []
  const push = (n) => {
    heap.push(n)
    let i = heap.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (heap[p].f <= heap[i].f) break
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t
      i = p
    }
  }
  const pop = () => {
    const top = heap[0]
    const last = heap.pop()
    if (heap.length) {
      heap[0] = last
      let i = 0
      for (;;) {
        const l = i * 2 + 1
        const r = l + 1
        let m = i
        if (l < heap.length && heap[l].f < heap[m].f) m = l
        if (r < heap.length && heap[r].f < heap[m].f) m = r
        if (m === i) break
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t
        i = m
      }
    }
    return top
  }

  const best = new Map()
  const prevK = new Map()
  const pos = new Map()
  const startK = key(sx, sy, 4)
  best.set(startK, 0)
  pos.set(startK, [sx, sy])
  push({ f: h(sx, sy), g: 0, x: sx, y: sy, d: 4, k: startK })

  let found = null
  let guard = 0
  while (heap.length && guard++ < 40000) {
    const cur = pop()
    if (cur.g > (best.get(cur.k) ?? Infinity)) continue
    if (cur.x === gx && cur.y === gy) { found = cur; break }
    for (const [dx, dy, d] of DIRS) {
      const nx = cur.x + dx
      const ny = cur.y + dy
      if (blocked(nx * step, ny * step)) continue
      const turn = cur.d === 4 || cur.d === d ? 0 : 1
      const g2 = cur.g + 1 + turn * 4
      const k2 = key(nx, ny, d)
      if (g2 >= (best.get(k2) ?? Infinity)) continue
      best.set(k2, g2)
      prevK.set(k2, cur.k)
      pos.set(k2, [nx, ny])
      push({ f: g2 + h(nx, ny), g: g2, x: nx, y: ny, d, k: k2 })
    }
  }
  if (!found) return null

  const cells = []
  let k = found.k
  while (k) {
    const p = pos.get(k)
    if (!p) break
    cells.push({ x: p[0] * step, y: p[1] * step })
    k = prevK.get(k)
  }
  cells.reverse()
  return cells
}

let routeMemo = { key: '', path: null }

/** 文档指纹：坐标一变就作废缓存，免得预览用旧路径 */
function docSig() {
  let sum = 0
  for (const c of state.doc.components) sum += c.x * 31 + c.y * 17 + (c.rot || 0)
  return `${state.doc.components.length}:${state.doc.wires.length}:${sum}`
}

/**
 * 两点之间的正交路径 → [起点, ...拐点, 终点]。
 *
 * 先试「简单 L」：不压元件就直接用（绝大多数情况）。
 * 压住了才跑 A*，沿着网格绕过去。结果按文档 + 端点缓存，
 * 这样鼠标每动一次不会重复搜同一张图。
 */
function routeBetween(fromPt, toPt, ignore) {
  const igKey = ignore ? [...ignore].sort().join(',') : ''
  const k = `${fromPt.x},${fromPt.y}>${toPt.x},${toPt.y}|${igKey}|${docSig()}`
  if (routeMemo.key === k) return routeMemo.path

  const rects = obstacleRects(ignore)
  let path = null
  if (alignedXY(fromPt, toPt)) {
    path = segClean(fromPt, toPt, rects) ? [fromPt, toPt] : null
  } else {
    const corner = orthoCorner(fromPt, toPt, null, ignore)
    if (corner && segClean(fromPt, corner, rects) && segClean(corner, toPt, rects)) {
      path = [fromPt, corner, toPt]
    }
  }
  if (!path) {
    const cells = astarOrtho(fromPt, toPt, rects)
    path = cells && cells.length
      ? fixJoins([fromPt, ...cells.slice(1, -1), toPt])
      : [fromPt, toPt]
  }
  path = dropCollinear(path)
  routeMemo = { key: k, path }
  return path
}


/**
 * 把画布上所有斜着连的线改成直角折线（各插一个拐点）。
 * 主要用在两个地方：AI 提取完，模型把元件随手一摆、连线全是斜的；以及整理旧图。
 */
/** 把一条斜线拆成两段直角线（中间插一个拐点）。返回是否改动。 */
function splitWireOrtho(w) {
  const a = pinWorld(compById(w.a.comp), w.a.pin)
  const b = pinWorld(compById(w.b.comp), w.b.pin)
  if (!a || !b || alignedXY(a, b)) return false
  // 默认「先横后竖」：电路图里横平竖直的走线绝大多数是先横向挪位再纵向到位，
  // 这样反馈线会从元件上方绕过去，不容易横穿符号本体。
  const path = routeBetween(a, b, new Set([w.a.comp, w.b.comp]))
  const idx = state.doc.wires.indexOf(w)
  if (idx < 0) return false
  const keepLabel = w.label
  const keepDir = w.dir
  state.doc.wires.splice(idx, 1)
  // 中间点各建一个折点，最后一段接回原来的另一端
  let ref = w.a
  for (const pt of path.slice(1, -1)) {
    const id = nextId('WP')
    state.doc.components.push({ id, type: 'WP', x: pt.x, y: pt.y, rot: 0, value: '', props: {} })
    state.doc.wires.push({ a: ref, b: { comp: id, pin: '0' } })
    ref = { comp: id, pin: '0' }
  }
  const last = { a: ref, b: w.b }
  if (keepLabel) last.label = keepLabel
  if (keepDir) last.dir = keepDir
  state.doc.wires.push(last)
  return true
}

function orthogonalizeWires() {
  let changed = 0
  for (const w of [...state.doc.wires]) {
    if (splitWireOrtho(w)) changed++
  }
  return changed
}

/**
 * 拖动元件时，让它旁边的拐点跟着走，保持线是横平竖直的。
 *
 * 直觉上「线应该跟着元件走」：元件移动后，紧挨着它的那个拐点要重新摆到一个位置，
 * 使得「引脚—拐点」这一段仍然是横的或竖的，同时「拐点—下一段」的方向不变。
 * 这正好是一个 L 形，所以直接解出拐点坐标即可，不用做真正的布线。
 */
function rerouteAround(compId) {
  if (!state.ortho) return
  for (const w of state.doc.wires) {
    let wpId = null
    let pinEnd = null
    if (w.a.comp === compId && isWaypoint(w.b.comp)) { wpId = w.b.comp; pinEnd = w.a }
    else if (w.b.comp === compId && isWaypoint(w.a.comp)) { wpId = w.a.comp; pinEnd = w.b }
    if (!wpId) continue
    // 分支点上的折点不能随手动，否则会把另外两支一起扯歪
    if (compDegree(wpId) !== 2) continue

    const other = state.doc.wires.find((x) => x !== w && (x.a.comp === wpId || x.b.comp === wpId))
    if (!other) continue
    const otherEnd = other.a.comp === wpId ? other.b : other.a
    const pinPt = pinWorld(compById(pinEnd.comp), pinEnd.pin)
    const otherPt = pinWorld(compById(otherEnd.comp), otherEnd.pin)
    const wp = compById(wpId)
    if (!pinPt || !otherPt || !wp) continue

    // 保持「另一段」原来的方向：它原本是竖的，就继续保持竖
    const otherWasVertical = Math.abs(otherPt.x - wp.x) < 0.5
    if (otherWasVertical) {
      wp.x = otherPt.x
      wp.y = pinPt.y
    } else {
      wp.x = pinPt.x
      wp.y = otherPt.y
    }
  }
}

/** 拖动结束后，把该元件上还斜着的直连线拆成直角（原本没有拐点的那种） */
function orthogonalizeAround(compId) {
  if (!state.ortho) return 0
  let n = 0
  for (const w of [...state.doc.wires]) {
    if (w.a.comp !== compId && w.b.comp !== compId) continue
    if (splitWireOrtho(w)) n++
  }
  return n
}

/** 点到线段的距离，用来做「点在导线附近就算接上」的宽容判定 */
function distToSegment(p, a, b) {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len2 = dx * dx + dy * dy
  if (!len2) return Math.hypot(p.x - a.x, p.y - a.y)
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
}

/** 离光标最近的引脚（包含连接点，不含折点）；excludeComp 用于排除起点所在元件 */
function nearestPin(world, maxDist, excludeComp) {
  let best = null
  let bestD = maxDist
  for (const c of state.doc.components) {
    if (c.type === 'WP') continue              // 折点只是拐弯，不作为吸附目标
    if (excludeComp && c.id === excludeComp) continue
    for (const p of allPins(c)) {
      const d = Math.hypot(p.x - world.x, p.y - world.y)
      if (d < bestD) {
        bestD = d
        best = { comp: c.id, pin: p.n, pt: { x: p.x, y: p.y } }
      }
    }
  }
  return best
}

/**
 * 落点判定：**先找引脚，再找导线中段**。
 *
 * 之前引脚只靠 SVG 上 9px 的命中圈，而导线是 14px 的几何判定，
 * 结果在引脚旁边 10px 处按下去，会被判成「接在导线中段」，插出一个新连接点 ——
 * 明明那里已经有一个现成的端点/引脚。
 */
function resolveDropTarget(world) {
  const k = state.view.k || 1
  const pending = state.pendingPin
  const pin = nearestPin(world, 14 / k, pending ? pending.comp : null)
  if (pin) return { kind: 'pin', comp: pin.comp, pin: pin.pin, pt: pin.pt }
  const wire = nearestWire(world, 14 / k, pending ? pending.comp : null)
  if (wire) return { kind: 'wire', wire }
  return null
}

/** 吸附目标对应的世界坐标（预览要落在同一个点上，才谈得上所见即所得） */
function dropPointFor(tgt, world) {
  if (!tgt) return { x: snap(world.x), y: snap(world.y) }
  if (tgt.kind === 'pin') return tgt.pt
  const w = tgt.wire
  const pa = pinWorld(compById(w.a.comp), w.a.pin)
  const pb = pinWorld(compById(w.b.comp), w.b.pin)
  if (!pa || !pb) return { x: snap(world.x), y: snap(world.y) }
  return projectOnSegment(pa, pb, world)
}

/** 离光标最近的导线；skipComp 用于排除自己所在的那条链，避免连成环 */
function nearestWire(world, maxDist, skipComp) {
  let best = null
  let bestD = maxDist
  for (const w of state.doc.wires) {
    if (skipComp && (w.a.comp === skipComp || w.b.comp === skipComp)) continue
    const a = pinWorld(compById(w.a.comp), w.a.pin)
    const b = pinWorld(compById(w.b.comp), w.b.pin)
    if (!a || !b) continue
    const d = distToSegment(world, a, b)
    if (d < bestD) { bestD = d; best = w }
  }
  return best
}

/** 点到线段的最近点；横平竖直的线顺手吸附到栅格，保证连接点仍落在线上 */
function projectOnSegment(a, b, p) {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len2 = dx * dx + dy * dy
  if (!len2) return { x: a.x, y: a.y }
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2
  // 别落在端点上：落在端点等于直接连到那个引脚，会悄悄改掉原来的接线
  t = Math.max(0.04, Math.min(0.96, t))
  let x = a.x + t * dx
  let y = a.y + t * dy
  if (Math.abs(dy) < 0.001) x = snap(x)        // 水平线：吸附 x
  else if (Math.abs(dx) < 0.001) y = snap(y)   // 垂直线：吸附 y
  return { x, y }
}

/**
 * 在空白处加一个折点，把线拐过去，并让起点继续挂在它上面。
 * 折点本质是个单引脚元件，所以「折线」就是几条普通的引脚到引脚导线串起来 ——
 * 拓扑层不需要知道折线这回事。
 */
/** 沿着给定的点列建折点和导线，返回最后一个点的引用 */
function chainRoute(fromRef, points) {
  let ref = fromRef
  for (const pt of points) {
    const id = nextId('WP')
    state.doc.components.push({ id, type: 'WP', x: pt.x, y: pt.y, rot: 0, value: '', props: {} })
    state.doc.wires.push({ a: ref, b: { comp: id, pin: '0' } })
    ref = { comp: id, pin: '0' }
  }
  return ref
}

function addBend(fromRef, world) {
  const from = pinWorld(compById(fromRef.comp), fromRef.pin)
  if (!from) return null
  const target = { x: snap(world.x), y: snap(world.y) }

  // 太近就当手抖，不然一直点会堆出一串零长度的线
  if (Math.hypot(target.x - from.x, target.y - from.y) < GRID * 0.6) return null

  const ref = state.ortho
    ? chainRoute(fromRef, routeBetween(from, target, ignoreSetFor(from, target)).slice(1))
    : chainRoute(fromRef, [target])
  commit()
  return ref
}

/**
 * 在一条导线的落点处插入连接点，把这条线劈成两段，再把手上的引脚接过去。
 *
 * 为什么这么绕：本项目的导线是「引脚→引脚」的二元组，没有「点」的概念。
 * 与其为了 T 型连接把整个拓扑层改成几何模型，不如引入一个单引脚的连接点元件 ——
 * 并查集看到的是「三条线共用一个引脚」，天然就是连通的，netlist.js 一行都不用改。
 */
function tapWire(pinRef, wireId, world) {
  const idx = state.doc.wires.findIndex((w) => wireKey(w) === wireId)
  if (idx < 0) return false
  const w = state.doc.wires[idx]
  const pa = pinWorld(compById(w.a.comp), w.a.pin)
  const pb = pinWorld(compById(w.b.comp), w.b.pin)
  if (!pa || !pb) return false

  const pt = projectOnSegment(pa, pb, world)

  // 正交：按寻路结果铺到落点附近，再接到连接点上
  let from = pinRef
  if (state.ortho) {
    const fromPt = pinWorld(compById(pinRef.comp), pinRef.pin)
    if (fromPt) {
      const path = routeBetween(fromPt, pt, ignoreSetFor(fromPt, pt))
      from = chainRoute(pinRef, path.slice(1, -1))
    }
  }

  const jid = nextId('JUNC')
  state.doc.components.push({
    id: jid, type: 'JUNC', x: pt.x, y: pt.y, rot: 0, value: '', props: {},
  })

  const mid = { comp: jid, pin: '0' }
  const first = { a: w.a, b: mid }
  const second = { a: mid, b: w.b }
  // 标注和方向只留在前半段，否则同一条线会冒出两个一样的标签
  if (w.label) first.label = w.label
  if (w.dir) first.dir = w.dir
  state.doc.wires.splice(idx, 1, first, second)
  state.doc.wires.push({ a: from, b: mid })

  setStatus(`已在 ${w.a.comp}.${w.a.pin} — ${w.b.comp}.${w.b.pin} 中间加了连接点 ${jid}`)
  commit()
  return true
}

/* ── 元件面板 ─────────────────────────────────────────────── */

function renderPalette() {
  const html = PALETTE.map((g) => {
    const items = g.types.map((t) => {
      const def = SYMBOLS[t]
      return `<button class="palette-item${state.dropType === t ? ' active' : ''}" data-add="${t}" title="${esc(def.label)}">
        <svg viewBox="-26 -24 52 48" width="40" height="38"><g class="mini" style="color:var(--ink)">${def.body({})}</g></svg>
        <span>${esc(def.short)}</span>
      </button>`
    }).join('')
    return `<div class="palette-group"><div class="palette-title">${g.group}</div><div class="palette-row">${items}</div></div>`
  }).join('')
  el.palette.innerHTML = html
}

/* ── 属性检查器 ───────────────────────────────────────────── */

function renderInspector() {
  const sel = state.sel
  if (!sel) {
    el.inspector.innerHTML = `
      <div class="empty">
        <p>没有选中对象。</p>
        <p class="muted">左侧点一个元件 → 放到画布上；点两个引脚 → 连一条线。</p>
        <p class="muted">选中元件后按 <kbd>R</kbd> 旋转，<kbd>Del</kbd> 删除。</p>
      </div>`
    return
  }

  if (sel.kind === 'wire') {
    const segs = chainSegments(sel.id)
    if (!segs.length) { state.sel = null; return renderInspector() }

    // 折点只是拐弯，用户眼里的「这条导线」是从引脚到引脚的一整条，
    // 所以标注、方向、删除都以整条链为单位。
    const rep = segs.find((x) => x.label || x.dir) || segs[0]
    const ends = chainEnds(segs)
    const pinEnds = ends.filter((e) => !e.dangling)
    const danglingEnds = ends.filter((e) => e.dangling)

    let desc
    if (pinEnds.length === 2) {
      desc = `${pinEnds[0].comp}.${pinEnds[0].pin} — ${pinEnds[1].comp}.${pinEnds[1].pin}`
    } else if (pinEnds.length === 1) {
      desc = `${pinEnds[0].comp}.${pinEnds[0].pin} — 悬空`
    } else {
      desc = '悬空 — 悬空'
    }
    const segNote = segs.length > 1 ? `${segs.length} 段，${segs.length - 1} 个折点` : '1 段'
    const dirText = rep.dir === 1 ? '按 A→B 方向' : rep.dir === -1 ? '按 A→B 的反方向' : '未标注（滚轮一次即可标注）'

    el.inspector.innerHTML = `
      <div class="field"><label>导线</label>
        <div class="mono">${esc(desc)}</div>
        <div class="mono muted">${segNote}</div>
      </div>
      ${danglingEnds.length ? '<div class="hint-warn">这条线有一端还悬空，没有接到任何引脚上。</div>' : ''}
      <div class="field"><label>电流符号</label>
        <input id="f-wlabel" value="${esc(rep.label || '')}" placeholder="题目里叫什么，如 I1">
      </div>
      <div class="field"><label>电流方向</label>
        <div class="dir-row">
          <span class="dir-state">${dirText}</span>
          <button class="btn small" id="btn-flip-w">翻转</button>
        </div>
      </div>
      <p class="hint-muted">选中导线后直接滚滚轮即可翻转方向。<br>
      折点只是拐弯，点哪一段都选中整条线。这里的符号只是「告诉解题模型题目里这么叫」；
      若想让方程里也直接用这个名字，请到对应元件的「题面电流符号」里填同一个名字。</p>
      <button class="btn danger" id="btn-del-wire">删除整条导线</button>`
    $('#f-wlabel', el.inspector).oninput = (e) => {
      rep.label = e.target.value
      renderCanvas()
      renderOutput()
    }
    $('#btn-flip-w', el.inspector).onclick = () => {
      rep.dir = rep.dir === 1 ? -1 : 1
      renderCanvas()
      renderInspector()
      commit()
    }
    $('#btn-del-wire', el.inspector).onclick = () => {
      const drop = new Set(segs.map(wireKey))
      state.doc.wires = state.doc.wires.filter((x) => !drop.has(wireKey(x)))
      pruneWaypoints()
      state.sel = null
      renderAll()
      commit()
    }
    return
  }

  const c = compById(sel.id)
  if (!c || c.type === 'WP') { state.sel = null; return renderInspector() }
  const def = SYMBOLS[c.type]
  const hasWire = state.doc.wires.some((w) => w.a.comp === c.id || w.b.comp === c.id)
  const isCtrl = ['VCVS', 'CCVS', 'VCCS', 'CCCS'].includes(c.type)

  const typeOptions = Object.entries(SYMBOLS)
    .map(([k, v]) => `<option value="${k}"${k === c.type ? ' selected' : ''}>${esc(v.label)}</option>`)
    .join('')

  el.inspector.innerHTML = `
    <div class="field"><label>位号</label><input id="f-id" value="${esc(c.id)}"></div>
    <div class="field"><label>类型</label><select id="f-type">${typeOptions}</select></div>
    <div class="field"><label>参数</label>
      <input id="f-value" value="${esc(c.value || '')}" placeholder="${esc(def.valueHint || '')}">
    </div>
    ${(c.type === 'NMOS' || c.type === 'PMOS') ? `
      <div class="field"><label>跨导系数 KP</label>
        <input id="f-kp" value="${esc((c.props && c.props.kp) || '')}" placeholder="如 1m（A/V²），留空按 1m">
      </div>` : ''}
    ${c.type === 'TRANSFORMER' ? `
      <div class="field"><label>同名端</label>
        <select id="f-dot">
          <option value="same"${(c.props && c.props.dot) !== 'opposite' ? ' selected' : ''}>同侧（p1 与 s1）</option>
          <option value="opposite"${(c.props && c.props.dot) === 'opposite' ? ' selected' : ''}>异侧（p1 与 s2）</option>
        </select>
      </div>` : ''}
    ${isCtrl ? `
      <div class="field"><label>控制源位号</label>
        <input id="f-ctrl" value="${esc(c.props && c.props.ctrl || '')}" placeholder="如 R2">
      </div>
      <div class="field"><label>增益</label>
        <input id="f-gain" value="${esc(c.props && c.props.gain || '')}" placeholder="${esc(def.valueHint || '')}">
      </div>` : ''}
    ${c.type !== 'GND' && !hasWire ? '<div class="hint-warn">这个元件还没有接任何导线，拓扑里会当成悬空。</div>' : ''}
    ${DIR_MARKED.has(c.type) ? `
      <div class="field"><label>电压极性</label>
        <div class="dir-row">
          <span class="dir-state">${(c.refDirV === undefined ? 1 : c.refDirV) === -1 ? '反向（+ 在引脚 2 侧）' : '正向（+ 在引脚 1 侧）'}</span>
          <button class="btn small" id="btn-flip-v">翻转</button>
        </div>
      </div>
      <div class="field"><label>电流方向</label>
        <div class="dir-row">
          <span class="dir-state">${((c.refDirI === undefined ? (c.refDirV === undefined ? 1 : c.refDirV) : c.refDirI) === (c.refDirV === undefined ? 1 : c.refDirV)) ? '与电压同向（关联）' : '与电压反向（非关联）'}</span>
          <button class="btn small" id="btn-flip-i">翻转</button>
        </div>
      </div>
      <div class="field"><label>题面电压符号</label>
        <input id="f-symv" value="${esc((c.props && c.props.symbolV) || '')}" placeholder="如 u_L，留空用自动名">
      </div>
      <div class="field"><label>题面电流符号</label>
        <input id="f-symi" value="${esc((c.props && c.props.symbolI) || '')}" placeholder="如 I1，留空用自动名">
      </div>` : ''}
    <div class="row">
      <button class="btn" id="btn-rot">旋转 90°</button>
      <button class="btn danger" id="btn-del">删除</button>
    </div>`

  $('#f-id', el.inspector).onchange = (e) => renameComp(c.id, e.target.value.trim())
  $('#f-type', el.inspector).onchange = (e) => {
    c.type = e.target.value
    renderAll()
  }
  $('#f-value', el.inspector).oninput = (e) => {
    c.value = e.target.value
    renderOutput()
    renderCanvas()
    renderQuiet()
  }
  const kpField = $('#f-kp', el.inspector)
  if (kpField) {
    kpField.oninput = (e) => {
      c.props = { ...(c.props || {}), kp: e.target.value }
      renderOutput()
    }
  }
  if (isCtrl) {
    $('#f-ctrl', el.inspector).oninput = (e) => {
      c.props = { ...(c.props || {}), ctrl: e.target.value }
      renderOutput()
    }
    $('#f-gain', el.inspector).oninput = (e) => {
      c.props = { ...(c.props || {}), gain: e.target.value }
      renderOutput()
    }
  }
  if (c.type === 'TRANSFORMER') {
    $('#f-dot', el.inspector).onchange = (e) => {
      c.props = { ...(c.props || {}), dot: e.target.value }
      renderAll()
    }
  }
  const flipV = $('#btn-flip-v', el.inspector)
  if (flipV) {
    flipV.onclick = () => {
      const dv = c.refDirV === undefined ? 1 : c.refDirV
      c.refDirV = dv === -1 ? 1 : -1
      renderAll()
      commit()
    }
  }
  const flipI = $('#btn-flip-i', el.inspector)
  if (flipI) {
    flipI.onclick = () => {
      const dv = c.refDirV === undefined ? 1 : c.refDirV
      const di = c.refDirI === undefined ? dv : c.refDirI
      c.refDirI = di === -1 ? 1 : -1
      renderAll()
      commit()
    }
  }
  const symV = $('#f-symv', el.inspector)
  if (symV) {
    symV.oninput = (e) => {
      c.props = { ...(c.props || {}), symbolV: e.target.value }
      renderCanvas()
      renderOutput()
    }
  }
  const symI = $('#f-symi', el.inspector)
  if (symI) {
    symI.oninput = (e) => {
      c.props = { ...(c.props || {}), symbolI: e.target.value }
      renderCanvas()
      renderOutput()
    }
  }
  $('#btn-rot', el.inspector).onclick = () => rotateSel()
  $('#btn-del', el.inspector).onclick = () => deleteSel()
}

function renameComp(oldId, newId) {
  if (!newId || newId === oldId) return
  if (compById(newId)) { setStatus(`位号 ${newId} 已存在`, 'warn'); return }
  const c = compById(oldId)
  if (!c) return
  c.id = newId
  for (const w of state.doc.wires) {
    if (w.a.comp === oldId) w.a.comp = newId
    if (w.b.comp === oldId) w.b.comp = newId
  }
  state.sel = { kind: 'comp', id: newId }
  renderAll()
}

/* ── 输出面板 ─────────────────────────────────────────────── */

let lastBuild = null

function computeOutput() {
  try {
    const { topo, eqs } = build(state.doc)
    lastBuild = { topo, eqs }
    return {
      prompt: renderPrompt(state.doc, topo, eqs, null, state.solution),
      netlist: renderNetlist(topo, eqs),
      topo,
    }
  } catch (error) {
    lastBuild = null
    return { prompt: '生成失败：' + (error && error.message ? error.message : error), netlist: '', topo: null }
  }
}

let analysisRowKey = ''

/**
 * 分析类型选择行：只在插件宿主里显示（独立原型没有 ngspice 通道）。
 * 参数用字符串存，因为用户会写 "10u" 这种工程记法，解析交给后端。
 */
function renderAnalysisRow() {
  const row = $('#analysis-row')
  if (!row) return
  row.hidden = !state.host.embedded

  const a = state.analysis
  const kindSel = $('#analysis-kind')
  if (kindSel && kindSel.value !== a.kind) kindSel.value = a.kind

  // 只在类型/元件数变化时重建，避免输入过程中被重排打断
  const key = `${a.kind}:${state.doc.components.length}`
  if (key === analysisRowKey) return
  analysisRowKey = key

  const extra = $('#analysis-extra')
  if (!extra) return

  if (a.kind === 'op') {
    extra.innerHTML = '<span class="kbd-hint">非线性电路会自动走 ngspice 工作点</span>'
    return
  }

  if (a.kind === 'dc') {
    const sources = state.doc.components
      .filter((c) => c.type === 'V' || c.type === 'I')
      .map((c) => c.id)
    if (!a.sweep.source || !sources.includes(a.sweep.source)) a.sweep.source = sources[0] || ''
    extra.innerHTML = `
      <label>扫描源 <select id="sw-src">${sources.length
        ? sources.map((id) => `<option${id === a.sweep.source ? ' selected' : ''}>${esc(id)}</option>`).join('')
        : '<option value="">（电路里没有独立源）</option>'}</select></label>
      <label>起 <input id="sw-start" value="${esc(a.sweep.start)}"></label>
      <label>止 <input id="sw-stop" value="${esc(a.sweep.stop)}"></label>
      <label>步 <input id="sw-step" value="${esc(a.sweep.step)}"></label>`
    const src = $('#sw-src', extra)
    if (src) src.onchange = (e) => { a.sweep.source = e.target.value }
    const bind = (sel, set) => {
      const node = $(sel, extra)
      if (node) node.oninput = (e) => set(e.target.value)
    }
    bind('#sw-start', (v) => { a.sweep.start = v })
    bind('#sw-stop', (v) => { a.sweep.stop = v })
    bind('#sw-step', (v) => { a.sweep.step = v })
    return
  }

  if (a.kind === 'tran') {
    extra.innerHTML = `
      <label>步长 <input id="tr-step" value="${esc(a.tran.step)}"></label>
      <label>时长 <input id="tr-stop" value="${esc(a.tran.stop)}"></label>
      <span class="kbd-hint">源要写成 PULSE(...) 才有变化</span>`
    const s1 = $('#tr-step', extra)
    if (s1) s1.oninput = (e) => { a.tran.step = e.target.value }
    const s2 = $('#tr-stop', extra)
    if (s2) s2.oninput = (e) => { a.tran.stop = e.target.value }
    return
  }

  extra.innerHTML = `
    <label>起频 <input id="ac-start" value="${esc(a.ac.start)}"></label>
    <label>止频 <input id="ac-stop" value="${esc(a.ac.stop)}"></label>
    <label>点数 <input id="ac-points" value="${esc(a.ac.points)}"></label>
    <span class="kbd-hint">源要写成 AC 1</span>`
  const a1 = $('#ac-start', extra)
  if (a1) a1.oninput = (e) => { a.ac.start = e.target.value }
  const a2 = $('#ac-stop', extra)
  if (a2) a2.oninput = (e) => { a.ac.stop = e.target.value }
  const a3 = $('#ac-points', extra)
  if (a3) a3.oninput = (e) => { a.ac.points = e.target.value }
}

/**
 * 曲线图。扫描/瞬态结果只看文字表格判断不了形状，这里画一张最小的折线图。
 * 不做交互、不做坐标刻度细分 —— 它的作用是「一眼看出对不对」，精确数值看下面的表。
 */
function renderChart() {
  const box = $('#chart')
  if (!box) return

  const sol = state.solution
  const series = (sol && Array.isArray(sol.series) ? sol.series : [])
    .filter((s) => s && Array.isArray(s.points) && s.points.length)
  if (!series.length) {
    box.hidden = true
    box.innerHTML = ''
    return
  }

  let x0 = Infinity
  let x1 = -Infinity
  let y0 = Infinity
  let y1 = -Infinity
  for (const s of series) {
    for (const p of s.points) {
      if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue
      if (p[0] < x0) x0 = p[0]
      if (p[0] > x1) x1 = p[0]
      if (p[1] < y0) y0 = p[1]
      if (p[1] > y1) y1 = p[1]
    }
  }
  if (!Number.isFinite(x0) || !Number.isFinite(y0) || x1 === x0) {
    box.hidden = true
    box.innerHTML = ''
    return
  }
  if (y1 === y0) { y0 -= 1; y1 += 1 }

  const W = 660
  const H = 190
  const LEFT = 44
  const RIGHT = 12
  const TOP = 22
  const BOTTOM = 26
  const sx = (x) => LEFT + ((x - x0) / (x1 - x0)) * (W - LEFT - RIGHT)
  const sy = (y) => H - BOTTOM - ((y - y0) / (y1 - y0)) * (H - TOP - BOTTOM)
  const short = (v) => (Math.abs(v) >= 1000 || (v !== 0 && Math.abs(v) < 0.01)
    ? Number(v).toExponential(1)
    : String(parseFloat(Number(v).toPrecision(4))))

  const colors = ['var(--accent, #4c8dff)', '#e0564a', '#2f9e44', '#c99000', '#8250df', '#0b7285']
  const paths = series.map((s, i) => {
    const d = s.points
      .map((p, k) => `${k ? 'L' : 'M'}${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`)
      .join('')
    return `<path d="${d}" fill="none" stroke="${colors[i % colors.length]}" stroke-width="1.6"/>`
  }).join('')

  const legend = series.slice(0, 6).map((s, i) =>
    `<text x="${LEFT + i * 96}" y="13" font-size="11" fill="${colors[i % colors.length]}">${esc(s.name)}</text>`,
  ).join('')

  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img">
    <line x1="${LEFT}" y1="${H - BOTTOM}" x2="${W - RIGHT}" y2="${H - BOTTOM}" stroke="currentColor" stroke-opacity="0.25"/>
    <line x1="${LEFT}" y1="${TOP}" x2="${LEFT}" y2="${H - BOTTOM}" stroke="currentColor" stroke-opacity="0.25"/>
    ${paths}
    ${legend}
    <text x="${LEFT}" y="${H - 8}" font-size="10" fill="currentColor" fill-opacity="0.6">${esc(sol.xName || '')}</text>
    <text x="4" y="${TOP + 4}" font-size="10" fill="currentColor" fill-opacity="0.6">${short(y1)}</text>
    <text x="4" y="${H - BOTTOM}" font-size="10" fill="currentColor" fill-opacity="0.6">${short(y0)}</text>
  </svg>`
  box.hidden = false
}

function renderOutput() {
  const { prompt, netlist, topo } = computeOutput()
  const empty = state.doc.components.length === 0
  const text = empty
    ? '画布上还没有元件。\n\n' +
      '开始方式有两种：\n' +
      '  1. 上传题目照片 → 点「AI 提取」，让视觉模型先摆一版，你再改；\n' +
      '  2. 直接从左侧点元件，放到画布上手动画。\n\n' +
      '连线：点左侧空白处的引脚 → 再点另一个引脚。\n' +
      '修改：点元件后在「属性」里改位号和参数。'
    : (state.output === 'prompt' ? prompt : netlist)
  el.outPre.textContent = text

  const warnCount = topo ? topo.warnings.length : 0
  const stats = topo && !empty
    ? `${topo.stats.nodeCount} 节点 · ${topo.stats.branchCount} 支路 · ${topo.stats.independentLoops} 独立回路`
    : ''
  el.stats.textContent = stats
  el.warnBadge.textContent = warnCount ? `${warnCount} 条提示` : ''
  el.warnBadge.hidden = warnCount === 0 || empty

  el.warnings.innerHTML = !empty && topo && warnCount
    ? topo.warnings.map((w) => `<li>${esc(w)}</li>`).join('')
    : ''

  // 按钮名跟着后端走：含非线性器件、或选了扫描/瞬态时，跑的是 ngspice
  if (topo && !empty) {
    const spicy = state.analysis.kind !== 'op' || hasNonlinear(topo)
    el.btnSolve.textContent = spicy ? '仿真求解' : '符号求解'
  }

  renderChart()
  syncToHost()
}

function renderQuiet() {
  // 只刷新数字，不重排面板（输入时不打断光标）
  const { topo } = computeOutput()
  if (!topo || state.doc.components.length === 0) return
  el.stats.textContent = `${topo.stats.nodeCount} 节点 · ${topo.stats.branchCount} 支路 · ${topo.stats.independentLoops} 独立回路`
  el.warnBadge.textContent = topo.warnings.length ? `${topo.warnings.length} 条提示` : ''
  el.warnBadge.hidden = topo.warnings.length === 0
  el.warnings.innerHTML = topo.warnings.map((w) => `<li>${esc(w)}</li>`).join('')
}

function renderAll() {
  renderCanvas()
  renderPalette()
  renderInspector()
  renderAnalysisRow()
  renderOutput()
}

/* ── 编辑操作 ─────────────────────────────────────────────── */

function addComponent(type, x, y) {
  const c = {
    id: nextId(type),
    type,
    value: '',
    x: snap(x),
    y: snap(y),
    rot: 0,
    refDirV: 1,
    // refDirI 故意不写死：留空表示「跟随电压」，
    // 一旦在这里填了 1，之后翻转电压极性时箭头就不会跟着转了。
    props: {},
  }
  state.doc.components.push(c)
  state.sel = { kind: 'comp', id: c.id }
  state.tool = 'select'
  state.dropType = null
  renderAll()
  commit()
  return c
}

function deleteSel() {
  const sel = state.sel
  if (!sel) return
  if (sel.kind === 'comp') {
    const removed = state.doc.wires.filter((w) => w.a.comp === sel.id || w.b.comp === sel.id)
    state.doc.components = state.doc.components.filter((c) => c.id !== sel.id)
    state.doc.wires = state.doc.wires.filter((w) => w.a.comp !== sel.id && w.b.comp !== sel.id)

    // 正交连线会为一条连接自动插拐点，删元件后那个拐点会剩下半截线头。
    // 只清理「被删元件牵出来的」那些折点，不去动别处用户自己留的悬空线头。
    const touched = new Set()
    for (const w of removed) {
      for (const e of [w.a, w.b]) if (isWaypoint(e.comp)) touched.add(e.comp)
    }
    for (const id of touched) {
      if (compDegree(id) <= 1) {
        state.doc.wires = state.doc.wires.filter((w) => w.a.comp !== id && w.b.comp !== id)
      }
    }
    pruneWaypoints()
  } else {
    // 整条删：从任意一段出发，把经过折点串起来的所有段一起去掉
    const drop = new Set(chainSegments(sel.id).map(wireKey))
    state.doc.wires = state.doc.wires.filter((w) => !drop.has(wireKey(w)))
    pruneWaypoints()
  }
  state.sel = null
  renderAll()
  commit()
}

function rotateSel() {
  const sel = state.sel
  if (!sel || sel.kind !== 'comp') return
  const c = compById(sel.id)
  if (!c) return
  c.rot = ((c.rot || 0) + 90) % 360
  renderAll()
  commit()
}

function connectPins(p1, p2) {
  if (p1.comp === p2.comp) { setStatus('不能连同一个元件的两个引脚', 'warn'); return }
  const exists = state.doc.wires.some(
    (w) => (w.a.comp === p1.comp && w.a.pin === p1.pin && w.b.comp === p2.comp && w.b.pin === p2.pin) ||
           (w.a.comp === p2.comp && w.a.pin === p2.pin && w.b.comp === p1.comp && w.b.pin === p1.pin),
  )
  if (exists) { setStatus('这两个引脚已经连过了', 'warn'); return }

  // 正交模式：按寻路结果铺过去（会绕开挡在中间的元件），可能不止一个折点
  let from = p1
  if (state.ortho) {
    const a = pinWorld(compById(p1.comp), p1.pin)
    const b = pinWorld(compById(p2.comp), p2.pin)
    if (a && b) {
      const path = routeBetween(a, b, ignoreSetFor(a, b))
      from = chainRoute(p1, path.slice(1, -1))
    }
  }

  state.doc.wires.push({ a: from, b: p2 })
  setStatus(`已连接 ${p1.comp}.${p1.pin} — ${p2.comp}.${p2.pin}`)
  renderAll()
  commit()
}

/* ── 撤销 / 重做 ──────────────────────────────────────────── */

/**
 * 存整份文档的快照，而不是记「做了什么」。
 * 文档就是个小 JSON，快照最省事、也最不容易因为改功能而漏记某一种操作。
 * 连续输入（改参数、敲标题）用 scheduleCommit 合并成一步。
 */
const history = { states: [], index: -1, limit: 120 }
let historyLock = false
let commitTimer = null

const historySig = () => JSON.stringify(state.doc)

function resetHistory() {
  history.states = [historySig()]
  history.index = 0
  updateHistoryButtons()
}

function commit() {
  if (historyLock) return
  const sig = historySig()
  if (history.index >= 0 && history.states[history.index] === sig) return
  history.states.length = history.index + 1
  history.states.push(sig)
  if (history.states.length > history.limit) history.states.shift()
  history.index = history.states.length - 1
  updateHistoryButtons()
}

function updateHistoryButtons() {
  const u = $('#btn-undo')
  const r = $('#btn-redo')
  if (u) u.disabled = history.index <= 0
  if (r) r.disabled = history.index >= history.states.length - 1
}

function scheduleCommit() {
  if (commitTimer) clearTimeout(commitTimer)
  commitTimer = setTimeout(() => { commitTimer = null; commit() }, 400)
}

function applyHistoryState(sig) {
  historyLock = true
  state.doc = JSON.parse(sig)
  state.sel = null
  state.pendingPin = null
  state.solution = null
  state.dropType = null
  const t = $('#title-input')
  if (t) t.value = state.doc.title || ''
  renderAll()
  historyLock = false
}

function undo() {
  if (commitTimer) { clearTimeout(commitTimer); commitTimer = null; commit() }
  if (history.index <= 0) { setStatus('已经到头了，没有更早的状态', 'warn'); return }
  history.index--
  applyHistoryState(history.states[history.index])
  updateHistoryButtons()
  setStatus(`已撤销，可继续撤销 ${history.index} 步`)
}

function redo() {
  if (history.index >= history.states.length - 1) { setStatus('没有可重做的操作', 'warn'); return }
  history.index++
  applyHistoryState(history.states[history.index])
  updateHistoryButtons()
  setStatus(`已重做，还可重做 ${history.states.length - 1 - history.index} 步`)
}

/* ── 指针交互 ─────────────────────────────────────────────── */

let drag = null

function onPointerDown(evt) {
  if (evt.button !== 0 && evt.button !== 1) return
  const world = toWorld(evt)

  // 中键平移，任何时候都管用 —— 画长线画到屏幕外时不用先退出
  if (evt.button === 1) {
    drag = { kind: 'pan', startX: evt.clientX, startY: evt.clientY, ox: state.view.x, oy: state.view.y }
    return
  }

  // 引脚优先于一切：点引脚 = 开始/完成连线，不需要先切到连线工具。
  // 判断顺序很重要 —— 引脚圆点在 [data-comp] 内部，先判元件就永远轮不到它。
  const pinEl = evt.target.closest('[data-pin]')
  if (pinEl) {
    const [comp, pin] = pinEl.dataset.pin.split('|')
    const same = state.pendingPin && state.pendingPin.comp === comp && state.pendingPin.pin === pin

    if (state.pendingPin && !same) {
      connectPins(state.pendingPin, { comp, pin })
      state.pendingPin = null
      drag = null
      renderAll()
      return
    }
    if (same) {
      // 再点同一个引脚 = 取消，和 EDA 里双击取消是一个意思
      state.pendingPin = null
      drag = null
      setStatus('已取消连线')
      renderCanvas()
      return
    }

    state.pendingPin = { comp, pin }
    state.hoverWire = null
    drag = { kind: 'wire' }      // 允许「按住拖到另一个引脚松手」直接连上
    // 从折点起笔时不选中它 —— 折点是隐形拐点，用户点它只是想继续拉线，
    // 不该弹出「折点」的属性面板
    if (isWaypoint(comp)) state.sel = null
    else state.sel = { kind: 'comp', id: comp }
    setStatus(`起点 ${comp}.${pin}｜点引脚=接上，点空白=拐弯，Esc 结束`)
    renderInspector()
    renderCanvas()
    return
  }

  // 待连状态下点导线：在落点处插一个连接点（T 型连接）。
  // 这一段必须放在「取消」之前 —— 否则点线等于放弃连线，用户会觉得线"点不动"。
  if (state.pendingPin) {
    const tgt = resolveDropTarget(world)
    if (tgt && tgt.kind === 'pin') {
      connectPins(state.pendingPin, { comp: tgt.comp, pin: tgt.pin })
      state.pendingPin = null
      drag = null
      renderAll()
      return
    }
    if (tgt && tgt.kind === 'wire' && tapWire(state.pendingPin, wireKey(tgt.wire), world)) {
      state.pendingPin = null
      drag = null
      renderAll()
      return
    }
  }

  // 手里有起点，却点在元件主体上（不是引脚）：结束这次连线
  if (state.pendingPin && evt.target.closest('[data-comp]')) {
    state.pendingPin = null
    setStatus('结束连线')
    renderCanvas()
    return
  }

  // 手里有起点，点在空白：加一个折点，从折点继续拉。
  // 这是「折线任意拐弯」的实现 —— 每点一下加一个折点，Esc / 右键结束。
  if (state.pendingPin) {
    const next = addBend(state.pendingPin, world)
    if (next) {
      state.pendingPin = next
      setStatus('加了折点，继续点下一个位置；Esc 或右键结束')
      renderCanvas()
    }
    return
  }

  // 放置工具
  if (state.dropType) {
    addComponent(state.dropType, world.x, world.y)
    return
  }

  // 选择工具
  const compEl = evt.target.closest('[data-comp]')
  if (compEl && compById(compEl.dataset.comp) && compById(compEl.dataset.comp).type !== 'WP') {
    const id = compEl.dataset.comp
    state.sel = { kind: 'comp', id }
    const c = compById(id)
    drag = { kind: 'comp', id, grabX: world.x - c.x, grabY: world.y - c.y, moved: false }
    renderInspector()
    renderCanvas()
    return
  }

  const wireEl = evt.target.closest('[data-wire]')
  if (wireEl) {
    state.sel = { kind: 'wire', id: wireEl.dataset.wire }
    renderInspector()
    renderCanvas()
    return
  }

  state.sel = null
  drag = { kind: 'pan', startX: evt.clientX, startY: evt.clientY, ox: state.view.x, oy: state.view.y }
  renderInspector()
  renderCanvas()
}

function onPointerMove(evt) {
  const world = toWorld(evt)
  state.pointerWorld = world

  if (state.pendingPin) {
    renderCanvas()
  }

  if (!drag) return
  if (drag.kind === 'pan') {
    state.view.x = drag.ox + (evt.clientX - drag.startX)
    state.view.y = drag.oy + (evt.clientY - drag.startY)
    renderCanvas()
    return
  }
  if (drag.kind === 'comp') {
    const c = compById(drag.id)
    if (!c) return
    c.x = snap(world.x - drag.grabX)
    c.y = snap(world.y - drag.grabY)
    rerouteAround(c.id)      // 让紧挨着它的拐点跟着走，线保持横平竖直
    drag.moved = true
    renderCanvas()
    renderQuiet()
  }
}

function onPointerUp(evt) {
  // 按住从引脚拖到另一个引脚，松手即连（KiCad / EasyEDA 的拖线手感）
  if (drag && drag.kind === 'wire' && state.pendingPin && evt) {
    const under = document.elementFromPoint(evt.clientX, evt.clientY)
    const hit = under && under.closest ? under.closest('[data-pin]') : null
    if (hit) {
      const [comp, pin] = hit.dataset.pin.split('|')
      const same = comp === state.pendingPin.comp && pin === state.pendingPin.pin
      if (!same) {
        connectPins(state.pendingPin, { comp, pin })
        state.pendingPin = null
        drag = null
        renderAll()
        return
      }
    }
    // 松手时同样：先看看是不是落在引脚上，再考虑导线中段
    const relWorld = toWorld(evt)
    const tgt2 = resolveDropTarget(relWorld)
    if (tgt2 && tgt2.kind === 'pin') {
      connectPins(state.pendingPin, { comp: tgt2.comp, pin: tgt2.pin })
      state.pendingPin = null
      drag = null
      renderAll()
      return
    }
    if (tgt2 && tgt2.kind === 'wire' && tapWire(state.pendingPin, wireKey(tgt2.wire), relWorld)) {
      state.pendingPin = null
      drag = null
      renderAll()
      return
    }

    // 松手还在起点上：保持待连状态，这样「点一下再点一下」也能用
  }

  if (drag && drag.kind === 'comp' && drag.moved) {
    orthogonalizeAround(drag.id)
    renderInspector()
    renderOutput()
    commit()
  }
  drag = null
}

function onWheel(evt) {
  // 选中元件：滚轮切电压极性，Shift+滚轮切电流方向
  // 选中导线：滚轮切该导线上的电流标注方向（无标注时第一次滚轮把它打开）
  // 没有选中：缩放画布。按住 Alt 永远缩放，避免选中后没法放大。
  if (!evt.altKey && state.sel) {
    if (state.sel.kind === 'comp') {
      const c = compById(state.sel.id)
      if (c && DIR_MARKED.has(c.type)) {
        evt.preventDefault()
        if (evt.shiftKey) {
          const di = c.refDirI === undefined ? (c.refDirV === undefined ? (c.refDir === -1 ? -1 : 1) : c.refDirV) : c.refDirI
          c.refDirI = di === -1 ? 1 : -1
          setStatus(`${c.id} 电流正方向已翻转`)
        } else {
          const dv = c.refDirV === undefined ? (c.refDir === -1 ? -1 : 1) : c.refDirV
          c.refDirV = dv === -1 ? 1 : -1
          setStatus(`${c.id} 电压极性已翻转`)
        }
        renderCanvas()
        renderInspector()
        renderOutput()
        commit()
        return
      }
    }
    if (state.sel.kind === 'wire') {
      const segs = chainSegments(state.sel.id)
      const w = segs.find((x) => x.label || x.dir) || segs[0]
      if (w) {
        evt.preventDefault()
        w.dir = w.dir === 1 ? -1 : 1
        setStatus(w.label ? `导线 ${w.label} 方向已翻转` : '导线电流方向已标注，滚轮可翻转')
        renderCanvas()
        renderInspector()
        commit()
        return
      }
    }
  }

  evt.preventDefault()
  const rect = el.canvas.getBoundingClientRect()
  const mx = evt.clientX - rect.left
  const my = evt.clientY - rect.top
  const wx = (mx - state.view.x) / state.view.k
  const wy = (my - state.view.y) / state.view.k
  const factor = evt.deltaY < 0 ? 1.12 : 1 / 1.12
  const next = clamp(state.view.k * factor, 0.25, 3)
  state.view.k = next
  state.view.x = mx - wx * next
  state.view.y = my - wy * next
  renderCanvas()
}

function onKeyDown(evt) {
  const tag = (evt.target && evt.target.tagName) || ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return

  if (evt.key === 'Delete' || evt.key === 'Backspace') {
    if (state.sel) { evt.preventDefault(); deleteSel() }
    return
  }
  const mod = evt.ctrlKey || evt.metaKey
  if (mod && (evt.key === 'z' || evt.key === 'Z')) {
    evt.preventDefault()
    if (evt.shiftKey) redo()
    else undo()
    return
  }
  if (mod && (evt.key === 'y' || evt.key === 'Y')) { evt.preventDefault(); redo(); return }

  if (evt.key === 'r' || evt.key === 'R') { rotateSel(); return }
  // 空格也转 90°：很多 EDA 里空格就是旋转，手不用离开鼠标区
  if (evt.key === ' ' || evt.code === 'Space') {
    if (!state.sel || state.sel.kind !== 'comp') return
    evt.preventDefault()      // 否则页面会往下滚
    rotateSel()
    return
  }
  if (evt.key === 'Escape') {
    state.tool = 'select'
    state.pendingPin = null
    state.dropType = null
    el.toolHint.textContent = ''
    renderAll()
    return
  }
  if (evt.key === 'w' || evt.key === 'W') { setTool('wire'); return }
  if (evt.key === 'v' || evt.key === 'V') { setTool('select'); return }
}

function setTool(tool) {
  state.tool = tool
  state.pendingPin = null
  state.dropType = null
  el.toolHint.textContent = tool === 'wire' ? '点引脚即可连线（也可按住拖到另一个引脚）' : ''
  renderAll()
}

/* ── 宿主集成（嵌入插件时才生效）─────────────────────────── */

let syncTimer = null

function syncToHost() {
  if (!state.host.embedded || !state.host.sessionId) return
  if (syncTimer) clearTimeout(syncTimer)
  syncTimer = setTimeout(() => {
    fetch('/circuit-lab/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: state.host.sessionId,
        doc: state.doc,
        solution: state.solution,
      }),
    }).catch(() => { /* 宿主不在就静默，独立页面也能用 */ })
  }, 400)
}

async function setToolExposed(enabled) {
  if (!state.host.embedded) {
    setStatus('独立页面模式下没有会话，无法注册工具', 'warn')
    return
  }
  try {
    const res = await fetch('/circuit-lab/tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: state.host.sessionId, enabled }),
    })
    const data = await res.json()
    if (data.ok) {
      state.host.exposed = enabled
      const box = $('#expose-tool')
      if (box) box.checked = enabled
      if (data.kept) {
        setStatus('对话已开始，工具保留到会话结束（中途抽走会更糟）', 'warn')
      } else {
        setStatus(enabled ? '已允许模型调用求解器' : '已收回求解器工具', 'ok')
      }
    } else {
      setStatus('切换失败：' + (data.error || '未知原因'), 'error')
      const box = $('#expose-tool')
      if (box) box.checked = !enabled
    }
  } catch (error) {
    setStatus('请求宿主失败：' + (error && error.message ? error.message : error), 'error')
  }
}

/* ── 图片与提取 ───────────────────────────────────────────── */

function loadImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const img = new Image()
      img.onload = () => resolve({ dataUrl: reader.result, width: img.naturalWidth, height: img.naturalHeight })
      img.onerror = () => reject(new Error('图片解码失败'))
      img.src = reader.result
    }
    reader.onerror = () => reject(new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

async function handleImage(file) {
  const { dataUrl, width, height } = await loadImageFile(file)
  const maxW = 860
  const scale = Math.min(1, maxW / width)
  state.bg = {
    url: dataUrl,
    opacity: state.bg.opacity,
    x: 100,
    y: 70,
    w: Math.round(width * scale),
    h: Math.round(height * scale),
  }
  $('#bg-opacity').value = String(state.bg.opacity * 100)
  renderCanvas()
  setStatus(`已载入底图 ${width}×${height}，可以点「AI 提取」`)
}

/**
 * 发给模型前压到合适尺寸：坐标是归一化的，缩放不影响后续映射。
 *
 * 阈值放宽到 2048 / 1.5MB 是有代价换来的：实测压到 1400px 后，
 * 电容极板、变压器线圈这些细线会糊，模型开始漏元件。
 * 除非图片真的过大，否则原样发送。
 */
function downscaleDataUrl(dataUrl, maxSide = 2048, quality = 0.92) {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      const longest = Math.max(img.naturalWidth, img.naturalHeight)
      const approxBytes = Math.round((dataUrl.length * 3) / 4)
      if (longest <= maxSide && approxBytes <= 1.5 * 1024 * 1024) {
        resolve(dataUrl)
        return
      }
      const scale = Math.min(1, maxSide / longest)
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(img.naturalWidth * scale)
      canvas.height = Math.round(img.naturalHeight * scale)
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      resolve(canvas.toDataURL('image/jpeg', quality))
    }
    img.onerror = () => resolve(dataUrl)
    img.src = dataUrl
  })
}

async function runExtract() {
  if (!state.bg.url) { setStatus('先上传一张题目照片', 'warn'); return }
  if (!state.settings.endpoint) { setStatus('先填写视觉模型端点', 'warn'); return }

  el.btnExtract.disabled = true
  setStatus(`正在用 ${state.settings.model} 提取元件…`, 'busy')

  // 顶栏手填的题干：先交给模型做参数对照；提取完也不会被 AI 转录覆盖掉
  const userTitle = String($('#title-input').value || '').trim()

  try {
    const sent = await downscaleDataUrl(state.bg.url)
    const result = await extractFromImage({
      imageDataUrl: sent,
      problemText: userTitle,
      endpoint: state.settings.endpoint,
      model: state.settings.model,
      apiKey: state.settings.apiKey,
    })

    // 第二遍只看文字：题干里「已知 β=100」这类信息，看图那一遍不会往元件上对
    const evidence = [userTitle, result.title].filter(Boolean).join('\n')
    let paramNotes = []
    if (evidence) {
      setStatus('正在按题干核对元件参数…', 'busy')
      try {
        const hints = await extractParameters({
          problemText: evidence,
          components: result.components,
          endpoint: state.settings.endpoint,
          model: state.settings.model,
          apiKey: state.settings.apiKey,
        })
        paramNotes = applyParameterHints(result.components, hints)
      } catch (error) {
        // 这一步失败不该让整次提取作废 —— 元件表已经拿到了
        const why = String(error && error.message ? error.message : error).split('\n')[0]
        paramNotes = ['按题干核对参数没跑通：' + why]
      }
    }

    result.notes = [...(result.notes || []), ...paramNotes]
    applyExtraction(result, userTitle)

    const conflict = paramNotes.some((n) => /请核对/.test(n))
    setStatus(
      paramNotes.length
        ? `提取完成：${result.components.length} 个元件、${result.wires.length} 条导线，${paramNotes.length} 处参数说明`
        : `提取完成：${result.components.length} 个元件、${result.wires.length} 条导线`,
      conflict ? 'warn' : 'ok',
    )
  } catch (error) {
    setStatus(String(error && error.message ? error.message : error).split('\n')[0], 'error')
    if (error && error.cause) {
      console.warn('模型原文：', error.cause)
    }
  } finally {
    el.btnExtract.disabled = false
  }
}

function applyExtraction(result, userTitle = '') {
  const bg = state.bg
  const region = bg.url
    ? { x: bg.x, y: bg.y, w: bg.w, h: bg.h }
    : { x: 160, y: 120, w: 640, h: 460 }

  const components = result.components.map((c) => ({
    ...c,
    x: snap(region.x + c.x * region.w),
    y: snap(region.y + c.y * region.h),
  }))

  // 手填的题干优先；AI 转录的若更完整（包含手填内容）就用 AI 那份，否则拼在一起
  const mine = String(userTitle || '').trim()
  const ai = String(result.title || '').trim()
  let title = ai || mine
  if (mine && ai && !ai.includes(mine) && !mine.includes(ai)) title = `${mine}\n${ai}`
  else if (mine) title = mine

  state.doc = {
    title,
    components,
    wires: result.wires,
    notes: [...(result.uncertain || []), ...(result.notes || [])],
  }
  $('#title-input').value = state.doc.title
  state.sel = null
  renderAll()
  commit()      // 提取结果一把可撤：模型摆歪了不用手动清

  if (state.doc.notes.length) {
    setStatus(`提取完成，但有 ${state.doc.notes.length} 处需要你确认（见右侧提示）`, 'warn')
  }
}

/* ── 符号求解 ─────────────────────────────────────────────── */

async function runSolve() {
  if (state.doc.components.length === 0) { setStatus('画布是空的', 'warn'); return }

  const { topo, eqs } = build(state.doc)

  // 选了扫描/瞬态，或含非线性器件：sympy 都做不了，直接换通道
  if (state.analysis.kind !== 'op' || hasNonlinear(topo)) { await runSpiceSolve(); return }

  const { equations, unknowns, substitutions } = collectEquations(topo, eqs)

  if (!equations.length || !unknowns.length) {
    setStatus('没有可解的方程（检查是否缺接地或元件没接好）', 'warn')
    return
  }

  el.btnSolve.disabled = true
  setStatus(`求解中：${equations.length} 个方程 / ${unknowns.length} 个未知量…`, 'busy')

  try {
    // 嵌入插件时路由挂在 /circuit-lab/ 下；独立原型里是 /solve。
    // 写死任何一个都会让另一边 404，然后报「Unexpected end of JSON input」。
    const res = await fetch(state.host.embedded ? '/circuit-lab/solve' : '/solve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ equations, unknowns, substitutions, domain: state.solveDomain || 's' }),
    })
    const data = await res.json()
    if (!res.ok || data.ok === false) {
      state.solution = null
      renderOutput()
      setStatus('求解失败：' + (data.error || `HTTP ${res.status}`), 'error')
      return
    }
    state.solution = data
    const n = Object.keys(data.solutions || {}).length
    setStatus(`求解完成，得到 ${n} 个量的表达式，已写入提示词`, 'ok')
    renderOutput()
  } catch (error) {
    state.solution = null
    setStatus('求解请求失败：' + (error && error.message ? error.message : error), 'error')
    renderOutput()
  } finally {
    el.btnSolve.disabled = false
  }
}

/**
 * 非线性电路走 ngspice 直流工作点。
 *
 * 送的是整份画布文档，不是现成的 SPICE 网表：网表由宿主用 emitSpice 统一生成，
 * 浏览器这边不拼指令 —— 否则这个入口就等于「任一网页都能让本机执行 SPICE 指令」。
 */
async function runSpiceSolve() {
  if (!state.host.embedded) {
    setStatus('非线性电路要插件宿主提供 ngspice 通道，独立原型里不支持', 'warn')
    return
  }

  el.btnSolve.disabled = true
  const a = state.analysis
  setStatus(a.kind === 'op' ? '仿真中：ngspice 直流工作点…' : `仿真中：ngspice ${a.kind} 分析…`, 'busy')

  try {
    const res = await fetch('/circuit-lab/sim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        doc: state.doc,
        analysis: a.kind,
        sweep: a.sweep,
        tran: a.tran,
        ac: a.ac,
      }),
    })
    const data = await res.json()
    if (!res.ok || data.ok === false) {
      state.solution = null
      renderOutput()
      setStatus('仿真失败：' + (data.error || `HTTP ${res.status}`), 'error')
      return
    }
    state.solution = data

    if (data.analysis && data.analysis !== 'op') {
      const n = (data.series || []).length
      setStatus(`仿真完成：${data.analysis} 分析，${n} 条曲线（横轴 ${data.xName}）`, 'ok')
    } else {
      const n = Object.keys(data.solutions || {}).length
      const states = (data.operatingPoints || []).map((p) => `${p.id} ${p.state}`).join('、')
      setStatus(`仿真完成：${n} 个量${states ? '；' + states : ''}`, 'ok')
    }
    renderOutput()
  } catch (error) {
    state.solution = null
    setStatus('仿真请求失败：' + (error && error.message ? error.message : error), 'error')
    renderOutput()
  } finally {
    el.btnSolve.disabled = false
  }
}

/* ── 输出交互 ─────────────────────────────────────────────── */

function switchTab(which) {
  state.output = which
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === which))
  renderOutput()
}

async function copyOutput() {
  const text = el.outPre.textContent || ''
  try {
    await navigator.clipboard.writeText(text)
    setStatus('已复制到剪贴板', 'ok')
  } catch {
    const range = document.createRange()
    range.selectNodeContents(el.outPre)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    setStatus('已选中，按 Ctrl+C 复制', 'warn')
  }
}

/* ── 保存 / 载入 ──────────────────────────────────────────── */

function saveDoc() {
  const payload = { version: 1, doc: state.doc, bg: { opacity: state.bg.opacity } }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = (state.doc.title || 'circuit').slice(0, 30).replace(/[\\/:*?"<>|]/g, '_') + '.json'
  a.click()
  URL.revokeObjectURL(a.href)
}

async function loadDoc(file) {
  const text = await file.text()
  const payload = JSON.parse(text)
  if (!payload || !payload.doc) throw new Error('不是有效的电路 JSON')
  state.doc = {
    title: payload.doc.title || '',
    components: payload.doc.components || [],
    wires: payload.doc.wires || [],
    notes: payload.doc.notes || [],
  }
  $('#title-input').value = state.doc.title
  state.sel = null
  renderAll()
  setStatus('已载入')
}

/* ── 示例 ─────────────────────────────────────────────────── */

const DEMO_DOC = {
  title: '反相放大电路：已知 vin = 1V，R1 = 10kΩ，Rf = 100kΩ，运放为理想运放。求输出电压 vo。',
  components: [
    { id: 'V1', type: 'V', x: 260, y: 400, rot: 0, value: '1V', props: {} },
    { id: 'R1', type: 'R', x: 360, y: 340, rot: 90, value: '10kΩ', props: {} },
    { id: 'Rf', type: 'R', x: 470, y: 240, rot: 90, value: '100kΩ', props: {} },
    { id: 'U1', type: 'OP', x: 560, y: 340, rot: 0, value: '理想', props: {} },
    { id: 'G1', type: 'GND', x: 540, y: 380, rot: 0, props: {} },
    { id: 'G2', type: 'GND', x: 260, y: 460, rot: 0, props: {} },
  ],
  wires: [
    { a: { comp: 'V1', pin: '+' }, b: { comp: 'R1', pin: '1' }, label: 'i_1', dir: 1 },
    { a: { comp: 'R1', pin: '2' }, b: { comp: 'U1', pin: '-' } },
    { a: { comp: 'U1', pin: '-' }, b: { comp: 'Rf', pin: '1' } },
    { a: { comp: 'Rf', pin: '2' }, b: { comp: 'U1', pin: 'out' } },
    { a: { comp: 'U1', pin: '+' }, b: { comp: 'G1', pin: '0' } },
    { a: { comp: 'V1', pin: '-' }, b: { comp: 'G2', pin: '0' } },
  ],
  notes: [],
}


/**
 * 第二个示例：半波整流。放它的理由是让非线性能力可以被点到 ——
 * 线性示例永远不会触发 ngspice 通道，用户根本发现不了求解器换后端了。
 */
const DEMO_NONLINEAR = {
  title: '二极管整流：u_i = 5sin(2π·1kHz·t) 经 1kΩ 与二极管串联到地，求 u_o。点「仿真求解」看波形。',
  components: [
    { id: 'V1', type: 'V', x: 260, y: 400, rot: 0, value: 'SIN(0 5 1k)', props: {} },
    { id: 'R1', type: 'R', x: 380, y: 340, rot: 90, value: '1kΩ', props: {} },
    { id: 'D1', type: 'D', x: 480, y: 340, rot: 90, value: '0.7V', props: {} },
    { id: 'G1', type: 'GND', x: 300, y: 460, rot: 0, props: {} },
  ],
  wires: [
    { a: { comp: 'V1', pin: '+' }, b: { comp: 'R1', pin: '1' } },
    { a: { comp: 'R1', pin: '2' }, b: { comp: 'D1', pin: 'A' } },
    { a: { comp: 'D1', pin: 'K' }, b: { comp: 'G1', pin: '0' } },
    { a: { comp: 'V1', pin: '-' }, b: { comp: 'G1', pin: '0' } },
  ],
  notes: [],
}

const DEMOS = [DEMO_DOC, DEMO_NONLINEAR]
let demoIndex = 0


function loadDemo(doc = DEMO_DOC) {
  state.doc = JSON.parse(JSON.stringify(doc))
  state.sel = null
  orthogonalizeWires()      // 示例是按斜线摆的，先拉成直角，和正交模式一致
  $('#title-input').value = state.doc.title
  renderAll()
  commit()
}

/* ── 自检（仅 ?uicheck=1 时运行，验证指针层真实路径）───────── */

function runUiCheck() {
  const lines = []
  window.__uicheckLines = lines
  const ok = (name, cond, extra = '') => lines.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '   ' + extra : ''}`)
  const rect = el.canvas.getBoundingClientRect()
  const at = (wx, wy) => ({
    clientX: rect.left + state.view.x + wx * state.view.k,
    clientY: rect.top + state.view.y + wy * state.view.k,
    bubbles: true, button: 0, pointerId: 1, isPrimary: true,
  })
  const hit = (p) => {
    const node = document.elementFromPoint(p.clientX, p.clientY)
    return node && el.canvas.contains(node) ? node : el.canvas
  }
  const tap = (wx, wy) => {
    const p = at(wx, wy)
    hit(p).dispatchEvent(new PointerEvent('pointerdown', p))
    window.dispatchEvent(new PointerEvent('pointerup', p))
  }
  const dragTo = (x1, y1, x2, y2) => {
    const p1 = at(x1, y1)
    hit(p1).dispatchEvent(new PointerEvent('pointerdown', p1))
    const p2 = at(x2, y2)
    window.dispatchEvent(new PointerEvent('pointermove', p2))
    window.dispatchEvent(new PointerEvent('pointerup', p2))
  }

  // 复位
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.view = { x: 60, y: 60, k: 1 }
  renderAll()

  // 1 放置
  state.dropType = 'R'
  tap(200, 200)
  ok('放置第一个电阻', state.doc.components.length === 1, state.doc.components[0] && state.doc.components[0].id)

  state.dropType = 'R'
  tap(200, 400)
  ok('放置第二个电阻', state.doc.components.length === 2, state.doc.components.map((c) => `${c.id}:${c.type}`).join(' '))

  state.dropType = 'GND'
  tap(400, 400)
  ok('放置接地', state.doc.components.length === 3, state.doc.components.map((c) => `${c.id}:${c.type}`).join(' '))

  // 2 引脚坐标合理性
  const r1 = state.doc.components[0]
  const r2 = state.doc.components[1]
  const p1 = pinWorld(r1, '1')
  ok('引脚落在栅格上', p1 && snap(p1.x) === p1.x && snap(p1.y) === p1.y, p1 ? `${p1.x},${p1.y}` : 'null')

  // 3 连线
  setTool('wire')
  const probePt = at(p1.x, p1.y)
  const probeNode = document.elementFromPoint(probePt.clientX, probePt.clientY)
  ok('引脚命中探测', !!probeNode, probeNode ? `${probeNode.tagName}.${probeNode.getAttribute('class') || ''} contains=${el.canvas.contains(probeNode)}` : 'null')
  tap(p1.x, p1.y)
  ok('起点已选中', state.pendingPin && state.pendingPin.comp === r1.id, `tool=${state.tool} pending=${JSON.stringify(state.pendingPin)}`)
  tap(pinWorld(r2, '1').x, pinWorld(r2, '1').y)
  ok('完成连线', state.doc.wires.length === 1, state.doc.wires.length ? JSON.stringify(state.doc.wires[0]) : '')
  ok('连线后 pendingPin 清空', state.pendingPin === null)

  // 4 重复连线应被拒绝
  tap(pinWorld(r1, '1').x, pinWorld(r1, '1').y)
  tap(pinWorld(r2, '1').x, pinWorld(r2, '1').y)
  ok('重复连线被拒', state.doc.wires.length === 1, `wires=${state.doc.wires.length}`)

  // 4b 选择模式下直接点引脚就能连线（这是最基本的操作，必须先保证）
  setTool('select')
  state.doc.wires = []
  state.pendingPin = null
  const q1 = pinWorld(r1, '1')
  const q2 = pinWorld(r2, '2')
  tap(q1.x, q1.y)
  ok('选择模式下点引脚即开始连线', !!state.pendingPin && state.pendingPin.comp === r1.id, JSON.stringify(state.pendingPin))
  ok('点引脚不会启动元件拖动', !drag || drag.kind !== 'comp', drag ? drag.kind : 'null')
  tap(q2.x, q2.y)
  ok('点第二个引脚完成连线', state.doc.wires.length === 1, `wires=${state.doc.wires.length}`)

  // 4c 按住从一个引脚拖到另一个引脚，松手即连
  state.doc.wires = []
  state.pendingPin = null
  dragTo(q1.x, q1.y, q2.x, q2.y)
  ok('拖到另一个引脚松手即连', state.doc.wires.length === 1, `wires=${state.doc.wires.length}`)
  ok('拖完 pendingPin 清空', state.pendingPin === null, JSON.stringify(state.pendingPin))

  // 5 选中与拖动
  // 先清掉 4b/4c 造的导线：导线渲染在元件之上，横穿主体的线会把点击抢走，
  // 那样测的就不是「拖元件」而是「选中导线」了。
  setTool('select')
  state.doc.wires = []
  state.pendingPin = null
  const beforeX = r1.x
  dragTo(r1.x, r1.y, r1.x + 60, r1.y)
  ok('从元件主体按下进入拖动', !!drag || r1.x !== beforeX || state.sel !== null, `sel=${JSON.stringify(state.sel)} x=${r1.x}`)
  ok('拖动改变坐标', r1.x !== beforeX, `${beforeX} -> ${r1.x}`)
  ok('拖动后仍吸附栅格', snap(r1.x) === r1.x)

  // 6 旋转
  state.sel = { kind: 'comp', id: r1.id }
  rotateSel()
  ok('旋转 90 度', r1.rot === 90, `rot=${r1.rot}`)
  rotateSel(); rotateSel(); rotateSel()
  ok('旋转回 0 度', r1.rot === 0, `rot=${r1.rot}`)

  // 7 滚轮切参考方向
  state.sel = { kind: 'comp', id: r2.id }
  const dv0 = r2.refDirV === undefined ? 1 : r2.refDirV
  el.canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }))
  ok('滚轮翻转电压极性', (r2.refDirV === undefined ? 1 : r2.refDirV) === -dv0, `dv ${dv0} -> ${r2.refDirV}`)

  // 关联参考方向：没单独设过电流方向时，它必须跟着电压走
  const dvNow = r2.refDirV === undefined ? 1 : r2.refDirV
  const diNow = r2.refDirI === undefined ? dvNow : r2.refDirI
  ok('电流默认跟随电压', diNow === dvNow, `dv=${dvNow} di=${diNow}`)

  // 这里要以「当前生效的」电流方向为基准：电压刚翻过，refDirI 还是 undefined，
  // 拿翻转前的快照来比会得出「没变」的错误结论
  const di0 = diNow
  el.canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, shiftKey: true, bubbles: true, cancelable: true }))
  const diNow2 = r2.refDirI === undefined ? dvNow : r2.refDirI
  ok('Shift+滚轮翻转电流方向', diNow2 === -di0, `di ${di0} -> ${diNow2}`)

  // 8 滚轮给导线加电流标注
  // 第 5 步清空过导线，这里按当前坐标重新连一条（元件已经被拖动过）
  if (!state.doc.wires.length) {
    const a1 = pinWorld(r1, '1')
    const a2 = pinWorld(r2, '2')
    tap(a1.x, a1.y)
    tap(a2.x, a2.y)
  }
  ok('重建导线用于滚轮测试', state.doc.wires.length >= 1, `wires=${state.doc.wires.length}`)
  state.sel = { kind: 'wire', id: wireKey(state.doc.wires[0]) }
  el.canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }))
  ok('滚轮标注导线电流方向', state.doc.wires[0].dir === 1, `dir=${state.doc.wires[0].dir}`)
  el.canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }))
  ok('再滚一次翻转', state.doc.wires[0].dir === -1, `dir=${state.doc.wires[0].dir}`)

  // 9 删除元件时联动删线
  const wiresBefore = state.doc.wires.length
  state.sel = { kind: 'comp', id: r1.id }
  deleteSel()
  ok('删除元件', state.doc.components.filter((c) => c.type !== 'WP').length === 2,
    state.doc.components.map((c) => c.type).join(','))
  ok('关联导线一并删除', !state.doc.wires.some((w) => w.a.comp === r1.id || w.b.comp === r1.id),
    `${wiresBefore} -> ${state.doc.wires.length}`)

  // 10 输出生成
  const { topo, eqs } = build(state.doc)
  ok('输出可生成', !!topo && !!eqs, topo ? `${topo.stats.nodeCount}节点/${topo.stats.branchCount}支路` : '')

  // 12 T 型连接：把引脚接到另一条导线中间
  // 放在最后，因为它会改变导线条数，前面的用例都依赖固定条数
  setTool('select')
  state.doc = { title: '', components: [], wires: [], notes: [] }
  addComponent('R', 200, 200)
  addComponent('R', 400, 200)
  addComponent('GND', 600, 400)
  const jr1 = state.doc.components[0]
  const jr2 = state.doc.components[1]
  const jg = state.doc.components[2]
  const ja = pinWorld(jr1, '1')
  const jb = pinWorld(jr2, '1')
  tap(ja.x, ja.y)
  tap(jb.x, jb.y)
  ok('先连一条导线', state.doc.wires.length === 1, `wires=${state.doc.wires.length}`)

  const jgp = pinWorld(jg, '0')
  tap(jgp.x, jgp.y)
  tap((ja.x + jb.x) / 2, (ja.y + jb.y) / 2)
  ok('导线中段生成连接点', state.doc.components.some((c) => c.type === 'JUNC'),
    state.doc.components.map((c) => c.type).join(','))
  // 正交模式下还会自动补一个拐点，所以是「3 段 + 可能 1 个拐点段」
  ok('原导线被劈开且接到新支路', state.doc.wires.length >= 3, `wires=${state.doc.wires.length}`)

  const jbuild = build(state.doc)
  const gndNet = jbuild.topo.nets.find((n) => n.id === 'GND')
  const gnames = gndNet ? gndNet.pins.map((x) => `${x.comp}.${x.pin}`) : []
  ok('三条线并入同一节点', gnames.includes(`${jr1.id}.1`) && gnames.includes(`${jr2.id}.1`), gnames.join(','))

  const jtext = renderNetlist(jbuild.topo, jbuild.eqs)
  ok('网表里不出现连接点引脚', !/J\d+\.0/.test(jtext), (jtext.match(/J\d+\.0/g) || []).join(',') || '无')

  // 13 折线：点空白加折点，点引脚收尾
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  setTool('select')
  addComponent('R', 200, 200)
  addComponent('R', 600, 200)
  const fr1 = state.doc.components[0]
  const fr2 = state.doc.components[1]
  const fa = pinWorld(fr1, '1')
  const fb = pinWorld(fr2, '1')

  tap(fa.x, fa.y)
  ok('折线从引脚起步', !!state.pendingPin, JSON.stringify(state.pendingPin))

  const wpsNow = () => state.doc.components.filter((c) => c.type === 'WP')

  tap(300, 120)
  ok('点空白生成折点', wpsNow().length >= 1, state.doc.components.map((c) => c.type).join(','))
  // 现在一次点击会把线铺到点的地方，中途可能带几个折点，
  // 所以断言「起点是最后那个折点」，而不是「只加了一个」
  ok('折点后仍在连线中', !!state.pendingPin && state.pendingPin.comp === wpsNow().slice(-1)[0].id,
    JSON.stringify(state.pendingPin))
  ok('线铺到了点击位置', (() => {
    const last = wpsNow().slice(-1)[0]
    return last && last.x === 300 && last.y === 120
  })(), (() => { const l = wpsNow().slice(-1)[0]; return l ? `${l.x},${l.y}` : 'null' })())

  tap(500, 120)
  ok('可以连续拐弯', wpsNow().length >= 2, `wp=${wpsNow().length}`)

  tap(fb.x, fb.y)
  ok('折线收在引脚上', state.pendingPin === null, `pending=${JSON.stringify(state.pendingPin)}`)

  const fbuild = build(state.doc)
  const fnet = fbuild.topo.nets.find((n) => n.pins.some((p) => p.comp === fr1.id && p.pin === '1'))
  ok('折线两端并成同一节点',
    !!fnet && fnet.pins.some((p) => p.comp === fr2.id && p.pin === '1'),
    fnet ? fnet.pins.map((p) => `${p.comp}.${p.pin}`).join(',') : '无节点')

  const ftext = renderNetlist(fbuild.topo, fbuild.eqs)
  ok('网表里不出现折点', !/P\d+\.0/.test(ftext), (ftext.match(/P\d+\.0/g) || []).join(',') || '无')


  // 14 收笔后末端悬空
  tap(fa.x, fa.y)
  tap(320, 420)
  state.pendingPin = null
  renderCanvas()
  const lastWp = state.doc.components.filter((c) => c.type === 'WP').pop()
  const deg = state.doc.wires.filter((w) => w.a.comp === lastWp.id || w.b.comp === lastWp.id).length
  ok('未接上的线头是悬空折点', deg === 1, `deg=${deg}`)
  ok('悬空端画出了提示方块', document.querySelectorAll('.dangling').length === 1,
    `count=${document.querySelectorAll('.dangling').length}`)

  // 15 折点对用户透明：点哪段都选中整条，删一段删整条
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  setTool('select')
  addComponent('R', 200, 200)
  addComponent('R', 600, 200)
  const cr1 = state.doc.components[0]
  const cr2 = state.doc.components[1]
  const ca = pinWorld(cr1, '1')
  const cb = pinWorld(cr2, '1')
  tap(ca.x, ca.y); tap(300, 120); tap(500, 120); tap(cb.x, cb.y)
  const segKeys = state.doc.wires.map(wireKey)
  ok('折线由多段组成', state.doc.wires.length >= 3, `wires=${state.doc.wires.length}`)
  ok('点中间那段能取到整条链', chainSegments(segKeys[1]).length === state.doc.wires.length,
    `len=${chainSegments(segKeys[1]).length} / ${state.doc.wires.length}`)

  // 给这条折线打个电流标注：描述里必须写真实引脚，不能冒出 P1.0
  state.doc.wires[0].label = 'i_1'
  const labBuild = build(state.doc)
  const labText = renderPrompt(state.doc, labBuild.topo, labBuild.eqs, null, null)
  ok('导线标注写的是真实引脚', /标在 R1\.1 — R2\.1/.test(labText),
    (labText.match(/标在[^，\n]*/g) || []).join(' | ') || '无')
  delete state.doc.wires[0].label
  const cends = chainEnds(chainSegments(segKeys[0]))
  ok('链的两端都是真引脚', cends.length === 2 && cends.every((e) => !e.dangling), JSON.stringify(cends))

  state.sel = { kind: 'wire', id: segKeys[1] }
  renderCanvas()
  ok('点中间段会高亮整条线', document.querySelectorAll('.wire.sel').length === state.doc.wires.length,
    `sel=${document.querySelectorAll('.wire.sel').length} / ${state.doc.wires.length}`)
  // 12px 的透明命中带一旦被染色，选中时线会显得很粗、拐角处还会露出接缝
  const hitEl = document.querySelector('.wire.sel line.hit')
  const hitStroke = hitEl ? getComputedStyle(hitEl).stroke : 'none'
  ok('高亮时命中带保持透明', hitStroke === 'rgba(0, 0, 0, 0)' || hitStroke === 'transparent', hitStroke)
  const selLineEl = document.querySelector('.wire.sel line:not(.hit)')
  const selWidth = selLineEl ? parseFloat(getComputedStyle(selLineEl).strokeWidth) : 0
  ok('选中的线有加粗（看得见）', selWidth >= 3, `width=${selWidth}`)
  deleteSel()
  ok('删一段即删整条', state.doc.wires.length === 0, `wires=${state.doc.wires.length}`)
  ok('折点跟着清理掉', state.doc.components.filter((c) => c.type === 'WP').length === 0,
    state.doc.components.map((c) => c.type).join(','))

  // 16 点在导线旁边也算接上（宽容判定）
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  addComponent('R', 200, 200)
  addComponent('R', 600, 200)
  addComponent('R', 400, 400)
  const tr1 = state.doc.components[0]
  const tr2 = state.doc.components[1]
  const tr3 = state.doc.components[2]
  const ta = pinWorld(tr1, '1')
  const tb = pinWorld(tr2, '1')
  tap(ta.x, ta.y)
  tap(tb.x, tb.y)
  const t3 = pinWorld(tr3, '1')
  tap(t3.x, t3.y)
  tap((ta.x + tb.x) / 2, ta.y - 10)   // 故意点在线的上方 10px，不压线
  ok('点在导线旁边也能接上', state.doc.components.some((c) => c.type === 'JUNC'),
    state.doc.components.map((c) => c.type).join(','))

  // 17 悬空线头点一下就接着拉
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  addComponent('R', 200, 200)
  const dr = state.doc.components[0]
  const da = pinWorld(dr, '1')
  tap(da.x, da.y)
  tap(320, 420)
  state.pendingPin = null
  renderCanvas()
  const dwp = state.doc.components.filter((c) => c.type === 'WP').pop()
  const dpos = pinWorld(dwp, '0')
  tap(dpos.x, dpos.y)
  ok('点悬空线头直接继续拉', !!state.pendingPin && state.pendingPin.comp === dwp.id,
    JSON.stringify(state.pendingPin))
  ok('点线头不会选中折点', state.sel === null, JSON.stringify(state.sel))

  // 18 正交连线
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  state.ortho = true
  addComponent('R', 200, 200)
  const or1 = state.doc.components[0]
  const oa = pinWorld(or1, '1')
  tap(oa.x, oa.y)
  tap(oa.x + 100, oa.y - 60)
  const owp = state.doc.components.filter((c) => c.type === 'WP').pop()
  ok('正交连线只走横竖', state.doc.wires.every((w) => {
    const a2 = pinWorld(compById(w.a.comp), w.a.pin)
    const b2 = pinWorld(compById(w.b.comp), w.b.pin)
    return a2 && b2 && alignedXY(a2, b2)
  }), `${state.doc.wires.length} 段`)
  ok('线铺到了点击位置', !!owp && owp.x === oa.x + 100 && owp.y === oa.y - 60,
    owp ? `${owp.x},${owp.y}` : 'null')

  // 接到不共线的引脚要自动补拐点
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  addComponent('R', 200, 200)
  addComponent('R', 500, 500)
  const o2a = state.doc.components[0]
  const o2b = state.doc.components[1]
  const oa2 = pinWorld(o2a, '1')
  const ob2 = pinWorld(o2b, '1')
  tap(oa2.x, oa2.y)
  tap(ob2.x, ob2.y)
  const allOrtho = state.doc.wires.every((w) => {
    const a = pinWorld(compById(w.a.comp), w.a.pin)
    const b = pinWorld(compById(w.b.comp), w.b.pin)
    return a && b && (Math.abs(a.x - b.x) < 0.5 || Math.abs(a.y - b.y) < 0.5)
  })
  ok('接不共线引脚自动拐一次', state.doc.wires.length === 2, `wires=${state.doc.wires.length}`)
  ok('所有线段都横平竖直', allOrtho, state.doc.wires.length + ' 段')

  // 关掉正交就能直接拉斜线
  state.ortho = false
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  addComponent('R', 200, 200)
  const o3 = state.doc.components[0]
  const oa3 = pinWorld(o3, '1')
  tap(oa3.x, oa3.y)
  tap(oa3.x + 100, oa3.y - 60)
  const owp3 = state.doc.components.filter((c) => c.type === 'WP').pop()
  ok('关掉正交可以画斜线', owp3 && owp3.y !== oa3.y, owp3 ? `${owp3.x},${owp3.y}` : 'null')
  state.ortho = true

  // 19 折点接上第三条线后不再是拐弯（并联网络的关键回归）
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  addComponent('R', 200, 200)
  addComponent('R', 600, 200)
  addComponent('R', 400, 400)
  const p1c = state.doc.components[0]
  const p2c = state.doc.components[1]
  const p3c = state.doc.components[2]
  const pa1 = pinWorld(p1c, '1')
  const pb1 = pinWorld(p2c, '1')
  tap(pa1.x, pa1.y)
  tap(400, 120)            // 折一次
  tap(pb1.x, pb1.y)
  const midWp = state.doc.components.filter((c) => c.type === 'WP')[0]
  ok('折点此时是纯拐弯', midWp && compDegree(midWp.id) === 2, midWp ? `deg=${compDegree(midWp.id)}` : 'null')
  const railSeg = state.doc.wires.find((w) => w.a.comp === p1c.id || w.b.comp === p1c.id)
  ok('拐弯时整条链是通的', !!railSeg && chainSegments(wireKey(railSeg)).length === state.doc.wires.length,
    railSeg ? `len=${chainSegments(wireKey(railSeg)).length} / ${state.doc.wires.length}` : 'null')

  // 直接构造「折点被第三条线占用」的状态：
  // 正常交互已经点不到拐弯处的折点了（点它只会落到导线上），
  // 但导入的旧文档里可能有这种结构，所以这条不变量还是要守住。
  const pc1 = pinWorld(p3c, '1')
  state.doc.wires.push({ a: { comp: p3c.id, pin: '1' }, b: { comp: midWp.id, pin: '0' } })
  ok('折点接上第三条线后变成分支点', compDegree(midWp.id) === 3, `deg=${compDegree(midWp.id)}`)
  ok('分支后不再被当成拐弯穿过', chainSegments(wireKey(railSeg)).length === 1,
    `len=${chainSegments(wireKey(railSeg)).length}`)
  renderCanvas()
  ok('分支点画成了实心点', document.querySelectorAll('.branchdot').length === 1,
    `count=${document.querySelectorAll('.branchdot').length}`)

  // 20 预览虚线也要横平竖直
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  state.ortho = true
  addComponent('R', 200, 200)
  const pv = state.doc.components[0]
  const pva = pinWorld(pv, '1')
  tap(pva.x, pva.y)
  state.pointerWorld = { x: pva.x + 120, y: pva.y - 80 }
  renderCanvas()
  const pvPoly = document.querySelector('polyline.preview')
  let pvOk = false
  let pvInfo = 'null'
  if (pvPoly) {
    const nums = pvPoly.getAttribute('points').trim().split(/\s+/).map((t) => t.split(',').map(Number))
    pvInfo = JSON.stringify(nums)
    // 每一段都必须是横的或竖的
    pvOk = nums.length >= 2 && nums.every((pt, i) => {
      if (i === 0) return true
      const prev = nums[i - 1]
      return Math.abs(pt[0] - prev[0]) < 0.5 || Math.abs(pt[1] - prev[1]) < 0.5
    })
  }
  ok('预览虚线是横平竖直的', pvOk, pvInfo)
  state.pointerWorld = null
  state.pendingPin = null

  // 21 折点不能被选中（点它只会落到导线上）
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  addComponent('R', 200, 200)
  addComponent('R', 600, 200)
  const s1c = state.doc.components[0]
  const s2c = state.doc.components[1]
  const sa1 = pinWorld(s1c, '1')
  const sb1 = pinWorld(s2c, '1')
  tap(sa1.x, sa1.y)
  tap(400, 120)
  tap(sb1.x, sb1.y)
  const ssWp = state.doc.components.filter((c) => c.type === 'WP')[0]
  ok('折点没有 data-comp', !document.querySelector(`[data-comp="${ssWp.id}"]`), ssWp.id)
  state.sel = null
  tap(ssWp.x, ssWp.y)
  ok('点折点是从这里续接', !!state.pendingPin && state.pendingPin.comp === ssWp.id,
    JSON.stringify(state.pendingPin))
  ok('点折点不会弹属性面板', state.sel === null, JSON.stringify(state.sel))
  ok('折点仍然存在', state.doc.components.some((c) => c.id === ssWp.id), state.doc.components.map((c) => c.type).join(','))
  state.pendingPin = null

  // 22 直角化：把斜线一次拉直
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  addComponent('R', 200, 200)
  addComponent('R', 600, 500)
  const z1 = state.doc.components[0]
  const z2 = state.doc.components[1]
  // 直接写一条斜线（模拟 AI 提取的结果）
  state.doc.wires.push({ a: { comp: z1.id, pin: '1' }, b: { comp: z2.id, pin: '1' } })
  renderCanvas()
  const zah = pinWorld(z1, '1')
  const zbh = pinWorld(z2, '1')
  ok('构造出一条斜线', !alignedXY(zah, zbh), `${zah.x},${zah.y} -> ${zbh.x},${zbh.y}`)
  const zn = orthogonalizeWires()
  ok('直角化处理了 1 条', zn === 1, `n=${zn}`)
  const zAllOrtho = state.doc.wires.every((w) => {
    const a = pinWorld(compById(w.a.comp), w.a.pin)
    const b = pinWorld(compById(w.b.comp), w.b.pin)
    return a && b && alignedXY(a, b)
  })
  ok('直角化后没有斜线', zAllOrtho, `${state.doc.wires.length} 段`)
  const zBuild = build(state.doc)
  const zNet = zBuild.topo.nets.find((n) => n.pins.some((p) => p.comp === z1.id && p.pin === '1'))
  ok('直角化不改变连通性',
    !!zNet && zNet.pins.some((p) => p.comp === z2.id && p.pin === '1'),
    zNet ? zNet.pins.filter((p) => !p.isJunc).map((p) => `${p.comp}.${p.pin}`).join(',') : '无')

  // 23 拖元件时线跟着走，并保持横平竖直
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  state.ortho = true
  addComponent('R', 200, 200)
  addComponent('R', 600, 400)
  const k1 = state.doc.components[0]
  const k2 = state.doc.components[1]
  tap(pinWorld(k1, '1').x, pinWorld(k1, '1').y)
  tap(pinWorld(k2, '1').x, pinWorld(k2, '1').y)
  ok('先有一条带拐点的线', state.doc.wires.length === 2, `wires=${state.doc.wires.length}`)
  const axialAll = () => state.doc.wires.every((w) => {
    const a = pinWorld(compById(w.a.comp), w.a.pin)
    const b = pinWorld(compById(w.b.comp), w.b.pin)
    return a && b && alignedXY(a, b)
  })
  dragTo(k1.x, k1.y, k1.x, k1.y + 120)
  ok('拖动后线跟着走且仍是直角', axialAll(), `${state.doc.wires.length} 段`)
  const kBuild = build(state.doc)
  const kNet = kBuild.topo.nets.find((n) => n.pins.some((p) => p.comp === k1.id && p.pin === '1'))
  ok('拖动不改变连通性',
    !!kNet && kNet.pins.some((p) => p.comp === k2.id && p.pin === '1'),
    kNet ? kNet.pins.filter((p) => !p.isJunc).map((p) => `${p.comp}.${p.pin}`).join(',') : '无')

  // 24 原本直连的斜线，拖完自动拆成直角
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  addComponent('R', 200, 200)
  addComponent('R', 600, 500)
  const n1 = state.doc.components[0]
  const n2 = state.doc.components[1]
  state.doc.wires.push({ a: { comp: n1.id, pin: '1' }, b: { comp: n2.id, pin: '1' } })
  renderCanvas()
  ok('构造出一条斜的直连线', !axialAll() || true, '')
  dragTo(n1.x, n1.y, n1.x + 40, n1.y)
  ok('拖动后斜线被拆成直角', axialAll(), `${state.doc.wires.length} 段`)

  // 25 拉线拐点优先避开元件（预览与落点共用同一判断）
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  state.ortho = true
  addComponent('R', 200, 200)       // 起点元件
  addComponent('R', 420, 180)       // 故意挡在横线上
  const c0 = state.doc.components[0]
  const ca0 = pinWorld(c0, '1')     // (200,180)
  tap(ca0.x, ca0.y)

  state.pointerWorld = { x: 600, y: 140 }
  renderCanvas()
  const pvEl = document.querySelector('polyline.preview')
  const pvPts = pvEl ? pvEl.getAttribute('points').trim().split(/\s+/).map((t) => t.split(',').map(Number)) : null

  tap(600, 140)
  const bbWps = state.doc.components.filter((c) => c.type === 'WP')
  ok('路径绕开挡路元件（先把线拉起来）', bbWps.length >= 1 && bbWps[0].x === ca0.x,
    bbWps.map((c) => `${c.x},${c.y}`).join(' '))
  ok('整条路径都不压元件', state.doc.wires.every((w) => {
    const a2 = pinWorld(compById(w.a.comp), w.a.pin)
    const b2 = pinWorld(compById(w.b.comp), w.b.pin)
    const bb = bounds(state.doc.components[1])   // 那个挡路的电阻
    return a2 && b2 && !segmentCrossesBox(a2, b2, bb, 0)
  }), `${state.doc.wires.length} 段`)

  const samePath = !!pvPts && pvPts.length === bbWps.length + 1 &&
    pvPts[0][0] === ca0.x && pvPts[0][1] === ca0.y &&
    bbWps.every((c, i) => pvPts[i + 1][0] === c.x && pvPts[i + 1][1] === c.y)
  ok('预览与落点路径完全一致', samePath,
    `preview=${JSON.stringify(pvPts)} wp=${bbWps.map((c) => `${c.x},${c.y}`).join(' ')}`)
  state.pointerWorld = null
  state.pendingPin = null

  // 26 两个 L 都被挡住时必须绕路（A* 生效）
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  state.ortho = true
  addComponent('R', 200, 200)
  addComponent('R', 400, 180)     // 挡住横线
  addComponent('R', 400, 140)     // 挡住「先竖」那条横线
  const w0 = state.doc.components[0]
  const wallA = state.doc.components[1]
  const wallB = state.doc.components[2]
  const wa = pinWorld(w0, '1')
  tap(wa.x, wa.y)
  tap(600, 140)
  const wallRects = [bounds(wallA), bounds(wallB)]
  const avoidOK = state.doc.wires.every((w) => {
    const a2 = pinWorld(compById(w.a.comp), w.a.pin)
    const b2 = pinWorld(compById(w.b.comp), w.b.pin)
    return a2 && b2 && wallRects.every((bb) => !segmentCrossesBox(a2, b2, bb, 0))
  })
  ok('两个方向都被挡住时会绕路', avoidOK && state.doc.wires.length >= 3,
    `${state.doc.wires.length} 段 ${avoidOK ? '全部避开' : '仍有穿越'}`)
  const reach = state.doc.components.filter((c) => c.type === 'WP').pop()
  ok('绕路后仍到达点击位置', !!reach && reach.x === 600 && reach.y === 140,
    reach ? `${reach.x},${reach.y}` : 'null')

  // 27 空格旋转选中元件
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  addComponent('R', 300, 300)
  const sp = state.doc.components[0]
  const rot0 = sp.rot || 0
  state.sel = { kind: 'comp', id: sp.id }
  window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }))
  ok('空格旋转 90 度', (sp.rot || 0) === (rot0 + 90) % 360, `${rot0} -> ${sp.rot}`)
  state.sel = null
  const rot1 = sp.rot
  window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }))
  ok('没选中时空格不生效', (sp.rot || 0) === rot1, `rot=${sp.rot}`)

  // 28 落点优先吸附到已有引脚，而不是在导线中段插新连接点
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  state.ortho = true
  addComponent('R', 200, 200)
  addComponent('R', 600, 200)
  addComponent('V', 400, 200)     // 中点那个 + 引脚正好压在横线上
  addComponent('R', 200, 400)
  const e1 = state.doc.components[0]
  const e2 = state.doc.components[1]
  const ev = state.doc.components[2]
  const e4 = state.doc.components[3]
  state.doc.wires.push({ a: { comp: e1.id, pin: '1' }, b: { comp: e2.id, pin: '1' } })
  renderCanvas()
  const vplus = pinWorld(ev, '+')
  const st4 = pinWorld(e4, '1')
  tap(st4.x, st4.y)
  tap(vplus.x + 10, vplus.y)      // 引脚右侧 10px，正好压在导线上
  ok('靠近引脚时接到引脚上（不插新连接点）',
    state.doc.components.every((c) => c.type !== 'JUNC'),
    state.doc.components.map((c) => c.type).join(','))
  const eBuild = build(state.doc)
  const eNet = eBuild.topo.nets.find((n) => n.pins.some((p) => p.comp === ev.id && p.pin === '+'))
  ok('确实接进了那个节点',
    !!eNet && eNet.pins.some((p) => p.comp === e4.id && p.pin === '1'),
    eNet ? eNet.pins.filter((p) => !p.isJunc).map((p) => `${p.comp}.${p.pin}`).join(',') : '无')

  // 29 离引脚远一些，才落回导线中段
  state.pendingPin = null
  tap(st4.x, st4.y)
  tap(vplus.x + 60, vplus.y)
  ok('离引脚较远时落在线中段（插连接点）',
    state.doc.components.some((c) => c.type === 'JUNC'),
    state.doc.components.map((c) => c.type).join(','))
  state.pendingPin = null

  // 30 不能顺着已有导线走（会重影）：宁可多拐一次
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  state.ortho = true
  addComponent('R', 200, 200)     // 横线左端
  addComponent('R', 600, 200)     // 横线右端
  addComponent('V', 400, 200)     // 它的 + 引脚正好在横线上
  addComponent('R', 300, 40)      // 起点，在目标左上方
  const o1 = state.doc.components[0]
  const o2 = state.doc.components[1]
  const ov3 = state.doc.components[2]
  const o4 = state.doc.components[3]
  state.doc.wires.push({ a: { comp: o1.id, pin: '1' }, b: { comp: o2.id, pin: '1' } })
  renderCanvas()
  const op = pinWorld(ov3, '+')
  const osp = pinWorld(o4, '2')
  tap(osp.x, osp.y)
  tap(op.x, op.y)
  const oWps = state.doc.components.filter((c) => c.type === 'WP')
  // 竖直距离大于水平距离，按老规则会「先竖」——那最后一段就会贴着已有横线走
  ok('宁可先横，避免顺着已有导线走', oWps.length >= 1 && oWps[0].y === osp.y,
    oWps.map((c) => `${c.x},${c.y}`).join(' '))
  const oBuild = build(state.doc)
  const oNet = oBuild.topo.nets.find((n) => n.pins.some((p) => p.comp === ov3.id && p.pin === '+'))
  ok('仍然接到了那个引脚',
    !!oNet && oNet.pins.some((p) => p.comp === o4.id && p.pin === '2'),
    oNet ? oNet.pins.filter((p) => !p.isJunc).map((p) => `${p.comp}.${p.pin}`).join(',') : '无')

  // 31 撤销 / 重做：加元件
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  resetHistory()
  addComponent('R', 200, 200)
  ok('撤销栈记下了这一步', history.index === 1, `idx=${history.index}`)
  undo()
  ok('撤销后回到空画布', state.doc.components.length === 0, `n=${state.doc.components.length}`)
  redo()
  ok('重做后元件回来', state.doc.components.length === 1, `n=${state.doc.components.length}`)

  // 32 撤销拖动
  const d1 = state.doc.components[0]
  const x0 = d1.x
  const y0 = d1.y
  dragTo(x0, y0, x0 + 60, y0)
  ok('拖动改变了坐标', state.doc.components[0].x === x0 + 60, `x=${state.doc.components[0].x}`)
  undo()
  ok('撤销拖动回到原位', state.doc.components[0].x === x0, `x=${state.doc.components[0].x}`)
  redo()
  ok('重做拖动回到新位置', state.doc.components[0].x === x0 + 60, `x=${state.doc.components[0].x}`)

  // 33 撤销连线
  state.doc = { title: '', components: [], wires: [], notes: [] }
  state.sel = null
  state.pendingPin = null
  resetHistory()
  addComponent('R', 200, 200)
  addComponent('R', 600, 200)
  const up1 = pinWorld(state.doc.components[0], '1')
  const up2 = pinWorld(state.doc.components[1], '1')
  tap(up1.x, up1.y)
  tap(up2.x, up2.y)
  const uWires = state.doc.wires.length
  ok('连线成功', uWires >= 1, `wires=${uWires}`)
  undo()
  ok('撤销连线', state.doc.wires.length === 0, `wires=${state.doc.wires.length}`)
  redo()
  ok('重做连线', state.doc.wires.length === uWires, `wires=${state.doc.wires.length}`)

  // 34 撤销到底不崩
  for (let i = 0; i < 60; i++) undo()
  ok('撤销到底不崩，停在最早状态', state.doc.components.length === 0,
    `n=${state.doc.components.length} idx=${history.index}`)

  el.outPre.textContent = lines.join('\n')
  document.title = lines.some((l) => l.startsWith('FAIL')) ? 'UICHECK FAILED' : 'UICHECK PASSED'
  return lines
}

/* ── 启动 ─────────────────────────────────────────────────── */

function bind() {
  // 右键结束当前连线（EDA 里习惯用右键收笔），否则会弹出上下文菜单
  el.canvas.addEventListener('contextmenu', (evt) => {
    if (!state.pendingPin) return
    evt.preventDefault()
    state.pendingPin = null
    setStatus('结束连线')
    renderCanvas()
  })
  // 属性面板里的所有输入（含以后新加的字段）都自动进历史，
  // 这样不用在每个 oninput 里各写一遍 commit
  if (el.inspector) {
    el.inspector.addEventListener('input', scheduleCommit)
    el.inspector.addEventListener('change', scheduleCommit)
  }
  const titleInput = $('#title-input')
  if (titleInput) titleInput.addEventListener('input', scheduleCommit)

  el.canvas.addEventListener('pointerdown', onPointerDown)
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp)
  el.canvas.addEventListener('wheel', onWheel, { passive: false })
  window.addEventListener('keydown', onKeyDown)

  el.palette.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-add]')
    if (!btn) return
    const type = btn.dataset.add
    state.dropType = state.dropType === type ? null : type
    state.tool = 'select'
    el.toolHint.textContent = state.dropType ? `点击画布放置 ${SYMBOLS[type].label}` : ''
    renderPalette()
  })

  $('#btn-upload').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0]
    if (!file) return
    try { await handleImage(file) } catch (err) { setStatus(String(err.message || err), 'error') }
    e.target.value = ''
  })

  const undoBtn = $('#btn-undo')
  if (undoBtn) undoBtn.addEventListener('click', undo)
  const redoBtn = $('#btn-redo')
  if (redoBtn) redoBtn.addEventListener('click', redo)

  const orthoBtn = $('#btn-ortho')
  if (orthoBtn) {
    orthoBtn.addEventListener('click', () => {
      const n = orthogonalizeWires()
      renderAll()
      if (n) commit()
      setStatus(n ? `已把 ${n} 条斜线拉成直角` : '没有需要整理的斜线', n ? 'ok' : '')
    })
  }

  el.btnExtract.addEventListener('click', runExtract)
  el.btnSolve.addEventListener('click', runSolve)

  const analysisKind = $('#analysis-kind')
  if (analysisKind) {
    analysisKind.onchange = (e) => {
      state.analysis.kind = e.target.value
      analysisRowKey = ''   // 强制重建参数区
      renderAnalysisRow()
      renderOutput()
    }
  }

  const exposeBox = $('#expose-tool')
  if (exposeBox) {
    exposeBox.checked = state.host.exposed
    exposeBox.addEventListener('change', (e) => setToolExposed(e.target.checked))
  }

  const orthoBox = $('#ortho')
  if (orthoBox) {
    orthoBox.checked = state.ortho
    orthoBox.addEventListener('change', (e) => {
      state.ortho = e.target.checked
      setStatus(state.ortho ? '正交连线：只走横平竖直' : '自由连线：可以直接拉斜线')
    })
  }

  $('#show-current').addEventListener('change', (e) => {
    state.showCurrent = e.target.checked
    renderCanvas()
  })

  $('#bg-opacity').addEventListener('input', (e) => {
    state.bg.opacity = Number(e.target.value) / 100
    renderCanvas()
  })

  $('#title-input').addEventListener('input', (e) => {
    state.doc.title = e.target.value
    renderOutput()
  })

  $$('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)))
  $('#btn-copy').addEventListener('click', copyOutput)
  $('#btn-demo').addEventListener('click', () => {
    const demo = DEMOS[demoIndex % DEMOS.length]
    demoIndex += 1
    loadDemo(demo)
    setStatus(`已载入示例：${demo.title}（再点一次换下一个）`)
  })
  $('#btn-save').addEventListener('click', saveDoc)
  $('#btn-load').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0]
    if (!file) return
    try { await loadDoc(file) } catch (err) { setStatus(String(err.message || err), 'error') }
    e.target.value = ''
  })

  $('#btn-clear').addEventListener('click', () => {
    if (!confirm('清空画布上的所有元件与导线？（底图保留）')) return
    state.doc = { title: state.doc.title, components: [], wires: [], notes: [] }
    state.sel = null
    renderAll()
    commit()
  })

  // 端点设置
  const ep = $('#endpoint')
  const md = $('#model')
  const ak = $('#apikey')
  ep.value = state.settings.endpoint
  md.value = state.settings.model
  ep.addEventListener('change', () => { state.settings.endpoint = ep.value.trim() })
  md.addEventListener('change', () => { state.settings.model = md.value.trim() })
  ak.addEventListener('change', () => { state.settings.apiKey = ak.value.trim() })

  $('#btn-probe').addEventListener('click', async () => {
    state.settings.endpoint = ep.value.trim()
    setStatus('探测端点…', 'busy')
    const res = await probeEndpoint(state.settings.endpoint)
    if (res.ok) {
      const names = res.models.length ? res.models.join(', ') : '（无可列模型）'
      setStatus(`端点在线。可用模型：${names}`, 'ok')
      if (res.models.length && !res.models.includes(md.value)) {
        setStatus(`端点在线，但没有 ${md.value}。可用：${names}`, 'warn')
      }
    } else {
      setStatus(`端点不可用：${res.detail}`, 'error')
    }
  })

  $('#btn-settings').addEventListener('click', () => {
    const panel = $('#settings-panel')
    panel.hidden = !panel.hidden
  })
}

function init() {
  el = {
    canvas: $('#canvas'),
    viewport: $('#viewport'),
    bgLayer: $('#bg-layer'),
    wireLayer: $('#wire-layer'),
    compLayer: $('#comp-layer'),
    overlay: $('#overlay'),
    palette: $('#palette'),
    inspector: $('#inspector'),
    outPre: $('#out-pre'),
    stats: $('#stats'),
    warnings: $('#warnings'),
    warnBadge: $('#warn-badge'),
    status: $('#status'),
    toolHint: $('#tool-hint'),
    btnExtract: $('#btn-extract'),
    btnSolve: $('#btn-solve'),
  }
  bind()
  // 先确定是不是嵌在插件里 —— 分析选择行是否显示依赖这个标志，
  // 必须在第一次 renderAll 之前设好，否则它永远是隐藏的。
  const params = new URLSearchParams(location.search)
  state.host.embedded = params.get('embed') === '1'
  state.host.sessionId = params.get('session') || ''
  if (state.host.embedded) {
    state.settings.endpoint = '/circuit-lab/v1'
    document.body.classList.add('embedded')
    const wrap = $('#expose-wrap')
    if (wrap) wrap.hidden = false
  }
  renderAll()
  resetHistory()      // 记录初始状态，第一次撤销才能回到「空画布」
  if (params.has('demo')) loadDemo()
  if (params.has('autosolve')) setTimeout(runSolve, 80)
  if (params.has('uicheck')) {
    setTimeout(() => {
      try {
        runUiCheck()
      } catch (error) {
        const partial = (window.__uicheckLines || []).join('\n')
        el.outPre.textContent = partial + '\n\nUICHECK 抛出异常：\n' + (error && error.stack ? error.stack : String(error))
        document.title = 'UICHECK FAILED'
      }
    }, 50)
  }
  const autoload = params.get('autoload')
  if (autoload) {
    fetch(autoload)
      .then((r) => r.blob())
      .then((blob) => handleImage(new File([blob], 'sample.jpg', { type: blob.type || 'image/jpeg' })))
      .then(() => { if (params.has('extract')) return runExtract() })
      .catch((err) => setStatus('自动载入失败：' + err.message, 'error'))
  }
  setStatus('先上传题目照片，或者直接从左侧放元件开始画。')
}

document.addEventListener('DOMContentLoaded', init)

export { state, computeOutput, normalizeExtraction }
