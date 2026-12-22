# Local agents for GitHub Copilot and Claude Code

The repo ships four ready-made agents that run on your own machine. Each one uses this server's
tools and the Microsoft Learn MCP server:

| Agent | Use it for | Can edit files |
| --- | --- | --- |
| `xpp-developer` | Questions about the code base; drafting CoC, table/class extensions, SysOperation jobs, data entities; best-practice and field-access checks | Yes, after you agree |
| `performance-reviewer` | Analyzing Trace Parser captures, read from your own machine by the `d365-trace-analysis` skill | No |
| `security-reviewer` | Roles, duties, privileges, access paths, segregation of duties, least-privilege drafts, converting Security configuration exports to AOT | No |
| `release-planner` | What a service update or a planned feature changes, and the customizations to retest | No |

The same agents come in two formats, generated from [`agents/source/`](../agents/source):

- GitHub Copilot custom agents: [`agents/github-copilot/*.agent.md`](../agents/github-copilot), for VS
  Code, Copilot CLI, and other IDEs that support custom agents.
- Claude Code subagents: [`agents/claude-code/*.md`](../agents/claude-code).

None of the agents can use `write_table_extension` or `apply_table_extension_change`.

## 1. Have a server to connect to

Connect to a hosted API that serves an Azure-promoted index, or run the
[hybrid gateway](hybrid-gateway.md) in front of that hosted API so the agents also see your custom
models (see "Option: the hybrid gateway" below and the [Quick start](../README.md#quick-start)). You
can also run `serve` yourself [from a mounted bundle store](deployment-guide.md#c-self-hosted-container).
The clients connect to the authenticated Streamable HTTP endpoint; they do not launch a local server
process.

## 2. Register the two MCP servers

Use exactly these server names: **`d365-fno`** and **`microsoft-learn`**. The agents' tool lists are
prefixed with them (`d365-fno/search_symbols`, `mcp__d365-fno__search_symbols`), so a different
name leaves an agent without tools. Point `d365-fno` at the server's `/mcp` URL:
`http://127.0.0.1:3000/mcp` for a `serve` on your machine (default `MCP_PORT`), or the hosted HTTPS URL and
personal API key from your operator. The examples use the hosted form.

**VS Code**: `.vscode/mcp.json` in your X++ workspace. **Visual Studio**: `.mcp.json` next to the
solution, same shape.

```json
{
  "inputs": [
    {
      "id": "d365-mcp-api-key",
      "type": "promptString",
      "description": "D365 FnO MCP API key",
      "password": true
    }
  ],
  "servers": {
    "d365-fno": {
      "type": "http",
      "url": "https://<app>.azurewebsites.net/mcp",
      "headers": { "X-API-Key": "${input:d365-mcp-api-key}" }
    },
    "microsoft-learn": {
      "type": "http",
      "url": "https://learn.microsoft.com/api/mcp"
    }
  }
}
```

**GitHub Copilot CLI**: `~/.copilot/mcp-config.json` (or `/mcp add` inside the CLI).

```json
{
  "mcpServers": {
    "d365-fno": {
      "type": "http",
      "url": "https://<app>.azurewebsites.net/mcp",
      "headers": { "X-API-Key": "${D365_MCP_API_KEY}" },
      "tools": ["*"]
    },
    "microsoft-learn": { "type": "http", "url": "https://learn.microsoft.com/api/mcp", "tools": ["*"] }
  }
}
```

**Claude Code**: `.mcp.json` in the project root (shared with the team), or run
`claude mcp add` with `--scope user`.

```json
{
  "mcpServers": {
    "d365-fno": {
      "type": "http",
      "url": "https://<app>.azurewebsites.net/mcp",
      "headers": { "X-API-Key": "${D365_MCP_API_KEY}" }
    },
    "microsoft-learn": { "type": "http", "url": "https://learn.microsoft.com/api/mcp" }
  }
}
```

The agents work the same way against a local or [hosted server](hosted-deployment.md#client-connection).

### The roadmap server (optional)

`release-planner` and the `d365-release-impact` skill read planned features from Microsoft's public
[Release Communications MCP server](https://learn.microsoft.com/microsoft-365/admin/manage/mrc-mcp), which needs no
sign-in. Register it as **`microsoft-roadmap`**, next to the other two. Without it the agent covers only what Microsoft
Learn says about each version, and tells you so.

```json
"microsoft-roadmap": { "type": "http", "url": "https://www.microsoft.com/releasecommunications/mcp" }
```

It is a third-party service: never put custom names into a roadmap search.

### Option: the hybrid gateway

A hosted server knows only standard metadata, so an agent connected to it alone cannot see your
custom tables, extensions, Chain of Command classes or labels. The [hybrid gateway](hybrid-gateway.md)
runs on your machine, indexes your custom models into a separate local index, forwards every other
call to the hosted server and merges the two where both matter. Start it with `npm run gateway`
(see [Setup](hybrid-gateway.md#setup) for the variables) and register **the gateway** as `d365-fno`
instead of the hosted URL. The agents need no change: the gateway offers the hosted tools under the
same names, plus `local_index_status`.

```json
{
  "mcpServers": {
    "d365-fno": {
      "type": "http",
      "url": "http://127.0.0.1:3101/mcp",
      "headers": { "Authorization": "Bearer ${D365_GATEWAY_TOKEN}" }
    },
    "microsoft-learn": { "type": "http", "url": "https://learn.microsoft.com/api/mcp" }
  }
}
```

This is the Claude Code form. For VS Code, Visual Studio and Copilot CLI, use the shapes above with
the gateway's URL and `Authorization: Bearer <token>` in place of `X-API-Key`; the gateway prints
the VS Code and Visual Studio form when it starts, and [the gateway guide](hybrid-gateway.md#4-point-the-agent-at-the-gateway)
shows all four. The token is in `.d365/gateway-token` beside the local index unless you set
`D365_GATEWAY_TOKEN`. Keep one `d365-fno` entry in a client at a time.

Custom names that an agent puts into
tool arguments can reach the hosted server; read the gateway's
[privacy section](hybrid-gateway.md#privacy) and consider `D365_GATEWAY_PRIVATE_PREFIXES`.

## 3. Install the guidance (recommended)

A client only answers from the index when it calls the tools, and server instructions alone do not make it: GitHub
Copilot CLI drops them unless started with `--allow-all-mcp-server-instructions`, VS Code does not list them as
supported, and Visual Studio starts MCP tools disabled. Every client does read its instruction file and its skills.
`install-guidance` writes them, and only when you run it:

```bash
# from the root of your X++ repository
d365-fno-mcp install-guidance                 # Visual Studio 2026, VS Code, Copilot CLI
d365-fno-mcp install-guidance --client all    # and Claude Code
d365-fno-mcp install-guidance --user          # personal files in your home folder, for every repository
d365-fno-mcp install-guidance --dry-run       # list what would change
d365-fno-mcp install-guidance --remove        # take it all away again
d365-fno-mcp install-guidance --no-skills     # everything but the skills (your client loads them from the server)
```

(`d365-fno-mcp-server install-guidance` in the operator package.) It writes:

| What | Copilot (`--client copilot`) | Claude Code (`--client claude`) | Personal (`--user`) |
| --- | --- | --- | --- |
| Always-on instructions: call the d365-fno tools first, which tool answers what | a block in `.github/copilot-instructions.md` | a block in `CLAUDE.md` | `~/.copilot/copilot-instructions.md`, `~/.claude/CLAUDE.md` |
| The `xpp-developer` agent | `.github/agents/xpp-developer.agent.md` | `.claude/agents/xpp-developer.md` | `~/.copilot/agents`, `~/.github/agents` (Visual Studio), `~/.claude/agents` |
| Skills `d365-xpp-code` (writing X++ for a business process) and `d365-code-lookup` (questions about existing code) | `.github/skills/<name>/` | `.claude/skills/<name>/` | `~/.copilot/skills`, `~/.claude/skills` |
| Skill `d365-bp-findings` (the compiler's best-practice findings, read from your build's logs by a PowerShell script) | same | same | same |
| Skill `d365-trace-analysis` (slow code from a Trace Parser database, read by a PowerShell script) | same | same | same |
| Skill `d365-release-impact` (what a version or a planned feature means for your custom code) | same | same | same |

In an instruction file that already exists it adds or replaces only its own block between the
`BEGIN/END d365-fno-mcp guidance` markers. It never replaces or removes a file it did not write unless you pass
`--force`, and exits with 2 when it skipped one. Without `--repo` it writes only into the root of a git repository.
Run it again after an upgrade to update the files, and commit them so the team gets them.

The installed Copilot agent has no `tools` list, so every enabled tool is available to it: Visual Studio names tools
differently from VS Code and Copilot CLI, and a list written for one can leave the agent without the d365-fno tools in
the other. The files in `agents/github-copilot/` keep their lists for a manual copy (below).

Visual Studio 2026 reads custom agents from 18.4 and skills from 18.5. In Copilot Chat, use agent mode, open the
**Tools** panel and enable the d365-fno tools: they start disabled, and the instructions tell the model to say so
when it has no d365-fno tools instead of answering from memory.

### Skills from the server

The server and the gateway also serve the skills over MCP, through the
[Skills extension](https://modelcontextprotocol.io/extensions/skills/overview) (`io.modelcontextprotocol/skills`). A
client that loads skills from servers gets them by connecting, always the copy that matches the server it talks to,
with nothing installed. The gateway serves its own copy, in hosted and in local mode. Support differs by client (as of
December 2026):

| Client | Loads skills from the server |
| --- | --- |
| Claude Code | Yes (2026-07-28 protocol; not in `claude -p`). Team and Enterprise plans: off for servers you add yourself until an admin sets `disableDirectMcpSkills` to `false`, or until it turns on by default on 21 January 2027. Shown as `d365-fno:<skill>`. |
| VS Code with GitHub Copilot | Yes, from 1.147 (`chat.agentHost.mcpSkills.enabled`); asks once per server. |
| GitHub Copilot CLI | Only in experimental mode; the consent prompt stops a `-p` run. |
| Visual Studio 2026 | No. |

So `install-guidance` still writes the skill files by default. If your client lists each d365 skill twice (once
installed, once from the server), run it again with `--no-skills`: it leaves the skills out and takes away the skill
files it wrote earlier, but keeps the instructions block and the agent, which still matter. A skill file you wrote
yourself is left as it is.

To check how well a client answers with and without the guidance, run [`npm run eval:answers`](../evals/answers/README.md).

## 4. Or copy the agents by hand

| Client | Shared with the repo | Just for you |
| --- | --- | --- |
| VS Code, Copilot CLI | `.github/agents/` in your X++ repo | `~/.copilot/agents/` (CLI) or your VS Code user profile |
| Claude Code | `.claude/agents/` in your X++ repo | `~/.claude/agents/` |

```bash
# from a clone of this repo, into your X++ repo
cp agents/github-copilot/*.agent.md <xpp-repo>/.github/agents/
cp agents/claude-code/*.md          <xpp-repo>/.claude/agents/
```

On Windows, use `Copy-Item` with the same paths. After `npm install -g`, the files are also in the
package's `agents/` folder (`npm root -g` shows where).

If your Visual Studio version doesn't support custom agent files yet, paste the body of
`agents/source/xpp-developer.md` (the part after the front matter) into
`.github/copilot-instructions.md`.

## 5. Use them

- **VS Code**: open Chat, choose the agent from the agent picker, and ask. For example, "What
  extends SalesTable and who calls its validateWrite?"
- **Copilot CLI**: `/agent` picks an agent in a session. `copilot --agent security-reviewer -p
  "Which roles can post vendor invoices?"` runs one prompt.
- **Claude Code**: ask for the agent by name, for example "Use the performance-reviewer agent on the
  latest trace". Claude Code can also pick it from the description. `/agents` lists the agents,
  and `claude --agent xpp-developer` starts a whole session as that agent.

Check the connection first: ask for `get_index_stats`. It should report your object counts, build
time and the application version the index describes (compare it with your local SDK). Through the gateway that is the hosted index's report; ask for `local_index_status` to
see the custom index and the hosted connection.

## Customize

Edit the files in `agents/source/`, then run `npm run build:agents` to regenerate both formats.
`npm test` fails if the generated files are out of date or an agent names a tool the server
doesn't have. Source front matter:

```text
---
name: my-agent                # lowercase-hyphenated; also the file name
description: One sentence.    # no double quotes
file-tools: read, search      # read, search, edit, run (a terminal, for a skill's script)
d365-tools: search_symbols, get_table_schema
learn-tools: microsoft_docs_search
roadmap-tools: get_recent_m365_roadmaps   # optional, see "The roadmap server"
---
Instructions in Markdown.
```

Keep each agent's tool list short: the model picks tools more reliably from a focused set. To let
an agent write a table extension through the server, add `write_table_extension` and
`apply_table_extension_change` to your own copy and start a `serve` of
your own from a mounted bundle store with `D365_ENABLE_WRITE_TOOLS=1`. The Azure server always refuses
write tools.

See also: [Responsible AI and security FAQ](responsible-ai-faq.md).
