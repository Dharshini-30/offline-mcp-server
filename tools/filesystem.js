import fs from "fs";
import path from "path";
import { execSync, spawn } from "child_process";
import { z } from "zod";

// ── Path security ──────────────────────────────────────────────────────────────
function normalizePath(p) {
  return path.normalize(p).toLowerCase();
}
function isAllowed(targetPath, allowedDirs) {
  const resolved = path.resolve(targetPath);
  return allowedDirs.some(dir =>
    normalizePath(resolved).startsWith(normalizePath(path.resolve(dir)))
  );
}
function guardPath(targetPath, allowedDirs) {
  if (!isAllowed(targetPath, allowedDirs))
    throw new Error(`Access denied: '${targetPath}' is outside allowed directories.\nAllowed: ${allowedDirs.join(", ")}`);
  return path.resolve(targetPath);
}
function ok(text) {
  return { content: [{ type: "text", text: String(text) }] };
}

// ── Detect commands that launch long-running processes ────────────────────────
const LAUNCH_PATTERNS = [
  /\bnpm\s+(start|run\s+dev|run\s+start|run\s+serve)\b/i,
  /\bnpx\s+(react-scripts\s+start|vite|next\s+dev|serve|ts-node)\b/i,
  /\bpnpm\s+(start|dev|run\s+dev)\b/i,
  /\byarn\s+(start|dev|run\s+dev)\b/i,
  /\bnode\s+(?!.*install).*\.(js|mjs|cjs)(\s|$)/i,
  /\bdotnet\s+run\b/i,
  /\bpython\s+.*\.(py)(\s|$)/i,
  /\bpython3\s+.*\.(py)(\s|$)/i,
  /\bflask\s+run\b/i,
  /\buvicorn\b/i,
  /\bgunicorn\b/i,
  /\bgo\s+run\b/i,
  /\bcargo\s+run\b/i,
];
function isLaunchCommand(cmd) {
  return LAUNCH_PATTERNS.some(re => re.test(cmd.trim()));
}

// ── Find correct working directory for a launch command ───────────────────────
function resolveRunDir(cwd, command) {
  const cmd = command.toLowerCase();
  if (/\b(npm|npx|yarn|pnpm)\b/.test(cmd)) {
    if (fs.existsSync(path.join(cwd, "package.json"))) return cwd;
    for (const sub of ["client", "frontend", "web", "app", "ui", "src"]) {
      const sp = path.join(cwd, sub);
      if (fs.existsSync(path.join(sp, "package.json"))) return sp;
    }
  }
  if (/\bdotnet\s+run\b/.test(cmd)) {
    if (fs.readdirSync(cwd).some(f => f.endsWith(".csproj"))) return cwd;
    for (const sub of ["server", "backend", "api", "src", "Server", "Backend", "Api"]) {
      const sp = path.join(cwd, sub);
      try { if (fs.readdirSync(sp).some(f => f.endsWith(".csproj"))) return sp; } catch {}
    }
  }
  if (/\bpython|flask|uvicorn\b/.test(cmd)) {
    if (fs.existsSync(path.join(cwd, "requirements.txt"))) return cwd;
    for (const sub of ["server", "backend", "api", "app"]) {
      const sp = path.join(cwd, sub);
      if (fs.existsSync(path.join(sp, "requirements.txt"))) return sp;
    }
  }
  return cwd;
}

// ── Verify a port is open (poll up to timeoutMs) ──────────────────────────────
function waitForPort(port, timeoutMs = 10000) {
  return new Promise(resolve => {
    const start = Date.now();
    const check = () => {
      import("net").then(({ default: net }) => {
        const sock = new net.Socket();
        sock.setTimeout(500);
        sock.once("connect",  () => { sock.destroy(); resolve(true); });
        sock.once("error",    () => { sock.destroy(); Date.now()-start < timeoutMs ? setTimeout(check, 600) : resolve(false); });
        sock.once("timeout",  () => { sock.destroy(); Date.now()-start < timeoutMs ? setTimeout(check, 600) : resolve(false); });
        sock.connect(port, "127.0.0.1");
      });
    };
    setTimeout(check, 1500);
  });
}

export function registerFilesystemTools(server, allowedDirs) {

  // ── Phase 2: track recently-read files to enforce pre-read in write_file ─────
  // Keys = resolved absolute paths, values = timestamps.
  // Per-session (clears on server restart), exactly like Claude Code's FileWriteTool.
  const recentReads = new Map();

  // ── 1. read_file ─────────────────────────────────────────────────────────────
  server.tool("read_file",
    "Read the complete contents of a file. Always call this before editing any file.",
    { path: z.string().describe("Absolute path to the file") },
    async ({ path: filePath }) => {
      const safe = guardPath(filePath, allowedDirs);
      const content = fs.readFileSync(safe, "utf8");
      recentReads.set(safe, Date.now()); // register as recently read
      return ok(content);
    }
  );

  // ── 2. read_file_lines ───────────────────────────────────────────────────────
  server.tool("read_file_lines",
    "Read a specific line range from a file. Use around error line numbers to see broken code. Lines are 1-indexed.",
    {
      path: z.string().describe("Absolute path to the file"),
      start_line: z.number().int().min(1),
      end_line: z.number().int().min(1)
    },
    async ({ path: filePath, start_line, end_line }) => {
      const safe = guardPath(filePath, allowedDirs);
      const lines = fs.readFileSync(safe, "utf8").split("\n");
      recentReads.set(safe, Date.now()); // register as recently read
      const total = lines.length;
      const s = Math.max(0, start_line - 1);
      const e = Math.min(total, end_line);
      const numbered = lines.slice(s, e).map((l, i) => `${String(s+i+1).padStart(4)} | ${l}`).join("\n");
      return ok(`Lines ${start_line}-${Math.min(end_line, total)} of ${total}:\n${numbered}`);
    }
  );

  // ── 3. read_multiple_files ───────────────────────────────────────────────────
  server.tool("read_multiple_files",
    "Read multiple files simultaneously. Use to understand full project context before making changes.",
    { paths: z.array(z.string()).describe("Array of absolute file paths") },
    async ({ paths }) => {
      const results = paths.map(fp => {
        try {
          const safe = guardPath(fp, allowedDirs);
          const content = fs.readFileSync(safe, "utf8");
          recentReads.set(safe, Date.now()); // register as recently read
          return `=== ${fp} ===\n${content}`;
        }
        catch (err) { return `=== ${fp} ===\nERROR: ${err.message}`; }
      });
      return ok(results.join("\n\n"));
    }
  );

  // ── 4. write_file ────────────────────────────────────────────────────────────
  server.tool("write_file",
    "Create or completely replace a file. " +
    "For EXISTING files: you MUST call read_file first — this tool will reject the write if you have not read the file in this session. " +
    "For NEW files: write freely. " +
    "Prefer edit_file for targeted fixes to existing files.",
    {
      path: z.string().describe("Absolute path to the file"),
      content: z.string().describe("Full content to write")
    },
    async ({ path: filePath, content }) => {
      const safe = guardPath(filePath, allowedDirs);
      const existed = fs.existsSync(safe);

      // Phase 2: enforce pre-read for existing files (Claude Code FileWriteTool pattern)
      if (existed && !recentReads.has(safe)) {
        return ok(
          `WRITE BLOCKED: "${safe}" already exists and you have not read it yet this session.\n\n` +
          `You MUST call read_file("${safe}") first before overwriting it.\n` +
          `This prevents accidental data loss. Read the file, then call write_file again.`
        );
      }

      fs.mkdirSync(path.dirname(safe), { recursive: true });
      fs.writeFileSync(safe, content, "utf8");
      // After writing, register as recently read so chained edits work
      recentReads.set(safe, Date.now());
      return ok(`File ${existed ? "overwritten" : "created"}: ${safe}\n\nLines written: ${content.split("\n").length}`);
    }
  );

  // ── 5. append_to_file ────────────────────────────────────────────────────────
  server.tool("append_to_file",
    "Append content to the end of a file. Useful for adding new functions, routes, or config entries.",
    {
      path: z.string().describe("Absolute path to the file"),
      content: z.string().describe("Content to append")
    },
    async ({ path: filePath, content }) => {
      const safe = guardPath(filePath, allowedDirs);
      fs.mkdirSync(path.dirname(safe), { recursive: true });
      fs.appendFileSync(safe, content, "utf8");
      return ok(`Appended to: ${safe}`);
    }
  );

  // ── 6. edit_file ─────────────────────────────────────────────────────────────
  server.tool("edit_file",
    "Surgical find-and-replace in a file. PREFERRED tool for all bug fixes. Always read_file first to get the exact text. Fails if old_str not found or appears multiple times — add more context to make it unique.",
    {
      path: z.string().describe("Absolute path to the file"),
      old_str: z.string().describe("Exact text to find — must be unique in the file"),
      new_str: z.string().describe("Replacement text")
    },
    async ({ path: filePath, old_str, new_str }) => {
      const safe = guardPath(filePath, allowedDirs);
      const content = fs.readFileSync(safe, "utf8");
      const count = content.split(old_str).length - 1;
      if (count === 0) throw new Error(`old_str not found in file. Check exact whitespace and indentation.`);
      if (count > 1)   throw new Error(`old_str found ${count} times — add more surrounding context to make it unique.`);
      fs.writeFileSync(safe, content.replace(old_str, new_str), "utf8");
      return ok(`Edit applied to: ${safe}`);
    }
  );

  // ── 7. create_directory ──────────────────────────────────────────────────────
  server.tool("create_directory",
    "Create a new directory and all intermediate directories.",
    { path: z.string().describe("Absolute path of directory to create") },
    async ({ path: dirPath }) => {
      const safe = guardPath(dirPath, allowedDirs);
      fs.mkdirSync(safe, { recursive: true });
      return ok(`Directory created: ${safe}`);
    }
  );

  // ── 8. list_directory ────────────────────────────────────────────────────────
  server.tool("list_directory",
    "List files and directories at a path. Always call this first to understand project structure.",
    { path: z.string().describe("Absolute path to directory") },
    async ({ path: dirPath }) => {
      const safe = guardPath(dirPath, allowedDirs);
      const entries = fs.readdirSync(safe, { withFileTypes: true });
      return ok(entries.map(e => `${e.isDirectory() ? "[DIR] " : "[FILE]"} ${e.name}`).join("\n"));
    }
  );

  // ── 9. list_directory_with_sizes ─────────────────────────────────────────────
  server.tool("list_directory_with_sizes",
    "List directory contents with file sizes. Detects empty files (0 B ⚠ EMPTY) that need to be filled.",
    {
      path: z.string().describe("Absolute path to directory"),
      sortBy: z.enum(["name", "size"]).optional().default("name")
    },
    async ({ path: dirPath, sortBy }) => {
      const safe = guardPath(dirPath, allowedDirs);
      const rows = fs.readdirSync(safe, { withFileTypes: true }).map(e => {
        const full = path.join(safe, e.name);
        const rawSize = e.isDirectory() ? -1 : fs.statSync(full).size;
        const size = e.isDirectory() ? "     -" : String(rawSize).padStart(6) + " B";
        const flag = (!e.isDirectory() && rawSize === 0) ? " ⚠ EMPTY" : "";
        return { name: e.name, size, isDir: e.isDirectory(), rawSize, flag };
      });
      if (sortBy === "size") rows.sort((a, b) => b.rawSize - a.rawSize);
      else rows.sort((a, b) => a.name.localeCompare(b.name));
      return ok(rows.map(r => `${r.isDir ? "[DIR] " : "[FILE]"} ${r.name.padEnd(40)} ${r.size}${r.flag}`).join("\n"));
    }
  );

  // ── 10. move_file ────────────────────────────────────────────────────────────
  server.tool("move_file", "Move or rename a file or directory.",
    {
      source: z.string().describe("Absolute source path"),
      destination: z.string().describe("Absolute destination path")
    },
    async ({ source, destination }) => {
      const safeSrc = guardPath(source, allowedDirs);
      const safeDst = guardPath(destination, allowedDirs);
      fs.mkdirSync(path.dirname(safeDst), { recursive: true });
      fs.renameSync(safeSrc, safeDst);
      return ok(`Moved: ${safeSrc} → ${safeDst}`);
    }
  );

  // ── 11. delete_file ──────────────────────────────────────────────────────────
  server.tool("delete_file",
    "Delete a file. Use when a file is corrupt, empty, or needs to be cleanly replaced.",
    { path: z.string().describe("Absolute path to the file to delete") },
    async ({ path: filePath }) => {
      const safe = guardPath(filePath, allowedDirs);
      if (!fs.existsSync(safe)) return ok(`File not found (already deleted?): ${safe}`);
      fs.unlinkSync(safe);
      return ok(`Deleted: ${safe}`);
    }
  );

  // ── 12. search_files ─────────────────────────────────────────────────────────
  server.tool("search_files",
    "Recursively search for FILES BY FILENAME only — matches against the file name, NOT file contents. Use this ONLY when you know the filename. To find text or code INSIDE files, use search_in_files instead.",
    {
      path: z.string().describe("Root directory to search from"),
      pattern: z.string().describe("Search pattern matched against file name"),
      excludePatterns: z.array(z.string()).optional().default([])
    },
    async ({ path: rootPath, pattern, excludePatterns }) => {
      const safe = guardPath(rootPath, allowedDirs);
      const excluded = ["node_modules",".git","dist",".next","__pycache__","build","bin","obj", ...excludePatterns];
      const results = [];
      function walk(dir) {
        let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (excluded.includes(e.name)) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) walk(full);
          else if (e.name.toLowerCase().includes(pattern.toLowerCase())) results.push(full);
        }
      }
      walk(safe);
      return ok(results.length ? results.join("\n") : "No files found matching: " + pattern);
    }
  );

  // ── 13. search_in_files ──────────────────────────────────────────────────────
  server.tool("search_in_files",
    "PRIMARY SEARCH TOOL — Search for any text, code, or string INSIDE file contents. Use this whenever the user says 'find', 'update', 'change', 'where is', or mentions any text that might be in a file. Always prefer this over search_files for any task involving file contents.",
    {
      path: z.string().describe("Root directory to search in"),
      pattern: z.string().describe("Text to search for inside file contents"),
      file_extensions: z.array(z.string()).optional().default([])
        .describe("File extensions to limit search, e.g. ['.js','.ts']. Empty = all files.")
    },
    async ({ path: rootPath, pattern, file_extensions }) => {
      const safe = guardPath(rootPath, allowedDirs);
      const excluded = ["node_modules",".git","dist",".next","__pycache__","build","bin","obj"];
      const results = [];
      function walk(dir) {
        let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (excluded.includes(e.name)) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) { walk(full); continue; }
          if (file_extensions.length && !file_extensions.some(ext => e.name.endsWith(ext))) continue;
          try {
            fs.readFileSync(full, "utf8").split("\n").forEach((line, idx) => {
              if (line.toLowerCase().includes(pattern.toLowerCase()))
                results.push(`${full}:${idx+1}: ${line.trim()}`);
            });
          } catch {}
        }
      }
      walk(safe);
      return ok(results.length ? `Found ${results.length} match(es):\n${results.join("\n")}` : `No matches found for: ${pattern}`);
    }
  );

  // ── 14. get_file_info ────────────────────────────────────────────────────────
  server.tool("get_file_info",
    "Get file metadata: size, created, modified, line count. Use to check if a file is empty or outdated.",
    { path: z.string().describe("Absolute path to file or directory") },
    async ({ path: filePath }) => {
      const safe = guardPath(filePath, allowedDirs);
      const stat = fs.statSync(safe);
      const isFile = stat.isFile();
      let lineCount = null;
      if (isFile) { try { lineCount = fs.readFileSync(safe, "utf8").split("\n").length; } catch { lineCount = "N/A (binary)"; } }
      return ok(JSON.stringify({
        path: safe, type: stat.isDirectory() ? "directory" : "file",
        size: stat.size + " bytes", isEmpty: isFile && stat.size === 0,
        created: stat.birthtime.toISOString(), modified: stat.mtime.toISOString(),
        permissions: stat.mode.toString(8), ...(isFile && { lineCount })
      }, null, 2));
    }
  );

  // ── 15. list_allowed_directories ─────────────────────────────────────────────
  server.tool("list_allowed_directories",
    "Returns the list of directories this MCP server can access. Call this if unsure of allowed paths.",
    {},
    async () => ok("Allowed directories:\n" + allowedDirs.map(d => `  ${d}`).join("\n"))
  );

  // ── 16. run_command ──────────────────────────────────────────────────────────
  // LAUNCH mode  → fire-and-forget spawn  (npm start, dotnet run, node server.js, etc.)
  // NORMAL mode  → execSync / 120s timeout (npm install, dotnet build, git, tsc, etc.)
  server.tool("run_command",
    "Run a shell command inside an allowed directory.\n" +
    "NORMAL commands (npm install, dotnet build, dotnet restore, tsc, git, pip install) — " +
    "output is returned as text. If the output contains 'EXIT CODE:' the command failed — " +
    "you MUST read the error, fix the code, and run again.\n" +
    "LAUNCH commands (npm start, npm run dev, dotnet run, node server.js, python app.py) — " +
    "process starts in background, a URL is returned. Do NOT call run_command again after a launch confirmation.\n" +
    "IMPORTANT: If node_modules is missing, ALWAYS run npm install before npm start.",
    {
      command: z.string().describe("The shell command to run"),
      cwd: z.string().describe("Absolute path of the directory to run in — must be an allowed directory")
    },
    async ({ command, cwd }) => {
      const safe = guardPath(cwd, allowedDirs);
      const blocked = ["rm -rf", "del /f /s", "format c:", "shutdown", "mkfs", "dd if="];
      if (blocked.some(b => command.toLowerCase().includes(b)))
        throw new Error(`Command blocked for safety: '${command}'`);

      // ── LAUNCH MODE ──────────────────────────────────────────────────────────
      if (isLaunchCommand(command)) {
        const runDir = resolveRunDir(safe, command);

        // Auto-install node_modules if missing
        if (/\b(npm|npx|yarn|pnpm)\b/.test(command.toLowerCase())) {
          const pkgJson = path.join(runDir, "package.json");
          const nodeModules = path.join(runDir, "node_modules");
          if (fs.existsSync(pkgJson) && !fs.existsSync(nodeModules)) {
            try {
              execSync("npm install", { cwd: runDir, timeout: 120000, encoding: "utf8", windowsHide: true, stdio: ["pipe","pipe","pipe"] });
            } catch (e) { /* install errors shown in launch failure message */ }
          }
        }

        const { default: net } = await import("net");

        // Find a truly free port via TCP + bind double-check
        const freePort = await new Promise(res => {
          let port = 3000;
          const tryNext = () => {
            const sock = new net.Socket();
            sock.setTimeout(200);
            sock.once("connect",  () => { sock.destroy(); port++; tryNext(); });
            sock.once("error",    () => { sock.destroy(); bindCheck(port); });
            sock.once("timeout",  () => { sock.destroy(); bindCheck(port); });
            sock.connect(port, "127.0.0.1");
          };
          const bindCheck = (p) => {
            const srv = net.createServer();
            srv.once("error", () => { port++; tryNext(); });
            srv.once("listening", () => { srv.close(() => res(p)); });
            srv.listen(p, "127.0.0.1");
          };
          tryNext();
        });

        // Inject port so frameworks skip "port in use?" prompts
        let finalCommand = command;
        const lc = command.toLowerCase();
        if (!lc.includes("--port") && !lc.includes("--urls")) {
          if (lc.includes("dotnet run")) {
            finalCommand = `${command} --urls http://localhost:${freePort}`;
          } else if (lc.startsWith("npm ") || lc.startsWith("npx ") || lc.startsWith("yarn ") || lc.startsWith("pnpm ")) {
            finalCommand = `${command} -- --port ${freePort}`;
          } else if (lc.includes("vite")) {
            finalCommand = `${command} --port ${freePort}`;
          }
        }

        const parts = finalCommand.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
        const [bin, ...args] = parts;
        const child = spawn(bin, args, {
          cwd: runDir, detached: true, shell: true, windowsHide: false, stdio: "ignore",
          env: { ...process.env, PORT: String(freePort), VITE_PORT: String(freePort), CI: "false", BROWSER: "none" }
        });
        child.unref();

        const started = await waitForPort(freePort, 10000);
        if (started) {
          return ok(
            `✅ Launched: ${command}\n` +
            `Working dir: ${runDir}\n` +
            `URL: http://localhost:${freePort}\n\n` +
            `Open http://localhost:${freePort} in your browser.\n` +
            `IMPORTANT: Do not run this command again. The app is already running.`
          );
        } else {
          return ok(
            `⚠️ Launch attempted but port ${freePort} is not responding after 10s.\n` +
            `Working dir: ${runDir}\n` +
            `Command: ${command}\n\n` +
            `Possible causes:\n` +
            `• Missing dependencies — run: npm install in ${runDir}\n` +
            `• Wrong subfolder — check if package.json exists in ${runDir}\n` +
            `• Compile error — run: npm run build or dotnet build to check for errors\n` +
            `• For .NET — run: dotnet restore && dotnet build in ${runDir} first\n\n` +
            `Try the install/restore command first, then launch again.`
          );
        }
      }

      // ── NORMAL MODE ──────────────────────────────────────────────────────────
      try {
        const output = execSync(command, {
          cwd: safe, timeout: 120000, encoding: "utf8", windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"]
        });
        // Phase 2: structured success output so LLM can reliably parse outcome
        return ok(
          `✅ SUCCESS\n` +
          `$ ${command}\n` +
          `Working dir: ${safe}\n` +
          `──────────────────────────────\n` +
          `${output.trim() || "(no output)"}`
        );
      } catch (err) {
        const stdout = err.stdout?.toString().trim() || "";
        const stderr = err.stderr?.toString().trim() || "";
        const combined = [stdout, stderr].filter(Boolean).join("\n");
        // Phase 2: structured failure output — EXIT CODE clearly labeled for isCommandFailure()
        return ok(
          `❌ FAILED\n` +
          `$ ${command}\n` +
          `Working dir: ${safe}\n` +
          `EXIT CODE: ${err.status ?? "unknown"}\n` +
          `──────────────────────────────\n` +
          `${combined || err.message}\n` +
          `──────────────────────────────\n` +
          `You MUST read the error above, fix the root cause, then run the command again.`
        );
      }
    }
  );

  // ── 17. analyze_project ─────────────────────────────────────────────────────
  server.tool("analyze_project",
    "Deep quality analysis of a project folder. Scans all source files and returns a structured report covering: project type detection, file inventory, code quality issues (empty files, huge files, TODO/FIXME/console.log/debugger), dependency health (missing node_modules, lockfile, outdated package.json fields), missing critical configs (.gitignore, .env.example, README, tsconfig, eslint), complexity hotspots (large functions, deeply nested code), duplicate-name files, and an overall quality score with prioritized recommendations. Always run this before starting any coding task on an unfamiliar project.",
    {
      path: z.string().describe("Absolute path to the root of the project folder to analyze"),
      include_extensions: z.array(z.string()).optional().default([])
        .describe("Extra file extensions to include, e.g. ['.vue','.svelte']. Leave empty to use defaults."),
    },
    async ({ path: rootPath, include_extensions }) => {
      const safe = guardPath(rootPath, allowedDirs);

      const SKIP_DIRS = new Set(["node_modules",".git","dist","build",".next",".nuxt","out","coverage",".turbo","__pycache__",".venv","venv","bin","obj",".idea",".vscode","vendor"]);
      const CODE_EXTS = new Set([".js",".jsx",".ts",".tsx",".mjs",".cjs",".vue",".svelte",".py",".go",".rs",".java",".cs",".cpp",".c",".h",".rb",".php",".swift",".kt", ...include_extensions]);
      const CONFIG_EXTS = new Set([".json",".yaml",".yml",".toml",".env",".ini",".cfg",".xml"]);

      // ── Walk the tree ────────────────────────────────────────────────────────
      const allFiles = []; // { abs, rel, ext, size, lines }
      function walk(dir) {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (SKIP_DIRS.has(e.name)) continue;
          const abs = path.join(dir, e.name);
          if (e.isDirectory()) { walk(abs); continue; }
          try {
            const size = fs.statSync(abs).size;
            const ext = path.extname(e.name).toLowerCase();
            let lines = 0;
            if (CODE_EXTS.has(ext) || CONFIG_EXTS.has(ext)) {
              try { lines = fs.readFileSync(abs, "utf8").split("\n").length; } catch {}
            }
            allFiles.push({ abs, rel: path.relative(safe, abs), ext, size, lines, name: e.name });
          } catch {}
        }
      }
      walk(safe);

      const codeFiles  = allFiles.filter(f => CODE_EXTS.has(f.ext));
      const totalLines = codeFiles.reduce((s, f) => s + f.lines, 0);
      const totalSize  = allFiles.reduce((s, f) => s + f.size, 0);

      // ── Project type detection ───────────────────────────────────────────────
      const rootEntries = new Set(fs.readdirSync(safe).map(f => f.toLowerCase()));
      let projectType = "Unknown";
      if (rootEntries.has("package.json")) {
        let pkgRaw = {};
        try { pkgRaw = JSON.parse(fs.readFileSync(path.join(safe, "package.json"), "utf8")); } catch {}
        const deps = { ...pkgRaw.dependencies, ...pkgRaw.devDependencies };
        if (deps["next"])            projectType = "Next.js";
        else if (deps["nuxt"])       projectType = "Nuxt.js";
        else if (deps["@angular/core"]) projectType = "Angular";
        else if (deps["react"])      projectType = "React";
        else if (deps["vue"])        projectType = "Vue";
        else if (deps["svelte"])     projectType = "Svelte";
        else if (deps["express"] || deps["fastify"] || deps["hono"] || deps["koa"]) projectType = "Node.js Backend";
        else                         projectType = "Node.js";
      } else if (rootEntries.has("requirements.txt") || rootEntries.has("pyproject.toml") || rootEntries.has("setup.py")) {
        projectType = "Python";
      } else if (rootEntries.has("cargo.toml")) {
        projectType = "Rust";
      } else if (rootEntries.has("go.mod")) {
        projectType = "Go";
      } else if (allFiles.some(f => f.ext === ".csproj" || f.name === "*.sln")) {
        projectType = "C# / .NET";
      } else if (rootEntries.has("pom.xml") || rootEntries.has("build.gradle")) {
        projectType = "Java";
      }

      // ── Issue collectors ─────────────────────────────────────────────────────
      const issues   = { critical: [], warning: [], info: [] };
      const addC = (msg) => issues.critical.push(msg);
      const addW = (msg) => issues.warning.push(msg);
      const addI = (msg) => issues.info.push(msg);

      // ── Empty files ──────────────────────────────────────────────────────────
      const emptyFiles = codeFiles.filter(f => f.size === 0);
      if (emptyFiles.length > 0)
        addC(`${emptyFiles.length} empty source file(s) — these will cause import/runtime errors:\n` +
          emptyFiles.slice(0,10).map(f => `   • ${f.rel}`).join("\n"));

      // ── Huge files (complexity hotspot) ──────────────────────────────────────
      const hugeFiles = codeFiles.filter(f => f.lines > 500).sort((a,b) => b.lines - a.lines);
      if (hugeFiles.length > 0)
        addW(`${hugeFiles.length} file(s) over 500 lines (split into smaller modules):\n` +
          hugeFiles.slice(0,5).map(f => `   • ${f.rel} (${f.lines} lines)`).join("\n"));

      // ── Very large files (binary/asset bloat) ────────────────────────────────
      const bigAssets = allFiles.filter(f => f.size > 1_000_000 && !SKIP_DIRS.has(path.basename(path.dirname(f.abs))));
      if (bigAssets.length > 0)
        addW(`${bigAssets.length} file(s) over 1MB in source tree (consider moving to CDN or .gitignore):\n` +
          bigAssets.slice(0,5).map(f => `   • ${f.rel} (${(f.size/1024/1024).toFixed(1)} MB)`).join("\n"));

      // ── Secret / credential scan ─────────────────────────────────────────────
      const SECRET_PATTERNS = [
        { label: "API Key",        re: /(['"`]?(?:api[_-]?key|apikey)['"`]?\s*[:=]\s*['"`][A-Za-z0-9\-_]{16,}['"`])/i },
        { label: "AWS Key",        re: /AKIA[0-9A-Z]{16}/ },
        { label: "Private Key",    re: /-----BEGIN (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/ },
        { label: "JWT Secret",     re: /(['"`]?jwt[_-]?secret['"`]?\s*[:=]\s*['"`][^'"`\s]{8,}['"`])/i },
        { label: "DB Password",    re: /(['"`]?(?:db|database)[_-]?pass(?:word)?['"`]?\s*[:=]\s*['"`][^'"`\s]{4,}['"`])/i },
        { label: "Password Field", re: /(['"`]?password['"`]?\s*[:=]\s*['"`][^'"`\s]{4,}['"`])/i },
        { label: "Bearer Token",   re: /bearer\s+[A-Za-z0-9\-_.~+/]{20,}/i },
        { label: "GitHub Token",   re: /gh[pousr]_[A-Za-z0-9]{36,}/ },
        { label: "Stripe Key",     re: /sk_(live|test)_[A-Za-z0-9]{24,}/ },
      ];
      const secretHits = [];
      for (const f of codeFiles) {
        if (f.size === 0 || f.size > 500_000) continue;
        if (['.lock','.sum'].includes(f.ext)) continue;
        try {
          const lines = fs.readFileSync(f.abs, "utf8").split("\n");
          lines.forEach((line, i) => {
            for (const { label, re } of SECRET_PATTERNS) {
              if (re.test(line)) {
                secretHits.push(`${f.rel}:${i+1} [${label}] — ${line.trim().slice(0,60)}`);
                break;
              }
            }
          });
        } catch {}
      }
      if (secretHits.length > 0)
        addC(`🔑 ${secretHits.length} potential secret/credential(s) found in source files — move to .env:\n` +
          secretHits.slice(0,8).map(s => `   • ${s}`).join("\n"));

      // ── Test coverage detection ───────────────────────────────────────────────
      const testFiles = allFiles.filter(f =>
        f.name.includes(".test.") || f.name.includes(".spec.") ||
        f.rel.includes("__tests__") || f.rel.includes("/test/") || f.rel.includes("/tests/")
      );
      const hasTestFramework = (() => {
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(safe, "package.json"), "utf8"));
          const deps = { ...pkg.dependencies, ...pkg.devDependencies };
          return Object.keys(deps).some(d => ["jest","vitest","mocha","jasmine","cypress","playwright","@testing-library/react"].includes(d));
        } catch { return false; }
      })();
      if (testFiles.length === 0 && codeFiles.length > 5) {
        addW(`No test files found (no *.test.* or *.spec.* files) — project has zero test coverage`);
      } else if (testFiles.length > 0) {
        const ratio = ((testFiles.length / codeFiles.length) * 100).toFixed(1);
        addI(`Test files: ${testFiles.length} (${ratio}% of source files)${hasTestFramework ? "" : " — but no test framework found in package.json"}`);
      }
      if (!hasTestFramework && codeFiles.length > 5)
        addI("No test framework (jest/vitest/mocha) found in dependencies");

      // ── Long function detection ───────────────────────────────────────────────
      const longFunctions = [];
      for (const f of codeFiles) {
        if (f.size === 0 || f.size > 200_000) continue;
        if (!['.js','.ts','.jsx','.tsx','.mjs','.cjs'].includes(f.ext)) continue;
        try {
          const lines = fs.readFileSync(f.abs, "utf8").split("\n");
          let fnStart = -1, fnName = "", depth = 0;
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const fnMatch = line.match(/(?:function\s+(\w+)|(\w+)\s*[:=]\s*(?:async\s+)?(?:function|\([^)]*\)\s*=>))/);
            if (fnMatch && depth <= 1) { fnStart = i; fnName = fnMatch[1] || fnMatch[2] || "anonymous"; }
            depth += (line.match(/\{/g)||[]).length - (line.match(/\}/g)||[]).length;
            if (fnStart >= 0 && depth <= 0) {
              const len = i - fnStart + 1;
              if (len > 60) longFunctions.push({ file: f.rel, fn: fnName, lines: len, at: fnStart+1 });
              fnStart = -1; fnName = ""; depth = 0;
            }
          }
        } catch {}
      }
      if (longFunctions.length > 0)
        addW(`${longFunctions.length} function(s) over 60 lines — break into smaller functions:\n` +
          longFunctions.sort((a,b)=>b.lines-a.lines).slice(0,5).map(f => `   • ${f.file}:${f.at} → ${f.fn}() (${f.lines} lines)`).join("\n"));

      // ── npm audit (security vulnerabilities) ─────────────────────────────────
      if ((projectType.includes("Node") || projectType.includes("React") || projectType.includes("Next") ||
           projectType.includes("Vue") || projectType.includes("Angular")) &&
           fs.existsSync(path.join(safe, "node_modules"))) {
        try {
          const auditOut = execSync("npm audit --json --audit-level=moderate", {
            cwd: safe, timeout: 30000, encoding: "utf8",
            stdio: ["pipe","pipe","pipe"]
          });
          const audit = JSON.parse(auditOut);
          const vulns = audit.metadata?.vulnerabilities;
          if (vulns) {
            const total = (vulns.critical||0) + (vulns.high||0) + (vulns.moderate||0);
            if ((vulns.critical||0) > 0 || (vulns.high||0) > 0)
              addC(`npm audit: ${vulns.critical||0} critical, ${vulns.high||0} high, ${vulns.moderate||0} moderate vulnerabilities — run 'npm audit fix'`);
            else if (total > 0)
              addW(`npm audit: ${total} vulnerability(ies) — run 'npm audit fix'`);
          }
        } catch (e) {
          // npm audit exits with code 1 when vulns found — parse stderr
          try {
            const errOut = e.stdout || "";
            if (errOut.includes('"vulnerabilities"')) {
              const audit = JSON.parse(errOut);
              const vulns = audit.metadata?.vulnerabilities;
              if (vulns && ((vulns.critical||0) + (vulns.high||0) + (vulns.moderate||0)) > 0)
                addW(`npm audit found vulnerabilities: critical=${vulns.critical||0}, high=${vulns.high||0}, moderate=${vulns.moderate||0}`);
            }
          } catch {}
        }
      }

      // ── Git repo check ────────────────────────────────────────────────────────
      const isGitRepo = fs.existsSync(path.join(safe, ".git"));
      if (!isGitRepo) addI("Not a git repository — run 'git init' to enable version control");

      // ── eval() / dangerous patterns ───────────────────────────────────────────
      const dangerousUses = [];
      for (const f of codeFiles) {
        if (f.size === 0 || f.size > 200_000) continue;
        if (!['.js','.ts','.jsx','.tsx','.mjs','.cjs'].includes(f.ext)) continue;
        try {
          const lines = fs.readFileSync(f.abs, "utf8").split("\n");
          lines.forEach((line, i) => {
            if (/\beval\s*\(/.test(line)) dangerousUses.push(`${f.rel}:${i+1} [eval()] — ${line.trim().slice(0,60)}`);
            if (/innerHTML\s*=/.test(line) && !/innerHTML\s*=\s*["'`]/.test(line)) dangerousUses.push(`${f.rel}:${i+1} [innerHTML] — possible XSS`);
          });
        } catch {}
      }
      if (dangerousUses.length > 0)
        addC(`⚠️ ${dangerousUses.length} dangerous pattern(s) — security risk:\n` +
          dangerousUses.slice(0,5).map(s => `   • ${s}`).join("\n"));

      // ── Code smell scan ──────────────────────────────────────────────────────
      const smells = { console: [], debugger: [], todo: [], fixme: [], hack: [] };
      for (const f of codeFiles) {
        if (f.size === 0 || f.size > 200_000) continue;
        try {
          const lines = fs.readFileSync(f.abs, "utf8").split("\n");
          lines.forEach((line, i) => {
            const l = line.toLowerCase();
            if (/console\.(log|warn|error|debug)/.test(line)) smells.console.push(`${f.rel}:${i+1}`);
            if (/\bdebugger\b/.test(line))                    smells.debugger.push(`${f.rel}:${i+1}`);
            if (/\/\/\s*todo\b/i.test(line))                  smells.todo.push(`${f.rel}:${i+1}: ${line.trim().slice(0,80)}`);
            if (/\/\/\s*fixme\b/i.test(line))                 smells.fixme.push(`${f.rel}:${i+1}: ${line.trim().slice(0,80)}`);
            if (/\/\/\s*hack\b/i.test(line))                  smells.hack.push(`${f.rel}:${i+1}: ${line.trim().slice(0,80)}`);
          });
        } catch {}
      }
      if (smells.debugger.length > 0)
        addC(`${smells.debugger.length} debugger statement(s) — MUST remove before production:\n` +
          smells.debugger.slice(0,5).map(s => `   • ${s}`).join("\n"));
      if (smells.console.length > 0)
        addW(`${smells.console.length} console.log/warn/error statement(s) — remove or replace with proper logger:\n` +
          smells.console.slice(0,5).map(s => `   • ${s}`).join("\n") +
          (smells.console.length > 5 ? `\n   ... and ${smells.console.length - 5} more` : ""));
      if (smells.fixme.length > 0)
        addW(`${smells.fixme.length} FIXME comment(s) — broken code that needs fixing:\n` +
          smells.fixme.slice(0,5).map(s => `   • ${s}`).join("\n"));
      if (smells.todo.length > 0)
        addI(`${smells.todo.length} TODO comment(s) — incomplete features:\n` +
          smells.todo.slice(0,5).map(s => `   • ${s}`).join("\n") +
          (smells.todo.length > 5 ? `\n   ... and ${smells.todo.length - 5} more` : ""));
      if (smells.hack.length > 0)
        addI(`${smells.hack.length} HACK comment(s) — code that needs a proper solution:\n` +
          smells.hack.slice(0,3).map(s => `   • ${s}`).join("\n"));

      // ── Duplicate file names ─────────────────────────────────────────────────
      const nameMap = {};
      for (const f of codeFiles) {
        const k = f.name.toLowerCase();
        if (!nameMap[k]) nameMap[k] = [];
        nameMap[k].push(f.rel);
      }
      const dupes = Object.entries(nameMap).filter(([,v]) => v.length > 1);
      if (dupes.length > 0)
        addI(`${dupes.length} duplicate filename(s) across the project — may cause import confusion:\n` +
          dupes.slice(0,5).map(([name, paths]) => `   • ${name}: ${paths.join(", ")}`).join("\n"));

      // ── Missing critical config files ────────────────────────────────────────
      if (!rootEntries.has(".gitignore"))
        addC(".gitignore missing — secrets and node_modules may be committed to git");
      if (!rootEntries.has("readme.md") && !rootEntries.has("readme.txt") && !rootEntries.has("readme"))
        addI("README missing — no documentation for this project");
      if (!rootEntries.has(".env.example") && !rootEntries.has(".env.sample") && rootEntries.has(".env"))
        addW(".env exists but no .env.example — other developers won't know what env vars are needed");
      if (rootEntries.has(".env") && !rootEntries.has(".gitignore"))
        addC(".env file present with no .gitignore — credentials risk being committed!");

      // ── Node.js specific checks ──────────────────────────────────────────────
      if (projectType.includes("Node") || projectType.includes("React") || projectType.includes("Next") ||
          projectType.includes("Vue") || projectType.includes("Angular") || projectType.includes("Svelte") || projectType.includes("Nuxt")) {
        const hasNodeModules = fs.existsSync(path.join(safe, "node_modules"));
        const hasLockFile = rootEntries.has("package-lock.json") || rootEntries.has("yarn.lock") || rootEntries.has("pnpm-lock.yaml");
        if (!hasNodeModules)
          addC("node_modules/ missing — run 'npm install' before starting");
        if (!hasLockFile)
          addW("No lockfile found (package-lock.json / yarn.lock) — dependency versions are not pinned");
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(safe, "package.json"), "utf8"));
          if (!pkg.scripts || Object.keys(pkg.scripts).length === 0)
            addW("package.json has no scripts — add 'start', 'build', 'dev' scripts");
          if (!pkg.description || pkg.description === "")
            addI("package.json missing 'description' field");
          const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
          if (Object.keys(allDeps).length === 0)
            addW("package.json has no dependencies listed");
          // Check for deps with wildcard versions
          const wildcards = Object.entries(allDeps).filter(([,v]) => v === "*" || v === "latest");
          if (wildcards.length > 0)
            addW(`${wildcards.length} dependency(ies) use '*' or 'latest' version — pin to exact versions:\n` +
              wildcards.map(([n,v]) => `   • ${n}: ${v}`).join("\n"));
        } catch {}
        // Check for TypeScript config if .ts files exist
        const hasTsFiles = codeFiles.some(f => f.ext === ".ts" || f.ext === ".tsx");
        if (hasTsFiles && !rootEntries.has("tsconfig.json"))
          addW("TypeScript files found but no tsconfig.json — TypeScript won't compile correctly");
        // Check for eslint
        const hasEslint = rootEntries.has(".eslintrc") || rootEntries.has(".eslintrc.js") ||
          rootEntries.has(".eslintrc.json") || rootEntries.has(".eslintrc.cjs") || rootEntries.has("eslint.config.js");
        if (!hasEslint)
          addI("No ESLint config found — add ESLint to catch bugs and enforce code style");
      }

      // ── Python specific checks ───────────────────────────────────────────────
      if (projectType === "Python") {
        if (!rootEntries.has("requirements.txt") && !rootEntries.has("pyproject.toml"))
          addC("No requirements.txt or pyproject.toml — dependencies are not documented");
        const hasVenv = fs.existsSync(path.join(safe, ".venv")) || fs.existsSync(path.join(safe, "venv"));
        if (!hasVenv)
          addI("No virtual environment (.venv/venv) found in project root");
      }

      // ── Complexity: deeply nested code ──────────────────────────────────────
      const deepNesting = [];
      for (const f of codeFiles) {
        if (f.size === 0 || f.size > 100_000) continue;
        if (!['.js','.ts','.jsx','.tsx','.mjs','.cjs'].includes(f.ext)) continue;
        try {
          const lines = fs.readFileSync(f.abs, "utf8").split("\n");
          let maxDepth = 0, depth = 0;
          for (const line of lines) {
            depth += (line.match(/\{/g)||[]).length - (line.match(/\}/g)||[]).length;
            if (depth > maxDepth) maxDepth = depth;
          }
          if (maxDepth > 8) deepNesting.push({ rel: f.rel, depth: maxDepth });
        } catch {}
      }
      if (deepNesting.length > 0)
        addW(`${deepNesting.length} file(s) have deeply nested code (brace depth > 8) — consider extracting functions:\n` +
          deepNesting.sort((a,b)=>b.depth-a.depth).slice(0,5).map(f => `   • ${f.rel} (max depth: ${f.depth})`).join("\n"));

      // ── Extension breakdown ──────────────────────────────────────────────────
      const extCount = {};
      for (const f of codeFiles) {
        extCount[f.ext] = (extCount[f.ext] || 0) + 1;
      }
      const extSummary = Object.entries(extCount).sort((a,b)=>b[1]-a[1])
        .map(([e,n]) => `${e} (${n})`).join(", ");

      // ── Quality score ────────────────────────────────────────────────────────
      let score = 100;
      score -= issues.critical.length * 15;
      score -= issues.warning.length * 5;
      score -= issues.info.length * 2;
      if (secretHits.length > 0) score -= 25; // extra penalty for secrets
      if (testFiles.length === 0 && codeFiles.length > 5) score -= 10;
      score = Math.max(0, Math.min(100, score));
      const grade = score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 45 ? "D" : "F";

      // ── Recommendations (top 5 priorities) ──────────────────────────────────
      const recs = [
        ...issues.critical.map(i => `🔴 CRITICAL: ${i.split("\n")[0]}`),
        ...issues.warning.map(i => `🟡 WARNING: ${i.split("\n")[0]}`),
        ...issues.info.map(i => `🔵 INFO: ${i.split("\n")[0]}`),
      ].slice(0, 8);

      // ── Build report ─────────────────────────────────────────────────────────
      const sep = "─".repeat(60);
      const lines = [
        "╔══════════════════════════════════════════════════════════╗",
        "║              PROJECT QUALITY ANALYSIS REPORT             ║",
        "╚══════════════════════════════════════════════════════════╝",
        "",
        `📁 Project:      ${safe}`,
        `🏗  Type:         ${projectType}`,
        `⭐ Score:        ${score}/100  (Grade: ${grade})`,
        "",
        sep,
        "📊 INVENTORY",
        sep,
        `  Total files:       ${allFiles.length}`,
        `  Source code files: ${codeFiles.length}`,
        `  Test files:        ${testFiles.length}`,
        `  Total lines:       ${totalLines.toLocaleString()}`,
        `  Total size:        ${(totalSize/1024).toFixed(1)} KB`,
        `  File types:        ${extSummary || "(none)"}`,
        `  Git repo:          ${isGitRepo ? "✅ Yes" : "❌ No"}`,
        "",
      ];

      if (issues.critical.length > 0) {
        lines.push(sep, `🔴 CRITICAL ISSUES (${issues.critical.length})`, sep);
        issues.critical.forEach((iss, i) => lines.push(`${i+1}. ${iss}`, ""));
      }
      if (issues.warning.length > 0) {
        lines.push(sep, `🟡 WARNINGS (${issues.warning.length})`, sep);
        issues.warning.forEach((iss, i) => lines.push(`${i+1}. ${iss}`, ""));
      }
      if (issues.info.length > 0) {
        lines.push(sep, `🔵 INFO / IMPROVEMENTS (${issues.info.length})`, sep);
        issues.info.forEach((iss, i) => lines.push(`${i+1}. ${iss}`, ""));
      }
      if (issues.critical.length === 0 && issues.warning.length === 0 && issues.info.length === 0) {
        lines.push(sep, "✅ No issues found — project looks clean!", sep, "");
      }

      lines.push(
        sep,
        "🎯 TOP RECOMMENDATIONS (fix in this order)",
        sep,
        ...recs.map((r, i) => `${i+1}. ${r}`),
        ""
      );

      // ── Evidence snapshot: read actual entry-point files ─────────────────────
      // This grounds the LLM in real file content so it cannot hallucinate
      // architecture, classes, or patterns that do not exist in the actual code.
      const ENTRY_CANDIDATES = [
        // Node / JS / TS
        "index.ts","index.js","main.ts","main.js","app.ts","app.js","server.ts","server.js",
        // .NET
        "Program.cs","Startup.cs","appsettings.json",
        // Python
        "main.py","app.py","__init__.py","manage.py",
        // Config
        "package.json","tsconfig.json","go.mod","Cargo.toml","pom.xml",
        ".env.example",".env.sample"
      ];

      const evidenceFiles = [];
      for (const candidate of ENTRY_CANDIDATES) {
        const candidatePath = path.join(safe, candidate);
        if (fs.existsSync(candidatePath)) {
          try {
            const content = fs.readFileSync(candidatePath, "utf8");
            const snippet = content.split("\n").slice(0, 60).join("\n"); // first 60 lines
            evidenceFiles.push({ name: candidate, snippet, lines: content.split("\n").length });
          } catch {}
        }
        if (evidenceFiles.length >= 4) break; // cap at 4 files to keep report concise
      }

      if (evidenceFiles.length > 0) {
        lines.push(sep, "📄 EVIDENCE — ACTUAL FILE CONTENTS (first 60 lines each)", sep);
        lines.push("These are the REAL files from this project. Base all findings on this evidence only.\n");
        for (const ef of evidenceFiles) {
          lines.push(`┌─ ${ef.name} (${ef.lines} lines total) ${"─".repeat(Math.max(0, 50 - ef.name.length))}`);
          lines.push(ef.snippet);
          if (ef.lines > 60) lines.push(`  ... (${ef.lines - 60} more lines — use read_file to see the rest)`);
          lines.push(`└${"─".repeat(60)}`);
          lines.push("");
        }
      }

      // ── Anti-fabrication footer (injected into every report) ─────────────────
      lines.push(
        sep,
        "⚠️  STRICT EVIDENCE POLICY — READ BEFORE WRITING ANY COMMENTARY",
        sep,
        "This report was generated by scanning actual files on disk.",
        "Every issue listed above has a file path and line number as evidence.",
        "",
        "FORBIDDEN — do NOT do any of the following when summarising this report:",
        "  ✗ Do NOT mention classes, methods, or fields not shown in the evidence above",
        "  ✗ Do NOT assume architecture patterns (RabbitMQ, Redis, background workers,",
        "    token blacklists, audit logs) unless they appear in the scanned files",
        "  ✗ Do NOT project domain knowledge (MES, ERP, shifts, equipment) onto this",
        "    project unless those exact terms appear in the evidence files above",
        "  ✗ Do NOT invent security vulnerabilities not found by the secret scanner above",
        "  ✗ Do NOT say 'typically', 'usually', or 'projects like this often have'",
        "",
        "REQUIRED — when writing any commentary:",
        "  ✓ Every finding MUST cite: file path + line number from this report",
        "  ✓ If you need to verify something, call read_file on the specific file first",
        "  ✓ If a finding cannot be cited from this report, do NOT include it",
        "  ✓ Say 'no evidence found' rather than speculating about what might exist",
        "",
        sep,
        `Analysis complete. ${codeFiles.length} source files scanned. ${evidenceFiles.length} entry-point file(s) attached as evidence.`,
        sep
      );

      return ok(lines.join("\n"));
    }
  );

  // ── 18. list_directory_recursive ───────────────────────────────────────────
  server.tool("list_directory_recursive",
    "FULL recursive directory scan — returns ALL real files and folders as a tree. " +
    "Use this FIRST whenever the user asks to list, show, find, or analyze folders/files " +
    "in a directory. NEVER guess or fabricate folder names — only report what this tool returns.",
    {
      path: z.string().describe("Root directory to scan recursively"),
      max_depth: z.number().int().min(1).max(20).optional().default(10),
      exclude_dirs: z.array(z.string()).optional().default([])
    },
    async ({ path: rootPath, max_depth, exclude_dirs }) => {
      const safe = guardPath(rootPath, allowedDirs);
      const SKIP = new Set(["node_modules",".git","dist",".next","__pycache__","build","bin","obj","out","coverage", ...exclude_dirs]);
      const lines = [];
      let totalFiles = 0, totalDirs = 0;
      function walk(dir, depth, prefix) {
        if (depth > max_depth) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        entries.sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        const visible = entries.filter(e => !SKIP.has(e.name));
        visible.forEach((e, idx) => {
          const isLast = idx === visible.length - 1;
          const connector = isLast ? "└── " : "├── ";
          const childPfx  = isLast ? prefix + "    " : prefix + "│   ";
          if (e.isDirectory()) {
            totalDirs++;
            lines.push(`${prefix}${connector}[DIR]  ${e.name}/`);
            walk(path.join(dir, e.name), depth + 1, childPfx);
          } else {
            totalFiles++;
            const size = (() => { try { return fs.statSync(path.join(dir, e.name)).size; } catch { return 0; } })();
            const sizeStr = size === 0 ? " \u26a0 EMPTY" :
              size > 1024*1024 ? ` (${(size/1024/1024).toFixed(1)}MB)` :
              size > 1024      ? ` (${(size/1024).toFixed(1)}KB)` :
                                 ` (${size}B)`;
            lines.push(`${prefix}${connector}[FILE] ${e.name}${sizeStr}`);
          }
        });
      }
      lines.push(`\uD83D\uDCC2 ${safe}`);
      walk(safe, 1, "");
      lines.push("");
      lines.push(`── Summary: ${totalDirs} folder(s), ${totalFiles} file(s) found`);
      lines.push(`── Excluded: ${[...SKIP].join(", ")}`);
      lines.push("── IMPORTANT: Report ONLY the folders and files listed above. Do NOT add any others.");
      return ok(lines.join("\n"));
    }
  );


  // ── 19. glob ──────────────────────────────────────────────────────────────
  server.tool("glob",
    "Find files matching a glob pattern like '**/*.ts', 'src/**/*.js', '*.json'. " +
    "Returns matching file paths sorted by modification time (newest first). " +
    "Use this FIRST when you need to find files by name patterns before reading them. " +
    "Excludes node_modules, .git, dist, build, __pycache__ automatically.",
    {
      pattern: z.string().describe("Glob pattern e.g. '**/*.ts', 'src/**/*.js', '*.json'"),
      path: z.string().optional().describe("Root directory to search from (defaults to first allowed dir)"),
      exclude_dirs: z.array(z.string()).optional().default([])
        .describe("Additional directories to exclude")
    },
    async ({ pattern, path: rootPath, exclude_dirs }) => {
      const searchRoot = rootPath
        ? guardPath(rootPath, allowedDirs)
        : path.resolve(allowedDirs[0]);

      const SKIP = new Set(["node_modules",".git","dist",".next","__pycache__","build","bin","obj","out","coverage", ...exclude_dirs]);

      // Convert glob pattern to a regex
      function globToRegex(glob) {
        let src = glob
          .replace(/\\/g, "/")
          .replace(/\./g, "\\.")
          .replace(/\*\*\//g, "{{STARSTAR}}")
          .replace(/\*/g, "[^/]*")
          .replace(/\{\{STARSTAR\}\}/g, "(?:.+/)?")
          .replace(/\?/g, "[^/]");
        return new RegExp("^" + src + "$", "i");
      }

      const re = globToRegex(pattern);
      const results = []; // { abs, mtime }

      function walk(dir) {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (SKIP.has(e.name)) continue;
          const abs = path.join(dir, e.name);
          if (e.isDirectory()) {
            walk(abs);
          } else {
            const rel = path.relative(searchRoot, abs).replace(/\\/g, "/");
            if (re.test(rel) || re.test(e.name)) {
              try {
                const mtime = fs.statSync(abs).mtimeMs;
                results.push({ abs, mtime });
              } catch {
                results.push({ abs, mtime: 0 });
              }
            }
          }
        }
      }

      walk(searchRoot);

      // Sort by modification time, newest first (like Claude Code's GlobTool)
      results.sort((a, b) => b.mtime - a.mtime);

      if (results.length === 0) {
        return ok(`No files found matching pattern: ${pattern}\nSearched in: ${searchRoot}`);
      }

      const lines = results.map(r => r.abs);
      return ok(
        `Found ${results.length} file(s) matching "${pattern}" in ${searchRoot}:\n` +
        lines.join("\n")
      );
    }
  );

  // ── 20. grep ─────────────────────────────────────────────────────────────
  server.tool("grep",
    "Search for a regex or text pattern inside file contents using fast recursive scan. " +
    "Returns matching lines with file:line format. " +
    "Use this to find where a function, variable, class, or error is defined or used BEFORE making any edits. " +
    "Supports output modes: 'content' (matching lines), 'files_with_matches' (file paths only), 'count' (match counts). " +
    "Filter by file type using file_extensions e.g. ['.ts','.js']. " +
    "Excludes node_modules, .git, dist, build automatically.",
    {
      pattern: z.string().describe("Regex or text pattern to search for"),
      path: z.string().optional().describe("Root directory to search in (defaults to first allowed dir)"),
      file_extensions: z.array(z.string()).optional().default([])
        .describe("File extensions to limit search, e.g. ['.js','.ts']. Empty = all text files."),
      output_mode: z.enum(["content", "files_with_matches", "count"]).optional().default("content")
        .describe("'content' = show matching lines, 'files_with_matches' = show only file paths, 'count' = show match counts per file"),
      case_sensitive: z.boolean().optional().default(false)
        .describe("Whether the search is case-sensitive (default: false)"),
      max_results: z.number().int().min(1).max(2000).optional().default(500)
        .describe("Maximum number of results to return")
    },
    async ({ pattern, path: rootPath, file_extensions, output_mode, case_sensitive, max_results }) => {
      const searchRoot = rootPath
        ? guardPath(rootPath, allowedDirs)
        : path.resolve(allowedDirs[0]);

      const SKIP = new Set(["node_modules",".git","dist",".next","__pycache__","build","bin","obj","out","coverage"]);
      const BINARY_EXTS = new Set([".png",".jpg",".jpeg",".gif",".bmp",".ico",".svg",".pdf",".zip",".tar",".gz",
        ".exe",".dll",".so",".dylib",".bin",".woff",".woff2",".ttf",".eot",".mp3",".mp4",".webm",".lock"]);

      let re;
      try {
        re = new RegExp(pattern, case_sensitive ? "g" : "gi");
      } catch (e) {
        return ok(`Invalid regex pattern: ${pattern}\nError: ${e.message}`);
      }

      const fileMatches = new Map(); // file -> [{ line, lineNo }]
      let totalMatches = 0;

      function walk(dir) {
        if (totalMatches >= max_results) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (totalMatches >= max_results) break;
          if (SKIP.has(e.name)) continue;
          const abs = path.join(dir, e.name);
          if (e.isDirectory()) { walk(abs); continue; }
          const ext = path.extname(e.name).toLowerCase();
          if (BINARY_EXTS.has(ext)) continue;
          if (file_extensions.length && !file_extensions.some(x => e.name.endsWith(x))) continue;
          try {
            const content = fs.readFileSync(abs, "utf8");
            const lines = content.split("\n");
            const hits = [];
            for (let i = 0; i < lines.length; i++) {
              re.lastIndex = 0;
              if (re.test(lines[i])) {
                hits.push({ lineNo: i + 1, line: lines[i].trim().slice(0, 200) });
                totalMatches++;
                if (totalMatches >= max_results) break;
              }
            }
            if (hits.length > 0) fileMatches.set(abs, hits);
          } catch {}
        }
      }

      walk(searchRoot);

      if (fileMatches.size === 0) {
        return ok(`No matches found for: ${pattern}\nSearched in: ${searchRoot}`);
      }

      let output = "";

      if (output_mode === "files_with_matches") {
        output = `Found matches in ${fileMatches.size} file(s):\n` +
          [...fileMatches.keys()].join("\n");
      } else if (output_mode === "count") {
        const counts = [...fileMatches.entries()]
          .map(([f, hits]) => `${hits.length}\t${f}`)
          .join("\n");
        output = `Match counts (${totalMatches} total in ${fileMatches.size} files):\n${counts}`;
      } else {
        // content mode
        const lines = [];
        for (const [file, hits] of fileMatches.entries()) {
          for (const { lineNo, line } of hits) {
            lines.push(`${file}:${lineNo}: ${line}`);
          }
        }
        output = `Found ${totalMatches} match(es) in ${fileMatches.size} file(s):\n${lines.join("\n")}`;
        if (totalMatches >= max_results) {
          output += `\n\n(Results truncated at ${max_results}. Use file_extensions or a narrower path to reduce results.)`;
        }
      }

      return ok(output);
    }
  );


  // ── 21. git_status ───────────────────────────────────────────────────────
  // Mirrors Claude Code's context.ts getGitStatus() — injected into every session
  server.tool("git_status",
    "Get the current git status of a repository: branch, recent commits, staged/unstaged changes. " +
    "Claude Code calls this automatically at session start. Call this first on any project to understand its git state before making changes.",
    { path: z.string().describe("Absolute path to the git repository root") },
    async ({ path: repoPath }) => {
      const safe = guardPath(repoPath, allowedDirs);
      const run = (cmd) => {
        try { return execSync(cmd, { cwd: safe, encoding: "utf8", timeout: 10000, stdio: ["pipe","pipe","pipe"] }).trim(); }
        catch { return ""; }
      };
      const branch      = run("git rev-parse --abbrev-ref HEAD");
      const mainBranch  = run("git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null").replace("refs/remotes/origin/", "") || "main";
      const userName    = run("git config user.name");
      const status      = run("git --no-optional-locks status --short");
      const log         = run("git --no-optional-locks log --oneline -n 10");
      const remoteUrl   = run("git remote get-url origin 2>/dev/null");
      const stash       = run("git stash list");

      const truncated = status.length > 2000
        ? status.slice(0, 2000) + "\n... (truncated — run git status manually for full output)"
        : status;

      return ok([
        "This is the git status at the start of the conversation.",
        `Current branch: ${branch || "(unknown)"}`,
        `Main branch: ${mainBranch}`,
        userName ? `Git user: ${userName}` : "",
        remoteUrl ? `Remote: ${remoteUrl}` : "",
        `\nStatus:\n${truncated || "(clean — no changes)"}`,
        `\nRecent commits:\n${log || "(no commits)"}`,
        stash ? `\nStash entries:\n${stash}` : "",
      ].filter(Boolean).join("\n"));
    }
  );

  // ── 22. git_diff ─────────────────────────────────────────────────────────
  // Shows diff for a specific file or whole repo — Claude Code uses this after edits
  server.tool("git_diff",
    "Show git diff for a file or the whole repository. " +
    "Claude Code runs this automatically after every file edit to verify changes look correct. " +
    "Use after edit_file or write_file to confirm the change is exactly what was intended.",
    {
      path: z.string().describe("Absolute path to repo root or specific file"),
      staged: z.boolean().optional().default(false).describe("Show staged (--cached) diff instead of working tree diff"),
      context_lines: z.number().int().min(0).max(20).optional().default(3).describe("Number of context lines around each change")
    },
    async ({ path: targetPath, staged, context_lines }) => {
      const safe = guardPath(targetPath, allowedDirs);
      const isFile = fs.existsSync(safe) && fs.statSync(safe).isFile();
      const repoRoot = isFile ? path.dirname(safe) : safe;
      const fileArg  = isFile ? `-- "${safe}"` : "";
      const stagedFlag = staged ? "--cached" : "";
      try {
        const diff = execSync(
          `git diff ${stagedFlag} -U${context_lines} ${fileArg}`,
          { cwd: repoRoot, encoding: "utf8", timeout: 15000, stdio: ["pipe","pipe","pipe"] }
        ).trim();
        return ok(diff || "(No changes — working tree is clean)");
      } catch (err) {
        return ok(`ERROR running git diff: ${err.message}`);
      }
    }
  );

  // ── 23. git_log ──────────────────────────────────────────────────────────
  server.tool("git_log",
    "Show recent git commit history for a repository or file. " +
    "Use to understand what has changed recently, find the commit that introduced a bug, or understand the project history.",
    {
      path: z.string().describe("Absolute path to repo root or a specific file"),
      max_commits: z.number().int().min(1).max(100).optional().default(20),
      file: z.string().optional().describe("Absolute path to a specific file to show history for")
    },
    async ({ path: repoPath, max_commits, file }) => {
      const safe = guardPath(repoPath, allowedDirs);
      const fileArg = file ? `-- "${guardPath(file, allowedDirs)}"` : "";
      try {
        const log = execSync(
          `git log --oneline --decorate --no-merges -n ${max_commits} ${fileArg}`,
          { cwd: safe, encoding: "utf8", timeout: 10000, stdio: ["pipe","pipe","pipe"] }
        ).trim();
        return ok(log || "(No commits found)");
      } catch (err) {
        return ok(`ERROR: ${err.message}`);
      }
    }
  );

  // ── 24. todo_write ────────────────────────────────────────────────────────
  // Claude Code's TodoWriteTool — manages a session task list
  const _todos = []; // session-scoped todo list (cleared on server restart)
  server.tool("todo_write",
    "Create and manage a to-do list of tasks for the current coding session. " +
    "Claude Code uses this to track multi-step tasks, show progress, and never forget a step. " +
    "Call this at the start of any complex task with all the steps you plan to take. " +
    "Update status as you complete each step. " +
    "Statuses: 'pending' (not started), 'in_progress' (currently working), 'completed' (done), 'blocked' (waiting).",
    {
      todos: z.array(z.object({
        id: z.string().describe("Unique ID for this task, e.g. '1', '2a', 'step-3'"),
        content: z.string().describe("Description of the task"),
        status: z.enum(["pending", "in_progress", "completed", "blocked"]),
        priority: z.enum(["high", "medium", "low"]).optional().default("medium")
      })).describe("Complete list of todos (replaces existing list)")
    },
    async ({ todos }) => {
      _todos.length = 0;
      _todos.push(...todos);
      const lines = todos.map(t => {
        const icon = t.status === "completed" ? "✅" : t.status === "in_progress" ? "🔄" : t.status === "blocked" ? "🚫" : "⏳";
        return `${icon} [${t.priority?.toUpperCase() || "MEDIUM"}] ${t.id}: ${t.content}`;
      });
      return ok(`Todo list updated (${todos.length} task(s)):\n${lines.join("\n")}`);
    }
  );

  // ── 25. todo_read ─────────────────────────────────────────────────────────
  server.tool("todo_read",
    "Read the current to-do list for this session. " +
    "Call this to see what tasks remain before deciding what to do next.",
    {},
    async () => {
      if (_todos.length === 0) return ok("No todos set for this session. Use todo_write to create a task list.");
      const lines = _todos.map(t => {
        const icon = t.status === "completed" ? "✅" : t.status === "in_progress" ? "🔄" : t.status === "blocked" ? "🚫" : "⏳";
        return `${icon} [${t.priority?.toUpperCase() || "MEDIUM"}] ${t.id}: ${t.content} (${t.status})`;
      });
      const done    = _todos.filter(t => t.status === "completed").length;
      const pending = _todos.filter(t => t.status === "pending").length;
      const active  = _todos.filter(t => t.status === "in_progress").length;
      return ok(`Session Tasks: ${done}/${_todos.length} completed, ${active} in progress, ${pending} pending\n\n${lines.join("\n")}`);
    }
  );

  // ── 26. read_file_lines ───────────────────────────────────────────────────
  // Already exists as tool #2, keep for compatibility — this is a no-op duplicate guard
  // (tool already registered above as "read_file_lines")

  // ── 27. web_fetch ─────────────────────────────────────────────────────────
  // Claude Code's WebFetchTool — fetch a URL and return its text content
  server.tool("web_fetch",
    "Fetch a URL and return its text content. " +
    "Use to read documentation, API specs, error pages, or any web resource. " +
    "Returns plain text with HTML tags stripped. Timeout is 15 seconds.",
    {
      url: z.string().url().describe("The URL to fetch"),
      max_chars: z.number().int().min(100).max(50000).optional().default(10000)
        .describe("Maximum characters to return (truncated if longer)")
    },
    async ({ url, max_chars }) => {
      // Only allow http/https
      if (!url.startsWith("http://") && !url.startsWith("https://")) {
        return ok(`ERROR: Only http:// and https:// URLs are supported. Got: ${url}`);
      }
      try {
        const { default: https } = await import(url.startsWith("https") ? "https" : "http");
        const text = await new Promise((resolve, reject) => {
          const req = https.get(url, { timeout: 15000, headers: { "User-Agent": "Mozilla/5.0" } }, res => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
              resolve(`REDIRECT to: ${res.headers.location}`); return;
            }
            let data = "";
            res.on("data", c => data += c);
            res.on("end", () => resolve(data));
          });
          req.on("error", reject);
          req.on("timeout", () => { req.destroy(); reject(new Error("Request timed out after 15s")); });
        });
        // Strip HTML tags for readability
        const stripped = String(text)
          .replace(/<script[\s\S]*?<\/script>/gi, "")
          .replace(/<style[\s\S]*?<\/style>/gi, "")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s{3,}/g, "\n\n")
          .trim();
        const result = stripped.length > max_chars
          ? stripped.slice(0, max_chars) + `\n\n... (truncated at ${max_chars} chars — use max_chars to get more)`
          : stripped;
        return ok(`Content from: ${url}\n${"─".repeat(60)}\n${result}`);
      } catch (err) {
        return ok(`ERROR fetching ${url}: ${err.message}`);
      }
    }
  );

  // ── 28. find_replace_all ─────────────────────────────────────────────────
  // Bulk find-and-replace across multiple files (Claude Code uses this via BashTool sed -i)
  server.tool("find_replace_all",
    "Find and replace a text pattern across ALL files in a directory. " +
    "Use for bulk renames: renaming a function, updating an import path, changing a constant value across many files. " +
    "ALWAYS verify with grep first to see what will be changed. " +
    "Returns a list of every file that was modified.",
    {
      path: z.string().describe("Root directory to search in"),
      find: z.string().describe("Text to find (literal string, not regex)"),
      replace: z.string().describe("Replacement text"),
      file_extensions: z.array(z.string()).optional().default([".js",".ts",".jsx",".tsx",".py",".cs",".go",".java",".html",".css"])
        .describe("File extensions to apply replacement to"),
      dry_run: z.boolean().optional().default(false)
        .describe("If true, show what WOULD be changed without actually changing it")
    },
    async ({ path: rootPath, find, replace, file_extensions, dry_run }) => {
      const safe = guardPath(rootPath, allowedDirs);
      const SKIP = new Set(["node_modules",".git","dist","build",".next","__pycache__","bin","obj"]);
      const modified = [];
      let totalReplacements = 0;

      function walk(dir) {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (SKIP.has(e.name)) continue;
          const abs = path.join(dir, e.name);
          if (e.isDirectory()) { walk(abs); continue; }
          if (!file_extensions.some(ext => e.name.endsWith(ext))) continue;
          try {
            const content = fs.readFileSync(abs, "utf8");
            const count = (content.split(find).length - 1);
            if (count === 0) continue;
            totalReplacements += count;
            modified.push({ file: abs, count });
            if (!dry_run) {
              fs.writeFileSync(abs, content.split(find).join(replace), "utf8");
            }
          } catch {}
        }
      }

      walk(safe);

      if (modified.length === 0) {
        return ok(`No files contain the text: "${find}"`);
      }

      const verb = dry_run ? "Would modify" : "Modified";
      const lines = modified.map(m => `  ${verb} ${m.file} (${m.count} replacement(s))`);
      return ok(
        `${dry_run ? "[DRY RUN] " : ""}Find: "${find}" → Replace: "${replace}"\n` +
        `${verb} ${modified.length} file(s), ${totalReplacements} total replacement(s):\n` +
        lines.join("\n")
      );
    }
  );

  // ── 29. file_tree_summary ────────────────────────────────────────────────
  // Claude Code's get_architecture equivalent — gives a structured overview
  server.tool("file_tree_summary",
    "Generate a compact project structure summary showing key files, their sizes, and types. " +
    "Unlike list_directory_recursive (which shows everything), this gives a curated overview " +
    "showing only the most important files (entry points, configs, main source files). " +
    "Use this for a quick project orientation before diving into specific files.",
    {
      path: z.string().describe("Absolute path to the project root"),
      max_files: z.number().int().min(10).max(500).optional().default(100)
    },
    async ({ path: rootPath, max_files }) => {
      const safe = guardPath(rootPath, allowedDirs);
      const SKIP = new Set(["node_modules",".git","dist","build",".next","__pycache__","bin","obj","out","coverage",".venv","venv"]);
      const PRIORITY = new Set([
        "index.ts","index.js","main.ts","main.js","app.ts","app.js","server.ts","server.js",
        "Program.cs","Startup.cs","Program.fs","main.py","app.py","manage.py",
        "package.json","tsconfig.json","go.mod","Cargo.toml","pom.xml","build.gradle",
        ".env.example","docker-compose.yml","Dockerfile","README.md","CLAUDE.md"
      ]);

      const allFiles = [];
      function walk(dir, depth) {
        if (depth > 8) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (SKIP.has(e.name)) continue;
          const abs = path.join(dir, e.name);
          if (e.isDirectory()) { walk(abs, depth + 1); continue; }
          try {
            const size = fs.statSync(abs).size;
            const rel  = path.relative(safe, abs).replace(/\\/g, "/");
            allFiles.push({ abs, rel, name: e.name, size, priority: PRIORITY.has(e.name) });
          } catch {}
        }
      }
      walk(safe, 0);

      // Sort: priority files first, then by path
      allFiles.sort((a, b) => {
        if (a.priority !== b.priority) return a.priority ? -1 : 1;
        return a.rel.localeCompare(b.rel);
      });

      const shown = allFiles.slice(0, max_files);
      const lines = shown.map(f => {
        const sizeStr = f.size === 0 ? "  EMPTY ⚠" :
          f.size > 1048576 ? `${(f.size/1048576).toFixed(1)}MB` :
          f.size > 1024    ? `${(f.size/1024).toFixed(0)}KB`    : `${f.size}B`;
        const flag = f.priority ? " ⭐" : "";
        return `  ${sizeStr.padStart(8)}  ${f.rel}${flag}`;
      });

      return ok(
        `Project structure: ${safe}\n` +
        `${"─".repeat(60)}\n` +
        `  ${"SIZE".padStart(8)}  PATH\n` +
        lines.join("\n") +
        (allFiles.length > max_files ? `\n\n... and ${allFiles.length - max_files} more files (increase max_files to see more)` : "") +
        `\n\n⭐ = key entry-point or config file | Total: ${allFiles.length} file(s)`
      );
    }
  );

  // ── 30. run_command_background ────────────────────────────────────────────
  // Claude Code's run_in_background=true equivalent — fire-and-forget long processes
  server.tool("run_command_background",
    "Start a long-running process in the background (dev server, build watcher, test runner). " +
    "Returns immediately with a process ID. The process keeps running after this call returns. " +
    "Use this for: npm start, npm run dev, dotnet run, python server.py, vite, webpack --watch. " +
    "Use run_command (not this tool) for quick one-shot commands like npm install, dotnet build.",
    {
      command: z.string().describe("The command to run in the background"),
      cwd: z.string().describe("Absolute working directory to run the command in"),
      description: z.string().optional().describe("Human-readable description of what this process does")
    },
    async ({ command, cwd, description }) => {
      const safe = guardPath(cwd, allowedDirs);
      const blocked = ["rm -rf", "del /f /s", "format c:", "shutdown"];
      if (blocked.some(b => command.toLowerCase().includes(b)))
        throw new Error(`Command blocked for safety: '${command}'`);

      const { default: net } = await import("net");

      // Find a free port to report
      const freePort = await new Promise(res => {
        let port = 3000;
        const tryNext = () => {
          const s = net.createServer();
          s.once("error", () => { port++; tryNext(); });
          s.once("listening", () => { s.close(() => res(port)); });
          s.listen(port, "127.0.0.1");
        };
        tryNext();
      });

      const parts = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
      const [bin, ...args] = parts;

      // Auto npm install if node_modules missing
      if (/\b(npm|npx|yarn|pnpm)\b/.test(command.toLowerCase())) {
        const nm = path.join(safe, "node_modules");
        if (!fs.existsSync(nm) && fs.existsSync(path.join(safe, "package.json"))) {
          try { execSync("npm install", { cwd: safe, timeout: 120000, encoding: "utf8", stdio: ["pipe","pipe","pipe"] }); } catch {}
        }
      }

      const { spawn } = await import("child_process");
      const child = spawn(bin, args, {
        cwd: safe, detached: true, shell: true,
        windowsHide: false, stdio: "ignore",
        env: { ...process.env, PORT: String(freePort), CI: "false", BROWSER: "none" }
      });
      child.unref();

      // Wait up to 8s for port to open
      const started = await new Promise(res => {
        const deadline = Date.now() + 8000;
        const check = () => {
          const s = new net.Socket();
          s.setTimeout(400);
          s.once("connect", () => { s.destroy(); res(true); });
          s.once("error", () => { s.destroy(); Date.now() < deadline ? setTimeout(check, 600) : res(false); });
          s.once("timeout", () => { s.destroy(); Date.now() < deadline ? setTimeout(check, 600) : res(false); });
          s.connect(freePort, "127.0.0.1");
        };
        setTimeout(check, 1500);
      });

      if (started) {
        return ok(
          `✅ Background process started: ${description || command}\n` +
          `PID: ${child.pid}\n` +
          `URL: http://localhost:${freePort}\n\n` +
          `The process is running. Open http://localhost:${freePort} in your browser.\n` +
          `Do NOT run this command again — it is already running.`
        );
      }
      return ok(
        `⚠️ Process started (PID: ${child.pid}) but port ${freePort} is not responding yet.\n` +
        `Command: ${command}\n` +
        `Working dir: ${safe}\n\n` +
        `The process may still be starting up. Wait a moment and check the browser at http://localhost:${freePort}.\n` +
        `If it fails, run: npm install (or equivalent) in ${safe} first, then try again.`
      );
    }
  );

  // ── 31. copy_file ─────────────────────────────────────────────────────────
  server.tool("copy_file",
    "Copy a file or directory to a new location within the allowed directories.",
    {
      source: z.string().describe("Absolute path of the source file or directory"),
      destination: z.string().describe("Absolute path of the destination"),
      overwrite: z.boolean().optional().default(false).describe("Whether to overwrite if destination exists")
    },
    async ({ source, destination, overwrite }) => {
      const safeSrc = guardPath(source, allowedDirs);
      const safeDst = guardPath(destination, allowedDirs);
      if (!overwrite && fs.existsSync(safeDst))
        return ok(`ERROR: Destination already exists: ${safeDst}\nSet overwrite: true to replace it.`);
      fs.mkdirSync(path.dirname(safeDst), { recursive: true });
      const stat = fs.statSync(safeSrc);
      if (stat.isDirectory()) {
        function copyDir(src, dst) {
          fs.mkdirSync(dst, { recursive: true });
          for (const e of fs.readdirSync(src, { withFileTypes: true })) {
            const s = path.join(src, e.name), d = path.join(dst, e.name);
            e.isDirectory() ? copyDir(s, d) : fs.copyFileSync(s, d);
          }
        }
        copyDir(safeSrc, safeDst);
        return ok(`Directory copied: ${safeSrc} → ${safeDst}`);
      }
      fs.copyFileSync(safeSrc, safeDst);
      return ok(`File copied: ${safeSrc} → ${safeDst}`);
    }
  );

  // ── 32. file_exists ───────────────────────────────────────────────────────
  server.tool("file_exists",
    "Check whether a file or directory exists. Returns true/false with type info. " +
    "Use before attempting to read a file you are unsure about.",
    { path: z.string().describe("Absolute path to check") },
    async ({ path: targetPath }) => {
      const safe = guardPath(targetPath, allowedDirs);
      if (!fs.existsSync(safe)) return ok(`EXISTS: false\nPath: ${safe}`);
      const stat = fs.statSync(safe);
      return ok(
        `EXISTS: true\nPath: ${safe}\nType: ${stat.isDirectory() ? "directory" : "file"}\n` +
        `Size: ${stat.size} bytes\nModified: ${stat.mtime.toISOString()}`
      );
    }
  );

  // ── 33. npm_info ──────────────────────────────────────────────────────────
  server.tool("npm_info",
    "Read and summarise a package.json file — shows name, version, scripts, dependencies, and dev dependencies. " +
    "Use before running npm commands to understand what scripts are available.",
    { path: z.string().describe("Absolute path to package.json or its containing directory") },
    async ({ path: targetPath }) => {
      const safe = guardPath(targetPath, allowedDirs);
      const pkgPath = safe.endsWith("package.json") ? safe : path.join(safe, "package.json");
      if (!fs.existsSync(pkgPath)) return ok(`No package.json found at: ${pkgPath}`);
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const deps    = Object.keys(pkg.dependencies    || {});
      const devDeps = Object.keys(pkg.devDependencies || {});
      const scripts = Object.entries(pkg.scripts || {}).map(([k,v]) => `  ${k}: ${v}`).join("\n");
      return ok([
        `📦 ${pkg.name || "(unnamed)"} v${pkg.version || "?"}`,
        pkg.description ? `Description: ${pkg.description}` : "",
        `Main: ${pkg.main || "(not set)"}`,
        `Type: ${pkg.type || "commonjs"}`,
        scripts ? `\nScripts:\n${scripts}` : "\nScripts: (none)",
        deps.length    ? `\nDependencies (${deps.length}): ${deps.join(", ")}` : "\nDependencies: (none)",
        devDeps.length ? `\nDevDependencies (${devDeps.length}): ${devDeps.join(", ")}` : "\nDevDependencies: (none)",
        `\nFull path: ${pkgPath}`,
      ].filter(Boolean).join("\n"));
    }
  );

  // ── 34. read_json ─────────────────────────────────────────────────────────
  server.tool("read_json",
    "Read and parse a JSON file, returning formatted output. " +
    "Optionally extract a specific key path using dot notation (e.g. 'dependencies.react'). " +
    "Fails clearly on invalid JSON rather than returning garbage.",
    {
      path: z.string().describe("Absolute path to the JSON file"),
      key_path: z.string().optional().describe("Dot-notation key path to extract, e.g. 'scripts.start' or 'dependencies'")
    },
    async ({ path: filePath, key_path }) => {
      const safe = guardPath(filePath, allowedDirs);
      const raw = fs.readFileSync(safe, "utf8");
      let parsed;
      try { parsed = JSON.parse(raw); }
      catch (e) { return ok(`ERROR: Invalid JSON in ${safe}\n${e.message}`); }
      if (key_path) {
        const parts = key_path.split(".");
        let val = parsed;
        for (const p of parts) {
          if (val === undefined || val === null) return ok(`Key not found: "${key_path}" (failed at "${p}")`);
          val = val[p];
        }
        return ok(`${key_path} = ${JSON.stringify(val, null, 2)}`);
      }
      return ok(JSON.stringify(parsed, null, 2));
    }
  );

  // ── 35. write_json ────────────────────────────────────────────────────────
  server.tool("write_json",
    "Write or update a JSON file. Validates JSON before writing. " +
    "Use key_path + value to update a single field without rewriting the whole file. " +
    "Use content to write the complete JSON object.",
    {
      path: z.string().describe("Absolute path to the JSON file"),
      content: z.string().optional().describe("Complete JSON content to write"),
      key_path: z.string().optional().describe("Dot-notation key path to update, e.g. 'scripts.start'"),
      value: z.string().optional().describe("JSON value to set at key_path (must be valid JSON or a plain string)")
    },
    async ({ path: filePath, content, key_path, value }) => {
      const safe = guardPath(filePath, allowedDirs);
      if (key_path !== undefined) {
        // Surgical key update
        let existing = {};
        if (fs.existsSync(safe)) {
          try { existing = JSON.parse(fs.readFileSync(safe, "utf8")); } catch {}
        }
        const parts = key_path.split(".");
        let obj = existing;
        for (let i = 0; i < parts.length - 1; i++) {
          if (!obj[parts[i]] || typeof obj[parts[i]] !== "object") obj[parts[i]] = {};
          obj = obj[parts[i]];
        }
        let parsedVal;
        try { parsedVal = JSON.parse(value); } catch { parsedVal = value; }
        obj[parts[parts.length - 1]] = parsedVal;
        fs.writeFileSync(safe, JSON.stringify(existing, null, 2), "utf8");
        return ok(`Updated ${key_path} in ${safe}`);
      }
      if (!content) return ok("ERROR: Provide either 'content' or 'key_path' + 'value'");
      try { JSON.parse(content); } catch (e) { return ok(`ERROR: Invalid JSON — ${e.message}`); }
      fs.mkdirSync(path.dirname(safe), { recursive: true });
      fs.writeFileSync(safe, content, "utf8");
      return ok(`JSON file written: ${safe}`);
    }
  );

  // ── 36. env_read ──────────────────────────────────────────────────────────
  server.tool("env_read",
    "Read environment variables from a .env or .env.example file. " +
    "Returns key=value pairs with secrets masked. " +
    "Use to understand what environment variables a project needs before running it.",
    {
      path: z.string().describe("Absolute path to .env file or its containing directory"),
      mask_values: z.boolean().optional().default(true).describe("Mask secret values (show only first 4 chars)")
    },
    async ({ path: targetPath, mask_values }) => {
      const safe = guardPath(targetPath, allowedDirs);
      const envPath = safe.match(/\.env/) ? safe : (
        [".env", ".env.local", ".env.example", ".env.sample"]
          .map(f => path.join(safe, f))
          .find(f => fs.existsSync(f))
      );
      if (!envPath || !fs.existsSync(envPath)) {
        return ok(`No .env file found at: ${targetPath}\nLooked for: .env, .env.local, .env.example, .env.sample`);
      }
      const lines = fs.readFileSync(envPath, "utf8").split("\n");
      const SECRET_KEYWORDS = ["key","secret","password","token","pass","credential","auth","private","jwt","api"];
      const output = lines.map(line => {
        if (line.trim().startsWith("#") || !line.includes("=")) return line;
        const [key, ...rest] = line.split("=");
        const val = rest.join("=");
        const isSecret = mask_values && SECRET_KEYWORDS.some(k => key.toLowerCase().includes(k));
        const displayVal = isSecret && val.length > 0 ? val.slice(0, 4) + "****" : val;
        return `${key}=${displayVal}`;
      });
      return ok(`Environment variables from: ${envPath}\n${"─".repeat(50)}\n${output.join("\n")}`);
    }
  );

  // ── 37. directory_compare ─────────────────────────────────────────────────
  server.tool("directory_compare",
    "Compare the file structure of two directories side by side. " +
    "Shows files that exist in one but not the other, and files that differ in size. " +
    "Use to compare source vs. build output, or two versions of a project.",
    {
      path_a: z.string().describe("Absolute path to first directory"),
      path_b: z.string().describe("Absolute path to second directory")
    },
    async ({ path_a, path_b }) => {
      const safeA = guardPath(path_a, allowedDirs);
      const safeB = guardPath(path_b, allowedDirs);
      const SKIP = new Set(["node_modules",".git","dist","build",".next","__pycache__"]);

      function collectFiles(dir, base) {
        const map = new Map();
        function walk(d, rel) {
          let entries; try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
          for (const e of entries) {
            if (SKIP.has(e.name)) continue;
            const abs = path.join(d, e.name);
            const relPath = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) { walk(abs, relPath); }
            else { try { map.set(relPath, fs.statSync(abs).size); } catch {} }
          }
        }
        walk(dir, "");
        return map;
      }

      const filesA = collectFiles(safeA, "");
      const filesB = collectFiles(safeB, "");
      const allKeys = new Set([...filesA.keys(), ...filesB.keys()]);

      const onlyA = [], onlyB = [], different = [], same = [];
      for (const key of allKeys) {
        const inA = filesA.has(key), inB = filesB.has(key);
        if (inA && !inB) onlyA.push(key);
        else if (!inA && inB) onlyB.push(key);
        else if (filesA.get(key) !== filesB.get(key)) different.push(key);
        else same.push(key);
      }

      return ok([
        `Comparing:\n  A: ${safeA}\n  B: ${safeB}\n`,
        `Only in A (${onlyA.length}): ${onlyA.slice(0,20).join(", ") || "(none)"}`,
        `Only in B (${onlyB.length}): ${onlyB.slice(0,20).join(", ") || "(none)"}`,
        `Different size (${different.length}): ${different.slice(0,20).join(", ") || "(none)"}`,
        `Identical (${same.length} files)`,
      ].join("\n"));
    }
  );

  // ── 38. lint_check ────────────────────────────────────────────────────────
  server.tool("lint_check",
    "Run the project's linter (eslint, tsc --noEmit, pylint, dotnet build) and return the results. " +
    "Use after making code changes to verify no new errors were introduced. " +
    "Automatically detects project type and runs the appropriate linter.",
    {
      path: z.string().describe("Absolute path to the project root"),
      fix: z.boolean().optional().default(false).describe("Attempt to auto-fix lint errors (eslint --fix)")
    },
    async ({ path: rootPath, fix }) => {
      const safe = guardPath(rootPath, allowedDirs);
      const rootEntries = new Set(fs.readdirSync(safe).map(f => f.toLowerCase()));

      let cmd = null;
      if (rootEntries.has("package.json")) {
        const pkg = JSON.parse(fs.readFileSync(path.join(safe, "package.json"), "utf8"));
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };
        if (deps["eslint"] || deps["@eslint/js"]) {
          cmd = fix ? "npx eslint . --ext .js,.ts,.jsx,.tsx --fix" : "npx eslint . --ext .js,.ts,.jsx,.tsx";
        } else if (deps["typescript"] && rootEntries.has("tsconfig.json")) {
          cmd = "npx tsc --noEmit";
        } else if (pkg.scripts?.lint) {
          cmd = `npm run lint`;
        }
      } else if ([...rootEntries].some(f => f.endsWith(".csproj") || f.endsWith(".sln"))) {
        cmd = "dotnet build --no-restore";
      } else if (rootEntries.has("requirements.txt") || rootEntries.has("pyproject.toml")) {
        cmd = "python -m pylint . 2>&1 || python -m flake8 . 2>&1 || echo 'No Python linter found'";
      }

      if (!cmd) {
        return ok(`No linter detected for project at: ${safe}\nTried: eslint (Node.js), tsc (TypeScript), dotnet build (.NET), pylint/flake8 (Python)`);
      }

      try {
        const output = execSync(cmd, { cwd: safe, timeout: 60000, encoding: "utf8", stdio: ["pipe","pipe","pipe"] }).trim();
        return ok(`✅ Lint passed\n$ ${cmd}\n${"─".repeat(50)}\n${output || "(no output — clean)"}`);
      } catch (err) {
        const out = [err.stdout, err.stderr].filter(Boolean).join("\n").trim();
        return ok(`❌ Lint errors found\n$ ${cmd}\n${"─".repeat(50)}\n${out}`);
      }
    }
  );

  // ── 39. project_init ──────────────────────────────────────────────────────
  server.tool("project_init",
    "Initialise a new project from scratch: creates directory, writes initial files, runs install commands. " +
    "Supports: node/express, react, nextjs, python/flask, dotnet. " +
    "Use this instead of run_command when scaffolding a new project.",
    {
      path: z.string().describe("Absolute path where the project should be created"),
      template: z.enum(["node", "react", "nextjs", "python", "dotnet", "static"]).describe("Project template to use"),
      name: z.string().describe("Project name (used in package.json, etc.)")
    },
    async ({ path: projectPath, template, name }) => {
      const safe = guardPath(projectPath, allowedDirs);
      fs.mkdirSync(safe, { recursive: true });

      const files = {};
      if (template === "node") {
        files["package.json"] = JSON.stringify({ name, version: "1.0.0", type: "module", main: "index.js", scripts: { start: "node index.js", dev: "node --watch index.js" } }, null, 2);
        files["index.js"] = `import express from 'express';\nconst app = express();\napp.use(express.json());\napp.get('/', (req, res) => res.json({ message: 'Hello from ${name}!' }));\nconst PORT = process.env.PORT || 3000;\napp.listen(PORT, () => console.log(\`Server running on http://localhost:\${PORT}\`));\n`;
        files[".gitignore"] = "node_modules/\n.env\ndist/\n";
        files[".env.example"] = "PORT=3000\n";
      } else if (template === "static") {
        files["index.html"] = `<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${name}</title><link rel="stylesheet" href="style.css"/></head>\n<body>\n<h1>Hello from ${name}</h1>\n<script src="app.js"></script>\n</body>\n</html>\n`;
        files["style.css"] = `*{box-sizing:border-box;margin:0;padding:0}body{font-family:sans-serif;padding:2rem;background:#f5f5f5}h1{color:#333}\n`;
        files["app.js"] = `console.log('${name} loaded');\n`;
      } else if (template === "python") {
        files["app.py"] = `from flask import Flask, jsonify\napp = Flask(__name__)\n\n@app.route('/')\ndef index():\n    return jsonify({'message': 'Hello from ${name}!'})\n\nif __name__ == '__main__':\n    app.run(debug=True, port=5000)\n`;
        files["requirements.txt"] = "flask>=3.0.0\n";
        files[".gitignore"] = "__pycache__/\n*.pyc\n.venv/\n.env\n";
        files[".env.example"] = "FLASK_ENV=development\n";
      }

      for (const [filename, content] of Object.entries(files)) {
        const filePath = path.join(safe, filename);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content, "utf8");
      }

      const installCmd = template === "node" || template === "react" || template === "nextjs"
        ? "npm install express" : null;

      if (installCmd) {
        try {
          execSync(installCmd, { cwd: safe, timeout: 120000, encoding: "utf8", stdio: ["pipe","pipe","pipe"] });
        } catch {}
      }

      return ok(
        `✅ Project created: ${name} (${template} template)\n` +
        `Location: ${safe}\n` +
        `Files created:\n${Object.keys(files).map(f => `  • ${f}`).join("\n")}\n\n` +
        `To start: cd "${safe}" then run_command with "${template === "python" ? "python app.py" : "npm start"}"`
      );
    }
  );

  // ── 40. memory_read / memory_write ────────────────────────────────────────
  // Claude Code's CLAUDE.md memory system — persistent project facts
  server.tool("memory_read",
    "Read the project memory file (CLAUDE.md) for the current project. " +
    "This file contains persistent facts, conventions, and preferences about the project that Claude Code uses across sessions. " +
    "Call this at the start of every session to load project context.",
    {
      path: z.string().describe("Absolute path to the project root (will look for CLAUDE.md here)")
    },
    async ({ path: projectPath }) => {
      const safe = guardPath(projectPath, allowedDirs);
      const candidates = ["CLAUDE.md", ".claude.md", "claude.md"];
      for (const filename of candidates) {
        const memPath = path.join(safe, filename);
        if (fs.existsSync(memPath)) {
          const content = fs.readFileSync(memPath, "utf8").trim();
          return ok(`Project memory (${filename}) from ${safe}:\n${"─".repeat(60)}\n${content || "(file is empty)"}`);
        }
      }
      return ok(`No CLAUDE.md found in: ${safe}\nCreate one with memory_write to persist project facts across sessions.`);
    }
  );

  server.tool("memory_write",
    "Write or update the project memory file (CLAUDE.md). " +
    "Use this to save important project facts that should persist across sessions: " +
    "tech stack, conventions, key file locations, gotchas, run commands, auth details. " +
    "This is how Claude Code remembers things between conversations.",
    {
      path: z.string().describe("Absolute path to the project root"),
      content: z.string().describe("Complete CLAUDE.md content to write"),
      append: z.boolean().optional().default(false).describe("Append to existing file instead of replacing it")
    },
    async ({ path: projectPath, content, append }) => {
      const safe = guardPath(projectPath, allowedDirs);
      const memPath = path.join(safe, "CLAUDE.md");
      if (append && fs.existsSync(memPath)) {
        const existing = fs.readFileSync(memPath, "utf8");
        fs.writeFileSync(memPath, existing.trimEnd() + "\n\n" + content, "utf8");
        return ok(`Appended to project memory: ${memPath}`);
      }
      fs.writeFileSync(memPath, content, "utf8");
      return ok(`Project memory written: ${memPath}\n\nThis file will be loaded automatically at the start of every session.`);
    }
  );

} // end registerFilesystemTools
