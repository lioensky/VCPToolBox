import { requestWithUi } from "./requestWithUi";

export interface MultimodalMood {
  dominantMood: string;
  dominantKind: string;
  intensity: number;
  valence: number;
  arousal: number;
  positive: number;
  negative: number;
  mixed: boolean;
  warmthHint: "warm" | "soft_concerned" | "calm" | "neutral";
}

export interface SkipLogItem {
  at: number;
  agentId: string | null;
  reason: string;
  scene: string | null;
  detail: string | null;
}

export interface LeisureToolInfo {
  name: string;
  group: "search" | "web" | "memory" | "share" | "vability" | "create";
  label: string;
}

export interface LeisureContinuationRow {
  id: string;
  agent_id: string;
  topic: string;
  note: string;
  due_at: number;
  chain_depth: number;
  status: string;
  created_at: number;
  completed_at: number | null;
}

export interface LeisureLogRow {
  id: string;
  agent_id: string;
  trigger_kind: string;
  mode: string;
  summary: string;
  tool_used: string;
  evidence_json: string;
  status: string;
  error: string;
  created_at: number;
}

export interface LeisureStatus {
  enabled: boolean;
  anyEnabled?: boolean;
  floorEnabled: boolean;
  floorHours: number;
  wakeCooldownHours?: number;
  maxDailyGlobal: number;
  usedToday: number;
  busyChatMinutes?: number;
  quietStart?: string;
  quietEnd?: string;
  tickMinutes?: number;
  shareEnabled?: boolean;
  availableTools: LeisureToolInfo[];
  runningAgents?: string[];
  agent?: {
    agentId: string;
    leisureEnabledOverride: number;
    leisureFloorHoursOverride: number;
    leisureShareEnabledOverride: number;
    effectiveEnabled: boolean;
    effectiveFloorHours: number;
    effectiveShareEnabled: boolean;
    lastLeisureActivityAt: string | null;
    lastLeisureWakeAt: string | null;
    pendingContinuation: LeisureContinuationRow | null;
  };
}

export interface AgentOverviewItem {
  name: string;
  paused: boolean;
  turnCount: number;
  lastUserAt: string | null;
  heartbeatHours: number;
  lastLeisureActivityAt?: string | null;
  hasPendingContinuation?: boolean;
  multimodal: MultimodalMood;
  activeAffectsCount: number;
  echoAffectsCount: number;
  openThreadsCount: number;
  pendingPillsCount: number;
  factsCount: number;
  pendingProposalsCount: number;
  upcomingMilestonesCount: number;
}

export interface FamilyPulseItem {
  id: string;
  agent_id: string;
  kind: string;
  summary: string;
  created_at: number;
  expires_at: number;
}

export interface OverviewResponse {
  status: string;
  version: string;
  live: boolean;
  contextBudget?: number;
  globalProactiveToday: number;
  maxGlobalDailyProactive: number;
  proactiveEnabled: boolean;
  reflector?: ReflectorStatus;
  leisure?: LeisureStatus;
  recentSkips?: SkipLogItem[];
  familyPulse: FamilyPulseItem[];
  agents: AgentOverviewItem[];
}

export interface SoulAffectView {
  id: string;
  kind: string;
  moodLabel: string;
  reason: string;
  threadId: string | null;
  valence: number;
  arousal: number;
  intensity: number;
  stage: "active" | "echo";
  status: string;
}

export interface SoulAffectRawRow {
  id: string;
  agent_id: string;
  kind: string;
  mood_label: string;
  reason: string;
  initial_strength: number;
  half_life_ms: number;
  started_at: number;
  status: string;
  residual_factor: number;
  valence: number;
  arousal: number;
}

export interface SoulFactRow {
  id: string;
  agent_id: string;
  category: string;
  key: string;
  value: string;
  scope: string;
  source: string;
  protected: number;
  status: string;
  supersedes_id: string | null;
  valid_until: number | null;
  effective_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface SoulThreadRow {
  id: string;
  agent_id: string;
  title: string;
  summary: string;
  kind: string;
  status: string;
  follow_up_after: number | null;
  expires_at: number | null;
  mention_count: number;
  last_mentioned_at: number;
  created_at: number;
  updated_at: number;
}

export interface SoulPillRow {
  id: string;
  agent_id: string;
  text: string;
  source: string;
  created_at: number;
  consumed_at: number | null;
}

export interface SoulExperienceRow {
  id: string;
  agent_id: string;
  scene: string;
  trigger_cue: string;
  behavior_guidance: string;
  evidence_note: string;
  counter_note: string;
  status: string;
  support_count: number;
  revision: number;
  updated_at: number;
}

export interface SoulInterestRow {
  id: string;
  agent_id: string;
  topic: string;
  question: string;
  origin: string;
  status: string;
  progress_note: string;
  next_step: string;
  last_explored_at: number | null;
  updated_at: number;
}

export interface SoulWorkRow {
  id: string;
  agent_id: string;
  interest_id: string | null;
  title: string;
  kind: string;
  artifact_path: string;
  summary: string;
  stage?: "idea" | "draft" | "completed";
  origin_kind?: "original" | "collection";
  content_text?: string;
  verified?: number;
  version: number;
  status: string;
  shared_at: number | null;
  updated_at: number;
}

export interface SoulMilestoneRow {
  id: string;
  agent_id: string;
  title: string;
  note: string;
  event_date: string;
  remind_before_days: number;
  annual: number;
  status: string;
  daysUntil?: number;
}

export interface SoulMetabolismRow {
  id: string;
  agent_id: string;
  kind: string;
  summary: string;
  requires_approval: number;
  status: string;
  created_at: number;
}

export interface ReflectorStatus {
  enabled: boolean;
  model: string;
  idleMinutes?: number;
  cooldownMinutes?: number;
  running: boolean;
  lastReflectAt?: string | null;
  lastReflectMsgId?: number;
  lastReflectSummary?: string;
}

export interface ReflectRunResponse {
  status: string;
  resultStatus?: string;
  background?: boolean;
  reason?: string;
  summary?: string;
  model?: string;
  proposalsCreated?: number;
  error?: string;
  inputMessages?: number;
  inputDiaries?: number;
  applied?: Record<string, unknown>;
  proposals?: Array<{ kind?: string; summary?: string }>;
}

export interface ReflectionLogItem {
  id: string;
  agent_id: string;
  trigger_reason: string;
  model: string;
  input_messages: number;
  input_diaries: number;
  applied_json: string;
  proposals_created: number;
  summary: string;
  status: string;
  error: string;
  created_at: number;
}

export interface SoulInjectionLogRow {
  id: string;
  agent_id: string;
  conversation_id: string;
  scene: string;
  char_count: number;
  affect_count: number;
  thread_count: number;
  fact_count: number;
  pill_count: number;
  conflict_count: number;
  preview_text: string;
  created_at: number;
}

export interface AgentDetailResponse {
  status: string;
  live: boolean;
  agentId: string;
  meta: {
    paused: boolean;
    turnCount: number;
    lastUserAt: string | null;
    lastProactiveAt: string | null;
    heartbeatHours: number;
    lastLeisureActivityAt?: string | null;
    lastLeisureWakeAt?: string | null;
    leisureEnabled?: number;
    leisureFloorHours?: number;
    leisureShareEnabled?: number;
  };
  multimodal: MultimodalMood;
  affects: {
    active: SoulAffectView[];
    echo: SoulAffectView[];
    mixed: boolean;
    raw?: SoulAffectRawRow[];
  };
  facts: SoulFactRow[];
  threads: SoulThreadRow[];
  pills: SoulPillRow[];
  experiences: SoulExperienceRow[];
  interests: SoulInterestRow[];
  works: SoulWorkRow[];
  milestones: SoulMilestoneRow[];
  upcomingMilestones: SoulMilestoneRow[];
  metabolismProposals: SoulMetabolismRow[];
  reflector?: ReflectorStatus;
  leisure?: LeisureStatus;
  leisureLogs?: LeisureLogRow[];
  pendingContinuations?: LeisureContinuationRow[];
  reflectionLogs?: ReflectionLogItem[];
  injectionLogs: SoulInjectionLogRow[];
  familyPulse: FamilyPulseItem[];
}

export interface CandidateAgentItem {
  name: string;
  hasSlot: boolean;
  isEnabled: boolean;
  inDb: boolean;
  isPresetSample?: boolean;
  hasActivityFootprint?: boolean;
}

export interface LeisureRunResponse {
  status: string;
  resultStatus?: string;
  background?: boolean;
  agentId?: string;
  triggerKind?: string;
  mode?: string;
  summary?: string;
  reason?: string;
  error?: string;
  promptPreview?: string;
  availableTools?: LeisureToolInfo[];
  eligibility?: {
    eligible: boolean;
    reason: string;
    effectiveEnabled: boolean;
    effectiveFloorHours: number;
    effectiveShareEnabled: boolean;
    hoursSinceActivity: number | null;
    hoursSinceWake: number | null;
  };
}

const BASE = "/admin_api/agent-soul-v8";

function enc(name: string): string {
  return encodeURIComponent(name);
}

function get<T>(url: string, signal?: AbortSignal): Promise<T> {
  return requestWithUi<T>(
    { url, method: "GET", timeoutMs: 10000, retry: { maxRetries: 0 }, headers: { "Cache-Control": "no-cache" }, signal },
    { showLoader: false, suppressErrorMessage: true },
  );
}

function send<T>(method: "POST" | "PATCH" | "DELETE", url: string, body?: unknown): Promise<T> {
  return requestWithUi<T>(
    { url, method, body, timeoutMs: 15000, retry: { maxRetries: 0 } },
    { showLoader: false, suppressErrorMessage: true },
  );
}

export const agentSoulV8Api = {
  getOverview: (signal?: AbortSignal) => get<OverviewResponse>(`${BASE}/overview`, signal),
  getAgent: (name: string, signal?: AbortSignal) => get<AgentDetailResponse>(`${BASE}/agent/${enc(name)}`, signal),
  getContextPreview: (name: string, scene: "casual" | "technical") =>
    get<{ status: string; text: string; scene: string; charCount: number; budget?: number }>(`${BASE}/context/${enc(name)}?scene=${scene}`),

  getCandidates: () => get<{ status: string; enabledAgents: string[]; candidates: CandidateAgentItem[] }>(`${BASE}/candidates`),
  onboardAgent: (agentName: string, insertSlot = true) =>
    send<{ status: string; agentName: string; slotInserted: boolean; enabledUpdated: boolean }>(`${"POST"}`, `${BASE}/onboard`, { agentName, insertSlot }),
  offboardAgent: (agentName: string, removeSlot = true) =>
    send<{ status: string; agentName: string; slotRemoved: boolean; enabledUpdated: boolean }>("POST", `${BASE}/offboard`, { agentName, removeSlot }),

  getConfig: () => get<{ status: string; config: Record<string, string> }>(`${BASE}/config`),
  saveConfig: (config: Record<string, string>) =>
    send<{ status: string; config: Record<string, string>; liveApplied: boolean }>("POST", `${BASE}/config`, { config }),

  runLeisure: (name: string, dryRun = false, force = true, serendipity?: boolean) =>
    send<LeisureRunResponse>("POST", `${BASE}/agent/${enc(name)}/leisure/run`, {
      dryRun,
      force,
      ...(serendipity !== undefined ? { serendipity } : {}),
    }),
  cancelContinuation: (name: string, id = "all") =>
    send<{ status: string; cancelled: number }>("DELETE", `${BASE}/agent/${enc(name)}/leisure/continuation/${enc(id)}`),

  addAffect: (name: string, payload: { mood: string; reason: string; intensity: number; threadId?: string }) =>
    send("POST", `${BASE}/agent/${enc(name)}/affect`, payload),
  resolveAffect: (name: string, id: string, action: "resolve" | "reappraise" = "resolve") =>
    send("PATCH", `${BASE}/agent/${enc(name)}/affect/${enc(id)}`, { action }),

  saveFact: (name: string, payload: { category: string; key: string; value: string; scope: string; protected?: boolean }) =>
    send("POST", `${BASE}/agent/${enc(name)}/fact`, payload),
  deleteFact: (name: string, id: string, hard = false) =>
    send("DELETE", `${BASE}/agent/${enc(name)}/fact/${enc(id)}${hard ? "?hard=true" : ""}`),

  addThread: (name: string, payload: { title: string; summary: string; kind: string; followUpAfterHours?: number }) =>
    send("POST", `${BASE}/agent/${enc(name)}/thread`, payload),
  updateThreadStatus: (name: string, id: string, status: string) =>
    send("PATCH", `${BASE}/agent/${enc(name)}/thread/${enc(id)}`, { status }),
  deleteThread: (name: string, id: string) =>
    send("DELETE", `${BASE}/agent/${enc(name)}/thread/${enc(id)}`),

  addPill: (name: string, text: string) => send("POST", `${BASE}/agent/${enc(name)}/pill`, { text }),
  deletePill: (name: string, id: string) => send("DELETE", `${BASE}/agent/${enc(name)}/pill/${enc(id)}`),

  addExperience: (name: string, payload: { scene: string; triggerCue: string; guidance: string; status?: string }) =>
    send("POST", `${BASE}/agent/${enc(name)}/experience`, payload),
  updateExperience: (name: string, id: string, action: "promote" | "retire") =>
    send("PATCH", `${BASE}/agent/${enc(name)}/experience/${enc(id)}`, { action }),
  deleteExperience: (name: string, id: string) =>
    send("DELETE", `${BASE}/agent/${enc(name)}/experience/${enc(id)}`),

  addInterest: (name: string, payload: { topic: string; question: string; progressNote: string; nextStep: string }) =>
    send("POST", `${BASE}/agent/${enc(name)}/interest`, payload),
  updateInterest: (name: string, id: string, payload: { status?: string; progressNote?: string; nextStep?: string }) =>
    send("PATCH", `${BASE}/agent/${enc(name)}/interest/${enc(id)}`, payload),
  addWork: (name: string, payload: { title: string; kind: string; summary: string; artifactPath: string; stage?: string; originKind?: string; fileName?: string; contentText?: string }) =>
    send("POST", `${BASE}/agent/${enc(name)}/work`, payload),
  updateWork: (name: string, id: string, payload: { title?: string; kind?: string; summary?: string; artifactPath?: string; stage?: string; originKind?: string; fileName?: string; contentText?: string }) =>
    send("PATCH", `${BASE}/agent/${enc(name)}/work/${enc(id)}`, payload),
  getWorkContent: (name: string, id: string) =>
    get<{ status: string; work: SoulWorkRow; drawerContent: string | null; drawerFileName: string | null }>(`${BASE}/agent/${enc(name)}/work/${enc(id)}/content`),
  withdrawWork: (name: string, id: string) =>
    send("DELETE", `${BASE}/agent/${enc(name)}/work/${enc(id)}`),

  addMilestone: (name: string, payload: { title: string; eventDate: string; note: string; annual: boolean; remindBeforeDays: number }) =>
    send("POST", `${BASE}/agent/${enc(name)}/milestone`, payload),
  deleteMilestone: (name: string, id: string) =>
    send("DELETE", `${BASE}/agent/${enc(name)}/milestone/${enc(id)}`),

  runMetabolism: (name: string) =>
    send<{ status: string; autoApplied: Array<{ kind: string; id: string }>; proposalsCreated: number }>(
      "POST",
      `${BASE}/agent/${enc(name)}/metabolism/run`,
      { autoApply: true },
    ),
  decideProposal: (name: string, id: string, decision: "approve" | "dismiss") =>
    send("POST", `${BASE}/agent/${enc(name)}/metabolism/${enc(id)}/${decision}`),
  runReflect: (name: string, dryRun = false) =>
    send<ReflectRunResponse>(
      "POST",
      `${BASE}/agent/${enc(name)}/reflect`,
      { dryRun },
    ),

  updateSettings: (
    name: string,
    payload: {
      paused?: boolean;
      heartbeatHours?: number;
      leisureEnabled?: number | boolean | null;
      leisureFloorHours?: number;
      leisureShareEnabled?: number | boolean | null;
    },
  ) => send("PATCH", `${BASE}/agent/${enc(name)}/settings`, payload),
};
