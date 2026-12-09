/**
 * dsh-joplin-import-export 冒烟测试。
 *
 * 离线部分（默认跑）：工具注册、配置解析、目录解析、权限闸门。
 * 联网部分（设 JOPLIN_IO_SMOKE=1 才跑）：端到端走一遍
 *   建测试笔记 → 导出 → 本地改文件 → 写回 → 回读比对 → 删除（进回收站）。
 *
 * 用法：node test/smoke.mjs            （离线）
 *       JOPLIN_IO_SMOKE=1 node test/smoke.mjs   （含联网）
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import { createImportExportTools, resolveSettings, resolveFileDir } from '../joplin-tools.js'
import { JoplinClient } from '../joplin-client.js'

let failures = 0
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  PASS  ${label}`)
  } else {
    failures += 1
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

// ---------------------------------------------------------------------------
// 离线部分
// ---------------------------------------------------------------------------
console.log('[离线] 工具注册与配置解析')

const tools = createImportExportTools({})
check('注册了 2 个工具', tools.length === 2, `实际 ${tools.length}`)
const names = tools.map((t) => t.name).sort()
check('工具名正确', names.join(',') === 'joplin_export_note,joplin_import_note', names.join(','))

const settings = resolveSettings({})
check('baseUrl 已解析', Boolean(settings.baseUrl), settings.baseUrl)
check('token 已解析', Boolean(settings.token), 'joplin.json 缺 token 或环境变量')
check('timeoutMs 合法', settings.timeoutMs > 0, String(settings.timeoutMs))
console.log(`        allowUpdate=${settings.allowUpdate}（来源：${settings.allowUpdateSource}）`)

const tmpRoot = mkdtempSync(join(tmpdir(), 'fileio-smoke-'))
const autoDir = resolveFileDir(undefined, { workingDirectory: tmpRoot })
check('默认目录 = 工作区/.joplin', autoDir === join(tmpRoot, '.joplin'), autoDir)
const absDir = resolveFileDir(join(tmpRoot, 'custom'), {})
check('绝对 out_dir 直接用', absDir === join(tmpRoot, 'custom'), absDir)

// 权限闸门：allowUpdate=false 时导入必须被拒（不发请求）
if (!settings.allowUpdate) {
  const importTool = tools.find((t) => t.name === 'joplin_import_note')
  let rejected = false
  try {
    await importTool.execute({ note_id: '0'.repeat(32), user_confirmed: true }, {})
  } catch (error) {
    rejected = true
    check('allowUpdate=false 时导入被拒', true)
    console.error(`        （被拒原因：${error.message}）`)
  }
  check('allowUpdate=false 时导入被拒', rejected, '竟然放行了')
} else {
  // allowUpdate=true 时验证 user_confirmed 闸门
  const importTool = tools.find((t) => t.name === 'joplin_import_note')
  let rejected = false
  try {
    await importTool.execute({ note_id: '0'.repeat(32) }, {})
  } catch (error) {
    rejected = /确认|consent/i.test(error.message)
  }
  check('缺 user_confirmed 时导入被拒', rejected)
}

// ---------------------------------------------------------------------------
// 联网部分（可选）
// ---------------------------------------------------------------------------
if (process.env.JOPLIN_IO_SMOKE !== '1') {
  console.log(failures ? `\n结果：${failures} 项失败` : '\n结果：全部通过（未跑联网部分）')
  process.exit(failures ? 1 : 0)
}

console.log('\n[联网] 端到端：建测试笔记 → 导出 → 本地改 → 写回 → 比对 → 删除')

const client = new JoplinClient({ baseUrl: settings.baseUrl, token: settings.token, timeoutMs: settings.timeoutMs })

/** 裸 HTTP 调 clipper API（token 只放查询参数；POST/DELETE 用本脚本自带封装）。 */
async function raw(method, path, body) {
  const url = new URL(`${settings.baseUrl}/${path}`)
  url.searchParams.set('token', settings.token)
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8')
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      url,
      {
        method,
        agent: false,
        headers: payload
          ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length }
          : {},
      },
      (res) => {
        res.setEncoding('utf8')
        let data = ''
        res.on('data', (chunk) => (data += chunk))
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null })
          } catch {
            resolve({ status: res.statusCode, body: data })
          }
        })
      },
    )
    request.on('error', reject)
    if (payload) request.write(payload)
    request.end()
  })
}

const MARKER = `smoke-${Date.now()}-中文标记科`
let noteId = null
try {
  // 1. 建测试笔记
  const created = await raw('POST', 'notes', { title: 'ZZ-fileio-smoke-可删', body: `初始正文 ${MARKER}` })
  check('创建测试笔记', created.status === 200 && Boolean(created.body?.id), JSON.stringify(created.body ?? created.status))
  noteId = String(created.body?.id ?? '')
  if (!noteId) throw new Error('创建失败，中止')

  // 2. 导出（走工具 execute，伪造 exec 上下文指向临时目录）
  const exportTool = tools.find((t) => t.name === 'joplin_export_note')
  const exported = await exportTool.execute({ note_id: noteId }, { workingDirectory: tmpRoot })
  check('导出成功', exported.exported === true, JSON.stringify(exported))
  check('导出路径 = <tmp>/.joplin/<id>.md', exported.path === join(tmpRoot, '.joplin', `${noteId.toLowerCase()}.md`), exported.path)
  const fileBody = readFileSync(exported.path, 'utf8')
  const onlineBody = String((await client.getNote(noteId, { fields: 'body' }))?.body ?? '')
  check('导出文件与线上正文逐字符一致', fileBody === onlineBody, `文件 ${fileBody.length} 字符 vs 线上 ${onlineBody.length} 字符`)

  // 3. 本地精确替换（模拟编辑：把「初始正文」换成「改后正文」）
  const edited = fileBody.replace('初始正文', '改后正文')
  check('本地替换生效', edited !== fileBody)
  writeFileSync(exported.path, edited, 'utf8')

  // 4. 写回（带 user_confirmed）
  const importTool = tools.find((t) => t.name === 'joplin_import_note')
  const imported = await importTool.execute({ note_id: noteId, user_confirmed: true }, { workingDirectory: tmpRoot })
  check('导入成功', imported.imported === true, JSON.stringify(imported))

  // 5. 回读比对
  const afterBody = String((await client.getNote(noteId, { fields: 'id,body,title' }))?.body ?? '')
  check('写回后线上正文 = 本地文件', afterBody === edited, `线上 ${afterBody.length} 字符`)
  check('标题未被改动', String((await client.getNote(noteId, { fields: 'title' }))?.title ?? '') === 'ZZ-fileio-smoke-可删')

  // 6. 只给 file 不给 note_id（文件名推断 id）
  const imported2 = await importTool.execute({ file: exported.path, user_confirmed: true }, { workingDirectory: tmpRoot })
  check('按文件名推断 id 导入成功', imported2.imported === true && imported2.id === noteId, JSON.stringify(imported2))
} catch (error) {
  failures += 1
  console.error(`  FAIL  联网端到端异常 — ${error?.message ?? error}`)
} finally {
  // 清理：删除测试笔记（进回收站，可恢复）
  if (noteId) {
    const deleted = await raw('DELETE', `notes/${noteId}`)
    console.log(`  清理：测试笔记 ${noteId} 已移入回收站（HTTP ${deleted.status}）`)
  }
}

console.log(failures ? `\n结果：${failures} 项失败` : '\n结果：全部通过')
process.exit(failures ? 1 : 0)