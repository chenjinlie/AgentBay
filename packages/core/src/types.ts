export type ToolId = 'antigravity' | 'codex' | 'workbuddy' | 'workspace';
export type RiskTier = 'safe' | 'confirm' | 'history' | 'protected';

export interface AdapterCapabilities {
  canNativeRename: boolean;
  canInferWorkspace: boolean;
  canParseBlobs: boolean;
  canDetectLocks: boolean;
}

export interface ScanItem {
  itemId: string;
  toolId: ToolId;
  path: string;
  displayPath?: string;
  projectIds?: string[];
  sizeBytes: number;
  fileCount?: number;
  isDirectoryGroup?: boolean;
  isWorkspaceFile?: boolean;
  additionalSessionIds?: string[];
  readOnlyEvidence?: boolean;
  riskTier: RiskTier;
  category: string;
  projectId?: string;
  sessionId?: string;
  locked: boolean;
  modifiedAt?: string;
  scanIdentity?: string; // Private file identity at selection time, never a client input.
  unarchivedWarning?: boolean;
  staleArchive?: boolean;
  copyUnavailable?: boolean;
}

export interface SessionRecord {
  createdAt?: string;
  firstMessageAt?: string;
  lastMessageAt?: string;
  dateSource?: 'first-message' | 'last-message' | 'created-meta' | 'unknown';
  sessionId: string;
  toolId: ToolId;
  canonicalTitle: string;
  nativeTitle: string;
  /** True when the displayed title was explicitly confirmed by a rename. */
  titleConfirmed?: boolean;
  suggestedTopic?: string;
  isLocalAlias: boolean;
  projectIds: string[];
  updatedAt: string;
  locked: boolean;
  isSubagent?: boolean;
}

export interface ProjectMapping {
  projectId: string;
  name: string;
  workspacePath?: string;
  archiveTargetDir?: string;
}

export interface ArchiveRequest {
  itemIds: string[];
  targetDir: string;
  projectId: string;
  onConflict?: 'version' | 'skip';
  writeRedirectStub?: boolean;
  trashSourceAfterVerify?: boolean;
  copyNotificationPrefix?: string;
}

export interface ArchiveManifestEntry {
  originalPath: string;
  archivedPath: string;
  sha256: string;
  archivedAt: string;
  toolId: ToolId;
  sessionId?: string;
  projectId: string;
}

export interface LedgerEntry {
  id: string;
  opType: 'archive_copy' | 'trash_clean' | 'rename';
  itemId?: string;
  sourcePath: string;
  targetPath?: string;
  sha256?: string;
  status: 'pending' | 'completed' | 'failed' | 'skipped';
  error?: string;
  createdAt: string;
}

export interface DryRunPlan {
  planId: string;
  createdAt: string;
  items: Array<{
    itemId: string;
    action: 'archive_copy' | 'trash_clean' | 'skip' | 'reject';
    riskTier: RiskTier;
    reason: string;
    sizeBytes: number;
    targetPath?: string;
  }>;
}

export type SessionAliasRecord = Pick<SessionRecord,
  'toolId' | 'sessionId' | 'canonicalTitle' | 'nativeTitle' | 'isLocalAlias' | 'updatedAt'>;

export interface HandoffCard {
  originals?: Array<{ location: string; state: 'available' | 'missing' | 'unavailable' }>;
  unavailableArchives?: string[];
  project?: ProjectMapping;
  projectIds: string[];
  sessionId: string;
  toolId: ToolId;
  title: string;
  summary: string;
  decisions: string[];
  todos: string[];
  archivedFiles: Array<{ name: string; archivedPath: string }>;
}

export interface ToolAdapter {
  readonly toolId: ToolId;
  readonly capabilities: AdapterCapabilities;
  scan(): Promise<ScanItem[]>;
  listSessions(): Promise<SessionRecord[]>;
  isLocked(targetPath: string): Promise<boolean>;
}
