# DSH 对话回收站

[![CI](https://github.com/xsfnb/dsh-conversation-recycle-bin/actions/workflows/ci.yml/badge.svg)](https://github.com/xsfnb/dsh-conversation-recycle-bin/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-247bbf.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A5%200.2.0--0-2f6f4f.svg)](#兼容性)

一个真正能"删除"本地对话的 DeepSeek Harness（DSH）插件，并且**可撤销**：对话被移进回收站，
保留 **7 天**可随时恢复，到期后由后台巡检永久删除。

DSH 自带的是**归档**，不是删除：归档只是把对话从列表里收起，字节还在磁盘上、还能再放回来，
并没有"让它彻底消失"的动作。这个插件补上这个动作，并在设置里给一个带倒计时的回收站面板。

English → **[README.md](README.md)**

![回收站面板](docs/preview.svg)

## 安装

要求 DSH Desktop `>= 0.2.0-0`（写在 `engines.dsh` 里；版本更低的 DSH 会拒绝安装，而不是半加载）。

```sh
git clone https://github.com/xsfnb/dsh-conversation-recycle-bin.git
```

1. 在 DSH 里打开 **设置 → 插件**，从本地目录安装这个 bundle（插件管理器的 `install_bundle`）。
   profile 会把它记成 `link:` 依赖，所以你可以直接改 clone 里的代码，之后在插件页把插件关掉再打开
   即可重载 Host 端。
2. 刷新页面（`F5`）：对话行尾出现垃圾桶按钮，**设置 → 对话回收站** 出现。
3. 想自己跑一遍检查：`npm test`（Node 22 以上，无依赖）。

卸载：在 **设置 → 插件** 里停用并移除该 bundle。回收站目录 `~/.dsh/conversation-recycle-bin`
是纯数据，不需要了就自己删。

## 三处入口

| 位置 | 作用 |
|---|---|
| 侧边栏对话行（悬停时行尾，归档/置顶旁边） | 垃圾桶按钮；点一次变红进入确认，再点一次才真正移入回收站 |
| **设置 → 对话回收站** | 列出回收站条目与剩余天数；恢复 / 永久删除 / 清空回收站 / 清理到期项 |
| 模型工具 `conversation_recycle_bin` | 同一份数据给模型用：`list`、`delete`、`restore`、`purge`、`purge_expired`、`empty` |

正在运行（Host 里还有活动 Agent 或活动会话条目）的对话一律拒绝移动，避免把日志从写入方
脚下抽走。

## 删除是怎么实现的

会话持久化这一层**没有删除 API**（`@deepseek-ai/dsh-session-persistence-jsonl` 的注释写着
"Nothing deletes session files"），所以插件在它下面一层工作，并且**从不改写 DSH 的数据文件**：

```text
~/.dsh/
  sessions/
    --D-project--/
      session-<id>/            ← 移入回收站时整个目录被搬走
        session.jsonl.zstd
  conversation-recycle-bin/    ← 回收站根目录（可配置）
    manifest.json              ← id、标题、原位置、移入时间、到期时间、字节数
    1700000000000-session-<id>/session.jsonl.zstd
```

* **移入回收站**：`rename()` 把该会话独占的目录搬进回收站，再记账。目录从持久化根目录消失，
  正是"对话不在列表里"的原因；别的东西一概不动。
* **恢复**：`rename()` 搬回清单里记录的原绝对路径（字节级不变）。
* **永久删除**：删掉回收站里的目录、清单条目，并（可选）删掉该会话的投影缓存行，避免标题/最后
  一条提问残留在 `storages/session_projcache`。
* **到期**：`expiresAt = trashedAt + retentionDays`。激活时扫一次，之后每 `sweepIntervalMinutes`
  扫一次，过期条目直接永久删除。

所有写操作串行在一条 promise 链上，清单通过"临时文件 + rename"原子写入，清单损坏时会隔离成
`manifest.json.bak-<时间戳>`，而不是让插件失败。

**不改写 `workspace.json`** 是刻意的：工作区注册表读取时会过滤掉已经解析不到的会话 id，所以留着
引用不会出现幽灵行；而它正是"恢复"能把对话放回原来工作区分组的原因。Host 还在运行时，侧边栏可能
要等一次页面刷新（或下一次列表变更）才不再显示该 id。

## 被拒绝时你会看到什么

拒绝是正常答复，不是故障：Host 返回 `{ ok: false, error: { code, message } }`，页面显示那句
话，永远不会出现"搬了一半"。

| 情形 | 状态码 | `code` | 页面提示 |
|---|---|---|---|
| 对话正开在主视图 | — | — | 该行不显示按钮（`useSessionRetainInfo(id, info => info.retainedBy.mainView > 0)`） |
| 对话在别处运行中（后台任务、子代理） | 409 | `session/live` | 正在使用中，先结束任务或切换对话 |
| 已经在回收站里 | 409 | `trash/duplicate` | 已在回收站中 |
| 磁盘上找不到该对话 | 404 | `session/not-found` | 可能被其他工具删除了 |
| 回收站里没有该条目 | 404 | `trash/not-found` | 条目已被清理 |
| 会话存储不是 JSONL 目录布局 | 415 | `persistence/unsupported` | 存储布局不同，拒绝搬运 |
| `sessionId` 缺失或含路径字符 | 400 | `request/invalid` | （界面不会发出这种请求） |
| POST 缺少 `x-dsh-plugin` 头 | 403 | `request/forbidden` | 只有非页面调用会碰到 |
| DSH 升级后接口复检失败 | 409 | `plugin/incompatible` | 列出缺失的接口名 |

每次拒绝还会在 Host 日志里留一行（`conversation-recycle-bin: 409 session/live — …`），
所以"点了没反应"事后可查。

## 配置

改 profile 补丁层（`~/.dsh/profiles/<profile>/cordis.patch.yml`）里这一行：

```yaml
- id: conversation-recycle-bin
  name: 'dsh-conversation-recycle-bin'
  config:
    retentionDays: 7             # 可恢复窗口，支持小数天
    sweepIntervalMinutes: 30     # Host 运行期间的清理频率（最小 1）
    purgeOnStartup: true         # 激活时先清一次到期项
    purgeProjectionCache: true   # 永久删除时顺带清投影缓存
    trashRoot: null              # null → <DSH_HOME>/conversation-recycle-bin
```

`trashRoot` 必须位于会话根目录之外：放在里面会被持久化扫描当成一个项目，插件会以
`config/invalid` 拒绝该配置。

## 动到哪些数据

* 每条被移入回收站的对话自己的目录（只搬，不改内容）；
* `<trashRoot>/manifest.json` 与 `<trashRoot>/compat.json`；
* 永久删除时，`<DSH_HOME>/storages/session_projcache/sessions/<id>.json`。

对话内容从不解析。没有网络请求、没有模型调用、不往会话里写任何事件。

<a id="兼容性"></a>
## 为什么 DSH 升级不会把它搞崩

三层，按顺序：

1. **`engines.dsh`**：版本不够的 DSH 装不上、也激活不了这个 bundle。
2. **激活即复检**：`index.js` 只探测自己真正用到的接口（`sessionPersistence.stat/list`、
   `webServer.register`）。每次激活都重跑一遍，所以桌面端升级后第一次启动就自检并把新版本号重新
   盖进 `<trashRoot>/compat.json`；接口没变就不需要你做任何事。
3. **失败只停写、不崩**：复检失败时插件仍然正常激活，但拒绝所有写操作（`plugin/incompatible`），
   设置页会列出变了哪几个接口。界面端还带 `apiVersion`，半更新状态会直接报版本不一致，而不是发出
   Host 答不上来的请求。

Host 端只 import Node 内置模块，界面端只 import React；两边都不 import 会随版本移动的 DSH 包，
通信走 Host 自己的 HTTP 路由，而不是生成式 Remote 命名空间——那是最容易在升级后炸的地方。

升级后的正常情况：启动一次 → 复检 → 重新盖章，什么都不用做。非正常情况有两个退路：

* 在 **设置 → 插件** 里把插件关掉再打开：重载 Host 端模块并重跑复检，不用重启客户端。
* 如果面板仍报缺接口，说明插件代码需要跟着改：让 agent 更新 `index.js`；在此期间写操作一直
  被拒绝，所以不会出现"删一半"的状态。

## 安全

页面通过 `/plugin-api/conversation-recycle-bin/*` 与 Host 通信。这些路由和 GUI 共用同一个
loopback HTTP 通道：GUI 的 cookie 门保护的是首页和 RPC 路由，而本插件的路由在本机无需 cookie
即可访问。这没有扩大权限——能调用它们的东西本来就能直接读 `~/.dsh`——而且通道绑定在 loopback
（`networkExposure: loopback`）。浏览器跨站滥用被挡了两道：写操作要求自定义头 `x-dsh-plugin`
（会强制触发一个服务端不批准的 CORS 预检），且响应不带 CORS 头，所以外部页面连回收站列表都读不到。

## 已知限制

* 主视图里打开的那条对话不显示垃圾桶按钮（`retainedBy.mainView > 0`），Host 也会拒绝移动任何
  仍活动的对话（`session/live`）——搬走日志会让打开它的页面失联。先切到别的对话，再在列表里删；
  设置页和模型工具遵循同一规则。
* 恢复的对话要刷新页面后才会重新出现在侧边栏——面板里有 **重新载入页面** 按钮。
* 界面语言在插件加载时读取 DSH 的 locale 服务；之后切换语言需要刷新页面。
* 投影缓存行是"尽力删除"：存储后端可能把内存副本保留到下次 Host 重启。
* 只支持 JSONL 持久化布局；其他后端会以 `persistence/unsupported` 拒绝，而不是猜着搬。
* 附件的内容寻址文件不会被回收；插件不做垃圾回收。
* 如果以后的 DSH 版本移除了 `sidebar.workspaces.session.row.action` 这个 slot，只有侧边栏按钮
  会消失；设置页和模型工具照常可用，因为 `ctx.slots.inject` 是等声明而不是直接失败。

## 开发

```sh
npm test                      # 两套冒烟测试
node tests/engine.smoke.mjs   # Host 引擎：路由、清单、到期清理、各类拒绝
node tests/client.smoke.mjs   # 界面端：注册、渲染、按钮调用
```

两套测试都用假的 Cordis 上下文和临时目录里的假持久化根，直接驱动真实的路由处理器、真实的模型
工具，以及一个很小的 React 替身——不碰真实 profile、不需要浏览器。CI 在 Windows 和 Linux 上、
Node 22 与 24 上各跑一遍。

| 文件 | 作用 |
|---|---|
| `index.js` | Host 端：`RecycleBin` 引擎、`/plugin-api` 路由、模型工具、兼容性探测 |
| `client.js` | 界面端：侧边栏行按钮 + 设置页 |
| `cordis.patch.yml` | bundle 插入的 Loader 行（保留天数、巡检频率、回收站目录） |
| `locale/*.json`、`docs/*`、`icon.svg` | 插件管理器元数据 |
| `tests/*.mjs` | 上面那两套冒烟测试 |

## 许可

[MIT](LICENSE) © 2026 xsfnb。与 DeepSeek 官方无关；这是一个社区插件，只使用 DSH 自身公开的
接口，不包含任何 DSH 代码。
