// 无限画布：节点式创作空间。文生图走 ctx.tool.generate_media（Muse 生图）；
// 图生图 / 文生视频 / 图生视频走 ctx.agent.spawnTask，由 Muse 的媒体生成能力
// 完成生成后回调 completeGeneration 把结果回填到节点。不接第三方生成 API。
import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq, inArray } from "drizzle-orm";
import { contracts } from "@space/privileged";
import * as schema from "./schema";

export const paramsSchema = z.object({
  ratio: z.enum(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]).default("9:16"),
  duration: z.number().int().min(3).max(30).default(5),
  resolution: z.enum(["720p", "1080p"]).default("720p"),
  mode: z.enum(["reference", "first_last"]).default("first_last"),
});
export type NodeParams = z.infer<typeof paramsSchema>;

const viewportSchema = z.object({
  x: z.number(),
  y: z.number(),
  scale: z.number().min(0.1).max(3),
});

const nodeInputSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.enum(["text", "image", "video"]),
  x: z.number(),
  y: z.number(),
  w: z.number().min(180).max(640),
  title: z.string().max(80),
  prompt: z.string().max(4000),
  params: paramsSchema,
});

const boardOut = z.object({
  id: z.string(),
  title: z.string(),
  viewport: viewportSchema,
  updatedAt: z.string(),
});

const nodeOut = z.object({
  id: z.string(),
  type: z.enum(["text", "image", "video"]),
  x: z.number(),
  y: z.number(),
  w: z.number(),
  title: z.string(),
  prompt: z.string(),
  params: paramsSchema,
  mediaUrl: z.string().nullable(),
  mediaContentType: z.string().nullable(),
  status: z.enum(["idle", "generating", "done", "failed"]),
  error: z.string().nullable(),
  updatedAt: z.string(),
});

function parseParams(raw: string): NodeParams {
  try {
    return paramsSchema.parse(JSON.parse(raw));
  } catch {
    return paramsSchema.parse({});
  }
}

function parseViewport(raw: string) {
  try {
    return viewportSchema.parse(JSON.parse(raw));
  } catch {
    return { x: 0, y: 0, scale: 1 };
  }
}

async function boardRow(ctx: Ctx, boardId: string) {
  const db = ctx.db<typeof schema>();
  const [row] = await db.select().from(schema.boards).where(eq(schema.boards.id, boardId));
  if (!row) throw new Error("画布不存在，可能已被删除。");
  return row;
}

async function nodeRow(ctx: Ctx, nodeId: string) {
  const db = ctx.db<typeof schema>();
  const [row] = await db.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
  if (!row) throw new Error("节点不存在，可能已被删除。");
  return row;
}

function extOf(contentType: string): string {
  if (contentType.includes("png")) return "png";
  if (contentType.includes("webp")) return "webp";
  if (contentType.includes("mp4")) return "mp4";
  if (contentType.includes("webm")) return "webm";
  if (contentType.includes("quicktime")) return "mov";
  return "jpg";
}

export const Actions = {
  listBoards: defineAction({
    description: "列出全部画布（按最近更新排序）。",
    request: z.object({}),
    response: z.object({ boards: z.array(boardOut) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.boards)
        .orderBy(desc(schema.boards.updatedAt));
      return {
        boards: rows.map((r) => ({
          id: r.id,
          title: r.title,
          viewport: parseViewport(r.viewport),
          updatedAt: r.updatedAt.toISOString(),
        })),
      };
    },
  }),

  createBoard: defineAction({
    description: "新建一块空白画布。",
    request: z.object({ title: z.string().trim().min(1).max(60).default("未命名画布") }),
    response: z.object({ board: boardOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const id = crypto.randomUUID();
      const now = new Date();
      await db.insert(schema.boards).values({
        id,
        title: args.title,
        viewport: JSON.stringify({ x: 0, y: 0, scale: 1 }),
        createdAt: now,
        updatedAt: now,
      });
      ctx.invalidateQueries();
      return {
        board: { id, title: args.title, viewport: { x: 0, y: 0, scale: 1 }, updatedAt: now.toISOString() },
      };
    },
  }),

  renameBoard: defineAction({
    description: "重命名画布。",
    request: z.object({ boardId: z.string(), title: z.string().trim().min(1).max(60) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await boardRow(ctx, args.boardId);
      await db
        .update(schema.boards)
        .set({ title: args.title, updatedAt: new Date() })
        .where(eq(schema.boards.id, args.boardId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteBoard: defineAction({
    description: "删除画布及其全部节点、连线与生成记录。",
    request: z.object({ boardId: z.string() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await boardRow(ctx, args.boardId);
      await db.delete(schema.generations).where(eq(schema.generations.boardId, args.boardId));
      await db.delete(schema.jobs).where(eq(schema.jobs.boardId, args.boardId));
      await db.delete(schema.edges).where(eq(schema.edges.boardId, args.boardId));
      await db.delete(schema.nodes).where(eq(schema.nodes.boardId, args.boardId));
      await db.delete(schema.boards).where(eq(schema.boards.id, args.boardId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getBoard: defineAction({
    description: "读取一块画布的节点、连线、生成历史与进行中的任务。",
    request: z.object({ boardId: z.string() }),
    response: z.object({
      board: boardOut,
      nodes: z.array(nodeOut),
      edges: z.array(
        z.object({ id: z.string(), fromNode: z.string(), toNode: z.string(), sort: z.number() }),
      ),
      generations: z.array(
        z.object({
          id: z.string(),
          nodeId: z.string(),
          url: z.string(),
          contentType: z.string(),
          prompt: z.string(),
          createdAt: z.string(),
        }),
      ),
      activeJobs: z.array(
        z.object({ id: z.string(), nodeId: z.string(), kind: z.enum(["image", "video"]), createdAt: z.string() }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const board = await boardRow(ctx, args.boardId);
      const nodeRows = await db
        .select()
        .from(schema.nodes)
        .where(eq(schema.nodes.boardId, args.boardId))
        .orderBy(asc(schema.nodes.createdAt));
      const edgeRows = await db
        .select()
        .from(schema.edges)
        .where(eq(schema.edges.boardId, args.boardId))
        .orderBy(asc(schema.edges.sort), asc(schema.edges.createdAt));
      const genRows = await db
        .select()
        .from(schema.generations)
        .where(eq(schema.generations.boardId, args.boardId))
        .orderBy(desc(schema.generations.createdAt))
        .limit(240);
      const jobRows = await db
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.boardId, args.boardId))
        .orderBy(desc(schema.jobs.createdAt))
        .limit(40);

      const nodes = await Promise.all(
        nodeRows.map(async (r) => ({
          id: r.id,
          type: r.type,
          x: r.x,
          y: r.y,
          w: r.w,
          title: r.title,
          prompt: r.prompt,
          params: parseParams(r.params),
          mediaUrl: r.mediaBlobKey ? await ctx.blobs.getUrl(r.mediaBlobKey) : null,
          mediaContentType: r.mediaContentType,
          status: r.status,
          error: r.error,
          updatedAt: r.updatedAt.toISOString(),
        })),
      );
      const generations = await Promise.all(
        genRows.map(async (r) => ({
          id: r.id,
          nodeId: r.nodeId,
          url: await ctx.blobs.getUrl(r.blobKey),
          contentType: r.contentType,
          prompt: r.prompt,
          createdAt: r.createdAt.toISOString(),
        })),
      );
      return {
        board: {
          id: board.id,
          title: board.title,
          viewport: parseViewport(board.viewport),
          updatedAt: board.updatedAt.toISOString(),
        },
        nodes,
        edges: edgeRows.map((r) => ({ id: r.id, fromNode: r.fromNode, toNode: r.toNode, sort: r.sort })),
        generations,
        activeJobs: jobRows
          .filter((j) => j.status === "pending")
          .map((j) => ({ id: j.id, nodeId: j.nodeId, kind: j.kind, createdAt: j.createdAt.toISOString() })),
      };
    },
  }),

  saveCanvas: defineAction({
    description: "保存画布布局：节点位置/提示词/参数、连线与视口（不覆盖生成状态与媒体）。",
    request: z.object({
      boardId: z.string(),
      viewport: viewportSchema,
      nodes: z.array(nodeInputSchema).max(300),
      edges: z
        .array(
          z.object({
            id: z.string().min(1).max(64),
            fromNode: z.string().max(64),
            toNode: z.string().max(64),
            sort: z.number().int(),
          }),
        )
        .max(600),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await boardRow(ctx, args.boardId);
      const now = new Date();
      const existing = await db
        .select({ id: schema.nodes.id })
        .from(schema.nodes)
        .where(eq(schema.nodes.boardId, args.boardId));
      const keep = new Set(args.nodes.map((n) => n.id));
      const removed = existing.map((r) => r.id).filter((id) => !keep.has(id));
      if (removed.length) {
        await db.delete(schema.generations).where(inArray(schema.generations.nodeId, removed));
        await db.delete(schema.nodes).where(inArray(schema.nodes.id, removed));
      }
      for (const n of args.nodes) {
        await db
          .insert(schema.nodes)
          .values({
            id: n.id,
            boardId: args.boardId,
            type: n.type,
            x: n.x,
            y: n.y,
            w: n.w,
            title: n.title,
            prompt: n.prompt,
            params: JSON.stringify(n.params),
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: schema.nodes.id,
            set: {
              x: n.x,
              y: n.y,
              w: n.w,
              title: n.title,
              prompt: n.prompt,
              params: JSON.stringify(n.params),
              updatedAt: now,
            },
          });
      }
      await db.delete(schema.edges).where(eq(schema.edges.boardId, args.boardId));
      const validEdges = args.edges.filter((e) => keep.has(e.fromNode) && keep.has(e.toNode));
      for (const e of validEdges) {
        await db.insert(schema.edges).values({
          id: e.id,
          boardId: args.boardId,
          fromNode: e.fromNode,
          toNode: e.toNode,
          sort: e.sort,
          createdAt: now,
        });
      }
      await db
        .update(schema.boards)
        .set({ viewport: JSON.stringify(args.viewport), updatedAt: now })
        .where(eq(schema.boards.id, args.boardId));
      return { ok: true };
    },
  }),

  uploadNodeImage: defineAction({
    description: "把用户上传的图片设为图片节点的当前媒体，并记入节点历史。",
    request: z.object({
      nodeId: z.string(),
      dataBase64: z.string().max(11_000_000),
      contentType: z.string().max(60),
    }),
    response: z.object({ ok: z.boolean(), mediaUrl: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await nodeRow(ctx, args.nodeId);
      if (!args.contentType.startsWith("image/")) throw new Error("只能上传图片文件。");
      const key = `uploads/${args.nodeId}-${Date.now()}.${extOf(args.contentType)}`;
      const bytes = Uint8Array.from(atob(args.dataBase64), (c) => c.charCodeAt(0));
      await ctx.blobs.put(key, bytes, { contentType: args.contentType });
      const now = new Date();
      await db
        .update(schema.nodes)
        .set({ mediaBlobKey: key, mediaContentType: args.contentType, status: "done", error: null, updatedAt: now })
        .where(eq(schema.nodes.id, args.nodeId));
      await db.insert(schema.generations).values({
        id: crypto.randomUUID(),
        boardId: node.boardId,
        nodeId: args.nodeId,
        blobKey: key,
        contentType: args.contentType,
        prompt: "（上传的图片）",
        params: node.params,
        createdAt: now,
      });
      ctx.invalidateQueries();
      return { ok: true, mediaUrl: await ctx.blobs.getUrl(key) };
    },
  }),

  generate: defineAction({
    description:
      "对图片/视频节点发起生成：文生图直接调用 Muse 生图；图生图、文生视频、图生视频派发 Muse 生成任务，完成后回填节点。",
    request: z.object({
      nodeId: z.string(),
      references: z
        .array(
          z.object({
            role: z.enum(["first", "last", "reference"]),
            dataBase64: z.string().max(2_600_000),
            contentType: z.string().max(60),
          }),
        )
        .max(6)
        .default([]),
    }),
    response: z.object({
      mode: z.enum(["direct", "task"]),
      jobId: z.string().nullable(),
    }),
    privileged: [contracts.writeGenInputs],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const node = await nodeRow(ctx, args.nodeId);
      if (node.type === "text") throw new Error("文字节点不能生成，请连到图片或视频节点。");
      if (node.status === "generating") throw new Error("这个节点正在生成中，等它完成再试。");
      const params = parseParams(node.params);

      // 上游文字节点拼进提示词（即梦式：文字连入即作为描述）
      const inEdges = await db
        .select()
        .from(schema.edges)
        .where(eq(schema.edges.toNode, args.nodeId))
        .orderBy(asc(schema.edges.sort), asc(schema.edges.createdAt));
      const upstreamTexts: string[] = [];
      for (const e of inEdges) {
        const [up] = await db.select().from(schema.nodes).where(eq(schema.nodes.id, e.fromNode));
        if (up?.type === "text" && up.prompt.trim()) upstreamTexts.push(up.prompt.trim());
      }
      const prompt = [...upstreamTexts, node.prompt.trim()].filter(Boolean).join("\n");
      const refs = args.references;
      if (!prompt && refs.length === 0) {
        throw new Error("先写提示词，或连入一张参考图再生成。");
      }

      const now = new Date();
      await db
        .update(schema.nodes)
        .set({ status: "generating", error: null, updatedAt: now })
        .where(eq(schema.nodes.id, args.nodeId));
      ctx.invalidateQueries();

      // 文生图：Muse 生图能力直达
      if (node.type === "image" && refs.length === 0) {
        try {
          const orientation =
            params.ratio === "1:1"
              ? "square"
              : params.ratio === "9:16" || params.ratio === "3:4"
                ? "portrait"
                : "landscape";
          const media = await ctx.tool.generate_media(
            `${prompt}\n（画面比例 ${params.ratio}）`,
            { orientation },
          );
          const doneAt = new Date();
          await db
            .update(schema.nodes)
            .set({
              mediaBlobKey: media.blobKey,
              mediaContentType: media.contentType,
              status: "done",
              error: null,
              updatedAt: doneAt,
            })
            .where(eq(schema.nodes.id, args.nodeId));
          await db.insert(schema.generations).values({
            id: crypto.randomUUID(),
            boardId: node.boardId,
            nodeId: args.nodeId,
            blobKey: media.blobKey,
            contentType: media.contentType,
            prompt,
            params: JSON.stringify(params),
            createdAt: doneAt,
          });
          ctx.invalidateQueries();
          return { mode: "direct" as const, jobId: null };
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          await db
            .update(schema.nodes)
            .set({ status: "failed", error: `Muse 生图失败：${message}`, updatedAt: new Date() })
            .where(eq(schema.nodes.id, args.nodeId));
          ctx.invalidateQueries();
          throw new Error(`Muse 生图失败：${message}`);
        }
      }

      // 图生图 / 文生视频 / 图生视频：派发 Muse 生成任务
      const jobId = crypto.randomUUID();
      const kind = node.type === "video" ? ("video" as const) : ("image" as const);
      await db.insert(schema.jobs).values({
        id: jobId,
        boardId: node.boardId,
        nodeId: args.nodeId,
        kind,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      });

      let refPaths: string[] = [];
      if (refs.length) {
        const written = await ctx.executePrivileged(contracts.writeGenInputs, {
          jobId,
          files: refs.map((r) => ({
            dataBase64: r.dataBase64,
            ext: (extOf(r.contentType) === "png"
              ? "png"
              : extOf(r.contentType) === "webp"
                ? "webp"
                : "jpg") as "jpg" | "png" | "webp",
          })),
        });
        refPaths = written.paths;
      }

      const roleLabel = (role: string) =>
        role === "first" ? "首帧图" : role === "last" ? "尾帧图" : "参考图";
      const refLines = refs
        .map((r, i) => `- ${roleLabel(r.role)}：${refPaths[i] ?? ""}`)
        .join("\n");
      const modeLabel =
        kind === "image"
          ? "图生图"
          : refs.length === 0
            ? "文生视频"
            : params.mode === "first_last"
              ? "图生视频（首尾帧）"
              : "图生视频（全能参考）";
      const taskMessage = [
        `你是「无限画布」Space 的生成任务执行者。用 Muse 自身的媒体生成能力完成下面这次${modeLabel}，不要接第三方生成服务，不要给用户发消息，不要做其他事。`,
        ``,
        `任务ID（jobId）：${jobId}`,
        `画布 slug：wu-xian-hua-bu`,
        `生成类型：${modeLabel}`,
        `提示词：${prompt || "（无文字提示词，按参考图自然延展）"}`,
        `参数：比例 ${params.ratio}${kind === "video" ? `，时长约 ${params.duration} 秒，分辨率 ${params.resolution}` : ""}`,
        refs.length ? `参考文件（本地路径）：\n${refLines}` : `参考文件：无`,
        ``,
        `执行要求：`,
        kind === "video"
          ? `1. 调用 Muse 的生视频能力（media.generate_video）生成视频：把提示词、比例、时长写进 task；有参考图时把参考文件路径放进 files（首帧图必须作为第一帧参考，尾帧图说明为结尾画面，全能参考说明为人物/场景参考）。`
          : `1. 调用 Muse 的生图能力（media.image_gen）生成图片：参考图放进 images，提示词写清要改什么、保留什么，比例 ${params.ratio}。`,
        `2. 等生成真正完成并拿到结果文件路径。若文件大于 8MB，先用 ffmpeg 压缩到 8MB 以内（保持比例与时长）再回填。`,
        `3. 生成成功后，调用 artifact action 回填结果：slug=wu-xian-hua-bu，action=completeGeneration，args={"jobId":"${jobId}","mediaBase64":{"$file":"<结果文件绝对路径>"},"contentType":"${kind === "video" ? "video/mp4" : "image/jpeg"}"}（contentType 按实际文件改）。`,
        `4. 若生成失败（额度不足、被拦截、超时等），调用 action=failGeneration，args={"jobId":"${jobId}","error":"<具体失败原因>"}，不要重试超过一次，不要用占位图或旧文件冒充结果。`,
      ].join("\n");

      const sent = await ctx.agent.spawnTask(taskMessage, {
        expectsAction: "completeGeneration",
        dedupeKey: jobId,
      });
      if (!sent.ok) {
        await db
          .update(schema.jobs)
          .set({ status: "failed", error: sent.error, updatedAt: new Date() })
          .where(eq(schema.jobs.id, jobId));
        await db
          .update(schema.nodes)
          .set({ status: "failed", error: `派发 Muse 生成任务失败：${sent.error}`, updatedAt: new Date() })
          .where(eq(schema.nodes.id, args.nodeId));
        ctx.invalidateQueries();
        throw new Error(`派发 Muse 生成任务失败：${sent.error}`);
      }
      await db
        .update(schema.jobs)
        .set({ taskId: sent.taskId, updatedAt: new Date() })
        .where(eq(schema.jobs.id, jobId));
      ctx.invalidateQueries();
      return { mode: "task" as const, jobId };
    },
  }),

  completeGeneration: defineAction({
    description: "Muse 生成任务完成后的回填入口：把生成的图片/视频存入节点并记入历史。",
    request: z.object({
      jobId: z.string(),
      mediaBase64: z.string().max(12_000_000),
      contentType: z.string().max(60),
    }),
    response: z.object({ ok: z.boolean() }),
    privileged: [contracts.removeGenInputs],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      if (!job) throw new Error("任务不存在。");
      if (job.status === "done") return { ok: true };
      const node = await nodeRow(ctx, job.nodeId);
      const key = `generations/${args.jobId}.${extOf(args.contentType)}`;
      const bytes = Uint8Array.from(atob(args.mediaBase64), (c) => c.charCodeAt(0));
      if (bytes.length === 0) throw new Error("回填的媒体文件为空。");
      await ctx.blobs.put(key, bytes, { contentType: args.contentType });
      const now = new Date();
      await db
        .update(schema.nodes)
        .set({
          mediaBlobKey: key,
          mediaContentType: args.contentType,
          status: "done",
          error: null,
          updatedAt: now,
        })
        .where(eq(schema.nodes.id, job.nodeId));
      await db
        .update(schema.jobs)
        .set({ status: "done", error: null, updatedAt: now })
        .where(eq(schema.jobs.id, args.jobId));
      await db.insert(schema.generations).values({
        id: crypto.randomUUID(),
        boardId: job.boardId,
        nodeId: job.nodeId,
        blobKey: key,
        contentType: args.contentType,
        prompt: node.prompt,
        params: node.params,
        createdAt: now,
      });
      await ctx
        .executePrivileged(contracts.removeGenInputs, { jobId: args.jobId })
        .catch(() => undefined);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  failGeneration: defineAction({
    description: "Muse 生成任务失败时的回填入口：把失败原因写到节点上。",
    request: z.object({ jobId: z.string(), error: z.string().max(600) }),
    response: z.object({ ok: z.boolean() }),
    privileged: [contracts.removeGenInputs],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
      if (!job) throw new Error("任务不存在。");
      if (job.status === "done") return { ok: true };
      const now = new Date();
      await db
        .update(schema.jobs)
        .set({ status: "failed", error: args.error, updatedAt: now })
        .where(eq(schema.jobs.id, args.jobId));
      await db
        .update(schema.nodes)
        .set({ status: "failed", error: args.error, updatedAt: now })
        .where(eq(schema.nodes.id, job.nodeId));
      await ctx
        .executePrivileged(contracts.removeGenInputs, { jobId: args.jobId })
        .catch(() => undefined);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  checkJobs: defineAction({
    description: "核对进行中的生成任务状态：任务已结束却未回填、或直达生图超时的节点标为失败并给出原因。",
    request: z.object({ boardId: z.string() }),
    response: z.object({ ok: z.boolean(), changed: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let changed = 0;
      const pending = await db
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.boardId, args.boardId));
      for (const job of pending.filter((j) => j.status === "pending")) {
        if (!job.taskId) continue;
        const ageMs = Date.now() - job.createdAt.getTime();
        if (ageMs > 30 * 60 * 1000) {
          await markJobFailed(ctx, job.id, job.nodeId, "生成任务超过 30 分钟未返回，已标记失败，可重试。");
          changed++;
          continue;
        }
        const status = await ctx.agent.status(job.taskId).catch(() => null);
        if (!status) continue;
        if (status.status === "failed") {
          await markJobFailed(
            ctx,
            job.id,
            job.nodeId,
            `Muse 生成任务失败：${status.failureReason ?? status.statusMessage ?? "未知原因"}`,
          );
          changed++;
        } else if (status.status === "completed" && ageMs > 60 * 1000) {
          await markJobFailed(ctx, job.id, job.nodeId, "Muse 任务已结束但没有回填生成结果，可重试。");
          changed++;
        }
      }
      // 直达文生图没有 job：generating 超过 4 分钟视为超时
      const nodeRows = await db
        .select()
        .from(schema.nodes)
        .where(eq(schema.nodes.boardId, args.boardId));
      const pendingNodeIds = new Set(
        pending.filter((j) => j.status === "pending").map((j) => j.nodeId),
      );
      for (const n of nodeRows) {
        if (
          n.status === "generating" &&
          !pendingNodeIds.has(n.id) &&
          Date.now() - n.updatedAt.getTime() > 4 * 60 * 1000
        ) {
          await db
            .update(schema.nodes)
            .set({ status: "failed", error: "生成超时未返回，可重试。", updatedAt: new Date() })
            .where(eq(schema.nodes.id, n.id));
          changed++;
        }
      }
      if (changed) ctx.invalidateQueries();
      return { ok: true, changed };
    },
  }),

  restoreGeneration: defineAction({
    description: "把节点历史里的某次生成结果恢复为节点当前媒体。",
    request: z.object({ generationId: z.string() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [gen] = await db
        .select()
        .from(schema.generations)
        .where(eq(schema.generations.id, args.generationId));
      if (!gen) throw new Error("这条历史记录不存在。");
      await db
        .update(schema.nodes)
        .set({
          mediaBlobKey: gen.blobKey,
          mediaContentType: gen.contentType,
          status: "done",
          error: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.nodes.id, gen.nodeId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;

async function markJobFailed(ctx: Ctx, jobId: string, nodeId: string, error: string) {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  await db
    .update(schema.jobs)
    .set({ status: "failed", error, updatedAt: now })
    .where(eq(schema.jobs.id, jobId));
  await db
    .update(schema.nodes)
    .set({ status: "failed", error, updatedAt: now })
    .where(eq(schema.nodes.id, nodeId));
}
