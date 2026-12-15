# 对话文件路径 / ConversationFilePath

在 Antigravity 原生会话操作菜单（顶栏 `⋮` 菜单与左侧会话列表菜单）底部追加两项快捷操作，零 Agent 参与、零第三方依赖：

- **打开对话文件路径**：在系统文件管理器中高亮选中目标对话记录文件。
- **复制对话文件路径**：将该文件的本地绝对路径写入系统剪贴板。
- **悬停路径提示**：鼠标指向以上任一菜单项时，在菜单左侧或右侧自适应展开显示完整目标路径。

## 路径定位顺序

1. `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript_full.jsonl`（完整明文对话记录，优先高亮选中）
2. `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`（精简明文记录回退）
3. `~/.gemini/antigravity/conversations/<id>.db`（活跃对话主库）
4. `~/.gemini/antigravity/conversations_archive/<id>.db`（归档对话库）
5. `~/.gemini/antigravity/brain/<id>/`（尚未生成日志时的工作目录）
6. `~/.gemini/antigravity/conversations/`（兜底根目录）

## 安装与启用

1. 安装插件到全局插件目录（二选一）：
   - CLI 安装：`agy plugin install https://github.com/neavo/AntigravityConversationFilePathPlugin`
   - 手动克隆：`git clone https://github.com/neavo/AntigravityConversationFilePathPlugin.git ~/.gemini/config/plugins/ConversationFilePath`
2. 确保 Antigravity 以开启 Electron 远程调试端口（`DevToolsActivePort`）的方式启动（若已安装并运行 `Obsidian Prism`，端口已自动就绪）。
3. 在 Antigravity 的 **Customizations** 页面启用 `ConversationFilePath` 及其 Sidecar；停用时自动清理注入节点，卸载直接删除插件目录即可。

## 本地测试

```bash
node --test sidecars/daemon/main.test.mjs sidecars/daemon/inject.test.mjs
```
