# 开源白板

## 定位

这个项目更像：

- 本地 `Codex` 任务管理器
- macOS 优先
- 面向单机、多工作区、带会话记忆的研究/CTF 工作流

不适合直接宣传成：

- 通用跨平台任务编排器
- 稳定生产级 supervisor

## 能公开的核心

- `server.js`
- `task_terminal_bridge.py`
- `public/`
- `package.json`
- `package-lock.json`
- `.gitignore`

## 绝对不要直接传 GitHub 的内容

- `.black_star/`
  这里有运行态、任务索引、会话元数据
- `workspaces/`
  这里是你的真实工作目录、记忆、脚本、研究结果
- `workspaces.zip`
- `.backup/`
- `node_modules/`
- `__pycache__/`
- `.DS_Store`

建议先整体搬到仓库外的私有目录，例如：

- `~/Archives/black-star-private/`

## 上传前的真实阻塞项

### 1. 会话管理逻辑还不够干净

- `bridge` 会话和 `legacy` 会话两套逻辑并存
- 自动模式、快捷语句、前端发送，历史上都出过不一致
- 进程状态、会话状态、告警状态不是完全统一的状态机

### 2. 管理器生命周期不稳定

- `node server.js` 当前仍依赖本机运行方式
- 后台常驻、重启恢复、崩溃恢复，没有正式 supervisor

### 3. 平台耦合太强

- 明显依赖 macOS
- 依赖 `open`
- 依赖 Terminal / AppleScript / TTY 行为

### 4. 运行态和产品逻辑耦合太重

- `server.js` 过大
- 任务存储、进程恢复、前端 API、Clash/本机辅助逻辑都混在一起

### 5. 缺测试

- 现在基本靠人工回归
- 上传开源前至少要有：
  - 基本 API smoke test
  - 任务状态恢复 test
  - 前端轮询不崩 test

## 开源前最小整理方案

### A. 代码层

先做到这 5 件事：

1. 去掉所有个人工作区数据和会话数据
2. 把 `.gitignore` 扩完整
3. 把 `server.js` 按模块拆开
4. 明确只支持 macOS，别假装跨平台
5. 补一个最小可运行 demo 状态

### B. 文档层

至少补这些：

- `README.md`
- `README.zh-CN.md`
- `SECURITY.md`
- `LICENSE`
- `docs/architecture.md`

### C. 仓库结构

建议最终结构像这样：

```text
public/
docs/
server.js
task_terminal_bridge.py
package.json
package-lock.json
.gitignore
README.md
README.zh-CN.md
SECURITY.md
LICENSE
```

## README 里必须写清楚的事

- 这是本地工具，不是 SaaS
- 当前只支持 macOS
- 依赖本机已安装 `codex`
- 默认会创建工作区和会话文件
- 不负责你的研究内容安全隔离

## SECURITY 里必须写清楚的事

- 不要把 `workspaces/` 提交进仓库
- 不要把 `.black_star/` 提交进仓库
- 不要把真实会话 transcript、token、目标数据放进 issue / PR

## 我对“现在能不能直接开源”的判断

可以开源，但不该原样直接传。

至少要先做：

1. 清私有文件
2. 补 README/README.zh-CN/SECURITY
3. 把当前已知的会话管理坑收一轮
4. 明确项目定位是“实验性本地工具”

## 建议发布顺序

1. 先搬走私有目录
2. 再清理仓库内容
3. 再补文档
4. 再做一次本地 smoke test
5. 最后初始化 GitHub 仓库并上传
