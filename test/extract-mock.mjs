/**
 * 提取链路（A+B）的离线验证：把 fetch 换成假的，检查请求体与回填结果。
 *
 *   node test/extract-mock.mjs
 *
 * 为什么要有这个：视觉模型端点不一定在线，但「题干有没有真的发出去」
 * 「二次抽取是不是真的不含图片」「回填有没有覆盖图上标注」这些是纯代码行为，
 * 不该等到模型可用时才发现没接上。
 */

import { extractFromImage, extractParameters, applyParameterHints } from '../web/extract.js'

const calls = []

const respond = (content) => new Response(
  JSON.stringify({ choices: [{ message: { content } }] }),
  { status: 200, headers: { 'Content-Type': 'application/json' } },
)

globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body)
  calls.push(body)
  const sys = String(body.messages[0].content)
  if (/电路图识别器/.test(sys)) {
    return respond(JSON.stringify({
      title: '已知三极管 β=100，求静态工作点',
      components: [
        { id: 'Q1', type: 'NPN', value: '', x: 0.5, y: 0.5 },
        { id: 'R1', type: 'R', value: '', x: 0.3, y: 0.3 },
        { id: 'G1', type: 'GND', value: '', x: 0.9, y: 0.9 },
      ],
      connections: [
        { from: 'Q1.C', to: 'R1.1' },
        { from: 'Q1.E', to: 'G1.0' },
      ],
      loops: [],
      uncertain: ['二极管压降没看清'],
    }))
  }
  return respond(JSON.stringify({ values: { Q1: 'β=100', R1: '10kΩ' }, notes: ['β 来自题干'] }))
}

let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`PASS  ${name}`) }
  else { fail++; console.log(`FAIL  ${name}   ${extra}`) }
}

/* 1. 第一遍：图片 + 题干一起发 */
const doc = await extractFromImage({
  imageDataUrl: 'data:image/png;base64,AAAA',
  problemText: 'R1=10kΩ，求静态工作点',
  endpoint: 'http://fake/v1',
  model: 'fake',
})

const firstUser = calls[0].messages[1].content
const userText = firstUser.find((p) => p.type === 'text').text
ok('题干随图片一起发出', userText.includes('R1=10kΩ'), userText.slice(-60))
ok('图片仍在请求里', firstUser.some((p) => p.type === 'image_url'))
ok('题干改了 placeholder 提示', /题干文字/.test(userText))

/* 2. 第二遍：只发文字，且不含图片 */
const hints = await extractParameters({
  problemText: '已知三极管 β=100，求静态工作点',
  components: doc.components,
  endpoint: 'http://fake/v1',
  model: 'fake',
})
const secondUser = calls[1].messages[1].content
ok('二次抽取不发图片', typeof secondUser === 'string')
ok('元件清单里没有接地件', !String(secondUser).includes('G1'), String(secondUser).slice(-80))
ok('解析出 β', hints.values.Q1 === 'β=100', JSON.stringify(hints.values))
ok('模型自己的说明被透传', hints.notes.includes('β 来自题干'))

/* 3. 回填 */
const before = doc.components.find((c) => c.id === 'Q1').value
const notes = applyParameterHints(doc.components, hints)
ok('Q1 原本是空值', before === '', before)
ok('Q1 参数被补上', doc.components.find((c) => c.id === 'Q1').value === 'β=100')
ok('补参写进说明', notes.some((n) => /Q1/.test(n)), String(notes))
ok('uncertain 仍在', doc.uncertain.includes('二极管压降没看清'))

/* 4. 空题干不发请求 */
const before2 = calls.length
const empty = await extractParameters({ problemText: '', components: doc.components })
ok('没有题干就不发请求', calls.length === before2, `calls=${calls.length}`)
ok('空题干返回空表', Object.keys(empty.values).length === 0)

console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
