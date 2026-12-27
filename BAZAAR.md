# SiYuanMaster

**Which notebooks can your AI assistant use? Which changes should it ask about first?** Choose notebooks in the right dock and set permissions for search, reading, editing, moving and more.

For example, select your project log and leave your journal private. Ask for the decisions from the last meeting, with dates and links to the original notes. Check the sources before deciding what to add to your weekly report.

SiYuanMaster connects your own AI assistant to SiYuan’s built-in MCP endpoint. You need a trusted client that supports Streamable HTTP and an AI model. Works with SiYuan 3.8.1 or later on desktop and in a desktop browser.

## Find your first note

1. Read SiYuan’s trust notice if this is your first time using the Bazaar. Install and enable the plugin. Open SiYuanMaster in the right dock and choose **打开完整设置** (full settings).
2. Select **只允许选中的笔记本** (allow selected notebooks only) and choose a test notebook. Its permissions cover all documents and descendants.
3. To try read-only access, allow only search and read under **Agent 操作权限**. Deny everything else and leave additional grants empty. Save and wait for **策略已就绪** (policy ready).
4. Click **复制接入配置** (copy connection settings). Add an MCP connection in your client and use its credential settings for the SiYuan API token. The default endpoint is `http://127.0.0.1:6806/mcp`. [View the Codex example](https://github.com/mixyoung/siyuanmaster/blob/main/docs/codex-siyuanmaster.toml)

Send this request to your assistant, substituting your own notebook name and search term.

> Use only SiYuanMaster. List the notebooks you can access. If Project Log is available, find the most recent note mentioning “team meeting”. Give me three key points and a link to the original. Make no changes.

## More ways to use it

- **Read a long document.** Start with an outline, then read a specific section. For a whole folder, you can check which documents remain unread.
- **Edit a report.** Ask for the original and a proposed revision, then change just the selected paragraph. Block edits check the version before writing and read back the result.
- **Organize your archive.** Preview moves and renames before approving them. Optional batch tagging adds tags to the named document. Children keep their own tags.

## Before granting access

**The initial allowlist is empty.** Once you select a notebook, search, read, create and append are allowed by default. Updates, renames and moves require approval. Cross-notebook moves, deletion and export are disabled by default.

**Permissions cover SiYuanMaster tools only.** Other native tools on the same endpoint may have administrator access. Limit your client to names starting with `plugin__siyuanmaster__` and use a client you trust to ask before acting. A cloud model may receive retrieved note content. Keep API tokens out of chat.

[Full guide](https://github.com/mixyoung/siyuanmaster/blob/main/README.md) · [Report an issue](https://github.com/mixyoung/siyuanmaster/issues) · [Release history](https://github.com/mixyoung/siyuanmaster/releases)

## Fundev AI community

Scan the left code with WeChat or the right code with Feishu. [View the latest QR codes](https://raw.githubusercontent.com/mixyoung/fundev/main/docs/assets/fundev-community-qr.jpg)

![Fundev AI community QR codes for WeChat on the left and Feishu on the right](./fundev-community-qr.jpg)
