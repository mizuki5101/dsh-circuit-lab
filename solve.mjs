/**
 * solve.mjs — 调 sympy 求解器。
 *
 * 走子进程而不是把求解逻辑塞进 JS：符号运算这种东西，自己写一个只会又慢又错。
 * sympy 是成熟实现，我们只负责把方程递过去、把结果拿回来。
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(ROOT, 'solver', 'solve.py')

/**
 * @param {{equations: string[], unknowns: string[], domain?: 's'|'phasor'|'dc'}} payload
 * @returns {Promise<object>} 求解器返回的 JSON
 */
export function solveWithSympy(payload, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('python', [SCRIPT], {
      cwd: ROOT,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      reject(new Error(`求解超时（${Math.round(timeoutMs / 1000)}s）`))
    }, timeoutMs)

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })

    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(
        `启动 python 失败：${error.message}\n` +
        '需要 Python 环境并安装 sympy（pip install sympy）。',
      ))
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)

      if (code !== 0) {
        reject(new Error(`求解器退出码 ${code}${stderr ? '：' + stderr.slice(0, 400) : ''}`))
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch {
        reject(new Error('求解器输出不是 JSON：' + stdout.slice(0, 300)))
      }
    })

    child.stdin.write(JSON.stringify(payload))
    child.stdin.end()
  })
}
