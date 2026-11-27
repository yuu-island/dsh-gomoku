/**
 * dsh-wzq 的客户端一半。
 *
 * 两个入口：
 *   1. tool.call.toolview —— 把 wzq_board 工具的结果画成对话里的棋盘卡片；
 *   2. conversation.session.header.actions 的「♟ 五子棋」按钮 —— 点了切到主区的一整页棋盘
 *      （用 ctx.layout.selectPanel(PANEL_ID)），在这个页面里选先手、双击落子。
 *
 * 为什么棋盘放主区而不是标题栏里的浮层：标题栏那一行是 flex 布局，
 * 浮层会被挤成一条、`position: fixed` 在带 transform 的祖先里也不可靠 —— 实测放不下。
 *
 * 这是 DSH 0.2.x 的客户端插件写法（与官方 ui-cordis 同款）：
 *   · 文件是手写 CJS 工厂，注册进 window.__ModuleLoader__，不需要任何构建工具；
 *   · 工厂里可以 require("react")（平台预置模块）；
 *   · exports.apply / exports.inject 是客户端插件入口。
 *
 * 渲染只用内联样式与 SVG，不依赖 ui-primitives，也不读主题 CSS 变量。
 * 出错一律软失败：组件崩了只会让界面少一块，不影响对话。
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-wzq',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')
    var h = React.createElement

    var SIZE = 15
    var EMPTY = 0
    var BLACK = 1
    var WHITE = 2

    // 画布几何：左边留数字、下边留字母，格子间距 18
    var CELL = 18
    var GX = 24 // 第 0 列交点的 x
    var GY = 12 // 第 0 行交点的 y
    var VB = 300 // viewBox 边长

    var STONE_R = 7.6
    var COL_LABELS = 'ABCDEFGHIJKLMNO'

    var PANEL_ID = 'dsh-wzq-board'

    function px(i) {
      return GX + i * CELL
    }

    function py(j) {
      return GY + j * CELL
    }

    /** 从工具结果 block 里抠出 JSON（容忍前后有别的文本） */
    function readState(block) {
      try {
        if (!block) return null
        var content = block.content
        var text = ''
        if (typeof content === 'string') {
          text = content
        } else if (Array.isArray(content)) {
          var parts = []
          for (var i = 0; i < content.length; i += 1) {
            var part = content[i]
            if (part && part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
          }
          text = parts.join('\n')
        }
        if (!text) return null
        var start = text.indexOf('{')
        var end = text.lastIndexOf('}')
        if (start < 0 || end <= start) return null
        var parsed = JSON.parse(text.slice(start, end + 1))
        return parsed && typeof parsed === 'object' ? parsed : null
      } catch {
        return null
      }
    }

    function winnerText(st) {
      if (!st.over) return ''
      if (st.winner === 3) return '棋盘下满，平局'
      var mine = st.userColor === 'white' ? WHITE : BLACK
      var foe = st.aiMode ? '电脑' : 'AI'
      if (st.endReason === 'resign') {
        return st.winner === mine ? '对方认输了，这盘你赢' : '你认输了，这盘 ' + foe + ' 赢'
      }
      if (st.winner === mine) return '你连成五子，这盘你赢了'
      return foe + ' 连成五子，这盘 ' + (st.aiMode ? '电脑' : 'AI') + ' 赢了'
    }

    function turnText(st) {
      if (st.over) return winnerText(st)
      var mine = st.userColor === 'white' ? WHITE : BLACK
      var hers = mine === BLACK ? WHITE : BLACK
      var hersName = hers === WHITE ? '白棋' : '黑棋'
      var foe = st.aiMode ? '电脑' : 'AI'
      if (st.turnUser === true) return '轮到你了（你执' + (mine === BLACK ? '黑' : '白') + '）'
      return '轮到 ' + foe + '（' + hersName + '）—— 它走完会自动更新'
    }

    function drawGrid() {
      var nodes = []
      for (var i = 0; i < SIZE; i += 1) {
        nodes.push(
          h('line', {
            key: 'v' + i,
            x1: px(i),
            y1: py(0),
            x2: px(i),
            y2: py(SIZE - 1),
            stroke: '#8b6f47',
            strokeWidth: 1,
          }),
        )
        nodes.push(
          h('line', {
            key: 'h' + i,
            x1: px(0),
            y1: py(i),
            x2: px(SIZE - 1),
            y2: py(i),
            stroke: '#8b6f47',
            strokeWidth: 1,
          }),
        )
      }
      return nodes
    }

    function drawCoords() {
      var nodes = []
      for (var i = 0; i < SIZE; i += 1) {
        nodes.push(
          h(
            'text',
            {
              key: 'c' + i,
              x: px(i),
              y: 282,
              fontSize: 9,
              fill: '#7a6242',
              textAnchor: 'middle',
            },
            COL_LABELS.charAt(i),
          ),
        )
        nodes.push(
          h(
            'text',
            {
              key: 'r' + i,
              x: 12,
              y: py(i) + 3,
              fontSize: 9,
              fill: '#7a6242',
              textAnchor: 'middle',
            },
            String(i + 1),
          ),
        )
      }
      return nodes
    }

    function drawStones(st) {
      var nodes = []
      var board = st.board
      if (!Array.isArray(board)) return nodes
      var last = st.last && typeof st.last.x === 'number' ? st.last : null

      for (var y = 0; y < board.length; y += 1) {
        var row = board[y]
        if (!Array.isArray(row)) continue
        for (var x = 0; x < row.length; x += 1) {
          var v = row[x]
          if (v !== BLACK && v !== WHITE) continue
          nodes.push(
            h('circle', {
              key: 's' + x + '_' + y,
              cx: px(x),
              cy: py(y),
              r: STONE_R,
              fill: v === BLACK ? '#1d1d1f' : '#f4f2ee',
              stroke: v === BLACK ? '#000' : '#b9b3a6',
              strokeWidth: 1,
            }),
          )
          // 一点点高光，省得太扁平
          nodes.push(
            h('circle', {
              key: 'g' + x + '_' + y,
              cx: px(x) - 2.2,
              cy: py(y) - 2.4,
              r: 2,
              fill: v === BLACK ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.75)',
            }),
          )
          if (last && last.x === x && last.y === y) {
            nodes.push(
              h('circle', {
                key: 'm' + x + '_' + y,
                cx: px(x),
                cy: py(y),
                r: STONE_R + 3,
                fill: 'none',
                stroke: '#e0403f',
                strokeWidth: 1.6,
              }),
            )
          }
        }
      }
      return nodes
    }

    function BoardSvg(st) {
      return h(
        'svg',
        {
          viewBox: '0 0 ' + VB + ' ' + VB,
          width: '100%',
          style: { maxWidth: VB + 'px', display: 'block', margin: '0 auto' },
          role: 'img',
          'aria-label': '五子棋棋盘',
        },
        h('rect', {
          key: 'bg',
          x: 0,
          y: 0,
          width: VB,
          height: VB,
          fill: '#e9cf9f',
          rx: 8,
        }),
        drawGrid(),
        drawCoords(),
        drawStones(st),
      )
    }

    function metaLine(st) {
      var bits = []
      if (st.last && st.last.coord) {
        bits.push('最后一手 ' + st.last.coord + '（' + (st.last.p === BLACK ? '黑' : '白') + '）')
      } else {
        bits.push('空盘')
      }
      if (typeof st.moves === 'number') bits.push('第 ' + st.moves + ' 手')
      if (st.mercy) bits.push('放水中')
      if (st.aiMode) bits.push('电脑执' + (st.userColor === 'white' ? '黑' : '白'))
      return bits.join(' · ')
    }

    var WRAP = {
      padding: '10px 12px',
      borderRadius: '10px',
      border: '1px solid rgba(128,128,128,0.22)',
      background: 'rgba(128,128,128,0.06)',
      maxWidth: '380px',
    }

    var TITLE = {
      fontSize: '12px',
      opacity: 0.62,
      marginBottom: '6px',
      fontVariantNumeric: 'tabular-nums',
    }

    var FOOT = {
      fontSize: '12px',
      marginTop: '6px',
      opacity: 0.78,
      lineHeight: 1.5,
    }

    function WzqBoardRow(props) {
      var toolName = props && props.toolName ? props.toolName : 'wzq_board'
      var block = props && props.block
      // 官方约定：已结算的结果块才有 kind 字段；未结算的块只有 argsRaw
      var settled = !!(block && typeof block === 'object' && 'kind' in block)

      if ((props && props.phase === 'preparing') || !settled) {
        return h(
          'div',
          { 'data-tool': toolName, 'data-state': 'preparing', style: WRAP },
          h('div', { style: TITLE }, '五子棋 · 正在摆盘…'),
        )
      }

      if (block && block.isError) {
        return h(
          'div',
          { 'data-tool': toolName, 'data-state': 'error', style: WRAP },
          h('div', { style: TITLE }, '五子棋'),
          h('div', { style: { fontSize: '12px', opacity: 0.7 } }, '这次棋盘没摆出来，再落一手试试。'),
        )
      }

      var st = readState(block)
      if (!st || st.active !== true) {
        return h(
          'div',
          { 'data-tool': toolName, style: WRAP },
          h('div', { style: TITLE }, '五子棋'),
          h('div', { style: { fontSize: '12px', opacity: 0.7 } }, '这盘还没开始。点标题栏的「♟ 五子棋」就能开局。'),
        )
      }

      return h(
        'div',
        { 'data-tool': toolName, 'data-state': st.over ? 'finished' : 'playing', style: WRAP },
        h('div', { style: TITLE }, metaLine(st)),
        BoardSvg(st),
        h('div', { style: FOOT }, turnText(st)),
      )
    }

    // ── 宿主路由（落子/开局/盘面/诊断都在宿主，客户端只发请求） ────────────
    var API = {
      state: '/plugins/dsh-wzq/state',
      newGame: '/plugins/dsh-wzq/new',
      move: '/plugins/dsh-wzq/move',
      resign: '/plugins/dsh-wzq/resign',
      end: '/plugins/dsh-wzq/end',
      undo: '/plugins/dsh-wzq/undo',
      mercy: '/plugins/dsh-wzq/mercy',
      ai: '/plugins/dsh-wzq/ai',
      diag: '/plugins/dsh-wzq/diag',
    }

    function postJson(url, body) {
      try {
        return fetch(url, {
          method: 'POST',
          credentials: 'same-origin',
          // x-wzq-request 是宿主侧的写操作闸门：跨站页面发不出自定义头（会先被预检挡住）
          headers: { 'content-type': 'application/json', 'x-wzq-request': '1' },
          body: JSON.stringify(body || {}),
        })
          .then(function (r) {
            return r.json()
          })
          .catch(function () {
            return null
          })
      } catch {
        return Promise.resolve(null)
      }
    }

    function getJson(url) {
      try {
        return fetch(url, { credentials: 'same-origin' })
          .then(function (r) {
            return r.json()
          })
          .catch(function () {
            return null
          })
      } catch {
        return Promise.resolve(null)
      }
    }

    /** 从槽位 props 里尽量把 sessionId 抠出来（不同版本字段名不一定一样） */
    function sidOf(props) {
      var cands = [
        props && props.sessionId,
        props && props.session && props.session.id,
        props && props.session,
        props && props.sessionID,
        props && props.id,
      ]
      for (var i = 0; i < cands.length; i += 1) {
        if (typeof cands[i] === 'string' && cands[i] !== '') return cands[i]
      }
      return ''
    }

    /** 打开面板时记下的会话（主区面板不是会话槽位，靠这个传） */
    // 面板打开后若换会话点标题栏，selectPanel 只会聚焦同一个面板、组件不重渲染，
    // 读模块变量就会一直用旧的 sid；用一个极小的订阅把 sid 变更推回组件
    var panelSession = { sid: '', listeners: [] }
    function setPanelSid(sid) {
      if (panelSession.sid === sid) return // 同一会话重复点按钮：不重置面板
      panelSession.sid = sid
      var ls = panelSession.listeners.slice()
      for (var i = 0; i < ls.length; i += 1) {
        try {
          ls[i](sid)
        } catch {
          /* 单个订阅出错不影响别的 */
        }
      }
    }
    /** apply 时拿到的客户端 ctx（用来切面板） */
    var pluginCtx = null

    /** layout 服务：ctx.layout 或 ctx.get(...) 多名字探测（版本间服务名可能不同） */
    var LAYOUT_NAMES = ['layout', 'panels', 'panelNavigation', 'navigation', 'shell', 'view']

    function layoutApi() {
      if (!pluginCtx) return null
      // 1) 先走 ctx.get(...) —— 实测这条能拿到（ctxKeys 只有 ['fiber']，直接点属性可能抛）
      try {
        if (typeof pluginCtx.get === 'function') {
          for (var i = 0; i < LAYOUT_NAMES.length; i += 1) {
            var svc = pluginCtx.get(LAYOUT_NAMES[i])
            if (svc && typeof svc.selectPanel === 'function') return svc
          }
        }
      } catch {
        /* 这个服务名没有就下一个 */
      }
      // 2) 再试属性访问（单独 try，坏了不影响上面）
      try {
        if (pluginCtx.layout && typeof pluginCtx.layout.selectPanel === 'function') return pluginCtx.layout
      } catch {
        /* ignore */
      }
      return null
    }

    /** 诊断用：把 ctx 上能看到的键与服务探测结果带回去 */
    function describeCtx() {
      var out = { ctxKeys: [], found: [] }
      try {
        if (pluginCtx) {
          try {
            out.ctxKeys = Object.keys(pluginCtx).slice(0, 60)
          } catch {
            out.ctxKeys = ['(keys threw)']
          }
          for (var i = 0; i < LAYOUT_NAMES.length; i += 1) {
            var name = LAYOUT_NAMES[i]
            try {
              var svc = typeof pluginCtx.get === 'function' ? pluginCtx.get(name) : undefined
              if (svc !== undefined) out.found.push(name + (typeof svc.selectPanel === 'function' ? '(selectPanel)' : '(no selectPanel)'))
            } catch {
              /* ignore */
            }
          }
        }
      } catch {
        /* ignore */
      }
      return out
    }

    function openPanel(sid) {
      if (sid) setPanelSid(sid)
      var api = layoutApi()
      var desc = describeCtx()
      postJson(API.diag, {
        where: 'header-click',
        sid: sid || '',
        kept: panelSession.sid,
        hasLayout: !!api,
        panel: PANEL_ID,
        ctxKeys: desc.ctxKeys,
        found: desc.found,
      })
      if (!api) return false
      try {
        api.selectPanel(PANEL_ID)
        return true
      } catch (error) {
        postJson(API.diag, {
          where: 'selectPanel-threw',
          message: String(error && error.message ? error.message : error),
          stack: String(error && error.stack ? error.stack : '').split('\n').slice(0, 4),
        })
        return false
      }
    }

    function backToChat() {
      var api = layoutApi()
      if (!api) return false
      try {
        api.selectPanel(null)
        return true
      } catch {
        return false
      }
    }

    var BTN = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      height: '26px',
      padding: '0 9px',
      borderRadius: '7px',
      border: '1px solid rgba(128,128,128,0.28)',
      background: 'rgba(128,128,128,0.08)',
      color: 'inherit',
      fontSize: '12px',
      lineHeight: '1',
      cursor: 'pointer',
      whiteSpace: 'nowrap',
    }

    var PAGE = {
      padding: '18px 20px 28px',
      color: 'inherit',
      overflowY: 'auto',
      height: '100%',
      boxSizing: 'border-box',
    }

    var CARD = {
      maxWidth: '460px',
      margin: '0 auto',
      padding: '16px',
      borderRadius: '14px',
      border: '1px solid rgba(128,128,128,0.24)',
      background: 'rgba(128,128,128,0.06)',
    }

    /** 可点的棋盘：单击预览、双击落子 */
    function PlayBoard(props) {
      var st = props.state
      var preview = props.preview
      var onHover = props.onHover
      var onLeave = props.onLeave
      var onPlace = props.onPlace
      var mine = st.userColor === 'white' ? WHITE : BLACK
      var canPlay =
        st && !st.over && (st.turnUser === true || (st.turnUser === undefined && st.turn === (st.userColor || 'black')))
      var nodes = []

      nodes.push(h('rect', { key: 'bg', x: 0, y: 0, width: VB, height: VB, fill: '#e9cf9f', rx: 8 }))
      nodes.push(drawGrid())
      nodes.push(drawCoords())
      nodes.push(drawStones(st))

      if (preview && canPlay) {
        nodes.push(
          h('circle', {
            key: 'preview',
            cx: px(preview.x),
            cy: py(preview.y),
            r: STONE_R,
            fill: mine === BLACK ? 'rgba(29,29,31,0.38)' : 'rgba(244,242,238,0.75)',
            stroke: 'rgba(80,80,80,0.5)',
            strokeWidth: 1,
            pointerEvents: 'none',
          }),
        )
      }

      if (canPlay && Array.isArray(st.board)) {
        for (var y = 0; y < SIZE; y += 1) {
          for (var x = 0; x < SIZE; x += 1) {
            var row = st.board[y]
            if (!Array.isArray(row) || row[x] !== EMPTY) continue
            nodes.push(
              h('circle', {
                key: 'hit' + x + '_' + y,
                cx: px(x),
                cy: py(y),
                r: 8,
                fill: 'transparent',
                style: { cursor: 'pointer' },
                onMouseEnter: (function (xx, yy) {
                  return function () {
                    onHover({ x: xx, y: yy })
                  }
                })(x, y),
                onMouseLeave: onLeave,
                onClick: (function (xx, yy) {
                  return function () {
                    onHover({ x: xx, y: yy })
                  }
                })(x, y),
                onDoubleClick: (function (xx, yy) {
                  return function (ev) {
                    if (ev && ev.preventDefault) ev.preventDefault()
                    onPlace(xx, yy)
                  }
                })(x, y),
              }),
            )
          }
        }
      }

      return h(
        'svg',
        {
          viewBox: '0 0 ' + VB + ' ' + VB,
          width: '100%',
          style: { maxWidth: '360px', display: 'block', margin: '0 auto' },
        },
        nodes,
      )
    }

    /** 主区的一整页棋盘 */
    function WzqPanel() {
      var useState = React.useState
      var useEffect = React.useEffect

      var sid = panelSession.sid
      var stateState = useState(null)
      var state = stateState[0]
      var setState = stateState[1]
      // 轮询用的 refresh 是首次渲染就交给 setInterval 的，闭包里直接读 state 会永远读到 null；
      // 用这个 ref 存最新盘面，才能正确判断「有盘变没盘」
      var stateRef = useState({ current: null })[0]
      stateRef.current = state
      var previewState = useState(null)
      var preview = previewState[0]
      var setPreview = previewState[1]
      var noteState = useState('')
      var note = noteState[0]
      var setNote = noteState[1]
      // 「认输」要点两次：第一次只是上膛，3 秒内再点一次才真的结束
      var resignState = useState(false)
      var resignArmed = resignState[0]
      var setResignArmed = resignState[1]
      // 定时器句柄放进 useState 里，跨渲染保持同一个对象，才能真的 clear 掉
      var resignTimer = useState({ id: 0 })[0]

      // 面板已开着时从别的会话点 ♟：把新 sid 推回来，并清掉上一盘的残留。
      // sid 本身仍从模块变量读，这里只负责「触发一次重渲染 + 清盘」。
      useEffect(function () {
        var fn = function (next) {
          setState({ active: false, reason: 'switched', sid: next })
          stateRef.current = null
          setNote('')
        }
        panelSession.listeners.push(fn)
        return function () {
          panelSession.listeners = panelSession.listeners.filter(function (f) {
            return f !== fn
          })
        }
      }, [])

      function refresh() {
        if (sid === '') return
        getJson(API.state + '?session=' + encodeURIComponent(sid)).then(function (r) {
          if (r && r.ok && r.state) {
            // 有盘变没盘：多半是重启 DSH 把内存里的对局丢了，给一句实话，别装作新开局
            var prev = stateRef.current
            if (prev && prev.active === true && r.state.active !== true) {
              setNote('这盘没了（DSH 重启会丢内存里的对局），重新选个开局吧')
            }
            stateRef.current = r.state
            setState(r.state)
          }
        })
      }

      useEffect(function () {
        postJson(API.diag, { where: 'panel', sid: sid })
      }, [])

      useEffect(
        function () {
          refresh()
          var timer = setInterval(refresh, 2500)
          return function () {
            clearInterval(timer)
          }
        },
        [sid],
      )

      function startGame(userColor, vs, restart) {
        var body = { session: sid, userColor: userColor || 'black' }
        if (vs === 'ai' || vs === 'pet') body.vs = vs
        if (restart) body.restart = true
        postJson(API.newGame, body).then(function (r) {
          if (r && r.state) setState(r.state)
          if (r && r.ok) {
            if (restart) setNote('重开了')
            else if (vs === 'ai') setNote(userColor === 'white' ? '人机开局 —— 电脑执黑先走' : '人机开局 —— 双击落子，电脑应手')
            else setNote(userColor === 'white' ? '开局了，AI 执黑先走 —— 等它落第一手' : '开局了 —— 双击格子落子')
          } else if (r && r.reason === 'already-playing') setNote('这盘还在下，没重开（想作废就点「重开」）')
          else if (r && r.reason === 'over') setNote('这盘已经结束了，点「再来一局」')
          else if (r && r.reason === 'out-of-scope')
            setNote('这个会话的目录不在下棋范围（被隔离规则排除了），换个会话再开')
          else if (r && r.reason) setNote('开不了局：' + r.reason)
        })
      }

      function place(x, y) {
        setNote('落子中…')
        postJson(API.move, { session: sid, x: x, y: y }).then(function (r) {
          if (r && r.state) setState(r.state)
          if (r && r.ok) {
            if (r.state && r.state.over) setNote('落下 ' + r.coord + '，这盘结束了')
            else if (r.state && r.state.aiMode) setNote('落下 ' + r.coord + '，电脑已经应手')
            else setNote('落下 ' + r.coord + '，等 AI 走')
          } else if (r && r.reason === 'not-your-turn') setNote('还没轮到你')
          else if (r && r.reason === 'occupied') setNote('那儿已经有子了')
          else if (r && r.reason === 'over') setNote('这盘已经结束了')
          else if (r && r.reason === 'no-game') setNote('还没有对局')
          else if (r && r.reason === 'out-of-scope') setNote('这个会话不在下棋范围，落子不会有人应手')
          else setNote('没落上')
        })
      }

      function resignClick() {
        if (!resignArmed) {
          setResignArmed(true)
          setNote('再点一次「认输」确认（3 秒内）')
          if (resignTimer.id) clearTimeout(resignTimer.id)
          resignTimer.id = setTimeout(function () {
            setResignArmed(false)
            setNote('')
          }, 3000)
          return
        }
        if (resignTimer.id) clearTimeout(resignTimer.id)
        setResignArmed(false)
        postJson(API.resign, { session: sid }).then(function (r) {
          if (r && r.state) setState(r.state)
          if (r && r.ok) setNote('你认输了，这盘 ' + (r.state && r.state.aiMode ? '电脑' : 'AI') + ' 赢')
          else if (r && r.reason === 'over') setNote('这盘已经结束了')
          else if (r && r.reason === 'no-game') setNote('还没有对局')
          else setNote('没认上')
        })
      }

      // 通用动作：POST 一条 → 用返回盘面刷新 + 一句提示
      function act(api, body, okNote) {
        postJson(api, body).then(function (r) {
          if (r && r.state) setState(r.state)
          if (r && r.ok) setNote(okNote || '')
          else if (r && r.reason === 'no-moves') setNote('还没有落子，没得悔')
          else if (r && r.reason === 'only-opponent') setNote('盘上只有对方这一手，撤了它还得再落一手，等你自己落过子再悔')
          else if (r && r.reason === 'over') setNote('这盘已经结束了')
          else if (r && r.reason === 'no-game') setNote('还没有对局')
          else setNote('没成功')
        })
      }

      function undoClick() {
        setNote('悔棋…')
        act(API.undo, { session: sid }, '已悔棋')
      }

      function mercyClick() {
        var was = !!(state && state.mercy)
        act(API.mercy, { session: sid, on: !was }, was ? '收起放水，认真下' : '已放水')
      }

      function aiClick() {
        var was = !!(state && state.aiMode)
        act(API.ai, { session: sid, on: !was }, was ? '切回 AI 了' : '人机接管了')
      }

      // 「结束」：把这盘收起来，回到开局界面（不清对话，之后可以重新选人机或 AI 先手）
      function endClick() {
        setNote('收拾棋盘…')
        postJson(API.end, { session: sid }).then(function (r) {
          if (r && r.state) setState(r.state)
          if (r && r.ok) setNote('这盘收起来了，重新选个先手吧')
          else if (r && r.reason === 'no-game') setNote('还没有对局')
          else setNote('没结束成')
        })
      }

      // 「重开」也要两段确认：局中重开等于把这盘作废
      var restartState = useState(false)
      var restartArmed = restartState[0]
      var setRestartArmed = restartState[1]
      var restartTimer = useState({ id: 0 })[0]

      function restartClick() {
        if (!restartArmed) {
          setRestartArmed(true)
          setNote('再点一次「重开」—— 这一盘会作废（3 秒内）')
          if (restartTimer.id) clearTimeout(restartTimer.id)
          restartTimer.id = setTimeout(function () {
            setRestartArmed(false)
            setNote('')
          }, 3000)
          return
        }
        if (restartTimer.id) clearTimeout(restartTimer.id)
        setRestartArmed(false)
        startGame(
          state && state.userColor === 'white' ? 'white' : 'black',
          state && state.aiMode ? 'ai' : 'pet',
          true,
        )
      }

      var active = !!(state && state.active === true)
      var over = !!(state && state.over)
      var mine = state && state.userColor === 'white' ? '白' : '黑'

      return h(
        'div',
        { style: PAGE },
        h(
          'div',
          { style: CARD },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
            h('div', { style: { fontSize: '14px', fontWeight: 600 } }, '五子棋'),
            h(
              'div',
              { style: { display: 'inline-flex', gap: '6px' } },
              h(
                'button',
                {
                  type: 'button',
                  style: BTN,
                  onClick: function () {
                    refresh()
                    postJson(API.diag, {
                      where: 'manual-refresh',
                      sid: sid,
                      active: !!(state && state.active),
                      over: !!(state && state.over),
                      moves: state && typeof state.moves === 'number' ? state.moves : -1,
                    })
                    setNote('已刷新')
                  },
                },
                '刷新',
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: BTN,
                  onClick: function () {
                    if (!backToChat()) setNote('这个版本切不回对话 —— 用左边的会话列表切一下就行')
                  },
                },
                '回到对话',
              ),
            ),
          ),
          sid === ''
            ? h(
                'div',
                { style: { opacity: 0.78, marginTop: '10px', lineHeight: 1.6 } },
                '这个位置拿不到会话 id，暂时不能落子。从标题栏「♟ 五子棋」按钮进来。',
              )
            : active
              ? h(
                  'div',
                  { style: { marginTop: '10px' } },
                  h(
                    'div',
                    { style: { fontSize: '12px', opacity: 0.72, marginBottom: '4px' } },
                    metaLine(state),
                  ),
                  h(PlayBoard, {
                    state: state,
                    preview: preview,
                    onHover: setPreview,
                    onLeave: function () {
                      setPreview(null)
                    },
                    onPlace: place,
                  }),
                  h(
                    'div',
                    { style: { fontSize: '12px', opacity: 0.82, marginTop: '6px', lineHeight: 1.6 } },
                    over
                      ? winnerText(state)
                      : state.turnUser
                        ? '单击看位置，双击落子（你执' + mine + '）'
                        : state.aiMode
                          ? '等电脑应手…'
                          : '等 AI 走一手…',
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px' } },
                    over
                      ? null
                      : h('button', { type: 'button', style: BTN, onClick: undoClick }, '悔棋'),
                    over
                      ? null
                      : h(
                          'button',
                          { type: 'button', style: BTN, onClick: mercyClick },
                          state.mercy ? '认真下' : '放水',
                        ),
                    over
                      ? null
                      : h(
                          'button',
                          { type: 'button', style: BTN, onClick: aiClick },
                          state.aiMode ? '切回 AI' : '人机',
                        ),
                    over
                      ? null
                      : h(
                          'button',
                          {
                            type: 'button',
                            style: resignArmed
                              ? Object.assign({}, BTN, {
                                  border: '1px solid rgba(200,80,77,0.75)',
                                  background: 'rgba(200,80,77,0.14)',
                                  color: '#c8504d',
                                })
                              : BTN,
                            onClick: resignClick,
                          },
                          resignArmed ? '再点一次，确认认输' : '认输',
                        ),
                    h(
                      'button',
                      {
                        type: 'button',
                        style: restartArmed
                          ? Object.assign({}, BTN, {
                              border: '1px solid rgba(200,80,77,0.75)',
                              color: '#c8504d',
                            })
                          : BTN,
                        onClick: restartClick,
                      },
                      restartArmed ? '再点一次，确认重开' : '重开',
                    ),
                    h('button', { type: 'button', style: BTN, onClick: endClick }, '结束'),
                  ),
                  over
                    ? h(
                        'div',
                        { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px' } },
                        h(
                          'button',
                          {
                            type: 'button',
                            style: BTN,
                            onClick: function () {
                              startGame('black', null, true)
                            },
                          },
                          '再来一局：我先手',
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            style: BTN,
                            onClick: function () {
                              startGame('white', null, true)
                            },
                          },
                          '再来一局：AI 先手',
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            style: BTN,
                            onClick: endClick,
                          },
                          '结束（回到开局）',
                        ),
                      )
                    : null,
                  note ? h('div', { style: { fontSize: '12px', opacity: 0.6, marginTop: '2px' } }, note) : null,
                )
              : h(
                  'div',
                  { style: { marginTop: '10px' } },
                  h('div', { style: { fontSize: '12px', opacity: 0.78, marginBottom: '8px' } }, '还没有对局。选谁先手：'),
                  h(
                    'div',
                    { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                    h(
                      'button',
                      {
                        type: 'button',
                        style: BTN,
                        onClick: function () {
                          startGame('black')
                        },
                      },
                      '我先手（执黑）',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        style: BTN,
                        onClick: function () {
                          startGame('white')
                        },
                      },
                      'AI 先手（它执黑）',
                    ),
                  ),
                  h(
                    'div',
                    {
                      style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px' },
                    },
                    h(
                      'button',
                      {
                        type: 'button',
                        style: BTN,
                        onClick: function () {
                          startGame('black', 'ai')
                        },
                      },
                      '人机：我先手',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        style: BTN,
                        onClick: function () {
                          startGame('white', 'ai')
                        },
                      },
                      '人机：电脑先手',
                    ),
                  ),
                  note ? h('div', { style: { fontSize: '12px', opacity: 0.6, marginTop: '8px' } }, note) : null,
                ),
        ),
      )
    }

    /** 侧栏那一条的图标/文字（整行由侧栏自己画，这里只给内容） */
    function WzqSidebarGlyph() {
      return h(
        'span',
        {
          style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'inherit' },
          title: '五子棋',
        },
        h('span', { 'aria-hidden': 'true' }, '♟'),
        h('span', null, '五子棋'),
      )
    }

    /** 标题栏那个小家伙：只负责切面板 */
    function WzqHeaderButton(props) {
      return h(
        'button',
        {
          type: 'button',
          title: '五子棋：在主区打开棋盘',
          style: BTN,
          onClick: function () {
            openPanel(sidOf(props))
          },
        },
        '♟ 五子棋',
      )
    }

    var inject = ['slots']

    function apply(ctx) {
      pluginCtx = ctx
      try {
        ctx.slots.inject('tool.call.toolview', () =>
          ctx.slots.register(
            {
              name: 'tool.call.toolview',
              key: 'wzq_board',
            },
            WzqBoardRow,
          ),
        )
      } catch {
        /* 卡片槽位注册失败：只影响卡片外观 */
      }
      // 主区一整页棋盘
      try {
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
            },
            WzqPanel,
          ),
        )
      } catch {
        /* 没有 main 槽位就不提供面板 */
      }
      // 侧栏条目：selectPanel(id) 要求面板在 sidebar.panellist 里也有 id（成对注册），
      // 否则切不过去（restart-now 的注释原话：找不到 key 会抛错）
      try {
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 55,
              label: '五子棋',
            },
            WzqSidebarGlyph,
          ),
        )
      } catch {
        /* 没有侧栏槽位就只靠标题栏按钮 */
      }
      // 标题栏按钮（跟「标准模式 / 重启」同一行）
      try {
        ctx.slots.inject('conversation.session.header.actions', () =>
          ctx.slots.register(
            {
              name: 'conversation.session.header.actions',
              id: 'dsh-wzq',
              order: 20,
            },
            WzqHeaderButton,
          ),
        )
      } catch {
        /* 槽位不存在就只保留卡片 */
      }
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
