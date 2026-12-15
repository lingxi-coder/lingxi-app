import type { TeamSummary } from './index.js';

/** The generation is a query hint only. Firestore independently verifies membership before publishing rows. */
export interface TeamListPreview {
  teams: (Pick<TeamSummary, 'id' | 'name'> & { generation?: number })[];
  selectedTeamId: string;
}

export interface TeamListCache {
  read(): (TeamListPreview & { expiresAt?: number }) | undefined;
  save(teams: TeamSummary[], selectedTeamId: string): void;
  select(id: string): void;
  clear(): void;
}

const previewLifetime = 5 * 60_000;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/u.test(id);

/** One signed-in owner per Firebase project. Missing or unavailable storage simply means a cold start. */
export function teamListCache(project: string, uid: string, storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): TeamListCache {
  const key = 'teams.switcher.v1.' + project;
  function readRecord() {
    const raw = storage.getItem(key);
    if (!raw) return;
    const data = JSON.parse(raw);
    if (data?.uid !== uid || !uid || !Number.isSafeInteger(data.savedAt) || !Array.isArray(data.teams)
      || data.teams.length > 20 || !validId(data.selectedTeamId)) return;
    const teams: TeamListPreview['teams'] = [];
    for (const item of data.teams) {
      if (!validId(item?.id) || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 256
        || teams.some(team => team.id === item.id)) return;
      const generation = Number.isSafeInteger(item.generation) && item.generation > 0 ? item.generation : undefined;
      teams.push({ id: item.id, name: item.name, generation });
    }
    if (!teams.some(team => team.id === data.selectedTeamId)) return;
    return { uid, savedAt: data.savedAt as number, selectedTeamId: data.selectedTeamId as string, teams };
  }
  function clear() {
    try { storage.removeItem(key); } catch { /* optional storage */ }
  }
  return {
    read() {
      try {
        const record = readRecord();
        if (!record || record.savedAt > Date.now()) { clear(); return; }
        // An expired selection can only be used if a fresh list confirms it.
        const expiresAt = record.savedAt + previewLifetime;
        if (expiresAt <= Date.now()) return { selectedTeamId: record.selectedTeamId, teams: [] };
        return { selectedTeamId: record.selectedTeamId, teams: record.teams, expiresAt };
      } catch { clear(); return; }
    },
    save(teams, selectedTeamId) {
      if (!teams.length || !selectedTeamId) { clear(); return; }
      try {
        storage.setItem(key, JSON.stringify({ uid, savedAt: Date.now(), selectedTeamId, teams: teams.map(({ id, name, generation }) => ({ id, name, generation })) }));
      } catch { clear(); }
    },
    select(id) {
      try {
        const record = readRecord();
        if (record?.teams.some(team => team.id === id)) storage.setItem(key, JSON.stringify({ ...record, selectedTeamId: id }));
      } catch { /* selection remains in memory */ }
    },
    clear,
  };
}
