/**
 * L2D 立繪的自動反應:節點收到指令(order)、任務正常完成(done)。純邏輯,不碰畫面與播放器。
 * 只看任務的更新,不用時間判斷新舊(瀏覽器版的時鐘可能和主控台不同)。
 */
import type { TaskInfo } from './types';
import { isWorkTask } from './node-stats.ts';

export type L2dCue = 'order' | 'done';

/** 同一個節點的同一種反應,播過之後多久內不再播(毫秒)。 */
export const CUE_COOLDOWN: Record<L2dCue, number> = { order: 30000, done: 60000 };

type CueTask = Pick<TaskInfo, 'id' | 'status' | 'endedAt' | 'source' | 'from'>;

/** 從任務的更新找出「剛開始」與「剛完成」。同一個任務各只算一次;失敗、中斷不算完成。 */
export class TaskCues {
  private known = new Map<string, 'open' | 'done'>();
  private seeded = false;
  readonly max: number;
  constructor(max = 2000) { this.max = max; }

  /** 打開主控台(或瀏覽器重新連線)時已經有的任務:記下來,不算剛開始,也不補播完成。 */
  seed(tasks: readonly CueTask[]): void {
    for (const t of tasks) this.note(t);
    this.seeded = true;
  }

  next(t: CueTask): L2dCue | null {
    const was = this.known.get(t.id);
    this.note(t);
    // 主控台自己發出的請求(封存、判例、草稿、流程)與會議發言不算
    if (!this.seeded || !isWorkTask(t) || t.from?.meeting) return null;
    if (was === undefined) return t.endedAt === null ? 'order' : null;
    return was === 'open' && t.status === 'done' ? 'done' : null;
  }

  private note(t: CueTask): void {
    // 失聯的任務之後可能恢復成進行中,所以只有完成才定案
    if (this.known.get(t.id) !== 'done') this.known.set(t.id, t.status === 'done' ? 'done' : 'open');
    if (this.known.size > this.max) this.known.delete(this.known.keys().next().value!);
  }
}

/** 冷卻:只有真的播了才開始算。 */
export class CueCooldown {
  private at = new Map<string, number>();
  ready(agentId: string, cue: L2dCue, now: number): boolean {
    const last = this.at.get(`${cue}:${agentId}`);
    return last === undefined || now - last >= CUE_COOLDOWN[cue];
  }
  played(agentId: string, cue: L2dCue, now: number): void { this.at.set(`${cue}:${agentId}`, now); }
}
