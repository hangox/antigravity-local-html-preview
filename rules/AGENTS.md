# 本地 HTML 预览联动规则

当在 Antigravity 中生成或向用户展示本地 `.html` 预设计稿、原型页或可视化报告（如 `output/design/*.html`、`output/qa-reports/**/*.html`）时：

- 除提供本地 `file://` 路径外，优先直接调用 `local-html-preview_preview` MCP Server 的 `preview_html` 工具（传入 `filePath` 和可选的 `workspaceDir`）在右侧辅助面板直接打开该 HTML 预览；
- 若用户需要手动打开或切换面板，可提示其从右侧辅助面板顶部 `+` 菜单打开 **Local HTML Preview**；
- 这样用户无需切换到外部浏览器，即可在 Antigravity 右侧辅助面板预览网页，并通过 `Comment (C)` / `Quote (⌘L)` 或「标注元素」把批注直接作为 pill 挂到聊天输入框上方。
