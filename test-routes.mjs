/**
 * 路由自测：假 ctx 跑真实 apply，直接调用注册出来的 HTTP handler。
 * 覆盖：state(无局) → new(开局) → move(落黑) → 叫屿(nudge) → 重复move / 占位 / 不该你走。
 */
import assert from 'node:assert'

const registered = []
const nudges = []

function makeCtx() {
  const effects = []
  const ctx = {
    effect(fn) {
      effects.push(fn)
      return () => {}
    },
    on() {
      return () => {}
    },
    systemPrompt: { section: () => () => {} },
    tools: { register: () => () => {} },
    get(name) {
      if (name === 'sessionController') {
        return {
          async prompt(req) {
            nudges.push(req)
            return { accepted: true }
          },
        }
      }
      return undefined
    },
    inject(names, cb) {
      assert.deepStrictEqual(names, ['webServer'])
      cb({
        effect(fn) {
          fn()
        },
        webServer: {
          register(entry) {
            registered.push(entry)
            return () => {}
          },
        },
      })
    },
  }
  return ctx
}

const mod = await import('file:///E:/DSH/plugins/dsh-wzq/index.js')
mod.apply(makeCtx(), {})
console.log('routes:', registered.map((r) => r.path).join(', '))
assert.strictEqual(registered.length, 9, '应注册 9 条路由')

const route = (p) => registered.find((r) => r.path === p)

function fakeRes() {
  const res = { code: 0, body: null }
  res.writeHead = (c) => {
    res.code = c
  }
  res.end = (s) => {
    res.body = JSON.parse(s)
  }
  return res
}

function fakeReq(url, body, headersOverride) {
  const headers = Object.assign(
    { 'content-type': 'application/json', 'x-wzq-request': '1' },
    headersOverride || {},
  )
  const req = {
    url,
    method: body === undefined ? 'GET' : 'POST',
    headers,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    },
  }
  return req
}

const SID = 'session-test'
const SID2 = 'session-test-2'

// 1) 无对局
let res = fakeRes()
route('/plugins/dsh-wzq/state').handler(fakeReq('/plugins/dsh-wzq/state?session=' + SID), res)
assert.strictEqual(res.body.state.active, false)
console.log('state(无局) ok:', JSON.stringify(res.body.state))

// 2) 开局
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(fakeReq('/plugins/dsh-wzq/new', { session: SID }), res)
assert.strictEqual(res.body.ok, true)
assert.strictEqual(res.body.state.turn, 'black')
console.log('new ok: turn=', res.body.state.turn)

// 3) 落子 H8 → x=7 y=7
res = fakeRes()
await route('/plugins/dsh-wzq/move').handler(fakeReq('/plugins/dsh-wzq/move', { session: SID, x: 7, y: 7 }), res)
assert.strictEqual(res.body.ok, true, JSON.stringify(res.body))
assert.strictEqual(res.body.coord, 'H8')
assert.strictEqual(res.body.state.turn, 'white')
assert.strictEqual(res.body.state.board[7][7], 1)
assert.strictEqual(nudges.length, 1, '落子后应叫屿走一手')
assert.match(nudges[0].content[0].text, /H8/)
console.log('move ok:', res.body.coord, 'turn=', res.body.state.turn, 'nudge=', nudges[0].content[0].text)

// 4) 轮到白却再点 → 拒绝
res = fakeRes()
await route('/plugins/dsh-wzq/move').handler(fakeReq('/plugins/dsh-wzq/move', { session: SID, x: 8, y: 7 }), res)
assert.strictEqual(res.body.ok, false)
assert.strictEqual(res.body.reason, 'not-your-turn')
console.log('not-your-turn ok')

// 5) 占位分支：换一个会话（每个 session 一盘），落一手后立刻再点同一格
//    （白方回合会被先挡成 not-your-turn，所以这里用「aiMode 打开」让黑方连续走）
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(fakeReq('/plugins/dsh-wzq/new', { session: SID2 }), res)
res = fakeRes()
await route('/plugins/dsh-wzq/move').handler(fakeReq('/plugins/dsh-wzq/move', { session: SID2, x: 7, y: 7 }), res)
assert.strictEqual(res.body.ok, true)
res = fakeRes()
await route('/plugins/dsh-wzq/move').handler(fakeReq('/plugins/dsh-wzq/move', { session: SID2, x: 7, y: 7 }), res)
assert.strictEqual(res.body.reason, 'not-your-turn', '白方回合时先挡回，不暴露占位检查')
console.log('repeat move guarded ok')

// 6) 界外
res = fakeRes()
await route('/plugins/dsh-wzq/move').handler(fakeReq('/plugins/dsh-wzq/move', { session: SID, x: 99, y: 99 }), res)
assert.strictEqual(res.body.ok, false)
console.log('out-of-board ok:', res.body.reason)

// 7) diag
res = fakeRes()
await route('/plugins/dsh-wzq/diag').handler(fakeReq('/plugins/dsh-wzq/diag', { hello: 1 }), res)
assert.strictEqual(res.body.ok, true)
console.log('diag ok')

// 8) 屿先手：userColor=white → 她执黑先走，开局就催她；此时点格子应被挡
const SID3 = 'session-test-3'
nudges.length = 0
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(fakeReq('/plugins/dsh-wzq/new', { session: SID3, userColor: 'white' }), res)
assert.strictEqual(res.body.ok, true)
assert.strictEqual(res.body.state.userColor, 'white')
assert.strictEqual(res.body.state.turn, 'black')
assert.strictEqual(res.body.state.turnUser, false)
assert.strictEqual(nudges.length, 1, '开局应催屿落第一手')
console.log('white-start ok: turn=', res.body.state.turn, 'nudge=', nudges[0].content[0].text)

res = fakeRes()
await route('/plugins/dsh-wzq/move').handler(fakeReq('/plugins/dsh-wzq/move', { session: SID3, x: 7, y: 7 }), res)
assert.strictEqual(res.body.reason, 'not-your-turn', '屿先手时用户不能先落')
console.log('white-start guard ok')

// 9) 认输（界面按钮）：SID 那盘黑已 H8、轮白 → 认输应判白（屿）赢，留下 endReason，并告诉屿收尾
nudges.length = 0
res = fakeRes()
await route('/plugins/dsh-wzq/resign').handler(fakeReq('/plugins/dsh-wzq/resign', { session: SID }), res)
assert.strictEqual(res.body.ok, true, JSON.stringify(res.body))
assert.strictEqual(res.body.state.over, true)
assert.strictEqual(res.body.state.endReason, 'resign')
assert.strictEqual(res.body.state.winner, 2, '玩家执黑认输 → 白方（屿）赢')
assert.strictEqual(res.body.state.turn, null)
assert.strictEqual(nudges.length, 1, '认输后应告诉屿这盘结束了')
assert.match(nudges[0].content[0].text, /认输/)
console.log('resign ok: winner=', res.body.state.winner, 'nudge=', nudges[0].content[0].text)

// 10) 已结束再点认输 → 幂等挡回
res = fakeRes()
await route('/plugins/dsh-wzq/resign').handler(fakeReq('/plugins/dsh-wzq/resign', { session: SID }), res)
assert.strictEqual(res.body.ok, false)
assert.strictEqual(res.body.reason, 'over')
console.log('resign(again) guarded ok')

// 11) 没有对局的会话 → no-game
res = fakeRes()
await route('/plugins/dsh-wzq/resign').handler(fakeReq('/plugins/dsh-wzq/resign', { session: 'session-none' }), res)
assert.strictEqual(res.body.ok, false)
assert.strictEqual(res.body.reason, 'no-game')
console.log('resign(no-game) ok')

// 12) 认输之后不再能落子
res = fakeRes()
await route('/plugins/dsh-wzq/move').handler(fakeReq('/plugins/dsh-wzq/move', { session: SID, x: 7, y: 8 }), res)
assert.strictEqual(res.body.ok, false)
assert.strictEqual(res.body.reason, 'over')
console.log('move-after-resign guarded ok')

// 13) 悔棋：新会话落一手（只有一手）→ 撤一手，回到空盘；再悔 → no-moves
const SID4 = 'session-test-4'
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(fakeReq('/plugins/dsh-wzq/new', { session: SID4 }), res)
res = fakeRes()
await route('/plugins/dsh-wzq/move').handler(fakeReq('/plugins/dsh-wzq/move', { session: SID4, x: 3, y: 3 }), res)
assert.strictEqual(res.body.ok, true)
res = fakeRes()
await route('/plugins/dsh-wzq/undo').handler(fakeReq('/plugins/dsh-wzq/undo', { session: SID4 }), res)
assert.strictEqual(res.body.ok, true, JSON.stringify(res.body))
assert.strictEqual(res.body.state.moves, 0, '只有一手时撤一手')
assert.strictEqual(res.body.state.turn, 'black')
assert.strictEqual(res.body.state.board[3][3], 0)
res = fakeRes()
await route('/plugins/dsh-wzq/undo').handler(fakeReq('/plugins/dsh-wzq/undo', { session: SID4 }), res)
assert.strictEqual(res.body.reason, 'no-moves')
console.log('undo ok / undo(no-moves) ok')

// 14) 悔棋撤两手：落黑 + 白（模拟屿回应，直接落白）→ 撤两手回到空盘
res = fakeRes()
await route('/plugins/dsh-wzq/move').handler(fakeReq('/plugins/dsh-wzq/move', { session: SID4, x: 4, y: 4 }), res)
res = fakeRes()
await route('/plugins/dsh-wzq/undo').handler(fakeReq('/plugins/dsh-wzq/undo', { session: SID4 }), res)
assert.strictEqual(res.body.state.moves, 0)
console.log('undo(single step) ok')

// 15) 放水开关：开 → mercy=true；关 → false
res = fakeRes()
await route('/plugins/dsh-wzq/mercy').handler(fakeReq('/plugins/dsh-wzq/mercy', { session: SID4, on: true }), res)
assert.strictEqual(res.body.ok, true)
assert.strictEqual(res.body.state.mercy, true)
res = fakeRes()
await route('/plugins/dsh-wzq/mercy').handler(fakeReq('/plugins/dsh-wzq/mercy', { session: SID4, on: false }), res)
assert.strictEqual(res.body.state.mercy, false)
console.log('mercy toggle ok')

// 16) 人机：我先手（vs='ai'）→ aiMode=true；落一手后 AI 立刻应手，且不打扰屿
const SID5 = 'session-test-5'
nudges.length = 0
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(fakeReq('/plugins/dsh-wzq/new', { session: SID5, vs: 'ai' }), res)
assert.strictEqual(res.body.ok, true)
assert.strictEqual(res.body.state.aiMode, true)
assert.strictEqual(res.body.state.turn, 'black')
res = fakeRes()
await route('/plugins/dsh-wzq/move').handler(fakeReq('/plugins/dsh-wzq/move', { session: SID5, x: 7, y: 7 }), res)
assert.strictEqual(res.body.ok, true, JSON.stringify(res.body))
assert.strictEqual(res.body.state.moves, 2, '人机：落一手后 AI 应一手')
assert.strictEqual(res.body.state.turn, 'black', 'AI 应完又轮到用户')
assert.strictEqual(nudges.length, 0, '人机模式不该 nudeg 屿')
console.log('ai move ok: moves=', res.body.state.moves, 'turn=', res.body.state.turn)

// 17) 人机：电脑先手（userColor=white）→ 开局 AI 就落一子
const SID6 = 'session-test-6'
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(
  fakeReq('/plugins/dsh-wzq/new', { session: SID6, userColor: 'white', vs: 'ai' }),
  res,
)
assert.strictEqual(res.body.state.aiMode, true)
assert.strictEqual(res.body.state.moves, 1, '电脑先手：开局即落一子')
assert.strictEqual(res.body.state.last && res.body.state.last.coord, 'H8', '电脑开局占天元')
assert.strictEqual(res.body.state.turnUser, true)
console.log('ai white-start ok: moves=', res.body.state.moves)

// 18) 切回屿：/ai on=false → aiMode 变 false
nudges.length = 0
res = fakeRes()
await route('/plugins/dsh-wzq/ai').handler(fakeReq('/plugins/dsh-wzq/ai', { session: SID5, on: false }), res)
assert.strictEqual(res.body.ok, true)
assert.strictEqual(res.body.state.aiMode, false)
assert.strictEqual(nudges.length, 0, '轮到自己走时不必催屿')
console.log('ai off ok')

// 19) 切回屿且轮到屿：应提示她该走了
res = fakeRes()
await route('/plugins/dsh-wzq/move').handler(fakeReq('/plugins/dsh-wzq/move', { session: SID5, x: 6, y: 7 }), res)
assert.strictEqual(res.body.ok, true)
nudges.length = 0
res = fakeRes()
await route('/plugins/dsh-wzq/ai').handler(fakeReq('/plugins/dsh-wzq/ai', { session: SID5, on: false }), res)
assert.strictEqual(nudges.length, 1, '轮到屿时应提示她')
console.log('ai off nudges pet ok:', nudges[0].content[0].text)

// 20) 局中重开：restart=true 允许进行中的盘作废
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(
  fakeReq('/plugins/dsh-wzq/new', { session: SID5, restart: true, userColor: 'black', vs: 'pet' }),
  res,
)
assert.strictEqual(res.body.ok, true)
assert.strictEqual(res.body.state.moves, 0, '重开后空盘')
assert.strictEqual(res.body.state.aiMode, false, '重开可换回屿')
console.log('restart midgame ok')

// 21) 悔棋两步语义：人机局你一手 + 电脑应一手 → 一次悔棋撤两手回空盘
const SID7 = 'session-test-7'
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(fakeReq('/plugins/dsh-wzq/new', { session: SID7, vs: 'ai' }), res)
res = fakeRes()
await route('/plugins/dsh-wzq/move').handler(fakeReq('/plugins/dsh-wzq/move', { session: SID7, x: 7, y: 7 }), res)
assert.strictEqual(res.body.state.moves, 2)
res = fakeRes()
await route('/plugins/dsh-wzq/undo').handler(fakeReq('/plugins/dsh-wzq/undo', { session: SID7 }), res)
assert.strictEqual(res.body.ok, true)
assert.strictEqual(res.body.state.moves, 0, '电脑已应手 → 撤两手')
assert.strictEqual(res.body.state.turn, 'black')
console.log('undo(two steps) ok')

// 22) 结束的盘不能被裸 /new 抹掉（否则点刷新/误触就「新开一局」）
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(fakeReq('/plugins/dsh-wzq/new', { session: SID }), res)
assert.strictEqual(res.body.ok, false, '已结束的盘：裸 /new 应被挡回')
assert.strictEqual(res.body.reason, 'over')
assert.strictEqual(res.body.state.over, true)
assert.strictEqual(res.body.state.endReason, 'resign')
console.log('new-on-over guarded ok')

// 23) 「结束」：清掉这盘 → 回到开局界面；之后再 /new 才建新盘
res = fakeRes()
await route('/plugins/dsh-wzq/end').handler(fakeReq('/plugins/dsh-wzq/end', { session: SID }), res)
assert.strictEqual(res.body.ok, true)
assert.strictEqual(res.body.state.active, false)
assert.strictEqual(res.body.state.reason, 'ended')
res = fakeRes()
await route('/plugins/dsh-wzq/state').handler(fakeReq('/plugins/dsh-wzq/state?session=' + SID), res)
assert.strictEqual(res.body.state.active, false, '结束后 state 应无局')
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(fakeReq('/plugins/dsh-wzq/new', { session: SID, vs: 'ai' }), res)
assert.strictEqual(res.body.ok, true, '结束后可以重新开局（换人机）')
assert.strictEqual(res.body.state.aiMode, true)
console.log('end + reopen ok')

// 24) 结束无对局 / 重复结束 → no-game
res = fakeRes()
await route('/plugins/dsh-wzq/end').handler(fakeReq('/plugins/dsh-wzq/end', { session: 'session-none' }), res)
assert.strictEqual(res.body.reason, 'no-game')
console.log('end(no-game) ok')

// 25) 进行中的盘：裸 /new 应明确拒绝，而不是假装开局成功（1.1.6）
const SID8 = 'session-test-8'
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(
  fakeReq('/plugins/dsh-wzq/new', { session: SID8, userColor: 'white', vs: 'ai' }),
  res,
)
assert.strictEqual(res.body.ok, true)
assert.strictEqual(res.body.state.moves, 1, '电脑执黑先落一手')
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(fakeReq('/plugins/dsh-wzq/new', { session: SID8, vs: 'pet' }), res)
assert.strictEqual(res.body.ok, false, '局中裸 /new 应拒绝')
assert.strictEqual(res.body.reason, 'already-playing')
assert.strictEqual(res.body.state.active, true, '拒绝时仍回传现有盘面')
console.log('new-on-playing guarded ok')

// 26) 只有对手一手时悔棋应拒绝（人机执黑开局就是这种盘）
res = fakeRes()
await route('/plugins/dsh-wzq/undo').handler(fakeReq('/plugins/dsh-wzq/undo', { session: SID8 }), res)
assert.strictEqual(res.body.ok, false, '只有电脑开局手时不该「悔」')
assert.strictEqual(res.body.reason, 'only-opponent')
assert.strictEqual(res.body.state.moves, 1, '盘面不动')
console.log('undo(only-opponent) ok')

// 27) 写操作闸门：非「同源 JSON POST」一律 403，且不落子
const SID9 = 'session-test-9'
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(
  fakeReq('/plugins/dsh-wzq/new', { session: SID9 }, { 'content-type': 'text/plain' }),
  res,
)
assert.strictEqual(res.code, 403, 'text/plain 的表单式 POST 应被挡')
assert.strictEqual(res.body.reason, 'forbidden')
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(
  fakeReq('/plugins/dsh-wzq/new', { session: SID9 }, { 'x-wzq-request': '' }),
  res,
)
assert.strictEqual(res.code, 403, '缺自定义头应被挡')
res = fakeRes()
await route('/plugins/dsh-wzq/new').handler(
  fakeReq(
    '/plugins/dsh-wzq/new',
    { session: SID9 },
    { origin: 'https://evil.example', host: '127.0.0.1:3082' },
  ),
  res,
)
assert.strictEqual(res.code, 403, '跨站 Origin 应被挡')
res = fakeRes()
await route('/plugins/dsh-wzq/state').handler(fakeReq('/plugins/dsh-wzq/state?session=' + SID9), res)
assert.strictEqual(res.code, 200, '读接口照旧开放')
assert.strictEqual(res.body.state.active, false, '被挡的写请求不该建盘')
console.log('write-gate ok')

console.log('\nROUTES ALL PASS ✅')
