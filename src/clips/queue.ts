import Queue from "bull";
import { logger } from "../logger.js";
import { ClipMaker, ClipNotReadyError } from "./maker.js";

export const CLIP_QUEUE_NAME = "ai-notes-clips";

export interface ClipJobData {
  clipId: string;
}

// same waiting pattern as the notes: recordings land a little after the room closes
export const CLIP_JOB_OPTIONS: Queue.JobOptions = {
  delay: 5_000,
  attempts: 6,
  backoff: { type: "exponential", delay: 15_000 },
  removeOnComplete: true,
};

export function buildClipQueue(): Queue.Queue<ClipJobData> {
  return new Queue<ClipJobData>(CLIP_QUEUE_NAME, {
    redis: {
      host: process.env.REDIS_HOST,
      port: Number(process.env.REDIS_PORT ?? 6379),
      password: process.env.REDIS_AUTH_TOKEN,
      tls: process.env.REDIS_TLS === "true" ? {} : undefined,
    },
  });
}

// one clip at a time: ffmpeg and the local models are heavy, and clips are not urgent
export function startClipWorker(queue: Queue.Queue<ClipJobData>, maker: ClipMaker): void {
  queue.process(1, async (job) => {
    const finalAttempt = (job.attemptsMade ?? 0) + 1 >= (job.opts.attempts ?? 1);
    try {
      await maker.make(job.data.clipId, finalAttempt);
    } catch (err) {
      if (err instanceof ClipNotReadyError) throw err;
      logger.error({ clipId: job.data.clipId, err }, "clip job crashed");
    }
  });
}
