# BLACK_STAR

BLACK_STAR 是一个面向 macOS 的本地任务管理器，用来在一台机器上管理多个 Codex 工作区。

它更适合研究、CTF、黑盒分析这类工作流。每个任务都可以拥有：

- 独立工作目录
- 独立 Codex 会话
- 本地 transcript / memory 流程
- 浏览器里的轻量任务面板

这个项目目前仍然是实验性质，适合作为本地操作工具，不适合宣传成生产级 supervisor。

## 当前状态

- 平台：macOS 优先
- 运行方式：仅本机
- 会话模型：`bridge` 与 `legacy` 混合兼容
- 成熟度：实验性

## 功能

- 创建和管理多个 Codex 任务
- 每个任务拉起一个独立工作区
- 在前端查看 transcript、告警和会话元数据
- 对当前任务发送消息和快捷语句
- 持久化本地任务配置和运行态
- 支持 `ctf_memory.md` 这类记忆文件工作流

## 依赖

- macOS
- Node.js
- Python 3
- 本机已安装并可直接调用的 `codex` CLI

## 安装

```bash
npm install
```

## 启动

```bash
npm start
```

然后访问：

```text
http://localhost:3017
```

## 重要运行目录

这些目录属于本地运行数据，不应该提交到仓库：

- `.black_star/`
- `workspaces/`
- `.backup/`

它们已经写进 `.gitignore`。

## 仓库结构

```text
public/
  app.js
  index.html
  styles.css
server.js
task_terminal_bridge.py
package.json
package-lock.json
README.md
README.zh-CN.md
SECURITY.md
SECURITY.zh-CN.md
```

## 这个项目不是什么

- 不是 SaaS 服务
- 不是通用分布式任务系统
- 不是硬化后的生产级 supervisor
- 不是跨平台桌面应用

## 安全提醒

- 不要提交真实工作区、transcript、memory 文件
- 不要提交 `.black_star/` 运行态
- 不要在 issue / PR 里公开敏感目标、token 或研究成果

## 安全说明

见：

- [SECURITY.md](./SECURITY.md)
- [SECURITY.zh-CN.md](./SECURITY.zh-CN.md)

## 开源整理白板

当前这次开源整理的工作白板在：

- [OPEN_SOURCE_WHITEBOARD_EN.md](./OPEN_SOURCE_WHITEBOARD_EN.md)
- [OPEN_SOURCE_WHITEBOARD_ZH.md](./OPEN_SOURCE_WHITEBOARD_ZH.md)

## License

本项目采用 [MIT License](./LICENSE)。
