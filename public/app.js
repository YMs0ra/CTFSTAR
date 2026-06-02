const state = {
  tasks: [],
  systemIssues: [],
  selectedTaskId: null,
  taskDetail: null,
  toastTimer: null,
  pollTimer: null,
  currentPollIntervalMs: 0,
  refreshRequestId: 0,
  promptDirty: false,
  promptTaskId: null,
  promptSaveTimer: null,
  promptSavePending: false,
  seenAlertIds: new Map(),
  sendPending: false,
  lastTaskListRenderKey: null,
  lastSelectedTaskSummaryKey: null,
  lastDetailFetchedAt: 0,
  lastTranscriptRenderKey: null,
  lastPromptRenderKey: null,
  lastAlertRenderKey: null,
  lastSystemIssuesRenderKey: null,
  transcriptPinnedToBottom: true,
  forceTranscriptScroll: false
};

const POLL_INTERVAL_MS_VISIBLE = 2000;
const POLL_INTERVAL_MS_HIDDEN = 6000;
const DETAIL_REFRESH_STALE_MS = 15000;

const taskList = document.querySelector("#taskList");
const taskTitle = document.querySelector("#taskTitle");
const taskPath = document.querySelector("#taskPath");
const memoryDirectory = document.querySelector("#memoryDirectory");
const sessionMeta = document.querySelector("#sessionMeta");
const contextMeta = document.querySelector("#contextMeta");
const systemIssues = document.querySelector("#systemIssues");
const inlineAlert = document.querySelector("#inlineAlert");
const transcriptHint = document.querySelector("#transcriptHint");
const transcriptList = document.querySelector("#transcriptList");
const chatInput = document.querySelector("#chatInput");
const chatState = document.querySelector("#chatState");
const sendMessageButton = document.querySelector("#sendMessageButton");
const promptEditor = document.querySelector("#promptEditor");
const savePromptsButton = document.querySelector("#savePromptsButton");
const promptChips = document.querySelector("#promptChips");
const alertList = document.querySelector("#alertList");
const launchButton = document.querySelector("#launchButton");
const autoModeButton = document.querySelector("#autoModeButton");
const restartSessionButton = document.querySelector("#restartSessionButton");
const stopSessionButton = document.querySelector("#stopSessionButton");
const deleteTaskButton = document.querySelector("#deleteTaskButton");
const newTaskButton = document.querySelector("#newTaskButton");
const taskModal = document.querySelector("#taskModal");
const taskForm = document.querySelector("#taskForm");
const cancelTaskButton = document.querySelector("#cancelTaskButton");
const taskNameInput = document.querySelector("#taskNameInput");
const toast = document.querySelector("#toast");

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: {
      "Content-Type": "application/json"
    },
    ...options
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || "请求失败。");
  }

  return payload;
}

async function persistPrompts(showFeedback = false) {
  if (!state.selectedTaskId) {
    return;
  }

  state.promptSavePending = true;
  renderTaskDetail();

  try {
    const { task } = await api(`/api/tasks/${state.selectedTaskId}/prompts`, {
      method: "POST",
      body: JSON.stringify({
        content: promptEditor.value
      })
    });

    state.promptDirty = false;
    state.taskDetail = task;
    if (showFeedback) {
      showToast("快捷语句已保存。");
    }
    renderTaskDetail();
  } finally {
    state.promptSavePending = false;
    renderTaskDetail();
  }
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("visible");
  window.clearTimeout(state.toastTimer);
  state.toastTimer = window.setTimeout(() => {
    toast.classList.remove("visible");
  }, 2400);
}

function openTaskModal() {
  taskModal.hidden = false;
  taskNameInput.focus();
}

function closeTaskModal() {
  taskModal.hidden = true;
}

function formatTime(value) {
  if (!value) {
    return "-";
  }

  return new Date(value).toLocaleString("zh-CN", {
    hour12: false
  });
}

function formatPercent(value) {
  if (!Number.isFinite(value) || value <= 0) {
    return "-";
  }

  return `${Math.round(value * 100)}%`;
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function statusPill(task) {
  const sessionState = task.currentSession?.state || "";
  if (task.status === "running" && sessionState === "blocked") {
    return `<span class="status-pill blocked">running · blocked</span>`;
  }

  if (task.status === "running" && sessionState === "launching") {
    return `<span class="status-pill running">running · launching</span>`;
  }

  const running = task.status === "running" ? "running" : "";
  return `<span class="status-pill ${running}">${task.status}</span>`;
}

function buildTaskListRenderKey(tasks) {
  return JSON.stringify({
    selectedTaskId: state.selectedTaskId,
    tasks: tasks.map((task) => ({
      id: task.id,
      name: task.name,
      url: task.url,
      status: task.status,
      workspacePath: task.workspacePath,
      activeSessionCount: task.activeSessionCount,
      sessionId: task.currentSession?.sessionId || null
    }))
  });
}

function buildTaskSummaryKey(task) {
  return JSON.stringify({
    id: task.id,
    status: task.status,
    updatedAt: task.updatedAt,
    autoModeEnabled: task.autoModeEnabled,
    sessionCount: task.sessionCount,
    workspacePath: task.workspacePath,
    currentSession: task.currentSession
      ? {
          sessionId: task.currentSession.sessionId,
          state: task.currentSession.state,
          secondPromptState: task.currentSession.secondPromptState
        }
      : null,
    latestAlert: task.latestAlert?.id || null,
    latestHistoricalAlert: task.latestHistoricalAlert?.id || null
  });
}

function renderTaskList() {
  const renderKey = buildTaskListRenderKey(state.tasks);
  if (state.lastTaskListRenderKey === renderKey) {
    return;
  }

  if (!state.tasks.length) {
    taskList.innerHTML = `<div class="empty-state">先建一个任务工作目录。</div>`;
    state.lastTaskListRenderKey = renderKey;
    return;
  }

  taskList.innerHTML = state.tasks
    .map((task) => {
      const active = task.id === state.selectedTaskId ? "active" : "";
      return `
        <button class="task-card ${active}" type="button" data-task-id="${task.id}">
          <div>
            <p class="task-title">${task.name}</p>
            <p class="task-url">${task.url || "URL 待补充"}</p>
          </div>
          <div class="task-badges">
            ${statusPill(task)}
            <span class="task-meta">${task.activeSessionCount ?? (task.status === "running" ? 1 : 0)} session${task.currentSession?.state ? ` · ${task.currentSession.state}` : ""}</span>
          </div>
          <p class="task-meta">${task.workspacePath}</p>
        </button>
      `;
    })
    .join("");
  state.lastTaskListRenderKey = renderKey;
}

function renderAlerts(alerts) {
  alertList.innerHTML = alerts.length
    ? alerts
        .map(
          (alert) => `
            <div class="alert-item ${alert.level === "error" ? "error" : ""}">
              <span class="alert-kind">${alert.kind}</span>
              <p>${escapeHtml(alert.message)}</p>
              <div class="alert-time">${formatTime(alert.at)}</div>
            </div>
          `
        )
        .join("")
    : `<div class="empty-state">还没有提示。</div>`;
}

function renderSystemIssues() {
  const issues = state.systemIssues || [];
  const renderKey = JSON.stringify(issues.map((issue) => ({
    id: issue.id,
    title: issue.title,
    message: issue.message
  })));

  if (state.lastSystemIssuesRenderKey === renderKey) {
    return;
  }

  if (!issues.length) {
    systemIssues.hidden = true;
    systemIssues.innerHTML = "";
    state.lastSystemIssuesRenderKey = renderKey;
    return;
  }

  systemIssues.hidden = false;
  systemIssues.innerHTML = issues
    .map(
      (issue) => `
        <div class="system-issue">
          <p class="system-issue-title">${escapeHtml(issue.title || "系统异常")}</p>
          <p class="system-issue-text">${escapeHtml(issue.message || "")}</p>
        </div>
      `
    )
    .join("");
  state.lastSystemIssuesRenderKey = renderKey;
}

function renderTranscript(transcript) {
  transcriptList.innerHTML = transcript.length
    ? transcript
        .map(
          (item) => `
            <div class="transcript-item ${item.role}">
              <span class="transcript-role">${item.role}</span>
              <p class="transcript-text">${escapeHtml(item.text)}</p>
              <div class="transcript-time">${formatTime(item.at)}</div>
            </div>
          `
        )
        .join("")
    : `<div class="empty-state">当前还没有可展示的 Codex / User 转录。</div>`;
}

function isTranscriptNearBottom() {
  const threshold = 48;
  const distance = transcriptList.scrollHeight - transcriptList.scrollTop - transcriptList.clientHeight;
  return distance <= threshold;
}

function scheduleTranscriptScrollToEnd() {
  window.requestAnimationFrame(() => {
    transcriptList.scrollTop = transcriptList.scrollHeight;
    state.transcriptPinnedToBottom = true;
    state.forceTranscriptScroll = false;
  });
}

async function sendMessage(text, clearInput = false) {
  if (!state.selectedTaskId) {
    showToast("先选择一个任务。");
    return;
  }

  const message = String(text || "").trim();
  if (!message) {
    showToast("消息不能为空。");
    return;
  }

  if (!state.taskDetail || state.taskDetail.status !== "running") {
    showToast("先启动当前任务的 Codex。");
    return;
  }

  if (state.taskDetail.currentSession?.state === "blocked") {
    showToast("当前 legacy 会话已无法 resume，请重开会话。");
    return;
  }

  state.sendPending = true;
  state.forceTranscriptScroll = true;
  if (state.taskDetail) {
    state.taskDetail = {
      ...state.taskDetail,
      transcript: [
        ...(state.taskDetail.transcript || []),
        {
          id: `local-user-${Date.now()}`,
          role: "user",
          text: message,
          at: new Date().toISOString()
        }
      ]
    };
  }
  renderTaskDetail();

  try {
    const result = await api(`/api/tasks/${state.selectedTaskId}/messages`, {
      method: "POST",
      body: JSON.stringify({
        text: message
      })
    });

    if (result.assistantText && state.taskDetail) {
      state.taskDetail = {
        ...state.taskDetail,
        transcript: [
          ...(state.taskDetail.transcript || []),
          {
            id: `local-assistant-${Date.now()}`,
            role: "assistant",
            text: result.assistantText,
            at: new Date().toISOString()
          }
        ]
      };
    }

    if (clearInput) {
      chatInput.value = "";
    }

    showToast("已发送。");
    renderTaskDetail();
    await refreshTaskState(true, { forceDetail: true });
  } catch (error) {
    showToast(error.message);
    await refreshTaskState(true, { forceDetail: true });
  } finally {
    state.sendPending = false;
    renderTaskDetail();
  }
}

function renderPromptChips(prompts, disabled = false) {
  promptChips.innerHTML = prompts.length
    ? prompts
        .map(
          (prompt, index) => `
            <div class="prompt-row">
              <button class="chip-button prompt-send" type="button" data-prompt="${encodeURIComponent(prompt)}" ${disabled ? "disabled" : ""}>${escapeHtml(prompt)}</button>
              <button class="ghost-button prompt-delete" type="button" data-delete-index="${index}" ${disabled ? "disabled" : ""}>删除</button>
            </div>
          `
        )
        .join("")
    : `<div class="empty-state">还没有自定义快捷语句。</div>`;

  for (const button of promptChips.querySelectorAll("[data-prompt]")) {
    button.addEventListener("click", async () => {
      const prompt = decodeURIComponent(button.dataset.prompt);
      await sendMessage(prompt, false);
    });
  }

  for (const button of promptChips.querySelectorAll("[data-delete-index]")) {
    button.addEventListener("click", async () => {
      if (!state.taskDetail) {
        return;
      }

      const index = Number(button.dataset.deleteIndex);
      const nextPrompts = (state.taskDetail.quickPrompts || []).filter((_, currentIndex) => currentIndex !== index);
      promptEditor.value = nextPrompts.join("\n");
      state.promptDirty = true;
      await persistPrompts(true);
      await refreshTaskState(true, { forceDetail: true });
    });
  }
}

function maybeToastLatestAlert(detail) {
  const latest = detail?.currentAlert || null;
  if (!latest) {
    return;
  }

  const seen = state.seenAlertIds.get(detail.id);

  if (seen === undefined) {
    state.seenAlertIds.set(detail.id, latest.id);
    return;
  }

  if (seen !== latest.id) {
    state.seenAlertIds.set(detail.id, latest.id);
    showToast(latest.message);
  }
}

function applyLocalTaskRemoval(taskId) {
  state.tasks = state.tasks.filter((task) => task.id !== taskId);

  if (state.selectedTaskId === taskId) {
    state.selectedTaskId = null;
  }

  if (state.taskDetail?.id === taskId) {
    state.taskDetail = null;
  }

  if (state.promptTaskId === taskId) {
    state.promptTaskId = null;
  }

  state.seenAlertIds.delete(taskId);
  state.lastSelectedTaskSummaryKey = null;
  state.lastDetailFetchedAt = 0;
}

function renderTaskDetail() {
  const detail = state.taskDetail;
  const hasTask = Boolean(detail);
  const isBlocked = hasTask && detail.currentSession?.state === "blocked";
  const canTalk = hasTask && detail.status === "running" && !isBlocked;
  const canStopSession = hasTask && detail.status === "running";

  launchButton.disabled = !hasTask;
  autoModeButton.disabled = !hasTask;
  restartSessionButton.disabled = !hasTask;
  stopSessionButton.disabled = !canStopSession;
  deleteTaskButton.disabled = !hasTask;
  savePromptsButton.disabled = !hasTask;
  promptEditor.disabled = !hasTask;
  chatInput.disabled = !canTalk || state.sendPending;
  sendMessageButton.disabled = !canTalk || state.sendPending;

  if (!detail) {
    taskTitle.textContent = "选择一个任务";
    taskPath.textContent = "左侧创建任务后开始。";
    memoryDirectory.textContent = "-";
    sessionMeta.textContent = "-";
    contextMeta.textContent = "-";
    autoModeButton.textContent = "自动模式：关";
    transcriptHint.textContent = "当前任务会话转录";
    transcriptList.innerHTML = `<div class="empty-state">当前还没有可展示的 Codex / User 转录。</div>`;
    alertList.innerHTML = "";
    promptChips.innerHTML = "";
    inlineAlert.hidden = true;
    renderSystemIssues();
    chatState.textContent = "前端直接对话";
    if (!state.promptDirty) {
      promptEditor.value = "";
    }
    if (!state.sendPending) {
      chatInput.value = "";
    }
    state.lastTaskListRenderKey = null;
    state.lastSelectedTaskSummaryKey = null;
    state.lastDetailFetchedAt = 0;
    state.lastTranscriptRenderKey = null;
    state.lastPromptRenderKey = null;
    state.lastAlertRenderKey = null;
    state.transcriptPinnedToBottom = true;
    state.forceTranscriptScroll = false;
    return;
  }

  taskTitle.textContent = detail.name;
  taskPath.textContent = `${detail.workspacePath} · ${detail.status}${isBlocked ? " / blocked" : ""}`;
  memoryDirectory.textContent = detail.memoryDirectory;
  autoModeButton.textContent = `自动模式：${detail.autoModeEnabled ? "开" : "关"}`;

  if (!state.promptDirty || state.promptTaskId !== detail.id) {
    promptEditor.value = detail.quickPrompts.join("\n");
    state.promptDirty = false;
    state.promptTaskId = detail.id;
  }

  const liveSession = detail.liveSession;
  sessionMeta.textContent = liveSession?.sessionId
    ? `${liveSession.state} · ${liveSession.mode} · ${liveSession.sessionId}`
    : detail.status === "running"
      ? "等待 Codex 会话接入"
      : "-";

  contextMeta.textContent = liveSession?.contextWindow
    ? `${formatPercent(liveSession.cumulativeRatio)} · ${liveSession.totalTokens}/${liveSession.contextWindow}`
    : "-";

  transcriptHint.textContent = liveSession?.sessionFile
    ? liveSession.sessionFile
    : "当前任务会话转录";

  chatState.textContent = state.sendPending
    ? "发送中..."
    : isBlocked
      ? "当前 legacy 会话已无法 resume，请重开会话"
    : canTalk
      ? "前端直接对话"
      : "先启动当前任务的 Codex";

  const transcript = detail.transcript || [];
  const lastTranscriptItem = transcript.at(-1);
  const transcriptRenderKey = [
    detail.id,
    transcript.length,
    lastTranscriptItem?.id || "",
    lastTranscriptItem?.at || ""
  ].join(":");

  if (state.lastTranscriptRenderKey !== transcriptRenderKey) {
    renderTranscript(transcript);
    if (
      state.forceTranscriptScroll ||
      state.transcriptPinnedToBottom ||
      state.lastTranscriptRenderKey === null
    ) {
      scheduleTranscriptScrollToEnd();
    }
    state.lastTranscriptRenderKey = transcriptRenderKey;
  }

  const prompts = detail.quickPrompts || [];
  const promptRenderKey = `${detail.id}:${JSON.stringify(prompts)}`;
  if (state.lastPromptRenderKey !== promptRenderKey) {
    renderPromptChips(prompts, isBlocked || detail.status !== "running");
    state.lastPromptRenderKey = promptRenderKey;
  }

  const alerts = detail.alerts || [];
  const alertRenderKey = `${detail.id}:${alerts.map((alert) => alert.id).join(",")}`;
  if (state.lastAlertRenderKey !== alertRenderKey) {
    renderAlerts(alerts);
    state.lastAlertRenderKey = alertRenderKey;
  }

  const latestAlert = detail.currentAlert || null;
  if (latestAlert) {
    inlineAlert.hidden = false;
    inlineAlert.textContent = latestAlert.message;
    inlineAlert.className = `inline-alert ${latestAlert.level === "error" ? "error" : ""}`;
  } else {
    inlineAlert.hidden = true;
  }

  renderSystemIssues();
}

function shouldRefreshSelectedTaskDetail(taskSummary, forceDetail = false) {
  if (!taskSummary) {
    return false;
  }

  if (forceDetail || !state.taskDetail || state.taskDetail.id !== taskSummary.id) {
    return true;
  }

  const summaryKey = buildTaskSummaryKey(taskSummary);
  if (state.lastSelectedTaskSummaryKey !== summaryKey) {
    return true;
  }

  return Date.now() - state.lastDetailFetchedAt >= DETAIL_REFRESH_STALE_MS;
}

async function refreshTaskState(preserveSelection = true, options = {}) {
  // Ignore older poll/manual refresh responses that arrive after a newer one.
  const requestId = ++state.refreshRequestId;
  const { tasks, systemIssues: nextSystemIssues = [] } = await api("/api/tasks");

  if (requestId !== state.refreshRequestId) {
    return;
  }

  state.tasks = tasks;
  state.systemIssues = nextSystemIssues;

  if (!preserveSelection || !tasks.some((task) => task.id === state.selectedTaskId)) {
    state.selectedTaskId = tasks[0]?.id || null;
  }

  renderTaskList();
  renderSystemIssues();

  const selectedTaskId = state.selectedTaskId;
  const selectedTaskSummary = tasks.find((task) => task.id === selectedTaskId) || null;

  if (!selectedTaskId) {
    state.taskDetail = null;
    renderTaskDetail();
    return;
  }

  if (!shouldRefreshSelectedTaskDetail(selectedTaskSummary, options.forceDetail)) {
    return;
  }

  try {
    const { task } = await api(`/api/tasks/${selectedTaskId}`);

    if (requestId !== state.refreshRequestId || state.selectedTaskId !== selectedTaskId) {
      return;
    }

    state.taskDetail = task;
    state.lastSelectedTaskSummaryKey = selectedTaskSummary ? buildTaskSummaryKey(selectedTaskSummary) : null;
    state.lastDetailFetchedAt = Date.now();
    maybeToastLatestAlert(task);
    renderTaskList();
    renderTaskDetail();
  } catch (error) {
    if (requestId !== state.refreshRequestId || state.selectedTaskId !== selectedTaskId) {
      return;
    }

    if (error.message === "任务不存在。") {
      applyLocalTaskRemoval(selectedTaskId);
      renderTaskList();
      renderTaskDetail();

      if (state.tasks.length) {
        await refreshTaskState(false);
      }

      return;
    }

    throw error;
  }
}

function startPolling() {
  if (state.pollTimer) {
    window.clearInterval(state.pollTimer);
  }

  state.currentPollIntervalMs = document.hidden
    ? POLL_INTERVAL_MS_HIDDEN
    : POLL_INTERVAL_MS_VISIBLE;

  state.pollTimer = window.setInterval(() => {
    refreshTaskState(true).catch((error) => {
      showToast(error.message);
    });
  }, state.currentPollIntervalMs);
}

taskList.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-task-id]");
  if (!button) {
    return;
  }

  if (state.promptDirty) {
    await persistPrompts(false);
  }

  state.selectedTaskId = button.dataset.taskId;
  state.promptDirty = false;
  await refreshTaskState(true, { forceDetail: true });
});

launchButton.addEventListener("click", async () => {
  if (!state.selectedTaskId) {
    return;
  }

  const { commandPath } = await api(`/api/tasks/${state.selectedTaskId}/launch`, {
    method: "POST",
    body: JSON.stringify({
      url: state.taskDetail?.url || ""
    })
  });

  showToast(`已生成并打开启动脚本：${commandPath}`);
  await refreshTaskState(true, { forceDetail: true });
});

autoModeButton.addEventListener("click", async () => {
  if (!state.selectedTaskId || !state.taskDetail) {
    return;
  }

  const nextEnabled = !state.taskDetail.autoModeEnabled;
  const { task } = await api(`/api/tasks/${state.selectedTaskId}/auto-mode`, {
    method: "POST",
    body: JSON.stringify({
      enabled: nextEnabled
    })
  });

  state.taskDetail = task;
  showToast(`自动模式已${nextEnabled ? "开启" : "关闭"}。`);
  renderTaskDetail();
  await refreshTaskState(true, { forceDetail: true });
});

restartSessionButton.addEventListener("click", async () => {
  if (!state.selectedTaskId) {
    return;
  }

  const confirmed = window.confirm("终止当前任务会话并新开一个 Codex 会话？");
  if (!confirmed) {
    return;
  }

  const { commandPath } = await api(`/api/tasks/${state.selectedTaskId}/restart-session`, {
    method: "POST"
  });

  showToast(`已终止旧会话并拉起新会话：${commandPath}`);
  await refreshTaskState(true, { forceDetail: true });
});

stopSessionButton.addEventListener("click", async () => {
  if (!state.selectedTaskId || !state.taskDetail || state.taskDetail.status !== "running") {
    return;
  }

  const confirmed = window.confirm("强制停止当前任务的 Codex 会话？这不会删除任务目录。");
  if (!confirmed) {
    return;
  }

  const result = await api(`/api/tasks/${state.selectedTaskId}/stop-session`, {
    method: "POST"
  });

  state.taskDetail = result.task;
  showToast(
    result.terminatedCount
      ? `已强制停止当前 Codex。终止进程数：${result.terminatedCount}`
      : "当前没有运行中的 Codex，已同步为空闲状态。"
  );
  renderTaskDetail();
  await refreshTaskState(true, { forceDetail: true });
});

deleteTaskButton.addEventListener("click", async () => {
  if (!state.selectedTaskId || !state.taskDetail) {
    return;
  }

  const taskIdToDelete = state.selectedTaskId;
  const confirmed = window.confirm(`删除任务 ${state.taskDetail.name}，并连带删除工作目录？`);
  if (!confirmed) {
    return;
  }

  await api(`/api/tasks/${taskIdToDelete}`, {
    method: "DELETE"
  });

  state.promptDirty = false;
  applyLocalTaskRemoval(taskIdToDelete);
  renderTaskList();
  renderTaskDetail();
  showToast("任务和工作目录已删除。");
  await refreshTaskState(false);
});

transcriptList.addEventListener("scroll", () => {
  state.transcriptPinnedToBottom = isTranscriptNearBottom();
});

chatInput.addEventListener("keydown", async (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    await sendMessage(chatInput.value, true);
  }
});

sendMessageButton.addEventListener("click", async () => {
  await sendMessage(chatInput.value, true);
});

promptEditor.addEventListener("input", () => {
  state.promptDirty = true;
  window.clearTimeout(state.promptSaveTimer);
  state.promptSaveTimer = window.setTimeout(() => {
    persistPrompts(false).catch((error) => {
      showToast(error.message);
    });
  }, 700);
});

savePromptsButton.addEventListener("click", async () => {
  await persistPrompts(true);
});

promptEditor.addEventListener("blur", () => {
  if (!state.promptDirty) {
    return;
  }

  window.clearTimeout(state.promptSaveTimer);
  persistPrompts(false).catch((error) => {
    showToast(error.message);
  });
});

newTaskButton.addEventListener("click", () => {
  openTaskModal();
});

cancelTaskButton.addEventListener("click", () => {
  closeTaskModal();
});

taskModal.addEventListener("click", (event) => {
  if (event.target === taskModal) {
    closeTaskModal();
  }
});

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !taskModal.hidden) {
    closeTaskModal();
  }
});

taskForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = new FormData(taskForm);

  const { task } = await api("/api/tasks", {
    method: "POST",
    body: JSON.stringify({
      name: String(formData.get("name") || ""),
      url: String(formData.get("url") || "")
    })
  });

  taskForm.reset();
  closeTaskModal();
  state.selectedTaskId = task.id;
  state.promptDirty = false;
  showToast("任务工作目录已创建。");
  await refreshTaskState(true, { forceDetail: true });
});

document.addEventListener("visibilitychange", () => {
  const nextIntervalMs = document.hidden
    ? POLL_INTERVAL_MS_HIDDEN
    : POLL_INTERVAL_MS_VISIBLE;

  if (state.currentPollIntervalMs !== nextIntervalMs) {
    startPolling();
  }
});

refreshTaskState(false)
  .then(() => {
    startPolling();
  })
  .catch((error) => {
    showToast(error.message);
  });
