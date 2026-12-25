import { buildApp } from "./app.js";
import { buildDbPool } from "./db/pool.js";
import { runMigrations } from "./db/migrate.js";
import { PostgresDeliveriesRepository } from "./deliveries/postgres-repository.js";
import { HttpUserClient } from "./users/client.js";
import { DailyTranscriptProvider, TranscriptProvider } from "./transcripts/provider.js";
import {
  CloudflareWhisper,
  FallbackSpeechToText,
  OpenAICompatibleWhisper,
  RecordedAudioTranscriptProvider,
  S3AudioStore,
  SpeechToText,
} from "./transcripts/recorded-audio.js";
import { FallbackLlmClient, LlmClient, OpenAICompatibleLlmClient, fallbackLlmConfigFromEnv } from "./llm/client.js";
import { Fallback } from "./fallback/with-fallback.js";
import { createEmailSender } from "./email/brevo-sender.js";
import { HttpNotificationClient } from "./notifications/client.js";
import { buildDeliveryQueue } from "./queue/delivery-queue.js";
import { startWorker } from "./worker.js";
import { HttpAuditLogClient } from "./admin/audit-log-client.js";
import { logger } from "./logger.js";

const port = Number(process.env.PORT ?? 3010);
const webAppBaseUrl = process.env.WEB_APP_BASE_URL ?? "";

// fail closed, same philosophy as every other service's INTERNAL_SERVICE_TOKEN check -- an unset
// token would otherwise mean this service silently accepts any internal request
if (!process.env.INTERNAL_SERVICE_TOKEN) {
  logger.fatal("INTERNAL_SERVICE_TOKEN is not set, refusing to start");
  process.exit(1);
}

// "daily" (Daily's own transcripts) or "recordings": per-person audio files that LiveKit's
// Egress writes to the recordings bucket, transcribed with Cloudflare's Whisper
function buildTranscriptProvider(userClient: HttpUserClient): TranscriptProvider {
  const name = (process.env.TRANSCRIPT_PROVIDER || "daily").toLowerCase();
  if (name === "daily") return new DailyTranscriptProvider();
  if (name !== "recordings") {
    logger.fatal({ name }, "TRANSCRIPT_PROVIDER must be daily or recordings, refusing to start");
    process.exit(1);
  }
  const bucket = process.env.RECORDINGS_BUCKET;
  if (!bucket) {
    logger.fatal("RECORDINGS_BUCKET is not set, refusing to start");
    process.exit(1);
  }
  const store = new S3AudioStore({ bucket, endpoint: process.env.RECORDINGS_S3_ENDPOINT || undefined });
  return new RecordedAudioTranscriptProvider(store, buildSpeechToText(), (ids) => userClient.getNames(ids));
}

const logFallback = (what: string) => (err: unknown) =>
  logger.warn({ err: String(err).slice(0, 300) }, `${what} failed, using the fallback for a while`);

// WHISPER_FALLBACK_URL / LLM_FALLBACK_API_URL add a second provider (e.g. local whisper.cpp and
// Ollama) for when the main one fails, such as a free daily quota running out
function buildSpeechToText(): SpeechToText {
  const primary = new CloudflareWhisper();
  const fallbackUrl = process.env.WHISPER_FALLBACK_URL;
  return fallbackUrl
    ? new FallbackSpeechToText(new Fallback<SpeechToText>(primary, new OpenAICompatibleWhisper(fallbackUrl), logFallback("whisper")))
    : primary;
}

function buildLlmClient(): LlmClient {
  const primary = new OpenAICompatibleLlmClient();
  const fallbackConfig = fallbackLlmConfigFromEnv();
  return fallbackConfig
    ? new FallbackLlmClient(new Fallback<LlmClient>(primary, new OpenAICompatibleLlmClient(fallbackConfig), logFallback("llm")))
    : primary;
}

const dbPool = buildDbPool();
const deliveriesRepository = new PostgresDeliveriesRepository(dbPool);
const deliveryQueue = buildDeliveryQueue();

runMigrations(dbPool)
  .then(() => {
    const app = buildApp(
      deliveriesRepository,
      new HttpUserClient(),
      process.env.INTERNAL_SERVICE_TOKEN,
      deliveryQueue,
      new HttpAuditLogClient(),
    );

    // worker runs in-process alongside the Fastify server (documented in README) -- keeps
    // deployment to a single ECS task/service rather than standing up a separate worker fleet
    // for what's a modest job volume (one job per enabled participant per session)
    startWorker(deliveryQueue, {
      deliveriesRepository,
      transcriptProvider: buildTranscriptProvider(new HttpUserClient()),
      llmClient: buildLlmClient(),
      emailSender: createEmailSender(),
      notificationClient: new HttpNotificationClient(),
      userClient: new HttpUserClient(),
      webAppBaseUrl,
    });

    return app.listen({ port, host: "0.0.0.0" }).then(() => app.log.info({ port }, "ai-notes-service listening"));
  })
  .catch((err) => {
    logger.error({ err }, "ai-notes-service failed to start");
    process.exit(1);
  });
