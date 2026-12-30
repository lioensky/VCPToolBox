import { requestWithUi } from "./requestWithUi";

export interface MoodRootItem {
  kind: string;
  label: string;
  valence: number;
  arousal: number;
}

export interface MoodTensionPair {
  key: string;
  fromId: string;
  toId: string;
  fromLabel: string;
  toLabel: string;
  strength: number;
  isShySweet: boolean;
}

export interface MoodHandoverItem {
  atHours: number;
  fromId: string;
  fromLabel: string;
  toId: string;
  toLabel: string;
  intensity: number;
}

export interface MoodShortTagItem {
  label: string;
  starId: string;
  polarity: "warm" | "cool" | "neutral";
  color: string;
  pct: number;
  stage: "active" | "echo" | string;
}

export interface MoodSpectrumSnapshot {
  headline: string;
  humanHeadline?: string;
  chipSummary?: string;
  shortTags?: MoodShortTagItem[];
  narrative: string;
  primary: {
    id: string;
    label: string;
    kind: string;
    intensity: number;
    color: string;
  } | null;
  companions: Array<{
    id: string;
    label: string;
    phrase: string;
    intensity: number;
    color: string;
  }>;
  tension: {
    kind: string;
    label: string;
    pairs: MoodTensionPair[];
  };
  energy: {
    kind: string;
    label: string;
    familyLabel: string;
    avgValence: number;
    avgArousal: number;
  };
  echoLine: string;
  handovers: MoodHandoverItem[];
}

export interface AstrolabeNodeDto {
  id: string;
  kind: string;
  label: string;
  moodLabel: string;
  shortLabel?: string;
  reason: string;
  initAtNow: number;
  intensity: number;
  halfLifeH: number;
  halfLifeHours?: number;
  valence: number;
  arousal: number;
  zDepth?: number;
  zAxis?: number;
  axisTag?: string;
  roots?: MoodRootItem[];
  color?: string;
  angle?: number;
  stage: "active" | "echo";
  status?: string;
  startedAt?: number | null;
  updatedAt?: number | null;
  source?: string;
}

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
  spectrum?: MoodSpectrumSnapshot;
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
  timerRunning?: boolean;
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
  lastTickAt?: string | null;
  lastTickStatus?: string;
  lastError?: { at: number; message: string } | null;
  nextPlannedTickAt?: string | null;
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
    waitingReason?: string;
    earliestEligibleAt?: string | null;
    wakeTimestampKind?: string;
    lastActualWakeAt?: string | null;
    baselineInitializedAt?: string | null;
    lastLeisureActivityAt: string | null;
    lastLeisureWakeAt: string | null;
    pendingContinuation: LeisureContinuationRow | null;
    pendingContinuations?: LeisureContinuationRow[];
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

export interface TodayProactiveCandidate {
  id: string;
  agentId: string;
  kind: string;
  createdAt: number;
  candidateTopicId: string | null;
  candidateRecordId: string | null;
}

export interface TodayProactiveQuotaItem {
  id: string;
  agentId: string;
  kind: string;
  kindLabel: string;
  status: "sent" | "reserved" | "unknown" | "simulated" | "failed" | string;
  createdAt: number;
  sentAt: number | null;
  topicId: string | null;
  recordId: string | null;
  topicName: string | null;
  summary: string;
}

export interface TodaySummary {
  dayStartMs: number;
  proactiveQuota: {
    used: number;
    max: number;
    label: string;
    scheduledCount: number;
    confirmedCreatedCount: number;
    reservedCount: number;
    unknownCount: number;
    simulatedCount: number;
    explicitSkippedCount: number;
    noDeliveryDetectedCount: number;
    candidateUnlinkedCount: number;
    evidenceUnavailableCount: number;
    failedCount: number;
    unlinkedCandidates: TodayProactiveCandidate[];
    quotaItems?: TodayProactiveQuotaItem[];
  };
  leisureQuota: {
    used: number;
    max: number;
    label: string;
    autoRunCount: number;
    completedCount: number;
    restAfterActivityCount: number;
    explicitRestCount: number;
    noDetectedActivityCount: number;
    errorCount: number;
    autonomousRecordCount: number;
    agentIds?: string[];
    autoAgentIds?: string[];
    quotaItems?: Array<{
      id: string;
      agentId: string;
      triggerKind: string;
      status: string;
      createdAt: number;
      summary: string;
    }>;
  };
}

export interface FootprintActionDetail {
  queries?: string[];
  keywords?: string[];
  site?: string;
  searchMode?: string;
  resultCount?: number;
  empty?: boolean;
  results?: Array<{ title: string; host: string }>;
  formatDegraded?: boolean;
  host?: string;
  mode?: string;
  pageTitle?: string;
  fetched?: boolean;
  archivedFileName?: string;
  archivedFolder?: string;
  videoId?: string;
  subtitleOnly?: boolean;
  board?: string;
  diaryAction?: string;
  folder?: string;
  fileName?: string;
  notebookKind?: string;
  indexStatus?: string;
  title?: string;
  receiptMissing?: boolean;
  notation?: string;
  theme?: string;
  magic?: string;
  origin?: string;
  musicAction?: string;
  songname?: string;
  stageMode?: string;
  missingSong?: boolean;
  postUid?: string;
  floor?: number;
  topicName?: string;
  topicId?: string;
  mergedRecordIds?: string[];
  stage?: string;
  topic?: string;
  objectId?: string;
}

export interface FootprintActionView {
  recordId: string | null;
  actorId: string | null;
  callerConflict?: boolean;
  tool: string;
  command: string | null;
  category: string;
  categoryLabel: string;
  isAuxiliary: boolean;
  startedAt: string | null;
  startedAtMs: number;
  finishedAt: string | null;
  durationMs: number | null;
  sourceNode: string | null;
  executionStatus: "running" | "success" | "failure" | "unknown";
  association: "direct" | "window_candidate" | "unknown";
  associationLabel: string;
  hostRecordState?: string;
  summary: string;
  detail: FootprintActionDetail;
}

export interface FootprintOutcomeView {
  kind: "diary" | "work" | "interest" | "thread" | "continuation" | "forum" | "share" | "diary_mtime_hint";
  action: string;
  id?: string | null;
  folder?: string;
  fileName?: string;
  title: string;
  notebookKind?: string;
  indexStatus?: string;
  topicId?: string;
  postUid?: string;
  floor?: number | null;
  stage?: string;
  state?: string;
  verified: boolean;
  previewable: boolean;
  recordId?: string | null;
  association: string;
  associationLabel: string;
  relation: string;
  relationLabel: string;
  at?: number;
}

export interface ActivityExperienceItem {
  id: string;
  agentId: string;
  triggerKind: string;
  mode: string;
  status: string;
  settlementReason: string;
  settlementReasonLabel: string;
  headline: string;
  summary: string;
  error: string;
  createdAt: number;
  createdAtIso: string;
  occurredAt: number;
  occurredAtIso: string;
  isLegacy: boolean;
  serendipity: boolean;
  explicitRest: boolean;
  quotedRestMarker: boolean;
  unauthorizedShareAttempt: boolean;
  concurrentUserTurn: boolean;
  recordSource: string;
  coverage: string;
  associationLevel: string;
  toolUsedLegacy: string;
  exploredTopics: string[];
  fetchedCount: number;
  searchResultCandidateCount: number;
  categories: string[];
  categoryLabels: string[];
  actions: FootprintActionView[];
  primaryActionsCount: number;
  auxiliaryActionsCount: number;
  outcomes: FootprintOutcomeView[];
  selfReports: Array<{ id: string | null; summary: string; mode: string; at: number }>;
  sourceLogs: Array<{ id: string; triggerKind: string; mode: string; status: string; createdAt: number; summary: string }>;
  verifiedTopicId: string | null;
  toolCallRecordVerified: boolean;
  diaryChangedHint: boolean;
  possibleRelatedActivityId: string | null;
}

export interface FootprintsQueryParams {
  agent?: string;
  category?: string;
  q?: string;
  from?: string;
  to?: string;
  includeUnlinked?: boolean;
  limit?: number;
  offset?: number;
}

export interface FootprintsListResponse {
  status: string;
  recordSourceStatus: string;
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  items: ActivityExperienceItem[];
  unlinkedVisibleActions: FootprintActionView[];
  emptyState: "record_store_disabled" | "record_query_error" | "no_filter_match" | "no_activity_in_range" | null;
}

export interface OutcomePreviewResponse {
  status: string;
  state: "ok" | "withdrawn" | "missing" | "reference_only";
  kind: string;
  title?: string;
  folder?: string;
  fileName?: string;
  stage?: string;
  originKind?: string;
  verified?: boolean;
  content?: string;
  message?: string;
  truncated?: boolean;
  meta?: Record<string, unknown>;
}

export interface OverviewResponse {
  status: string;
  version: string;
  live: boolean;
  contextBudget?: number;
  globalProactiveToday: number;
  maxGlobalDailyProactive: number;
  proactiveEnabled: boolean;
  todaySummary?: TodaySummary;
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
  startedAt?: number | null;
  updatedAt?: number | null;
  source?: string;
}

export interface SoulAffectRawRow {
  id: string;
  agent_id: string;
  conversation_id?: string;
  kind: string;
  mood_label: string;
  reason: string;
  initial_strength: number;
  half_life_ms: number;
  started_at: number;
  updated_at?: number;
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
  topicGroup?: string | null;
  domainLabel?: string;
  isOperationalLog?: boolean;
  siblingCount?: number;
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
    astrolabe?: AstrolabeNodeDto[];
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
  leisureExperiences?: ActivityExperienceItem[];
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

export interface ExperienceAuditCleanupCandidate {
  id: string;
  scene: string;
  status: string;
  triggerCue: string;
  guidance: string;
  evidenceNote: string;
  supportCount: number;
  reason: string;
  suggestedAction: "retire_operational";
}

export interface ExperienceAuditGroupMember {
  id: string;
  scene: string;
  status: string;
  triggerCue: string;
  guidance: string;
  evidenceNote: string;
  supportCount: number;
}

export interface ExperienceAuditConsolidationGroup {
  keepId: string;
  memberIds: string[];
  members: ExperienceAuditGroupMember[];
  candidateGuidance: string;
  candidateTriggerCue: string;
  combinedEvidenceNotes: string;
  conservativelyVerifiedSupportCount: number;
}

export interface ExperienceAuditConflict {
  aId: string;
  bId: string;
  aGuidance: string;
  bGuidance: string;
  reason: string;
}

export interface ExperienceAuditPreviewResponse {
  status: string;
  agentId: string;
  readOnly: boolean;
  total: number;
  counts: {
    activeHabits: number;
    formingPrinciples: number;
    operationalNoise: number;
    retiredHistory: number;
    cleanupCandidates: number;
    consolidationGroups: number;
    potentialConflicts: number;
  };
  cleanupCandidates: ExperienceAuditCleanupCandidate[];
  consolidationGroups: ExperienceAuditConsolidationGroup[];
  potentialConflicts: ExperienceAuditConflict[];
}

export interface ExperienceAuditApplyPayload {
  kind: "retire_operational" | "consolidate_group";
  id?: string;
  targetIds?: string[];
  keepId?: string;
  memberIds?: string[];
  candidateGuidance?: string;
  candidateTriggerCue?: string;
  note?: string;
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

export interface RecallDiagnosticTraceItem {
  id: string;
  key?: string;
  category: string;
  scope: string;
  topicGroup: string | null;
  isTemp: boolean;
  isOperationalLog: boolean;
  lex: number;
  sem: number | null;
  fused: number;
  channel: string;
  ragTopicCueHit: boolean;
  associationSource: string | null;
  rank: number;
  selected: boolean;
  absorbedInto: string | null;
  dropReason: string | null;
}

export interface RecallDiagnoseResponse {
  status: string;
  readOnly: boolean;
  scene: string;
  budget: number;
  placement?: "tail" | "inline";
  usedChars: number;
  charCount: number;
  text: string;
  includedKeys: string[];
  queryCleanup: {
    rawLength: number;
    cleanLength: number;
    strippedWrappers: string[];
    searchQuery: string;
  };
  vectorPrep: {
    mode: string;
    elapsedMs: number;
    queryVectorReady: boolean;
    queryVectorSource: string;
    totalCandidates: number;
    cachedBefore: number;
    readyAfter: number;
    warmedCount: number;
    batchesIssued: number;
  };
  ragCollaboration: {
    hasExplicitRagBlocks: boolean;
    ragBlockCount: number;
    ragTopicGroups: string[];
  };
  renderedFactCount: number;
  coveredFactCount: number;
  coveredFactIds: string[];
  conflictCount: number;
  trace: RecallDiagnosticTraceItem[];
}

export interface RecallDiagnosticSummary {
  requestId: string;
  timestamp: number;
  conversationId: string;
  conversationIdSource: string;
  isGenuineUserTurn: boolean;
  scene: string;
  rawQueryLength: number;
  cleanQueryLength: number;
  strippedWrappers: string[];
  vectorPrep: RecallDiagnoseResponse["vectorPrep"];
  ragCollaboration: RecallDiagnoseResponse["ragCollaboration"];
  candidateCount: number;
  renderedFactCount: number;
  coveredFactCount: number;
  groupedCount: number;
  conflictCount: number;
  usedChars: number;
  budget: number;
  placement?: "tail" | "inline";
  tailInserted?: boolean;
  systemPrefixHash?: string;
  systemPrefixStable?: boolean;
  systemPrefixStreak?: number;
  trace: RecallDiagnosticTraceItem[];
}

const BASE = "/admin_api/time-grain";
const LEGACY_BASE = "/admin_api/agent-soul-v8";

function enc(name: string): string {
  return encodeURIComponent(name);
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: number; statusCode?: number; response?: { status?: number }; message?: string };
  const code = e.status ?? e.statusCode ?? e.response?.status;
  return code === 404 || /\b404\b|not found/i.test(String(e.message || ""));
}

async function get<T>(url: string, signal?: AbortSignal): Promise<T> {
  try {
    return await requestWithUi<T>(
      { url, method: "GET", timeoutMs: 10000, retry: { maxRetries: 0 }, headers: { "Cache-Control": "no-cache" }, signal },
      { showLoader: false, suppressErrorMessage: true },
    );
  } catch (err) {
    if (url.startsWith(BASE) && isNotFoundError(err)) {
      const legacyUrl = `${LEGACY_BASE}${url.slice(BASE.length)}`;
      return requestWithUi<T>(
        { url: legacyUrl, method: "GET", timeoutMs: 10000, retry: { maxRetries: 0 }, headers: { "Cache-Control": "no-cache" }, signal },
        { showLoader: false, suppressErrorMessage: true },
      );
    }
    throw err;
  }
}

async function send<T>(method: "POST" | "PATCH" | "DELETE", url: string, body?: unknown): Promise<T> {
  try {
    return await requestWithUi<T>(
      { url, method, body, timeoutMs: 15000, retry: { maxRetries: 0 } },
      { showLoader: false, suppressErrorMessage: true },
    );
  } catch (err) {
    if (url.startsWith(BASE) && isNotFoundError(err)) {
      const legacyUrl = `${LEGACY_BASE}${url.slice(BASE.length)}`;
      return requestWithUi<T>(
        { url: legacyUrl, method, body, timeoutMs: 15000, retry: { maxRetries: 0 } },
        { showLoader: false, suppressErrorMessage: true },
      );
    }
    throw err;
  }
}

function normalizeConfigKeys(raw: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith("AGENTSOUL_")) {
      out[`TIMEGRAIN_${k.slice("AGENTSOUL_".length)}`] = v;
    }
  }
  for (const [k, v] of Object.entries(raw)) {
    if (!k.startsWith("AGENTSOUL_")) {
      out[k] = v;
    }
  }
  return out;
}

export const timeGrainApi = {
  getOverview: (signal?: AbortSignal) => get<OverviewResponse>(`${BASE}/overview`, signal),
  getFootprints: (params: FootprintsQueryParams = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    if (params.agent) qs.set("agent", params.agent);
    if (params.category && params.category !== "all") qs.set("category", params.category);
    if (params.q) qs.set("q", params.q);
    if (params.from) qs.set("from", params.from);
    if (params.to) qs.set("to", params.to);
    if (params.includeUnlinked !== undefined) qs.set("includeUnlinked", String(params.includeUnlinked));
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.offset !== undefined) qs.set("offset", String(params.offset));
    const queryStr = qs.toString();
    return get<FootprintsListResponse>(`${BASE}/footprints${queryStr ? `?${queryStr}` : ""}`, signal);
  },
  getFootprintDetail: (id: string, signal?: AbortSignal) =>
    get<{ status: string; item: ActivityExperienceItem }>(`${BASE}/footprints/${enc(id)}`, signal),
  getOutcomePreview: (agentName: string, params: { kind: string; id?: string; folder?: string; file?: string }) => {
    const qs = new URLSearchParams({ kind: params.kind });
    if (params.id) qs.set("id", params.id);
    if (params.folder) qs.set("folder", params.folder);
    if (params.file) qs.set("file", params.file);
    return get<OutcomePreviewResponse>(`${BASE}/agent/${enc(agentName)}/outcome-preview?${qs.toString()}`);
  },
  getAgent: (name: string, signal?: AbortSignal) => get<AgentDetailResponse>(`${BASE}/agent/${enc(name)}`, signal),
  getContextPreview: (name: string, scene: "casual" | "technical") =>
    get<{ status: string; text: string; scene: string; charCount: number; budget?: number; renderedFactCount?: number; coveredFactCount?: number; recallDiagnostics?: RecallDiagnosticSummary[] }>(`${BASE}/context/${enc(name)}?scene=${scene}`),
  getRecallDiagnostics: (name: string, limit = 10) =>
    get<{ status: string; live: boolean; items: RecallDiagnosticSummary[] }>(`${BASE}/agent/${enc(name)}/recall-diagnostics?limit=${limit}`),
  diagnoseRecall: (name: string, payload: { queryText: string; scene?: "" | "casual" | "technical"; systemText?: string }) =>
    send<RecallDiagnoseResponse>("POST", `${BASE}/context/${enc(name)}/diagnose`, payload),

  getCandidates: () => get<{ status: string; enabledAgents: string[]; candidates: CandidateAgentItem[] }>(`${BASE}/candidates`),
  onboardAgent: (agentName: string, insertSlot = true) =>
    send<{ status: string; agentName: string; slotInserted: boolean; enabledUpdated: boolean }>(`${"POST"}`, `${BASE}/onboard`, { agentName, insertSlot }),
  offboardAgent: (agentName: string, removeSlot = true) =>
    send<{ status: string; agentName: string; slotRemoved: boolean; enabledUpdated: boolean }>("POST", `${BASE}/offboard`, { agentName, removeSlot }),

  getConfig: async () => {
    const res = await get<{ status: string; config: Record<string, string> }>(`${BASE}/config`);
    return { ...res, config: normalizeConfigKeys(res.config) };
  },
  saveConfig: async (config: Record<string, string>) => {
    try {
      const res = await requestWithUi<{ status: string; config: Record<string, string>; liveApplied: boolean }>(
        { url: `${BASE}/config`, method: "POST", body: { config }, timeoutMs: 15000, retry: { maxRetries: 0 } },
        { showLoader: false, suppressErrorMessage: true },
      );
      return { ...res, config: normalizeConfigKeys(res.config) };
    } catch (err) {
      if (isNotFoundError(err)) {
        const legacyConfig: Record<string, string> = {};
        for (const [k, v] of Object.entries(config)) {
          legacyConfig[k.startsWith("TIMEGRAIN_") ? `AGENTSOUL_${k.slice("TIMEGRAIN_".length)}` : k] = v;
        }
        const res = await requestWithUi<{ status: string; config: Record<string, string>; liveApplied: boolean }>(
          { url: `${LEGACY_BASE}/config`, method: "POST", body: { config: legacyConfig }, timeoutMs: 15000, retry: { maxRetries: 0 } },
          { showLoader: false, suppressErrorMessage: true },
        );
        return { ...res, config: normalizeConfigKeys(res.config) };
      }
      throw err;
    }
  },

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

  saveFact: (
    name: string,
    payload: {
      category: string;
      key: string;
      value: string;
      scope: string;
      mode?: "auto" | "append" | "replace";
      temporaryHours?: number | null;
      protected?: boolean;
    },
  ) => send("POST", `${BASE}/agent/${enc(name)}/fact`, payload),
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
  updateExperience: (name: string, id: string, action: "promote" | "retire" | "restore") =>
    send("PATCH", `${BASE}/agent/${enc(name)}/experience/${enc(id)}`, { action }),
  deleteExperience: (name: string, id: string) =>
    send("DELETE", `${BASE}/agent/${enc(name)}/experience/${enc(id)}`),
  getExperienceAuditPreview: (name: string) =>
    get<ExperienceAuditPreviewResponse>(`${BASE}/agent/${enc(name)}/experiences/audit-preview`),
  applyExperienceAudit: (name: string, payload: ExperienceAuditApplyPayload) =>
    send<{ status: string; kind: string; retiredIds?: string[]; keepId?: string }>(
      "POST",
      `${BASE}/agent/${enc(name)}/experiences/audit-apply`,
      payload,
    ),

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

export const agentSoulV8Api = timeGrainApi;
