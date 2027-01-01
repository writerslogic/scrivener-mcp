### Scrivener MCP

<img align="left" width="96" src="assets/logo.png" alt="Scrivener MCP logo">

Connect your Scrivener novels, screenplays and manuscripts to Claude, ChatGPT and other AI
assistants. Your assistant can open, read, edit, analyze and search a project directly, with no
exporting or copy-pasting.

<br clear="left">

[![CI](https://img.shields.io/github/actions/workflow/status/writerslogic/scrivener-mcp/ci.yml?branch=main&label=CI)](https://github.com/writerslogic/scrivener-mcp/actions/workflows/ci.yml)
[![CodeQL](https://github.com/writerslogic/scrivener-mcp/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/writerslogic/scrivener-mcp/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://img.shields.io/ossf-scorecard/github.com/writerslogic/scrivener-mcp)](https://securityscorecards.dev/viewer/?uri=github.com/writerslogic/scrivener-mcp)
[![npm](https://img.shields.io/npm/v/scrivener-mcp.svg)](https://www.npmjs.com/package/scrivener-mcp)
[![License](https://img.shields.io/badge/license-AGPL--3.0--only-blue)](https://github.com/writerslogic/scrivener-mcp/blob/main/LICENSE)

<p align="center">
  <a href="#install">Install</a> &middot;
  <a href="#what-you-can-do">What You Can Do</a> &middot;
  <a href="#all-tools">All Tools</a> &middot;
  <a href="#guides">Guides</a> &middot;
  <a href="#requirements">Requirements</a> &middot;
  <a href="#contributing">Contributing</a>
</p>

---

> **You:** Open my novel and analyze the pacing in Chapter 12.
>
> **Claude:** _Opens the .scriv project, reads Chapter 12, runs pacing analysis._ The first half
> moves well, but the middle stalls: a three-page internal monologue starting at paragraph 14 kills
> the momentum you built in the confrontation scene. Consider cutting it to a paragraph and moving
> the backstory to Chapter 8.

![Scrivener MCP capability map: project and document management, local search, persistent memory and story bibles, AI writing, craft analysis, continuity, relationships, goals, dashboards, automation, reviewed edits, and publishing.](assets/infographics/capability-map.png)

## Install

### Mac and Windows app: Draftbridge for Scrivener, $9.99

**[Draftbridge for Scrivener](https://buy.stripe.com/28EaEP2PA2PSaEW1Onc7u00)** connects Scrivener
MCP to your AI apps with one click, shows your projects, and repairs the connection after an app
update. No Terminal, no Node.js, no settings files. It works with Claude Desktop, Claude Code, the
ChatGPT desktop app, Codex, Cursor, VS Code, LM Studio and Grok Build, and on a Mac also with BoltAI
and Raycast. One-time $9.99, for up to 3 computers, Mac or Windows in any mix. Both apps are signed by
WritersLogic.

| Computer | Download |
| --- | --- |
| Mac with Apple silicon, macOS 14 or later | [Draftbridge-latest.dmg](https://updates.writerslogic.com/draftbridge/Draftbridge-latest.dmg) |
| Mac with Intel, macOS 14 or later | [Draftbridge-latest-x64.dmg](https://updates.writerslogic.com/draftbridge/Draftbridge-latest-x64.dmg) |
| Windows 10 or 11, 64-bit | [Draftbridge-latest-setup.exe](https://updates.writerslogic.com/draftbridge/windows/Draftbridge-latest-setup.exe) |

Or use a package manager:

```bash
brew install --cask writerslogic/tap/draftbridge                          # Mac with Apple silicon
scoop bucket add writerslogic https://github.com/writerslogic/scoop-bucket  # Windows
scoop install draftbridge
```

<p align="center">
  <picture><source media="(prefers-color-scheme: dark)" srcset="assets/draftbridge/ready-dark.png"><img src="assets/draftbridge/ready-light.png" alt="Draftbridge showing Claude Desktop and BoltAI connected, Connect Grok, and the Scrivener projects it found" width="380"></picture>
  &nbsp;
  <picture><source media="(prefers-color-scheme: dark)" srcset="assets/draftbridge/purchase-dark.png"><img src="assets/draftbridge/purchase-light.png" alt="The Draftbridge purchase window" width="300"></picture>
</p>

The app is closed source and pays for development. The server, setup tool and Claude Desktop
extension in this repository are free and open source. See the
[Mac](./docs/install-mac.md) and [Windows](./docs/install-windows.md) install guides and the
[FAQ](./docs/faq.md).

### Free: Claude Desktop extension or command line

For Claude Desktop on an Apple silicon Mac, download the `.mcpb` extension from the
[latest release](https://github.com/writerslogic/scrivener-mcp/releases/latest) and open it. For any
other client or computer, install [Node.js](#requirements) and run:

```bash
npm install -g scrivener-mcp
npx scrivener-setup
```

Setup finds and configures Claude Desktop, Claude Code, the ChatGPT desktop app, Codex, Cursor, VS
Code, LM Studio, BoltAI, Raycast and Grok Build, then confirms the server starts. Restart the client
afterwards. For anything else, point the client at `npx scrivener-mcp` as a stdio server; the
[client setup guide](./docs/CLIENT_SETUP.md) has a snippet for each.

<details>
<summary><strong>Homebrew, Docker and other ways to install</strong></summary>

```bash
brew install writerslogic/tap/scrivener-mcp                  # Homebrew (macOS)
npm install -g writerslogic/scrivener-mcp                    # latest main from GitHub
claude mcp add -s user scrivener -- npx scrivener-mcp        # Claude Code, by hand
```

Docker:

```bash
docker build --platform linux/amd64 -t scrivener-mcp https://github.com/writerslogic/scrivener-mcp.git
docker run --platform linux/amd64 -i --rm -v /path/to/your/projects:/projects scrivener-mcp
```

The image is Linux x64 only, because Narrative Lens has no Linux ARM64 or musl binary; ARM hosts run
it through Docker's amd64 emulation. It runs as the non-root `node` user, which needs read and write
access to the mounted projects.

The server is also listed on the [official MCP Registry](https://registry.modelcontextprotocol.io) as
`io.github.writerslogic/scrivener-mcp`, for clients that install from it.

</details>

## What You Can Do

Start each conversation by opening a project: _"Open my Scrivener project at
`~/Documents/My Novel.scriv`"_, _"Discover my Scrivener projects"_, or on macOS _"Use the project I
have open in Scrivener"_. If Scrivener has unsaved changes in that project, save or close it there
first, or the two can write over each other.

- **Manage your manuscript.** Read chapters, create and move scenes, update synopses, labels and
  status, take snapshots, and review proposed edits before they are applied.
- **Analyze your writing.** Readability, pacing, rhythm, dialogue, repetition, filter words and
  foreshadowing, each finding tied to the passage it came from.
- **Revise your prose.** Cut filter words, strengthen verbs, vary sentences, show instead of tell,
  tighten dialogue.
- **Keep the story consistent.** Character profiles, plot threads, relationships and a story bible
  stay with the project, so a check months later still catches a contradiction.
- **Search by meaning.** Find passages by what they say, with exact quotations and locations. Runs
  locally; add an [embedding model](docs/editorial-workflows.md#find-passages-locally) for general
  semantic search.
- **Compile and export.** Markdown, HTML, JSON, DOCX, EPUB and PDF, with optional
  [C2PA Content Credentials](docs/content-credentials.md).

Everything except AI-written text and interpretation runs on your computer without an API key. For
those, set a key for Anthropic, OpenAI or OpenRouter, or use a client that
[shares its own model](https://modelcontextprotocol.io/docs/concepts/sampling). See
[AI providers and keys](docs/getting-started.md#environment-variables). Your assistant's provider still sees
[the passages it reads](docs/faq.md#does-the-ai-see-my-whole-book).

## All Tools

84 tools, described in the [tool reference](docs/tools.md).

| Group | Tools |
| --- | --- |
| **Project** | `open_project`, `discover_projects`, `detect_open_project`, `get_structure`, `refresh_project`, `close_project`, `verify_project_integrity`, `get_compile_settings`, `get_manuscript_briefing`, `list_snapshots`, `read_snapshot`, `compare_snapshot`, `create_snapshot` |
| **Documents** | `get_document_info`, `read_document`, `write_document`, `review_changes`, `manuscript_dashboard`, `create_document`, `update_document`, `move_document`, `delete_document` |
| **Search** | `search`, `semantic_search`, `search_passages`, `find_mentions`, `list_trash`, `restore_document`, `read_annotations` |
| **Analysis** | `analyze_document`, `analyze_change_impact`, `story_dependencies`, `check_consistency`, `continuity_findings`, `analyze_writing_style`, `check_plot_consistency`, `suggest_improvements`, `enhance_content`, `generate_content`, `set_writing_goal`, `get_writing_goals`, `set_writing_preferences`, `get_writing_preferences`, `collect_feedback`, `analyze_manuscript_local`, `analyze_narrative_annotations`, `analyze_craft_local`, `check_continuity_local`, `analyze_foreshadowing_local`, `measure_voice_drift_local`, `analyze_opening_local`, `check_style_local`, `find_repetition_local`, `analyze_rhythm_local`, `analyze_dialogue_tags_local`, `manuscript_style_report_local` |
| **Compile & Export** | `compile_documents`, `export_project`, `read_result`, `export_manuscript`, `get_statistics`, `generate_marketing_materials` |
| **Content Credentials** | `c2pa_capabilities`, `sign_content_credentials`, `validate_content_credentials` |
| **Memory** | `remember`, `manage_series`, `story_bible`, `recall` |
| **Relationships** | `add_relationship`, `find_relationships`, `discover_connections`, `character_network`, `get_entity_references`, `find_orphaned_entities`, `suggest_connections` |
| **Background Jobs** | `queue_document_analysis`, `queue_project_analysis`, `get_job_status`, `get_queue_stats`, `editorial_workflow`, `cancel_job` |
| **Discovery** | `list_skills`, `use_skill` |

## Built With

The local analysis and search come from our own open-source libraries, which also work on their own:

- **[Warm](https://github.com/writerslogic/warm)**: passage search and memory, combining keyword
  ranking with local vectors.
- **[Narrative Lens](https://github.com/writerslogic/narrative-lens)**: readability, pacing, voice,
  foreshadowing and continuity analysis.
- **[BluePencil](https://github.com/writerslogic/bluepencil)**: line edits, echoes, rhythm and
  dialogue tags.
- **[Narrative Graph](https://github.com/writerslogic/narrative-graph)**: the characters, speakers,
  events and scenes that Narrative Lens and BluePencil work from.

## Guides

- **Start:** [first session](./docs/getting-started.md#first-successful-editorial-session),
  [Mac](./docs/install-mac.md), [Windows](./docs/install-windows.md),
  [client setup](./docs/CLIENT_SETUP.md), [troubleshooting](./docs/troubleshooting.md),
  [FAQ](./docs/faq.md)
- **Write:** [writing with AI](./docs/writing-with-ai.md),
  [editorial workflows](./docs/editorial-workflows.md), [export presets](./docs/export-presets.md),
  [Content Credentials](./docs/content-credentials.md)
- **Reference:** [tools](./docs/tools.md), [Scrivener compatibility](./docs/SCRIVENER_COMPATIBILITY.md),
  [`.scriv` file format](./docs/scrivener-format.md), [token use](./docs/token-optimization.md),
  [architecture](./docs/architecture.md), [runtime policy](./docs/forward-compatibility.md)

## Requirements

- **Scrivener 3** projects (`.scriv`).
- **Node.js 22.12.0 or newer**, with Node 24 recommended. The server warns if your release is missing
  security patches.
- **macOS** (Intel or Apple silicon), **Windows** x64, or **Linux** x64 with glibc.
- Optional: an Anthropic, OpenAI or OpenRouter key for AI features, and Neo4j for advanced graph
  queries.

## Why This One?

Our column describes the current server. The others come from each project's own docs, package and
advertised tools, last read on **2026-10-22**, where "no" means undocumented. Repository figures were
refreshed on <!-- comparison-refreshed -->2026-12-28<!-- /comparison-refreshed -->.

<details>
<summary><strong>Compare Scrivener MCP servers</strong></summary>

<!-- comparison-start -->

| Feature | **scrivener-mcp** | [jiayun](https://github.com/jiayun/scrivener-mcp) | [TwelveTake](https://www.npmjs.com/package/@twelvetake/scrivener-mcp) | [Scrivener Assistant](https://github.com/elnino1/scrivener-assistant) | [ricopicone](https://github.com/ricopicone/scrivener-mcp) | [zaphodsdad](https://github.com/zaphodsdad/scrivener-mcp) |
|---------|:-:|:-:|:-:|:-:|:-:|:-:|
| Public MCP tools | 84 | 30 | 22 | 38 | 18 | 10 |
| Manuscript access | read/write | read/write | read/write | read-only; writes sidecar data/metadata | read-only by default; opt-in content/notes/synopsis writes | read-only |
| RTF handling | formatted reads; fidelity-preserving span writes | reads/writes document content | reads/writes document content | converts RTF to text; manuscript read-only | RTF-to-text reads; snapshot-protected content writes | converts RTF to text; read-only |
| Built-in writing analysis | readability, pacing, style, emotion, AI critique | readability, style, sentiment | continuity comparison | agent-driven five-point review workflow | no dedicated analysis tool | no dedicated analysis tool |
| Content generation/enhancement | generation + 12 targeted enhancement types | no | no | brainstorm/draft agent workflow | no | no |
| Local semantic retrieval | local concept vectors, BM25 and quoted passages | no | no | no | no | no |
| Continuity/project memory | persistent memory + consistency checks | persistent notes + consistency checks | mention/description comparison | world bible, story state, characters, locations, review history | no persistent memory | no persistent memory |
| Relationship tooling | persistent relationships, networks, reference graph; optional Neo4j | no | no | human-editable relations data | no | no |
| Token optimization | progressive skill loading, compact output, paged reads | no documented equivalent | no documented equivalent | no documented equivalent | scoped binder/chapter reads | scoped overview/read tools |
| Export / compilation | Markdown, HTML, JSON, DOCX, EPUB, PDF | compile + whole-draft export | PDF | saves AI drafts; no manuscript export documented | no | no |
| Windows support | native CI verified; synthetic projects | yes (prebuilt binary) | yes | not documented | not documented | yes |
| Installation | npm, Homebrew, Docker, or the Draftbridge app for Mac and Windows | crates.io, prebuilt binary, or source | npm package (deprecated) | MCPB or source | source / `uv` | source / `pip install -e` |
| License | AGPL-3.0 / commercial dual-license | MIT | MIT | MIT | not declared | MIT |
| Repository/package status | weekly activity; npm `0.17.0` | occasional activity | removed from npm | monthly activity | occasional activity; no releases | repository unavailable |
| Community | ⭐ 86 · 27 forks | ⭐ 7 | source repository unavailable | ⭐ 1 | ⭐ 0 | unavailable |

<!-- comparison-end -->

Generated from [`docs/comparison.yml`](./docs/comparison.yml); edit claims there, not here.

</details>

Scrivener's own **Sync to External Folder** with any file-access MCP server also works for occasional
help with prose. It leaves out the binder structure, metadata, snapshots and compile settings, and
edits reach the project only at the next sync.

## Contributing

```bash
git clone https://github.com/writerslogic/scrivener-mcp.git
cd scrivener-mcp
npm install
npm run dev
npm test
```

See the [contributing guide](./CONTRIBUTING.md) and the
[open issues](https://github.com/writerslogic/scrivener-mcp/issues). Help is especially welcome with
[test coverage](https://github.com/writerslogic/scrivener-mcp/issues/18),
[documentation](https://github.com/writerslogic/scrivener-mcp/issues/25), Windows paths and Scrivener
2 projects. Report vulnerabilities privately through [SECURITY.md](./SECURITY.md).

## License

AGPL-3.0 &copy; [WritersLogic, Inc.](https://github.com/writerslogic) A
[commercial license](./COMMERCIAL_LICENSE.md) is available for proprietary integration.

Scrivener is a trademark of Literature & Latte Ltd. This project is independent and is not
affiliated with, endorsed by, or sponsored by Literature & Latte.

---

Also from WritersLogic: **[WritersProof](https://writersproof.com)** witnesses your keystrokes, pauses
and revisions as you write, then seals them into tamper-evident, independently verifiable evidence
that you wrote it.

<p align="center">
  <a href="https://glama.ai/mcp/servers/writerslogic/scrivener-mcp">
    <img src="https://glama.ai/mcp/servers/writerslogic/scrivener-mcp/badges/card.svg" alt="scrivener-mcp MCP server"/>
  </a>
</p>

<p align="center">
  <a href="https://github.com/writerslogic/scrivener-mcp">GitHub</a> &middot;
  <a href="https://www.npmjs.com/package/scrivener-mcp">npm</a> &middot;
  <a href="https://github.com/writerslogic/scrivener-mcp/issues">Issues</a> &middot;
  <a href="./CHANGELOG.md">Changelog</a>
</p>
