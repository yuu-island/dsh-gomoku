/**
 * dsh-wzq 客户端一半的离线自测：
 * 用假 window.__ModuleLoader__ + 假 react 跑真实 client.js，
 * 检查插件入口、槽位注册参数，以及三种阶段渲染出来的树。
 * 跑法：node test-client.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const code = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

let spec = null
globalThis.window = {
  __ModuleLoader__: {
    load(next) {
      spec = next
    },
  },
}

// 极简 react：createElement + 够用的 hooks（useState 返回初值，useEffect 不执行）
let openFirstState = false
let seedStates = []
const React = {
  createElement(type, props, ...kids) {
    return { type, props: props ?? {}, kids }
  },
  useState(init) {
    if (seedStates.length > 0) return [seedStates.shift(), () => {}]
    if (openFirstState) {
      openFirstState = false
      return [true, () => {}]
    }
    return [init, () => {}]
  },
  useEffect() {},
}

new Function('window', code)(globalThis.window)
assert.ok(spec, 'client.js registered into __ModuleLoader__')
assert.equal(spec.id, '@local/dsh-wzq', 'module id is the package name')
assert.equal(typeof spec.factory, 'function', 'factory present')

const mod = spec.factory((name) => {
  if (name === 'react') return React
  throw new Error(`require("${name}") missed`)
})
assert.equal(typeof mod.apply, 'function', 'exports.apply')
assert.deepEqual(mod.inject, ['slots'], 'exports.inject')

const registered = new Map()
const ctx = {
  slots: {
    inject(name, factory) {
      return factory()
    },
    register(opts, component) {
      registered.set(opts.name, { opts, component })
      return { dispose() {} }
    },
  },
}
mod.apply(ctx)

const toolview = registered.get('tool.call.toolview')
assert.ok(toolview, 'toolview slot registered')
assert.equal(toolview.opts.key, 'wzq_board', 'keyed by wire tool name')
assert.equal(typeof toolview.component, 'function', 'component is a function')

const header = registered.get('conversation.session.header.actions')
assert.ok(header, 'header action slot registered')
assert.equal(header.opts.id, 'dsh-wzq', 'header action id')
assert.equal(typeof header.component, 'function', 'header component is a function')

const Row = toolview.component

/** 在渲染树里找某个元素类型 */
function has(tree, type) {
  if (Array.isArray(tree)) return tree.some((k) => has(k, type))
  if (!tree || typeof tree !== 'object') return false
  if (tree.type === type) return true
  return (tree.kids ?? []).some((k) => has(k, type))
}

/** 把树里的文字拼起来（便于断言文案） */
function text(tree) {
  if (tree === null || tree === undefined) return ''
  if (typeof tree === 'string') return tree
  if (typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(text).join('')
  if (typeof tree !== 'object') return ''
  return (tree.kids ?? []).map(text).join('')
}

const liveBoard = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
]

const state = {
  active: true,
  size: 15,
  board: liveBoard,
  last: { x: 7, y: 7, coord: 'H8', p: 1 },
  turn: 'white',
  over: false,
  winner: 0,
  moves: 2,
  mercy: false,
  aiMode: false,
}

const block = { kind: 'result', content: [{ type: 'text', text: JSON.stringify(state) }] }

// 1) 准备阶段：不崩、有占位
const preparing = Row({ phase: 'preparing', toolName: 'wzq_board' })
const preparingText = text(preparing)
assert.ok(preparingText.includes('摆盘'), `preparing placeholder: ${preparingText}`)
assert.equal(has(preparing, 'svg'), false, 'no board while preparing')

// 2) 结果阶段：真棋盘
const live = Row({ phase: 'result', toolName: 'wzq_board', callId: 'c1', block })
assert.equal(has(live, 'svg'), true, 'svg board rendered')
const liveText = text(live)
assert.ok(liveText.includes('H8'), `last move shown: ${liveText}`)
assert.ok(liveText.includes('第 2 手'), 'move count shown')
assert.ok(liveText.includes('白棋'), 'turn shown')

// 圈出棋子：两颗子 = 2 个 fill=#1d1d1f / #f4f2ee 的 circle
function stones(tree) {
  const out = []
  const walk = (t) => {
    if (Array.isArray(t)) {
      t.forEach(walk)
      return
    }
    if (!t || typeof t !== 'object') return
    if (t.type === 'circle' && t.props && t.props.r === 7.6) out.push(t.props)
    ;(t.kids ?? []).forEach(walk)
  }
  walk(tree)
  return out
}
const ss = stones(live)
assert.equal(ss.length, 2, 'two stones drawn')
assert.equal(ss.filter((s) => s.fill === '#1d1d1f').length, 1, 'one black')
assert.equal(ss.filter((s) => s.fill === '#f4f2ee').length, 1, 'one white')

// 3) 没有对局
const idle = Row({
  phase: 'result',
  toolName: 'wzq_board',
  block: { kind: 'result', content: [{ type: 'text', text: JSON.stringify({ active: false, reason: 'no-game' }) }] },
})
assert.ok(text(idle).includes('还没开始'), 'idle card copy')
assert.equal(has(idle, 'svg'), false, 'no board when idle')

// 3b) 还没结算（running）：不显示「还没开始」
const running = Row({ phase: 'start', toolName: 'wzq_board', block: { argsRaw: '{}' } })
assert.ok(text(running).includes('摆盘'), 'running shows assembling')
assert.equal(has(running, 'svg'), false, 'no board while running')

// 3c) 工具报错
const errored = Row({ phase: 'result', toolName: 'wzq_board', block: { kind: 'result', isError: true, content: [] } })
assert.ok(text(errored).includes('没摆出来'), 'error copy')

// 4) 坏数据不崩
const broken = Row({
  phase: 'result',
  toolName: 'wzq_board',
  block: { kind: 'result', content: [{ type: 'text', text: 'not json' }] },
})
assert.ok(text(broken).includes('还没开始'), 'garbage falls back to idle copy')

const brokenBoard = Row({
  phase: 'result',
  toolName: 'wzq_board',
  block: { kind: 'result', content: [{ type: 'text', text: JSON.stringify({ active: true, board: 'oops', last: null }) }] },
})
assert.equal(has(brokenBoard, 'svg'), true, 'malformed board still renders empty grid')

// 5) 标题栏按钮 + 主区面板
const Header = header.component
const btn = Header({ sessionId: 'session-x' })
assert.ok(text(btn).includes('五子棋'), 'header button label')
assert.equal(has(btn, 'svg'), false, 'header button is just a button')

const mainSlot = registered.get('main')
assert.ok(mainSlot, 'main panel slot registered')
assert.equal(mainSlot.opts.key, 'dsh-wzq-board', 'panel key')
const Panel = mainSlot.component

const sideSlot = registered.get('sidebar.panellist')
assert.ok(sideSlot, 'sidebar entry registered (selectPanel 要成对)')
assert.equal(sideSlot.opts.id, 'dsh-wzq-board', 'sidebar id equals panel key')

// 5a) 没拿到会话 id 时面板给提示，不崩
const emptyPanel = Panel()
assert.ok(text(emptyPanel).includes('拿不到会话 id'), `panel no-session copy: ${text(emptyPanel)}`)

// 5b) 点标题栏按钮 → 记下会话 → 面板出现开局选择
const button = (function find(t) {
  if (Array.isArray(t)) {
    for (var i = 0; i < t.length; i += 1) {
      var r = find(t[i])
      if (r) return r
    }
    return null
  }
  if (!t || typeof t !== 'object') return null
  if (t.type === 'button') return t
  return find(t.kids || [])
})(btn)
assert.ok(button && typeof button.props.onClick === 'function', 'header button clickable')
button.props.onClick()

const panel = Panel()
const panelText = text(panel)
assert.ok(panelText.includes('还没有对局'), `panel idle copy: ${panelText}`)
assert.ok(panelText.includes('我先手'), 'panel: black-first button')
assert.ok(panelText.includes('AI 先手'), 'panel: white-first (she starts) button')
assert.ok(panelText.includes('人机：我先手'), 'panel: human-vs-AI button (user starts)')
assert.ok(panelText.includes('人机：电脑先手'), 'panel: human-vs-AI button (computer starts)')
assert.ok(panelText.includes('回到对话'), 'panel: back to chat button')
assert.equal(has(panel, 'svg'), false, 'panel idle: no board yet')

// 5c) 终局区：有「结束（回到开局）」，且「再来一局」都带 restart（不能靠裸 /new 抹盘）
assert.ok(code.includes("'结束（回到开局）'"), 'panel: end button label')
assert.ok(code.includes("'/plugins/dsh-wzq/end'"), 'panel: end api path')
assert.ok(code.includes("startGame('black', null, true)"), 'replay(user-first) passes restart')
assert.ok(code.includes("startGame('white', null, true)"), 'replay(AI-first) passes restart')
assert.ok(code.includes('function endClick()'), 'panel: end handler present')

// 5d) 终局面板：直接喂一个「认输结束」的状态，看按钮排
seedStates = [
  {
    active: true,
    size: 15,
    board: liveBoard,
    last: { x: 7, y: 7, coord: 'H8', p: 1 },
    turn: null,
    userColor: 'black',
    over: true,
    winner: 2,
    endReason: 'resign',
    moves: 2,
    mercy: false,
    aiMode: false,
  },
]
const overPanel = Panel()
const overText = text(overPanel)
assert.ok(overText.includes('这盘 AI 赢'), `over panel winner copy: ${overText}`)
assert.ok(overText.includes('再来一局：我先手'), 'over panel: replay (user first)')
assert.ok(overText.includes('再来一局：AI 先手'), 'over panel: replay (AI first)')
assert.ok(overText.includes('结束（回到开局）'), 'over panel: end button')
assert.equal(overText.includes('悔棋'), false, 'over panel: no undo after game over')
seedStates = []

// 5e) 局中面板：有「结束」出口（不玩了也能直接回开局界面）
seedStates = [
  {
    active: true,
    size: 15,
    board: liveBoard,
    last: { x: 7, y: 7, coord: 'H8', p: 1 },
    turn: 'white',
    userColor: 'black',
    over: false,
    winner: 0,
    endReason: '',
    moves: 2,
    mercy: false,
    aiMode: false,
  },
]
const midText = text(Panel())
assert.ok(midText.includes('悔棋'), 'mid panel: undo button')
assert.ok(midText.includes('结束'), 'mid panel: end button')
assert.ok(midText.includes('认输'), 'mid panel: resign button')
seedStates = []

// 5f) 回归（1.1.6）：轮询闭包不能读过期 state；新失败原因要有中文提示
assert.ok(code.includes('stateRef.current = state'), 'panel: 用 ref 保存最新盘面（轮询闭包不读旧 state）')
assert.ok(code.includes('stateRef.current.active') || code.includes('prev.active === true'), 'panel: 清盘检测读 ref')
assert.ok(code.includes('only-opponent'), 'panel: 只有对手一手时给提示')
assert.ok(code.includes('already-playing'), 'panel: 局中重复开局给提示')
assert.ok(code.includes("'x-wzq-request': '1'"), 'panel: 写操作带上闸门头')
assert.ok(code.includes('电脑已经应手'), 'panel: 人机落子后的提示不再说「等 AI 走」')

console.log('\nCLIENT ALL PASS ✅')
