# Documentation

Start with the row that matches what you are doing.

## By role

| I am… | Read first | Then |
| --- | --- | --- |
| **A developer** using the tools from my editor | [User and administrator guide](user-and-admin-guide.md#for-developers) | [Visual Studio extension](visual-studio-extension.md), [Hybrid gateway](hybrid-gateway.md), [Local agents](local-agents.md), [Copilot plugin](copilot-plugin.md) |
| **An operator** deploying or running the hosted service | [Deployment guide](deployment-guide.md) | [Operations runbook](operations-runbook.md), [Hosted deployment](hosted-deployment.md), [infra/README](../infra/README.md) |
| **A contributor** changing the code | [CONTRIBUTING](../CONTRIBUTING.md) | [Technical reference](technical-reference.md), [Architecture](architecture.md), [AGENTS.md](../AGENTS.md) |
| **A reviewer** (security, compliance, architecture) | [Responsible AI and security FAQ](responsible-ai-faq.md) | [SECURITY.md](../SECURITY.md), [Technical reference: security model](technical-reference.md#9-security-model), [Azure resource guide](azure-resource-guide.md) |
| **An AI agent** installing it for someone | [llms-install.md](../llms-install.md) | [llms.txt](../llms.txt), [AGENTS.md](../AGENTS.md) |

## All documents

### Using it

| Document | Contents |
| --- | --- |
| [README](../README.md) | Features, configuration table, CLI reference, tool list, optional data imports, troubleshooting |
| [User and administrator guide](user-and-admin-guide.md) | Connecting, which tool answers what, access control, troubleshooting by symptom |
| [Visual Studio extension](visual-studio-extension.md) | Installing, connection model, custom models, adding generated files to the project, building from the agent |
| [Hybrid gateway](hybrid-gateway.md) | Hosted standard index + local custom index: setup, routing table, privacy, failure modes |
| [Local agents](local-agents.md) | Prebuilt GitHub Copilot and Claude Code agents and how to register the servers |
| [Copilot plugin](copilot-plugin.md) | The d365-fno agent plugin for the GitHub Copilot app, Copilot CLI and VS Code: install, `connect`, what was tested |
| [Developer package README](client-readme.md) | The `d365-fno-mcp-client` package |

### Building and running it

| Document | Contents |
| --- | --- |
| [Deployment guide](deployment-guide.md) | Every topology end to end, CI/CD configuration, verification, release, rollback, pause and teardown |
| [Operations runbook](operations-runbook.md) | Routine tasks, alerts and their responses, incident procedures, index and key operations, secret rotation, recovery |
| [Hosted deployment](hosted-deployment.md) | Trust zones, index lifecycle, acquisition worker configuration, API settings, developer keys |
| [Azure infrastructure](../infra/README.md) | What `main.bicep` creates, cost profiles, roles, deployment and rollback, worker schedule |
| [Azure resource guide](azure-resource-guide.md) | Why each Azure service was chosen, phase-by-phase build-out, scaling and cost drivers |
| [Azure artifact contract](azure-artifact-contract.md) | Bundle layout, manifest, validation, pointer promotion and rollback |
| [Moving the repository](moving-the-repository.md) | What to update when the GitHub owner or name changes |

### How it works

| Document | Contents |
| --- | --- |
| [Technical reference](technical-reference.md) | Components, source layout, data model, index lifecycle, HTTP interface, MCP surface, security model, observability, extending |
| [Architecture](architecture.md) | Runtime picture, open findings and the cleanup plan |
| [Production readiness](production-readiness.md) | Verified evidence and the work remaining before production claims |
| [Responsible AI and security FAQ](responsible-ai-faq.md) | Data handled, network calls, what the AI can and cannot change, accuracy limits |

### Planning and history

| Document | Contents |
| --- | --- |
| [Roadmap](roadmap.md) | Feature phases and their status |
| [Performance, features and intelligence plan](plan-performance-features-intelligence.md) | Tracks A–C: performance, features, ranking and grounding |
| [CHANGELOG](../CHANGELOG.md) | Every user- or operator-visible change |
| `superpowers/specs`, `superpowers/plans` | Design specs and implementation plans for individual features |
