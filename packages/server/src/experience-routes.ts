// ---------------------------------------------------------------------------
// M8.4 W01 — internal M8 routes: ordinary memory admin commands, experience
// workbench, paired experiments, policies, and per-run usage explanation.
// Routes are registered under /api; admin/memory routes are guarded by the
// global onRequest hook in app.ts (ADMIN_ONLY_PREFIXES). Session usage routes
// are available to ordinary credentials but validated for session existence.
// ---------------------------------------------------------------------------
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  CalibrateExperienceInputSchema,
  CreateExperienceFromReleaseInputSchema,
  CreateExperienceInputSchema,
  CreateMemoryInputSchema,
  ExperienceDecisionInputSchema,
  ExperienceFeedbackInputSchema,
  ExperienceListQuerySchema,
  ExperiencePreferenceInputSchema,
  ExperimentCancelInputSchema,
  MemoryEditInputSchema,
  MemoryEffectiveQuerySchema,
  MemoryGovernInputSchema,
  MemoryImpactInputSchema,
  MemoryInheritInputSchema,
  MemoryListQuerySchema,
  MemoryPauseInputSchema,
  MemoryRemoveInputSchema,
  MemoryRenewInputSchema,
  MemoryReplaceInputSchema,
  MemoryResumeInputSchema,
  PreviewExperienceInputSchema,
  PurgeExperienceInputSchema,
  PutExperiencePolicyInputSchema,
  ReviseExperienceInputSchema,
  StartExperimentInputSchema,
  StopAllExperiencesInputSchema,
} from "@reprise-lab/protocol";
import type { AgentService } from "@reprise-lab/runtime";

export interface ExperienceRouteHelpers {
  sendError(reply: FastifyReply, err: unknown): unknown;
  invalid(message: string): Error;
}

type Handler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

interface ParseOutcome<T> {
  success: boolean;
  data?: T;
  error?: { issues?: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey>; message?: string }> };
}

/** Structural view of a protocol zod schema (server does not depend on zod directly). */
interface SchemaLike<T> {
  safeParse(input: unknown): ParseOutcome<T>;
}

function parseWith<T>(schema: SchemaLike<T>, raw: unknown): { ok: true; data: T } | { ok: false; error: string } {
  const result = schema.safeParse(raw ?? {});
  if (result.success && result.data !== undefined) return { ok: true, data: result.data };
  const issue = result.error?.issues?.[0];
  const path = issue?.path?.length ? `${issue.path.map(String).join(".")}: ` : "";
  return { ok: false, error: `${path}${issue?.message ?? "invalid"}` };
}

export function registerExperienceRoutes(app: FastifyInstance, runtime: AgentService, helpers: ExperienceRouteHelpers): void {
  const { sendError } = helpers;

  const wrap =
    (fn: Handler): Handler =>
    async (request, reply) => {
      try {
        return await fn(request, reply);
      } catch (err) {
        return sendError(reply, err);
      }
    };

  const body = <T>(schema: SchemaLike<T>, raw: unknown): { ok: true; data: T } | { ok: false; error: Error } => {
    const parsed = parseWith(schema, raw);
    if (!parsed.ok) return { ok: false, error: new Error(parsed.error) };
    return { ok: true, data: parsed.data };
  };

  // -------------------------------------------------------------------------
  // Ordinary memory (M8.1)
  // -------------------------------------------------------------------------

  app.get(
    "/api/memory",
    wrap(async (request, reply) => {
      const parsed = body(MemoryListQuerySchema, request.query);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      return runtime.listMemories(parsed.data);
    }),
  );

  app.get(
    "/api/memory/effective",
    wrap(async (request, reply) => {
      const query = (request.query ?? {}) as Record<string, unknown>;
      const rawScenario = typeof query.scenarioId === "string" && query.scenarioId.trim() ? query.scenarioId.trim() : null;
      const parsed = body(MemoryEffectiveQuerySchema, { scenarioId: rawScenario });
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      return runtime.getEffectiveMemory(parsed.data.scenarioId ?? null);
    }),
  );

  app.get(
    "/api/memory/:id",
    wrap(async (request) => {
      const { id } = request.params as { id: string };
      return runtime.getMemory(id);
    }),
  );

  app.post(
    "/api/memory",
    wrap(async (request, reply) => {
      const parsed = body(CreateMemoryInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      const created = await runtime.createMemory(parsed.data);
      reply.code(201);
      return created;
    }),
  );

  app.post(
    "/api/memory/:id/impact",
    wrap(async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = body(MemoryImpactInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      return runtime.previewMemoryImpact(id, parsed.data);
    }),
  );

  const memoryCommands: Array<{ action: string; schema: SchemaLike<unknown>; run: (id: string, input: never) => Promise<unknown> }> = [
    { action: "edit", schema: MemoryEditInputSchema, run: (id, input) => runtime.editMemory(id, input) },
    { action: "govern", schema: MemoryGovernInputSchema, run: (id, input) => runtime.governMemory(id, input) },
    { action: "pause", schema: MemoryPauseInputSchema, run: (id, input) => runtime.pauseMemory(id, input) },
    { action: "resume", schema: MemoryResumeInputSchema, run: (id, input) => runtime.resumeMemory(id, input) },
    { action: "replace", schema: MemoryReplaceInputSchema, run: (id, input) => runtime.replaceMemory(id, input) },
    { action: "renew", schema: MemoryRenewInputSchema, run: (id, input) => runtime.renewMemory(id, input) },
    { action: "inherit", schema: MemoryInheritInputSchema, run: (id, input) => runtime.inheritMemory(id, input) },
    { action: "remove", schema: MemoryRemoveInputSchema, run: (id, input) => runtime.removeMemory(id, input) },
  ];
  for (const cmd of memoryCommands) {
    app.post(
      `/api/memory/:id/${cmd.action}`,
      wrap(async (request, reply) => {
        const { id } = request.params as { id: string };
        const parsed = body(cmd.schema, request.body);
        if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
        return cmd.run(id, parsed.data as never);
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Experience workbench (M8.2–M8.4)
  // -------------------------------------------------------------------------

  app.get(
    "/api/experiences",
    wrap(async (request, reply) => {
      const parsed = body(ExperienceListQuerySchema, request.query);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      return runtime.listExperiences(parsed.data);
    }),
  );

  app.post(
    "/api/experiences",
    wrap(async (request, reply) => {
      const parsed = body(CreateExperienceInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      const created = await runtime.createExperience(parsed.data);
      reply.code(201);
      return created;
    }),
  );

  app.post(
    "/api/experiences/from-release",
    wrap(async (request, reply) => {
      const parsed = body(CreateExperienceFromReleaseInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      const created = await runtime.createExperienceFromRelease(parsed.data);
      reply.code(201);
      return created;
    }),
  );

  app.get(
    "/api/experiences/:id",
    wrap(async (request) => {
      const { id } = request.params as { id: string };
      return runtime.getExperience(id);
    }),
  );

  app.post(
    "/api/experiences/:id/versions",
    wrap(async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = body(ReviseExperienceInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      const created = await runtime.reviseExperience(id, parsed.data);
      reply.code(201);
      return created;
    }),
  );

  app.get(
    "/api/experiences/:id/versions/:vid",
    wrap(async (request) => {
      const { id, vid } = request.params as { id: string; vid: string };
      return runtime.getExperienceVersion(id, vid);
    }),
  );

  app.post(
    "/api/experiences/:id/calibrate",
    wrap(async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = body(CalibrateExperienceInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      return runtime.calibrateExperience(id, parsed.data);
    }),
  );

  app.post(
    "/api/experiences/:id/preview",
    wrap(async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = body(PreviewExperienceInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      return runtime.previewExperience(id, parsed.data);
    }),
  );

  app.post(
    "/api/experiences/:id/experiments",
    wrap(async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = body(StartExperimentInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      const view = await runtime.startExperiment(id, parsed.data);
      reply.code(202);
      return view;
    }),
  );

  app.get(
    "/api/experience-experiments/:id",
    wrap(async (request) => {
      const { id } = request.params as { id: string };
      return runtime.getExperiment(id);
    }),
  );

  app.post(
    "/api/experience-experiments/:id/cancel",
    wrap(async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = body(ExperimentCancelInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      return runtime.cancelExperiment(id, parsed.data);
    }),
  );

  for (const action of ["approve", "reject", "pause", "resume", "revoke"] as const) {
    app.post(
      `/api/experiences/:id/${action}`,
      wrap(async (request, reply) => {
        const { id } = request.params as { id: string };
        const parsed = body(ExperienceDecisionInputSchema, request.body);
        if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
        return runtime.decideExperience(id, action, parsed.data);
      }),
    );
  }

  app.post(
    "/api/experiences/:id/purge-preview",
    wrap(async (request) => {
      const { id } = request.params as { id: string };
      return runtime.previewExperiencePurge(id);
    }),
  );

  app.post(
    "/api/experiences/:id/purge",
    wrap(async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = body(PurgeExperienceInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      return runtime.purgeExperience(id, parsed.data);
    }),
  );

  // -------------------------------------------------------------------------
  // Policies (C04)
  // -------------------------------------------------------------------------

  app.post(
    "/api/experience-policies/stop-all",
    wrap(async (request, reply) => {
      const parsed = body(StopAllExperiencesInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      return runtime.stopAllExperiences(parsed.data);
    }),
  );

  app.get(
    "/api/experience-policies/:scenarioId",
    wrap(async (request) => {
      const { scenarioId } = request.params as { scenarioId: string };
      return runtime.getExperiencePolicy(scenarioId);
    }),
  );

  app.put(
    "/api/experience-policies/:scenarioId",
    wrap(async (request, reply) => {
      const { scenarioId } = request.params as { scenarioId: string };
      const parsed = body(PutExperiencePolicyInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      return runtime.putExperiencePolicy(scenarioId, parsed.data);
    }),
  );

  // -------------------------------------------------------------------------
  // Session participants: usage explanation, next-turn preference, feedback
  // -------------------------------------------------------------------------

  app.get(
    "/api/sessions/:sid/runs/:rid/experience-use",
    wrap(async (request) => {
      const { sid, rid } = request.params as { sid: string; rid: string };
      return runtime.getExperienceUse(sid, rid);
    }),
  );

  app.put(
    "/api/sessions/:sid/experience-preference",
    wrap(async (request, reply) => {
      const { sid } = request.params as { sid: string };
      const parsed = body(ExperiencePreferenceInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      return runtime.putExperiencePreference(sid, parsed.data);
    }),
  );

  app.put(
    "/api/sessions/:sid/runs/:rid/experience-feedback",
    wrap(async (request, reply) => {
      const { sid, rid } = request.params as { sid: string; rid: string };
      const parsed = body(ExperienceFeedbackInputSchema, request.body);
      if (!parsed.ok) return sendError(reply, helpers.invalid(parsed.error.message));
      return runtime.putExperienceFeedback(sid, rid, parsed.data);
    }),
  );
}
