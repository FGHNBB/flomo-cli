# flomo-cli

非官方 flomo 命令行工具。**不使用 flomo 官方 API 服务**，而是复用网页端（`v.flomoapp.com`）的登录态与请求签名，直接调用 flomo Web 内部接口来管理笔记。

## 工作原理

以下行为均已对线上 flomo 实测核实，不是推测：

- 鉴权：`Authorization: Bearer <localStorage.me.access_token>`，并附带 `platform`、`device-model`、`device-id` 请求头。
- 签名：每个请求都会追加 `timestamp`、`api_key`、`app_version`、`platform`、`webp` 参数，并计算
  `sign = md5(参数按 key 排序拼接 + 盐值)`。
- **签名由服务端强制校验**：把盐值改错后服务端返回 `{"code": -100, "message": "sign 错误"}`。
- 盐值与 `api_key` 在首次运行时从线上 bundle 自动提取并缓存（`contract.json`）。一旦服务端返回 `sign 错误`，
  客户端会自动重新提取契约并重试一次，因此 flomo 轮换盐值后无需改代码。
- Web 端**不存在 refresh_token**，没有静默续期；token 失效（401）后需要重新 `flomo auth login`。

### 业务码与退出码

| 现象 | 映射 | 退出码 |
| --- | --- | --- |
| `code: 0` | 成功 | 0 |
| `code: -10`「请先登录」/ HTTP 401 | 鉴权失效，需 `flomo auth login` | 3 |
| `code: -100`「sign 错误」 | 契约漂移，自动重拉后仍失败则需 `flomo doctor --refresh-contract` | 5 |
| 其它非 0 code / HTTP 4xx-5xx | 业务错误 | 1 |
| 网络异常 | 网络错误 | 4 |
| 用法错误 | 参数问题 | 2 |

### 实测校准结果（2026-09，flomo-web 5.26.x）

| 行为 | 结论 |
| --- | --- |
| 列表 | `GET /api/v1/memo/updated/?limit&latest_updated_at&tz`，首次全量传 `latest_updated_at=0`；**没有** `/memo/` 列表接口 |
| `tz` 格式 | `小时:分钟` 偏移，例如东八区 `8:0` |
| 创建 / 更新 / 删除 | `POST /api/v2/memo`、`PUT /api/v2/memo/{slug}`、`DELETE /api/v2/memo/{slug}` |
| 详情 | `GET /api/v1/memo/{slug}`；已删除的笔记返回 `code: -1` |
| 删除语义 | **软删除**：记录带 `deleted_at` 留作墓碑仍在同步流里，客户端需本地过滤（本 CLI 已过滤） |
| 笔记内容 | 网页端编辑器保存的是 HTML（如 `<p>…</p>`），API 也接受纯文本；CLI 展示与搜索时会转成纯文本，`--append` 对 HTML 笔记包装成新段落 |
| 空响应体 | 视为成功（兼容 204 / 批量删除的无内容返回） |
| 标签 | `GET /api/v1/tag/tree` 返回 `{ tag_tree: [...] }`；账号标签表为空时该接口返回空数组，此时 `tag list` 回退为按笔记内容统计并标注来源 |
| 搜索 | 服务端**没有**搜索接口（网页端用本地索引），关键词搜索按页拉取后本地过滤 |
| 无效接口 | `POST /memo/batch_force_delete` 返回「已删除」但实测不生效，未在 CLI 中暴露 |

## 安装

```powershell
npm install
npm run build
npm link        # 可选：把 flomo 安装为全局命令
```

### 运行方式

| 方式 | 命令 | 说明 |
| --- | --- | --- |
| 全局命令（日常推荐） | `npm link` 后：`flomo list` / `flomo setup` | 一次链接，之后任意目录可用 |
| 直接跑编译产物 | `npm run build` 后：`node dist/cli/index.js list` | 不污染全局 |
| 免构建跑源码 | `npm run dev -- list` | tsx 直接执行 TS，改完即生效 |

取消全局链接：`npm unlink -g flomo-cli`

帮助与版本：

- `flomo --help`、`flomo help <command>`、`flomo <command> --help`、以及**不带任何参数**执行，
  都会输出统一的 JSON 信封，帮助文本在 `result.help` 里（`result.target` 指明是哪个命令的帮助）；
  裸执行时额外带 `meta.reason`。全程只有一份输出，不会既打印帮助又返回错误信封。
- 参数错误（未知命令、缺参数）只输出一份 JSON 错误信封：`error.message` 是原因、`meta.hint` 指向 `--help`、
  `meta.code` 是 commander 错误码。

### 输出契约（逐条实测）

| 调用 | stdout | stderr |
| --- | --- | --- |
| 任意命令（默认，**不需要 `--json`**） | **一份 JSON 信封** | 空 |
| `--help` / `help <cmd>` / `<cmd> --help` / 裸执行 | JSON 信封（帮助在 `result.help`） | 空 |
| `--human` | JSON 信封 | 人类可读文本（usage、doctor 结果、标签列表等） |
| `--visible` | JSON 信封 | 内部处理进度 |
| `--version` | JSON 信封（`result.version`） | 空 |
| `--content-only` | JSON 信封（正文在 `result.text`） | 空 |

也就是 **stdout 恒为一份 JSON 信封，没有任何纯文本输出**。`--json` 只是兼容开关（已无实际作用）；
人类可读输出统一走 `--human` + stderr。

`--content-only` 的正文放在 `result.text`（多条之间空行分隔，无内容时为空串），`meta.count` 给出条数，
`meta.raw` 表明是去壳正文还是原始 HTML；不需要 JSON 时用 `ConvertFrom-Json` 取出 `.result.text` 即可。

每个子命令都有详尽的 `--help`（含结果结构、边界行为与示例），例如 `flomo write --help`。

## 首次设置（获取 token）

本项目不提供账号密码登录，也**不使用官方 API**：凭据需要你从浏览器里取出一次。

```powershell
flomo setup    # 打印引导与下面的控制台代码
```

1. 浏览器登录 <https://v.flomoapp.com/mine>
2. 按 `F12` 打开 DevTools → `Console`，粘贴执行：

```js
(() => {
  const me = JSON.parse(localStorage.getItem('me') || '{}');
  if (!me.access_token) {
    console.error('未检测到 access_token：请先完成 flomo 登录');
    return null;
  }
  const ua = navigator.userAgent;
  const auth = {
    accessToken: me.access_token,
    deviceId: localStorage.getItem('device_id') || '',
    platform: 'Web',
    deviceModel: ua.includes('Edg/') ? 'Edge' : ua.includes('Chrome/') ? 'Chrome' : 'Web',
    userId: me.id ?? me.user_id,
    nickname: me.nickname,
    savedAt: new Date().toISOString()
  };
  const json = JSON.stringify(auth);
  if (typeof copy === 'function') { copy(json); console.log('已复制到剪贴板'); }
  console.log(json);
  return auth;
})()
```

3. 导入（第 2 步已把结果复制到剪贴板），四种方式任选：

```powershell
flomo setup --clipboard                                     # 直接从剪贴板读取（推荐）
flomo setup --import -                                      # 粘贴后直接回车即可（也可按 Ctrl+Z / Ctrl+D 结束输入）
flomo setup --token <access_token>                          # 只给 token
flomo setup --import '{"accessToken":"...","deviceId":"..."}'  # 内联 JSON：单引号不能省
```

> Windows PowerShell 会把**不加引号**的 `{...}` 当成脚本块解析，于是报 `ParserError`（此时 CLI 还没启动）。
> 要内联 JSON 就必须用单引号包住；懒得处理引号就直接用 `--clipboard`。

导入后会立即调用 `/user/me` 校验：通过则写入 `auth.json` 并记录 `verifiedAt`，失败则报错并提示重取 token。

## 机器自动化（MCP / CI / Agent）

MCP server、agent 或 CI 里命令是程序拼出来的：**不能有人工交互，也不该依赖"先手动登录一次"**。
这类场景直接用环境变量注入凭据，CLI 全程无需交互：

| 环境变量 | 内容 | 说明 |
| --- | --- | --- |
| `FLOMO_AUTH_JSON` | 控制台输出的整份 JSON | **推荐**，保留 deviceId / platform / deviceModel |
| `FLOMO_AUTH_FILE` | 鉴权 JSON 的**路径** | 只读引用，不复制进配置目录；适合挂载 secrets |
| `FLOMO_TOKEN` | 裸 token 或整份 JSON | 最简，deviceId 自动生成 |
| `FLOMO_HOME` | 配置目录路径 | 与文件凭据配合使用 |

解析顺序：`FLOMO_AUTH_JSON` → `FLOMO_AUTH_FILE` → `FLOMO_TOKEN` → 配置目录下的 `auth.json`。
**环境变量优先于文件**——自动化里显式注入会压过磁盘上的旧凭据，避免"以为换了 token 其实用的是旧文件"。

环境变量提供的凭据一律**只读**：

- 不写 `auth.json`、不写 `verifiedAt`、不创建目录，配置目录可以只读挂载
- 跳过启动时的联网预检（省一次请求）；凭据失效时实际请求会返回 AUTH 错误，健康检查交给 `flomo doctor`
- 契约缓存写不进去也只告警，不影响本次运行（容器 / 只读挂载已实测）

MCP 配置示例（凭据放 env，进程零交互）：

```json
{
  "mcpServers": {
    "flomo": {
      "command": "node",
      "args": ["C:/Users/你/Desktop/Codex/flomo-cli/dist/cli/index.js"],
      "env": {
        "FLOMO_AUTH_JSON": "{\"accessToken\":\"...\",\"deviceId\":\"...\",\"platform\":\"Web\",\"deviceModel\":\"Edge\"}"
      }
    }
  }
}
```

MCP 侧可直接依赖的契约：

- **stdout 恒为一份 JSON**：成功 `{ ok, command, result, meta }`，失败 `{ ok: false, command, result: null, error }`
  （仅 `--version` 与 `--content-only` 是纯文本）
- 退出码：`0` 成功、`1` 业务错误或部分失败、`2` 用法错误、`3` 鉴权失效、`4` 网络错误、`5` 契约漂移
- stderr 只承载交互式提示、`--visible` 进度与告警；加 `--human` 会把人类可读文本（含参数错误的 usage）一并写 stderr
- 凭据来自环境变量时不会产生任何交互提示（`setup` 的引导只在既无凭据、又无输入时出现）
- 启动前健康检查：`flomo doctor --json`，其中 `checks[]` 里 `name === "auth"` 会写出当前凭据来源

补充：`flomo setup --token -` 也支持从标准输入读（裸 token 或整份 JSON），方便脚本用管道写入配置目录；
而纯环境变量模式根本不需要写配置目录。

## 使用

只有一个命令 `flomo`，按用途分两组：

- **笔记读写**：`list` / `get` / `search` / `write` / `delete`（恒为 JSON 输出）
- **设置与诊断**：`setup` / `auth` / `doctor` / `tag`（默认人类可读，加 `--json` 走同一套信封）

```powershell
flomo setup               # 首次设置：取 token
flomo doctor              # 自检：凭据 / 契约 / 连通性
flomo list                # 列出最近 50 条笔记（正文已去壳）
flomo auth login          # 备选：打开浏览器手动登录并保存凭据
```

### 笔记命令

输出统一为 JSON 信封：成功 `{ ok: true, command, result, meta }`，失败 `{ ok: false, command, result: null, error }`。

| 命令 | 说明 |
| --- | --- |
| `list [count]` | 列出笔记，默认最近 50 条；`count` 可传数字或 `all`（`--list 200` / `--list all` 等价） |
| `get <id...>` | 按笔记 ID 精确获取，支持多个 ID |
| `search <keyword...>` | 内部读取全部笔记后做关键词匹配；**无命中时 `result` 为 `null`** |
| `write` | 写入：**不带 ID 时新建**（写入后回读校验），带 ID 时追加；`--replace` 整体替换 |
| `delete <id...>` | 删除笔记，支持多个 ID |

通用开关：

| 开关 | 说明 |
| --- | --- |
| `--raw` | 输出服务端原始 HTML 内容，不做任何修改 |
| `--content-only` | 只输出正文，不做 JSON 结构化（多条之间空行分隔） |
| `--dry-run` | 只输出内部请求计划与预览，不发起写操作 |
| `--visible` | 把内部处理过程打印到 stderr（默认完全黑箱，stdout 只有 JSON） |

```powershell
flomo list                          # 最近 50 条
flomo list 200                      # 最近 200 条
flomo list all                      # 全部
flomo get MjU4MTA0MjM0              # JSON，正文已去壳
flomo get MjU4MTA0MjM0 --raw        # 原始 HTML
flomo get MjU4MTA0MjM0 --content-only
flomo search "你好"                 # 无命中 → { "ok": true, "result": null, ... }
flomo search 关键词 --visible        # 显示内部读取与匹配过程
flomo write --context "新笔记内容"                    # 无 ID → 新建
flomo write --id MjU4MTA0MjM0 --context "追加内容"
flomo write --id id1,id2 --context "批量追加"          # 逗号或重复 --id
flomo write --id MjU4MTA0MjM0 --context "整体替换" --replace
flomo write --id MjU4MTA0MjM0 --context - < note.md   # 从 stdin 读内容
flomo delete id1 id2
flomo delete id1 --dry-run          # 只预览将被删除的内容
```

### write 的输入规则

- `--id` 可重复传入，也支持逗号分隔（`--id a,b`）；**不给 ID 就是新建笔记**
- `--context` 是写入内容，传 `-` 表示从 stdin 读取
- 位置参数写法仍然兼容：`write a "内容"`（a 是 ID）、`write a b "内容"`（a、b 是 ID）、`write "内容"`（新建）
- 只给 ID 不给内容 → 用法错误（退出码 2），不会静默什么都不做
- 写入后一律**回读校验**：结果体现在 `result[].verified`，不一致会记入 `meta.failures` 并让退出码为 1
- 新建时 `result[].id` 与 `meta.createdIds` 给出新笔记 ID

批量语义：任一项失败会在 `meta.failures` 列出原因并让退出码为 `1`；全部失败时返回 `ok: false`。

退出码：`0` 成功、`1` 业务错误或部分失败、`2` 用法错误、`3` 鉴权失效、`4` 网络错误、`5` 契约提取失败。

## 契约自检

```powershell
npm run check:contract   # 从线上 bundle 提取 api_key/盐值/基址，对比内置默认值并刷新缓存
flomo doctor             # 凭据 / 契约 / 接口连通性自检
```

## HTML 去壳

网页端编辑器保存的笔记内容是 HTML（如 `<p>正文</p>`），CLI 会把结构剥掉，只留下正文：

```powershell
flomo list                 # result[].content 默认就是去壳后的正文
flomo get <id>             # 同上
flomo get <id> --raw       # 需要原始 HTML 时才用
flomo get <id> --content-only   # 只要正文，便于管道：> note.md
```

转换规则：块级标签转换行、`<br>` 转换行、列表项转 `- `、`<hr>` 转带空行的 `---`；链接保留文本并附上 URL；图片转成 `[图片]` / `[图片：alt]`；HTML 实体（含 `&#39;`、`&#x27;` 这类数字实体）还原成字符。

去壳只作用于**读取**：`list` / `get` / `search` 默认返回纯文本，`--raw` 才会拿到原始 HTML。写入（`write`）不会改写你没要求改的内容；追加时若笔记本身是 HTML，会包装成新的 `<p>` 段落。

## 配置目录与首次启动

解析顺序：`--data-dir` → 环境变量 `FLOMO_HOME` → `<包目录>/.flomo/`。

首次启动行为：

- 配置目录里没有 `auth.json` → 直接返回 AUTH 错误（退出码 3），消息里给出 `flomo setup` 指引，不会偷偷创建任何文件
- 已有 `auth.json` → 先调用一次 `/user/me` 测试可用性，并把结果（`verifiedAt`、账号信息）写回文件
- 校验结果 12 小时内有效，期间不再重复请求；token 过期时校验失败并提示重新获取
- 笔记命令的 `--dry-run` 承诺不发请求，因此跳过这次联网校验

```
.flomo/
  auth.json        登录凭据（access_token、device_id 等）
  state.json       Playwright storageState（备用）
  contract.json    缓存的 api_key / 签名盐值 / 接口基址
  profile/         浏览器持久化资料目录
  logs/
```

`auth.json` 与 `profile/` 等价于活跃登录凭证。写入时会尽力收紧权限（Windows `icacls`、POSIX `chmod 600`），`.gitignore` 已排除整个 `.flomo/`。

## 已知限制

- 仅支持单账号；多账号请用 `FLOMO_HOME` 或 `--data-dir` 隔离。
- 暂不支持图片上传（`files` 字段会照原样返回，但不能写入）。
- 关键词搜索要按页拉取全部笔记后在本地匹配，笔记多时较慢（`--visible` 可看进度）。
- 接口来自逆向，flomo 改版可能导致功能失效；`flomo doctor --refresh-contract` 可重新校准。
