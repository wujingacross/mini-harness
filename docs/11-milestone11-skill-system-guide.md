# Milestone 11: 动态技能系统与渐进式扩展加载 (Dynamic Skill System)

> **对标官方最新模块**: `@deepseek-ai/dsh-skill`、`@deepseek-ai/dsh-skill-filesystem`、`@deepseek-ai/dsh-tool-skill`  
> **核心目标**: 在不预先向 System Prompt 堆砌海量长文本的前提下，通过**本地目录优先级扫描**、**渐进式索引披露（Progressive Disclosure）**、**`skill` 按需加载工具**以及**双调用权限策略（`modelInvocable` / `userInvocable`）**，让 Agent 按需获取专业领域指令与脚本资源。

---

## 1. 核心架构与模块化职责

```
src/skill/
├── types.ts       # SkillSummary, SkillDefinition, SkillInvocationPolicy, renderSkillContent, SkillError
├── registry.ts    # ctx.skills (SkillRegistry): 多 Provider 聚合、按 rank 去重、按 cwd 缓存与 skills/change 失效
├── filesystem.ts  # FileSystemSkillProvider: 零依赖 YAML Frontmatter 解析与项目/用户目录优先级扫描
├── tool.ts        # skill({ name }) 加载工具 + agent/pre-step 渐进式目录注入 & /skill-name 手势识别
└── index.ts       # Cordis 插件统一装配入口
```

---

## 2. 目录发现与优先级覆盖规则

本地文件系统 Provider 按 **Rank 从小到大（高优先级覆盖同名低优先级）** 依次扫描：

| Rank | Source | 扫描路径 | 说明 |
| :--- | :--- | :--- | :--- |
| `100` | `project-dsh` | `<projectRoot>/.dsh/skills` | 项目级 `.dsh` 技能根目录（沿 `.git` 向上查找） |
| `200` | `project-agents` | `<projectRoot>/.agents/skills` | 项目级标准 `.agents/skills` 目录 |
| `250` | `runtime` | `ctx.skills.register(...)` | 代码运行时注册的动态技能 |
| `300` | `custom` | `Config.customSkillDirs` | 自定义配置目录 |
| `400` | `user-dsh` | `~/.dsh/skills` (`$DSH_HOME/skills`) | 用户级 `.dsh` 技能（自动跳过 `.system`） |
| `500` | `user-agents` | `~/.agents/skills` (`$DSH_AGENTS_HOME/skills`) | 用户级公共技能目录 |
| `600` | `bundled` | `Config.bundledSkillDir` | 打包内置技能目录 |

* **格式支持**：同时支持目录包（`<dir>/SKILL.md`，其 `resourceBase` 指向该技能目录）与单文件（`<name>.md`，`resourceBase` 指向根目录），并支持符号链接。
* **命名校验**：强制要求 kebab-case（`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`）。

---

## 3. 双调用策略与渐进式披露时序

Frontmatter 通过两个标准布尔字段独立控制模型与用户两条调用面（拒绝已废弃的 camelCase 历史键名）：

| Frontmatter 配置 | `modelInvocable` | `userInvocable` | 行为表现 |
| :--- | :---: | :---: | :--- |
| （默认省略） | `true` | `true` | 既暴露给模型目录/工具，也允许用户 `/skill-name` 直接触发 |
| `disable-model-invocation: true` | `false` | `true` | 不进入 `skill/catalog`，模型调用 `skill()` 被拒绝；仅用户 `/skill-name` 可触发 |
| `user-invocable: false` | `true` | `false` | 暴露给模型按需调用，用户正文中的 `/skill-name` 当作普通文本处理 |

```mermaid
sequenceDiagram
    participant User as UserClient
    participant Loop as AgentLoop
    participant PreStep as SkillPreStepHook
    participant Registry as SkillRegistry
    participant Tool as SkillTool

    User->>Loop: 发送消息 ("请用 /deploy-check 检查发布")
    Loop->>PreStep: agent/pre-step
    PreStep->>Registry: snapshot({ cwd })
    Registry-->>PreStep: 返回仅含 modelInvocable 的摘要目录
    PreStep->>Loop: 必要时追加 skill/catalog (仅含 name + description)
    PreStep->>PreStep: 识别用户手势 /deploy-check
    PreStep->>Registry: get("deploy-check")
    PreStep->>Loop: 校验 userInvocable 后追加 skill/invoked (<skill_content>)
    Loop->>Loop: deriveMessages() 投影发往大模型
    Note over Loop,Tool: 若模型自行匹配到目录中的技能，则调用 skill({ name }) 工具加载正文
```

### 摘要去重与压缩自愈
* `skill/catalog` 记录基于条目内容计算的 SHA-256 `digest`：只要可用技能目录未发生变化，后续轮次/步进不会重复注入；
* 当技能集合变更并触发 `skills/change`（或 `invalidateCache()`）时，自动注入增量更新提示（`update: true`）；
* 若 [`CompactionEngine`](../src/compaction/engine.ts) 在压缩历史时遮蔽（`shadowedSeqs`）了早期的 `skill/catalog` 事件，下一步 `agent/pre-step` 会自动探测到“当前活跃窗口缺少目录”并重新建立索引。

---

## 4. Web 控制台集成

* **服务端接口**：[`WebServer`](../src/web/server.ts) 新增 `GET /api/skills`，返回当前工作区发现的技能清单及完整性标志；创建新会话时默认记录 `workspaceDir` 作为会话 `cwd`。
* **前端交互**：
  * [`FloatingInputArea.tsx`](../web/src/components/FloatingInputArea.tsx) 左下角 `+` 按钮升级为**指令与技能菜单**（列出 `/plan`、`/plan off`、`/compact` 及所有 `userInvocable` 技能）；
  * [`TrajectoryStream.tsx`](../web/src/components/TrajectoryStream.tsx) 屏蔽内部 `skill/catalog` 系统索引防止刷屏，将 `skill/invoked` 渲染为精巧的激活徽章，并为 `skill` 工具调用展示专属卡片；
  * [`EventReplayView.tsx`](../web/src/components/EventReplayView.tsx) 完整保留 `skill/catalog` 与 `skill/invoked` 不可变事件审计与摘要展示。

---

## 5. 自动化测试验证

[`tests/skill-system.spec.ts`](../tests/skill-system.spec.ts)（5 项核心测试）全面覆盖：
1. Zero-dep YAML Frontmatter 多行折叠与元数据解析；
2. `.dsh/skills > .agents/skills > runtime > user` 目录优先级覆盖与 `.system` 过滤；
3. `disable-model-invocation` 与 `user-invocable` 双调用策略隔离及 `deriveMessages()` 投影顺序；
4. 摘要去重、变更增量刷新（`update: true`）与压缩遮蔽后的自动重建；
5. `GET /api/skills` HTTP 接口契约。
