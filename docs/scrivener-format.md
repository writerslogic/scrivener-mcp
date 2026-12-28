# The Scrivener `.scriv` format, as scrivener-mcp understands it

Literature & Latte publish no formal specification for the Scrivener 3 project
format. Everything here is **reverse-engineered** from real projects and reflects
what this codebase actually parses (`src/services/project-loader.ts`,
`src/services/document-manager.ts`, `src/services/parsers/rtf-handler.ts`,
`src/services/compile-settings.ts`, `src/utils/scrivener-utils.ts`). It is a
working reference and a statement of risk, not an authority. Where we infer
rather than know, it says so.

This document exists to support
[issue #40](https://github.com/writerslogic/scrivener-mcp/issues/40) — an open
request for an official format spec and stability guarantees. We would gladly
align this with any published guidance.

## Package layout

A `.scriv` "project" is a **directory** (a macOS package; an ordinary folder
elsewhere). Observed top-level contents of a Scrivener 3 project:

```
<name>.scriv/
├── <name>.scrivx        # XML manifest: binder tree + project settings
├── Files/
│   ├── Data/
│   │   └── <UUID>/
│   │       ├── content.rtf   # the document's text (RTF)
│   │       ├── synopsis.txt  # index-card synopsis (optional) -- authoritative; see below
│   │       ├── notes.rtf     # document notes (optional) -- authoritative; see below
│   │       └── content.comments # linked comments and footnotes (optional)
│   ├── binder.autosave  # Scrivener's autosave copy of the binder
│   ├── search.indexes   # Scrivener's full-text index
│   ├── styles.xml       # paragraph/character styles
│   ├── version.txt      # format/app version marker
│   └── writing.history  # words written per day (optional); read for daily/weekly goals
├── Settings/
│   ├── compile.xml      # compile-format definitions (see below)
│   ├── ui-common.xml, ui.plist, recents.txt, favorites.xml, ...
├── QuickLook/           # macOS preview thumbnail
```

Some projects (notably iOS-synced ones) additionally carry a `docs.checksum`
file (per-document SHA-1 of `content.rtf`) that Scrivener uses to detect external
modification. When a project has one, we **update the relevant line on every
document write**, so Scrivener does not flag our edits as externally modified.

> `scrivener.db/` appearing inside a project directory is **created by
> scrivener-mcp**, not by Scrivener. It is this server's SQLite cache and is not
> part of the Scrivener format.

## The `.scrivx` manifest

Parsed with `xml2js` (`explicitArray: false, mergeAttrs: false`). XML attributes
remain in `$`, child elements retain their names, and element text lands on `_`.
Non-enumerable attribute accessors keep existing `item.UUID`/`item.Type` callers
working without serializing those aliases as child elements. New binder items
have their UUID, ID, Type, Created, and Modified fields encoded as attributes.

The root carries project identity as attributes:

```xml
<ScrivenerProject Identifier="…" Version="2.0" Creator="SCRMAC-3.4-16639"
                  Device="…" Author="…" Modified="…" ModID="…">
```

`Version="2.0"` denotes the **Scrivener 3** on-disk format (not app version 2 —
see the version note below). Elements we read:

| Path | Meaning | We |
|------|---------|-----|
| `Binder` → `BinderItem` (recursive via `Children`) | The folder/document tree | read + write |
| `BinderItem[@UUID]` | Stable document id; names `Files/Data/<UUID>/` | read + write |
| `BinderItem[@Type]` | `DraftFolder`, `Text`, `Folder`, `TrashFolder`, … | read |
| `BinderItem` → `Title` | Display title | read + write |
| `BinderItem` → `MetaData` → `IncludeInCompile`, `Label`, `Status`, `Synopsis`, `Notes`, `Keywords`, `Created`, `Modified`, `CustomMetaData` | Per-item metadata | read + write |
| `ProjectSettings` → `ProjectTitle`, `FullName`/`Author` | Project identity | read |
| `ProjectTargets` → `DraftTarget`, `SessionTarget`, `Deadline` | Word-count goals | read |
| `LabelSettings` → `Labels` → `Label[@ID,@Color]` | Label definitions + colors | read (`get_compile_settings`) |
| `StatusSettings` → `StatusItems` → `Status[@ID]` | Status definitions (no color) | read |
| `Collections` → `Collection[@Type,@ID,@Color]` → `Title` | Saved collections/searches | read |
| `SectionTypes` → `TypeDefinitions` → `Type[@ID]` | User-defined section types | read |

**Colors** are stored as normalized-RGB triples, space-separated, each channel in
`0..1` (e.g. `0.993495 0.701207 0.732587`). `get_compile_settings` returns both
the raw string and a `#RRGGBB` conversion (`scrivColorToHex`).

Fields present in real `.scrivx` files that we **do not** currently interpret:
per-item `TextSettings`, revision markers, and the trash's internal ordering
beyond identifying the `TrashFolder`/`SearchResults` container. (Snapshots live
outside the `.scrivx`, in a top-level `Snapshots/` directory — see below.)

## Document content: `Files/Data/<UUID>/content.rtf`

Each `BinderItem` of type `Text` maps to `Files/Data/<UUID>/content.rtf`
(`getDocumentPath`). This is the **Scrivener 3 layout**; Scrivener 2 used numeric
ids under `Files/Docs/<n>.rtf` and is not parsed (see the compatibility matrix).

### RTF dialect

Scrivener writes a specific RTF subset. What our handler
(`src/services/parsers/rtf-handler.ts`) knows about it:

- **Unicode fallback count.** Genuine Scrivener files use `\uc0` (no fallback
  characters after a `\u…` escape). We read the header's `\uc<n>` and honor it;
  assuming the RTF default of `\uc1` would silently drop the character following
  each Unicode escape. This is the single most fragile RTF detail.
- **Typographic entities.** `\ldblquote`/`\rdblquote` → `“`/`”`, `\endash` → `–`,
  `\emdash` → `—`, and back again on write.
- **Inline annotations and footnotes.** Written as escaped, visible text:
  `{\Scrv_annot \color={…} \text=…\end_Scrv_annot}` and
  `{\Scrv_fn=…\end_Scrv_fn}`, often with font changes inside. `read_annotations`
  matches them in the decoded text (`parsers/inline-annotations.ts`). Id-marked
  groups (`{\Scrv_comm\id1}…{\Scrv_comm_end}`) are read as well.
- **Linked comments and footnotes.** The text carries only a
  `HYPERLINK "scrivcmt://<ID>"` field; the bodies are in
  `Files/Data/<UUID>/content.comments`, one `<Comment ID="…">` each with an RTF
  document in CDATA and `Footnote="Yes"` on footnotes. Read-only here.
- **Generation.** We emit `{\rtf1\ansi\deff0\uc1 …}` with a
  `{\*\generator …}` marker. Our output is **not** guaranteed byte-identical to
  Scrivener's own writer — it aims to be semantically equivalent and to round-trip
  the text and the metadata we track, not to reproduce every control word.

## `Settings/compile.xml`

Root `<CompileSettings>`. `get_compile_settings` exposes a read-only summary
(`src/services/compile-settings.ts`); it does **not** re-implement compilation.

| Path | Exposed as |
|------|-----------|
| `CurrentFileType` | `currentFileType` (e.g. `pdf`) |
| `ProjectSettings` → `Options` → `RemoveComments`, `RemoveAnnotations` | `options.*` (booleans) |
| `FormatSettings` → `Format[@ID]` | one `compileFormats[]` entry per format |
| `Format` → `Font` | `compileFormats[].font` |
| `Format` → `SectionLayouts` → `Type[]` | `compileFormats[].sectionLayoutCount` |
| `Format` → `FrontAndBackMatter` | `compileFormats[].hasFrontMatter` |

Everything below `Options` (PDF/Ebook/Scriptwriting sub-trees) and the exact
section-layout → format mapping is present in the file but **not surfaced** — it
is deeply undocumented and version-specific. The layout *definitions* (separators,
title prefixes, page breaks) are not stored in the project at all for built-in
formats, only the section-type → layout-id assignment table, so a byte-faithful
format replay is not possible from project files. `compile_documents mode:
"structured"` therefore reproduces the binder **structure** (Draft folder,
hierarchy as headings, `IncludeInCompile` honored) rather than a specific compile
format.

## `Snapshots/<UUID>.snapshots/`

Snapshots are stored per document in a top-level `Snapshots/` directory, one
subfolder named `<document-UUID>.snapshots` per document that has any.
`list_snapshots` / `read_snapshot` / `compare_snapshot` read them and
`create_snapshot` writes one (`src/services/snapshots.ts`); restoring a snapshot
is left to Scrivener's own Snapshots browser.

| Path | Meaning | Exposed as |
|------|---------|-----------|
| `Snapshots/<UUID>.snapshots/index.xml` → `Snapshots` → `Snapshot` → `Title`, `Date` | Per-snapshot metadata, in chronological order | `title`, `date` |
| `Snapshots/<UUID>.snapshots/<timestamp>.rtf` | One RTF per snapshot; filename (`YYYY-MM-DD-HH-MM-SS-ZZZZ`) is the `snapshotId` | snapshot text (`read_snapshot`) |
| `Snapshots/<UUID>.snapshots/snapshot.indexes` | Binary search index | ignored |

The RTF files are the ground truth for which snapshots exist; `index.xml`
supplies title/date, zipped in chronological order. A missing or shorter
`index.xml` degrades to the RTF filename as both id and date rather than failing.

## Version and platform notes

- **Format version.** The `.scrivx` root `Version="2.0"` is the format revision
  used by Scrivener **3** on macOS, Windows, and iOS. `Creator` (e.g.
  `SCRMAC-3.4-…`) records the authoring app build.
- **Scrivener 2 and earlier.** Numeric-id `Files/Docs/<n>.rtf` layouts, and the
  older Mac `.scrivproj` binary-plist manifest (`bplist00` signature), are **not
  parsed**. Upgrade in Scrivener 3 first.
- **Cross-platform.** The on-disk format is identical across platforms; only path
  handling differs.

## Risks and stability posture

The reason this document is also a risk statement:

1. **No spec, so no guarantees.** Any Scrivener point release can add, rename, or
   restructure elements. We read defensively (missing/renamed/array-vs-single all
   degrade to empty rather than throwing), but new *required* structure could
   still break assumptions.
2. **Inferred fields.** Compile section-layout semantics, snapshots, and revision
   metadata are guessed from context or ignored. We do not write them.
3. **Write safety.** Before modifying a `.scrivx` we create a timestamped backup.
   Document writes now **update `docs.checksum`** (SHA-1 of `content.rtf`, verified
   against real projects) on projects that carry one, so Scrivener no longer flags
   them as externally-modified.
4. **RTF fidelity.** The `write_document` tool calls
   `ScrivenerProject.writeDocumentPreserving()`, a **fidelity-preserving splice**
   (`services/parsers/rtf-splice.ts`); the lower-level `writeDocument()` API
   serializes a fresh RTF document and does not preserve existing markup. The splice changes only the edited span in the
   original raw RTF, leaving the stylesheet, style refs, images, footnotes, and
   `\Scrv_` groups byte-for-byte intact, and commits only if the result re-parses
   to exactly the intended text (otherwise it snapshots and falls back to a full
   regenerate). What still cannot survive: inline styling *inside* text the writer
   rewrote (the words it was attached to changed), and any construct in the changed
   span — those cases auto-snapshot first and are reported in the write result.

### Safe-modification guidance (what third-party tools should assume)

- Treat `UUID`s as immutable identity; never renumber or reuse them.
- Never write a document whose `BinderItem` you cannot find in the binder.
- Back up the whole `.scriv` package (not just `.scrivx`) before batch edits.
- After external modification, expect the user to re-open in Scrivener so it can
  rebuild `search.indexes`, `binder.autosave`, and any checksum.
- Do not depend on undocumented sub-trees (compile layout internals, UI settings)
  surviving a Scrivener upgrade.

## What would make this unnecessary

A published `.scrivx` schema, a description of the `Files/Data` naming and the
`Settings/` contents, guidance on which fields third-party tools may safely
change, and a few edge-case test projects (annotations, footnotes, inline
images, revisions) would let this and every other integration drop the
guesswork. We're happy to collaborate on such a spec.

### Canonical text and supported RTF encodings

Decoded text and formatting runs now share exact UTF-16 offsets. Leading and trailing
spaces, tabs, nonbreaking spaces and explicit paragraph endings are retained. Physical
RTF source line wrapping is ignored; escaped Cocoa line breaks become newlines.
Straight quotes remain straight, RTF quote controls produce their curly code points,
and hexadecimal bytes use Windows-1252 rather than Unicode control-code positions.
Saved review offsets produced with the previous trimmed decoder must be refreshed;
apply still verifies the proposal's saved text and revision.

The reader supports ASCII, escaped Windows-1252 and Unicode escapes, including signed
UTF-16 surrogate pairs. Other byte code pages, Symbol-font text and ambiguous unescaped
non-ASCII source are refused with conversion guidance. This is deliberately a bounded
codec, not full RTF or native Scrivener compile compatibility. Metadata/annotation
conventions and unsupported layouts still require their documented fidelity warnings.
New serialization preserves requested text; unsupported requested font/color properties
are rejected rather than silently discarded. Font sizes support half-point increments.
The independent Cocoa oracle runs on macOS; other platforms run the captured expected
text fixtures and explicitly skip the live native checks.

Structured RTF writes require nonempty formatted spans to concatenate to the exact
`plainText`, including whitespace. A mismatch now refuses the write; older versions
silently preferred spans even when a preview used different text. Empty span arrays
still serialize `plainText`. The serializer supports title, author, subject and keywords
metadata; it refuses supplied synopsis, notes and timestamp metadata rather than
silently dropping them. Use project metadata operations for those fields. Unpaired
Unicode surrogates are refused before writing. These intentional refusals preserve
saved bytes and require correcting the input before retrying.

The canonical string follows Cocoa's distinction between paragraph breaks (`\par`,
U+000A), soft line breaks (`\line`, U+2028), and page breaks (`\page`, U+000C).
Generated `listtext`/`pntext` labels are formatting, excluded from body-text offsets;
literal authored bullets remain text. Simple table cells end with U+000A in the flat
text view; table layout is not reconstructed by export. Preserving edits retain raw
list/table controls outside the edited span, and edits crossing them report formatting
risk. Section breaks and nested tables currently refuse explicitly because their
canonical text/layout behavior is unsupported.
