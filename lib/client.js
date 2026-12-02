/**
 * dsh-circuit-lab — 浏览器端。
 *
 * 只做两件事：
 *   ① 在输入框下方的工具行挂一个「电路」按钮
 *   ② 点开时创建一个覆盖层，里面用 iframe 装画布应用
 *
 * 为什么用 iframe 而不是 React 重写：画布是三千行原生 DOM 代码，
 * 重写成 React 组件既没必要也容易引入回归。iframe 边界清楚，
 * 画布与宿主之间只通过 URL 参数和 postMessage 通信。
 *
 * 注意：conversation.composer.* 这些 slot 会成为 fixed 定位后代的包含块，
 * 所以覆盖层不能渲染在 slot 里面，必须 appendChild 到 document.body。
 */

window.__ModuleLoader__.load({
  id: 'dsh-circuit-lab',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')

    var NS = 'circuit-lab'
    var OVERLAY_ID = 'dsh-circuit-lab-overlay'
    var STYLE_ID = 'dsh-circuit-lab-style'

    var MESSAGES = {
      zh: {
        chip: '电路',
        title: '电路画布',
        hint: '画完把描述复制回对话',
        close: '关闭',
      },
      en: {
        chip: 'Circuit',
        title: 'Circuit canvas',
        hint: 'Copy the description back into the chat',
        close: 'Close',
      },
    }

    var CSS = `
      #${OVERLAY_ID} {
        position: fixed;
        inset: 0;
        z-index: 2147483000;
        display: flex;
        align-items: center;
        justify-content: center;
        font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      }
      #${OVERLAY_ID} .ccl-backdrop {
        position: absolute;
        inset: 0;
        background: rgba(0, 0, 0, 0.42);
        backdrop-filter: blur(2px);
      }
      #${OVERLAY_ID} .ccl-frame {
        position: relative;
        width: min(1440px, 94vw);
        height: min(940px, 88vh);
        background: var(--dsw-alias-bg-layer-1, #fff);
        border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.3));
        border-radius: 12px;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.32);
        overflow: hidden;
        display: flex;
        flex-direction: column;
      }
      #${OVERLAY_ID} .ccl-bar {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 7px 12px;
        border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25));
        font-size: 12.5px;
        color: var(--dsw-alias-label-primary, CanvasText);
        background: var(--dsw-alias-bg-layer-2, #fafafa);
        flex: 0 0 auto;
      }
      #${OVERLAY_ID} .ccl-bar b { font-weight: 600; }
      #${OVERLAY_ID} .ccl-bar .ccl-hint {
        color: var(--dsw-alias-label-secondary, #6b6b6b);
        font-size: 11.5px;
      }
      #${OVERLAY_ID} .ccl-bar .ccl-spacer { flex: 1; }
      #${OVERLAY_ID} .ccl-close {
        border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.3));
        background: transparent;
        color: inherit;
        font: inherit;
        font-size: 12px;
        padding: 3px 10px;
        border-radius: 6px;
        cursor: pointer;
      }
      #${OVERLAY_ID} .ccl-close:hover {
        background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.1));
      }
      #${OVERLAY_ID} .ccl-status {
        padding: 10px 14px;
        white-space: pre-wrap;
        max-height: 40%;
        overflow: auto;
        font-family: ui-monospace, Consolas, monospace;
        font-size: 11.5px;
        color: var(--dsw-alias-label-secondary, #6b6b6b);
        border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.2));
        background: var(--dsw-alias-bg-layer-2, #fafafa);
        word-break: break-all;
      }
      #${OVERLAY_ID} iframe {
        flex: 1;
        width: 100%;
        border: 0;
        display: block;
        background: #fff;
      }
    `

    function ensureStyle() {
      if (typeof document === 'undefined') return
      if (document.getElementById(STYLE_ID)) return
      var style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    var current = null

    function closeOverlay() {
      if (!current) return
      try {
        current.remove()
      } catch {
        /* ignore */
      }
      current = null
      document.removeEventListener('keydown', onKeyDown, true)
    }

    function onKeyDown(event) {
      if (event.key === 'Escape') {
        event.stopPropagation()
        closeOverlay()
      }
    }

    function openOverlay(sessionId, messages) {
      if (typeof document === 'undefined') return
      if (current) return
      ensureStyle()

      var wrap = document.createElement('div')
      wrap.id = OVERLAY_ID

      var backdrop = document.createElement('div')
      backdrop.className = 'ccl-backdrop'
      backdrop.addEventListener('click', closeOverlay)

      var frame = document.createElement('div')
      frame.className = 'ccl-frame'

      var bar = document.createElement('div')
      bar.className = 'ccl-bar'

      var title = document.createElement('b')
      title.textContent = messages.title

      var hint = document.createElement('span')
      hint.className = 'ccl-hint'
      hint.textContent = messages.hint

      var spacer = document.createElement('div')
      spacer.className = 'ccl-spacer'

      var closeBtn = document.createElement('button')
      closeBtn.className = 'ccl-close'
      closeBtn.type = 'button'
      closeBtn.textContent = messages.close
      closeBtn.addEventListener('click', closeOverlay)

      bar.appendChild(title)
      bar.appendChild(hint)
      bar.appendChild(spacer)
      bar.appendChild(closeBtn)

      var iframe = document.createElement('iframe')
      var params = new URLSearchParams()
      params.set('embed', '1')
      if (sessionId) params.set('session', sessionId)
      var query = params.toString()
      iframe.setAttribute('allow', 'clipboard-write')

      var status = document.createElement('div')
      status.className = 'ccl-status'
      status.textContent = '正在加载画布…'

      var lines = []
      var report = function (text) {
        lines.push(text)
        status.textContent = lines.join('\n')
      }

      // 加载策略：先走同源相对路径（dsh-app://app/...，DSH 会带 cookie 转发到插件路由），
      // 同源才能读 contentDocument、才能用 clipboard；只有正文为空才退到 http:// 绝对地址。
      var REL = '/circuit-lab/app/index.html?' + query
      var triedAbsolute = false
      var settled = false

      var succeed = function () {
        settled = true
        lines.length = 0
        status.style.display = 'none'
      }

      var tryAbsolute = function (reason) {
        if (triedAbsolute) { report('两种地址都没拿到内容'); return }
        triedAbsolute = true
        report('同源加载失败（' + reason + '），改用 http 绝对地址重试')
        fetch('/circuit-lab/base', { headers: { Accept: 'application/json' }, cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)) })
          .then(function (data) {
            var origin = data && data.origin ? String(data.origin).replace(/\/+$/, '') : ''
            if (!origin) throw new Error('origin 为空')
            iframe.src = origin + REL
            report('http 地址：' + iframe.src)
          })
          .catch(function (error) {
            report('拿不到宿主的 http 地址：' + (error && error.message ? error.message : error))
          })
      }

      iframe.addEventListener('load', function () {
        if (settled) return
        var doc = null
        try { doc = iframe.contentDocument } catch (e) { doc = null }

        if (!doc) {
          // 跨源说明真的在走 http 地址，看不到正文只能靠下面的探针
          report('iframe 已 load，但跨源（看不到正文）')
          return
        }

        var bodyLen = doc.body ? doc.body.innerHTML.length : 0
        var head = doc.body ? doc.body.textContent.replace(/\s+/g, ' ').trim().slice(0, 60) : ''
        if (bodyLen > 200) { succeed(); return }
        report('iframe 正文只有 ' + bodyLen + ' 字节' + (head ? '："' + head + '"' : '（空）'))
        tryAbsolute('正文为空')
      })

      // 探针不是诊断道具，是真在确认路由器给没给文件
      fetch(REL, { cache: 'no-store' })
        .then(function (r) {
          return r.text().then(function (t) {
            report('探针 ' + REL + ' → HTTP ' + r.status + '，' + t.length + ' 字节')
            if (r.ok && t.length > 200) {
              // 路由没问题，是 iframe 这一层的事
              if (!settled) report('路由正常，问题在 iframe 加载层')
            }
          })
        })
        .catch(function (e) { report('探针失败：' + (e && e.message ? e.message : e)) })

      iframe.src = REL

      frame.appendChild(bar)
      frame.appendChild(status)
      frame.appendChild(iframe)
      wrap.appendChild(backdrop)
      wrap.appendChild(frame)

      document.body.appendChild(wrap)
      current = wrap
      document.addEventListener('keydown', onKeyDown, true)
    }

    /* ── 按钮 ─────────────────────────────────────────────── */

    var COLORS = {
      text: 'var(--dsw-alias-label-primary, CanvasText)',
      muted: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.95))',
      border: 'var(--dsw-alias-border-l2, rgba(127,127,127,0.32))',
      hover: 'rgba(127,127,127,0.10)',
    }

    function CircuitIcon() {
      return React.createElement(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        React.createElement('path', { d: 'M1 8h3' }),
        React.createElement('rect', { x: 4, y: 5.5, width: 5, height: 5, rx: 0.5 }),
        React.createElement('path', { d: 'M9 8h3' }),
        React.createElement('circle', { cx: 13.5, cy: 8, r: 1.5 }),
      )
    }

    function CircuitChip(props) {
      var t = props && typeof props.t === 'function'
        ? props.t
        : function (key) {
          var pack = MESSAGES.zh
          return pack[key] || key
        }

      var sessionId = props && (props.sessionId || (props.session && props.session.id))
      var hoverHook = React.useState(false)
      var hover = hoverHook[0]
      var setHover = hoverHook[1]

      return React.createElement(
        'button',
        {
          type: 'button',
          title: t('chip'),
          onClick: function () { openOverlay(sessionId, { title: t('title'), hint: t('hint'), close: t('close') }) },
          onMouseEnter: function () { setHover(true) },
          onMouseLeave: function () { setHover(false) },
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            height: 28,
            padding: '0 9px',
            marginRight: 4,
            font: 'inherit',
            fontSize: 12,
            lineHeight: 1,
            color: COLORS.text,
            background: hover ? COLORS.hover : 'transparent',
            border: '1px solid ' + (hover ? COLORS.border : 'transparent'),
            borderRadius: 6,
            cursor: 'pointer',
          },
        },
        React.createElement(CircuitIcon),
        React.createElement('span', null, t('chip')),
      )
    }

    exports.inject = ['slots', 'locale']

    exports.apply = function (ctx) {
      // 这个插件的 UI 是可有可无的：任何异常都不该把整个 client 初始化图拖死。
      // （上一次就是栽在这里 —— 依赖声明漏了一个包，直接让 DSH 起不来。）
      try {
        applyInner(ctx)
      } catch (error) {
        try { console.warn('[circuit-lab] client 初始化失败，已跳过：', error) } catch { /* ignore */ }
      }
    }

    function applyInner(ctx) {
      var locale = ctx.locale
      ctx.slots.inject('conversation.input.left', function () {
        return ctx.slots.register(
          {
            name: 'conversation.input.left',
            id: 'circuit-lab',
            order: 70,
            locale: NS,
          },
          CircuitChip,
        )
      })

      if (locale && typeof locale.register === 'function') {
        ctx.effect(function () {
          var disposers = []
          Object.keys(MESSAGES).forEach(function (id) {
            try {
              disposers.push(locale.register(NS, id, MESSAGES[id]))
            } catch {
              /* ignore */
            }
          })
          return function () {
            for (var k = 0; k < disposers.length; k++) {
              try { disposers[k]() } catch { /* ignore */ }
            }
          }
        }, 'circuit-lab: locale')
      }
    }

    exports.CircuitChip = CircuitChip
    return module.exports
  },
})
