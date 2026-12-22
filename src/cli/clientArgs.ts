/** Help of the developer package (`d365-fno-mcp`): the commands it has, nothing of the operator package. */
export const CLIENT_HELP_TEXT = `d365-fno-mcp <command> [options]

Commands:
  setup [--non-interactive] Create a .env configuration file. It asks how you will use it:
                            local only (your custom models, no hosted server), or a hosted server plus your
                            custom models. Deploying a hosted server needs the operator package.
      --mode <local|hosted> local: index only your custom models here. hosted: use a hosted server too
      --custom-dir <dir>    Folder with your custom models (both modes)
      --index-path <path>   Where to keep the local index (local; default ./.d365/custom_index.db)
      --standard-index <file>  Index of the standard application the gateway answers from (both modes). Without it, setup
                            offers ~/.d365/standard_index.db when index-standard has built it
      --hosted-url <url>    Hosted MCP endpoint, https:// unless loopback (hosted)
      --hosted-api-key-file <file>  File holding your developer key (hosted; preferred)
      --hosted-api-key <key>        Your developer key (hosted; visible in the process list, so prefer the file)
      --force               Replace an existing .env
  install-guidance          Write the files AI clients read first, so they call the d365-fno tools: an instruction
                            block in .github/copilot-instructions.md (or CLAUDE.md), the xpp-developer agent and
                            the d365-xpp-code and d365-code-lookup skills. Only when you run it; a file it did not
                            write is never replaced, and in an existing instruction file only its own block changes
      --client <name>       copilot (Visual Studio 2026, VS Code, Copilot CLI; default), claude, or all
      --repo <dir>          Repository root to write into (default: the current folder, which must be a git root)
      --user                Write your personal files in the home folder instead (every repository)
      --dry-run             List what would change, change nothing
      --remove              Take the block and the files it wrote away again
      --force               Replace or remove files it did not write
      --no-skills           Leave the skills out (and take away skill files it wrote): the server serves them to
                            clients that load skills from MCP servers, such as Claude Code and VS Code
  gateway                   Start the local gateway on 127.0.0.1: your custom models are indexed here, and
                            merged with the hosted server's standard index when D365_HOSTED_MCP_URL is set
  connect                   Serve MCP on stdin/stdout and forward to the running gateway, for clients that start
                            a command instead of calling a URL (the Copilot agent plugin uses it). Finds the
                            gateway and its token itself; set D365_GATEWAY_URL and D365_GATEWAY_TOKEN to override
  doctor                    Check the gateway settings and the hosted server (exit 1 on failure)
  help                      Show this help
  version                   Show the version

Options:
  -h, --help                Show help
  -v, --version             Show version

Flags accept --flag, --flag=value, and --flag value forms.
`;
