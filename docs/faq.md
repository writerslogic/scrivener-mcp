# Frequently asked questions

## What is Draftbridge for Scrivener?

An app for Mac and Windows that connects an AI app, such as Claude Desktop, ChatGPT, or BoltAI, to
your Scrivener projects in one click, so it can read and work with them. It runs on your computer.
Your manuscript is not uploaded anywhere by Draftbridge.

## What can I do with Scrivener MCP?

The [capability map](../assets/infographics/capability-map.png) covers manuscript management,
search, AI writing, analysis, story memory, relationships, editorial workflows and publishing.

## Is it free?

The app is a small one-time purchase. The server it uses, the command-line setup tool, and the
Claude Desktop extension are open source and free, and they do the same job with more manual steps.
See [Install on a Mac](./install-mac.md) or [Install on Windows](./install-windows.md). Looking
around the app, testing the connection, and disconnecting are always free. If a license is ever
refunded or lapses, the apps you already connected keep working.

## How do I move my license to a new computer?

Open Draftbridge, then Settings, then License, and choose **Deactivate**. That frees the seat. Then
enter your key on the new computer. One license works on up to 3 computers, Mac or Windows in any
mix.

## Does the AI see my whole book?

Only what you ask about. The AI app reads the parts it needs to answer you, and that text is sent to
that app's AI service under its own privacy terms. Check those terms before using unpublished work.
Using an AI app that runs locally, such as LM Studio, keeps everything on your computer.

## Do I need an account?

Yes, with the AI app you choose. Draftbridge itself needs no account.

## Will it change my manuscript without asking?

It only edits when you ask it to. It refuses to write while Scrivener has the project open, takes a
snapshot before risky edits, and keeps your formatting. See [Install on a Mac](./install-mac.md) for
details.

## Which computers are supported?

- **Mac:** macOS 14 or later, with Apple silicon or Intel. Each has its own download. Search by
  meaning needs Apple silicon.
- **Windows:** Windows 10 or 11, 64-bit (x64).

There is no Draftbridge app for Linux. The free command-line setup works there.

## Which AI apps work?

Claude Desktop, the ChatGPT desktop app and Codex, Claude Code, Cursor, VS Code, LM Studio, BoltAI,
Raycast, and Grok Build (xAI's terminal agent). The Grok app and other cloud clients can connect
through [HTTP mode](./CLIENT_SETUP.md#remote-clients-over-http). ChatGPT on the web does not read
the desktop app's settings, so use the desktop app. BoltAI and Raycast are Mac only here.

## The AI app does not show any Scrivener tools

Quit the app completely and reopen it: Cmd+Q on a Mac, or on Windows right-click its icon near the
clock and choose Quit. If it still does not appear, open Draftbridge and press **Test connection**,
then see [Troubleshooting](./troubleshooting.md).

## Project memory cannot be loaded

Existing memory files that are unreadable or invalid are left unchanged. Check file permissions
first. If `.ai-memory/project-memory.json` is damaged, stop the server, preserve a copy of that
file, and restore a known-good `.ai-memory/backup-YYYY-MM-DD.json` as `project-memory.json` before
restarting. These files are inside the Scrivener project package.

## How do I remove it?

In the app, click the menu beside each connected app and choose **Disconnect**. Then delete the app
on a Mac, or remove it in Settings, Apps on Windows. Your Scrivener projects and your other AI
settings are not touched.

## Is it open source?

The server, the command-line setup tool and the Claude Desktop extension are, under the AGPL-3.0
license, at [github.com/writerslogic/scrivener-mcp](https://github.com/writerslogic/scrivener-mcp).
A commercial license is available; see `COMMERCIAL_LICENSE.md`. The Draftbridge app itself is closed
source.
