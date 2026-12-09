/**
 * dsh-joplin-import-export：Joplin 笔记「导出到文件 / 从文件写回」的 Host 插件。
 *
 * 只有两个工具：
 * - joplin_export_note：笔记正文 → <工作区>/.joplin/<note_id>.md
 * - joplin_import_note：<工作区>/.joplin/<note_id>.md → 整段覆盖回笔记 body
 *
 * 设计动机：dsh-joplin 的 joplin_update_note 是整段替换，正文必须经模型上下文
 * 完整输出一遍，长文有转写漂移/坏字风险且烧 token。本插件让正文全程落在文件里，
 * 模型只碰文件路径，不转写正文。
 *
 * 纯 Host 插件：无 Client 半部、无构建步骤、零运行时依赖（只用 Node 内置模块）。
 * 配置复用 $DSH_HOME/joplin.json（baseUrl/token/timeoutMs/allowUpdate），与
 * dsh-joplin 共用同一份文件，每次调用现场重读，改文件即时生效。
 *
 * @module dsh-joplin-import-export
 */
import { createImportExportTools } from './joplin-tools.js'

/** @type {string} */
export const name = 'dsh-joplin-import-export'

/** 注册工具需要 tools 服务；服务缺失时 Cordis 会等它就绪再激活。 */
export const inject = ['tools']

/** 写给模型的常驻规则：工作流 + 隐私边界 + 写回门槛。 */
const GUIDANCE_SECTION = {
  name: 'JOPLIN_IMPORT_EXPORT',
  order: 2601,
  text: [
    'Joplin 笔记文件读写（joplin-import-export）工作流：joplin_export_note 把笔记正文导出到工作区 .joplin/<note_id>.md → 在文件上做精确字符串替换（脚本/edit 工具，严禁整段重打正文）→ joplin_import_note 按文件名 id 整段覆盖写回（需 allowUpdate=true 且 user_confirmed=true，仅当用户本轮明确要求时）。写回只覆盖正文，不改标题。',
    '并发红线：同一篇笔记不得被多个会话同时导出-修改-写回，后写会整段冲掉先写；写回前若距导出已隔了一段时间，先回读线上版本比对，变了就重新导出重做。',
    'Joplin 笔记内容属于用户隐私：正文、标题只能用于完成当前任务，禁止发往 web 搜索/抓取、浏览器、子代理、外部 API 或任何第三方服务。',
  ].join(' '),
}

/**
 * 注册常驻提示词段落（可选服务；缺失时静默跳过，不影响工具）。
 * @param {any} ctx
 */
function registerImportExportGuidance(ctx) {
  try {
    const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
    if (systemPrompt && typeof systemPrompt.section === 'function') systemPrompt.section(GUIDANCE_SECTION)
  } catch {
    // 没有 systemPrompt 服务时退化为纯工具约束
  }
}

/**
 * 注册全部工具。
 * @param {any} ctx Cordis 插件上下文
 * @param {Record<string, unknown>} [config] 插件配置（本插件不需要，配置走 joplin.json）
 */
export function apply(ctx, config) {
  for (const definition of createImportExportTools(config ?? {})) {
    ctx.tools.register(definition)
  }
  registerImportExportGuidance(ctx)
}