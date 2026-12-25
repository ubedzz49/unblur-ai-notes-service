import { FastifyInstance } from "fastify";
import { BoardBatch, BoardError, BoardService } from "./service.js";

// X-User-Id is set by the gateway (checked by app.ts's preHandler)
export function registerBoardRoutes(app: FastifyInstance, service: BoardService) {
  app.post<{ Params: { room: string }; Body: BoardBatch }>("/boards/:room/events", { bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
    try {
      const saved = await service.record(request.headers["x-user-id"] as string, request.params.room, request.body);
      return reply.code(202).send({ saved });
    } catch (err) {
      if (err instanceof BoardError) return reply.code(err.status).send({ error: err.message });
      throw err;
    }
  });
}
