# offline-mcp-server

An MCP (Model Context Protocol) server with **40 tools** for filesystem, shell, git, search, and memory operations. Works fully offline with any MCP-compatible editor or AI client.

## Tools included

| Category | Tools |
|----------|-------|
| File Read | `read_file`, `read_file_lines`, `read_multiple_files`, `read_json`, `file_exists` |
| File Write | `write_file`, `append_to_file`, `edit_file`, `write_json`, `find_replace_all`, `copy_file`, `move_file`, `delete_file` |
| Directory | `create_directory`, `list_directory`, `list_directory_with_sizes`, `list_directory_recursive`, `file_tree_summary`, `directory_compare`, `list_allowed_directories` |
| Search | `search_files`, `search_in_files`, `glob`, `grep` |
| Shell | `run_command`, `run_command_background` |
| Git | `git_status`, `git_diff`, `git_log` |
| Project | `analyze_project`, `project_init`, `lint_check`, `npm_info`, `env_read`, `get_file_info` |
| Memory | `memory_read`, `memory_write`, `todo_read`, `todo_write` |
| Web | `web_fetch` |

---

## Requirements

- Node.js 18 or higher
- npm

---

## Installation

### Option A — npx (no install needed)
```bash
npx offline-mcp-server C:\your\project\path
```

### Option B — global install
```bash
npm install -g offline-mcp-server
offline-mcp-server C:\your\project\path
```

### Option C — local clone
```bash
git clone <your-repo-url>
cd offline-mcp-server
npm install
node server.js C:\your\project\path
```

---

## Plugin setup

### VS Code (GitHub Copilot / Copilot Chat)

Add to your VS Code `settings.json`:

```json
{
  "mcp": {
    "servers": {
      "offline-mcp": {
        "command": "npx",
        "args": ["-y", "offline-mcp-server", "${workspaceFolder}"]
      }
    }
  }
}
```

Or if installed globally:
```json
{
  "mcp": {
    "servers": {
      "offline-mcp": {
        "command": "offline-mcp-server",
        "args": ["${workspaceFolder}"]
      }
    }
  }
}
```

---

### Claude Desktop

Edit `%APPDATA%\Claude\claude_desktop_config.json` (Windows) or `~/Library/Application Support/Claude/claude_desktop_config.json` (Mac):

```json
{
  "mcpServers": {
    "offline-mcp": {
      "command": "npx",
      "args": ["-y", "offline-mcp-server", "C:\\your\\project\\path"]
    }
  }
}
```

---

### Cursor

Add to Cursor settings → MCP → Add server:

```json
{
  "offline-mcp": {
    "command": "npx",
    "args": ["-y", "offline-mcp-server", "/your/project/path"]
  }
}
```

---

### Windsurf

Add to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "offline-mcp": {
      "command": "npx",
      "args": ["-y", "offline-mcp-server", "/your/project/path"]
    }
  }
}
```

---

## Multiple directories

Pass multiple paths as arguments:

```bash
node server.js C:\project1 C:\project2 D:\shared-libs
```

Or in config:
```json
"args": ["-y", "offline-mcp-server", "C:\\project1", "C:\\project2"]
```

---

## Safety

- All file operations are restricted to the directories you pass as arguments
- Shell commands block: `rm -rf`, `del /f /s`, `format c:`, `shutdown`, `mkfs`, `dd if=`
- No network access except `web_fetch` tool

---

## License

MIT
