import { FastifyInstance, FastifyReply } from "fastify";
import { ClipError, ClipService } from "./service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof ClipError) return reply.code(err.status).send({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  throw err;
}

// User routes for answer clips; X-User-Id is set by the gateway (checked by app.ts's preHandler).
export function registerClipRoutes(app: FastifyInstance, service: ClipService) {
  const caller = (headers: Record<string, unknown>) => headers["x-user-id"] as string;

  app.post<{ Body: { bookingId?: unknown } }>("/clips", async (request, reply) => {
    const bookingId = request.body?.bookingId;
    if (typeof bookingId !== "string" || !UUID.test(bookingId)) return reply.code(400).send({ error: "bookingId is required" });
    try {
      return reply.code(202).send(await service.share(caller(request.headers), bookingId));
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get("/clips/mine", async (request) => service.mine(caller(request.headers)));

  app.post<{ Body: { doubtId?: unknown; text?: unknown; expertiseLevelIds?: unknown; limit?: unknown } }>("/clips/similar", async (request, reply) => {
    const { doubtId, text, expertiseLevelIds } = request.body ?? {};
    if (doubtId !== undefined && (typeof doubtId !== "string" || !UUID.test(doubtId))) return reply.code(400).send({ error: "doubtId must be a uuid" });
    if (doubtId === undefined && (typeof text !== "string" || !Array.isArray(expertiseLevelIds) || !expertiseLevelIds.every((l) => typeof l === "string" && UUID.test(l)))) {
      return reply.code(400).send({ error: "send a doubtId, or text and expertiseLevelIds" });
    }
    const limit = Math.min(Math.max(Number(request.body?.limit) || 3, 1), 6);
    try {
      return { clips: await service.similar(caller(request.headers), { doubtId: doubtId as string | undefined, text: text as string, expertiseLevelIds: expertiseLevelIds as string[] }, limit) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>("/clips/:id", async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error: "clip not found" });
    try {
      return await service.detail(caller(request.headers), request.params.id);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/clips/:id/unlock", async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error: "clip not found" });
    try {
      return await service.unlock(caller(request.headers), request.params.id);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>("/clips/:id/audio", async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error: "clip not found" });
    try {
      const audio = await service.audio(caller(request.headers), request.params.id);
      return reply.header("content-type", "audio/ogg").header("cache-control", "private, max-age=3600").send(Buffer.from(audio));
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>("/clips/:id/board", async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error: "clip not found" });
    try {
      const board = await service.board(caller(request.headers), request.params.id);
      return reply.header("content-type", "application/json").header("cache-control", "private, max-age=3600").send(Buffer.from(board));
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>("/clips/:id", async (request, reply) => {
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error: "clip not found" });
    try {
      await service.withdraw(caller(request.headers), request.params.id);
      return reply.code(204).send();
    } catch (err) {
      return fail(reply, err);
    }
  });
}
