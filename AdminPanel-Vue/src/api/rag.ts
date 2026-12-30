import {
  requestWithUi,
  type RequestUiOptions,
} from "./requestWithUi";

const DEFAULT_READ_UI_OPTIONS: RequestUiOptions = { showLoader: false };

export type ParamPrimitive = string | number | boolean | null;
export type ParamValue = ParamPrimitive | ParamValue[] | { [key: string]: ParamValue };
export type ParamGroup = Record<string, ParamValue>;
export type RagParams = Record<string, ParamGroup>;

export interface RagParamTheme {
  name: string;
  fileName: string;
}

export interface RagParamThemesResponse {
  themes?: RagParamTheme[];
}

export interface RagParamThemeApplyResponse {
  message?: string;
  theme?: RagParamTheme;
  params?: RagParams;
}

export interface RagParamThemeSaveResponse {
  message?: string;
  theme?: RagParamTheme;
}

export interface TrainingTask {
  taskId: string | null;
  status: "idle" | "queued" | "running" | "completed" | "failed";
  phase: string;
  error?: string | null;
  artifactSig?: string | null;
  failedPhase?: string | null;
  warped?: {
    tag?: { nodes?: number; source?: string; forced?: boolean } | null;
    chunks?: { nodes?: number; source?: string; ready?: boolean; forced?: boolean } | null;
  } | null;
  startedAt?: number | null;
  finishedAt?: number | null;
}

export interface ActiveFullTrainingResult {
  alreadyRunning?: boolean;
  task?: TrainingTask;
  taskId?: string;
  queued?: boolean;
  reason?: string;
  resetPendingNewTags?: number;
  threshold?: number;
  error?: string;
}

export interface ActiveFullTrainingResponse {
  success?: boolean;
  message?: string;
  result?: ActiveFullTrainingResult;
  error?: string;
}

export interface TagConsistencySummary {
  totalDatabaseFiles: number;
  scannedFiles: number;
  ignoredFiles: number;
  missingFiles: number;
  affectedFiles: number;
  relationsToAdd: number;
  relationsToRemove: number;
  positionsToUpdate: number;
  vectorsToCreate: number;
  vectorsToRemove: number;
  orphanTagsToRemove: number;
  finalTagCount: number;
}

export interface TagConsistencyFileDetail {
  path: string;
  status: "scanned" | "ignored" | "missing" | "outside-root";
  added: string[];
  removed: string[];
  positionUpdates: number;
}

export interface TagConsistencyPreview {
  riverFix?: {state:string; error?:string; stamp?:string; generation:number; files:number; active:number; edges:number; dormant:number; drift:number; missing:number; baseMismatch:boolean; diff:{added:number;removed:number;changed:number;vectors:number}};
  token: string;
  digest: string;
  createdAt: number;
  expiresAt: number;
  summary: TagConsistencySummary;
  additions: string[];
  removals: string[];
  affectedFileDetails: TagConsistencyFileDetail[];
  detailTruncated: boolean;
  requiresConfirmation: boolean;
}

export type TagConsistencyPreviewTaskStatus =
  | "idle"
  | "running"
  | "completed"
  | "failed"
  | "expired";

export interface TagConsistencyPreviewTask {
  taskId: string | null;
  status: TagConsistencyPreviewTaskStatus;
  startedAt: number | null;
  finishedAt: number | null;
  preview: TagConsistencyPreview | null;
  error: {
    code?: string;
    message: string;
  } | null;
  application?: {
    status: "running" | "completed" | "failed";
    startedAt: number;
    finishedAt: number | null;
    error: { code?: string; message: string; retryable: boolean } | null;
    result: TagConsistencyApplyResult | null;
  } | null;
}

export interface TagConsistencyPreviewResponse {
  success?: boolean;
  task?: TagConsistencyPreviewTask;
  code?: string;
  error?: string;
}

export interface TagConsistencyApplyResult {
  applied: boolean;
  summary: TagConsistencySummary;
  factsCommitted?: boolean;
  indexReady?: boolean;
  training?: { queued: boolean; policy?: string; error?: string };
  indexUpdate: {
    mode:
      | "native-rust-delta"
      | "active-rust-delta"
      | "baseline-plus-sqlite-delta"
      | "sqlite-full-rebuild";
    requestedDeletes: number;
    requestedUpserts: number;
    totalVectors: number;
  };
  checkpointPublished: boolean;
  waveAssetsStale: boolean;
  recommendedAction: "active-full-training" | "automatic-threshold-refresh";
  message: string;
}

export interface TagConsistencyApplyResponse {
  success?: boolean;
  result?: TagConsistencyApplyResult;
  code?: string;
  error?: string;
}

export interface SemanticGroupData {
  words?: string[];
  auto_learned?: string[];
  weight?: number;
}

export interface SemanticGroupsResponse {
  config?: Record<string, unknown>;
  groups?: Record<string, SemanticGroupData>;
}

export interface ThinkingChainConfig {
  clusters?: string[];
  kSequence?: number[];
}

export interface ThinkingChainsResponse {
  chains?: Record<string, ThinkingChainConfig | string[]>;
}

interface AvailableClustersResponse {
  clusters?: string[];
}

export interface ThreadSettings {
  version: string; error: string | null; experiments: string[];
  fields: Array<{key:string; label:string; group:string; value:number|null; min:number; max:number; step:number}>;
  values: Record<string, number|string|null>;
  bins: Record<string, number[]>;
}
export const ragApi = {
  async threadSettings(body?: Pick<ThreadSettings, 'version'|'values'>): Promise<ThreadSettings> {
    const url = '/admin_api/memory-thread-params';
    return requestWithUi(body ? {url,method:'POST',body} : {url}, {showLoader:false,suppressErrorMessage:true});
  },
  async getRagParams(
    uiOptions: RequestUiOptions = DEFAULT_READ_UI_OPTIONS
  ): Promise<RagParams> {
    return requestWithUi(
      {
        url: "/admin_api/rag-params",
      },
      uiOptions
    );
  },

  async saveRagParams(
    params: RagParams,
    uiOptions: RequestUiOptions = {}
  ): Promise<void> {
    await requestWithUi(
      {
        url: "/admin_api/rag-params",
        method: "POST",
        body: params,
      },
      uiOptions
    );
  },

  async previewTagConsistency(
    uiOptions: RequestUiOptions = DEFAULT_READ_UI_OPTIONS
  ): Promise<TagConsistencyPreviewResponse> {
    return requestWithUi(
      {
        url: "/admin_api/rag-tag-consistency/preview",
        method: "POST",
        timeoutMs: 60_000,
      },
      uiOptions
    );
  },

  async getTagConsistencyPreviewStatus(
    uiOptions: RequestUiOptions = DEFAULT_READ_UI_OPTIONS
  ): Promise<TagConsistencyPreviewResponse> {
    return requestWithUi(
      {
        url: "/admin_api/rag-tag-consistency/preview/status",
        timeoutMs: 60_000,
      },
      uiOptions
    );
  },

  async repairRiverFix(token:string, stamp:string): Promise<{success:boolean;error?:string}> {
    return requestWithUi({url:'/admin_api/rag-tag-consistency/apply',method:'POST',body:{target:'riverFix',token,stamp},timeoutMs:30*60*1000},{});
  },

  async applyTagConsistency(
    token: string,
    uiOptions: RequestUiOptions = {}
  ): Promise<TagConsistencyApplyResponse> {
    return requestWithUi(
      {
        url: "/admin_api/rag-tag-consistency/apply",
        method: "POST",
        body: { token },
        // 与独立 adminServer 的维护代理窗口一致，等待差分向量化和原生提交。
        // 持久化基线及派生资产重训由后台生命周期管理，不在此请求内完成。
        timeoutMs: 30 * 60 * 1000,
      },
      uiOptions
    );
  },

  async getTrainingStatus(): Promise<{ success?: boolean; task?: TrainingTask }> {
    return requestWithUi(
      { url: "/admin_api/rag-active-full-training/status" },
      { showLoader: false, suppressErrorMessage: true }
    );
  },

  async triggerActiveFullTraining(
    uiOptions: RequestUiOptions = {}
  ): Promise<ActiveFullTrainingResponse> {
    return requestWithUi(
      {
        url: "/admin_api/rag-active-full-training",
        method: "POST",
      },
      uiOptions
    );
  },

  async getRagParamThemes(
    uiOptions: RequestUiOptions = DEFAULT_READ_UI_OPTIONS
  ): Promise<RagParamTheme[]> {
    const response = await requestWithUi<RagParamThemesResponse>(
      {
        url: "/admin_api/rag-param-themes",
      },
      uiOptions
    );
    return response.themes || [];
  },

  async getRagParamTheme(
    themeName: string,
    uiOptions: RequestUiOptions = DEFAULT_READ_UI_OPTIONS
  ): Promise<RagParams> {
    return requestWithUi(
      {
        url: `/admin_api/rag-param-themes/${encodeURIComponent(themeName)}`,
      },
      uiOptions
    );
  },

  async saveRagParamTheme(
    themeName: string,
    params: RagParams,
    uiOptions: RequestUiOptions = {}
  ): Promise<RagParamThemeSaveResponse> {
    return requestWithUi(
      {
        url: `/admin_api/rag-param-themes/${encodeURIComponent(themeName)}`,
        method: "POST",
        body: params,
      },
      uiOptions
    );
  },

  async applyRagParamTheme(
    themeName: string,
    uiOptions: RequestUiOptions = {}
  ): Promise<RagParamThemeApplyResponse> {
    return requestWithUi(
      {
        url: `/admin_api/rag-param-themes/${encodeURIComponent(themeName)}/apply`,
        method: "POST",
      },
      uiOptions
    );
  },

  async getSemanticGroups(
    uiOptions: RequestUiOptions = DEFAULT_READ_UI_OPTIONS
  ): Promise<SemanticGroupsResponse> {
    return requestWithUi(
      {
        url: "/admin_api/semantic-groups",
      },
      uiOptions
    );
  },

  async saveSemanticGroups(
    payload: SemanticGroupsResponse,
    uiOptions: RequestUiOptions = {}
  ): Promise<void> {
    await requestWithUi(
      {
        url: "/admin_api/semantic-groups",
        method: "POST",
        body: payload,
      },
      uiOptions
    );
  },

  async getThinkingChains(
    uiOptions: RequestUiOptions = DEFAULT_READ_UI_OPTIONS
  ): Promise<ThinkingChainsResponse> {
    return requestWithUi(
      {
        url: "/admin_api/thinking-chains",
      },
      uiOptions
    );
  },

  async saveThinkingChains(
    payload: ThinkingChainsResponse,
    uiOptions: RequestUiOptions = {}
  ): Promise<void> {
    await requestWithUi(
      {
        url: "/admin_api/thinking-chains",
        method: "POST",
        body: payload,
      },
      uiOptions
    );
  },

  async getAvailableClusters(
    uiOptions: RequestUiOptions = DEFAULT_READ_UI_OPTIONS
  ): Promise<string[]> {
    const response = await requestWithUi<AvailableClustersResponse>(
      {
        url: "/admin_api/available-clusters",
      },
      uiOptions
    );
    return response.clusters || [];
  },
};

