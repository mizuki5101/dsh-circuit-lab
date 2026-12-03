/**
 * spice.mjs — 调 ngspice 批处理模式，跑直流工作点（.op）。
 *
 * 为什么单独一条通道：
 *   sympy 只能解线性电路，二极管/三极管/MOS 的工作点必须先定工作区。
 *   ngspice 自带 Newton 迭代与器件模型，这些它都算得对。
 *
 * 三个硬约束（都是踩过的坑）：
 *   1. Windows 上的 `ngspice.exe` 是 GUI 启动器，跑起来会弹窗、不返回。
 *      只能用 `ngspice_con.exe`。找不到就如实报错，绝不回退到 GUI 版。
 *   2. 一律 `-b`（batch），输出走 stdout，不写 `.raw`、不开绘图。
 *   3. 网表文件放在系统临时目录：项目路径里有中文，SPICE 的路径处理不可靠。
 *
 * 不做什么：不改写网表语义、不猜参数。参数缺失就报错，让上层去补。
 */

import { spawn } from 'node:child_process'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const IS_WIN = process.platform === 'win32'

/**
 * 只认控制台版。Windows 上 `ngspice.exe` 是 GUI，一旦被 spawn 就会弹窗挂住 ——
 * 宁可报「没装」也不要偷偷退化成一个永远不返回的进程。
 */
const CANDIDATES = IS_WIN
  ? ['ngspice_con.exe', 'ngspice_con']
  : ['ngspice']

const INSTALL_HINT = IS_WIN
  ? '未找到 ngspice_con.exe。请安装 ngspice（Windows 可用 `choco install ngspice`），' +
    '并确认 ngspice_con.exe 在 PATH 里。'
  : '未找到 ngspice。请安装（如 `apt install ngspice`）。'

/** 解析 ngspice 的 print 输出：`name = value` 与 `@dev[param] = value` */
export function parseSpiceOutput(text) {
  const nodes = {}
  const currents = {}
  const devices = {}

  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    // @q1[ic] = 3.756e-03
    let m = line.match(/^@([A-Za-z0-9_]+)\[([A-Za-z0-9_]+)\]\s*=\s*([-+0-9.eE]+)$/)
    if (m) {
      const dev = m[1].toLowerCase()
      if (!devices[dev]) devices[dev] = {}
      devices[dev][m[2].toLowerCase()] = parseFloat(m[3])
      continue
    }

    // v1#branch = -4.26e-03  /  a = 7.38e-01
    // vfinal = 4.75e+00      /  vmax = 4.75e+00 at= 3e-03（.meas 的尾注要容忍）
    m = line.match(/^([A-Za-z0-9_#.]+)\s*[=:]\s*([-+0-9.eE]+)(?=$|\s)/)
    if (m) {
      const key = m[1]
      const val = parseFloat(m[2])
      if (key.endsWith('#branch')) currents[key.slice(0, -'#branch'.length).toLowerCase()] = val
      else nodes[key.toLowerCase()] = val
    }
  }

  return { nodes, currents, devices }
}

/** 从 ngspice 输出里挑出真正的错误行（它在报错后仍可能 exit 0） */
function extractError(text) {
  const lines = String(text).split(/\r?\n/)
  const picked = []
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim()
    if (/^Error/i.test(l) || /not enough nodes/i.test(l) || /no simulations run/i.test(l) ||
        /incomplete or empty netlist/i.test(l) || /no such parameter/i.test(l)) {
      picked.push(l)
      // "Error on line N" 下一行通常是被拒的那行网表，一并带上
      if (/^Error on line/i.test(l) && lines[i + 1]) picked.push(lines[i + 1].trim())
    }
  }
  return picked.length ? [...new Set(picked)].join('；') : ''
}

function runOnce(bin, args, { timeoutMs, cwd }) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(bin, args, { cwd, windowsHide: true })
    } catch (error) {
      resolve({ spawnError: error })
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* ignore */ }
      resolve({ timeout: true, stdout, stderr })
    }, timeoutMs)

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ spawnError: error, stdout, stderr })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

/**
 * 跑一份 ngspice 网表。
 * @param {string} cir 完整的 SPICE 网表文本（含 .control 探针）
 * @param {{timeoutMs?:number, readFiles?:string[]}} opts
 *        readFiles：跑完后要从临时目录取回的 wrdata 输出（瞬态/交流用）
 * @returns {Promise<{ok:boolean, nodes?:object, currents?:object, devices?:object,
 *                    files?:object, stdout?:string, error?:string}>}
 */
export async function runSpice(cir, { timeoutMs = 60000, readFiles = [] } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-spice-'))
  const file = path.join(dir, 'circuit.cir')

  try {
    // ngspice 默认按系统 GBK 之外的编码读文件，显式写 UTF-8 并保持网表纯 ASCII
    await writeFile(file, cir, 'utf8')

    let lastError = ''
    for (const bin of CANDIDATES) {
      const r = await runOnce(bin, ['-b', file], { timeoutMs, cwd: dir })

      if (r.spawnError) {
        lastError = r.spawnError.code === 'ENOENT' ? INSTALL_HINT : String(r.spawnError.message || r.spawnError)
        continue // 换下一个候选
      }

      const text = `${r.stdout}\n${r.stderr}`
      if (r.timeout) {
        return { ok: false, error: `ngspice 超时（${Math.round(timeoutMs / 1000)}s），已终止`, stdout: text }
      }

      const parsed = parseSpiceOutput(r.stdout)
      const err = extractError(text)
      if (err) return { ok: false, error: err, stdout: text }

      // 瞬态/交流的数据在 wrdata 写出的文件里，stdout 只有一个「跑完了」
      const files = {}
      for (const name of readFiles) {
        try {
          files[name] = await readFile(path.join(dir, name), 'utf8')
        } catch {
          files[name] = ''
        }
      }

      const hasData = Object.values(files).some((v) => String(v).trim())
      if (!Object.keys(parsed.nodes).length && !Object.keys(parsed.devices).length && !hasData) {
        return { ok: false, error: 'ngspice 没有输出任何节点电压或器件量', stdout: text }
      }

      return { ok: true, ...parsed, files, stdout: text }
    }

    return { ok: false, error: lastError || INSTALL_HINT }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
