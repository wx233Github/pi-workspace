import { randomUUID } from 'node:crypto';

type Cursor = { epoch: string; sequence: number };
type Entry<T> = { sequence: number; value: T };

/** 保存单个事件流的有限历史；进程重启后旧游标必须走快照。 */
export class EventJournal<T> {
  private readonly epoch = randomUUID();
  private sequence = 0;
  private readonly entries: Entry<T>[] = [];
  private readonly capacity: number;

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Invalid journal capacity');
    this.capacity = capacity;
  }

  get cursor(): Cursor {
    return { epoch: this.epoch, sequence: this.sequence };
  }

  /** 发布事件并返回其流内序号。 */
  append(value: T): Entry<T> {
    const entry = { sequence: ++this.sequence, value };
    this.entries.push(entry);
    // ponytail: 小窗口直接移除最旧条目；窗口显著增大时再换环形队列。
    if (this.entries.length > this.capacity) this.entries.shift();
    return { ...entry };
  }

  /** 返回游标之后的完整历史，无法完整回放时返回 null。 */
  replay(after: Cursor): Entry<T>[] | null {
    if (after.epoch !== this.epoch || !Number.isSafeInteger(after.sequence)
      || after.sequence < this.sequence - this.entries.length || after.sequence > this.sequence) return null;
    return this.entries.slice(after.sequence - (this.sequence - this.entries.length)).map((entry) => ({ ...entry }));
  }
}
