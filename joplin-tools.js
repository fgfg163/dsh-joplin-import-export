/**
 * dsh-joplin-import-export 工具层：只注册两个工具。
 *
 * - joplin_export_note：GET /notes/:id?fields=id,body → 写 <目录>/<note_id>.md
 *   （目录默认探测会话工作区下的 .joplin，可用 out_dir 显式指定）。只读 Joplin，
 *   不改动线上笔记。
 * - joplin_import_note：读 <目录>/<note_id>.md 全文 → PUT /notes/:id 整段覆盖 body。
 *   文件名即笔记 id；只覆盖正文，不动标题与笔记本。
 *
 * 这两个工具合起来就是「导出 → 本地精确替换 → 写回」工作流的第 1、3 步：
 * 长文正文全程落在文件里，不经模型上下文转写，规避重打漂移/坏字。
 *
 * 配置复用 dsh-joplin 的同一份文件 $DSH_HOME/joplin.json（baseUrl/token/timeoutMs/
 * allowUpdate），每次工具调用现场重读，改文件即时生效。权限口径与 dsh-joplin 一致：
 * 导入（写回）要求 allowUpdate=true 且调用方声明 user_confirmed=true。
 *
 * 写回安全（沿用 dsh-joplin 实测结论）：
 * - 请求体 asciiSafeJson 转义 + Content-Type charset=utf-8（见 joplin-client.js）；
 * - 写后必回读比对（assertBodySaved），不一致直接报错，不静默坏掉。
 *
 * @module dsh-joplin-import-export/joplin-tools
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { JoplinClient, JoplinError, formatError } from './joplin-client.js'

const DEFAULT_BASE_URL = 'http://127.0.0.1:41184'
const DEFAULT_TIMEOUT_MS = 20_000
const NOTE_ID_PATTERN = /^[0-9a-fA-F]{32}$/
const OBJECT_OUTPUT_SCHEMA = { type: 'object', additionalProperties: true }
const EXPORT_DIR_NAME = '.joplin'

const TOKEN_HELP =
  '在 Joplin「工具 → 选项 → Web Clipper」启用服务并复制 API token，写入 $DSH_HOME/joplin.json（{"token":"..."}），或设环境变量 JOPLIN_TOKEN。'
const CONNECTION_HELP =
  '确认 Joplin 桌面端正在运行，且「工具 → 选项 → Web Clipper」里启用了 Web Clipper 服务；默认端口 41184。'
const UPDATE_HELP =
  '导入（写回）的权限默认关闭。用户明确要求把某个本地文件覆盖回某篇笔记时，在 $DSH_HOME/joplin.json 写 "allowUpdate": true 后重试。'

// ---------------------------------------------------------------------------
// 配置解析：插件配置 → 环境变量 → $DSH_HOME/joplin.json（与 dsh-joplin 同口径）
// ---------------------------------------------------------------------------

/** 配置文件路径（DSH_HOME/joplin.json），token 可以只放这里。 */
export function settingsFilePath() {
  const home = String(process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
  return join(home, 'joplin.json')
}

/** 读取配置文件；不存在或损坏时返回空对象（配置是可选层，不该让插件起不来）。 */
export function readSettingsFile() {
  try {
    const parsed = JSON.parse(readFileSync(settingsFilePath(), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** 只接受明确的布尔语义（true/false、1/0、on/off、yes/no）；其余返回 undefined。 */
function explicitBoolean(value) {
  if (typeof value === 'boolean') return value
  if (value === undefined || value === null) return undefined
  const text = String(value).trim().toLowerCase()
  if (!text) return undefined
  if (['true', '1', 'yes', 'on'].includes(text)) return true
  if (['false', '0', 'no', 'off'].includes(text)) return false
  return undefined
}

/**
 * 权限开关的解析顺序：配置文件 > 环境变量 > 插件配置 > 默认值。
 * 文件排最前：「改一个文件立刻生效」比「重启让设置生效」更安全，收紧权限时
 * 永远不会被旧配置挡住。
 */
function resolveFlag({ name, envName, file, config, fallback }) {
  const fromFile = explicitBoolean(file?.[name])
  if (fromFile !== undefined) return { value: fromFile, source: `配置文件 ${settingsFilePath()}` }
  const fromEnv = envName ? explicitBoolean(process.env[envName]) : undefined
  if (fromEnv !== undefined) return { value: fromEnv, source: `环境变量 ${envName}` }
  const fromConfig = explicitBoolean(config?.[name])
  if (fromConfig !== undefined) return { value: fromConfig, source: '插件配置' }
  return { value: fallback, source: '默认值' }
}

/**
 * 逐字段解析配置（每次工具调用现场执行，joplin.json 改动即时生效）。
 * @param {Record<string, unknown>} [config] 插件配置
 */
export function resolveSettings(config = {}) {
  const file = readSettingsFile()
  /** @param {string} field @param {string} [envName] */
  const pick = (field, envName) => {
    const configured = config?.[field]
    if (configured !== undefined && configured !== null && String(configured).trim() !== '') {
      return { value: String(configured).trim(), source: '插件配置' }
    }
    const fromEnv = envName ? String(process.env[envName] ?? '').trim() : ''
    if (fromEnv) return { value: fromEnv, source: `环境变量 ${envName}` }
    const fromFile = file?.[field]
    if (fromFile !== undefined && fromFile !== null && String(fromFile).trim() !== '') {
      return { value: String(fromFile).trim(), source: `配置文件 ${settingsFilePath()}` }
    }
    return { value: '', source: '未设置' }
  }

  const allowUpdate = resolveFlag({ name: 'allowUpdate', envName: 'JOPLIN_ALLOW_UPDATE', file, config, fallback: false })
  const baseUrl = pick('baseUrl', 'JOPLIN_BASE_URL')
  const token = pick('token', 'JOPLIN_TOKEN')
  const timeout = pick('timeoutMs', 'JOPLIN_TIMEOUT_MS')
  const parsedTimeout = Number(timeout.value)

  return {
    baseUrl: baseUrl.value || DEFAULT_BASE_URL,
    token: token.value,
    timeoutMs: Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_TIMEOUT_MS,
    configFile: settingsFilePath(),
    allowUpdate: allowUpdate.value,
    allowUpdateSource: allowUpdate.source,
  }
}

/** 构造客户端；缺 token 时直接给可操作的错误，而不是发一个注定 401 的请求。 */
function createClient(settings) {
  if (!settings.token) {
    throw new JoplinError('尚未配置 Joplin API token', { code: 'TOKEN_MISSING', hint: TOKEN_HELP })
  }
  return new JoplinClient({ baseUrl: settings.baseUrl, token: settings.token, timeoutMs: settings.timeoutMs })
}

/** 异常 → 工具失败结果（保留 code 信息，但只把文本交给模型）。 */
function toToolError(error) {
  const wrapped = new Error(formatError(error))
  if (error instanceof JoplinError) {
    wrapped.name = 'JoplinError'
    // @ts-expect-error 附加机器可读 code，便于日志定位
    wrapped.code = error.code
  }
  return wrapped
}

/**
 * 导入（写回）权限闸门。关闭时直接抛错，**不发任何写请求**。
 * @param {ReturnType<typeof resolveSettings>} settings
 */
function requireUpdateAllowed(settings) {
  if (settings.allowUpdate) return
  throw new JoplinError('导入（写回笔记）的权限已关闭（默认保护用户笔记）', {
    code: 'WRITE_DISABLED',
    hint: UPDATE_HELP,
  })
}

/** 写回还要求调用方声明「用户在本轮对话里明确要求过」，避免模型自发覆盖真数据。 */
function requireUserConsent(args, action) {
  if (args?.user_confirmed === true) return
  throw new JoplinError(`${action}需要用户明确确认`, {
    code: 'USER_CONSENT_REQUIRED',
    hint: `只有用户在本轮对话中明确要求${action}时才传 user_confirmed: true；否则不要调用。`,
  })
}

// ---------------------------------------------------------------------------
// 工作区与目录解析
// ---------------------------------------------------------------------------

/**
 * 探测会话工作区根目录。Host 插件没有统一的工作区入口，按
 * exec.workingDirectory/cwd → 环境变量 → process.cwd() 逐级兜底；
 * 探测结果不保证一定是工作区，所以工具的返回值里必须带实际落盘绝对路径。
 * @param {any} [exec] 工具执行上下文
 */
export function workspaceRoot(exec) {
  const candidates = [
    exec?.workingDirectory,
    exec?.cwd,
    exec?.workdir,
    process.env.DSH_WORKSPACE,
    process.env.DSH_WORKING_DIRECTORY,
    process.env.DSH_CWD,
  ]
  for (const candidate of candidates) {
    const text = String(candidate ?? '').trim()
    if (text) return text
  }
  return process.cwd()
}

/**
 * 解析导出/导入用的 .joplin 目录：
 * 显式 out_dir（绝对路径直接用，相对路径挂到工作区根）> 工作区根/.joplin。
 * @param {string | undefined} outDir
 * @param {any} [exec]
 */
export function resolveFileDir(outDir, exec) {
  const root = workspaceRoot(exec)
  const explicit = String(outDir ?? '').trim()
  if (!explicit) return join(root, EXPORT_DIR_NAME)
  return isAbsolute(explicit) ? resolve(explicit) : join(root, explicit)
}

/** 校验笔记 id：32 位十六进制。 */
function requireNoteId(value) {
  const noteId = String(value ?? '').trim()
  if (!NOTE_ID_PATTERN.test(noteId)) {
    throw new JoplinError(`笔记 id 不合法（应为 32 位十六进制）：${noteId || '(空)'}`, { code: 'BAD_ARGUMENTS' })
  }
  return noteId
}

/**
 * 写入后回读校验：发现不一致就明确报错，而不是静默坏掉。
 * @param {JoplinClient} client
 * @param {string} noteId
 * @param {string} expectedBody
 * @param {AbortSignal} [signal]
 */
async function assertBodySaved(client, noteId, expectedBody, signal) {
  const saved = await client.getNote(noteId, { fields: 'id,body' }, signal)
  const body = String(saved?.body ?? '')
  if (body === expectedBody) return
  throw new JoplinError(
    `写回校验失败：Joplin 中的正文与本地文件不一致（期望 ${expectedBody.length} 字符，回读 ${body.length} 字符）`,
    { code: 'VERIFY_FAILED', hint: '不要重复导入；先导出线上版本比对差异，确认后再处理。' },
  )
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

/**
 * 构造全部工具定义。
 * @param {Record<string, unknown>} [config] 插件配置
 */
export function createImportExportTools(config = {}) {
  const settings = () => resolveSettings(config)

  /**
   * 统一的执行包装：解析配置 → 建客户端 → 跑业务 → 把异常翻译成工具失败。
   * @template T
   * @param {(client: JoplinClient, current: ReturnType<typeof resolveSettings>) => Promise<T>} run
   */
  const withClient = async (run) => {
    const current = settings()
    try {
      const client = createClient(current)
      return await run(client, current)
    } catch (error) {
      throw toToolError(error)
    }
  }

  /** @type {any[]} */
  const tools = []

  tools.push({
    name: 'joplin_export_note',
    description:
      '把一篇 Joplin 笔记的 Markdown 正文导出成本地文件：<目录>/<note_id>.md（目录默认是会话工作区下的 .joplin，可用 out_dir 指定）。只读 Joplin，不改动线上笔记。这是「导出 → 本地精确替换 → joplin_import_note 写回」工作流的第 1 步；长文正文应落文件处理，不要在上下文里转写。',
    parameters: {
      type: 'object',
      properties: {
        note_id: { type: 'string', description: '要导出的笔记 id（32 位十六进制）' },
        out_dir: {
          type: 'string',
          description:
            '导出目录；留空则用会话工作区下的 .joplin。相对路径挂在探测到的工作区根下；绝对路径直接用。',
        },
      },
      required: ['note_id'],
      additionalProperties: false,
    },
    output: {
      schema: OBJECT_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: `已导出：${value?.path ?? ''}（${value?.bytes ?? 0} 字节）` }],
    },
    async execute(args, exec) {
      const noteId = requireNoteId(args.note_id)
      return withClient(async (client) => {
        const note = await client.getNote(noteId, { fields: 'id,title,body' }, exec.signal)
        const body = note?.body
        if (typeof body !== 'string') {
          throw new JoplinError(`笔记 ${noteId} 没有可导出的正文（body 缺失）`, { code: 'BAD_ARGUMENTS' })
        }
        const dir = resolveFileDir(args.out_dir, exec)
        const filePath = join(dir, `${noteId.toLowerCase()}.md`)
        const existed = existsSync(filePath)
        mkdirSync(dir, { recursive: true })
        writeFileSync(filePath, body, 'utf8')
        return {
          ok: true,
          exported: true,
          id: noteId.toLowerCase(),
          title: String(note?.title ?? ''),
          path: filePath,
          bytes: Buffer.byteLength(body, 'utf8'),
          overwritten: existed,
        }
      })
    },
  })

  tools.push({
    name: 'joplin_import_note',
    description:
      '把本地 Markdown 文件整段覆盖回同名笔记：按文件名取笔记 id（.joplin/<note_id>.md），读全文后 PUT 写回 Joplin，只覆盖正文、不动标题与笔记本，写后自动回读比对。权限：allowUpdate=false 时直接拒绝；开启后仍必须传 user_confirmed=true，且只在用户本轮明确要求用该文件覆盖这篇笔记时调用。这是「导出 → 本地精确替换 → 写回」工作流的第 3 步；正文全程走文件，不要经模型上下文转写。',
    parameters: {
      type: 'object',
      properties: {
        note_id: {
          type: 'string',
          description: '目标笔记 id（32 位十六进制）。与 file 二选一；给了 file 时可省略，从文件名推断。',
        },
        file: {
          type: 'string',
          description: '要导入的 Markdown 文件路径；相对路径挂在 .joplin 目录下（如 <note_id>.md），绝对路径直接用。',
        },
        user_confirmed: {
          type: 'boolean',
          default: false,
          description: '仅当用户在本轮对话中明确要求用该文件覆盖这篇笔记时传 true；否则不要调用本工具',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: OBJECT_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: `已导入：${value?.path ?? ''} → 笔记 ${value?.id ?? ''}` }],
    },
    async execute(args, exec) {
      const current = settings()
      requireUpdateAllowed(current)
      requireUserConsent(args, '把本地文件覆盖回笔记')

      // 解析目标笔记 id 与源文件路径
      let noteId = String(args.note_id ?? '').trim()
      const fileArg = String(args.file ?? '').trim()
      const dir = resolveFileDir(undefined, exec)

      if (fileArg) {
        const filePath = isAbsolute(fileArg) ? resolve(fileArg) : join(dir, fileArg)
        if (!noteId) {
          const stem = basename(filePath).replace(/\.mdx?$/i, '')
          if (!NOTE_ID_PATTERN.test(stem)) {
            throw new JoplinError(
              `无法从文件名推断笔记 id：${basename(filePath)}（文件名应为 <note_id>.md，id 为 32 位十六进制）`,
              { code: 'BAD_ARGUMENTS', hint: '请同时传 note_id，或把文件命名为 <note_id>.md。' },
            )
          }
          noteId = stem
        }
        noteId = requireNoteId(noteId)
        if (!existsSync(filePath)) {
          throw new JoplinError(`找不到要导入的文件：${filePath}`, { code: 'FILE_NOT_FOUND' })
        }
        const stat = statSync(filePath)
        if (!stat.isFile()) {
          throw new JoplinError(`要导入的路径不是文件：${filePath}`, { code: 'BAD_ARGUMENTS' })
        }
        const content = readFileSync(filePath, 'utf8')
        return withClient(async (client) => {
          const updated = await client.updateNote(noteId, { body: content }, exec.signal)
          await assertBodySaved(client, noteId, content, exec.signal)
          return {
            ok: true,
            imported: true,
            id: noteId,
            title: String(updated?.title ?? ''),
            path: filePath,
            bytes: Buffer.byteLength(content, 'utf8'),
          }
        })
      }

      // 只给了 note_id：按约定读 <目录>/<note_id>.md
      noteId = requireNoteId(noteId)
      const filePath = join(dir, `${noteId.toLowerCase()}.md`)
      if (!existsSync(filePath)) {
        throw new JoplinError(
          `找不到导出文件：${filePath}`,
          { code: 'FILE_NOT_FOUND', hint: '先用 joplin_export_note 导出，或传 file 指定实际路径。' },
        )
      }
      const content = readFileSync(filePath, 'utf8')
      return withClient(async (client) => {
        const updated = await client.updateNote(noteId, { body: content }, exec.signal)
        await assertBodySaved(client, noteId, content, exec.signal)
        return {
          ok: true,
          imported: true,
          id: noteId,
          title: String(updated?.title ?? ''),
          path: filePath,
          bytes: Buffer.byteLength(content, 'utf8'),
        }
      })
    },
  })

  return tools
}