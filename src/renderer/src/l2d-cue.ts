import type { TaskInfo } from '../../shared/types';
import { CueCooldown, TaskCues, type L2dCue } from '../../shared/l2d-cues';

/** 把任務的更新轉給畫面上那個節點的動態立繪(App 收到更新時呼叫,Portrait 訂閱)。沒有立繪在播就丟掉,不補播。 */
const cues = new TaskCues();
const cooldown = new CueCooldown();
/** 回傳有沒有真的播。 */
type Play = (cue: L2dCue) => boolean;
const players = new Map<string, Set<Play>>();

export const seedCues = (tasks: readonly TaskInfo[]): void => cues.seed(tasks);

export function cueTask(t: TaskInfo): void {
  const cue = cues.next(t);
  if (!cue) return;
  const now = performance.now();
  if (!cooldown.ready(t.agentId, cue, now)) return;
  let played = false;
  for (const play of players.get(t.agentId) ?? []) played = play(cue) || played;
  if (played) cooldown.played(t.agentId, cue, now);
}

export function onCue(agentId: string, play: Play): () => void {
  const set = players.get(agentId) ?? new Set<Play>();
  players.set(agentId, set.add(play));
  return () => { set.delete(play); if (!set.size && players.get(agentId) === set) players.delete(agentId); };
}
