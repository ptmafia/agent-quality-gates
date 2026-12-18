# Agent Coding Quality Gates（可直接贴入项目 CLAUDE.md / AGENTS.md / .cursorrules）

写完或改完代码、准备汇报完成或提 PR 前，必须执行本项目的机械质量门禁，直到退出码为 0：

- TypeScript 项目：`npx pt-ts-verify --changed-only`（对比主分支用 `--diff-base origin/main`）
- Python 项目：`pt-py-verify --changed-only`（对比主分支用 `--diff-base origin/main`）

执行纪律：
1. 看到报错直接按报错里的「替代方案」修改根因，不要讨价还价，也不要靠加裸 `@ts-ignore` / `eslint-disable` / `# type: ignore` / `# noqa` 压制告警。
2. 确属第三方库类型缺陷等极少数例外，必须在压制注释后用 `-- <具体原因>` 写明依据。
3. 门禁未通过或单测未实际跑绿前，不得声称任务完成。
