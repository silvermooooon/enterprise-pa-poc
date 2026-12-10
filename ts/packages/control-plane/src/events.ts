export type UserEventType =
  | "connected"
  | "vm_state"
  | "approval_update"
  | "browser_state"
  | "schedule_run"
  | "thread_updated"
  | "file_updated"
  | "space_updated"
  | "connector_updated"
  | "settings_updated"
  | "memory_updated"
  | "dream_started"
  | "dream_completed"
  | "tracking_updated"
  | "outbox_dispatched"
  | "context_compacted"
  | "avatar_status"
  | "activity_created"
  | "activity_updated"
  | "activity_completed"
  | "worker_spawned"
  | "worker_step"
  | "worker_steered"
  | "worker_completed"
  | "worker_stopped"
  | "worker_failed"
  | "assistant_proactive_message";

export interface UserEventEnvelope {
  id: number;
  type: UserEventType;
  user_id: string;
  timestamp: string;
  data: Record<string, unknown>;
}

type Subscriber = (evt: UserEventEnvelope) => void;

/**
 * Per-user resumable SSE event bus with bounded replay buffer (for Last-Event-ID).
 * Supports Web, Desktop, and Mobile clients reconnecting seamlessly.
 */
export class UserEventBus {
  private nextId = 1;
  private buffers = new Map<string, UserEventEnvelope[]>();
  private subscribers = new Map<string, Set<Subscriber>>();
  private readonly maxBufferPerUser: number;

  constructor(maxBufferPerUser = 200) {
    this.maxBufferPerUser = maxBufferPerUser;
  }

  publish(userId: string, type: UserEventType, data: Record<string, unknown>): UserEventEnvelope {
    const evt: UserEventEnvelope = {
      id: this.nextId++,
      type,
      user_id: userId,
      timestamp: new Date().toISOString(),
      data,
    };
    let buf = this.buffers.get(userId);
    if (!buf) {
      buf = [];
      this.buffers.set(userId, buf);
    }
    buf.push(evt);
    if (buf.length > this.maxBufferPerUser) {
      buf.splice(0, buf.length - this.maxBufferPerUser);
    }
    const subs = this.subscribers.get(userId);
    if (subs) {
      for (const fn of subs) {
        try {
          fn(evt);
        } catch {}
      }
    }
    return evt;
  }

  getLatestEventId(userId: string): number {
    const buf = this.buffers.get(userId);
    if (!buf || buf.length === 0) return 0;
    return buf[buf.length - 1].id;
  }

  getSince(userId: string, lastEventId: number): UserEventEnvelope[] {
    const buf = this.buffers.get(userId);
    if (!buf || buf.length === 0) return [];
    return buf.filter((e) => e.id > lastEventId);
  }

  subscribe(userId: string, fn: Subscriber): () => void {
    let subs = this.subscribers.get(userId);
    if (!subs) {
      subs = new Set();
      this.subscribers.set(userId, subs);
    }
    subs.add(fn);
    return () => {
      const s = this.subscribers.get(userId);
      if (!s) return;
      s.delete(fn);
      if (s.size === 0) {
        this.subscribers.delete(userId);
      }
    };
  }

  activeUserIds(): string[] {
    return [...this.subscribers.keys()];
  }
}
