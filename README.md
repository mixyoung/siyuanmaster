# SiYuanMaster

[简体中文](README.zh-CN.md) · [Marketplace guide](BAZAAR.md) · [Download](https://github.com/mixyoung/siyuanmaster/releases/latest) · [Report an issue](https://github.com/mixyoung/siyuanmaster/issues)

**Ask an AI assistant to find the source in your SiYuan notes. Choose which notebooks it can use and what it can change.**

For a weekly report, give your assistant access to the project log and keep your journal private. Ask for this week’s decisions with links to the original notes. After checking the sources, you can let it append the decisions you choose to your report.

SiYuanMaster runs inside SiYuan and connects to a trusted AI client through SiYuan’s built-in Model Context Protocol (MCP) endpoint. Bring your own client and model. You don’t need a separate Node.js or Python service.

## Things to try

| Task | Ask your assistant |
| --- | --- |
| Trace a decision | “When did we move the pilot to Friday? List the relevant notes in order, link to each source and flag any gaps.” |
| Review a folder | “Read every note under User Interviews. Rank recurring problems by frequency and tell me how many notes you covered and which ones remain unread.” |
| Edit one paragraph | “Revise only the second paragraph under Next week. Show me the original and your draft, then wait for my approval.” |
| Organize notes | “Suggest titles and destinations for my interview notes. List any child documents that would move. Leave the notes and tags unchanged for now.” |

## Connect for the first time

Requires **SiYuan 3.8.1 or later** on desktop or in a desktop browser. Advanced operations depend on your SiYuan version, enabled native capabilities and permissions.

1. **Install.** Search for **SiYuanMaster** under **Settings → Bazaar → Plugins**, install it and enable it. For a manual install, extract `package.zip` into `<workspace>/data/plugins/siyuanmaster/` with `plugin.json` directly inside that folder.
2. **Choose a notebook.** Open SiYuanMaster in the right dock and choose **打开完整设置** (full settings). Keep **只允许选中的笔记本** (allow selected notebooks only) and select one test notebook. The list starts empty.
3. **Start with read-only access.** Under **Agent 操作权限**, allow search and read, deny every other operation and leave additional grants off. Save and wait for **策略已就绪** (policy ready) in the dock.
4. **Connect your client.** Choose **复制接入配置** (copy connection settings) and add the connection to a client that supports Streamable HTTP. The default URL is `http://127.0.0.1:6806/mcp`. Adjust the port if necessary, configure credentials as described below and refresh the tool list.

> **Check the scope first.** Send the following request. If the result differs from your selection, check the connection and policy before going further.
>
> Use only SiYuanMaster tools. Check the current policy and list the notebooks you can access. Don’t read any note bodies or write anything.

### Client configuration

- **Codex** users can merge the `[mcp_servers.siyuanmaster]` section from the [sample configuration](docs/codex-siyuanmaster.toml) into an existing config. Set `SIYUANMASTER_AUTH_HEADER` to the complete header value, consisting of `Token`, one space and your SiYuan API token. The sample uses `enabled_tools` to limit this connection to plugin tools.
- **Other MCP clients** can use the configuration copied from the dock. The placeholder `${SIYUAN_API_TOKEN}` stands for the token alone. Check whether your client expands environment variables or use its credential store. Keep tokens out of prompts and source control.

**The policy applies only to SiYuanMaster tools.** SiYuan’s MCP endpoint can also expose native administrator tools. Use a trusted client and restrict it to tools prefixed with `plugin__siyuanmaster__`. A client using a cloud model may send retrieved text to the model provider.

### Connected but can’t find notes?

- **No SiYuanMaster tools.** Check that this workspace trusts the Bazaar, SiYuanMaster is enabled under the downloaded plugins and SiYuan is outside safe mode. Read SiYuan’s risk notice before trusting the Bazaar. Refresh the client’s tool list.
- **Tools appear but no notebooks are listed.** Check that the notebook is open and the dock shows **策略已就绪**. If the settings were saved but the kernel hasn’t confirmed them, refresh the status first.

## When you want to allow changes

These are the initial settings once you select a notebook. Its policy covers all documents and descendants, with no per-document exceptions.

| Default | Operations |
| --- | --- |
| Allow | Search, read, create, append |
| Ask first | Update, rename, move |
| Deny | Move between notebooks, delete, export |

- **Editing.** Full-note replacements and block edits take a snapshot and recheck the version before writing, then read back the result. If the outcome is uncertain, inspect the note before trying anything else.
- **Organizing.** Moves and renames start with a preview. The client should use the one-time token only after you approve the change. Optional batch tagging applies to the named document. Children that move with a parent keep their tags.
- **Activity.** The audit log keeps operation metadata for 30 days by default and omits note bodies. External and workspace-wide actions require additional approval. Some services may charge fees.

## Integration and development

The plugin registers 35 base tools, 31 domain tools and one operation guide. Get the exact names, including hash suffixes, from `tools/list`. Start with `get_policy` and `list_accessible_notebooks`. Use `operation_guide` for actions and parameters available on the current host.

| Goal | Guide |
| --- | --- |
| Teach an assistant to search, read a whole folder or verify edits | [Agent instructions](agent-skill/SKILL.md) |
| Work with attachments, databases, PDFs, history or exports | [Permissions](docs/domain-tools.zh-CN.md) · [Workflows](docs/plugin-workflows.zh-CN.md) · [Parameter reference](docs/official-matrix.zh-CN.md) (Chinese) |
| Migrate older settings, build the plugin or run tests | [Development and verification](docs/development.md) |

## Fundev AI community

Scan the left code with WeChat or the right code with Feishu. [View the bundled image](fundev-community-qr.jpg)

![Fundev AI community QR codes for WeChat on the left and Feishu on the right](https://raw.githubusercontent.com/mixyoung/fundev/main/docs/assets/fundev-community-qr.jpg)

[MIT license](LICENSE) · [Source code](https://github.com/mixyoung/siyuanmaster)
