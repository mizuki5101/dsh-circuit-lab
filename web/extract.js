/**
 * extract.js — 调用视觉模型把题目照片转成初始元件/连接 JSON。
 *
 * 端点、模型名、API Key 全部可配置，默认指向本机 llama-swap。
 * 输出严格按 schema，解析不出 JSON 就明确报错，不做「猜一半」的容错 ——
 * 半对的元件表比空表更危险，因为用户会以为它是对的。
 */

// 默认走 serve.mjs 的同源反代：避开 CORS，且反代对长请求有 180s 超时（模型冷启动要 20s+）
export const DEFAULT_ENDPOINT = '/v1'
export const DEFAULT_MODEL = 'qwen3.6-35b-a3b-apex-polystrata'

export const COMPONENT_TYPES = [
  'R', 'C', 'L', 'V', 'I', 'VCVS', 'CCVS', 'VCCS', 'CCCS',
  'SW', 'D', 'OP', 'NPN', 'PNP', 'NMOS', 'PMOS', 'GND', 'TRANSFORMER',
]

const SYSTEM_PROMPT = `你是一台电路图识别器。输入是一张电路题目的照片，输出是描述这张图的 JSON。

只输出一个 JSON 对象，不要写解释、不要用 markdown 代码块包裹。

JSON 结构：
{
  "title": "题干文字（把图中的中文/英文说明、已知条件、所求量原样转录）",
  "components": [
    { "id": "R1", "type": "R", "value": "10kΩ", "x": 0.35, "y": 0.42, "rot": 0, "gain": "", "dot": "", "kp": "" }
  ],
  "connections": [
    { "from": "R1.1", "to": "V1.+" }
  ],
  "loops": [
    ["V1.+", "R1.1", "R1.2", "C1.1", "C1.2", "T1.p1", "T1.p2", "V1.-"]
  ],
  "uncertain": ["你拿不准的地方，用一句话说明"]
}

字段规则：
- type 只能取这些值之一：${COMPONENT_TYPES.join(' ')}
- x、y 是元件中心在图片中的相对位置，取值 0~1（图片左上角是 (0,0)，右下角是 (1,1)）
- rot 只能取 0、90、180、270，表示元件相对标准朝向旋转的角度
- value 只填图上真实写出的数字与单位（如 "10kΩ"、"5V"、"100μF"），原样照抄
- 有些题整道都是用符号表示的（画的是 R、C、L 三个字母而不是具体数值），这时 value 就照抄 "R"、"C"、"L" 这些符号，它们本身就是参数
- 只有当元件旁完全空白、什么字都没有时，value 才填 "" 
- **如果用户额外提供了「题干文字」，题干里写明的参数也要填进对应元件**，即使图上没标：
  题干写「R1=10kΩ」而图上 R1 旁空白 → value 填 "10kΩ"；
  题干写「β=100」→ 对应三极管的 value 填 "β=100"；
  题干写「二极管为硅管」→ 对应二极管 value 填 "0.7V"（这是按器件类型推断，必须写进 uncertain 说明）
- 图上标注与题干冲突时，value 保持图上标注，并把冲突写进 uncertain，不要自己选一个
- 判断独立源的方向：符号是圆圈里带 "+/-" 的是电压源（V）；带箭头的是电流源（I）
- gain 只在受控源（VCVS/CCVS/VCCS/CCCS）里填系数，形如 "3" 或 "2kΩ"；其他元件留空
- kp 只在 NMOS/PMOS 里填跨导系数 μCox(W/L)，形如 "1m"；图上没写就留空
- 受控源还要加一个 "ctrl" 字段，填控制量所在元件的位号，例如 "R2"

引脚名约定：
- R、C、L、SW：1、2
- V、I、VCVS、CCVS、VCCS、CCCS：+、-
- D：A（阳极）、K（阴极）
- OP：+（同相输入）、-（反相输入）、out
- NPN、PNP：B、C、E
- NMOS、PMOS：G、D、S
- GND：0
- TRANSFORMER：p1（初级同名端侧）、p2、s1（次级同名端侧）、s2

变压器的特殊规则：
- 两个线圈中间有铁芯双线、或标着匝比 "1:5" 这种，一律用 TRANSFORMER，**不要拆成两个 L**
- 匝比写进 value，形如 "1:5"（初级:次级）
- 变压器是四端元件，四个引脚都要出现在 connections 里
- p1、s1 固定是「上端」，p2、s2 固定是「下端」，与黑点无关
- 黑点要单独报告：如果初级黑点在上、次级黑点也在上 → 加字段 "dot": "same"；
  如果初级黑点在上、次级黑点在下（一上一下）→ "dot": "opposite"
- **同名端判错会让整道题的符号全反，请务必看清黑点的位置**

loops 规则（**必填，比 connections 更重要**）：
- 找出图中每一个闭合回路，按沿导线行走的顺序列出它经过的引脚
- 每个回路是一个数组，最后一项与第一项相连，形成闭环
- 例如串联回路 V1-R1-C1：["V1.+", "R1.1", "R1.2", "C1.1", "C1.2", "V1.-"]
- 回路上接地的位置也要写进去（写成 "GND1.0"）
- 这一步的目的是防止漏掉导线：**漏了任何一个元件，回路就闭合不了，你自己能看出来**

连接规则：
- connections 里的每一项是一条导线，两端都写成 "位号.引脚"
- 每个元件都必须至少出现在一条 connection 里，否则等于没接上
- 输出前请自检一遍：逐个元件数它出现了几次。**只要有一个元件一次都没出现，就说明你漏画了导线，回去补**
- 次级回路、负载回路经常被整块漏掉，请特别注意变压器右边、电源下方这些位置
- **电源所在的回路最容易被漏掉**，请务必检查图最左边、最上边的那条支路
- 只描述图上真实画出的元件和导线，不要补全、不要猜测「应该有」的元件
- 图上出现接地符号时，必须用一个 type 为 "GND" 的元件表示，并把它接到对应引脚
- 交叉但不相连的导线，不要写成连接

如果某个区域实在看不清，就不要编造：把该处写进 uncertain 数组。`

const USER_PROMPT = `请把这张电路题照片转成 JSON。先在心里过一遍：有哪些元件、每个元件的标注是什么、导线怎么连。然后输出 JSON。`

function stripJsonFence(text) {
  let s = String(text || '').trim()
  if (s.startsWith('```')) {
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  }
  const first = s.indexOf('{')
  const last = s.lastIndexOf('}')
  if (first >= 0 && last > first) s = s.slice(first, last + 1)
  return s.trim()
}

/** 把模型输出规整成可靠的 doc 片段；不合格的元件直接丢弃并记录原因 */
export function normalizeExtraction(raw) {
  const notes = []
  const components = []
  const seen = new Set()

  const list = Array.isArray(raw && raw.components) ? raw.components : []
  for (const c of list) {
    if (!c || typeof c !== 'object') continue
    const type = String(c.type || '').toUpperCase()
    if (!COMPONENT_TYPES.includes(type)) {
      notes.push(`丢弃未知类型 "${c.type}"（${c.id || '无位号'}）`)
      continue
    }
    let id = String(c.id || '').trim()
    if (!id) id = SYMBOLS_SHORT[type] + (components.length + 1)
    if (seen.has(id)) {
      let k = 2
      while (seen.has(id + '_' + k)) k++
      notes.push(`位号 ${id} 重复，已改名为 ${id}_${k}`)
      id = id + '_' + k
    }
    seen.add(id)

    const nx = Number(c.x)
    const ny = Number(c.y)
    components.push({
      id,
      type,
      value: c.value === undefined || c.value === null ? '' : String(c.value),
      x: Number.isFinite(nx) ? Math.min(1, Math.max(0, nx)) : 0.5,
      y: Number.isFinite(ny) ? Math.min(1, Math.max(0, ny)) : 0.5,
      rot: [0, 90, 180, 270].includes(Number(c.rot)) ? Number(c.rot) : 0,
      props: {
        ...(c.gain ? { gain: String(c.gain) } : {}),
        ...(c.ctrl ? { ctrl: String(c.ctrl) } : {}),
        ...(c.kp ? { kp: String(c.kp) } : {}),
        ...(c.dot === 'opposite' || c.dot === 'same' ? { dot: String(c.dot) } : {}),
      },
    })
  }

  const byId = new Map(components.map((c) => [c.id, c]))

  /** 校验并修正一个 "元件.引脚" 引用 */
  const resolveRef = (text) => {
    const ref = parseRef(text)
    if (!ref) { notes.push(`无法解析的引脚引用 "${text}"`); return null }
    const comp = byId.get(ref.comp)
    if (!comp) { notes.push(`引用了不存在的元件 "${ref.comp}"`); return null }
    const valid = PIN_NAMES[comp.type] || []
    let pin = ref.pin
    if (!valid.includes(pin)) {
      const alias = (PIN_ALIAS[comp.type] || {})[pin]
      if (alias && valid.includes(alias)) {
        notes.push(`${ref.comp}(${comp.type}) 的引脚 "${pin}" 按 "${alias}" 处理`)
        pin = alias
      } else {
        notes.push(`丢弃 ${ref.comp}.${pin}：${comp.type} 没有这个引脚（合法：${valid.join('/')}）`)
        return null
      }
    }
    return { comp: ref.comp, pin }
  }

  const wires = []
  const seenWire = new Set()
  const addWire = (a, b) => {
    if (!a || !b) return
    if (a.comp === b.comp) return
    const k1 = `${a.comp}.${a.pin}>${b.comp}.${b.pin}`
    const k2 = `${b.comp}.${b.pin}>${a.comp}.${a.pin}`
    if (seenWire.has(k1) || seenWire.has(k2)) return
    seenWire.add(k1)
    wires.push({ a, b })
  }

  // 先用 loops（闭合回路）建线：回路必须首尾相接，模型漏元件会自己露馅
  const loops = Array.isArray(raw && raw.loops) ? raw.loops : []
  const looped = new Set()      // 已在回路里出现过的元件
  let loopWireCount = 0
  for (const loop of loops) {
    if (!Array.isArray(loop) || loop.length < 2) continue
    const pts = loop.map(resolveRef)
    for (let k = 0; k < pts.length; k++) {
      const a = pts[k]
      const b = pts[(k + 1) % pts.length]
      if (a && b && a.comp !== b.comp) {
        addWire(a, b)
        looped.add(a.comp)
        looped.add(b.comp)
        loopWireCount++
      }
    }
  }

  // connections 只在「回路覆盖不到」时用来补孤岛。
  // 两端都已在回路里的条目一律忽略 —— 否则模型自相矛盾的两份描述会叠加成短路。
  const conns = Array.isArray(raw && raw.connections) ? raw.connections : []
  let supplementCount = 0
  for (const conn of conns) {
    if (!conn) continue
    const a = resolveRef(conn.from)
    const b = resolveRef(conn.to)
    if (!a || !b) continue
    if (loopWireCount > 0 && looped.has(a.comp) && looped.has(b.comp)) continue
    const before = wires.length
    addWire(a, b)
    if (wires.length > before) supplementCount++
  }
  if (supplementCount > 0) {
    notes.push(`回路之外的连接补充了 ${supplementCount} 条`)
  }

  return {
    title: raw && raw.title ? String(raw.title) : '',
    components,
    wires,
    uncertain: Array.isArray(raw && raw.uncertain) ? raw.uncertain.map(String) : [],
    notes,
  }
}

const PIN_NAMES = {
  R: ['1', '2'], C: ['1', '2'], L: ['1', '2'], SW: ['1', '2'],
  V: ['+', '-'], I: ['+', '-'],
  VCVS: ['+', '-'], CCVS: ['+', '-'], VCCS: ['+', '-'], CCCS: ['+', '-'],
  D: ['A', 'K'],
  OP: ['+', '-', 'out'],
  NPN: ['B', 'C', 'E'], PNP: ['B', 'C', 'E'],
  NMOS: ['G', 'D', 'S'], PMOS: ['G', 'D', 'S'],
  GND: ['0'],
  TRANSFORMER: ['p1', 'p2', 's1', 's2'],
}

// 模型常见的引脚名误用 -> 正确名
const PIN_ALIAS = {
  L: { '+': '1', '-': '2', a: '1', b: '2' },
  R: { '+': '1', '-': '2', a: '1', b: '2' },
  C: { '+': '1', '-': '2', a: '1', b: '2' },
  SW: { '+': '1', '-': '2' },
  V: { 1: '+', 2: '-', p: '+', n: '-' },
  I: { 1: '+', 2: '-', p: '+', n: '-' },
}

const SYMBOLS_SHORT = {
  R: 'R', C: 'C', L: 'L', V: 'V', I: 'I',
  VCVS: 'E', CCVS: 'H', VCCS: 'G', CCCS: 'F',
  SW: 'S', D: 'D', OP: 'U', NPN: 'Q', PNP: 'Q', NMOS: 'M', PMOS: 'M', GND: 'GND',
}

function parseRef(text) {
  const s = String(text || '').trim()
  const dot = s.lastIndexOf('.')
  if (dot <= 0) return null
  return { comp: s.slice(0, dot).trim(), pin: s.slice(dot + 1).trim() }
}

/**
 * 主入口。imageDataUrl 形如 "data:image/jpeg;base64,..."
 * 失败时抛出带可读原因的 Error。
 */
export async function extractFromImage(options) {
  const {
    imageDataUrl,
    problemText = '',
    endpoint = DEFAULT_ENDPOINT,
    model = DEFAULT_MODEL,
    apiKey = '',
    signal,
  } = options || {}

  if (!imageDataUrl) throw new Error('没有图片')

  const promptText = String(problemText || '').trim()
  const userText = promptText
    ? `${USER_PROMPT}\n\n题干文字（用户提供的，请按规则把其中写明的参数对应到元件上）：\n${promptText}`
    : USER_PROMPT

  const base = String(endpoint).replace(/\/+$/, '')
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  const headers = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 2400,
        // 结构化提取不需要长思考：实测开思考 9.8s / 关思考 0.6s，
        // 而且默认 max_tokens 会被 reasoning 吃光，导致 content 为空、被 length 截断。
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content: [
              { type: 'text', text: userText },
              { type: 'image_url', image_url: { url: imageDataUrl } },
            ],
          },
        ],
      }),
    })
  } catch (error) {
    if (error && error.name === 'AbortError') throw error
    throw new Error(
      `连不上视觉模型端点 ${url}\n` +
      `请确认本地服务已启动（llama-swap / llama-server），或在上方改成可用的端点。\n` +
      `原始错误：${error && error.message ? error.message : error}`,
    )
  }

  const text = await response.text()
  if (!response.ok) {
    throw new Error(`视觉模型返回 HTTP ${response.status}：${text.slice(0, 300)}`)
  }

  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`端点返回的不是 JSON（可能不是 OpenAI 兼容接口）：${text.slice(0, 200)}`)
  }

  const content =
    payload && payload.choices && payload.choices[0] && payload.choices[0].message
      ? payload.choices[0].message.content
      : null
  const finish = payload && payload.choices && payload.choices[0] ? payload.choices[0].finish_reason : null

  if (!content || (typeof content === 'string' && content.trim() === '')) {
    const reasoning = payload?.choices?.[0]?.message?.reasoning_content
    const why = finish === 'length'
      ? '输出被 max_tokens 截断（这个模型把预算花在了思考上）'
      : '模型返回空内容'
    throw new Error(
      `${why}。该模型可能是思考模型，已尝试关闭思考；若仍失败请在「端点」里换一个非思考模型。` +
      (reasoning ? `\n模型的思考片段：${String(reasoning).slice(0, 300)}` : ''),
    )
  }

  const jsonText = stripJsonFence(
    Array.isArray(content) ? content.map((p) => (typeof p === 'string' ? p : p.text || '')).join('') : content,
  )

  let parsed
  try {
    parsed = JSON.parse(jsonText)
  } catch (error) {
    throw new Error(
      '模型输出不是合法 JSON，已保留原文供你查看。\n原因：' + (error && error.message ? error.message : error),
      { cause: jsonText },
    )
  }

  return normalizeExtraction(parsed)
}

/* ── 参数二次抽取（B）────────────────────────────────────── */

/**
 * 为什么要有第二遍：
 * 视觉模型看图时只认「图上印着的字」，题干里「已知 β=100」「硅管」这类信息
 * 它看得见但不往元件上对。第二遍只给文字、不给图，任务收窄成「按位号找参数」，
 * 比在图片 prompt 里堆规则可靠。
 *
 * 它不改图上的标注：冲突只报告，不替人做主 —— 与项目整体口径一致。
 */

const TYPE_LABEL = {
  R: '电阻', C: '电容', L: '电感', V: '电压源', I: '电流源',
  VCVS: '压控电压源', CCVS: '流控电压源', VCCS: '压控电流源', CCCS: '流控电流源',
  SW: '开关', D: '二极管', OP: '运放', NPN: 'NPN三极管', PNP: 'PNP三极管',
  NMOS: 'NMOS', PMOS: 'PMOS', GND: '接地', TRANSFORMER: '变压器',
}

const PARAM_SYSTEM_PROMPT = `你只做一件事：从题干文字里找出明确写出的元件参数，按位号列成 JSON。

只输出一个 JSON 对象，不要解释、不要用 markdown 代码块包裹：
{"values": {"R1": "10kΩ", "Q1": "β=100"}, "notes": ["拿不准或属于推断的地方"]}

规则：
- 只报题干里明确写了、或能直接读出的参数。不推算、不要用器件默认值
  （比如题干没提压降，就不要给二极管填 0.7V；题干没提 β，就不要填 100）
- 位号只能来自用户给出的清单，不许新建
- 题干说「所有电阻均为 10kΩ」这类笼统说法 → 给清单里每个同类元件都填上，并在 notes 写明是按「所有」推的
- 题干提到某个参数但清单里没有对应位号 → 不要编位号，写进 notes
- 题干完全没提任何参数 → {"values": {}, "notes": []}`

/** 参数比较用的归一化：空格、Ω/ohm、μ/u、β= 前缀 */
const normalizeParam = (s) => String(s)
  .replace(/\s+/g, '')
  .replace(/Ω|ohms?/gi, 'Ω')
  .replace(/[µu]/g, 'μ')
  .replace(/^(?:β|beta)=/i, '')
  .toUpperCase()

/**
 * 把二次抽取的结果回填到元件表。
 *
 * 只填「空值」和「只有类型字母」的元件（符号题画的是 R/C/L，本身不是数值）；
 * 图上已经标了值的，一律保留，冲突只写进 notes。宁可少填，不覆盖人已经确认过的东西。
 *
 * @param {Array} components 元件数组，会被就地修改
 * @param {{values?:object, notes?:string[]}} hints
 * @returns {string[]} 需要用户确认的说明
 */
export function applyParameterHints(components, hints) {
  const notes = []
  const byId = new Map((components || []).map((c) => [c.id, c]))
  const values = (hints && hints.values) || {}

  for (const [rawId, rawValue] of Object.entries(values)) {
    const id = String(rawId || '').trim()
    const value = String(rawValue === undefined || rawValue === null ? '' : rawValue).trim()
    if (!id || !value) continue

    const comp = byId.get(id)
    if (!comp) {
      notes.push(`题干提到 ${id} 的参数，但元件表里没有这个位号，已忽略`)
      continue
    }

    const current = String(comp.value || '').trim()
    const placeholder = current === '' || current === SYMBOLS_SHORT[comp.type]
    if (placeholder) {
      comp.value = value
      notes.push(`${id} 按题干补参数：${value}`)
      continue
    }
    if (normalizeParam(current) !== normalizeParam(value)) {
      notes.push(`${id} 图上写「${current}」、题干写「${value}」，保留图上标注，请核对`)
    }
  }

  for (const n of (hints && hints.notes) || []) notes.push(String(n))
  return notes
}

/** 调一次 chat/complete 并解析出 JSON，比 extractFromImage 那套简单：这里只要小输出 */
async function chatJson({ endpoint, model, apiKey, signal, messages, maxTokens = 800 }) {
  const base = String(endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, '')
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  const headers = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  const response = await fetch(url, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: model || DEFAULT_MODEL,
      temperature: 0,
      max_tokens: maxTokens,
      chat_template_kwargs: { enable_thinking: false },
      messages,
    }),
  })

  const text = await response.text()
  if (!response.ok) throw new Error(`参数核对返回 HTTP ${response.status}：${text.slice(0, 200)}`)

  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`参数核对端点返回的不是 JSON：${text.slice(0, 160)}`)
  }
  const content = payload?.choices?.[0]?.message?.content
  const flat = Array.isArray(content)
    ? content.map((p) => (typeof p === 'string' ? p : p.text || '')).join('')
    : content
  if (!flat || !String(flat).trim()) throw new Error('参数核对返回空内容')

  return JSON.parse(stripJsonFence(flat))
}

/**
 * 从题干文字里抽参数。没有题干、或没有元件时直接返回空，不发请求。
 * @returns {Promise<{values:object, notes:string[]}>}
 */
export async function extractParameters(options) {
  const {
    problemText,
    components = [],
    endpoint = DEFAULT_ENDPOINT,
    model = DEFAULT_MODEL,
    apiKey = '',
    signal,
  } = options || {}

  const text = String(problemText || '').trim()
  const solid = components.filter((c) => c && c.id && !['GND', 'JUNC', 'WP'].includes(c.type))
  if (!text || !solid.length) return { values: {}, notes: [] }

  const list = solid
    .map((c) => `- ${c.id}｜${TYPE_LABEL[c.type] || c.type}｜图上标注：${String(c.value || '').trim() || '（空）'}`)
    .join('\n')

  const parsed = await chatJson({
    endpoint,
    model,
    apiKey,
    signal,
    messages: [
      { role: 'system', content: PARAM_SYSTEM_PROMPT },
      { role: 'user', content: `题干文字：\n${text}\n\n元件清单：\n${list}\n\n请输出 JSON。` },
    ],
  })

  return {
    values: parsed && typeof parsed.values === 'object' && parsed.values ? parsed.values : {},
    notes: Array.isArray(parsed && parsed.notes) ? parsed.notes.map(String) : [],
  }
}

/** 探测端点是否在线 */
export async function probeEndpoint(endpoint = DEFAULT_ENDPOINT) {
  const base = String(endpoint).replace(/\/+$/, '')
  const url = base.endsWith('/models') ? base : `${base}/models`
  try {
    const res = await fetch(url, { method: 'GET' })
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` }
    const data = await res.json().catch(() => null)
    const ids = data && Array.isArray(data.data) ? data.data.map((m) => m.id) : []
    return { ok: true, models: ids }
  } catch (error) {
    return { ok: false, detail: error && error.message ? error.message : String(error) }
  }
}
