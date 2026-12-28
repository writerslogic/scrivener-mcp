# Tool Reference

The server's 84 tools by group. Your AI client also receives each tool's full description and input
schema, and `list_skills` lists the groups from inside a session.

MCP 2026-07-28 connections list every tool at once. On earlier protocol versions, tools load as they
are needed to save tokens: project tools at startup, document and search tools once a project is
open, and the rest through `use_skill`. Set `SCRIVENER_MCP_EAGER_TOOLS=1` to load everything up front.

## Project

| Tool | What it does |
| --- | --- |
| `open_project` | Open a .scriv project (accepts .scriv folders or .scrivx files) and make it active |
| `discover_projects` | Scan common locations for Scrivener projects when you don't know the path |
| `detect_open_project` | Detect the project currently open in the Scrivener app (macOS) so you don't need a path |
| `get_structure` | Browse the binder hierarchy (folders, documents, word counts) |
| `refresh_project` | Reload from disk after external edits |
| `close_project` | Close the active project and flush pending changes |
| `verify_project_integrity` | Read-only scan for structural problems (missing/duplicate UUIDs, unreadable content) |
| `get_compile_settings` | Read the project's compile formats and taxonomy: labels/statuses (with colors), collections, section types |
| `get_manuscript_briefing` | One "where am I?" snapshot: words vs. target (% to goal), document/status/label counts, longest/shortest documents |
| `list_snapshots` | List Scrivener snapshots (title, date) for one document or the whole project |
| `read_snapshot` | Read a snapshot's text as plain text, with word count |
| `compare_snapshot` | Diff a snapshot against the current document (or another snapshot): paragraphs added/removed and net word change |
| `create_snapshot` | Take a Scrivener-native snapshot of a document (restorable from Scrivener's own Snapshots browser) before editing |

## Documents

| Tool | What it does |
| --- | --- |
| `get_document_info` | Metadata for one document (title, type, word count, synopsis, label, status) |
| `read_document` | Read content; `format: "formatted"` for rich text, `offset`/`limit` to page long docs |
| `write_document` | Replace saved content with revision checks, native snapshots and disclosed formatting risks |
| `review_changes` | Propose, preview, selectively approve or reject, apply batches, recover and undo saved edits |
| `manuscript_dashboard` | Interactive binder, scene context, pacing, findings and review; text fallback for other clients |
| `create_document` | Create a new text document or folder |
| `update_document` | Change title and/or metadata (synopsis, notes, label, status, custom fields) |
| `move_document` | Reorganize within the binder |
| `delete_document` | Move to trash (reversible) |

## Search

| Tool | What it does |
| --- | --- |
| `search` | Literal full-text search across the active binder; `field: "title"` for titles, `scope: "trash"` for trash |
| `semantic_search` | Local concept-vector passage retrieval, with scores, context and source revisions; no API key |
| `search_passages` | Local keyword, bounded English concept, or hybrid retrieval with exact quoted evidence |
| `find_mentions` | Locate every occurrence of a specific name or term, with context |
| `list_trash` | List trashed documents |
| `restore_document` | Restore a document from trash |
| `read_annotations` | Read a document's comments and footnotes |

## Analysis

| Tool | What it does |
| --- | --- |
| `analyze_document` | Analyze complete saved text; `analysisTypes` steers provider issues, with explicit broad local fallback and revision checks |
| `analyze_change_impact` | Preview what replacing, removing or moving a saved scene would affect, with source evidence and no edits |
| `story_dependencies` | Record, list or remove causal, timeline and revelation dependencies between saved scene passages |
| `check_consistency` | Evidence-backed continuity report with source revisions, canon and inferred candidates |
| `continuity_findings` | Confirm, dismiss, resolve and recheck evidence-bound continuity findings |
| `analyze_writing_style` | Style-focused analysis |
| `check_plot_consistency` | Plot-thread consistency check |
| `suggest_improvements` | AI-generated improvement suggestions |
| `enhance_content` | Propose a complete saved-document rewrite with source revisions; maximum 12000 UTF-16 characters |
| `generate_content` | Generate prose from a prompt, saved-text excerpts and character profiles with revision-checked context |
| `set_writing_goal` | Set a word-count goal (daily, weekly, or whole project) with an optional target date |
| `get_writing_goals` | List goals with percent complete, words remaining, pace, and whether each is active, completed or missed |
| `set_writing_preferences` | Set author preferences (tone, complexity, length, POV, style guide) that steer AI output |
| `get_writing_preferences` | Show current preferences plus feedback insights and suggestions |
| `collect_feedback` | Record a rating/comment on an AI operation to inform those insights |
| `analyze_manuscript_local` | Local manuscript findings with exact evidence, author controls, coverage, persistent baselines and revision comparisons |
| `analyze_narrative_annotations` | Check author-supplied causality, knowledge, promises, subtext and other annotations against saved quotations |
| `analyze_craft_local` | Offline readability, grammar, syntax-tension, dialogue, and word-frequency report for one document (narrative-lens, no AI call) |
| `check_continuity_local` | Offline timeline and world-state continuity pass across the manuscript |
| `analyze_foreshadowing_local` | Offline setup/payoff tracking across scenes |
| `measure_voice_drift_local` | Compare a character's earlier vs later dialogue for voice drift |
| `analyze_opening_local` | Offline opening cues, source ranges and coverage; editorial quality remains unassessed |
| `check_style_local` | Line-edit one document for adverbs, filter words, hedges, clichés, passive voice, nominalizations, and personal tics, each with line and column (bluepencil, no AI call) |
| `find_repetition_local` | Echoes (a word reappearing within a window) and repeated phrases, with both locations |
| `analyze_rhythm_local` | Sentence-length distribution, monotonous runs, overlong sentences, and repeated openers |
| `analyze_dialogue_tags_local` | Dialogue ratio and every quoted line's tag classified as plain, showy, adverb-modified, or untagged |
| `manuscript_style_report_local` | Per-document style density across the manuscript with word-weighted means and outliers |

Manuscript comparisons include `comparisonBaseline.name` and its original `envelope`, alongside the
current result's `envelope`, so both saved source revisions remain identifiable after a baseline name
is reused.

**Enhancement types:** `eliminate-filter-words`, `strengthen-verbs`, `vary-sentences`,
`add-sensory-details`, `show-dont-tell`, `improve-flow`, `enhance-descriptions`,
`strengthen-dialogue`, `fix-pacing`, `expand`, `condense`, `rewrite`

## Compile & Export

| Tool | What it does |
| --- | --- |
| `compile_documents` | Combine documents; `mode: "structured"` compiles the Draft folder with the binder hierarchy as headings and honors "Include in Compile" (no AI), `mode: "intelligent"` for AI-optimized output |
| `export_project` | Write the manuscript to disk: Markdown, HTML, JSON inline, or DOCX, EPUB, PDF as a file |
| `read_result` | Retrieve large compiled/analysis results in bounded UTF-8 chunks without filesystem tools |
| `export_manuscript` | Preflight and export submission DOCX, beta-reader DOCX and validated EPUB presets |
| `get_statistics` | Project-level word/document/character counts |
| `generate_marketing_materials` | Draft synopsis, query letter, pitch, and related materials |

Intelligent compilation returns provider warnings, explicit quality availability, and saved-source
revisions. Rewrites require the complete source to fit 12000 UTF-16 characters; otherwise the
complete original is preserved. Quality opinions cover at most 4000 characters and identify that
coverage. Marketing generation reads the saved Draft by default; use `documentIds` to select a
smaller scope within the same 12000-character limit. Both reject source changes during generation
and provide `read_result` references for large output.

## Content Credentials

Activate the `credentials` skill on demand; these tools do not require an open project.

| Tool | What it does |
| --- | --- |
| `c2pa_capabilities` | Inspect actual SDK availability, declared format/mode coverage, limits and unassessed conformance status |
| `sign_content_credentials` | Sign a local asset to a distinct new embedded or supported `.c2pa` sidecar output using administrator-configured credentials |
| `validate_content_credentials` | Validate a local asset and optional sidecar; report integrity separately from signer trust, with raw reports opt-in |

Format declarations are not proof of native compatibility. Use the
[Content Credentials guide](content-credentials.md) and per-format native evidence before
making coverage claims.

## Memory

| Tool | What it does |
| --- | --- |
| `remember` | Store information that persists across sessions with the project |
| `manage_series` | Create, join or leave an explicitly scoped series of selected projects |
| `story_bible` | Curate shared characters, aliases, locations, world rules and chronology with provenance |
| `recall` | Retrieve previously stored memory |

Project memory travels within each .scriv project. Explicit series memberships and shared facts use
the server's persistent registry; see
[editorial workflows](editorial-workflows.md#curate-a-project-or-series-bible).

`remember` validates nested records and acknowledges the saved snapshot with its revision and record
ID. Use that ID for updates; identical creations reuse their ID, and unknown update IDs fail.
Unrecorded profile fields, style preferences and writing statistics stay absent. `worldBuilding`
stores named records, for example `{ name: "Moon Harbor", type: "location" }`; `all` merges custom
JSON by key. Requests are capped at 64 KiB and complete project memory at 16 MiB. Large `recall`
results use `read_result`. Earlier custom world data remains available under `recall` with `all`.

## Relationships

| Tool | What it does |
| --- | --- |
| `add_relationship` | Store a relationship between characters, locations, themes, or plot threads |
| `find_relationships` | Query entities related to a given character/theme/location |
| `discover_connections` | Find unrecorded pairs of known characters/locations that co-occur in saved Draft documents, with source revisions |
| `character_network` | The character relationship network |
| `get_entity_references` | Trace the reference graph in either direction: entities a document mentions (by documentId), or documents mentioning an entity (by entity) |
| `find_orphaned_entities` | List registered characters/locations that no document actually mentions |
| `suggest_connections` | Suggest entities a document may be missing, inferred from cross-document co-occurrence |

Relationship tools use project-owned SQLite without an external service. Storage admits up to
10000 relationships; names contain at most 128 UTF-16 characters and labels 64. Discovery covers
the characters and locations already recorded in that graph, up to 256 entities, 1000 Draft
documents, 2 Mi UTF-16 source characters and a source-character count multiplied by entity count
of at most 134217728. Its score is the
fraction of documents mentioning both entities among those mentioning either; it is a candidate
association, not a confirmed story fact. Result limits disclose omitted candidates, and large
responses use `read_result`. Relationship queries page in stable identity order using `nextOffset`
and `graphRevision`; edits require restarting the query. Document cross-reference tools use the
character/location registries and saved text, including Research and Draft items excluded from
Compile. Document queries read only the requested document; entity-wide queries and suggestions
inspect all active text within the same source limits. They disclose missing registries, reject
source/registry changes, and preserve every admitted match offset (up to 1000000 positions and
16 MiB of serialized mention records).

## Background Jobs

| Tool | What it does |
| --- | --- |
| `queue_document_analysis` | Analyze supplied document text asynchronously; returns a job id |
| `queue_project_analysis` | Analyze an ordered batch of supplied document texts |
| `get_job_status` | Poll progress/results for a queued job |
| `get_queue_stats` | Inspect project-scoped queue counts, connectivity and legacy migration guidance |
| `editorial_workflow` | Run chapter review, continuity audit or beta-reader preparation with durable progress and resuming |
| `cancel_job` | Request cancellation; running embedded work finishes internally and its result is discarded |

Queued analysis always runs local prose analysis and includes readability by default. Optional
named entities require a native build with ONNX support and a loaded NER model; unavailable results
are explicit. Optional sentiment uses a local lexicon heuristic. Source revisions hash the supplied
UTF-8 text, and the envelope identifies this raw policy separately from saved RTF analysis and saved
project controls. Project batches preserve input order and run sequentially unless `parallel` is
selected, with at most five documents in flight. Large completed results return a `_ref` retrieved
through `read_result`. Redis/KeyDB cannot remove an active job; embedded cancellation prevents work
that has not started and discards the result of work already running.

`suggest_improvements` accepts `async: true` for the same suggestion result through `get_job_status`.
With `useContext: true`, `documentId` is required: generation uses up to the first 16000 UTF-16
characters of that saved document and rejects a changed revision. Its result reports the exact
excerpt range, truncation and source revision. The default `useContext: false` sends only the prompt.
Suggestions use the configured provider or client sampling, and queued generation is not automatically
retried. Large synchronous and queued results use `read_result` references.

`analyze_writing_style` accepts 1–64 nonempty text samples, each up to 64000 UTF-16 characters.
Its provider prompt includes at most 8000 characters including separators; coverage reports the
range used from every sample, including any omitted samples. Missing or malformed profile fields
are explicitly unavailable, partial finding lists preserve valid entries, and sample revisions
hash the original supplied UTF-8 text. Large profiles also use `read_result` references.

## Discovery

| Tool | What it does |
| --- | --- |
| `list_skills` | List the available tool groups and their tools |
| `use_skill` | Activate another tool group on demand |

## Connection limits

`open_project` returns a `projectHandle` in text and structured content. MCP 2026-07-28 clients pass
it as an ordinary argument on later project tool calls, supply the protocol version and client
capabilities in standard MCP `_meta`, and discover the server through `server/discover`. The older
`com.writerslogic/project` request metadata token is also accepted. A handle expires when the project
is closed or reopened or the server restarts. Calls are serialized per modern stdio connection.
Earlier protocol versions keep their initialization, implicit project scope and progressive skill
discovery.

Each connection admits at most 32 active or queued tool calls and 16 MiB of retained request
parameters, with a burst of 120 attempts and a refill of two per second. Rejections are explicit and
say when to retry. Canceled queued work releases its slot; running work keeps it until it settles.
These limits do not bound total process memory, tool results or native worker allocations. Keep the
documented page defaults, and follow revision-bound continuation cursors for large reports.
