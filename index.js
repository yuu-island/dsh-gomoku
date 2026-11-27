/**
 * dsh-wzq —— 对话里下五子棋：插件当裁判，会话里的 AI 人格当棋手。
 *
 * 设计（和玩家敲定的）：
 *   · 插件只干三件事：存棋盘、校验落子、判胜负。
 *   · 对局就在「会话里的 AI」原来的会话里，不开新对话、不另调模型实例。
 *     它自己看注入进来的棋盘，自己算一手，在回复里写「我落 H8」。
 *   · 放水走「自然放水」：玩家说「让让我」→ 插件只把这句话翻成一行提示注入给它，
 *     走不走弱棋由它自己决定，插件不拦关键词。
 *   · 内置代码 AI 只做备胎：玩家说「切 AI」才由启发式接管 AI 那一方。
 *   · 先手可选：玩家执黑（默认）或执白；黑先。由标题栏棋盘面板里的两个按钮决定。
 *
 * 实现要点：
 *   · session/event 收消息（坐标、悔棋、认输、放水、切 AI），按 g.userColor 判断谁执什么色。
 *   · systemPrompt.section 每轮注入棋盘与「该谁走」；改状态不用重启。
 *   · 标题栏按钮 + 双击落子走宿主 HTTP 路由（/plugins/dsh-wzq/*），落子仍走 tryPlace 校验。
 *   · 全部软失败：任何异常都不许影响正常对话。
 *   · 隔离：默认不限（任何会话都能下棋）；想只在某目录下生效，在 cordis.patch.yml 里配
 *     injectUnder / excludeUnder（前缀匹配，Windows 忽略大小写）。
 *   · 注入文本把 {{ 换成 { { （否则会被提示词扫成变量引用）。
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'wzq'
export const inject = ['systemPrompt', 'tools']
// b 层闸门（可选）：只有本机装了 dsh-fish-house、或显式设了 WZQ_GUARD_URL 才加载。
// 干净安装上没有这个兄弟插件 —— 那就静默跳过，不写日志、不报错，插件照样能用。
const GUARD_URL = process.env.WZQ_GUARD_URL || 'file:///E:/DSH/plugins/dsh-fish-house/lib/guard.mjs'
const GUARD_STATE = process.env.FISH_HOUSE_STATE || 'E:/DSH/plugins/dsh-fish-house/state'
let guardPromise, guardLogged = false
function guardPresent() {
  if (process.env.WZQ_GUARD_URL) return true
  try {
    return existsSync(fileURLToPath(GUARD_URL))
  } catch {
    return false
  }
}
function guard() {
  guardPromise ??= (async () => {
    if (!guardPresent()) return null
    try {
      const m = await import(GUARD_URL)
      return typeof m.makeGuard === 'function' ? m.makeGuard() : null
    } catch (error) {
      if (!guardLogged) {
        guardLogged = true
        try {
          mkdirSync(GUARD_STATE, { recursive: true })
          appendFileSync(GUARD_STATE + '/guard-errors.jsonl', JSON.stringify({ at: new Date().toISOString(), plugin: 'wzq', guard: GUARD_URL, error: String(error && error.message ? error.message : error).slice(0, 300) }) + '\n')
        } catch { /* 日志失败不影响工具 */ }
      }
      return null
    }
  })()
  return guardPromise
}

const SIZE = 15
const EMPTY = 0
const BLACK = 1
const WHITE = 2
const DRAW = 3
const COL_LABELS = 'ABCDEFGHIJKLMNO'
const DIRS = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
]

const DEFAULT_ORDER = 118
/** 默认不限位置（injectUnder 为空 = 所有会话都能下棋）；想隔离就在 cordis.patch.yml 里配 injectUnder 白名单 */
const DEFAULT_INJECT_UNDER = []
const DEFAULT_EXCLUDE_UNDER = []
/** 诊断日志：可用 WZQ_DIAG_FILE 指定；没指定、或目录不存在，就退回系统临时目录，不报错 */
const DIAG_FILE =
  process.env.WZQ_DIAG_FILE ||
  (existsSync('E:/DSH/work/tmp')
    ? 'E:\\DSH\\work\\tmp\\wzq-diag.log'
    : join(tmpdir(), 'dsh-wzq-diag.log'))

/** 路径统一为正向斜杠 + 结尾斜杠，供前缀比较；Windows 下忽略大小写 */
const IS_WINDOWS = process.platform === 'win32'
function normPath(p) {
  const s = String(p ?? '').replace(/\\/g, '/')
  const t = s.endsWith('/') ? s : `${s}/`
  return IS_WINDOWS ? t.toLowerCase() : t
}

function inBoard(x, y) {
  return x >= 0 && x < SIZE && y >= 0 && y < SIZE
}

function coord(x, y) {
  return `${COL_LABELS[x]}${y + 1}`
}

/** 消息 content 可能是字符串、段落数组，或对象 */
function flatten(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text
          if (part.type === 'image') return '[图]'
        }
        return ''
      })
      .filter(Boolean)
      .join(' ')
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text
  return ''
}

/** 去掉 markdown 装饰：**H8**、`H8`、~~H8~~、「H8」都该按 H8 处理。
 *  AI 回复里坐标常被自己加了加粗，带 ** 时正则认不出来 —— 先剥掉再解析。 */
function demark(s) {
  return String(s ?? '')
    .replace(/[*`~]/g, '')
    .replace(/[「」『』【】〔〕“”‘’"']/g, '')
}

/** 解析「列字母 + 行号」；失败返回 null */
function parseCoordFrom(m) {
  const colLetter = String(m[1] ?? '').toUpperCase()
  const idx = COL_LABELS.indexOf(colLetter)
  const rowNum = Number(m[2])
  if (idx < 0 || !Number.isSafeInteger(rowNum) || rowNum < 1 || rowNum > SIZE) return null
  return { x: idx, y: rowNum - 1 }
}

/** 玩家的消息：整条就是坐标，或「落 H8 / 下到 H8」这种以坐标收尾的指令 */
function parseUserCoord(text) {
  const t = demark(text).trim()
  let m = t.match(/^([A-Oa-o])\s*[- :：]?\s*(1[0-5]|[1-9])\s*[。.!！]?$/)
  if (m) return parseCoordFrom(m)
  // 必须落在句尾：像「如果下 H8 会被堵吗」这种讨论不该被当成落子
  m = t.match(
    /(?:我)?\s*(?:落|下到|放到|走到|下|走)\s*([A-Oa-o])\s*[- :：]?\s*(1[0-5]|[1-9])\s*(?:吧|了)?\s*[。.!！]?$/,
  )
  if (m) return parseCoordFrom(m)
  return null
}

/** 对方（assistant）的回复里认出它实际落子：只认第一人称「我落 H8」或整条就是坐标 */
function parseAssistantCoord(text) {
  const t = demark(text).trim()
  /** 假设句不算落子：坐标前后挨着「如果 / 的话 / 要是 / 就…」这类词就跳过 */
  const conditional = (m) => {
    const before = t.slice(Math.max(0, m.index - 10), m.index)
    const after = t.slice(m.index + m[0].length, m.index + m[0].length + 10)
    return /如果|假如|假设|要是|若是|万一|的话|不然|就会|就输|那你|你堵/.test(before + after)
  }
  let m = t.match(/我\s*(?:落|下|走|下在|放在)\s*([A-Oa-o])\s*[- :：]?\s*(1[0-5]|[1-9])/)
  if (m && !conditional(m)) return parseCoordFrom(m)
  if (m) return null
  m = t.match(/^\s*([A-Oa-o])\s*[- :：]?\s*(1[0-5]|[1-9])\s*[。.!！]?\s*$/)
  if (m) return parseCoordFrom(m)
  return null
}

function isStartCommand(text) {
  const t = String(text ?? '')
  return (
    /下五子棋|来.{0,4}五子棋|陪我下.{0,6}棋|开始下棋|五子棋开局|五子棋开始|开一局五子/.test(t) ||
    /^\/wzq\b/i.test(t.trim())
  )
}

function isRestart(text) {
  // 只认明确指向棋局的说法；裸「重新开始」会误伤「重新开始整理文件」这类普通话
  return /重开|再来一局|再来盘|再开一局|重新下一局|重新开一局|新开一局/.test(String(text ?? ''))
}

function isResign(text) {
  return /认输|我输了|不下了|投降/.test(String(text ?? ''))
}

function isUndo(text) {
  // 不认裸「撤回」：聊天里「撤回刚才那句话」不是悔棋
  return /悔棋|退一步|撤销上一步|收回上一手|撤回上一手|撤回那手|撤回这手/.test(String(text ?? ''))
}

function isMercy(text) {
  return /放水|让让我|让一步|手下留情|别赢我|放我一马|温柔点|对我好点/.test(String(text ?? ''))
}

function isNoMercy(text) {
  return /不用放水|别放水|认真下|全力下/.test(String(text ?? ''))
}

function isAiSwitch(text) {
  return /切\s*AI|用\s*AI\s*下|让\s*AI\s*下|你自己下|你来下/.test(String(text ?? ''))
}

/** 从「人机」切回会话里的 AI 人格（对应界面的「切回 AI」按钮）
 *  正则里保留旧的「屿」说法，只为兼容老用户的历史话术，与具体人格无关。 */
function isAiOff(text) {
  return /切回|让\s*屿\s*下|屿\s*来下|不要\s*AI|不用\s*AI|关掉\s*AI/.test(String(text ?? ''))
}

function shapeScore(cnt, open) {
  if (cnt >= 5) return 1000000
  if (cnt === 4) return open >= 2 ? 100000 : open === 1 ? 30000 : 0
  if (cnt === 3) return open >= 2 ? 9000 : open === 1 ? 1500 : 0
  if (cnt === 2) return open >= 2 ? 700 : open === 1 ? 120 : 0
  return open >= 2 ? 60 : 10
}

/** 假设 (x,y) 落 p，四方向综合评分 */
function lineScore(board, x, y, p) {
  let total = 0
  for (const [dx, dy] of DIRS) {
    let cnt = 1
    let openEnds = 0
    let nx = x + dx
    let ny = y + dy
    let run = 0
    while (inBoard(nx, ny) && board[ny][nx] === p) {
      run += 1
      nx += dx
      ny += dy
    }
    if (inBoard(nx, ny) && board[ny][nx] === EMPTY) openEnds += 1
    cnt += run
    nx = x - dx
    ny = y - dy
    run = 0
    while (inBoard(nx, ny) && board[ny][nx] === p) {
      run += 1
      nx -= dx
      ny -= dy
    }
    if (inBoard(nx, ny) && board[ny][nx] === EMPTY) openEnds += 1
    cnt += run
    total += shapeScore(cnt, openEnds)
  }
  return total
}

function nearBonus(board, x, y) {
  let n = 0
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (dx === 0 && dy === 0) continue
      const nx = x + dx
      const ny = y + dy
      if (inBoard(nx, ny) && board[ny][nx] !== EMPTY) n += 1
    }
  }
  return n * 15
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return

  const order = Number.isFinite(config.order) ? config.order : DEFAULT_ORDER
  const injectUnder = (Array.isArray(config.injectUnder) && config.injectUnder.length > 0
    ? config.injectUnder
    : DEFAULT_INJECT_UNDER
  ).map(normPath)
  const excludeUnder = (Array.isArray(config.excludeUnder) && config.excludeUnder.length > 0
    ? config.excludeUnder
    : DEFAULT_EXCLUDE_UNDER
  ).map(normPath)

  /** 聊天里的「下五子棋 / 悔棋 / 认输 / 重开」这类指令默认关闭：
   *  开局和操作一律点面板按钮（按钮背后就是同一批路由），聊天只用来落子。
   *  想要老行为（说「下五子棋」就开局）：config.chatCommands = true。 */
  const chatCommands = config.chatCommands === true

  /** sessionId -> game */
  const games = new Map()

  /** sessionId -> 是否在下棋范围内（只在收到过消息时才知道 cwd）。
   *  用途：挡住「面板能开局、助手落不了子」的错位 —— 被 excludeUnder 排除的会话直接不许开局。 */
  const scopeBySid = new Map()

  /** 会话隔离判定（与 fish 系列同一套逻辑）：
   *  先排除、再白名单；两个列表都为空时不做隔离（所有会话都能用，也不要求 cwd）。
   *  配了名单却拿不到 cwd → 一律不工作；任何异常都返回 false。
   */
  function allow(context) {
    try {
      // 未配置任何名单 = 不限位置：发布给别人时是最省事、也最不会误伤的模式
      if (injectUnder.length === 0 && excludeUnder.length === 0) return true
      const s = context?.agent?.session
      const cwd = String(s?.cwd ?? s?.header?.cwd ?? '')
      if (!cwd) return false
      const dir = normPath(cwd)
      if (excludeUnder.some((p) => dir.startsWith(p))) return false
      if (injectUnder.length === 0) return true
      return injectUnder.some((p) => dir.startsWith(p))
    } catch {
      return false
    }
  }

  function newGame(userColor = BLACK, aiMode = false) {
    return {
      board: Array.from({ length: SIZE }, () => Array.from({ length: SIZE }, () => EMPTY)),
      moves: [], // [{ x, y, p }]
      over: false,
      winner: 0, // 0=未分 1=黑 2=白 3=和
      mercy: false, // 玩家求过放水
      aiMode: !!aiMode, // AI 那一方由代码 AI 接管（人机模式）
      endReason: '', // '' | 'resign'（认输结束，区别于五连）
      userColor: userColor === WHITE ? WHITE : BLACK,
    }
  }

  function lastMove(g) {
    return g.moves.length > 0 ? g.moves[g.moves.length - 1] : null
  }

  function otherColor(c) {
    return c === BLACK ? WHITE : BLACK
  }

  function userColorOf(g) {
    return g.userColor === WHITE ? WHITE : BLACK
  }

  /** 该谁走了（空盘永远是黑先） */
  function turnColor(g) {
    const last = lastMove(g)
    return last ? otherColor(last.p) : BLACK
  }

  function isUserTurn(g) {
    return turnColor(g) === userColorOf(g)
  }

  function isBotTurn(g) {
    return turnColor(g) !== userColorOf(g)
  }

  function checkWin(board, x, y, p) {
    for (const [dx, dy] of DIRS) {
      let cnt = 1
      for (const sign of [1, -1]) {
        let nx = x + dx * sign
        let ny = y + dy * sign
        while (inBoard(nx, ny) && board[ny][nx] === p) {
          cnt += 1
          nx += dx * sign
          ny += dy * sign
        }
      }
      if (cnt >= 5) return true
    }
    return false
  }

  /** 落子：合法就落，返回是否成功；不合法静默忽略（聊天里说错坐标不报错） */
  function tryPlace(g, x, y, p) {
    if (g.over) return false
    if (!inBoard(x, y)) return false
    if (g.board[y][x] !== EMPTY) return false
    g.board[y][x] = p
    g.moves.push({ x, y, p })
    if (checkWin(g.board, x, y, p)) {
      g.over = true
      g.winner = p
    } else if (g.moves.length >= SIZE * SIZE) {
      g.over = true
      g.winner = DRAW
    }
    return true
  }

  function undo(g) {
    if (g.moves.length === 0) return false
    // 一直撤到「又轮到你」：对方还没回应就只撤你这一手；对方回应了就连它的一起撤
    let popped = 0
    do {
      const mv = g.moves.pop()
      g.board[mv.y][mv.x] = EMPTY
      popped += 1
    } while (g.moves.length > 0 && turnColor(g) !== userColorOf(g))
    g.over = false
    g.winner = 0
    g.endReason = ''
    return popped > 0
  }

  /** 悔棋后若落在「对方该走」的局面（撤成空盘），把对方叫起来，别让盘卡住 */
  function resumeAfterUndo(sid, g) {
    if (g.over || !isBotTurn(g)) return
    if (g.aiMode) aiStep(g)
    else void nudge(sid, '棋盘退回空盘了，你先手（执黑），落第一手吧')
  }

  /** 离天元（7,7）有多远：分数相同时优先走中间，别在角落开局 */
  function centerGap(x, y) {
    return Math.max(Math.abs(x - 7), Math.abs(y - 7))
  }

  function aiChoose(g, mercy, me, opp) {
    const board = g.board
    // 空盘一律先占天元（否则贪心会在 A1 角落开局）
    if (g.moves.length === 0) return { x: 7, y: 7 }
    let best = null
    let bestScore = Infinity
    let bestAttack = -1
    let fallback = null // 放水时被跳过的点里也要留一个，免得整盘无处可落
    for (let y = 0; y < SIZE; y += 1) {
      for (let x = 0; x < SIZE; x += 1) {
        if (board[y][x] !== EMPTY) continue
        if (!fallback) fallback = { x, y }
        const atk = lineScore(board, x, y, me)
        const def = lineScore(board, x, y, opp)
        if (mercy) {
          // 放水：不直接赢、不堵死，挑最不痛不痒的位置
          if (atk >= 1000000 || def >= 1000000) continue
          const soft = atk * 0.3 + def * 0.4 + nearBonus(board, x, y) * 0.5
          if (soft < bestScore) {
            bestScore = soft
            best = { x, y }
          }
        } else {
          const score = atk + def * 1.25 + nearBonus(board, x, y)
          const better =
            best === null ||
            score > bestAttack ||
            (score === bestAttack && centerGap(x, y) < centerGap(best.x, best.y))
          if (better) {
            bestAttack = score
            best = { x, y }
          }
        }
      }
    }
    return best || fallback
  }

  function aiStep(g) {
    if (g.over || !isBotTurn(g)) return false
    const me = otherColor(userColorOf(g))
    const mv = aiChoose(g, g.mercy, me, userColorOf(g))
    if (!mv) return false
    return tryPlace(g, mv.x, mv.y, me)
  }

  function renderBoard(g) {
    const head = `    ${COL_LABELS.split('').join(' ')}`
    const lines = [head]
    for (let y = 0; y < SIZE; y += 1) {
      const cells = []
      for (let x = 0; x < SIZE; x += 1) {
        const v = g.board[y][x]
        cells.push(v === EMPTY ? '.' : v === BLACK ? 'X' : 'O')
      }
      lines.push(`${String(y + 1).padStart(2, ' ')}  ${cells.join(' ')}`)
    }
    return lines.join('\n')
  }

  /**
   * 给客户端卡片用的盘面快照（纯 JSON）。
   * 客户端那一半（client.js）把这个对象画成真正的棋盘卡片。
   */
  function boardState(g) {
    const last = lastMove(g)
    const uc = userColorOf(g)
    return {
      active: true,
      size: SIZE,
      board: g.board.map((row) => row.slice()),
      last: last ? { x: last.x, y: last.y, coord: coord(last.x, last.y), p: last.p } : null,
      turn: g.over ? null : turnColor(g) === BLACK ? 'black' : 'white',
      userColor: uc === BLACK ? 'black' : 'white',
      turnUser: !g.over && isUserTurn(g),
      over: g.over,
      winner: g.winner,
      endReason: g.endReason || '',
      moves: g.moves.length,
      mercy: g.mercy,
      aiMode: g.aiMode,
    }
  }

  function renderSection(g) {
    const board = renderBoard(g)
    const last = lastMove(g)
    const lastText = last ? `${coord(last.x, last.y)}（${last.p === BLACK ? 'X 黑' : 'O 白'}）` : '无（空盘）'
    const uc = userColorOf(g)
    const bc = otherColor(uc)
    const colorName = (c) => (c === BLACK ? '黑' : '白')
    const who = (c) => (c === uc ? '玩家' : 'AI')

    if (g.over) {
      const result =
        g.winner === DRAW
          ? '棋盘下满，平局'
          : g.endReason === 'resign'
            ? `${who(g.winner)}赢了（对方认输）`
            : `${who(g.winner)} 执${colorName(g.winner)}五连，赢了这一局`
      return (
        `## 五子棋对局（已结束）\n\n` +
        '```\n' +
        `${board}\n` +
        '```\n\n' +
        `X = 黑，O = 白（玩家执${colorName(uc)}，AI 执${colorName(bc)}）\n` +
        `最后一手：${lastText}\n` +
        `结果：${result}。\n\n` +
        '跟玩家说一声结果，并调用 `wzq_board` 把终局盘面贴给对方看；想再来就等对方发「重开」。'
      )
    }

    const next = turnColor(g)
    const lines = [
      `## 五子棋对局（进行中）`,
      '',
      '```',
      board,
      '```',
      '',
      `X = 黑，O = 白（玩家执${colorName(uc)}，${g.aiMode ? '电脑（内置 AI）' : 'AI'}执${colorName(bc)}${g.aiMode ? '——这一局是玩家跟电脑下，不需要 AI 动手' : ''}）`,
      `最后一手：${lastText}`,
      `现在该 ${next === uc ? '⚫ 玩家' : g.aiMode ? '⚪ 电脑' : '⚪ AI'}（${colorName(next)}）落子。`,
      '',
      '坐标 = 列字母 A–O + 行号 1–15，例如 H8。',
    ]

    if (next !== uc && !g.aiMode) {
      lines.push(
        '轮到你走：直接在回复里写「我落 H8」这种就行，插件会校验并落子；' +
          '落完调用 `wzq_board` 工具把棋盘卡片贴给玩家看（对方那边看到的是真棋盘，比粘文本清楚），再说一句你落了哪。',
      )
    } else if (next === uc) {
      lines.push(
        '轮到玩家走：调用 `wzq_board` 工具把棋盘卡片贴给对方，再提醒对方落子。' +
          '对方也可以点标题栏的 ♟ 五子棋，在棋盘上双击落子。',
      )
    }

    if (g.mercy && !g.aiMode) {
      lines.push(
        '',
        '💧 玩家刚求了放水（对方说过「让让我」这类话）。' +
          (next !== uc
            ? '这手你可以走一步明显弱一点的位置（比如远离战场的地方），也可以照常下——走不走烂棋决定权在你。'
            : '等对方落完这一手，你下一手可以故意走弱一点（比如找远离战场的地方）；也可以照常下——决定权在你。'),
      )
    }

    return lines.join('\n')
  }

  function handle(sid, role, text) {
    const g = games.get(sid)

    // 聊天里的「下五子棋 / 悔棋 / 认输 / 重开」这类指令默认不再生效：
    // 一律走面板按钮（按钮背后就是同一批路由），避免「重新开始整理文件」被误当成开局。
    // 想要老行为：配置 chatCommands: true。
    if (chatCommands) {
      if (!g || g.over) {
        if (role === 'user' && isStartCommand(text)) {
          games.set(sid, newGame())
          return
        }
        if (role === 'user' && g && g.over && isRestart(text)) {
          // 重开保持原来的人机/人格模式与先后手，别悄悄切回人格
          games.set(sid, newGame(userColorOf(g), g.aiMode))
        }
        return
      }

      if (role === 'user') {
        if (isRestart(text)) {
          games.set(sid, newGame(userColorOf(g), g.aiMode))
          return
        }
        if (isResign(text)) {
          g.over = true
          g.winner = otherColor(userColorOf(g))
          g.endReason = 'resign'
          return
        }
        if (isUndo(text)) {
          // 跟路由同一套规矩：盘上只有对手一手时，「悔」了也只会让它原样再下一手
          const only = g.moves.length === 1 ? g.moves[0] : null
          if (only && only.p !== userColorOf(g)) return
          if (undo(g)) resumeAfterUndo(sid, g)
          return
        }
        if (isAiSwitch(text)) {
          g.aiMode = true
          aiStep(g)
          return
        }
        if (isAiOff(text)) {
          g.aiMode = false
          if (!g.over && isBotTurn(g)) {
            nudge(sid, `切回你了，棋盘上该你走（${turnColor(g) === BLACK ? '黑' : '白'}）。`)
          }
          return
        }
        if (isNoMercy(text)) {
          g.mercy = false
          return
        }
        if (isMercy(text)) {
          g.mercy = true
          return
        }
      }
    }

    if (!g || g.over) return

    if (role === 'user') {
      const c = parseUserCoord(text)
      if (c) {
        if (!isUserTurn(g)) return // 没轮到玩家
        tryPlace(g, c.x, c.y, userColorOf(g))
        if (g.aiMode) aiStep(g)
      }
      return
    }

    // 对方（assistant，会话里的 AI 人格）：AI 只能在回复里落子，这条必须保留
    if (g.aiMode) return // 代码 AI 接管时不解析它说的话
    const c = parseAssistantCoord(text)
    if (!c) return
    if (!isBotTurn(g)) return // 没轮到它
    tryPlace(g, c.x, c.y, otherColor(userColorOf(g)))
  }


  // ── 收消息 ──
  try {
    ctx.on('session/event', (session, event) => {
      try {
        if (!session || !event) return
        const sid = typeof session.id === 'string' ? session.id : ''
        if (sid === '') return
        // 先把「这个会话在不在服务范围」记下来，再决定要不要处理
        const inScope = allow({ agent: { session } })
        scopeBySid.set(sid, inScope)
        if (!inScope) return
        const type = String(event.type ?? event.kind ?? '')
        if (!/message/i.test(type)) return
        const data = event.data && typeof event.data === 'object' ? event.data : {}
        const role = String(data.role ?? event.role ?? data.message?.role ?? '')
        if (role !== 'user' && role !== 'assistant') return
        const text = flatten(
          data.content ?? data.text ?? data.message?.content ?? event.content ?? event.text,
        )
        if (text.trim() === '') return
        handle(sid, role, text)
      } catch {
        /* 软失败：不许影响正常对话 */
      }
    })
  } catch {
    /* 监听失败就退化成只有注入、不能落子 —— 也不报错 */
  }

  // ── 每轮注入棋盘 ──
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: 'wzq',
        order,
        text: (context) => {
          try {
            if (!allow(context)) return ''
            const session = context?.agent?.session
            const sid = typeof session?.id === 'string' ? session.id : ''
            if (sid === '') return ''
            const g = games.get(sid)
            if (!g) return ''
            // AI 接管 AI 那一方：轮到她就走一手（此刻落子，下一句回复就有新盘）
            if (g.aiMode && !g.over && isBotTurn(g)) aiStep(g)
            return renderSection(g).replaceAll('{{', '{ {')
          } catch {
            return ''
          }
        },
      }),
    'wzq: inject the gomoku board and whose turn it is',
  )

  // ── 棋盘卡片工具：把盘面交给前端画成真棋盘（client.js 接管渲染） ──
  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'wzq_board',
        description:
          '五子棋裁判插件：把当前这盘棋的盘面交给界面，在对话里画成一张可视化棋盘卡片' +
          '（15×15 网格、黑白棋子、最后一手带红圈）。' +
          '只在五子棋对局里用：开局贴一次，之后每手落子后调用一次，让玩家看到真棋盘。' +
          '没有对局时调用会显示「这盘还没开始」。无参数。' +
          '结果是给界面用的 JSON，不要解析、不要念给玩家。',
        parameters: {},
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
        },
        async execute(_args, exec) {
          const g = await guard()
          if (g) g.assertOpen('wzq_board')
          try {
            const session = exec?.agent?.session
            const sid = typeof session?.id === 'string' ? session.id : ''

            // 盘已经存在 → 这个会话本就通过了隔离判定；拿不到 session 时只在唯一一盘时兜底
            let g = sid !== '' ? games.get(sid) : undefined
            if (!g && sid === '' && games.size === 1) {
              for (const [, only] of games) g = only
            }
            if (!g) return JSON.stringify({ active: false, reason: sid === '' ? 'no-session' : 'no-game' })

            if (g.aiMode && !g.over && isBotTurn(g)) aiStep(g)
            return JSON.stringify(boardState(g))
          } catch {
            return JSON.stringify({ active: false, reason: 'error' })
          }
        },
      }),
    'wzq: hand the board to the client card',
  )

  // ── 标题栏按钮 / 点棋盘落子 用的 HTTP 路由 ────────────────────────────
  // 为什么不走客户端 remote：第三方客户端包拿不到 session remote，宿主这边才是稳的。
  // 客户端（client.js）只做「显示 + 点击」，落子与校验都在这里，盘面不会乱。

  function sendJson(res, code, body) {
    try {
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(body))
    } catch {
      /* 连接已断就算了 */
    }
  }

  async function readBody(req) {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      return raw === '' ? {} : JSON.parse(raw)
    } catch {
      return {}
    }
  }

  /**
   * 写操作的防线：只收「同源页面发的 JSON POST」。
   * 浏览器跨站发不了自定义头（会先触发预检，而这里不回 CORS 头），
   * 所以别的网站想借用户的浏览器偷点棋盘是过不来的；本机进程仍能调（它就是用户自己）。
   */
  function sameOriginJson(req) {
    try {
      const headers = req?.headers ?? {}
      const ct = String(headers['content-type'] ?? '').toLowerCase()
      if (!ct.includes('application/json')) return false
      if (String(headers['x-wzq-request'] ?? '') !== '1') return false
      const origin = String(headers.origin ?? '')
      if (origin !== '') {
        const host = String(headers.host ?? '')
        // 拿不到 Host 就没法比（HTTP/1.0 或中间层改写），这时只靠自定义头兜底
        if (host !== '') {
          try {
            if (new URL(origin).host !== host) return false
          } catch {
            return false
          }
        }
      }
      return true
    } catch {
      return false
    }
  }

  /** 写路由统一的入口闸门：不合格直接 403，不回盘面、不动状态 */
  function forbidden(req, res) {
    if (sameOriginJson(req)) return false
    sendJson(res, 403, { ok: false, reason: 'forbidden' })
    return true
  }

  /** 诊断日志：超过 1 MB 就轮转成 .1（只留一份旧档，不会无限长大） */
  const DIAG_MAX = 1024 * 1024
  function diag(obj) {
    try {
      try {
        if (statSync(DIAG_FILE).size > DIAG_MAX) {
          try {
            rmSync(`${DIAG_FILE}.1`, { force: true })
          } catch {
            /* 旧档删不掉就算了 */
          }
          renameSync(DIAG_FILE, `${DIAG_FILE}.1`)
        }
      } catch {
        /* 文件还不存在，直接写 */
      }
      appendFileSync(DIAG_FILE, `${new Date().toISOString()} ${JSON.stringify(obj)}\n`)
    } catch {
      /* 写不了就算了 */
    }
  }

  /** 让对方接着走一手：把一条用户消息投进那个会话（宿主 service，拿不到就软失败） */
  async function nudge(sid, text) {
    let sc
    try {
      sc = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
    } catch {
      sc = undefined
    }
    if (!sc || typeof sc.prompt !== 'function') {
      diag({ nudge: 'no-service', sid })
      return false
    }
    const body = { sessionId: sid, content: [{ type: 'text', text }] }
    const attempts = ['queue', 'steer']
    let n = 0
    for (const mode of attempts) {
      n += 1
      try {
        const ac = new AbortController()
        // requestId 必给：controller.prompt 会用它做 rpcId（缺了可能在下游 thrown → 被包成 agent-busy）
        await sc.prompt(
          Object.assign({ mode, requestId: `wzq-${Date.now()}-${n}` }, body),
          ac.signal,
        )
        diag({ nudge: 'ok', sid, mode })
        return true
      } catch (error) {
        const info = error && (error.info ?? error.details ?? error.data ?? null)
        diag({
          nudge: 'failed',
          sid,
          mode,
          name: String(error && error.name ? error.name : ''),
          code: String(error && error.code ? error.code : ''),
          message: String(error && error.message ? error.message : error),
          info: info === null ? null : String(JSON.stringify(info)).slice(0, 400),
          stack: String(error && error.stack ? error.stack : '')
            .split('\n')
            .slice(0, 6),
        })
      }
    }
    return false
  }

  function stateOf(sid) {
    const g = sid !== '' ? games.get(sid) : undefined
    if (!g) return { active: false, reason: sid === '' ? 'no-session' : 'no-game' }
    return boardState(g)
  }

  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (hostCtx) => {
        const host = hostCtx

        host.effect(() =>
          host.webServer.register({
            kind: 'exact',
            path: '/plugins/dsh-wzq/state',
            handler: (req, res) => {
              try {
                const u = new URL(req.url || '/', 'http://127.0.0.1')
                sendJson(res, 200, { ok: true, state: stateOf(String(u.searchParams.get('session') || '')) })
              } catch {
                sendJson(res, 200, { ok: false, state: { active: false, reason: 'error' } })
              }
            },
          }),
        )

        // 开局：可选先手 —— body.userColor = 'black'（玩家执黑，默认）| 'white'（AI 执黑先走）
        host.effect(() =>
          host.webServer.register({
            kind: 'exact',
            path: '/plugins/dsh-wzq/new',
            handler: async (req, res) => {
              if (forbidden(req, res)) return
              try {
                const body = await readBody(req)
                const sid = String(body.session || '')
                if (sid === '') return sendJson(res, 200, { ok: false, reason: 'no-session' })
                // 这个会话已确认被隔离规则排除（cwd 在 excludeUnder 里）：
                // 助手那边既看不到盘也落不了子，开局只会让人白点，直接挡掉。
                if (scopeBySid.get(sid) === false) {
                  diag({ new: 'out-of-scope', sid })
                  return sendJson(res, 200, { ok: false, reason: 'out-of-scope' })
                }
                const current = games.get(sid)
                const wantWhite = String(body.userColor || '') === 'white'
                // vs: 'ai' = 人机（代码 AI 接管 AI 那一方）；'pet' = 会话里的人格下；空 = 沿用/默认人格
                const vs = String(body.vs || '')
                const restart = body.restart === true
                // 只有「本来就没有盘」或显式 restart 才建新盘：
                // 已经结束的盘也不许被裸 /new 抹掉（否则点一下刷新/误触就又开一局）
                const build = !current || restart
                if (current && current.over && !restart) {
                  diag({ new: 'refused-over', sid })
                  return sendJson(res, 200, { ok: false, reason: 'over', state: boardState(current) })
                }
                if (current && !current.over && !restart) {
                  // 进行中的盘：不重建，也不假装成功了（旧行为返回 ok:true，界面会说“开局了”）
                  diag({ new: 'refused-playing', sid })
                  return sendJson(res, 200, {
                    ok: false,
                    reason: 'already-playing',
                    state: boardState(current),
                  })
                }
                if (build) {
                  const wantColor = wantWhite ? WHITE : BLACK
                  const aiOn =
                    vs === 'ai' ? true : vs === 'pet' ? false : restart && current ? !!current.aiMode : false
                  const g = newGame(wantColor, aiOn)
                  games.set(sid, g)
                  diag({ new: 'built', sid, userColor: wantWhite ? 'white' : 'black', vs: vs || '(keep)', aiOn, restart })
                  if (aiOn) {
                    // 人机：AI 执黑时立刻落第一手
                    if (isBotTurn(g)) aiStep(g)
                  } else if (wantColor === WHITE) {
                    // AI 执黑先手：开局就催它落第一手
                    void nudge(sid, '开局了，你先手（执黑），落第一手吧')
                  }
                }
                return sendJson(res, 200, { ok: true, state: stateOf(sid) })
              } catch {
                return sendJson(res, 200, { ok: false, reason: 'error' })
              }
            },
          }),
        )

        // 落子：客户端双击格子 → 校验 → 落子 → 顺手叫对方走一手
        host.effect(() =>
          host.webServer.register({
            kind: 'exact',
            path: '/plugins/dsh-wzq/move',
            handler: async (req, res) => {
              if (forbidden(req, res)) return
              try {
                const body = await readBody(req)
                const sid = String(body.session || '')
                if (scopeBySid.get(sid) === false) {
                  // 已有盘但会话被排除：落子也不会有人应手，别让人以为下得动
                  diag({ move: 'out-of-scope', sid })
                  return sendJson(res, 200, { ok: false, reason: 'out-of-scope' })
                }
                const x = Number(body.x)
                const y = Number(body.y)
                const g = games.get(sid)
                if (!g) return sendJson(res, 200, { ok: false, reason: 'no-game' })
                if (g.over) return sendJson(res, 200, { ok: false, reason: 'over', state: boardState(g) })
                if (!isUserTurn(g)) {
                  return sendJson(res, 200, { ok: false, reason: 'not-your-turn', state: boardState(g) })
                }
                if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || !inBoard(x, y)) {
                  return sendJson(res, 200, { ok: false, reason: 'out-of-board', state: boardState(g) })
                }
                if (g.board[y][x] !== EMPTY) {
                  return sendJson(res, 200, { ok: false, reason: 'occupied', state: boardState(g) })
                }
                if (!tryPlace(g, x, y, userColorOf(g))) {
                  return sendJson(res, 200, { ok: false, reason: 'rejected', state: boardState(g) })
                }
                const where = coord(x, y)
                if (g.aiMode) {
                  // 人机：AI 立刻应一手，不打扰会话里的 AI
                  if (!g.over && isBotTurn(g)) aiStep(g)
                  diag({ move: where, sid, aiMode: true, over: g.over, winner: g.winner })
                  return sendJson(res, 200, { ok: true, coord: where, state: boardState(g) })
                }
                // 叫对方走一手：这条用户消息里的坐标与刚落完的盘一致，
                // 插件的消息解析会把它当成「再落一次」→ 已占位，自动忽略，不会多下一手。
                if (!g.over) void nudge(sid, `我落 ${where}，该你了`)
                diag({ move: where, sid, over: g.over, winner: g.winner, nudged: !g.over })
                return sendJson(res, 200, { ok: true, coord: where, state: boardState(g) })
              } catch {
                return sendJson(res, 200, { ok: false, reason: 'error' })
              }
            },
          }),
        )

        // 悔棋：撤两手（你一手 + 对手一手），回到你落子前
        host.effect(() =>
          host.webServer.register({
            kind: 'exact',
            path: '/plugins/dsh-wzq/undo',
            handler: async (req, res) => {
              if (forbidden(req, res)) return
              try {
                const body = await readBody(req)
                const sid = String(body.session || '')
                const g = sid !== '' ? games.get(sid) : undefined
                if (!g) return sendJson(res, 200, { ok: false, reason: 'no-game' })
                if (g.over) return sendJson(res, 200, { ok: false, reason: 'over', state: boardState(g) })
                // 盘上只有对手一手（玩家还没落过子）：撤了它只会让它按同一套逻辑再下一手，
                // 看起来像“点了没反应”，直接拒绝更诚实（人机执黑开局时就是这个局面）
                const only = g.moves.length === 1 ? g.moves[0] : null
                if (only && only.p !== userColorOf(g)) {
                  return sendJson(res, 200, { ok: false, reason: 'only-opponent', state: boardState(g) })
                }
                if (!undo(g)) return sendJson(res, 200, { ok: false, reason: 'no-moves', state: boardState(g) })
                resumeAfterUndo(sid, g)
                diag({ undo: true, sid, moves: g.moves.length })
                return sendJson(res, 200, { ok: true, state: boardState(g) })
              } catch {
                return sendJson(res, 200, { ok: false, reason: 'error' })
              }
            },
          }),
        )

        // 放水开关：人机模式下让 AI 走软棋；人格模式下只是给一句提示
        host.effect(() =>
          host.webServer.register({
            kind: 'exact',
            path: '/plugins/dsh-wzq/mercy',
            handler: async (req, res) => {
              if (forbidden(req, res)) return
              try {
                const body = await readBody(req)
                const sid = String(body.session || '')
                const g = sid !== '' ? games.get(sid) : undefined
                if (!g) return sendJson(res, 200, { ok: false, reason: 'no-game' })
                g.mercy = body.on !== false
                if (g.aiMode && !g.over && isBotTurn(g)) aiStep(g)
                diag({ mercy: g.mercy, sid, aiMode: g.aiMode })
                return sendJson(res, 200, { ok: true, state: boardState(g) })
              } catch {
                return sendJson(res, 200, { ok: false, reason: 'error' })
              }
            },
          }),
        )

        // 人机开关：on=true 由代码 AI 接管 AI 那一方；on=false 交还给会话里的 AI
        host.effect(() =>
          host.webServer.register({
            kind: 'exact',
            path: '/plugins/dsh-wzq/ai',
            handler: async (req, res) => {
              if (forbidden(req, res)) return
              try {
                const body = await readBody(req)
                const sid = String(body.session || '')
                const g = sid !== '' ? games.get(sid) : undefined
                if (!g) return sendJson(res, 200, { ok: false, reason: 'no-game' })
                if (g.over) return sendJson(res, 200, { ok: false, reason: 'over', state: boardState(g) })
                const on = body.on !== false
                g.aiMode = on
                if (on) {
                  if (!g.over && isBotTurn(g)) aiStep(g)
                } else if (!g.over && isBotTurn(g)) {
                  void nudge(sid, `切回你了，棋盘上该你走（${turnColor(g) === BLACK ? '黑' : '白'}）。`)
                }
                diag({ aiMode: g.aiMode, sid, moves: g.moves.length })
                return sendJson(res, 200, { ok: true, state: boardState(g) })
              } catch {
                return sendJson(res, 200, { ok: false, reason: 'error' })
              }
            },
          }),
        )

        // 认输：客户端「认输」按钮 → 结束对局，判对方赢，并告诉对方这盘结束了
        host.effect(() =>
          host.webServer.register({
            kind: 'exact',
            path: '/plugins/dsh-wzq/resign',
            handler: async (req, res) => {
              if (forbidden(req, res)) return
              try {
                const body = await readBody(req)
                const sid = String(body.session || '')
                const g = sid !== '' ? games.get(sid) : undefined
                if (!g) return sendJson(res, 200, { ok: false, reason: 'no-game' })
                if (g.over) return sendJson(res, 200, { ok: false, reason: 'over', state: boardState(g) })
                g.over = true
                g.winner = otherColor(userColorOf(g))
                g.endReason = 'resign'
                diag({ resign: true, sid, winner: g.winner, aiMode: g.aiMode })
                if (!g.aiMode) {
                  void nudge(sid, '玩家点了认输，这盘结束了，你赢了。不用再落子，说一句收尾就行。')
                }
                return sendJson(res, 200, { ok: true, state: boardState(g) })
              } catch {
                return sendJson(res, 200, { ok: false, reason: 'error' })
              }
            },
          }),
        )

        // 结束：客户端「结束」按钮 → 这盘不玩了，清掉这局（回到开局界面，可重新选人机/人格）
        host.effect(() =>
          host.webServer.register({
            kind: 'exact',
            path: '/plugins/dsh-wzq/end',
            handler: async (req, res) => {
              if (forbidden(req, res)) return
              try {
                const body = await readBody(req)
                const sid = String(body.session || '')
                const g = sid !== '' ? games.get(sid) : undefined
                if (!g) return sendJson(res, 200, { ok: false, reason: 'no-game' })
                const wasPlaying = !g.over && !g.aiMode
                const moves = g.moves.length
                games.delete(sid)
                diag({ end: true, sid, moves, aiMode: g.aiMode, over: g.over })
                if (wasPlaying) void nudge(sid, '这盘不下了，收工。棋盘已经收起来，之后想下再说一声。')
                return sendJson(res, 200, { ok: true, state: { active: false, reason: 'ended' } })
              } catch {
                return sendJson(res, 200, { ok: false, reason: 'error' })
              }
            },
          }),
        )

        // 诊断：客户端把「它到底拿到了哪些东西」写回来，方便排查渲染问题
        host.effect(() =>
          host.webServer.register({
            kind: 'exact',
            path: '/plugins/dsh-wzq/diag',
            handler: async (req, res) => {
              if (forbidden(req, res)) return
              const body = await readBody(req)
              diag({ client: body })
              sendJson(res, 200, { ok: true })
            },
          }),
        )
      })
    }
  } catch {
    /* 没有 webServer 就退化成「只有对话里的卡片」，不影响对话 */
  }
}
