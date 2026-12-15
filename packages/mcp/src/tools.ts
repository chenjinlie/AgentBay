import type { AgentBayLedger } from '@agentbay/core';

type Reader = Pick<AgentBayLedger, 'listAuthorizedProjects' | 'listProjectArchives' | 'lookupArchivedFile'>;

export function listArchives(ledger: Reader, projectId?: string) {
  if (projectId === undefined) {
    return {
      projectIds: ledger.listAuthorizedProjects(),
      message: '请显式传入 projectId 查看该项目的归档清单。',
    };
  }
  return ledger.listProjectArchives(projectId);
}

export function lookupFile(ledger: Reader, projectId: string, query: string) {
  return ledger.lookupArchivedFile(projectId, query);
}

export function rebuildProjectIndex(
  ledger: Pick<AgentBayLedger, 'rebuildArchiveIndexFromManifests'>,
  manifestDirs: string[],
): number {
  if (!Array.isArray(manifestDirs) || !manifestDirs.length ||
      manifestDirs.some(dir => typeof dir !== 'string' || !dir.trim())) {
    throw new Error('Explicit non-empty manifestDirs required');
  }
  return ledger.rebuildArchiveIndexFromManifests(manifestDirs);
}
