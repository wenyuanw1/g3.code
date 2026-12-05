const TERMINAL = new Set(["approved", "failed", "cancelled"]);
const PHASES = ["planning", "building", "reviewing", "approved"];

const els = {
  healthDot: document.querySelector("#health-dot"),
  healthText: document.querySelector("#health-text"),
  version: document.querySelector("#version"),
  configLine: document.querySelector("#config-line"),
  jobCount: document.querySelector("#job-count"),
  jobList: document.querySelector("#job-list"),
  newJob: document.querySelector("#new-job"),
  emptyNew: document.querySelector("#empty-new"),
  empty: document.querySelector("#empty"),
  composer: document.querySelector("#composer"),
  composerClose: document.querySelector("#composer-close"),
  form: document.querySelector("#job-form"),
  goal: document.querySelector("#goal"),
  workspace: document.querySelector("#workspace"),
  rounds: document.querySelector("#rounds"),
  mock: document.querySelector("#mock"),
  formError: document.querySelector("#form-error"),
  submit: document.querySelector("#submit-job"),
  detail: document.querySelector("#detail"),
  blank: document.querySelector("#blank"),
  jobStatus: document.querySelector("#job-status"),
  jobGoal: document.querySelector("#job-goal"),
  jobMeta: document.querySelector("#job-meta"),
  phaseStrip: document.querySelector("#phase-strip"),
  planBox: document.querySelector("#plan-box"),
  jobPlan: document.querySelector("#job-plan"),
  liveState: document.querySelector("#live-state"),
  autoscroll: document.querySelector("#autoscroll"),
  timeline: document.querySelector("#timeline"),
  cancelJob: document.querySelector("#cancel-job"),
  toast: document.querySelector("#toast"),
  content: document.querySelector(".content"),
};

const state = {
  jobs: [],
  selectedId: null,
  source: null,
  job: null,
  turns: new Map(),
  finalized: false,
  toastTimer: null,
};

async function boot() {
  bindEvents();

  try {
    await Promise.all([loadConfig(), loadJobs()]);
  } catch (error) {
    toast(error.message, true);
  }

  await checkHealth();
  setInterval(() => void checkHealth(), 15_000);
  setInterval(() => void loadJobs().catch(() => {}), 8_000);
}

function bindEvents() {
  els.newJob.addEventListener("click", showComposer);
  els.emptyNew.addEventListener("click", showComposer);
  els.composerClose.addEventListener("click", hideComposer);
  els.form.addEventListener("submit", submitJob);
  els.autoscroll.addEventListener("change", () => {
    if (els.autoscroll.checked) scrollToEnd();
  });
  els.cancelJob.addEventListener("click", cancelJob);
  els.jobList.addEventListener("click", (event) => {
    const button = event.target.closest(".job-item");
    if (!button) return;
    void selectJob(button.dataset.id);
  });
  els.goal.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      els.form.requestSubmit();
    }
  });
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

async function checkHealth() {
  try {
    const health = await api("/api/health");
    els.healthDot.classList.add("online");
    els.healthDot.classList.remove("offline");
    els.healthText.textContent =
      health.jobs.active > 0
        ? `${health.jobs.active} active · ${health.jobs.pending} queued`
        : "ready";
  } catch {
    els.healthDot.classList.remove("online");
    els.healthDot.classList.add("offline");
    els.healthText.textContent = "server offline";
  }
}

async function loadConfig() {
  const data = await api("/api/config");
  const config = data.config;
  els.version.textContent = `v${data.version}`;
  els.configLine.textContent = `${config.roles.builder.backend} builder · ${config.roles.reviewers.length} reviewer(s) · ${config.dataDir}`;
  els.configLine.title = `roots: ${config.workspaceRoots.join(", ")}`;
  els.workspace.placeholder = `. (server: ${config.cwd})`;
}

async function loadJobs() {
  const { jobs } = await api("/api/jobs");
  state.jobs = jobs;
  renderJobList();
}

function renderJobList() {
  els.jobCount.textContent = String(state.jobs.length);
  els.jobList.replaceChildren();

  if (state.jobs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "timeline-empty";
    empty.textContent = "No jobs yet.";
    els.jobList.append(empty);
    return;
  }

  for (const job of state.jobs) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `job-item${job.id === state.selectedId ? " active" : ""}`;
    button.dataset.id = job.id;

    const dot = document.createElement("span");
    dot.className = "status-dot";
    dot.dataset.status = job.status;

    const body = document.createElement("span");
    const goal = document.createElement("span");
    goal.className = "goal";
    goal.textContent = job.goal;

    const sub = document.createElement("span");
    sub.className = "sub";
    const status = document.createElement("span");
    status.className = "job-status-text";
    status.dataset.status = job.status;
    status.textContent = job.status;
    const rounds = document.createElement("span");
    rounds.textContent = `r${job.rounds}/${job.maxReviewRounds} · ${formatClock(job.updatedAt)}`;
    sub.append(status, rounds);

    body.append(goal, sub);
    button.append(dot, body);
    els.jobList.append(button);
  }
}

async function selectJob(id) {
  if (!id) return;
  if (state.selectedId === id && state.source) {
    showDetail();
    return;
  }

  closeStream();
  state.selectedId = id;
  state.finalized = false;
  state.job = null;
  state.turns.clear();
  els.timeline.replaceChildren();
  renderJobList();
  showDetail();
  els.planBox.classList.add("hidden");
  els.planBox.open = false;
  els.content.scrollTop = 0;
  setLive(false);

  try {
    const { job } = await api(`/api/jobs/${encodeURIComponent(id)}`);
    applyJob(job);
    openStream(id);
  } catch (error) {
    toast(error.message, true);
  }
}

function applyJob(job) {
  state.job = job;
  els.jobGoal.textContent = job.goal;
  setBadge(job.status);
  renderMeta(job);
  renderPhaseStrip(job);
  els.cancelJob.classList.toggle("hidden", TERMINAL.has(job.status));

  if (job.plan) {
    els.planBox.classList.remove("hidden");
    els.jobPlan.textContent = job.plan;
  }
}

function renderMeta(job) {
  els.jobMeta.replaceChildren();
  addMeta("id", job.id);
  addMeta("workspace", job.workspace);
  addMeta("round", `${job.rounds}/${job.maxReviewRounds}`);
  addMeta("updated", formatClock(job.updatedAt));
}

function addMeta(label, value) {
  const span = document.createElement("span");
  const bold = document.createElement("b");
  bold.textContent = `${label} `;
  span.append(bold, document.createTextNode(value));
  els.jobMeta.append(span);
}

function setBadge(status) {
  els.jobStatus.textContent = status;
  els.jobStatus.dataset.status = status;
}

function renderPhaseStrip(job) {
  els.phaseStrip.replaceChildren();
  const status = job.status;

  let activeIndex = -1;
  if (status === "planning") activeIndex = 0;
  else if (status === "building" || status === "revising") activeIndex = 1;
  else if (status === "reviewing") activeIndex = 2;
  else if (status === "approved") activeIndex = 3;

  PHASES.forEach((phase, index) => {
    const span = document.createElement("span");
    span.className = "phase";
    if (activeIndex >= 0 && index < activeIndex) span.classList.add("done");
    if (activeIndex === index) span.classList.add("active");
    span.textContent = phase;
    els.phaseStrip.append(span);
  });

  if (status === "failed" || status === "cancelled") {
    const fail = document.createElement("span");
    fail.className = "phase fail";
    fail.textContent = status;
    els.phaseStrip.append(fail);
  }

  const round = document.createElement("span");
  round.className = "phase-round";
  round.textContent = `round ${job.rounds}/${job.maxReviewRounds}`;
  els.phaseStrip.append(round);
}

function openStream(id) {
  closeStream();
  const source = new EventSource(`/api/jobs/${encodeURIComponent(id)}/events`);
  state.source = source;

  source.onopen = () => setLive(true);
  source.onmessage = (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (payload.jobId !== state.selectedId) return;
    handleEvent(payload);
  };
  source.onerror = () => {
    if (!state.finalized) setLive(false);
  };
}

function closeStream() {
  if (state.source) {
    state.source.close();
    state.source = null;
  }
}

function setLive(live) {
  els.liveState.textContent = live ? "live" : "offline";
  els.liveState.classList.toggle("off", !live);
}

function handleEvent(event) {
  setLive(true);

  switch (event.type) {
    case "job.phase": {
      const from = event.data.from ?? "queued";
      const to = event.data.to ?? "unknown";
      addPhase(`${from} → ${to}`);
      if (state.job) {
        state.job.status = to;
        setBadge(to);
        renderPhaseStrip(state.job);
        els.cancelJob.classList.toggle("hidden", TERMINAL.has(to));
        updateListStatus(to);
      }
      break;
    }
    case "job.plan": {
      if (typeof event.data.plan === "string") {
        state.job.plan = event.data.plan;
        els.planBox.classList.remove("hidden");
        els.jobPlan.textContent = event.data.plan;
      }
      break;
    }
    case "agent.started": {
      createTurn(event);
      break;
    }
    case "agent.output": {
      const turn = getTurn(event);
      if (typeof event.data.text === "string") {
        turn.output.textContent += event.data.text;
        turn.updated = true;
      }
      break;
    }
    case "agent.tool": {
      const turn = getTurn(event);
      const line = document.createElement("div");
      line.className = "tool-line";
      const tool = String(event.data.title || event.data.tool || "tool");
      const status = event.data.status ? ` · ${String(event.data.status)}` : "";
      line.textContent = `${tool}${status}`;
      turn.body.append(line);
      break;
    }
    case "agent.log": {
      const turn = getTurn(event);
      const line = document.createElement("div");
      line.className = "log-line";
      line.textContent = String(event.data.text ?? "");
      turn.body.append(line);
      break;
    }
    case "agent.finished": {
      finishTurn(event);
      break;
    }
    case "review.verdict": {
      renderReview(event);
      break;
    }
    case "job.diff": {
      renderDiff(event);
      break;
    }
    case "job.completed": {
      finalizeJob("approved", String(event.data.summary ?? "Approved"), event.data.summary);
      break;
    }
    case "job.failed": {
      finalizeJob("failed", String(event.data.error ?? "Job failed"), event.data.error);
      break;
    }
    case "job.cancelled": {
      finalizeJob("cancelled", String(event.data.reason ?? "Cancelled"), event.data.reason);
      break;
    }
    default:
      break;
  }

  if (els.autoscroll.checked) scrollToEnd();
}

function createTurn(event) {
  const role = event.role ?? "agent";
  const round = event.round ?? 0;
  const label = String(event.data.label ?? role);
  const key = `${role}|${round}|${label}`;

  const card = document.createElement("article");
  card.className = "card turn";
  card.dataset.role = role;

  const head = document.createElement("div");
  head.className = "turn-head";
  const badge = document.createElement("span");
  badge.className = "role-badge";
  badge.textContent = role;
  const title = document.createElement("span");
  title.className = "turn-label";
  title.textContent = label;
  const meta = document.createElement("span");
  meta.className = "turn-meta";
  const roundLabel = document.createElement("span");
  roundLabel.textContent = `r${round}`;
  const spinner = document.createElement("span");
  spinner.className = "spinner";
  meta.append(roundLabel, spinner);
  head.append(badge, title, meta);

  const body = document.createElement("div");
  body.className = "turn-body";
  const output = document.createElement("pre");
  output.className = "turn-output";
  body.append(output);

  card.append(head, body);
  els.timeline.append(card);

  const turn = { card, body, output, meta, spinner, label, role, round, updated: false };
  state.turns.set(key, turn);
  return turn;
}

function getTurn(event) {
  const role = event.role ?? "agent";
  const round = event.round ?? 0;
  const label = String(event.data.label ?? role);
  const key = `${role}|${round}|${label}`;
  return state.turns.get(key) ?? createTurn(event);
}

function finishTurn(event) {
  const turn = getTurn(event);
  const ok = Boolean(event.data.ok);
  turn.spinner.classList.add(ok ? "done" : "fail");
  const duration = Number(event.data.durationMs);
  const note = document.createElement("span");
  note.textContent = ok
    ? `${Number.isFinite(duration) ? `${Math.round(duration / 100) / 10}s` : "done"}`
    : "failed";
  turn.meta.append(note);
  if (!ok && event.data.error) {
    const line = document.createElement("div");
    line.className = "log-line";
    line.textContent = String(event.data.error);
    turn.body.append(line);
  }
}

function renderReview(event) {
  const decision = event.data.decision === "approve" ? "approve" : "revise";
  const card = document.createElement("article");
  card.className = `card review ${decision}`;

  const head = document.createElement("div");
  head.className = "review-head";
  const badge = document.createElement("span");
  badge.className = "decision";
  badge.textContent = decision === "approve" ? "approved" : "changes requested";
  const title = document.createElement("span");
  title.className = "review-title";
  title.textContent = `${String(event.data.label ?? "reviewer")} · round ${event.round ?? 0}`;
  head.append(badge, title);

  const summary = document.createElement("p");
  summary.className = "review-summary";
  summary.textContent = String(event.data.summary ?? "");

  card.append(head, summary);

  if (Array.isArray(event.data.issues) && event.data.issues.length > 0) {
    const list = document.createElement("ul");
    for (const issue of event.data.issues) {
      const item = document.createElement("li");
      item.textContent = String(issue);
      list.append(item);
    }
    card.append(list);
  }

  els.timeline.append(card);
}

function renderDiff(event) {
  const details = document.createElement("details");
  details.className = "diff";
  const summary = document.createElement("summary");
  summary.textContent = `workspace diff · round ${event.round ?? 0}`;
  const pre = document.createElement("pre");
  const pieces = [];
  if (event.data.diffStat) pieces.push(String(event.data.diffStat).trimEnd());
  if (event.data.status) pieces.push(String(event.data.status).trimEnd());
  if (event.data.summary) pieces.push(String(event.data.summary));
  pre.textContent = pieces.join("\n\n");
  details.append(summary, pre);
  els.timeline.append(details);
}

function addPhase(text) {
  const wrap = document.createElement("div");
  wrap.className = "phase-card";
  const pill = document.createElement("span");
  pill.textContent = text;
  wrap.append(pill);
  els.timeline.append(wrap);
}

function finalizeJob(status, message, detail) {
  if (state.finalized) return;
  state.finalized = true;
  closeStream();
  setLive(false);

  state.job.status = status;
  setBadge(status);
  renderPhaseStrip(state.job);
  els.cancelJob.classList.add("hidden");
  updateListStatus(status);

  const card = document.createElement("article");
  card.className = `card final ${status}`;
  const title = document.createElement("h3");
  const dot = document.createElement("span");
  dot.className = "spinner";
  dot.classList.add(status === "approved" ? "done" : "fail");
  const text = document.createElement("span");
  text.textContent =
    status === "approved" ? "Job approved" : status === "failed" ? "Job failed" : "Job cancelled";
  title.append(dot, text);
  const body = document.createElement("p");
  body.textContent = message || String(detail || "");
  card.append(title, body);
  els.timeline.append(card);

  void refreshJob();
  void loadJobs().catch(() => {});
}

async function refreshJob() {
  if (!state.selectedId) return;
  try {
    const { job } = await api(`/api/jobs/${encodeURIComponent(state.selectedId)}`);
    if (job.id !== state.selectedId) return;
    const plan = job.plan;
    const status = job.status;
    state.job = job;
    setBadge(status);
    renderMeta(job);
    renderPhaseStrip(job);
    if (plan) {
      els.planBox.classList.remove("hidden");
      els.jobPlan.textContent = plan;
    }
  } catch {
    // The transcript already has the terminal event; refreshing is best effort.
  }
}

function updateListStatus(status) {
  const job = state.jobs.find((item) => item.id === state.selectedId);
  if (job) job.status = status;
  renderJobList();
}

function showComposer() {
  closeStream();
  setLive(false);
  state.selectedId = null;
  state.job = null;
  state.finalized = false;
  renderJobList();
  els.empty.classList.add("hidden");
  els.detail.classList.add("hidden");
  els.blank.classList.add("hidden");
  els.composer.classList.remove("hidden");
  els.formError.textContent = "";
  els.goal.focus();
}

function hideComposer() {
  els.composer.classList.add("hidden");
  if (state.selectedId) showDetail();
  else showEmpty();
}

function showDetail() {
  els.empty.classList.add("hidden");
  els.blank.classList.add("hidden");
  els.composer.classList.add("hidden");
  els.detail.classList.remove("hidden");
}

function showEmpty() {
  els.composer.classList.add("hidden");
  els.detail.classList.add("hidden");
  els.blank.classList.add("hidden");
  els.empty.classList.remove("hidden");
}

async function submitJob(event) {
  event.preventDefault();
  if (els.submit.disabled) return;

  const goal = els.goal.value.trim();
  if (!goal) {
    els.formError.textContent = "A goal is required.";
    return;
  }

  const roles = els.mock.checked ? mockRoles() : collectRoleOverrides();
  const payload = {
    goal,
    workspace: els.workspace.value.trim() || ".",
    maxReviewRounds: Number(els.rounds.value || 2),
  };
  if (roles) payload.roles = roles;

  els.submit.disabled = true;
  els.submit.textContent = "Starting…";
  els.formError.textContent = "";

  try {
    const { job } = await api("/api/jobs", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    els.goal.value = "";
    els.mock.checked = false;
    resetRoleOverrides();
    els.composer.classList.add("hidden");
    await loadJobs();
    await selectJob(job.id);
    toast("Job queued");
  } catch (error) {
    els.formError.textContent = error.message;
  } finally {
    els.submit.disabled = false;
    els.submit.textContent = "Start job";
  }
}

function mockRoles() {
  return {
    planner: { backend: "mock", label: "mock-planner" },
    builder: { backend: "mock", label: "mock-builder" },
    reviewers: [
      {
        backend: "mock",
        label: "mock-reviewer",
        options: { approveAfterRound: 2 },
      },
    ],
  };
}

function collectRoleOverrides() {
  const result = {};
  for (const role of ["planner", "builder", "reviewer"]) {
    const config = {};
    for (const field of document.querySelectorAll(`[data-role="${role}"][data-field]`)) {
      const value = field.value.trim();
      if (value) config[field.dataset.field] = value;
    }
    if (Object.keys(config).length === 0) continue;
    if (role === "reviewer") result.reviewers = [config];
    else result[role] = config;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function resetRoleOverrides() {
  for (const field of document.querySelectorAll("[data-role][data-field]")) {
    field.value = "";
  }
}

async function cancelJob() {
  if (!state.selectedId) return;
  if (!window.confirm("Cancel this job and stop the active agent?")) return;
  els.cancelJob.disabled = true;
  try {
    await api(`/api/jobs/${encodeURIComponent(state.selectedId)}/cancel`, {
      method: "POST",
    });
    toast("Cancellation requested");
  } catch (error) {
    toast(error.message, true);
  } finally {
    els.cancelJob.disabled = false;
  }
}

function scrollToEnd() {
  requestAnimationFrame(() => {
    els.content.scrollTop = els.content.scrollHeight;
  });
}

function toast(message, error = false) {
  els.toast.textContent = message;
  els.toast.classList.toggle("error", error);
  els.toast.classList.remove("hidden");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => els.toast.classList.add("hidden"), 4_000);
}

function formatClock(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

void boot();
