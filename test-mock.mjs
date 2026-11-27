/**
 * dsh-wzq 离线自测：用假 ctx 跑真实 apply()，覆盖
 * 开局 / 双方落子 / 五连判胜 / 悔棋 / 放水提示 / 切 AI / 会话隔离。
 * 跑法：node test-mock.mjs
 */
import assert from 'node:assert/strict'
import { apply, name, inject } from './index.js'

console.log('exports:', name, inject.join(','))

const sections = []
const handlers = {}
const tools = []
const routes = []
const ctx = {
  effect(fn) {
    fn()
  },
  systemPrompt: {
    section(opts) {
      sections.push(opts)
    },
  },
  on(event, fn) {
    ;(handlers[event] ??= []).push(fn)
  },
  tools: {
    register(definition) {
      tools.push(definition)
    },
  },
  // 路由也要跑：本套自测里有「面板建盘 + 对话里悔棋」这种跨入口的用例
  inject(_names, cb) {
    cb({
      effect(fn) {
        fn()
      },
      webServer: {
        register(entry) {
          routes.push(entry)
          return () => {}
        },
      },
    })
  },
}

apply(ctx, {
  order: 118,
  injectUnder: ['E:\\DSH\\'],
  excludeUnder: ['E:\\DSH\\work\\'],
  // 本套特意开启聊天指令，好覆盖老的文本入口；默认是关闭（见第 16 组）
  chatCommands: true,
})

const SID = 'sess-1'
const CWD_OK = 'E:\\DSH\\chats\\x'
const CWD_NO = 'E:\\DSH\\work\\x'

function emit(role, text, cwd = CWD_OK, sid = SID) {
  for (const fn of handlers['session/event'] ?? []) {
    fn({ id: sid, cwd }, { type: 'message', data: { role, content: text } })
  }
}

function board(cwd = CWD_OK, sid = SID) {
  const sec = sections.find((s) => s.name === 'wzq')
  assert.ok(sec, 'wzq section missing')
  return sec.text({ agent: { session: { id: sid, cwd } } })
}

/** 直接调一条宿主路由（假 req/res，带头过写操作闸门） */
async function callRoute(path, body) {
  const entry = routes.find((r) => r.path === path)
  assert.ok(entry, `route missing: ${path}`)
  const res = { code: 0, body: null }
  res.writeHead = (c) => {
    res.code = c
  }
  res.end = (s) => {
    res.body = JSON.parse(s)
  }
  const req = {
    url: path,
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wzq-request': '1' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body || {}))
    },
  }
  await entry.handler(req, res)
  return res.body
}

/** 只数棋盘行里的棋子（图例行不算） */
function pieces(text) {
  const rows = text.split('\n').filter((l) => /^\s*\d+\s+[.XO]/.test(l))
  const joined = rows.join('')
  return {
    x: joined.split('X').length - 1,
    o: joined.split('O').length - 1,
    rows: rows.length,
  }
}

// 1) 开局前无对局
assert.equal(board(), '', 'before start: no injection')

// 2) 开局
emit('user', '下五子棋')
const b1 = board()
assert.ok(b1.includes('五子棋对局（进行中）'), 'started')
assert.ok(b1.includes('A B C D E F G H I J K L M N O'), 'header row')
assert.ok(b1.includes('轮到玩家走') || b1.includes('玩家（黑）'), 'black first')
assert.equal(b1.split('\n').filter((l) => /^\s*\d+\s+[.XO]/.test(l)).length, 15, 'fifteen rows')
assert.equal(pieces(b1).x, 0, 'empty board no X')

// 3) 坐标落子
emit('user', 'H8')
let b2 = board()
assert.ok(b2.includes('最后一手：H8（X 黑）'), 'user placed H8')
assert.ok(b2.includes('⚪ AI（白）'), 'now white to move')

emit('assistant', '我落 H9')
let b3 = board()
assert.ok(b3.includes('最后一手：H9（O 白）'), 'assistant placed H9')
assert.ok(b3.includes('⚫ 玩家（黑）'), 'now black to move')

// 非第一人称不算屿落子
emit('assistant', '你落 H8 之后我本来想堵 A1 的')
let b4 = board()
assert.ok(b4.includes('最后一手：H9（O 白）'), 'third-person text ignored')

// 非法坐标（占用）被静默忽略
emit('user', 'H8')
let b5 = board()
assert.ok(b5.includes('最后一手：H9（O 白）'), 'occupied point ignored')

// 4) 放水提示
emit('user', '让让我嘛')
let b6 = board()
assert.ok(b6.includes('求了放水'), 'mercy hint injected')

// 取消放水
emit('user', '认真下')
let b7 = board()
assert.ok(!b7.includes('求了放水'), 'mercy cleared')

// 5) 五连判胜（黑连 H 行 8..12）
emit('user', 'H8') // H8 已被 H8 占过？——第一手是 H8，被 assistant H9 后 board 上 H8 有 X，重下忽略。
// 重新开一局做五连测试
emit('user', '重开')
assert.ok(board().includes('进行中'), 'restarted')
const blackLine = ['H8', 'H9', 'H10', 'H11', 'H12']
const whiteLine = ['A1', 'A2', 'A3', 'A4']
for (const c of blackLine) {
  emit('user', c)
  const last = board()
  if (last.includes('已结束')) break
  if (whiteLine.length > 0) emit('assistant', `我落 ${whiteLine.shift()}`)
}
let bWin = board()
assert.ok(bWin.includes('五子棋对局（已结束）'), 'game over by five in a row')
assert.ok(bWin.includes('玩家') && bWin.includes('五连'), 'black wins')

// 结束后不解析坐标
emit('user', 'B5')
assert.ok(board().includes('已结束'), 'no move after game over')

// 6) 悔棋（新局）
emit('user', '重开')
emit('user', 'H8')
emit('assistant', '我落 H9')
emit('user', '悔棋')
let bUndo = board()
assert.ok(bUndo.includes('最后一手：无（空盘）'), 'undo removed both moves')
assert.ok(bUndo.includes('轮到玩家走') || bUndo.includes('⚫ 玩家（黑）'), 'undo back to black')

// 7) 切 AI：白方自动落子
emit('user', '切 AI')
let bAi0 = board()
assert.ok(bAi0.includes('电脑（内置 AI）'), 'ai mode on')
emit('user', 'H8')
let bAi1 = board()
assert.ok(pieces(bAi1).o >= 1, 'ai placed white automatically')
assert.ok(bAi1.includes('⚫ 玩家（黑）'), 'after ai move, black to move')
const aiLast = bAi1.match(/最后一手：([A-O])(\d+)/)
assert.ok(aiLast, 'ai move recorded')

// AI 继续走：黑再落一手，AI 应再应一手（或已结束）
emit('user', 'H9')
let bAi2 = board()
assert.ok(bAi2.includes('进行中') || bAi2.includes('已结束'), 'ai game still coherent')
assert.ok(pieces(bAi2).rows === 15, 'board still renders 15 rows')

// 8) 会话隔离
assert.equal(board(CWD_NO), '', 'no injection outside E:\\DSH whitelist')
emit('user', '下五子棋', CWD_NO)
assert.equal(board(CWD_NO), '', 'no game started outside whitelist')

// 9) 别的会话互不影响
assert.equal(board(CWD_OK, 'other-session'), '', 'other session untouched')

// 10) wzq_board 工具：界面卡片拿到的盘面数据
const boardTool = tools.find((t) => t.name === 'wzq_board')
assert.ok(boardTool, 'wzq_board tool registered')
assert.equal(typeof boardTool.execute, 'function', 'tool executable')
assert.ok(boardTool.description.includes('棋盘'), 'tool described')
assert.deepEqual(boardTool.output.render(null, 'x'), [{ type: 'text', text: 'x' }], 'tool renders text')

async function callBoard(session) {
  const raw = await boardTool.execute({}, { agent: { session } })
  assert.equal(typeof raw, 'string', 'tool returns text')
  return JSON.parse(raw)
}

const stLive = await callBoard({ id: SID, cwd: CWD_OK })
assert.equal(stLive.active, true, 'card sees the live game')
assert.equal(stLive.size, 15, 'size 15')
assert.equal(stLive.board.length, 15, '15 rows')
assert.equal(stLive.board.every((r) => r.length === 15), true, '15 cols')
assert.equal(
  stLive.board.every((r) => r.every((v) => v === 0 || v === 1 || v === 2)),
  true,
  'only empty/black/white',
)
assert.ok(typeof stLive.moves === 'number' && stLive.moves >= 1, 'move count present')
assert.ok(stLive.last && typeof stLive.last.coord === 'string', 'last move has coord')
assert.equal(stLive.aiMode, true, 'ai mode reflected to card')

const stOther = await callBoard({ id: 'other-session', cwd: CWD_OK })
assert.equal(stOther.active, false, 'other session has no board')

const stNoAgent = await boardTool.execute({}, {})
assert.equal(JSON.parse(stNoAgent).active, true, 'single game fallback when agent missing')

// 11) 回归：对话里的「重开」不该把人机局悄悄变回人格局（1.1.6）
const SID_AI = 'sess-ai-keep'
emit('user', '下五子棋', CWD_OK, SID_AI)
emit('user', '切 AI', CWD_OK, SID_AI)
assert.ok(board(CWD_OK, SID_AI).includes('电脑（内置 AI）'), 'ai mode on')
emit('user', 'H8', CWD_OK, SID_AI)
assert.ok(pieces(board(CWD_OK, SID_AI)).o >= 1, 'ai answered')
emit('user', '重开', CWD_OK, SID_AI)
const bKeepAi = board(CWD_OK, SID_AI)
assert.ok(bKeepAi.includes('电脑（内置 AI）'), '重开后仍是人机模式')
assert.ok(bKeepAi.includes('最后一手：无（空盘）'), '重开后空盘')

// 12) 回归：正则别误伤普通话（1.1.6）
const SID_RX = 'sess-regex'
emit('user', '下五子棋', CWD_OK, SID_RX)
emit('user', 'H8', CWD_OK, SID_RX)
emit('assistant', '我落 H9', CWD_OK, SID_RX)
emit('user', '帮我把这几个文件重新开始整理一下', CWD_OK, SID_RX)
assert.ok(
  board(CWD_OK, SID_RX).includes('最后一手：H9（O 白）'),
  '「重新开始整理文件」不该重开棋局',
)
emit('user', '撤回刚才那句话，我说错了', CWD_OK, SID_RX)
assert.ok(
  board(CWD_OK, SID_RX).includes('最后一手：H9（O 白）'),
  '「撤回刚才那句话」不该悔棋',
)
// 讨论坐标不算落子：必须落在句尾
emit('user', '如果下 C3 会被堵吗', CWD_OK, SID_RX)
assert.ok(
  board(CWD_OK, SID_RX).includes('最后一手：H9（O 白）'),
  '「如果下 C3 会被堵吗」不该落子',
)
// 但「我落 K10」这种指令仍然要生效
emit('user', '我落 K10', CWD_OK, SID_RX)
assert.ok(board(CWD_OK, SID_RX).includes('最后一手：K10（X 黑）'), '「我落 K10」应落子')

// 对方说假设句不算落子，正常第一人称仍然认（1.1.7）
emit('assistant', '我落 M10 的话你就输了', CWD_OK, SID_RX)
assert.ok(board(CWD_OK, SID_RX).includes('最后一手：K10（X 黑）'), '假设句不该落子')
emit('assistant', '我落 M10', CWD_OK, SID_RX)
assert.ok(board(CWD_OK, SID_RX).includes('最后一手：M10（O 白）'), '正常第一人称仍落子')

// 13) 对话侧悔棋：盘上只有对手一手时也不该「悔」（1.1.7）
const SID_ONLY = 'sess-only-opp'
await callRoute('/plugins/dsh-wzq/new', { session: SID_ONLY, userColor: 'white', vs: 'ai' })
const bOnly = board(CWD_OK, SID_ONLY)
assert.ok(bOnly.includes('最后一手：H8（X 黑）'), '电脑执黑先落一手')
emit('user', '悔棋', CWD_OK, SID_ONLY)
const bOnly2 = board(CWD_OK, SID_ONLY)
assert.ok(bOnly2.includes('最后一手：H8（X 黑）'), '只有对手一手时对话里悔棋不该生效')
assert.equal(pieces(bOnly2).o, 0, '盘面没动')

// 14) 加粗/引号包着的坐标也要认（1.1.8）
const SID_MARK = 'sess-mark'
await callRoute('/plugins/dsh-wzq/new', { session: SID_MARK })
emit('user', '我落 **H8**', CWD_OK, SID_MARK)
assert.ok(board(CWD_OK, SID_MARK).includes('最后一手：H8（X 黑）'), '玩家写「**H8**」也要落子')
emit('assistant', '我落 **H9**', CWD_OK, SID_MARK)
assert.ok(board(CWD_OK, SID_MARK).includes('最后一手：H9（O 白）'), 'AI 写「**H9**」也要落子')
emit('user', '落 `K10`', CWD_OK, SID_MARK)
assert.ok(board(CWD_OK, SID_MARK).includes('最后一手：K10（X 黑）'), '反引号包着的坐标也要认')
emit('assistant', '我落 N6', CWD_OK, SID_MARK)
emit('user', '「M7」', CWD_OK, SID_MARK)
assert.ok(board(CWD_OK, SID_MARK).includes('最后一手：M7（X 黑）'), '中文引号包着的坐标也要认')

// 15) 被隔离的会话不许开局（1.1.8）：面板能开、助手落不了子的错位
const SID_OUT = 'sess-out'
emit('user', '下五子棋', CWD_NO, SID_OUT) // 先让插件知道这个会话的 cwd 在排除目录里
const rOut = await callRoute('/plugins/dsh-wzq/new', { session: SID_OUT, vs: 'ai' })
assert.equal(rOut.ok, false, '隔离会话不许开局')
assert.equal(rOut.reason, 'out-of-scope', '原因是 out-of-scope')
assert.equal(board(CWD_OK, SID_OUT), '', '隔离会话没有盘')
const rOutMove = await callRoute('/plugins/dsh-wzq/move', { session: SID_OUT, x: 7, y: 7 })
assert.equal(rOutMove.reason, 'out-of-scope', '隔离会话也不许落子')
// 正常会话不受影响
const rIn = await callRoute('/plugins/dsh-wzq/new', { session: 'sess-in-ok', vs: 'ai' })
assert.equal(rIn.ok, true, '范围内会话照常开局')

// 16) 默认配置（1.1.8）：聊天指令不触发、不限目录（连 cwd 都没有也能用）
const t2 = { sections: [], handlers: {}, routes: [] }
const ctx2 = {
  effect(fn) {
    fn()
  },
  systemPrompt: { section: (o) => t2.sections.push(o) },
  on: (e, fn) => (t2.handlers[e] ??= []).push(fn),
  tools: { register() {} },
  inject: (_n, cb) =>
    cb({
      effect(fn) {
        fn()
      },
      webServer: { register: (en) => (t2.routes.push(en), () => {}) },
    }),
}
apply(ctx2, {}) // 全默认：没有名单、没有 chatCommands
const S16 = { id: 'sess-default', cwd: '' }
const emit2 = (role, text) => {
  for (const fn of t2.handlers['session/event'] ?? []) {
    fn(S16, { type: 'message', data: { role, content: text } })
  }
}
const board2 = () => t2.sections.find((s) => s.name === 'wzq').text({ agent: { session: S16 } })
async function call2(path, body) {
  const entry = t2.routes.find((r) => r.path === path)
  assert.ok(entry, `route missing: ${path}`)
  const res = { code: 0, body: null }
  res.writeHead = (c) => (res.code = c)
  res.end = (s) => (res.body = JSON.parse(s))
  const req = {
    url: path,
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wzq-request': '1' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body || {}))
    },
  }
  await entry.handler(req, res)
  return res.body
}
emit2('user', '下五子棋')
assert.equal(board2(), '', '默认：聊天说「下五子棋」不再自动开局')
const r16 = await call2('/plugins/dsh-wzq/new', { session: S16.id })
assert.equal(r16.ok, true, '默认：空 cwd + 不限目录也能开局')
assert.ok(board2().includes('五子棋对局（进行中）'), '默认：面板开局后能注入棋盘')
emit2('user', 'H8')
assert.ok(board2().includes('最后一手：H8（X 黑）'), '默认：聊天里说坐标仍能落子')
emit2('user', '悔棋')
assert.ok(board2().includes('最后一手：H8（X 黑）'), '默认：聊天说「悔棋」不再生效（走面板按钮）')

console.log('\nALL PASS ✅')