const express = require("express");
const crypto = require("crypto");
const fs = require("fs/promises");
const net = require("net");
const path = require("path");
const os = require("os");
const { execFile, spawn } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

const app = express();
const port = Number(process.env.PORT || 3017);

const rootDir = __dirname;
const dataDir = path.join(rootDir, ".black_star");
const tasksFile = path.join(dataDir, "tasks.json");
const tasksConfigFile = path.join(dataDir, "tasks.config.json");
const tasksRuntimeFile = path.join(dataDir, "tasks.runtime.json");
const workspacesDir = path.join(rootDir, "workspaces");
const codexSessionsDir = path.join(os.homedir(), ".codex", "sessions");
const runtimeDir = path.join("/tmp", "black_star_runtime");

const BOOTSTRAP_DELAY_MS = 10000;
const LAUNCH_GRACE_MS = 30000;
const TASKS_READ_RETRY_MS = 50;
const TASKS_READ_RETRY_COUNT = 5;
const USER_CONFIG_FIELDS = ["name", "url", "quickPrompts", "autoModeEnabled"];
const REMOTE_COMPACT_ERROR_MARKER = "Error running remote compact task";
const monitorTimers = new Map();
const monitorRunsInFlight = new Set();
const TASK_MONITOR_INTERVAL_MS = 2000;
const AUTO_MODE_CONTINUE_MS = 3000;
let saveTasksQueue = Promise.resolve();

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(rootDir, "public")));

function nowIso() {
  return new Date().toISOString();
}

function plusMs(isoString, ms) {
  return new Date(Date.parse(isoString) + ms).toISOString();
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isLaterIso(candidate, baseline) {
  const candidateMs = Date.parse(candidate || "");
  if (!Number.isFinite(candidateMs)) {
    return false;
  }

  const baselineMs = Date.parse(baseline || "");
  return !Number.isFinite(baselineMs) || candidateMs > baselineMs;
}

function formatDisplayDate(isoString) {
  return new Date(isoString).toLocaleString("zh-CN", {
    hour12: false
  });
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeDirName(name) {
  const cleaned = (name || "")
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 64);

  if (cleaned) {
    return cleaned;
  }

  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\..+/, "")
    .replace("T", "-");
  return `task-${stamp}`;
}

function normalizePrompts(input) {
  if (!Array.isArray(input)) {
    return [];
  }

  return input
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .slice(0, 200);
}

function normalizeSessionHistory(input) {
  if (!Array.isArray(input)) {
    return [];
  }

  const deduped = [];
  const seen = new Set();

  for (const item of input) {
    const value = String(item || "").trim();
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    deduped.push(value);
  }

  return deduped.slice(-500);
}

function normalizeTask(task) {
  const fallbackSession = task.status === "running" && task.lastLaunchedAt
    ? {
        mode: "initial",
        state: "launching",
        launchedAt: task.lastLaunchedAt,
        sessionFile: null,
        sessionId: null,
        ttyDevice: null,
        handoffFromSessionId: null,
        rolloverTriggered: false,
        latestError: null,
        secondPromptDueAt: plusMs(task.lastLaunchedAt, BOOTSTRAP_DELAY_MS),
        secondPromptState: "sent",
        secondPromptSentAt: task.lastLaunchedAt,
        autoContinueLastCompleteTurnId: null,
        autoContinueLastSentTurnId: null
      }
    : null;

  const hasSecondPromptSchedule = Boolean(task.currentSession?.secondPromptDueAt);
  const sessionHistory = normalizeSessionHistory(task.sessionHistory || []);
  const normalized = {
    id: task.id,
    name: String(task.name || "").trim(),
    url: String(task.url || "").trim(),
    workspacePath: String(task.workspacePath || ""),
    status: task.status === "running" ? "running" : "idle",
    autoModeEnabled: Boolean(task.autoModeEnabled),
    sessionHistory,
    sessionCount: sessionHistory.length || Number(task.sessionCount || 0),
    rolloverCount: Number(task.rolloverCount || 0),
    createdAt: task.createdAt || nowIso(),
    updatedAt: task.updatedAt || task.createdAt || nowIso(),
    lastLaunchedAt: task.lastLaunchedAt || null,
    quickPrompts: normalizePrompts(task.quickPrompts || []),
    alerts: Array.isArray(task.alerts) ? task.alerts.slice(-40) : [],
    currentSession: task.currentSession && typeof task.currentSession === "object"
      ? {
          mode: task.currentSession.mode === "rollover" ? "rollover" : "initial",
          state: task.currentSession.state || "launching",
          launchedAt: task.currentSession.launchedAt || task.lastLaunchedAt || null,
          sessionFile: task.currentSession.sessionFile || null,
          sessionId: task.currentSession.sessionId || null,
          launchMode: task.currentSession.launchMode || (task.currentSession.controlSocket ? "bridge" : "legacy"),
          controlSocket: task.currentSession.controlSocket || null,
          ttyDevice: task.currentSession.ttyDevice || null,
          handoffFromSessionId: task.currentSession.handoffFromSessionId || null,
          rolloverTriggered: Boolean(task.currentSession.rolloverTriggered),
          latestError: task.currentSession.latestError || null,
          secondPromptDueAt: task.currentSession.secondPromptDueAt || null,
          secondPromptState: hasSecondPromptSchedule
            ? (task.currentSession.secondPromptState || "pending")
            : "sent",
          secondPromptSentAt: task.currentSession.secondPromptSentAt || null,
          autoContinueLastCompleteTurnId: task.currentSession.autoContinueLastCompleteTurnId || null,
          autoContinueLastSentTurnId: task.currentSession.autoContinueLastSentTurnId || null
        }
      : fallbackSession
  };

  return normalized;
}

function isFirstTaskSession(task, mode = "initial") {
  if (mode !== "initial") {
    return false;
  }

  if (typeof task.memoryHasContent === "boolean") {
    return !task.memoryHasContent;
  }

  return Number(task.sessionCount || 0) === 0;
}

function buildFirstBootstrapLine(task, mode = "initial") {
  if (isFirstTaskSession(task, mode)) {
    return `解题CTF ${task.url || "待补充"}`;
  }

  return `ctf，记忆在 ${path.join(task.workspacePath, "ctf_memory.md")}`;
}

function buildSecondBootstrapLine(task, mode = "initial") {
  const base = `记忆同步到 ${task.workspacePath}，主记忆文件为 ctf_memory.md，其他文件在工作目录自由发挥`;
  if (mode === "rollover") {
    return base;
  }
  return base;
}

function buildBootstrapLines(task, mode = "initial") {
  return [
    buildFirstBootstrapLine(task),
    buildSecondBootstrapLine(task, mode)
  ];
}

function buildMemorySeed(task) {
  return "";
}

function buildQuickPromptFile(task) {
  const prompts = normalizePrompts(task.quickPrompts);
  return prompts.join("\n");
}

function buildLaunchScript(task, mode = "initial") {
  const prompt = buildFirstBootstrapLine(task, mode);

  return [
    "#!/bin/zsh",
    "set -euo pipefail",
    "",
    `BRIDGE_SCRIPT=${JSON.stringify(path.join(rootDir, "task_terminal_bridge.py"))}`,
    `TASK_DIR=${JSON.stringify(task.workspacePath)}`,
    `PROMPT_MODE=${JSON.stringify(mode)}`,
    `CONTROL_SOCKET=${JSON.stringify(task.currentSession?.controlSocket || "")}`,
    "PROMPT=$(cat <<'EOF'",
    prompt,
    "EOF",
    ")",
    "",
    "close_terminal_window() {",
    "  if [[ \"${TERM_PROGRAM:-}\" != \"Apple_Terminal\" ]]; then",
    "    return",
    "  fi",
    "",
    "  local tty_device",
    "  tty_device=$(tty 2>/dev/null || true)",
    "  if [[ -z \"$tty_device\" || \"$tty_device\" == \"not a tty\" ]]; then",
    "    return",
    "  fi",
    "",
    "  (",
    "    sleep 0.2",
    "    TTY_DEVICE=\"$tty_device\" osascript >/dev/null 2>&1 <<'OSA' || true",
    "set targetTty to system attribute \"TTY_DEVICE\"",
    "tell application \"Terminal\"",
    "  repeat with w in windows",
    "    repeat with t in tabs of w",
    "      try",
    "        if tty of t is targetTty then",
    "          close w saving no",
    "          return",
    "        end if",
    "      end try",
    "    end repeat",
    "  end repeat",
    "end tell",
    "OSA",
    "  ) &!",
    "}",
    "",
    "cd \"$TASK_DIR\"",
    "if python3 \"$BRIDGE_SCRIPT\" --task-dir \"$TASK_DIR\" --control-socket \"$CONTROL_SOCKET\" --prompt \"$PROMPT\"; then",
    "  exit_code=0",
    "else",
    "  exit_code=$?",
    "fi",
    "",
    "close_terminal_window",
    "exit \"$exit_code\""
  ].join("\n");
}

function buildAlert(task, kind, message, level = "info") {
  return {
    id: crypto.randomUUID(),
    kind,
    level,
    message,
    at: nowIso(),
    taskId: task.id,
    sessionId: task.currentSession?.sessionId || null,
    sessionLaunchedAt: task.currentSession?.launchedAt || task.lastLaunchedAt || null
  };
}

async function withMemoryState(task) {
  const memoryPath = path.join(task.workspacePath, "ctf_memory.md");
  let memoryHasContent = false;

  try {
    const memoryContent = await fs.readFile(memoryPath, "utf8");
    memoryHasContent = memoryContent.trim().length > 0;
  } catch {
    memoryHasContent = false;
  }

  return {
    ...task,
    memoryHasContent
  };
}

function isRemoteCompactError(message) {
  return String(message || "").includes(REMOTE_COMPACT_ERROR_MARKER);
}

function appendAlert(task, kind, message, level = "info") {
  const alert = buildAlert(task, kind, message, level);
  const next = Array.isArray(task.alerts) ? [...task.alerts, alert] : [alert];
  task.alerts = next.slice(-40);
  return alert;
}

function isAlertForCurrentSession(task, alert) {
  if (!task?.currentSession || !alert) {
    return false;
  }

  const currentSessionId = task.currentSession.sessionId || null;
  const currentLaunchedAt = task.currentSession.launchedAt || task.lastLaunchedAt || null;

  if (currentSessionId && alert.sessionId) {
    return alert.sessionId === currentSessionId;
  }

  if (currentLaunchedAt && alert.sessionLaunchedAt) {
    return alert.sessionLaunchedAt === currentLaunchedAt;
  }

  return false;
}

function getLatestResumeRouteFailureAlert(task) {
  const alerts = Array.isArray(task?.alerts) ? task.alerts.slice().reverse() : [];
  return alerts.find((alert) => {
    if (!isAlertForCurrentSession(task, alert)) {
      return false;
    }

    return isResumeThreadNotFoundError(alert.message);
  }) || null;
}

function hasLaunchGraceWindow(task) {
  if (!task.currentSession?.launchedAt) {
    return false;
  }

  const launchedAtMs = Date.parse(task.currentSession.launchedAt);
  return Number.isFinite(launchedAtMs) && Date.now() - launchedAtMs < LAUNCH_GRACE_MS;
}

function normalizeEndedSecondPromptState(currentState) {
  return currentState === "failed" ? "failed" : "sent";
}

function getDisplayAlert(task, snapshot = null) {
  const alerts = Array.isArray(task.alerts) ? task.alerts.slice().reverse() : [];
  if (!alerts.length) {
    return null;
  }

  if (task.status !== "running" || !task.currentSession) {
    return alerts[0];
  }

  const currentSessionId = task.currentSession.sessionId || null;
  const currentLaunchedAt = task.currentSession.launchedAt || null;
  const matchesCurrentSession = (alert) => {
    if (currentSessionId && alert.sessionId) {
      return alert.sessionId === currentSessionId;
    }

    if (currentLaunchedAt && alert.sessionLaunchedAt) {
      return alert.sessionLaunchedAt === currentLaunchedAt;
    }

    return false;
  };

  let currentSessionAlerts = alerts.filter(matchesCurrentSession);
  const recoveryAt = snapshot?.latestTaskCompleteAt || snapshot?.latestTaskStartedAt || null;
  if (recoveryAt) {
    currentSessionAlerts = currentSessionAlerts.filter((alert) => {
      if (!alert?.at) {
        return true;
      }

      return !isLaterIso(recoveryAt, alert.at);
    });
  }

  const preferredCurrentAlert = currentSessionAlerts.find((alert) => !["session_end", "stop"].includes(alert.kind));
  if (preferredCurrentAlert) {
    return preferredCurrentAlert;
  }

  return currentSessionAlerts[0] || null;
}

async function ensureBaseStructure() {
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(workspacesDir, { recursive: true });
  await fs.mkdir(runtimeDir, { recursive: true });

  try {
    await fs.access(tasksFile);
  } catch {
    await fs.writeFile(tasksFile, "[]\n", "utf8");
  }
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonArrayFile(filePath) {
  for (let attempt = 0; attempt < TASKS_READ_RETRY_COUNT; attempt += 1) {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const trimmed = raw.trim();
      if (!trimmed) {
        if (attempt === TASKS_READ_RETRY_COUNT - 1) {
          return [];
        }
        await sleep(TASKS_READ_RETRY_MS);
        continue;
      }

      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      if (attempt === TASKS_READ_RETRY_COUNT - 1) {
        throw error;
      }
      await sleep(TASKS_READ_RETRY_MS);
    }
  }

  return [];
}

function pickTaskFields(task, fields) {
  return fields.reduce((output, field) => {
    if (field in task) {
      output[field] = task[field];
    }
    return output;
  }, {});
}

function toTaskConfigRecord(task) {
  return pickTaskFields(task, [
    "id",
    "name",
    "url",
    "workspacePath",
    "createdAt",
    "quickPrompts",
    "autoModeEnabled"
  ]);
}

function toTaskRuntimeRecord(task) {
  return pickTaskFields(task, [
    "id",
    "status",
    "sessionHistory",
    "sessionCount",
    "rolloverCount",
    "updatedAt",
    "lastLaunchedAt",
    "alerts",
    "currentSession"
  ]);
}

function mergeTaskRecordLists(configRecords, runtimeRecords) {
  const runtimeById = new Map(runtimeRecords.map((task) => [task.id, task]));
  const merged = [];

  for (const configRecord of configRecords) {
    merged.push({
      ...configRecord,
      ...(runtimeById.get(configRecord.id) || {})
    });
    runtimeById.delete(configRecord.id);
  }

  for (const runtimeRecord of runtimeById.values()) {
    merged.push(runtimeRecord);
  }

  return merged;
}

async function writeJsonArrayFileAtomic(filePath, payload) {
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  const tempFile = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tempFile, content, "utf8");
  await fs.rename(tempFile, filePath);
}

async function readStoredTasks() {
  await ensureBaseStructure();
  const hasConfig = await pathExists(tasksConfigFile);
  const hasRuntime = await pathExists(tasksRuntimeFile);

  if (!hasConfig && !hasRuntime) {
    return readJsonArrayFile(tasksFile);
  }

  const [configRecords, runtimeRecords] = await Promise.all([
    hasConfig ? readJsonArrayFile(tasksConfigFile) : [],
    hasRuntime ? readJsonArrayFile(tasksRuntimeFile) : []
  ]);
  return mergeTaskRecordLists(configRecords, runtimeRecords);
}

async function loadTasks() {
  const parsed = await readStoredTasks();
  return parsed.map(normalizeTask);
}

async function withSaveTasksLock(fn) {
  const previous = saveTasksQueue;
  let release;
  saveTasksQueue = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function saveTasks(tasks, options = {}) {
  return withSaveTasksLock(async () => {
    const removedTaskIds = new Set((options.removedTaskIds || []).map((id) => String(id)));
    const authoritativeTaskFields = options.authoritativeTaskFields || {};
    const nextTasks = tasks.map(normalizeTask);
    const merged = [];
    const seen = new Set();
    const currentTasks = (await readStoredTasks()).map(normalizeTask);
    const currentTaskMap = new Map(currentTasks.map((task) => [task.id, task]));

    for (const task of nextTasks) {
      if (seen.has(task.id)) {
        continue;
      }
      seen.add(task.id);
      const currentTask = currentTaskMap.get(task.id);
      const authoritativeFields = new Set(authoritativeTaskFields[task.id] || []);

      if (!currentTask) {
        merged.push(task);
        continue;
      }

      const mergedTask = {
        ...currentTask,
        ...task
      };

      for (const field of USER_CONFIG_FIELDS) {
        if (authoritativeFields.has(field)) {
          continue;
        }

        mergedTask[field] = currentTask[field];
      }

      merged.push(normalizeTask(mergedTask));
    }

    for (const task of currentTasks) {
      if (seen.has(task.id) || removedTaskIds.has(task.id)) {
        continue;
      }
      seen.add(task.id);
      merged.push(task);
    }

    await Promise.all([
      writeJsonArrayFileAtomic(tasksConfigFile, merged.map(toTaskConfigRecord)),
      writeJsonArrayFileAtomic(tasksRuntimeFile, merged.map(toTaskRuntimeRecord)),
      writeJsonArrayFileAtomic(tasksFile, merged)
    ]);
  });
}

async function ensureTaskWorkspace(task, mode = "initial") {
  const sessionsDir = path.join(task.workspacePath, "sessions");
  const memoryPath = path.join(task.workspacePath, "ctf_memory.md");
  const notesPath = path.join(task.workspacePath, "notes.md");
  const bootstrapPath = path.join(task.workspacePath, "session_bootstrap.md");
  const launchPath = path.join(task.workspacePath, "launch_codex.command");

  await fs.mkdir(task.workspacePath, { recursive: true });
  await fs.mkdir(sessionsDir, { recursive: true });

  const writeIfMissing = async (filePath, content) => {
    try {
      await fs.access(filePath);
    } catch {
      await fs.writeFile(filePath, content, "utf8");
    }
  };

  await writeIfMissing(memoryPath, "");
  await writeIfMissing(notesPath, "");
  await writeIfMissing(bootstrapPath, "");

  const taskWithMemoryState = await withMemoryState(task);

  await fs.rm(path.join(task.workspacePath, "quick_prompts.md"), { force: true });
  await fs.writeFile(launchPath, `${buildLaunchScript(taskWithMemoryState, mode)}\n`, "utf8");
  await fs.chmod(launchPath, 0o755);

  return {
    sessionsDir,
    memoryPath,
    notesPath,
    bootstrapPath,
    launchPath
  };
}

async function walkJsonlFiles(dir, output = []) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return output;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkJsonlFiles(fullPath, output);
      continue;
    }

    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      output.push(fullPath);
    }
  }

  return output;
}

async function readSessionMeta(filePath) {
  const content = await fs.readFile(filePath, "utf8");
  const newlineIndex = content.indexOf("\n");
  const firstLine = newlineIndex === -1 ? content : content.slice(0, newlineIndex);

  if (!firstLine.trim()) {
    return null;
  }

  try {
    const parsed = JSON.parse(firstLine);
    if (parsed.type !== "session_meta") {
      return null;
    }
    return parsed.payload || null;
  } catch {
    return null;
  }
}

function buildControlSocketPath(task) {
  const launchedAt = task.currentSession?.launchedAt || task.lastLaunchedAt || nowIso();
  const stamp = String(Date.parse(launchedAt) || Date.now());
  const digest = crypto
    .createHash("sha1")
    .update(`${task.id}:${stamp}`)
    .digest("hex")
    .slice(0, 16);
  return path.join(runtimeDir, `bs-${digest}.sock`);
}

function isResumeThreadNotFoundError(message) {
  const text = String(message || "");
  return text.includes("failed to record rollout items: thread") && text.includes("not found");
}

function extractControlSocketFromCommand(command) {
  const text = String(command || "");
  const match = text.match(/--control-socket\s+(\S+)/);
  return match?.[1] || null;
}

async function findProcessTtyDevice(pid) {
  if (!Number.isFinite(Number(pid))) {
    return null;
  }

  try {
    const { stdout } = await execFileAsync("lsof", ["-p", String(pid)], {
      maxBuffer: 4 * 1024 * 1024
    });
    const matches = String(stdout || "").match(/\/dev\/ttys\d+/g);
    if (!matches?.length) {
      return null;
    }
    return matches[0];
  } catch {
    return null;
  }
}

async function findActiveTtyDeviceForWorkspace(workspacePath, activeProcesses = null) {
  const processes = activeProcesses || await listActiveCodexProcessesForWorkspace(workspacePath);
  for (const processInfo of processes) {
    const ttyDevice = await findProcessTtyDevice(processInfo.pid);
    if (ttyDevice) {
      return ttyDevice;
    }
  }
  return null;
}

function findActiveBridgeSessionForWorkspace(activeCommands, workspacePath) {
  for (const line of activeCommands) {
    const match = line.match(/^(\d+)\s+(.*)$/);
    const command = match ? match[2] : String(line || "");
    if (!command.includes("task_terminal_bridge.py")) {
      continue;
    }
    if (!workspacePath || !command.includes(workspacePath)) {
      continue;
    }

    const controlSocket = extractControlSocketFromCommand(command);
    if (!controlSocket) {
      continue;
    }

    return {
      command,
      controlSocket
    };
  }

  return null;
}

async function sendPromptViaControlSocket(controlSocket, text) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(controlSocket);
    let response = "";

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ type: "prompt", text: `${text}\r` })}\n`);
    });
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.on("error", reject);
    socket.on("end", () => {
      const line = response
        .split(/\r?\n/)
        .map((item) => item.trim())
        .filter(Boolean)
        .at(-1);

      if (!line) {
        resolve();
        return;
      }

      try {
        const parsed = JSON.parse(line);
        if (parsed.ok) {
          resolve();
          return;
        }
        reject(new Error(parsed.error || "控制通道返回未知错误。"));
      } catch {
        resolve();
      }
    });
  });
}

function hasTtyPromptRoute(session) {
  return false;
}

function launchResumePromptInBackground(task, text) {
  const sessionId = task.currentSession?.sessionId;
  if (!sessionId) {
    throw new Error("当前 Codex 会话还没有接入，稍后再发。");
  }

  const child = spawn(
    "codex",
    [
      "exec",
      "resume",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "--json",
      sessionId,
      text
    ],
    {
      cwd: task.workspacePath,
      stdio: ["ignore", "pipe", "pipe"]
    }
  );

  let combinedOutput = "";
  const appendChunk = (chunk) => {
    combinedOutput += String(chunk || "");
    if (combinedOutput.length > 8192) {
      combinedOutput = combinedOutput.slice(-8192);
    }
  };

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", appendChunk);
  child.stderr?.on("data", appendChunk);

  const recordFailure = async (message) => {
    if (!message) {
      return;
    }

    const tasks = await loadTasks().catch(() => null);
    if (!tasks) {
      return;
    }

    const index = tasks.findIndex((entry) => entry.id === task.id);
    if (index === -1) {
      return;
    }

    const freshTask = tasks[index];
    if (!freshTask.currentSession || freshTask.currentSession.sessionId !== sessionId) {
      return;
    }

    freshTask.currentSession.latestError = message;
    if (isResumeThreadNotFoundError(message)) {
      freshTask.currentSession.state = "blocked";
    }
    appendAlert(freshTask, "message_error", message, "error");
    tasks[index] = freshTask;
    await saveTasks(tasks).catch(() => {});
  };

  child.on("error", (error) => {
    recordFailure(error.message).catch(() => {});
  });

  child.on("close", (code) => {
    if (code === 0) {
      return;
    }
    const message = combinedOutput.trim() || `codex exec resume 退出码 ${code}`;
    recordFailure(message).catch(() => {});
  });
}

async function findLatestSessionFileForWorkspace(workspacePath, sinceIso) {
  const files = await walkJsonlFiles(codexSessionsDir, []);
  const sinceMs = sinceIso ? Date.parse(sinceIso) - 120000 : 0;
  const stats = [];

  for (const filePath of files) {
    try {
      const fileStat = await fs.stat(filePath);
      if (fileStat.mtimeMs >= sinceMs) {
        stats.push({ filePath, mtimeMs: fileStat.mtimeMs });
      }
    } catch {
      continue;
    }
  }

  stats.sort((left, right) => right.mtimeMs - left.mtimeMs);

  for (const item of stats.slice(0, 120)) {
    const meta = await readSessionMeta(item.filePath);
    if (meta?.cwd === workspacePath) {
      return {
        sessionFile: item.filePath,
        sessionId: meta.id || null,
        launchedAt: meta.timestamp || new Date(item.mtimeMs).toISOString()
      };
    }
  }

  return null;
}

async function recoverTaskSessionFromLiveWorkspace(task, activeCommands) {
  const activeProcesses = await listActiveCodexProcessesForWorkspace(task.workspacePath);
  const hasWorkspaceProcess = activeProcesses.length > 0;
  const activeBridge = findActiveBridgeSessionForWorkspace(activeCommands, task.workspacePath);
  const hasMatchingBridge = Boolean(activeBridge?.controlSocket);
  const activeTtyDevice = hasWorkspaceProcess
    ? await findActiveTtyDeviceForWorkspace(task.workspacePath, activeProcesses)
    : null;

  if (!hasWorkspaceProcess) {
    return {
      changed: false,
      recovered: false,
      hasWorkspaceProcess,
      hasMatchingBridge
    };
  }

  const latestSession = await findLatestSessionFileForWorkspace(task.workspacePath, null);
  const recoveredLaunchedAt =
    latestSession?.launchedAt ||
    task.currentSession?.launchedAt ||
    task.lastLaunchedAt ||
    nowIso();
  let changed = false;

  if (task.status !== "running") {
    task.status = "running";
    changed = true;
  }

  if (!task.currentSession) {
    task.currentSession = {
      mode: "initial",
      state: "monitoring",
      launchedAt: recoveredLaunchedAt,
      sessionFile: null,
      sessionId: null,
      launchMode: hasMatchingBridge ? "bridge" : "legacy",
      controlSocket: activeBridge?.controlSocket || null,
      ttyDevice: activeTtyDevice || null,
      handoffFromSessionId: null,
      rolloverTriggered: false,
      latestError: null,
      secondPromptDueAt: null,
      secondPromptState: "sent",
      secondPromptSentAt: recoveredLaunchedAt,
      autoContinueLastCompleteTurnId: null,
      autoContinueLastSentTurnId: null
    };
    changed = true;
  }

  if (task.currentSession.state !== "monitoring") {
    task.currentSession.state = "monitoring";
    changed = true;
  }

  if (task.currentSession.latestError) {
    task.currentSession.latestError = null;
    changed = true;
  }

  const nextLaunchMode = hasMatchingBridge ? "bridge" : "legacy";
  if (task.currentSession.launchMode !== nextLaunchMode) {
    task.currentSession.launchMode = nextLaunchMode;
    changed = true;
  }

  if (hasMatchingBridge && task.currentSession.controlSocket !== activeBridge.controlSocket) {
    task.currentSession.controlSocket = activeBridge.controlSocket;
    changed = true;
  }

  if (!hasMatchingBridge && task.currentSession.controlSocket) {
    task.currentSession.controlSocket = null;
    changed = true;
  }

  if ((task.currentSession.ttyDevice || null) !== (activeTtyDevice || null)) {
    task.currentSession.ttyDevice = activeTtyDevice || null;
    changed = true;
  }

  if (latestSession) {
    if (task.currentSession.sessionFile !== latestSession.sessionFile) {
      task.currentSession.sessionFile = latestSession.sessionFile;
      changed = true;
    }

    if (task.currentSession.sessionId !== latestSession.sessionId) {
      task.currentSession.sessionId = latestSession.sessionId;
      changed = true;
    }

    if (appendSessionHistoryEntry(task, latestSession.sessionId)) {
      changed = true;
    }
  }

  if (task.currentSession.launchedAt !== recoveredLaunchedAt) {
    task.currentSession.launchedAt = recoveredLaunchedAt;
    changed = true;
  }

  if (task.lastLaunchedAt !== recoveredLaunchedAt) {
    task.lastLaunchedAt = recoveredLaunchedAt;
    changed = true;
  }

  if (task.currentSession.secondPromptDueAt || task.currentSession.secondPromptState !== "sent") {
    task.currentSession.secondPromptDueAt = null;
    task.currentSession.secondPromptState = "sent";
    task.currentSession.secondPromptSentAt =
      task.currentSession.secondPromptSentAt || recoveredLaunchedAt;
    changed = true;
  }

  return {
    changed,
    recovered: Boolean(latestSession),
    hasWorkspaceProcess,
    hasMatchingBridge
  };
}

async function ensureSessionBinding(task, retries = 1) {
  if (!task.currentSession) {
    return {
      changed: false,
      snapshot: null
    };
  }

  let changed = false;
  let snapshot = null;

  for (let attempt = 0; attempt < retries; attempt += 1) {
    if (!task.currentSession.sessionFile) {
      const found = await findLatestSessionFileForWorkspace(
        task.workspacePath,
        task.currentSession.launchedAt || task.lastLaunchedAt
      );

      if (found) {
        task.currentSession.sessionFile = found.sessionFile;
        task.currentSession.sessionId = found.sessionId;
        task.currentSession.launchedAt = found.launchedAt || task.currentSession.launchedAt;
        task.currentSession.state = "monitoring";
        changed = true;
      }
    }

    if (task.currentSession.sessionFile) {
      snapshot = await parseCodexSessionSnapshot(task.currentSession.sessionFile).catch(() => null);
      if (snapshot?.sessionId && snapshot.sessionId !== task.currentSession.sessionId) {
        task.currentSession.sessionId = snapshot.sessionId;
        changed = true;
      }

      if (snapshot?.sessionId) {
        if (appendSessionHistoryEntry(task, snapshot.sessionId)) {
          changed = true;
        }
      }
    }

    const newer = await findLatestSessionFileForWorkspace(
      task.workspacePath,
      task.currentSession.launchedAt || task.lastLaunchedAt
    );
    if (
      newer &&
      (
        newer.sessionFile !== task.currentSession.sessionFile ||
        newer.sessionId !== task.currentSession.sessionId
      )
    ) {
      task.currentSession.sessionFile = newer.sessionFile;
      task.currentSession.sessionId = newer.sessionId;
      task.currentSession.launchedAt = newer.launchedAt || task.currentSession.launchedAt;
      task.currentSession.state = "monitoring";
      task.lastLaunchedAt = newer.launchedAt || task.lastLaunchedAt;
      if (appendSessionHistoryEntry(task, newer.sessionId)) {
        changed = true;
      }
      changed = true;
      snapshot = await parseCodexSessionSnapshot(newer.sessionFile).catch(() => snapshot);
    }

    if (task.currentSession.sessionId || attempt === retries - 1) {
      break;
    }

    await sleep(1000);
  }

  if (
    !task.currentSession.sessionId &&
    task.currentSession.state === "launching" &&
    !hasLaunchGraceWindow(task)
  ) {
    const recovered = await findLatestSessionFileForWorkspace(task.workspacePath, null);
    if (recovered) {
      task.currentSession.sessionFile = recovered.sessionFile;
      task.currentSession.sessionId = recovered.sessionId;
      task.currentSession.launchedAt = recovered.launchedAt || task.currentSession.launchedAt;
      task.currentSession.state = "monitoring";
      task.currentSession.secondPromptDueAt = null;
      task.currentSession.secondPromptState = "sent";
      task.currentSession.secondPromptSentAt =
        task.currentSession.secondPromptSentAt || recovered.launchedAt || nowIso();
      if (appendSessionHistoryEntry(task, recovered.sessionId)) {
        changed = true;
      }
      changed = true;
      snapshot = await parseCodexSessionSnapshot(recovered.sessionFile).catch(() => snapshot);
    }
  }

  return {
    changed,
    snapshot
  };
}

async function listActiveCodexCommands() {
  const { stdout } = await execFileAsync("ps", ["-ax", "-o", "pid=,command="], {
    maxBuffer: 8 * 1024 * 1024
  });

  return String(stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function isActiveCodexCommandForWorkspace(command, workspacePath) {
  const text = String(command || "");
  if (!workspacePath) {
    return false;
  }

  if (text.includes("launch_codex.command")) {
    return false;
  }

  const looksLikeManagedProcess =
    text.includes("task_terminal_bridge.py") ||
    /\bcodex\b/.test(text);

  if (!looksLikeManagedProcess) {
    return false;
  }

  const escapedWorkspacePath = escapeRegExp(workspacePath);
  const boundaryPattern = new RegExp(`(^|[^A-Za-z0-9_./-])${escapedWorkspacePath}($|[^A-Za-z0-9_./-])`);
  return boundaryPattern.test(text);
}

function isBridgeCommandForControlSocket(command, controlSocket) {
  const text = String(command || "");
  const socketPath = String(controlSocket || "").trim();
  if (!text.includes("task_terminal_bridge.py") || !socketPath) {
    return false;
  }

  const escapedSocketPath = escapeRegExp(socketPath);
  const boundaryPattern = new RegExp(`(^|[^A-Za-z0-9_./-])${escapedSocketPath}($|[^A-Za-z0-9_./-])`);
  return boundaryPattern.test(text);
}

function appendSessionHistoryEntry(task, sessionId) {
  const value = String(sessionId || "").trim();
  if (!value) {
    return false;
  }

  const nextHistory = normalizeSessionHistory([...(task.sessionHistory || []), value]);
  if (nextHistory.length === (task.sessionHistory || []).length) {
    return false;
  }

  task.sessionHistory = nextHistory;
  task.sessionCount = nextHistory.length;
  return true;
}

async function listActiveCodexProcessesForWorkspace(workspacePath) {
  const lines = await listActiveCodexCommands();
  return lines
    .map((line) => {
      const match = line.match(/^(\d+)\s+(.*)$/);
      if (!match) {
        return null;
      }

      return {
        pid: Number(match[1]),
        command: match[2]
      };
    })
    .filter(
      (entry) =>
        entry &&
        isActiveCodexCommandForWorkspace(entry.command, workspacePath)
    );
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function terminateCodexProcessesForWorkspace(workspacePath) {
  const processes = await listActiveCodexProcessesForWorkspace(workspacePath);

  if (!processes.length) {
    return {
      foundCount: 0,
      terminatedCount: 0,
      forcedCount: 0
    };
  }

  for (const proc of processes) {
    try {
      process.kill(proc.pid, "SIGTERM");
    } catch {
      continue;
    }
  }

  let remaining = processes;
  const gracefulDeadline = Date.now() + 1200;

  while (remaining.length && Date.now() < gracefulDeadline) {
    await sleep(100);
    remaining = remaining.filter((proc) => isProcessAlive(proc.pid));
  }

  let forcedCount = 0;
  for (const proc of remaining) {
    try {
      process.kill(proc.pid, "SIGKILL");
      forcedCount += 1;
    } catch {
      continue;
    }
  }

  if (forcedCount) {
    await sleep(150);
  }

  const finalRemaining = remaining.filter((proc) => isProcessAlive(proc.pid));

  return {
    foundCount: processes.length,
    terminatedCount: processes.length - finalRemaining.length,
    forcedCount
  };
}

async function reconcileTaskRuntimeStatus(tasks) {
  const activeCommands = await listActiveCodexCommands();
  let changed = false;
  const monitorsToStart = [];

  for (const task of tasks) {
    const hasWorkspaceProcess = activeCommands.some(
      (line) => isActiveCodexCommandForWorkspace(line, task.workspacePath)
    );
    const activeBridge = findActiveBridgeSessionForWorkspace(activeCommands, task.workspacePath);
    const hasAnyBridge = Boolean(activeBridge?.controlSocket);
    const hasMatchingBridge = Boolean(task.currentSession?.controlSocket) && activeCommands.some(
      (line) => isBridgeCommandForControlSocket(line, task.currentSession.controlSocket)
    );
    const isAlive = hasWorkspaceProcess;

    if (isAlive && task.status !== "running") {
      task.status = "running";
      task.updatedAt = nowIso();

      if (!task.currentSession) {
        task.currentSession = {
          mode: "initial",
          state: "monitoring",
          launchedAt: task.lastLaunchedAt || nowIso(),
          sessionFile: null,
          sessionId: null,
          handoffFromSessionId: null,
          rolloverTriggered: false,
          latestError: null,
          secondPromptDueAt: null,
          secondPromptState: "sent",
          secondPromptSentAt: task.lastLaunchedAt || nowIso(),
          autoContinueLastCompleteTurnId: null,
          autoContinueLastSentTurnId: null
        };
      } else {
        task.currentSession.state = "monitoring";
      }
      changed = true;
    }

    if (
      isAlive &&
      task.currentSession &&
      !hasLaunchGraceWindow(task) &&
      (
        (
          hasAnyBridge &&
          (
            task.currentSession.launchMode !== "bridge" ||
            task.currentSession.controlSocket !== activeBridge.controlSocket
          )
        ) ||
        (
          task.currentSession.launchMode === "bridge" &&
          !hasMatchingBridge
        ) ||
        (
          task.currentSession.state === "launching" &&
          (!task.currentSession.sessionId || !task.currentSession.sessionFile)
        )
      )
    ) {
      const recovery = await recoverTaskSessionFromLiveWorkspace(task, activeCommands);
      changed = changed || recovery.changed;
    }

    if (isAlive && task.status === "running" && task.currentSession && !monitorTimers.has(task.id)) {
      monitorsToStart.push(task.id);
      continue;
    }

    if (!isAlive && task.status === "running") {
      if (task.currentSession?.state === "launching" && hasLaunchGraceWindow(task)) {
        continue;
      }

      task.status = "idle";
      task.updatedAt = nowIso();
      if (task.currentSession) {
        task.currentSession.state = "ended";
        task.currentSession.secondPromptState =
          normalizeEndedSecondPromptState(task.currentSession.secondPromptState);
      }
      appendAlert(task, "session_end", "当前 Codex 会话已结束。");
      stopTaskMonitor(task.id);
      changed = true;
    }
  }

  if (changed) {
    await saveTasks(tasks);
  }

  for (const taskId of monitorsToStart) {
    startTaskMonitor(taskId);
  }

  return {
    tasks,
    changed
  };
}

function extractMessageText(payload) {
  const content = Array.isArray(payload.content) ? payload.content : [];
  const text = content
    .filter((item) => item && (item.type === "input_text" || item.type === "output_text"))
    .map((item) => String(item.text || ""))
    .join("\n")
    .trim();

  return text;
}

async function parseCodexSessionSnapshot(sessionFile) {
  const raw = await fs.readFile(sessionFile, "utf8");
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const transcript = [];
  let sessionId = null;
  let tokenInfo = null;
  let latestError = null;
  let latestErrorAt = null;
  let latestTaskStartedAt = null;
  let latestTaskCompleteAt = null;
  let latestTaskCompleteTurnId = null;
  let latestActivityAt = null;

  for (const line of lines) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }

    if (isLaterIso(parsed.timestamp, latestActivityAt)) {
      latestActivityAt = parsed.timestamp;
    }

    if (parsed.type === "session_meta") {
      sessionId = parsed.payload?.id || sessionId;
      continue;
    }

    if (parsed.type === "response_item") {
      const payload = parsed.payload || {};
      if (payload.type !== "message" || !["user", "assistant"].includes(payload.role)) {
        continue;
      }

      const text = extractMessageText(payload);
      if (!text) {
        continue;
      }

      if (payload.role === "user" && text.startsWith("<environment_context>")) {
        continue;
      }

      transcript.push({
        id: payload.id || crypto.randomUUID(),
        role: payload.role,
        text,
        at: parsed.timestamp || null
      });
      continue;
    }

    if (parsed.type === "event_msg") {
      const payload = parsed.payload || {};
      if (payload.type === "task_started") {
        latestTaskStartedAt = parsed.timestamp || null;
      }

      if (payload.type === "task_complete") {
        latestTaskCompleteAt = parsed.timestamp || null;
        latestTaskCompleteTurnId = payload.turn_id || null;
      }

      if (payload.type === "token_count" && payload.info) {
        const totalTokenUsage = payload.info.total_token_usage || {};
        const lastTokenUsage = payload.info.last_token_usage || {};
        const modelContextWindow = Number(payload.info.model_context_window || 0);

        tokenInfo = {
          totalTokenUsage: {
            totalTokens: Number(totalTokenUsage.total_tokens || 0),
            inputTokens: Number(totalTokenUsage.input_tokens || 0),
            outputTokens: Number(totalTokenUsage.output_tokens || 0)
          },
          lastTokenUsage: {
            totalTokens: Number(lastTokenUsage.total_tokens || 0),
            inputTokens: Number(lastTokenUsage.input_tokens || 0),
            outputTokens: Number(lastTokenUsage.output_tokens || 0)
          },
          modelContextWindow
        };
      }

      if (payload.type === "error" && payload.message) {
        latestError = String(payload.message);
        latestErrorAt = parsed.timestamp || latestErrorAt;
        transcript.push({
          id: crypto.randomUUID(),
          role: "system",
          text: latestError,
          at: parsed.timestamp || null
        });
      }
    }
  }

  return {
    sessionId,
    transcript: transcript.slice(-120),
    tokenInfo,
    latestError,
    latestErrorAt,
    latestTaskStartedAt,
    latestTaskCompleteAt,
    latestTaskCompleteTurnId,
    latestActivityAt
  };
}

function summarizeTask(task) {
  const activeSessionCount = task.status === "running" ? 1 : 0;
  return {
    id: task.id,
    name: task.name,
    url: task.url,
    workspacePath: task.workspacePath,
    status: task.status,
    autoModeEnabled: Boolean(task.autoModeEnabled),
    sessionCount: task.sessionCount,
    activeSessionCount,
    rolloverCount: task.rolloverCount,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    lastLaunchedAt: task.lastLaunchedAt,
    currentSession: task.currentSession
      ? {
          mode: task.currentSession.mode,
          state: task.currentSession.state,
          sessionId: task.currentSession.sessionId,
          secondPromptState: task.currentSession.secondPromptState || null
        }
      : null,
    latestAlert: getDisplayAlert(task),
    latestHistoricalAlert: task.alerts.length ? task.alerts[task.alerts.length - 1] : null
  };
}

function extractWorkspacePathFromCommand(command) {
  const text = String(command || "");
  const escapedWorkspacesDir = escapeRegExp(workspacesDir);
  const match = text.match(new RegExp(`${escapedWorkspacesDir}\\/[^\\s"'\\/]+`));
  return match?.[0] || null;
}

async function buildSystemIssues(tasks, activeCommands) {
  const issues = [];
  const knownTasks = new Map(tasks.map((task) => [task.workspacePath, task]));
  const workspaceProcesses = collectWorkspaceProcesses(activeCommands);

  for (const [workspacePath, processes] of workspaceProcesses.entries()) {
    const task = knownTasks.get(workspacePath);
    const workspaceExists = await pathExists(workspacePath);

    if (task) {
      continue;
    }

    issues.push({
      id: `orphan:${workspacePath}`,
      level: workspaceExists ? "warning" : "error",
      kind: workspaceExists ? "orphan_workspace_process" : "orphan_deleted_workspace_process",
      workspacePath,
      processCount: processes.length,
      title: workspaceExists ? "发现未登记任务的 Codex 进程" : "发现已删工作目录的孤儿 Codex 进程",
      message: workspaceExists
        ? `${path.basename(workspacePath)} 仍有 ${processes.length} 个 Codex 进程在运行，但任务表里没有这条记录。`
        : `${path.basename(workspacePath)} 的工作目录已经不存在，但仍有 ${processes.length} 个 Codex 进程在运行。`
    });
  }

  for (const task of tasks) {
    if (task.status !== "running" || !task.currentSession || task.currentSession.state !== "blocked") {
      continue;
    }

    issues.push({
      id: `blocked:${task.id}`,
      level: "warning",
      kind: "blocked_task",
      taskId: task.id,
      workspacePath: task.workspacePath,
      title: "发现运行中但失控的任务",
      message: `${task.name} 进程还在运行，但管理器已无法稳定续发当前会话。`
    });
  }

  return issues;
}

function collectWorkspaceProcesses(activeCommands) {
  const workspaceProcesses = new Map();

  for (const line of activeCommands) {
    const match = line.match(/^(\d+)\s+(.*)$/);
    if (!match) {
      continue;
    }

    const pid = Number(match[1]);
    const command = match[2];
    const workspacePath = extractWorkspacePathFromCommand(command);
    if (!workspacePath) {
      continue;
    }

    if (!workspaceProcesses.has(workspacePath)) {
      workspaceProcesses.set(workspacePath, []);
    }
    workspaceProcesses.get(workspacePath).push({ pid, command });
  }

  return workspaceProcesses;
}

async function cleanupDeletedWorkspaceOrphanProcesses(tasks, activeCommands) {
  const knownWorkspacePaths = new Set(tasks.map((task) => task.workspacePath));
  const workspaceProcesses = collectWorkspaceProcesses(activeCommands);
  const orphanProcesses = [];

  for (const [workspacePath, processes] of workspaceProcesses.entries()) {
    if (knownWorkspacePaths.has(workspacePath)) {
      continue;
    }

    if (await pathExists(workspacePath)) {
      continue;
    }

    orphanProcesses.push(...processes);
  }

  if (!orphanProcesses.length) {
    return {
      foundCount: 0,
      terminatedCount: 0,
      forcedCount: 0
    };
  }

  for (const proc of orphanProcesses) {
    try {
      process.kill(proc.pid, "SIGTERM");
    } catch {
      // ignore
    }
  }

  let remaining = orphanProcesses.filter((proc) => isProcessAlive(proc.pid));
  const gracefulDeadline = Date.now() + 1200;

  while (remaining.length && Date.now() < gracefulDeadline) {
    await sleep(100);
    remaining = remaining.filter((proc) => isProcessAlive(proc.pid));
  }

  let forcedCount = 0;
  for (const proc of remaining) {
    try {
      process.kill(proc.pid, "SIGKILL");
      forcedCount += 1;
    } catch {
      // ignore
    }
  }

  if (forcedCount) {
    await sleep(150);
  }

  const finalRemaining = remaining.filter((proc) => isProcessAlive(proc.pid));
  return {
    foundCount: orphanProcesses.length,
    terminatedCount: orphanProcesses.length - finalRemaining.length,
    forcedCount
  };
}

function buildLiveSession(task, snapshot) {
  if (!task.currentSession) {
    return null;
  }

  const tokenInfo = snapshot?.tokenInfo || null;
  const totalTokens = tokenInfo?.totalTokenUsage?.totalTokens || 0;
  const lastTurnTokens = tokenInfo?.lastTokenUsage?.totalTokens || 0;
  const contextWindow = tokenInfo?.modelContextWindow || 0;

  return {
    mode: task.currentSession.mode,
    state: task.currentSession.state,
    sessionId: snapshot?.sessionId || task.currentSession.sessionId || null,
    sessionFile: task.currentSession.sessionFile || null,
    handoffFromSessionId: task.currentSession.handoffFromSessionId || null,
    launchedAt: task.currentSession.launchedAt || null,
    latestError: task.currentSession.latestError || snapshot?.latestError || null,
    totalTokens,
    lastTurnTokens,
    contextWindow,
    cumulativeRatio: contextWindow ? totalTokens / contextWindow : 0,
    lastTurnRatio: contextWindow ? lastTurnTokens / contextWindow : 0
  };
}

async function readTaskDetail(task) {
  const mode = task.currentSession?.mode || "initial";
  await ensureTaskWorkspace(task, mode);
  const binding = await ensureSessionBinding(task, 1);
  const snapshot = binding.snapshot;
  const taskWithMemoryState = await withMemoryState(task);

  return {
    ...summarizeTask(taskWithMemoryState),
    memoryDirectory: task.workspacePath,
    quickPrompts: normalizePrompts(task.quickPrompts),
    transcript: snapshot?.transcript || [],
    liveSession: buildLiveSession(task, snapshot),
    bootstrapLines: buildBootstrapLines(taskWithMemoryState, mode),
    currentAlert: getDisplayAlert(task, snapshot),
    alerts: (task.alerts || []).slice().reverse()
  };
}

async function buildWorkspaceSessionIndex() {
  const files = await walkJsonlFiles(codexSessionsDir, []);
  const index = new Map();

  for (const filePath of files) {
    const meta = await readSessionMeta(filePath);
    if (!meta?.cwd || !meta?.id) {
      continue;
    }

    const key = String(meta.cwd);
    if (!index.has(key)) {
      index.set(key, new Set());
    }
    index.get(key).add(String(meta.id));
  }

  return index;
}

async function repairTaskSessionCounts() {
  const tasks = await loadTasks();
  const sessionIndex = await buildWorkspaceSessionIndex();
  let changed = false;

  for (const task of tasks) {
    const history = new Set(normalizeSessionHistory(task.sessionHistory || []));
    const indexedSessions = sessionIndex.get(task.workspacePath) || new Set();

    for (const sessionId of indexedSessions) {
      history.add(sessionId);
    }

    if (task.currentSession?.sessionId) {
      history.add(task.currentSession.sessionId);
    }

    const normalizedHistory = normalizeSessionHistory([...history]);
    if (
      normalizedHistory.length !== (task.sessionHistory || []).length ||
      task.sessionCount !== normalizedHistory.length
    ) {
      task.sessionHistory = normalizedHistory;
      task.sessionCount = normalizedHistory.length;
      changed = true;
    }
  }

  if (changed) {
    await saveTasks(tasks);
  }
}

async function inferTaskUrlFromWorkspace(workspacePath) {
  const launchPath = path.join(workspacePath, "launch_codex.command");
  const memoryPath = path.join(workspacePath, "ctf_memory.md");

  try {
    const launchScript = await fs.readFile(launchPath, "utf8");
    const promptMatch = launchScript.match(/PROMPT=\(cat <<'EOF'\n([\s\S]*?)\nEOF/m);
    const prompt = String(promptMatch?.[1] || "").trim();
    if (prompt.startsWith("解题CTF ")) {
      return prompt.slice("解题CTF ".length).trim();
    }
  } catch {
    // ignore
  }

  try {
    const memory = await fs.readFile(memoryPath, "utf8");
    const memoryUrlMatch =
      memory.match(/^\s*-\s*URL:\s*`([^`\n]+)`/m) ||
      memory.match(/^\s*-\s*URL:\s*([^\n]+)/m);
    if (memoryUrlMatch?.[1]) {
      return String(memoryUrlMatch[1]).trim();
    }
  } catch {
    // ignore
  }

  return "";
}

async function repairMissingTasksFromWorkspaces() {
  const tasks = await loadTasks();
  const knownWorkspacePaths = new Set(tasks.map((task) => task.workspacePath));
  let entries;

  try {
    entries = await fs.readdir(workspacesDir, { withFileTypes: true });
  } catch {
    return {
      changed: false,
      recovered: []
    };
  }

  const activeCommands = await listActiveCodexCommands();
  const recovered = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const workspacePath = path.join(workspacesDir, entry.name);
    if (knownWorkspacePaths.has(workspacePath)) {
      continue;
    }

    const latestSession = await findLatestSessionFileForWorkspace(workspacePath, null);
    const sessionMeta = latestSession?.sessionFile
      ? await readSessionMeta(latestSession.sessionFile).catch(() => null)
      : null;
    const sessionStat = latestSession?.sessionFile
      ? await fs.stat(latestSession.sessionFile).catch(() => null)
      : null;
    const launchedAt =
      sessionMeta?.timestamp ||
      (Number.isFinite(sessionStat?.mtimeMs) ? new Date(sessionStat.mtimeMs).toISOString() : null);
    const timestamp = launchedAt || nowIso();
    const isRunning = activeCommands.some(
      (line) => isActiveCodexCommandForWorkspace(line, workspacePath)
    );
    const url = await inferTaskUrlFromWorkspace(workspacePath);
    const sessionId = latestSession?.sessionId || null;
    const currentSession = sessionId || isRunning
      ? {
          mode: "initial",
          state: isRunning ? "monitoring" : "ended",
          launchedAt: timestamp,
          sessionFile: latestSession?.sessionFile || null,
          sessionId,
          launchMode: "legacy",
          controlSocket: null,
          handoffFromSessionId: null,
          rolloverTriggered: false,
          latestError: null,
          secondPromptDueAt: null,
          secondPromptState: "sent",
          secondPromptSentAt: null,
          autoContinueLastCompleteTurnId: null,
          autoContinueLastSentTurnId: null
        }
      : null;

    recovered.push(normalizeTask({
      id: crypto.randomUUID(),
      name: entry.name,
      url,
      workspacePath,
      status: isRunning ? "running" : "idle",
      autoModeEnabled: false,
      sessionHistory: sessionId ? [sessionId] : [],
      sessionCount: sessionId ? 1 : 0,
      rolloverCount: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastLaunchedAt: launchedAt,
      quickPrompts: [],
      alerts: [],
      currentSession
    }));
  }

  if (!recovered.length) {
    return {
      changed: false,
      recovered: []
    };
  }

  tasks.push(...recovered);
  await saveTasks(tasks);

  return {
    changed: true,
    recovered
  };
}

function stopTaskMonitor(taskId) {
  const timer = monitorTimers.get(taskId);
  if (timer) {
    clearInterval(timer);
    monitorTimers.delete(taskId);
  }
  monitorRunsInFlight.delete(taskId);
}

async function runTaskMonitor(taskId) {
  if (monitorRunsInFlight.has(taskId)) {
    return;
  }

  monitorRunsInFlight.add(taskId);
  try {
    await monitorTask(taskId);
  } finally {
    monitorRunsInFlight.delete(taskId);
  }
}

async function triggerRollover(tasks, index, task, reasonMessage) {
  const previousSessionId = task.currentSession?.sessionId || null;
  const timestamp = nowIso();
  const nextTask = normalizeTask({
    ...task,
    rolloverCount: task.rolloverCount + 1,
    updatedAt: timestamp,
    lastLaunchedAt: timestamp,
    currentSession: {
      mode: "rollover",
      state: "launching",
      launchedAt: timestamp,
      sessionFile: null,
      sessionId: null,
      launchMode: "bridge",
      controlSocket: buildControlSocketPath({
        id: task.id,
        currentSession: { launchedAt: timestamp },
        lastLaunchedAt: timestamp
      }),
      handoffFromSessionId: previousSessionId,
      rolloverTriggered: false,
      latestError: null,
      secondPromptDueAt: plusMs(timestamp, BOOTSTRAP_DELAY_MS),
      secondPromptState: "pending",
      secondPromptSentAt: null,
      autoContinueLastCompleteTurnId: null,
      autoContinueLastSentTurnId: null
    }
  });

  appendAlert(
    nextTask,
    "rollover",
    `检测到当前 Codex 会话出现远端压缩错误，已自动衔接新的 Codex 会话。${reasonMessage ? ` ${reasonMessage}` : ""}`
  );

  const paths = await ensureTaskWorkspace(nextTask, "rollover");

  try {
    await execFileAsync("open", [paths.launchPath]);
  } catch (error) {
    nextTask.currentSession = {
      ...task.currentSession,
      rolloverTriggered: true
    };
    appendAlert(nextTask, "rollover_error", `自动接力失败：${error.message}`, "error");
    tasks[index] = nextTask;
    await saveTasks(tasks);
    return;
  }

  tasks[index] = nextTask;
  await saveTasks(tasks);
}

function parseExecJson(stdout) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const items = [];
  for (const line of lines) {
    try {
      items.push(JSON.parse(line));
    } catch {
      continue;
    }
  }

  let assistantText = null;
  let threadId = null;

  for (const item of items) {
    if (item.type === "thread.started" && item.thread_id) {
      threadId = item.thread_id;
    }

    if (item.type === "item.completed" && item.item?.type === "agent_message") {
      assistantText = item.item.text || assistantText;
    }
  }

  return {
    assistantText,
    threadId
  };
}

async function sendPromptToSession(task, text) {
  if (!task.currentSession) {
    throw new Error("当前任务还没有可用会话。");
  }

  const binding = await ensureSessionBinding(task, 8);
  let bindingChanged = binding.changed;
  let launchMode = task.currentSession.launchMode || (task.currentSession.controlSocket ? "bridge" : "legacy");
  let controlSocket = task.currentSession.controlSocket;

  if (launchMode === "bridge") {
    if (!controlSocket || !await pathExists(controlSocket)) {
      const activeCommands = await listActiveCodexCommands();
      const recovery = await recoverTaskSessionFromLiveWorkspace(task, activeCommands);
      bindingChanged = bindingChanged || recovery.changed;
      launchMode = task.currentSession.launchMode || (task.currentSession.controlSocket ? "bridge" : "legacy");
      controlSocket = task.currentSession.controlSocket;
    }

    if (launchMode === "bridge") {
      if (!controlSocket || !await pathExists(controlSocket)) {
        throw new Error("当前托管会话控制通道已失效，请重开会话。");
      }

      await sendPromptViaControlSocket(controlSocket, text);
      return {
        assistantText: null,
        bindingChanged
      };
    }
  }

  if (!task.currentSession.sessionId) {
    throw new Error("当前 Codex 会话还没有接入，稍后再发。");
  }

  launchResumePromptInBackground(task, text);

  return {
    assistantText: null,
    bindingChanged
  };
}

async function monitorTask(taskId) {
  const tasks = await loadTasks();
  const index = tasks.findIndex((entry) => entry.id === taskId);
  if (index === -1) {
    stopTaskMonitor(taskId);
    return;
  }

  const task = tasks[index];
  if (task.status !== "running" || !task.currentSession) {
    stopTaskMonitor(taskId);
    return;
  }

  let changed = false;
  const binding = await ensureSessionBinding(task, 1);
  changed = changed || binding.changed;
  const snapshot = binding.snapshot;
  const launchMode = task.currentSession.launchMode || (task.currentSession.controlSocket ? "bridge" : "legacy");
  const hasLegacyTtyRoute = hasTtyPromptRoute(task.currentSession);
  const resumeRouteBroken =
    launchMode === "legacy" &&
    !hasLegacyTtyRoute &&
    isResumeThreadNotFoundError(task.currentSession.latestError);

  if (snapshot?.latestActivityAt && isLaterIso(snapshot.latestActivityAt, task.updatedAt)) {
    task.updatedAt = snapshot.latestActivityAt;
    changed = true;
  }

  if (
    task.currentSession.secondPromptState === "sending" &&
    task.currentSession.secondPromptDueAt &&
    snapshot?.latestActivityAt &&
    isLaterIso(snapshot.latestActivityAt, task.currentSession.secondPromptDueAt)
  ) {
    task.currentSession.secondPromptState = "sent";
    task.currentSession.secondPromptSentAt =
      task.currentSession.secondPromptSentAt || snapshot.latestActivityAt;
    changed = true;
  }

  if (task.currentSession.sessionFile) {
    if (snapshot?.latestError && snapshot.latestError !== task.currentSession.latestError) {
      task.currentSession.latestError = snapshot.latestError;
      appendAlert(task, "session_error", snapshot.latestError, "error");
      changed = true;

      if (isRemoteCompactError(snapshot.latestError) && !task.currentSession.rolloverTriggered) {
        task.currentSession.rolloverTriggered = true;
        changed = true;
        tasks[index] = task;
        await saveTasks(tasks);
        await triggerRollover(tasks, index, task, snapshot.latestError);
        return;
      }
    }
  }

  if (hasLegacyTtyRoute && task.currentSession.state === "blocked") {
    task.currentSession.state = "monitoring";
    changed = true;
  }

  if (hasLegacyTtyRoute && isResumeThreadNotFoundError(task.currentSession.latestError)) {
    task.currentSession.latestError = null;
    changed = true;
  }

  if (launchMode === "legacy" && !hasLegacyTtyRoute && isResumeThreadNotFoundError(task.currentSession.latestError)) {
    if (task.currentSession.state !== "blocked") {
      task.currentSession.state = "blocked";
      changed = true;
    }
  }

  const latestResumeFailureAlert = getLatestResumeRouteFailureAlert(task);
  const recoveredAfterResumeFailureAlert =
    latestResumeFailureAlert &&
    (
      (snapshot?.latestTaskStartedAt && isLaterIso(snapshot.latestTaskStartedAt, latestResumeFailureAlert.at)) ||
      (snapshot?.latestTaskCompleteAt && isLaterIso(snapshot.latestTaskCompleteAt, latestResumeFailureAlert.at))
    );

  if (!hasLegacyTtyRoute && latestResumeFailureAlert && !recoveredAfterResumeFailureAlert) {
    if (task.currentSession.state !== "blocked") {
      task.currentSession.state = "blocked";
      changed = true;
    }
  }

  const resumeRouteBrokenNow =
    launchMode === "legacy" &&
    !hasLegacyTtyRoute &&
    isResumeThreadNotFoundError(task.currentSession.latestError);
  const recoveredAfterLatestError =
    task.currentSession.state === "blocked" &&
    !resumeRouteBrokenNow &&
    snapshot?.latestErrorAt &&
    (
      (snapshot.latestTaskStartedAt && isLaterIso(snapshot.latestTaskStartedAt, snapshot.latestErrorAt)) ||
      (snapshot.latestTaskCompleteAt && isLaterIso(snapshot.latestTaskCompleteAt, snapshot.latestErrorAt))
    );

  if (recoveredAfterLatestError || recoveredAfterResumeFailureAlert) {
    task.currentSession.state = "monitoring";
    changed = true;
  }

  const isSessionIdleForSecondPrompt =
    !snapshot?.latestTaskStartedAt ||
    (
      snapshot.latestTaskCompleteAt &&
      Date.parse(snapshot.latestTaskCompleteAt) >= Date.parse(snapshot.latestTaskStartedAt)
    );

  if (
    !resumeRouteBroken &&
    task.currentSession.secondPromptState === "pending" &&
    task.currentSession.secondPromptDueAt &&
    Date.now() >= Date.parse(task.currentSession.secondPromptDueAt) &&
    task.currentSession.sessionId &&
    isSessionIdleForSecondPrompt
  ) {
    task.currentSession.secondPromptState = "sending";
    changed = true;
    tasks[index] = task;
    await saveTasks(tasks);

    try {
      await sendPromptToSession(task, buildSecondBootstrapLine(task, task.currentSession.mode));
      task.currentSession.secondPromptState = "sent";
      task.currentSession.secondPromptSentAt = nowIso();
      changed = true;
    } catch (error) {
      task.currentSession.secondPromptState = "failed";
      task.currentSession.latestError = error.message;
      appendAlert(task, "bootstrap_error", `第二句自动续发失败：${error.message}`, "error");
      if (launchMode === "legacy" && !hasLegacyTtyRoute && isResumeThreadNotFoundError(error.message)) {
        task.currentSession.state = "blocked";
      }
      changed = true;
    }
  }

  const hasCompletedTurnIdle =
    task.autoModeEnabled &&
    !resumeRouteBroken &&
    snapshot?.latestTaskCompleteTurnId &&
    snapshot.latestTaskCompleteAt &&
    (
      !snapshot.latestTaskStartedAt ||
      Date.parse(snapshot.latestTaskCompleteAt) >= Date.parse(snapshot.latestTaskStartedAt)
    );

  if (
    hasCompletedTurnIdle &&
    task.currentSession.secondPromptState === "sent" &&
    task.currentSession.autoContinueLastSentTurnId !== snapshot.latestTaskCompleteTurnId
  ) {
    const dueAt = Date.parse(snapshot.latestTaskCompleteAt) + AUTO_MODE_CONTINUE_MS;

    if (Number.isFinite(dueAt) && Date.now() >= dueAt) {
      const reservedTurnId = snapshot.latestTaskCompleteTurnId;
      const previousSentTurnId = task.currentSession.autoContinueLastSentTurnId;
      task.currentSession.autoContinueLastSentTurnId = reservedTurnId;
      tasks[index] = task;
      await saveTasks(tasks);

      try {
        await sendPromptToSession(task, "ctf ok 继续");
        task.currentSession.autoContinueLastCompleteTurnId = reservedTurnId;
        changed = true;
      } catch (error) {
        task.currentSession.autoContinueLastSentTurnId = previousSentTurnId;
        task.currentSession.latestError = error.message;
        appendAlert(task, "auto_mode_error", `自动模式续发失败：${error.message}`, "error");
        if (launchMode === "legacy" && !hasLegacyTtyRoute && isResumeThreadNotFoundError(error.message)) {
          task.currentSession.state = "blocked";
          task.currentSession.autoContinueLastSentTurnId = reservedTurnId;
        }
        changed = true;
      }
    }
  }

  if (changed) {
    tasks[index] = task;
    await saveTasks(tasks);
  }
}

function startTaskMonitor(taskId) {
  stopTaskMonitor(taskId);
  const timer = setInterval(() => {
    runTaskMonitor(taskId).catch((error) => {
      console.error(error);
    });
  }, TASK_MONITOR_INTERVAL_MS);
  monitorTimers.set(taskId, timer);

  runTaskMonitor(taskId).catch((error) => {
    console.error(error);
  });
}

async function restoreMonitors() {
  const tasks = await loadTasks();
  for (const task of tasks) {
    if (task.status === "running" && task.currentSession) {
      startTaskMonitor(task.id);
    }
  }
}

app.get("/api/tasks", async (_req, res) => {
  const loadedTasks = await loadTasks();
  const { tasks } = await reconcileTaskRuntimeStatus(loadedTasks);
  const activeCommands = await listActiveCodexCommands();
  const systemIssues = await buildSystemIssues(tasks, activeCommands);
  const sorted = tasks
    .slice()
    .sort((left, right) => new Date(right.updatedAt) - new Date(left.updatedAt))
    .map(summarizeTask);

  res.json({ tasks: sorted, systemIssues });
});

app.get("/api/tasks/:id", async (req, res) => {
  const loadedTasks = await loadTasks();
  const { tasks } = await reconcileTaskRuntimeStatus(loadedTasks);
  const task = tasks.find((entry) => entry.id === req.params.id);

  if (!task) {
    res.status(404).json({ error: "任务不存在。" });
    return;
  }

  res.json({ task: await readTaskDetail(task) });
});

app.post("/api/tasks", async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const url = String(req.body?.url || "").trim();

  if (!name) {
    res.status(400).json({ error: "任务名不能为空。" });
    return;
  }

  const tasks = await loadTasks();
  const baseName = sanitizeDirName(name);
  let dirName = baseName;
  let suffix = 1;

  while (tasks.some((entry) => path.basename(entry.workspacePath) === dirName)) {
    suffix += 1;
    dirName = `${baseName}-${suffix}`;
  }

  const timestamp = nowIso();
  const task = normalizeTask({
    id: crypto.randomUUID(),
    name,
    url,
    workspacePath: path.join(workspacesDir, dirName),
    status: "idle",
    sessionCount: 0,
    rolloverCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    lastLaunchedAt: null,
    quickPrompts: [],
    alerts: [],
    autoModeEnabled: false,
    currentSession: null
  });

  await ensureTaskWorkspace(task, "initial");
  tasks.push(task);
  await saveTasks(tasks);

  res.status(201).json({ task: await readTaskDetail(task) });
});

app.post("/api/tasks/:id/launch", async (req, res) => {
  const tasks = await loadTasks();
  const index = tasks.findIndex((entry) => entry.id === req.params.id);

  if (index === -1) {
    res.status(404).json({ error: "任务不存在。" });
    return;
  }

  const task = tasks[index];
  if (typeof req.body?.url === "string") {
    task.url = req.body.url.trim();
  }

  const activeCommands = await listActiveCodexCommands();
  const alreadyRunning = activeCommands.some(
    (line) => isActiveCodexCommandForWorkspace(line, task.workspacePath)
  );

  if (alreadyRunning) {
    const existingTask = normalizeTask({
      ...task,
      status: "running",
      updatedAt: nowIso()
    });
    const recovery = await recoverTaskSessionFromLiveWorkspace(existingTask, activeCommands);
    appendAlert(existingTask, "launch_skipped", "检测到当前任务已有运行中的 Codex 会话，未重复拉起。", "warning");
    tasks[index] = existingTask;
    await saveTasks(tasks, {
      authoritativeTaskFields: {
        [existingTask.id]: ["url"]
      }
    });
    if (!monitorTimers.has(existingTask.id)) {
      startTaskMonitor(existingTask.id);
    }
    res.json({
      ok: true,
      skipped: true,
      recovered: recovery.recovered,
      task: await readTaskDetail(existingTask)
    });
    return;
  }

  const timestamp = nowIso();
  const nextTask = normalizeTask({
    ...task,
    status: "running",
    updatedAt: timestamp,
    lastLaunchedAt: timestamp,
    currentSession: {
      mode: "initial",
      state: "launching",
      launchedAt: timestamp,
      sessionFile: null,
      sessionId: null,
      launchMode: "bridge",
      controlSocket: buildControlSocketPath({
        id: task.id,
        currentSession: { launchedAt: timestamp },
        lastLaunchedAt: timestamp
      }),
      handoffFromSessionId: null,
      rolloverTriggered: false,
      latestError: null,
      secondPromptDueAt: plusMs(timestamp, BOOTSTRAP_DELAY_MS),
      secondPromptState: "pending",
      secondPromptSentAt: null,
      autoContinueLastCompleteTurnId: null,
      autoContinueLastSentTurnId: null
    }
  });

  const paths = await ensureTaskWorkspace(nextTask, "initial");

  try {
    await execFileAsync("open", [paths.launchPath]);
  } catch (error) {
    res.status(500).json({
      error: "已生成启动脚本，但没能自动拉起 Terminal。",
      commandPath: paths.launchPath,
      detail: error.message
    });
    return;
  }

  appendAlert(nextTask, "launch", "已按 YOLO 模式拉起新的 Codex 会话。");
  tasks[index] = nextTask;
  await saveTasks(tasks, {
    authoritativeTaskFields: {
      [nextTask.id]: ["url"]
    }
  });
  startTaskMonitor(nextTask.id);

  res.json({
    ok: true,
    commandPath: paths.launchPath,
    bootstrapLines: buildBootstrapLines(nextTask, "initial")
  });
});

app.post("/api/tasks/:id/restart-session", async (req, res) => {
  const tasks = await loadTasks();
  const index = tasks.findIndex((entry) => entry.id === req.params.id);

  if (index === -1) {
    res.status(404).json({ error: "任务不存在。" });
    return;
  }

  const task = tasks[index];
  const termination = await terminateCodexProcessesForWorkspace(task.workspacePath);
  stopTaskMonitor(task.id);

  const timestamp = nowIso();
  const nextTask = normalizeTask({
    ...task,
    status: "running",
    updatedAt: timestamp,
    lastLaunchedAt: timestamp,
    currentSession: {
      mode: "initial",
      state: "launching",
      launchedAt: timestamp,
      sessionFile: null,
      sessionId: null,
      launchMode: "bridge",
      controlSocket: buildControlSocketPath({
        id: task.id,
        currentSession: { launchedAt: timestamp },
        lastLaunchedAt: timestamp
      }),
      handoffFromSessionId: task.currentSession?.sessionId || null,
      rolloverTriggered: false,
      latestError: null,
      secondPromptDueAt: plusMs(timestamp, BOOTSTRAP_DELAY_MS),
      secondPromptState: "pending",
      secondPromptSentAt: null,
      autoContinueLastCompleteTurnId: null,
      autoContinueLastSentTurnId: null
    }
  });

  const paths = await ensureTaskWorkspace(nextTask, "initial");

  try {
    await execFileAsync("open", [paths.launchPath]);
  } catch (error) {
    res.status(500).json({
      error: "已终止旧会话，但没能自动拉起新的 Terminal。",
      commandPath: paths.launchPath,
      detail: error.message
    });
    return;
  }

  appendAlert(
    nextTask,
    "restart",
    `已终止当前 Codex 会话并拉起新的 Codex 会话。${termination.terminatedCount ? ` 终止进程数：${termination.terminatedCount}` : ""}${termination.forcedCount ? ` 强制终止：${termination.forcedCount}` : ""}`
  );
  tasks[index] = nextTask;
  await saveTasks(tasks);
  startTaskMonitor(nextTask.id);

  res.json({
    ok: true,
    commandPath: paths.launchPath,
    terminatedCount: termination.terminatedCount,
    forcedCount: termination.forcedCount,
    bootstrapLines: buildBootstrapLines(nextTask, "initial")
  });
});

app.post("/api/tasks/:id/stop-session", async (req, res) => {
  const tasks = await loadTasks();
  const index = tasks.findIndex((entry) => entry.id === req.params.id);

  if (index === -1) {
    res.status(404).json({ error: "任务不存在。" });
    return;
  }

  const task = tasks[index];
  const termination = await terminateCodexProcessesForWorkspace(task.workspacePath);
  stopTaskMonitor(task.id);

  const nextTask = normalizeTask({
    ...task,
    status: "idle",
    updatedAt: nowIso(),
    currentSession: task.currentSession
      ? {
          ...task.currentSession,
          state: "ended",
          latestError: null,
          rolloverTriggered: false,
          secondPromptState: normalizeEndedSecondPromptState(task.currentSession.secondPromptState)
        }
      : null
  });

  appendAlert(
    nextTask,
    "stop",
    termination.terminatedCount
      ? `已强制停止当前 Codex 会话。终止进程数：${termination.terminatedCount}${termination.forcedCount ? `，强制终止：${termination.forcedCount}` : ""}`
      : "当前没有运行中的 Codex 进程，已同步为空闲状态。"
  );

  tasks[index] = nextTask;
  await saveTasks(tasks);

  res.json({
    ok: true,
    terminatedCount: termination.terminatedCount,
    forcedCount: termination.forcedCount,
    task: await readTaskDetail(nextTask)
  });
});

app.post("/api/tasks/:id/prompts", async (req, res) => {
  const tasks = await loadTasks();
  const index = tasks.findIndex((entry) => entry.id === req.params.id);

  if (index === -1) {
    res.status(404).json({ error: "任务不存在。" });
    return;
  }

  const prompts = Array.isArray(req.body?.prompts)
    ? normalizePrompts(req.body.prompts)
    : normalizePrompts(String(req.body?.content || "").split(/\r?\n/));

  const task = tasks[index];
  task.quickPrompts = prompts;
  task.updatedAt = nowIso();

  await ensureTaskWorkspace(task, task.currentSession?.mode || "initial");
  tasks[index] = task;
  await saveTasks(tasks, {
    authoritativeTaskFields: {
      [task.id]: ["quickPrompts"]
    }
  });

  res.json({ task: await readTaskDetail(task) });
});

app.post("/api/tasks/:id/auto-mode", async (req, res) => {
  const tasks = await loadTasks();
  const index = tasks.findIndex((entry) => entry.id === req.params.id);

  if (index === -1) {
    res.status(404).json({ error: "任务不存在。" });
    return;
  }

  const task = tasks[index];
  task.autoModeEnabled = Boolean(req.body?.enabled);
  task.updatedAt = nowIso();

  if (task.currentSession) {
    task.currentSession.autoContinueLastCompleteTurnId = null;
    task.currentSession.autoContinueLastSentTurnId = null;
  }

  tasks[index] = task;
  await saveTasks(tasks, {
    authoritativeTaskFields: {
      [task.id]: ["autoModeEnabled"]
    }
  });

  if (task.status === "running" && task.currentSession) {
    startTaskMonitor(task.id);
  }

  res.json({ task: await readTaskDetail(task) });
});

app.post("/api/tasks/:id/messages", async (req, res) => {
  const tasks = await loadTasks();
  const index = tasks.findIndex((entry) => entry.id === req.params.id);

  if (index === -1) {
    res.status(404).json({ error: "任务不存在。" });
    return;
  }

  const text = String(req.body?.text || "").trim();
  if (!text) {
    res.status(400).json({ error: "消息不能为空。" });
    return;
  }

  const task = tasks[index];
  if (task.status !== "running" || !task.currentSession) {
    res.status(400).json({ error: "当前任务还没有运行中的 Codex 会话。" });
    return;
  }

  try {
    const result = await sendPromptToSession(task, text);
    task.updatedAt = nowIso();
    task.currentSession.state = "monitoring";
    tasks[index] = task;
    await saveTasks(tasks);
    res.json({
      ok: true,
      assistantText: result.assistantText
    });
  } catch (error) {
    const launchMode = task.currentSession.launchMode || (task.currentSession.controlSocket ? "bridge" : "legacy");
    task.currentSession.latestError = error.message;
    if (launchMode === "legacy" && !hasTtyPromptRoute(task.currentSession) && isResumeThreadNotFoundError(error.message)) {
      task.currentSession.state = "blocked";
    }
    appendAlert(task, "message_error", error.message, "error");
    tasks[index] = task;
    await saveTasks(tasks);
    res.status(500).json({ error: error.message });
  }
});

app.delete("/api/tasks/:id", async (req, res) => {
  const tasks = await loadTasks();
  const index = tasks.findIndex((entry) => entry.id === req.params.id);

  if (index === -1) {
    res.status(404).json({ error: "任务不存在。" });
    return;
  }

  const [task] = tasks.splice(index, 1);
  stopTaskMonitor(task.id);

  try {
    await fs.rm(task.workspacePath, {
      recursive: true,
      force: true
    });
  } catch (error) {
    res.status(500).json({ error: `删除工作目录失败：${error.message}` });
    return;
  }

  await saveTasks(tasks, {
    removedTaskIds: [task.id]
  });
  res.json({ ok: true });
});

app.get(/.*/, (req, res) => {
  if (req.path.startsWith("/api/")) {
    res.status(404).json({ error: "接口不存在。" });
    return;
  }
  res.sendFile(path.join(rootDir, "public", "index.html"));
});

async function startServer() {
  await ensureBaseStructure();
  await repairMissingTasksFromWorkspaces();
  await repairTaskSessionCounts();
  const tasks = await loadTasks();
  const activeCommands = await listActiveCodexCommands();
  await cleanupDeletedWorkspaceOrphanProcesses(tasks, activeCommands);
  await restoreMonitors();
  return app.listen(port, () => {
    console.log(`BLACK_STAR running at http://localhost:${port}`);
  });
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  app,
  startServer,
  buildLaunchScript,
  buildFirstBootstrapLine,
  buildSecondBootstrapLine,
  buildBootstrapLines,
  parseCodexSessionSnapshot,
  findLatestSessionFileForWorkspace,
  sendPromptToSession,
  terminateCodexProcessesForWorkspace
};
