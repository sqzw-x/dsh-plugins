# dsh-parent-reference

> Let DeepSeek Harness's `@` file menu browse parent directories outside the current workspace using `..`.

## What it does

The stock local file-reference provider lists only paths inside the Session workspace root; `@..` and `@../` are rejected. This plugin replaces the local provider and adds parent-directory listings while preserving the stock `@` behavior:

| Input | Result |
|---|---|
| `@..` or `@../` | List the parent directory's files and folders |
| `@../../` or `@../..` | List the grandparent directory |
| `@../sib` | Filter the parent directory by name |
| `Tab` / a folder row's chevron | Descend into a folder without closing the menu |
| `Enter` / clicking a file | Select it using DSH's normal reference flow |
| `@../.` | Let dot-prefixed entries in the parent directory into the candidates |

Ordinary `@` completion, the workspace search index, excluded directories, `maxResults`, and the file-reference prompt all come from the stock implementation. DSH still owns the menu candidates, breadcrumb, insertion, and file preview; the plugin adds no new composer, panel, or input surface.

## Installation

Use **Add plugin** on the Plugins page with this package's local directory, or install the published npm package:

```sh
dsh plugin --profile web add dsh-parent-reference
```

The package requires a DSH 0.3.x or 0.4.x host that provides `ctx.fileReferences`. Its `cordis.patch.yml` disables the built-in `file-reference-local` row and inserts this provider, because one composition can have only one `ctx.fileReferences` provider. **Do not** disable only the row this plugin inserts while leaving the rest of this patch active; to undo it, disable the whole bundle or uninstall it so the built-in provider is restored.

## Behavior and limits

- Only queries with a standalone `..` path segment that resolve outside the workspace are listed here. Queries inside the workspace still go to the stock provider, so normal completion keeps its exact original path, timing, and ordering.
- Symbolic links (files and directories) are never listed, and an explicitly typed symbolic-link directory is not followed.
- Hidden entries are omitted unless the fragment starts with `.`; `.git`, `node_modules`, `dist`, and the other stock defaults stay excluded.
- A missing or unreadable directory yields no file candidates; when no session candidate matches either, the popup closes. A cancelled lookup stops as soon as possible. Climbing stops at the filesystem root.
- The DSH `@` menu generates the reference text after a pick. Candidate paths keep the relative `../…` spelling; a selected absolute reference is joined to the current workspace's absolute path and may therefore contain a `..` segment, which hosts resolve normally.
- The plugin widens **candidate browsing** only. Whether the model can then read or write a file outside the workspace still depends on DSH's filesystem permissions and your approval settings.

## Configuration

The configuration keys are the stock provider's, because this provider subclasses it and reuses the same schema:

If you configured values on the stock `file-reference-local` row, this plugin does not read the old row's config; write the same `config` on the new row.

```yaml
- id: parent-reference
  name: dsh-parent-reference
  config:
    maxResults: 20
    maxEntries: 50000
    excludedDirectories: ['.git', 'node_modules', 'dist', 'build', 'out', 'coverage', 'target', '.next', '.nuxt', '.turbo', '.venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.gradle']
```

`maxResults` limits both parent-directory queries and ordinary `@` candidates. `maxEntries` only affects the ordinary workspace index; `excludedDirectories` applies to directory names in both paths.

## Verification scope

Developed and tested against the DSH `0.4.0-rc.1` provider interface (compatible with 0.3.x from 0.3.0-rc.2 and 0.4.x). The tests cover parent-query resolution, filtering and ordering, hidden entries, excluded directories, symbolic links, and delegation after mounting as a Cordis provider. Rendering depends on DSH's existing `@` menu. Parent browsing reads the local filesystem directly; when a Session selects a remote execution host, queries containing `..` fall back to the stock provider and stay inside the workspace root.
