import Queue from "bull";

export const QUEUE_NAME = "ai-notes-delivery";

export interface DeliveryJobData {
  deliveryId: string;
  providerRoomId?: string;
}

// A session's recordings land in the bucket a few seconds after the room closes, and a long one
// takes a while to upload, so a job that finds no recording yet waits and tries again: after
// 20 s, then 15 s doubling (15 s, 30 s, 1 min ... 16 min), about half an hour in all, before
// the delivery is marked failed.
export const DELIVERY_JOB_OPTIONS: Queue.JobOptions = {
  delay: 20_000,
  attempts: 8,
  backoff: { type: "exponential", delay: 15_000 },
  removeOnComplete: true,
};

// reuses doubt-service's ElastiCache Redis connection env-var pattern (host/port/auth/tls) --
// same cluster, new queue name, so this doesn't need its own Redis instance provisioned
export function buildDeliveryQueue(): Queue.Queue<DeliveryJobData> {
  return new Queue<DeliveryJobData>(QUEUE_NAME, {
    redis: {
      host: process.env.REDIS_HOST,
      port: Number(process.env.REDIS_PORT ?? 6379),
      password: process.env.REDIS_AUTH_TOKEN,
      tls: process.env.REDIS_TLS === "true" ? {} : undefined,
    },
  });
}
