# Confluence plugin: plan

Date: 2026-12-18
Status: proposed (issue #107)

This plan picks an approach for showing Daidal diagrams in Confluence and splits the build into issues. It refines
step 5 of the ecosystem roadmap (`2026-10-24-daidal-ecosystem-roadmap.md`). Nothing here is built yet.

## Decisions

| Question | Choice | Why |
| --- | --- | --- |
| Platform | **Forge**, Confluence Cloud only | Connect reaches end of support on 2027-01-31, so a new app has to be Forge. A private install on one site needs no Marketplace listing. |
| Macro content | **Diagram as code first**, a link to a hosted diagram second | A config in the page works with no Daidal instance at all, and it's the part that sets Daidal apart from draw.io in Confluence. |
| Rendering | **Core in the macro's Custom UI**, then an instance render for linked diagrams | `@khorum/daidal-core` is one dependency-free ES module that already turns a config into a standalone SVG (`renderConfig`), so v0 needs no backend and no render endpoint. |
| Auth for hosted diagrams | Decided in phase 2 (see below), not before | Access stops a request that carries only a Daidal token, so the hosted site can't be called from Forge the way the issue first assumed. |
| Editing | Read-only in Confluence, with **Open in Daidal** | Editing stays in the editor; the macro only shows. |
| Data Center | Not now | Data Center needs a Java plugin. The roadmap's Kroki step is the cheaper way there later. |
| Where the code lives | `packages/confluence` in this repo | A core change and the macro that needs it ship in one PR, the way core and the app already do. |

### The diagram as code in a macro

A Forge macro with `layout: bodied` has a body, but the body is rich text (Atlassian Document Format), not plain
text, so a raw YAML body is not an option. The macro keeps its config in **a code block inside the body**: the
person pastes YAML or JSON into it, and the macro reads the code block's text from the ADF, ignoring anything else
in the body. That keeps the source visible and editable in the page editor, survives page history and copy, and
lets a config longer than a macro parameter fit.

The macro's config panel (Custom UI `config` resource) holds the display options: view, edge style, and whether
ghosted nodes show. Phase 1 confirms early that the code-block approach works in the page editor; if it doesn't,
the fallback is a text field in the config panel.

### What core can do today, and what it needs

- `renderConfig(text, { view, edgeStyle, ghosted })` reads YAML or JSON and returns an SVG with its size. It throws
  `ConfigError` with a line number, which the macro shows instead of a picture.
- **No light theme.** `render.ts` has one dark palette. Most Confluence pages are light, so core needs a `theme`
  option (dark and light) before v0 looks right. That's a core change, so it publishes a new core version.
- **No auto-layout.** Nodes without positions fall into a grid. Configs exported from the editor carry positions
  and render as placed; hand-written ones render in a grid until the roadmap's auto-layout lands. v0 ships with
  the grid and an **Open in Daidal** link for laying one out.
- **No links in the SVG.** Node links aren't wrapped in `<a>` yet (roadmap step 6). Drill-down links wait for that.

### Export to PDF and Word

A Forge macro's `adfExport` function runs once per macro when a page is exported and returns ADF. ADF has no inline
SVG, so v0 exports the config as a code block with a one-line note, and a later issue looks at exporting a picture
(for example a PNG attachment). Worth checking against what Atlassian ships for static macros, which is in preview.

### Hosted diagrams and auth (phase 2)

Showing a diagram saved in a Daidal instance needs the macro to fetch it from that instance:

- **Which instance:** any instance the site admin sets, with the hosted one as the default. Forge's customer-managed
  remotes let an admin supply the remote's URL per installation and check it against allowed patterns, which fits
  a self-hosted instance (#105). Once turned on in production, it can't be turned off in a later version, and an
  app that uses it isn't eligible for Runs on Atlassian.
- **Auth:** the hosted site sits behind Cloudflare Access, which stops a request with only a Daidal token
  (`docs/security.md`). The options, to settle in phase 2's first issue:
  1. **Signed share links per diagram or snapshot**, checked by the Worker on a public render route. Simplest for
     an `<img>`, but it means a public path through Access for that route.
  2. **OAuth through Access's Managed OAuth**, which MCP clients already use, from a Forge resolver. No new public
     path, but each Confluence site needs an OAuth sign-in, and Forge's support for an outside OAuth provider needs
     checking.
  3. **An Access service token** for the Forge app. The Worker refuses those today (no email), so this needs a rule
     for which person the app acts as.
- **Pinning:** a linked diagram renders a **snapshot by default**, so a page doesn't change under its readers, with
  an option to show the working copy.

## Phases and build issues

Each phase ships on its own and leaves `main` deployable. The issue titles are the ones to file.

### Phase 1 (v0): diagram as code in a Forge macro

1. **Core: a light theme for the SVG renderer.** A `theme` option (`dark`, `light`) on `toSvg`, `renderConfig` and
   `renderDoc`, light colours resolved to literals so the SVG stands alone, snapshot tests per theme. Publishes core.
2. **Confluence macro v0 in `packages/confluence`.** A Forge app with one bodied macro: reads the code block from the
   body, renders with bundled core in Custom UI, shows `ConfigError`s with their line, config panel for view, theme
   and edge style, `adfExport` as a code block. Private install on one Cloud site, steps in `docs/confluence.md`.
   Confirms the code-block approach first.

### Phase 2: link a hosted diagram

3. **Decide and build auth for embedding hosted diagrams.** Pick between share links, Managed OAuth and a service
   token (above), and build the Worker side.
4. **Render routes on the Worker.** `GET /r/:id.svg` and `GET /r/:id/:snapshot.svg` (roadmap step 2), with the theme
   and view options, behind the auth from issue 3.
5. **Confluence macro: link to a hosted diagram.** Instance URL through a customer-managed remote (hosted by default),
   diagram and snapshot picker, snapshot pinned by default, **Open in Daidal**.

### Phase 3: later

6. **Drill-down links in rendered SVGs** (roadmap step 6, `linkBase`), so a linked node opens its diagram from
   Confluence.
7. **Export a picture to PDF and Word**, not only the config.
8. **Marketplace listing and Data Center**, the latter through Kroki (roadmap step 8).

Auto-layout (roadmap step 1) isn't a Confluence issue, but it's what makes hand-written configs look good in the
macro.

## Open questions for review

- Is the hosted instance the only one phase 2 needs at first, or should self-hosted instances work from day one?
- Is a snapshot the right default for linked diagrams, or the working copy?
- Is Cloud only right for now?

## Sources checked (2026-12-18)

- Atlassian, "Connect end of support extended to January 31, 2027" (developer community, Aug 2026).
- Forge docs: macro module reference (layout, config, `adfExport`, static rendering in preview), rich text bodied
  macros, custom macro configuration, customer-managed egress and remotes.
