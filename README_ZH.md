# dsh-joplin-import-export（中文说明）

npm 包名：`@fgfg163/dsh-joplin-import-export`（registry.npmjs.org）。

把 Joplin 笔记正文导出为本地 Markdown 文件、再从文件整段写回，供 DeepSeek Harness 使用。

只有两个工具：

| 工具 | 行为 |
|---|---|
| `joplin_export_note(note_id, out_dir?)` | `GET /notes/:id?fields=id,body` → 写 `<目录>/<note_id>.md`。目录默认是会话工作区下的 `.joplin`，可用 `out_dir` 指定。对 Joplin 只读。 |
| `joplin_import_note(note_id?, file?, user_confirmed)` | 读 `<目录>/<note_id>.md` 全文 → `PUT /notes/:id` 整段覆盖正文。只覆盖 body，不动标题与笔记本。 |

## 为什么

`dsh-joplin` 的 `joplin_update_note` 是整段替换，正文必须经模型上下文完整输出一遍——
长文有转写漂移/坏字风险（实测踩过 U+FFFD），还烧 token。本插件让正文全程落在文件里：
导出 → 本地精确替换 → 写回，模型只碰文件路径。

## 配置

与 `dsh-joplin` 共用同一份配置文件：`$DSH_HOME/joplin.json`（每次工具调用现场重读，
改文件即时生效）。字段：

- `baseUrl`（默认 `http://127.0.0.1:41184`，环境变量 `JOPLIN_BASE_URL`）
- `token`（环境变量 `JOPLIN_TOKEN`）
- `timeoutMs`（默认 20000，环境变量 `JOPLIN_TIMEOUT_MS`）
- `allowUpdate`（默认 **false**，环境变量 `JOPLIN_ALLOW_UPDATE`）——`joplin_import_note` 的权限闸门

导入还要求调用方传 `user_confirmed: true`，且仅当用户本轮明确要求用该文件覆盖这篇笔记时。

## 安全要点（沿用 dsh-joplin 实测结论）

- 请求体经 ASCII 转义（`asciiSafeJson`）：Joplin 3.7.18 的 clipper 会把大段原始 UTF-8
  请求体按约每 16KB 一处损坏成 U+FFFD。`Content-Type` 必须带 `charset=utf-8`。
- token 只放 URL 查询参数（clipper 不认 `Authorization` 头）。
- 每次导入后必回读逐字符比对，不一致直接报错，不静默坏掉。
- 默认 `.joplin` 目录的工作区探测是尽力而为
  （`exec.workingDirectory/cwd` → 环境变量 → `process.cwd()`）；工具返回值里一定带
  实际读写到的绝对路径。

## 安装（本地插件）

放在 `$DSH_HOME/plugins/dsh-joplin-import-export/`，在 home 层 `cordis.patch.yml` 用绝对路径
insert 挂载：

```yaml
- insert:
    - id: dsh-joplin-import-export
      name: E:\dsh-home\plugins\dsh-joplin-import-export\index.js
```

挂载后需重启 DSH 宿主（新模块不会热加载）。

## 零依赖

Node >= 20，只用内置模块（`node:http` / `node:fs` / `node:path`）。