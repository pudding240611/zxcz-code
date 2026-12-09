# Contributing to zxcz Code

Report bugs or propose changes in the [fork issue tracker](https://github.com/pudding240611/zxcz-code/issues). For bugs, include the commit or version, operating system, and steps to reproduce. For sensitive reports, follow the [security policy](.github/SECURITY.md).

Use the [development guide](docs/operations/00_development.md) for setup.

## Pull Request 规则 / Pull Request Guidelines

本仓库主分支为 `main`，并接入了自动化双模型交叉复核（Webhook 去抖窗口 180 秒，自动跳过 Draft PR）。为了减少重复触发、提升评审质量并加快合入，请遵循以下规范：

### 1. 拆分与归并粒度

- **同主题小改动请归并**：同一主题/同一模块下关联紧密的小修复、样式/文案调整、小幅增强，建议合并为 **1 个 PR**，减少碎片 PR 数量与重复触发审查。
- **独立大功能请拆分**：跨模块、逻辑独立的大功能，或涉及高风险变更（数据库迁移、认证/权限、安全红线、协议契约）请拆分为独立 PR，避免单次 diff 过大影响审查质量与按功能回滚。
- **建议变更规模**：有效业务代码改动（不含测试）尽量控制在 `500` 行以下（`size:XS` ~ `size:L`）。如确实达到或超过 `500` 行，请在 PR 描述中说明原因并给出分模块阅读指引。

### 2. Draft PR 与审查触发时机

- **开发阶段请先开 Draft PR**：在 Draft 状态下可以任意多次 push、运行 CI 和修复问题，不会触发自动化双模型审查。
- **就绪后再点 `Ready for review`**：确认自测与基础检查通过后再转为非 Draft，尽量让每个 PR 只触发一次完整审查。
- **响应评审意见时**：若有多个修改点，建议在本地改完并验证后一次性 push（或先切回 Draft，改齐后再标为 Ready），避免连续多次零碎提交触发重复复核。

### 3. 标题、描述与验证要求

- **标题格式**：使用清晰的 Conventional Commits 风格，例如 `fix(web): ...`、`feat(server): ...`、`docs: ...`。
- **目标分支与合并方式**：所有变更须通过 PR 合入 `main`（禁止直接推送或强推 `main`），仓库默认使用 `Squash and merge`。
- **验证说明**：在 PR 描述中写明用户可见变化、运行的聚焦测试命令与实际结果（并说明未能验证的范围）；涉及界面变更请附脱敏截图，涉及动效/时序交互请附短视频，严禁提交密钥、个人隐私数据或临时测试产物。
- **外部贡献合并**：外部贡献者的 PR 会先经过自动化审查给出意见，再由维护者人工确认后合并。

---

This independently maintained project is based on T3 Code. Contributions directly to the upstream project follow its [own guidelines](https://github.com/pingdotgg/t3code/blob/main/CONTRIBUTING.md).
