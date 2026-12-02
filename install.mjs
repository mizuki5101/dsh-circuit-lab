/**
 * install.mjs — 把插件装进 DSH profile，不依赖 dsh CLI。
 *
 * 为什么不用 dev-install.ps1：
 *   ① 本机没装 dsh 命令行（`where dsh` 查不到），脚本第二步必然失败
 *   ② PowerShell 5.1 读无 BOM 的 UTF-8 会把中文注释读成乱码
 *   ③ profile 是 pnpm 管的（有 pnpm-lock.yaml，依赖里有 link: 协议），npm 读不懂
 *
 * 为什么也不直接用 pnpm add：
 *   它检测到 modules 目录结构不一致时会**删掉整个 node_modules 重建**。
 *   这一步在本机被系统拒绝，而真要成功反而更糟 —— 三十多个插件全得重装。
 *   所以这里走「只解压这一个包」的路子，不碰其他依赖。
 *
 *   node install.mjs              # 装到 desktop profile
 *   node install.mjs web          # 装到 web profile
 *   node install.mjs desktop --dry
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const PKG_NAME = 'dsh-circuit-lab'
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version

const args = process.argv.slice(2)
const profile = args.find((a) => !a.startsWith('--')) || 'desktop'
const dry = args.includes('--dry')
const remove = args.includes('--remove')

const profileDir = path.join(os.homedir(), '.dsh', 'profiles', profile)
const pkgPath = path.join(profileDir, 'package.json')
const destDir = path.join(profileDir, 'node_modules', PKG_NAME)

const log = (msg) => console.log(msg)
const die = (msg) => { console.error('\n失败：' + msg); process.exit(1) }
const run = (cmd, argv, opts = {}) => execFileSync(cmd, argv, { shell: true, ...opts })

log(`目标 profile：${profileDir}`)
if (!fs.existsSync(profileDir)) die(`profile 目录不存在：${profileDir}`)
if (!fs.existsSync(pkgPath)) die(`找不到 ${pkgPath}`)

/* ── 卸载：从 bundles 摘掉、删掉目录，别的一概不动 ────────── */

if (remove) {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const had = pkg.dsh?.profile?.bundles?.includes(PKG_NAME)
  if (had) {
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((x) => x !== PKG_NAME)
    delete pkg.dependencies?.[PKG_NAME]
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  }
  if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true })
  log(had ? '已从 bundles 移除并删除目录。重启 DSH 即可。' : '本来就没装。')
  process.exit(0)
}

/* ── 1. 打包 ─────────────────────────────────────────────── */

log('\n[1/4] 打包 ...')
let tgzPath
if (dry) {
  log('       (dry) npm pack')
} else {
  const out = run('npm', ['pack'], { cwd: ROOT, encoding: 'utf8' })
  const name = out.trim().split(/\r?\n/).filter(Boolean).pop()
  tgzPath = path.join(ROOT, name)
  if (!fs.existsSync(tgzPath)) die(`没生成 tarball：${name}`)
  log(`       ${path.basename(tgzPath)}  (${(fs.statSync(tgzPath).size / 1024).toFixed(1)} KB)`)
}

/* ── 2. 备份 ─────────────────────────────────────────────── */

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const backupPath = `${pkgPath}.bak-${stamp}`

log('\n[2/4] 备份 profile 配置 ...')
if (dry) {
  log(`       (dry) 备份到 ${path.basename(backupPath)}`)
} else {
  fs.copyFileSync(pkgPath, backupPath)
  log(`       ${path.basename(backupPath)}`)
}

/* ── 3. 放包（只动这一个目录）────────────────────────────── */

log('\n[3/4] 安装包 ...')
if (dry) {
  log(`       (dry) 解压到 node_modules/${PKG_NAME}`)
} else {
  try {
    if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true })
    fs.mkdirSync(destDir, { recursive: true })
    // 用系统自带的 bsdtar，并且不经过 shell：
    // 走 cmd 会让 "C://Users//12204" 里的 \122 被当成八进制转义，路径直接变形。
    const tarExe = path.join(process.env.SystemRoot || 'C:////Windows', 'System32', 'tar.exe')
    execFileSync(tarExe, ['-xzf', tgzPath, '-C', destDir, '--strip-components=1'])
    log(`       已解压到 node_modules/${PKG_NAME}`)
  } catch (error) {
    die('解压失败：' + (error && error.message ? error.message : error))
  }
}

/* ── 4. 写配置 ───────────────────────────────────────────── */

log('\n[4/4] 写入 profile 配置 ...')
if (dry) {
  log('       (dry) dependencies + bundles')
} else {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    pkg.dependencies ??= {}
    pkg.dependencies[PKG_NAME] = 'file:' + String(tgzPath).replace(/\\/g, '/')
    pkg.dsh ??= {}
    pkg.dsh.profile ??= {}
    pkg.dsh.profile.bundles ??= []
    if (!pkg.dsh.profile.bundles.includes(PKG_NAME)) pkg.dsh.profile.bundles.push(PKG_NAME)
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    log(`       dependencies.${PKG_NAME} 已写入`)
    log(`       bundles 共 ${pkg.dsh.profile.bundles.length} 项，已含 ${PKG_NAME}`)
  } catch (error) {
    die(
      '写 package.json 失败：' + (error && error.message ? error.message : error) +
      `\n已备份：${backupPath}`,
    )
  }
}

log('')
if (dry) {
  log('干跑结束，没有改动任何文件。')
} else {
  log(`装好了 v${VERSION}。重启 DSH，输入框工具行的右侧应该出现「电路」按钮。`)
  log('')
  log('注意：不要在这个 profile 里跑 pnpm install —— 它会重建整个 node_modules，')
  log('      三十多个插件得全部重装。要升级就再跑一次本脚本。')
  log(`还原：copy "${backupPath}" "${pkgPath}"`)
}
