// Turns a session's whiteboard log into the board replay for one clip: the board as it stood
// when the clip starts, then each change in the clip's window at its time from the clip start.

// An Excalidraw element: only the fields this code relies on are typed, the rest pass through.
export interface BoardElement {
  id: string;
  version: number;
  isDeleted?: boolean;
  [field: string]: unknown;
}

export interface BoardEvent {
  atMs: number;
  elements: BoardElement[];
}

export interface BoardFrame {
  // seconds from the start of the clip
  t: number;
  elements: BoardElement[];
}

export interface BoardTimeline {
  version: 1;
  initial: BoardElement[];
  frames: BoardFrame[];
}

// A freehand stroke is sent many times while it is drawn (each copy with more points); keeping
// only the newest copy per quarter second keeps the replay small and still looks live.
export const FRAME_MS = 250;

export function isBoardElement(value: unknown): value is BoardElement {
  if (!value || typeof value !== "object") return false;
  const el = value as { id?: unknown; version?: unknown };
  return typeof el.id === "string" && el.id.length > 0 && el.id.length <= 64 && typeof el.version === "number" && Number.isFinite(el.version);
}

// an element replaces what is known only when it is a newer version, the same rule the live board uses
function apply(scene: Map<string, BoardElement>, elements: BoardElement[]) {
  for (const el of elements) {
    const known = scene.get(el.id);
    if (!known || el.version > known.version) scene.set(el.id, el);
  }
}

// null when nothing was on the board during or before the clip
export function buildBoardTimeline(events: BoardEvent[], sessionStartMs: number, startSeconds: number, endSeconds: number): BoardTimeline | null {
  const windowStart = sessionStartMs + startSeconds * 1000;
  const windowEnd = sessionStartMs + endSeconds * 1000;
  const sorted = [...events].sort((a, b) => a.atMs - b.atMs);

  const before = new Map<string, BoardElement>();
  const buckets = new Map<number, Map<string, BoardElement>>();
  for (const event of sorted) {
    if (event.atMs >= windowEnd) break;
    if (event.atMs < windowStart) {
      apply(before, event.elements);
      continue;
    }
    const bucket = Math.floor((event.atMs - windowStart) / FRAME_MS);
    if (!buckets.has(bucket)) buckets.set(bucket, new Map());
    apply(buckets.get(bucket)!, event.elements);
  }

  const initial = [...before.values()].filter((el) => !el.isDeleted);
  const frames = [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([bucket, elements]) => ({ t: (bucket * FRAME_MS) / 1000, elements: [...elements.values()] }));
  if (initial.length === 0 && frames.every((f) => f.elements.every((el) => el.isDeleted))) return null;
  return { version: 1, initial, frames };
}
