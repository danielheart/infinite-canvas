// 无限画布：节点式文生图/图生图/文生视频/图生视频创作空间。
// 形态参照即梦智能画布（节点连线、首尾帧/全能参考、参数面板），
// 生成调用 Muse 自身的生图与生视频能力，结果回填到节点。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Copy,
  Download,
  HelpCircle,
  Image as ImageIcon,
  Loader2,
  Maximize,
  Minus,
  Play,
  Plus,
  Sparkles,
  Trash2,
  Type,
  Upload,
  Video,
  X,
} from "lucide-react";
import { bytesToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions, NodeParams } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

type NodeType = "text" | "image" | "video";
type NodeStatus = "idle" | "generating" | "done" | "failed";
type JobStage = "dispatched" | "generating" | "generated" | "backfilled" | "failed";

interface NodeJob {
  id: string;
  nodeId: string;
  kind: "image" | "video";
  status: "pending" | "done" | "failed";
  stage: JobStage;
  dispatchedAt: string | null;
  startedAt: string | null;
  generatedAt: string | null;
  backfilledAt: string | null;
  stuckSuspectedAt: string | null;
  taskId: string | null;
  resultPath: string | null;
  error: string | null;
  createdAt: string;
}

const STAGE_LABEL: Record<JobStage, string> = {
  dispatched: "已派发，等待 Muse 开始",
  generating: "Muse 生成中",
  generated: "已生成，回填中",
  backfilled: "已回填到节点",
  failed: "生成失败",
};

interface CanvasNode {
  id: string;
  type: NodeType;
  x: number;
  y: number;
  w: number;
  title: string;
  prompt: string;
  params: NodeParams;
  mediaUrl: string | null;
  mediaContentType: string | null;
  status: NodeStatus;
  error: string | null;
  job: NodeJob | null;
  updatedAt: string;
}

interface CanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  sort: number;
}

interface Generation {
  id: string;
  nodeId: string;
  url: string;
  contentType: string;
  prompt: string;
  createdAt: string;
}

interface Viewport {
  x: number;
  y: number;
  scale: number;
}

type BoardData = ApiResponse<typeof api, "getBoard">;

const RATIOS: NodeParams["ratio"][] = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
const uid = () => crypto.randomUUID();

function defaultParams(): NodeParams {
  return { ratio: "9:16", duration: 5, resolution: "720p", mode: "first_last" };
}

function ratioValue(ratio: NodeParams["ratio"]): number {
  const [a = 9, b = 16] = ratio.split(":").map(Number);
  return a / b;
}

const HEADER_H = 38;
function bodyHeight(node: CanvasNode): number {
  if (node.type === "text") return 150;
  const h = node.w / ratioValue(node.params.ratio);
  return Math.max(130, Math.min(360, h));
}
function nodeHeight(node: CanvasNode): number {
  return HEADER_H + bodyHeight(node) + (node.type === "text" ? 0 : 36);
}
function portY(node: CanvasNode): number {
  return node.y + HEADER_H + bodyHeight(node) / 2;
}

const TYPE_LABEL: Record<NodeType, string> = { text: "文字", image: "图片", video: "视频" };

function computeFit(
  nodes: CanvasNode[],
  rect: { width: number; height: number },
): Viewport {
  if (nodes.length === 0) return { x: 0, y: 0, scale: 1 };
  const minX = Math.min(...nodes.map((n) => n.x));
  const minY = Math.min(...nodes.map((n) => n.y));
  const maxX = Math.max(...nodes.map((n) => n.x + n.w));
  const maxY = Math.max(...nodes.map((n) => n.y + nodeHeight(n)));
  const scale = Math.max(
    0.15,
    Math.min(1.2, (rect.width - 96) / (maxX - minX), (rect.height - 170) / (maxY - minY)),
  );
  return {
    scale,
    x: (rect.width - (maxX - minX) * scale) / 2 - minX * scale + 24,
    y: (rect.height - (maxY - minY) * scale) / 2 - minY * scale,
  };
}

async function imageBlobToBase64(
  blob: Blob,
  maxDim: number,
): Promise<{ dataBase64: string; contentType: string }> {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx2d = canvas.getContext("2d");
  if (!ctx2d) throw new Error("浏览器不支持图片处理。");
  ctx2d.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  const out = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", 0.88),
  );
  if (!out) throw new Error("图片转换失败。");
  const buf = new Uint8Array(await out.arrayBuffer());
  return { dataBase64: bytesToBase64(buf), contentType: "image/jpeg" };
}

export function App() {
  const queryClient = useQueryClient();
  const [activeBoardId, setActiveBoardId] = useState<string | null>(() =>
    localStorage.getItem("canvas-board-id"),
  );
  const [nodes, setNodes] = useState<CanvasNode[]>([]);
  const [edges, setEdges] = useState<CanvasEdge[]>([]);
  const [generations, setGenerations] = useState<Generation[]>([]);
  const [viewport, setViewport] = useState<Viewport>({ x: 0, y: 0, scale: 1 });
  const [boardTitle, setBoardTitle] = useState("");
  const [boardTitleError, setBoardTitleError] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [showHelp, setShowHelp] = useState(false);
  const [lightbox, setLightbox] = useState<{ url: string; isVideo: boolean } | null>(null);
  const [pendingLinkFrom, setPendingLinkFrom] = useState<string | null>(null);
  const [linkDrag, setLinkDrag] = useState<{
    fromId: string | null;
    toId: string | null;
    x: number;
    y: number;
  } | null>(null);
  const [confirmDeleteBoard, setConfirmDeleteBoard] = useState(false);
  const [nowTick, setNowTick] = useState(Date.now());

  const containerRef = useRef<HTMLDivElement>(null);
  const loadedBoardRef = useRef<string | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const uploadTargetRef = useRef<string | null>(null);
  const stateRef = useRef({ nodes, edges, viewport, activeBoardId });
  stateRef.current = { nodes, edges, viewport, activeBoardId };

  const boardsQuery = useQuery({ queryKey: ["boards"], queryFn: () => api.listBoards({}) });
  const generatingCount = nodes.filter((n) => n.status === "generating").length;

  const boardQuery = useQuery({
    queryKey: ["board", activeBoardId],
    queryFn: () => api.getBoard({ boardId: activeBoardId ?? "" }),
    enabled: !!activeBoardId,
    refetchInterval: generatingCount > 0 ? 4000 : false,
  });

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    window.setTimeout(() => setNotice(""), 4200);
  }, []);

  // 没有画布时自动建第一块；activeBoardId 失效时切到最近一块
  const createBoardMut = useMutation({
    mutationFn: (title: string) => api.createBoard({ title }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["boards"] });
      setActiveBoardId(data.board.id);
      localStorage.setItem("canvas-board-id", data.board.id);
    },
    onError: (e) => showNotice(`新建画布失败：${e instanceof Error ? e.message : String(e)}`),
  });
  const creatingRef = useRef(false);
  useEffect(() => {
    const boards = boardsQuery.data?.boards;
    if (!boards) return;
    if (boards.length === 0 && !creatingRef.current) {
      creatingRef.current = true;
      createBoardMut.mutate("我的画布");
      return;
    }
    if (boards.length && (!activeBoardId || !boards.some((b) => b.id === activeBoardId))) {
      const first = boards[0];
      if (first) {
        setActiveBoardId(first.id);
        localStorage.setItem("canvas-board-id", first.id);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardsQuery.data]);

  // 载入 / 合并服务端数据：首次全量，之后只合并生成状态与媒体，不覆盖正在编辑的布局与提示词
  useEffect(() => {
    const data: BoardData | undefined = boardQuery.data;
    if (!data) return;
    if (loadedBoardRef.current !== data.board.id) {
      loadedBoardRef.current = data.board.id;
      setNodes(data.nodes);
      setEdges(data.edges);
      setGenerations(data.generations);
      // 手机窄屏打开时先适配全部节点，避免节点落在屏幕外找不到
      const rect = containerRef.current?.getBoundingClientRect();
      if (rect && rect.width < 640 && data.nodes.length > 0) {
        setViewport(computeFit(data.nodes, rect));
      } else {
        setViewport(data.board.viewport);
      }
      setBoardTitle(data.board.title);
      setSelectedId(null);
      setSelectedEdgeId(null);
      return;
    }
    setGenerations(data.generations);
    setNodes((prev) =>
      prev.map((n) => {
        const server = data.nodes.find((s) => s.id === n.id);
        if (!server) return n;
        if (
          server.status === n.status &&
          server.mediaUrl === n.mediaUrl &&
          server.error === n.error &&
          JSON.stringify(server.job) === JSON.stringify(n.job)
        ) {
          return n;
        }
        return {
          ...n,
          status: server.status,
          error: server.error,
          job: server.job,
          mediaUrl: server.mediaUrl,
          mediaContentType: server.mediaContentType,
          updatedAt: server.updatedAt,
        };
      }),
    );
  }, [boardQuery.data]);

  // 生成中定期核对任务状态（任务结束未回填 / 超时标失败）
  const checkJobsMut = useMutation({
    mutationFn: (boardId: string) => api.checkJobs({ boardId }),
    onSuccess: (data) => {
      if (data.changed > 0) boardQuery.refetch();
    },
    onError: () => {},
  });
  useEffect(() => {
    if (generatingCount === 0 || !activeBoardId) return;
    const t = window.setInterval(() => {
      setNowTick(Date.now());
      checkJobsMut.mutate(activeBoardId);
    }, 15000);
    const tick = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => {
      window.clearInterval(t);
      window.clearInterval(tick);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [generatingCount > 0, activeBoardId]);

  const saveNow = useCallback(async () => {
    const s = stateRef.current;
    if (!s.activeBoardId || loadedBoardRef.current !== s.activeBoardId) return;
    await api.saveCanvas({
      boardId: s.activeBoardId,
      viewport: s.viewport,
      nodes: s.nodes.map((n) => ({
        id: n.id,
        type: n.type,
        x: n.x,
        y: n.y,
        w: n.w,
        title: n.title,
        prompt: n.prompt,
        params: n.params,
      })),
      edges: s.edges,
    });
  }, []);

  const markDirty = useCallback(() => {
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveNow().catch((e) =>
        showNotice(`保存失败：${e instanceof Error ? e.message : String(e)}`),
      );
    }, 600);
  }, [saveNow, showNotice]);

  const updateNode = useCallback(
    (id: string, patch: Partial<CanvasNode>, dirty = true) => {
      setNodes((prev) => prev.map((n) => (n.id === id ? { ...n, ...patch } : n)));
      if (dirty) markDirty();
    },
    [markDirty],
  );

  const screenToWorld = useCallback(
    (clientX: number, clientY: number) => {
      const rect = containerRef.current?.getBoundingClientRect();
      const vp = stateRef.current.viewport;
      return {
        x: ((clientX - (rect?.left ?? 0)) - vp.x) / vp.scale,
        y: ((clientY - (rect?.top ?? 0)) - vp.y) / vp.scale,
      };
    },
    [],
  );

  const centerWorld = useCallback(() => {
    const rect = containerRef.current?.getBoundingClientRect();
    return screenToWorld(
      (rect?.left ?? 0) + (rect?.width ?? 400) / 2,
      (rect?.top ?? 0) + (rect?.height ?? 600) / 2,
    );
  }, [screenToWorld]);

  const addNode = useCallback(
    (type: NodeType, at?: { x: number; y: number }, prompt = ""): string => {
      const c = at ?? centerWorld();
      const offset = (stateRef.current.nodes.length % 5) * 28;
      const node: CanvasNode = {
        id: uid(),
        type,
        x: c.x - 130 + offset,
        y: c.y - 120 + offset,
        w: 260,
        title: "",
        prompt,
        params: defaultParams(),
        mediaUrl: null,
        mediaContentType: null,
        status: "idle",
        error: null,
        job: null,
        updatedAt: new Date().toISOString(),
      };
      setNodes((prev) => [...prev, node]);
      setSelectedId(node.id);
      setSelectedEdgeId(null);
      markDirty();
      return node.id;
    },
    [centerWorld, markDirty],
  );

  const addTemplate = useCallback(() => {
    const c = centerWorld();
    const textId = uid();
    const imageId = uid();
    const videoId = uid();
    const base: Omit<CanvasNode, "id" | "type" | "x" | "y" | "prompt"> = {
      w: 260,
      title: "",
      params: defaultParams(),
      mediaUrl: null,
      mediaContentType: null,
      status: "idle",
      error: null,
      job: null,
      updatedAt: new Date().toISOString(),
    };
    setNodes((prev) => [
      ...prev,
      { ...base, id: textId, type: "text", x: c.x - 460, y: c.y - 110, prompt: "一只橘猫坐在窗边，午后阳光洒进来，温暖治愈" },
      { ...base, id: imageId, type: "image", x: c.x - 130, y: c.y - 170, prompt: "" },
      { ...base, id: videoId, type: "video", x: c.x + 200, y: c.y - 170, prompt: "镜头缓缓推近，猫咪转头看向镜头，轻轻眨眼" },
    ]);
    setEdges((prev) => [
      ...prev,
      { id: uid(), fromNode: textId, toNode: imageId, sort: prev.length },
      { id: uid(), fromNode: imageId, toNode: videoId, sort: prev.length + 1 },
    ]);
    setSelectedId(imageId);
    markDirty();
    showNotice("示例流程已建好：文字 → 图片 → 视频，改提示词后逐个生成。");
  }, [centerWorld, markDirty, showNotice]);

  const connect = useCallback(
    (fromId: string, toId: string) => {
      const s = stateRef.current;
      if (fromId === toId) return;
      const to = s.nodes.find((n) => n.id === toId);
      if (!to) return;
      if (to.type === "text") {
        showNotice("文字节点只能作为上游，连到图片或视频节点。");
        return;
      }
      if (s.edges.some((e) => e.fromNode === fromId && e.toNode === toId)) {
        showNotice("这两个节点已经连上了。");
        return;
      }
      setEdges((prev) => [
        ...prev,
        { id: uid(), fromNode: fromId, toNode: toId, sort: prev.length },
      ]);
      markDirty();
    },
    [markDirty, showNotice],
  );

  const deleteNode = useCallback(
    (id: string) => {
      setNodes((prev) => prev.filter((n) => n.id !== id));
      setEdges((prev) => prev.filter((e) => e.fromNode !== id && e.toNode !== id));
      if (selectedId === id) setSelectedId(null);
      markDirty();
    },
    [markDirty, selectedId],
  );

  const duplicateNode = useCallback(
    (node: CanvasNode) => {
      const copy: CanvasNode = {
        ...node,
        id: uid(),
        x: node.x + 36,
        y: node.y + 36,
        status: node.mediaUrl ? "done" : "idle",
        error: null,
        job: null,
      };
      setNodes((prev) => [...prev, copy]);
      setSelectedId(copy.id);
      markDirty();
    },
    [markDirty],
  );

  // ---- 指针交互：平移 / 拖节点 / 拖线 / 双指缩放 ----
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const dragRef = useRef<
    | { kind: "pan"; startX: number; startY: number; vp: Viewport; moved: boolean }
    | { kind: "node"; id: string; dx: number; dy: number }
    | { kind: "link"; fromId: string | null; toId: string | null; startX: number; startY: number }
    | { kind: "pinch"; dist: number; vp: Viewport; center: { x: number; y: number } }
    | null
  >(null);

  const onPointerDown = (e: React.PointerEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest("button,input,textarea,select,a,[data-nodrag]")) {
      // 端口是 button，但要走连线逻辑
      if (!target.closest("[data-port]")) return;
    }
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 2) {
      const pts = [...pointersRef.current.values()];
      const a = pts[0] ?? { x: 0, y: 0 };
      const b = pts[1] ?? { x: 0, y: 0 };
      dragRef.current = {
        kind: "pinch",
        dist: Math.hypot(a.x - b.x, a.y - b.y),
        vp: stateRef.current.viewport,
        center: screenToWorld((a.x + b.x) / 2, (a.y + b.y) / 2),
      };
      setLinkDrag(null);
      return;
    }

    const portEl = target.closest<HTMLElement>("[data-port]");
    if (portEl) {
      const nodeId = portEl.dataset.nodeId ?? "";
      const dir = portEl.dataset.port;
      if (dir === "in" && pendingLinkFrom) {
        connect(pendingLinkFrom, nodeId);
        setPendingLinkFrom(null);
        return;
      }
      const w = screenToWorld(e.clientX, e.clientY);
      dragRef.current = {
        kind: "link",
        fromId: dir === "out" ? nodeId : null,
        toId: dir === "in" ? nodeId : null,
        startX: e.clientX,
        startY: e.clientY,
      };
      setLinkDrag({
        fromId: dir === "out" ? nodeId : null,
        toId: dir === "in" ? nodeId : null,
        x: w.x,
        y: w.y,
      });
      return;
    }

    const nodeEl = target.closest<HTMLElement>("[data-node-id]");
    if (nodeEl) {
      const id = nodeEl.dataset.nodeId ?? "";
      const node = stateRef.current.nodes.find((n) => n.id === id);
      if (!node) return;
      setSelectedId(id);
      setSelectedEdgeId(null);
      const w = screenToWorld(e.clientX, e.clientY);
      dragRef.current = { kind: "node", id, dx: w.x - node.x, dy: w.y - node.y };
      return;
    }

    dragRef.current = {
      kind: "pan",
      startX: e.clientX,
      startY: e.clientY,
      vp: stateRef.current.viewport,
      moved: false,
    };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const drag = dragRef.current;
    if (!drag) return;

    if (drag.kind === "pinch" && pointersRef.current.size >= 2) {
      const pts = [...pointersRef.current.values()];
      const a = pts[0] ?? { x: 0, y: 0 };
      const b = pts[1] ?? { x: 0, y: 0 };
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const scale = Math.max(0.15, Math.min(2.5, (drag.vp.scale * dist) / Math.max(1, drag.dist)));
      const rect = containerRef.current?.getBoundingClientRect();
      const cx = (a.x + b.x) / 2 - (rect?.left ?? 0);
      const cy = (a.y + b.y) / 2 - (rect?.top ?? 0);
      setViewport({ scale, x: cx - drag.center.x * scale, y: cy - drag.center.y * scale });
      return;
    }
    if (drag.kind === "pan") {
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (Math.hypot(dx, dy) > 3) drag.moved = true;
      setViewport({ ...drag.vp, x: drag.vp.x + dx, y: drag.vp.y + dy });
    } else if (drag.kind === "node") {
      const w = screenToWorld(e.clientX, e.clientY);
      setNodes((prev) =>
        prev.map((n) => (n.id === drag.id ? { ...n, x: w.x - drag.dx, y: w.y - drag.dy } : n)),
      );
    } else if (drag.kind === "link") {
      const w = screenToWorld(e.clientX, e.clientY);
      setLinkDrag({ fromId: drag.fromId, toId: drag.toId, x: w.x, y: w.y });
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    pointersRef.current.delete(e.pointerId);
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;

    if (drag.kind === "pan") {
      if (!drag.moved) {
        setSelectedId(null);
        setSelectedEdgeId(null);
        setPendingLinkFrom(null);
      } else {
        markDirty();
      }
    } else if (drag.kind === "node" || drag.kind === "pinch") {
      markDirty();
    } else if (drag.kind === "link") {
      const w = screenToWorld(e.clientX, e.clientY);
      const moved = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);
      setLinkDrag(null);
      const s = stateRef.current;
      const threshold = 36 / s.viewport.scale;
      if (drag.fromId) {
        const target = s.nodes.find(
          (n) =>
            n.id !== drag.fromId &&
            Math.hypot(n.x - w.x, portY(n) - w.y) < threshold,
        );
        if (target) connect(drag.fromId, target.id);
        else if (moved < 6) {
          setPendingLinkFrom(drag.fromId);
          showNotice("已选中输出口，再点目标节点左侧的输入口完成连线。");
        }
      } else if (drag.toId) {
        const source = s.nodes.find(
          (n) =>
            n.id !== drag.toId &&
            Math.hypot(n.x + n.w - w.x, portY(n) - w.y) < threshold,
        );
        if (source) connect(source.id, drag.toId);
      }
    }
  };

  // 滚轮缩放（非被动监听才能 preventDefault）
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const vp = stateRef.current.viewport;
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const worldX = (cx - vp.x) / vp.scale;
      const worldY = (cy - vp.y) / vp.scale;
      const factor = Math.exp(-e.deltaY * 0.0015);
      const scale = Math.max(0.15, Math.min(2.5, vp.scale * factor));
      setViewport({ scale, x: cx - worldX * scale, y: cy - worldY * scale });
      markDirty();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [markDirty]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("input,textarea,select")) return;
      if (e.key === "Escape") {
        setPendingLinkFrom(null);
        setLightbox(null);
        setShowHelp(false);
      }
      if ((e.key === "Delete" || e.key === "Backspace")) {
        if (selectedEdgeId) {
          setEdges((prev) => prev.filter((ed) => ed.id !== selectedEdgeId));
          setSelectedEdgeId(null);
          markDirty();
        } else if (selectedId) {
          deleteNode(selectedId);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedEdgeId, selectedId, deleteNode, markDirty]);

  const fitView = useCallback(() => {
    const s = stateRef.current;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    setViewport(computeFit(s.nodes, rect));
    markDirty();
  }, [markDirty]);

  const zoomBy = (factor: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    const vp = stateRef.current.viewport;
    const cx = (rect?.width ?? 400) / 2;
    const cy = (rect?.height ?? 600) / 2;
    const scale = Math.max(0.15, Math.min(2.5, vp.scale * factor));
    setViewport({
      scale,
      x: cx - ((cx - vp.x) / vp.scale) * scale,
      y: cy - ((cy - vp.y) / vp.scale) * scale,
    });
    markDirty();
  };

  // ---- 生成 ----
  const upstreamOf = useCallback(
    (nodeId: string) => {
      const s = stateRef.current;
      return s.edges
        .filter((e) => e.toNode === nodeId)
        .sort((a, b) => a.sort - b.sort)
        .map((e) => s.nodes.find((n) => n.id === e.fromNode))
        .filter((n): n is CanvasNode => !!n);
    },
    [],
  );

  const [generatingLocal, setGeneratingLocal] = useState<string | null>(null);
  const generate = useCallback(
    async (node: CanvasNode) => {
      if (node.status === "generating" || generatingLocal) return;
      const upstream = upstreamOf(node.id);
      const imageRefs = upstream.filter((n) => n.type === "image" && n.mediaUrl);
      const videoRefs = upstream.filter((n) => n.type === "video" && n.mediaUrl);
      const hasText = upstream.some((n) => n.type === "text" && n.prompt.trim());
      if (!node.prompt.trim() && !hasText && imageRefs.length === 0) {
        showNotice("先写提示词，或连入一张参考图再生成。");
        return;
      }
      if (videoRefs.length) {
        showNotice("上游视频暂不作为参考发送，本次只用图片与文字。");
      }
      setGeneratingLocal(node.id);
      updateNode(node.id, { status: "generating", error: null, updatedAt: new Date().toISOString() }, false);
      try {
        await saveNow();
        const limited =
          node.type === "video" && node.params.mode === "first_last"
            ? imageRefs.slice(0, 2)
            : imageRefs.slice(0, 6);
        const references = await Promise.all(
          limited.map(async (ref, i) => {
            const resp = await fetch(ref.mediaUrl ?? "");
            if (!resp.ok) throw new Error("读取参考图失败。");
            const { dataBase64, contentType } = await imageBlobToBase64(await resp.blob(), 1280);
            const role =
              node.type === "video" && node.params.mode === "first_last"
                ? i === 0
                  ? ("first" as const)
                  : ("last" as const)
                : ("reference" as const);
            return { role, dataBase64, contentType };
          }),
        );
        const result = await api.generate({ nodeId: node.id, references });
        if (result.mode === "direct") {
          showNotice("图片已生成。");
        } else {
          showNotice(
            node.type === "video"
              ? "已派发给 Muse 生成视频，通常需要几分钟，完成后自动回填到节点。"
              : "已派发给 Muse 生成图片，完成后自动回填到节点。",
          );
        }
        await boardQuery.refetch();
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        updateNode(node.id, { status: "failed", error: message }, false);
        showNotice(message);
        boardQuery.refetch();
      } finally {
        setGeneratingLocal(null);
      }
    },
    [boardQuery, generatingLocal, saveNow, showNotice, updateNode, upstreamOf],
  );

  const onUploadFile = async (file: File) => {
    if (!file.type.startsWith("image/")) {
      showNotice("只能上传图片文件。");
      return;
    }
    try {
      const { dataBase64, contentType } = await imageBlobToBase64(file, 2048);
      let targetId = uploadTargetRef.current;
      if (!targetId) {
        targetId = addNode("image");
        // 等本地状态落定再保存，确保服务端有这个节点
        await new Promise((r) => setTimeout(r, 50));
      }
      await saveNow();
      const result = await api.uploadNodeImage({ nodeId: targetId, dataBase64, contentType });
      updateNode(
        targetId,
        { mediaUrl: result.mediaUrl, mediaContentType: contentType, status: "done", error: null },
        false,
      );
      setSelectedId(targetId);
      boardQuery.refetch();
      showNotice("图片已放到画布上，连到视频节点即可图生视频。");
    } catch (e) {
      showNotice(`上传失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      uploadTargetRef.current = null;
    }
  };

  const selected = nodes.find((n) => n.id === selectedId) ?? null;
  const selectedUpstream = useMemo(
    () => (selected ? upstreamOf(selected.id) : []),
    [selected, upstreamOf, edges, nodes],
  );
  const selectedHistory = useMemo(
    () => generations.filter((g) => g.nodeId === selectedId),
    [generations, selectedId],
  );

  const generateLabel = (node: CanvasNode): string => {
    const refs = upstreamOf(node.id).filter((n) => n.type === "image" && n.mediaUrl).length;
    if (node.type === "image") return refs ? "图生图" : "文生图";
    if (node.type === "video") return refs ? "图生视频" : "文生视频";
    return "生成";
  };

  const edgePath = (from: CanvasNode, to: CanvasNode) => {
    const x1 = from.x + from.w;
    const y1 = portY(from);
    const x2 = to.x;
    const y2 = portY(to);
    const dx = Math.max(40, Math.abs(x2 - x1) / 2);
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  };

  const boards = boardsQuery.data?.boards ?? [];
  const loading = boardsQuery.isPending || (!!activeBoardId && boardQuery.isPending && nodes.length === 0 && loadedBoardRef.current !== activeBoardId);

  return (
    <div className="fixed inset-0 overflow-hidden bg-[var(--bg)] text-[var(--text)]">
      {/* 顶栏 */}
      <header className="absolute inset-x-0 top-0 z-30 flex items-center gap-2 px-3 pt-safe">
        <div className="mt-2 flex min-w-0 flex-1 items-center gap-2 rounded-2xl border border-[var(--border)] bg-[var(--surface)]/92 px-3 py-1.5 shadow-lg backdrop-blur">
          <Sparkles size={17} className="shrink-0 text-[var(--accent)]" aria-hidden />
          <input
            {...FIELDS.renameBoard.title}
            aria-label="画布名称"
            value={boardTitle}
            onChange={(e) => {
              setBoardTitle(e.target.value);
              setBoardTitleError("");
            }}
            onBlur={() => {
              if (!boardTitle.trim()) {
                setBoardTitleError("画布名称不能为空");
                const current = boards.find((b) => b.id === activeBoardId);
                if (current) setBoardTitle(current.title);
                return;
              }
              if (activeBoardId) {
                api
                  .renameBoard({ boardId: activeBoardId, title: boardTitle.trim() })
                  .then(() => queryClient.invalidateQueries({ queryKey: ["boards"] }))
                  .catch(() => {});
              }
            }}
            className="min-w-0 flex-1 bg-transparent text-sm font-medium outline-none"
          />
          {boardTitleError && (
            <span role="alert" className="shrink-0 text-xs text-[var(--bad)]">
              {boardTitleError}
            </span>
          )}
          {generatingCount > 0 && (
            <span className="flex shrink-0 items-center gap-1 text-xs text-[var(--warn)]">
              <Loader2 size={13} className="canvas-spinner" aria-hidden />
              {generatingCount}
              <span className="hidden sm:inline">个生成中</span>
            </span>
          )}
          <select
            aria-label="切换画布"
            value={activeBoardId ?? ""}
            onChange={(e) => {
              setActiveBoardId(e.target.value);
              localStorage.setItem("canvas-board-id", e.target.value);
              setConfirmDeleteBoard(false);
            }}
            className="max-w-24 shrink-0 rounded-lg bg-[var(--surface-2)] px-2 text-xs outline-none sm:max-w-28"
          >
            {boards.map((b) => (
              <option key={b.id} value={b.id}>
                {b.title}
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-label="新建画布"
            onClick={() => createBoardMut.mutate(`画布 ${boards.length + 1}`)}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)]"
          >
            <Plus size={16} aria-hidden />
          </button>
          <button
            type="button"
            aria-label="删除当前画布"
            onClick={() => {
              if (!confirmDeleteBoard) {
                setConfirmDeleteBoard(true);
                showNotice("再点一次删除，整块画布会被删掉。");
                return;
              }
              if (!activeBoardId) return;
              api
                .deleteBoard({ boardId: activeBoardId })
                .then(() => {
                  loadedBoardRef.current = null;
                  setNodes([]);
                  setEdges([]);
                  setConfirmDeleteBoard(false);
                  queryClient.invalidateQueries({ queryKey: ["boards"] });
                })
                .catch((e) => showNotice(e instanceof Error ? e.message : String(e)));
            }}
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
              confirmDeleteBoard ? "bg-[var(--bad)] text-white" : "bg-[var(--surface-2)]"
            }`}
          >
            <Trash2 size={15} aria-hidden />
          </button>
          <button
            type="button"
            aria-label="操作说明"
            onClick={() => setShowHelp(true)}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)]"
          >
            <HelpCircle size={16} aria-hidden />
          </button>
        </div>
      </header>

      {/* 左侧工具栏 */}
      <nav
        aria-label="添加节点"
        className="absolute left-3 top-1/2 z-30 flex -translate-y-1/2 flex-col gap-1.5 rounded-2xl border border-[var(--border)] bg-[var(--surface)]/92 p-1.5 shadow-lg backdrop-blur"
      >
        {(
          [
            { type: "text" as NodeType, icon: Type, label: "添加文字节点" },
            { type: "image" as NodeType, icon: ImageIcon, label: "添加图片节点" },
            { type: "video" as NodeType, icon: Video, label: "添加视频节点" },
          ]
        ).map(({ type, icon: Icon, label }) => (
          <button
            key={type}
            type="button"
            aria-label={label}
            onClick={() => addNode(type)}
            className="flex h-10 w-10 flex-col items-center justify-center rounded-xl hover:bg-[var(--surface-2)]"
          >
            <Icon size={18} aria-hidden />
            <span className="text-[10px] leading-3 text-[var(--dim)]">{TYPE_LABEL[type]}</span>
          </button>
        ))}
        <button
          type="button"
          aria-label="上传图片到画布"
          onClick={() => {
            uploadTargetRef.current = null;
            uploadInputRef.current?.click();
          }}
          className="flex h-10 w-10 flex-col items-center justify-center rounded-xl hover:bg-[var(--surface-2)]"
        >
          <Upload size={18} aria-hidden />
          <span className="text-[10px] leading-3 text-[var(--dim)]">上传</span>
        </button>
        <div className="mx-1 border-t border-[var(--border)]" />
        <button type="button" aria-label="放大画布" onClick={() => zoomBy(1.2)} className="flex h-9 w-10 items-center justify-center rounded-xl hover:bg-[var(--surface-2)]">
          <Plus size={16} aria-hidden />
        </button>
        <div className="text-center text-[10px] tabular-nums text-[var(--dim)]">
          {Math.round(viewport.scale * 100)}%
        </div>
        <button type="button" aria-label="缩小画布" onClick={() => zoomBy(1 / 1.2)} className="flex h-9 w-10 items-center justify-center rounded-xl hover:bg-[var(--surface-2)]">
          <Minus size={16} aria-hidden />
        </button>
        <button type="button" aria-label="适配全部节点" onClick={fitView} className="flex h-9 w-10 items-center justify-center rounded-xl hover:bg-[var(--surface-2)]">
          <Maximize size={15} aria-hidden />
        </button>
      </nav>

      {/* 画布 */}
      <div
        ref={containerRef}
        role="application"
        aria-label="无限画布，拖动平移，双指或滚轮缩放"
        className="absolute inset-0 touch-none select-none"
        style={{
          backgroundImage: "radial-gradient(circle, #33363f 1px, transparent 1px)",
          backgroundSize: `${24 * viewport.scale}px ${24 * viewport.scale}px`,
          backgroundPosition: `${viewport.x}px ${viewport.y}px`,
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={(e) => {
          const t = e.target as HTMLElement;
          if (t.closest("[data-node-id],button,input,textarea,select")) return;
          addNode("image", screenToWorld(e.clientX, e.clientY));
        }}
      >
        <div
          className="absolute left-0 top-0"
          style={{
            transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})`,
            transformOrigin: "0 0",
          }}
        >
          <svg className="absolute left-0 top-0 overflow-visible" width="1" height="1" aria-hidden>
            {edges.map((edge) => {
              const from = nodes.find((n) => n.id === edge.fromNode);
              const to = nodes.find((n) => n.id === edge.toNode);
              if (!from || !to) return null;
              const d = edgePath(from, to);
              const isSel = edge.id === selectedEdgeId;
              return (
                <g key={edge.id}>
                  <path
                    d={d}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={18}
                    className="cursor-pointer"
                    style={{ pointerEvents: "stroke" }}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      setSelectedEdgeId(edge.id);
                      setSelectedId(null);
                    }}
                  />
                  <path
                    d={d}
                    fill="none"
                    stroke={isSel ? "var(--accent)" : "#565b6a"}
                    strokeWidth={isSel ? 3 : 2}
                  />
                </g>
              );
            })}
            {linkDrag &&
              (() => {
                const from = linkDrag.fromId
                  ? nodes.find((n) => n.id === linkDrag.fromId)
                  : null;
                const to = linkDrag.toId ? nodes.find((n) => n.id === linkDrag.toId) : null;
                const x1 = from ? from.x + from.w : linkDrag.x;
                const y1 = from ? portY(from) : linkDrag.y;
                const x2 = to ? to.x : linkDrag.x;
                const y2 = to ? portY(to) : linkDrag.y;
                const dx = Math.max(40, Math.abs(x2 - x1) / 2);
                return (
                  <path
                    d={`M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`}
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth={2}
                    strokeDasharray="6 5"
                  />
                );
              })()}
          </svg>

          {edges.map((edge) => {
            if (edge.id !== selectedEdgeId) return null;
            const from = nodes.find((n) => n.id === edge.fromNode);
            const to = nodes.find((n) => n.id === edge.toNode);
            if (!from || !to) return null;
            const mx = (from.x + from.w + to.x) / 2;
            const my = (portY(from) + portY(to)) / 2;
            return (
              <button
                key={`del-${edge.id}`}
                type="button"
                aria-label="删除这条连线"
                data-nodrag
                onClick={() => {
                  setEdges((prev) => prev.filter((e) => e.id !== edge.id));
                  setSelectedEdgeId(null);
                  markDirty();
                }}
                className="absolute z-20 flex h-7 w-7 items-center justify-center rounded-full bg-[var(--bad)] text-white shadow"
                style={{
                  left: mx - 14,
                  top: my - 14,
                  transform: `scale(${1 / viewport.scale})`,
                }}
              >
                <X size={14} aria-hidden />
              </button>
            );
          })}

          {nodes.map((node) => (
            <NodeCard
              key={node.id}
              node={node}
              selected={node.id === selectedId}
              pendingLink={pendingLinkFrom === node.id}
              nowTick={nowTick}
              onPromptChange={(prompt) => updateNode(node.id, { prompt })}
              onPreview={() => {
                if (node.mediaUrl) {
                  setLightbox({
                    url: node.mediaUrl,
                    isVideo: (node.mediaContentType ?? "").startsWith("video/"),
                  });
                }
              }}
              onRetry={() => generate(node)}
            />
          ))}
        </div>

        {loading && (
          <div className="absolute inset-0 flex items-center justify-center text-sm text-[var(--dim)]">
            <Loader2 size={18} className="canvas-spinner mr-2" aria-hidden /> 载入画布…
          </div>
        )}

        {!loading && nodes.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center px-16">
            <div className="max-w-sm text-center">
              <p className="text-lg font-medium">从一个节点开始</p>
              <p className="mt-2 text-sm leading-6 text-[var(--dim)]">
                文字连到图片是文生图，图片连到视频是图生视频；也可以直接在视频节点写提示词文生视频。生成由 Muse 完成，结果回填到节点上。
              </p>
              <div className="mt-5 flex flex-wrap justify-center gap-2">
                <button type="button" onClick={addTemplate} className="rounded-full bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--on-accent)]">
                  示例流程：文字 → 图片 → 视频
                </button>
                <button type="button" onClick={() => addNode("video")} className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm">
                  新建视频节点
                </button>
                <button
                  type="button"
                  onClick={() => {
                    uploadTargetRef.current = null;
                    uploadInputRef.current?.click();
                  }}
                  className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm"
                >
                  上传一张图
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 选中节点参数面板 */}
      {selected && (
        <section
          aria-label="节点设置"
          className="absolute inset-x-0 bottom-0 z-30 max-h-[52dvh] overflow-y-auto rounded-t-3xl border-t border-[var(--border)] bg-[var(--surface)]/97 shadow-2xl backdrop-blur"
        >
          <div className="mx-auto max-w-3xl px-4 pb-safe pt-3">
            <div className="flex items-center gap-2">
              <span className="rounded-md bg-[var(--surface-2)] px-2 py-0.5 text-xs text-[var(--dim)]">
                {TYPE_LABEL[selected.type]}节点
              </span>
              <input
                {...FIELDS.saveCanvas.nodes.title}
                aria-label="节点标题"
                value={selected.title}
                placeholder={`${TYPE_LABEL[selected.type]}节点标题（可选）`}
                onChange={(e) => updateNode(selected.id, { title: e.target.value })}
                className="min-w-0 flex-1 bg-transparent text-sm font-medium outline-none placeholder:text-[var(--dim)]"
              />
              <button type="button" aria-label="复制节点" onClick={() => duplicateNode(selected)} className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--surface-2)]">
                <Copy size={15} aria-hidden />
              </button>
              {selected.mediaUrl && (
                <a
                  aria-label="下载节点媒体"
                  href={selected.mediaUrl}
                  download
                  className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--surface-2)]"
                >
                  <Download size={15} aria-hidden />
                </a>
              )}
              <button type="button" aria-label="删除节点" onClick={() => deleteNode(selected.id)} className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--surface-2)] text-[var(--bad)]">
                <Trash2 size={15} aria-hidden />
              </button>
              <button type="button" aria-label="收起面板" onClick={() => setSelectedId(null)} className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--surface-2)]">
                <X size={15} aria-hidden />
              </button>
            </div>

            {selected.type === "text" ? (
              <p className="py-3 text-sm leading-6 text-[var(--dim)]">
                在节点里写描述，再从右侧输出口拖线连到图片或视频节点，生成时这段文字会拼进提示词。
              </p>
            ) : (
              <>
                {selectedUpstream.length > 0 && (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <span className="text-xs text-[var(--dim)]">上游输入</span>
                    {selectedUpstream.map((up, i) => {
                      const imageIndex = selectedUpstream
                        .filter((u) => u.type === "image" && u.mediaUrl)
                        .indexOf(up);
                      const role =
                        up.type === "text"
                          ? "提示词"
                          : selected.type === "video" && selected.params.mode === "first_last"
                            ? imageIndex === 0
                              ? "首帧"
                              : imageIndex === 1
                                ? "尾帧"
                                : "超出首尾帧，不发送"
                            : up.type === "video"
                              ? "视频参考（不发送）"
                              : "参考图";
                      return (
                        <span key={up.id} className="flex items-center gap-1.5 rounded-full bg-[var(--surface-2)] py-1 pl-1 pr-2.5 text-xs">
                          {up.mediaUrl && up.type === "image" ? (
                            <img src={up.mediaUrl} alt="" className="h-6 w-6 rounded-full object-cover" />
                          ) : (
                            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[var(--border)] text-[10px]">
                              {i + 1}
                            </span>
                          )}
                          {up.title || TYPE_LABEL[up.type]} · {role}
                        </span>
                      );
                    })}
                  </div>
                )}

                <textarea
                  {...FIELDS.saveCanvas.nodes.prompt}
                  aria-label={selected.type === "video" ? "视频提示词" : "图片提示词"}
                  value={selected.prompt}
                  onChange={(e) => updateNode(selected.id, { prompt: e.target.value })}
                  placeholder={
                    selected.type === "video"
                      ? "描述动作、镜头与氛围，如：镜头缓缓推近，她回头微笑，头发被风吹起"
                      : "描述画面主体、场景与风格，如：橘猫坐在窗边，午后阳光，电影感"
                  }
                  rows={3}
                  className="mt-3 w-full resize-none rounded-2xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5 text-sm leading-6 outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
                />

                <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-3">
                  <ChipGroup
                    label="比例"
                    options={RATIOS}
                    value={selected.params.ratio}
                    onChange={(ratio) =>
                      updateNode(selected.id, { params: { ...selected.params, ratio } })
                    }
                  />
                  {selected.type === "video" && (
                    <>
                      <ChipGroup
                        label="模式"
                        options={["first_last", "reference"] as const}
                        labels={{ first_last: "首尾帧", reference: "全能参考" }}
                        value={selected.params.mode}
                        onChange={(mode) =>
                          updateNode(selected.id, { params: { ...selected.params, mode } })
                        }
                      />
                      <ChipGroup
                        label="时长"
                        options={[5, 10, 15] as const}
                        labels={{ 5: "5秒", 10: "10秒", 15: "15秒" }}
                        value={selected.params.duration}
                        onChange={(duration) =>
                          updateNode(selected.id, { params: { ...selected.params, duration } })
                        }
                      />
                      <ChipGroup
                        label="分辨率"
                        options={["720p", "1080p"] as const}
                        value={selected.params.resolution}
                        onChange={(resolution) =>
                          updateNode(selected.id, { params: { ...selected.params, resolution } })
                        }
                      />
                    </>
                  )}
                  <span className="text-xs text-[var(--dim)]">
                    {selected.type === "video" ? "Muse 视频生成" : "Muse 生图"}
                  </span>
                </div>

                {selected.job && (
                  <div className="mt-3 rounded-xl bg-[var(--bg)] px-3 py-2 text-xs leading-6 text-[var(--dim)]">
                    <p>
                      生成阶段：
                      <span className="text-[var(--text)]">{STAGE_LABEL[selected.job.stage]}</span>
                      {selected.job.stuckSuspectedAt && selected.job.status === "pending" && (
                        <span className="text-[var(--warn)]">
                          {" "}· 疑似卡住（超 30 分钟无进展，未标失败，慢生成不会被误杀）
                        </span>
                      )}
                    </p>
                    <p className="tabular-nums">
                      {[
                        ["派发", selected.job.dispatchedAt],
                        ["开始生成", selected.job.startedAt],
                        ["生成完成", selected.job.generatedAt],
                        ["回填", selected.job.backfilledAt],
                      ]
                        .filter(([, t]) => t)
                        .map(([label, t]) => `${label} ${new Date(t as string).toLocaleTimeString()}`)
                        .join(" · ")}
                    </p>
                    {selected.job.taskId && <p>任务卡：{selected.job.taskId}</p>}
                    {selected.job.resultPath && (
                      <p className="break-all">
                        结果文件：<span className="select-all text-[var(--text)]">{selected.job.resultPath}</span>
                      </p>
                    )}
                  </div>
                )}

                {selected.status === "failed" && selected.error && (
                  <p role="alert" className="mt-3 rounded-xl bg-[var(--bad)]/12 px-3 py-2 text-sm leading-6 text-[var(--bad)]">
                    {selected.error}
                  </p>
                )}

                <div className="mt-4 flex gap-2 pb-4">
                  {selected.type === "image" && (
                    <button
                      type="button"
                      onClick={() => {
                        uploadTargetRef.current = selected.id;
                        uploadInputRef.current?.click();
                      }}
                      className="flex items-center gap-1.5 rounded-full border border-[var(--border)] px-4 py-2.5 text-sm"
                    >
                      <Upload size={15} aria-hidden /> 上传图片
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={selected.status === "generating" || !!generatingLocal}
                    onClick={() => generate(selected)}
                    className="flex flex-1 items-center justify-center gap-2 rounded-full bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                  >
                    {selected.status === "generating" ? (
                      <>
                        <Loader2 size={16} className="canvas-spinner" aria-hidden /> Muse 生成中…
                      </>
                    ) : (
                      <>
                        <Sparkles size={16} aria-hidden /> {generateLabel(selected)}
                      </>
                    )}
                  </button>
                </div>

                {selectedHistory.length > 0 && (
                  <div className="pb-5">
                    <p className="text-xs text-[var(--dim)]">生成历史（点选恢复到节点）</p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {selectedHistory.map((g) => (
                        <button
                          key={g.id}
                          type="button"
                          aria-label={`恢复 ${new Date(g.createdAt).toLocaleString()} 的生成结果`}
                          onClick={() =>
                            api
                              .restoreGeneration({ generationId: g.id })
                              .then(() => boardQuery.refetch())
                              .catch((e) => showNotice(e instanceof Error ? e.message : String(e)))
                          }
                          className="relative h-16 w-16 overflow-hidden rounded-xl border border-[var(--border)] bg-black"
                        >
                          {g.contentType.startsWith("video/") ? (
                            <>
                              <video src={g.url} muted playsInline preload="metadata" className="h-full w-full object-cover" />
                              <Play size={16} className="absolute inset-0 m-auto text-white" aria-hidden />
                            </>
                          ) : (
                            <img src={g.url} alt="" className="h-full w-full object-cover" />
                          )}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      )}

      {notice && (
        <div
          role="status"
          className="absolute left-1/2 top-16 z-40 w-max max-w-[92vw] -translate-x-1/2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-center text-sm shadow-xl"
        >
          {notice}
        </div>
      )}

      {showHelp && (
        <div className="absolute inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center" role="dialog" aria-label="操作说明">
          <div className="max-h-[86dvh] w-full max-w-lg overflow-y-auto rounded-t-3xl bg-[var(--surface)] p-5 pb-safe sm:rounded-3xl">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold">怎么用无限画布</h2>
              <button type="button" aria-label="关闭说明" onClick={() => setShowHelp(false)} className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--surface-2)]">
                <X size={16} aria-hidden />
              </button>
            </div>
            <ul className="mt-3 space-y-2.5 text-sm leading-6 text-[var(--dim)]">
              <li><b className="text-[var(--text)]">加节点</b>：左侧工具栏选文字/图片/视频，或双击画布空白处；也可以上传图片直接上画布。</li>
              <li><b className="text-[var(--text)]">连线</b>：从节点右侧输出口拖到另一个节点左侧输入口；也可以点一下输出口，再点目标输入口。点选连线可删除。</li>
              <li><b className="text-[var(--text)]">文生图 / 图生图</b>：图片节点写提示词生成；连入参考图后再生成就是图生图。</li>
              <li><b className="text-[var(--text)]">文生视频 / 图生视频</b>：视频节点写动作与运镜；连入图片后，首尾帧模式第 1 张是首帧、第 2 张是尾帧，全能参考模式全部图片作参考。</li>
              <li><b className="text-[var(--text)]">平移缩放</b>：拖动空白处平移，双指捏合或滚轮缩放，左侧按钮可适配全部节点。</li>
              <li><b className="text-[var(--text)]">生成</b>：由 Muse 的生图/生视频能力完成，视频通常需要几分钟，完成后自动回填节点；失败会把原因写在节点上，可改提示词重试。每次结果都进节点历史，可点选恢复。</li>
              <li><b className="text-[var(--text)]">保存</b>：布局、提示词、参数与连线自动保存，下次打开继续编辑。</li>
            </ul>
          </div>
        </div>
      )}

      {lightbox && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/92 p-4" role="dialog" aria-label="媒体预览">
          <button type="button" aria-label="关闭预览" onClick={() => setLightbox(null)} className="absolute right-4 top-4 flex h-10 w-10 items-center justify-center rounded-full bg-white/12 text-white">
            <X size={20} aria-hidden />
          </button>
          {lightbox.isVideo ? (
            <video src={lightbox.url} controls autoPlay playsInline className="max-h-full max-w-full rounded-2xl" />
          ) : (
            <img src={lightbox.url} alt="生成结果预览" className="max-h-full max-w-full rounded-2xl object-contain" />
          )}
        </div>
      )}

      <input
        ref={uploadInputRef}
        type="file"
        accept="image/*"
        aria-label="选择要上传的图片"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) onUploadFile(file);
        }}
      />
    </div>
  );
}

function ChipGroup<T extends string | number>({
  label,
  options,
  labels,
  value,
  onChange,
}: {
  label: string;
  options: readonly T[];
  labels?: Partial<Record<T, string>>;
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-xs text-[var(--dim)]">{label}</span>
      <div className="flex rounded-full bg-[var(--bg)] p-0.5">
        {options.map((opt) => (
          <button
            key={String(opt)}
            type="button"
            aria-label={`${label} ${labels?.[opt] ?? String(opt)}`}
            aria-pressed={opt === value}
            onClick={() => onChange(opt)}
            className={`rounded-full px-2.5 py-1 text-xs tabular-nums ${
              opt === value
                ? "bg-[var(--surface-2)] font-medium text-[var(--text)]"
                : "text-[var(--dim)]"
            }`}
          >
            {labels?.[opt] ?? String(opt)}
          </button>
        ))}
      </div>
    </div>
  );
}

function NodeCard({
  node,
  selected,
  pendingLink,
  nowTick,
  onPromptChange,
  onPreview,
  onRetry,
}: {
  node: CanvasNode;
  selected: boolean;
  pendingLink: boolean;
  nowTick: number;
  onPromptChange: (prompt: string) => void;
  onPreview: () => void;
  onRetry: () => void;
}) {
  const bodyH = bodyHeight(node);
  const isVideo = (node.mediaContentType ?? "").startsWith("video/");
  const stageStart =
    node.job?.startedAt ?? node.job?.dispatchedAt ?? node.job?.createdAt ?? node.updatedAt;
  const elapsedSec = Math.max(
    0,
    Math.floor((nowTick - new Date(stageStart).getTime()) / 1000),
  );
  const stuckSuspected = !!node.job?.stuckSuspectedAt && node.job.status === "pending";
  const elapsed = `${Math.floor(elapsedSec / 60)}:${String(elapsedSec % 60).padStart(2, "0")}`;
  const Icon = node.type === "text" ? Type : node.type === "image" ? ImageIcon : Video;

  return (
    <article
      data-node-id={node.id}
      aria-label={`${TYPE_LABEL[node.type]}节点${node.title ? ` ${node.title}` : ""}`}
      className={`absolute rounded-2xl border bg-[var(--surface)] shadow-xl ${
        selected ? "border-[var(--accent)]" : "border-[var(--border)]"
      }`}
      style={{ left: node.x, top: node.y, width: node.w }}
    >
      <button
        type="button"
        data-port="in"
        data-node-id={node.id}
        aria-label={`${node.title || TYPE_LABEL[node.type]}节点的输入口`}
        className="absolute -left-3 z-10 h-6 min-h-0 w-6 rounded-full border-2 border-[#565b6a] bg-[var(--surface)]"
        style={{ top: HEADER_H + bodyH / 2 - 12 }}
      />
      <button
        type="button"
        data-port="out"
        data-node-id={node.id}
        aria-label={`${node.title || TYPE_LABEL[node.type]}节点的输出口，拖到其他节点连线`}
        className={`absolute -right-3 z-10 h-6 min-h-0 w-6 rounded-full border-2 ${
          pendingLink
            ? "border-[var(--accent)] bg-[var(--accent)]"
            : "border-[#565b6a] bg-[var(--surface)]"
        }`}
        style={{ top: HEADER_H + bodyH / 2 - 12 }}
      />

      <header
        className="flex cursor-grab items-center gap-1.5 px-3 active:cursor-grabbing"
        style={{ height: HEADER_H }}
      >
        <Icon size={14} className="shrink-0 text-[var(--dim)]" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
          {node.title || `${TYPE_LABEL[node.type]}节点`}
        </span>
        {node.status === "generating" && (
          <span className="flex shrink-0 items-center gap-1 text-[11px] text-[var(--warn)]">
            <Loader2 size={12} className="canvas-spinner" aria-hidden />
            {stuckSuspected ? "疑似卡住" : node.job ? STAGE_LABEL[node.job.stage] : "生成中"} {elapsed}
          </span>
        )}
        {node.status === "done" && node.mediaUrl && (
          <span className="flex shrink-0 items-center gap-0.5 text-[11px] text-[var(--ok)]">
            <Check size={12} aria-hidden /> 已生成
          </span>
        )}
        {node.status === "failed" && (
          <span className="shrink-0 text-[11px] text-[var(--bad)]">生成失败</span>
        )}
      </header>

      {node.type === "text" ? (
        <div className="px-3 pb-3" style={{ height: bodyH }}>
          <textarea
            {...FIELDS.saveCanvas.nodes.prompt}
            data-nodrag
            aria-label="文字节点内容"
            value={node.prompt}
            onChange={(e) => onPromptChange(e.target.value)}
            placeholder="写下画面描述，连到图片或视频节点…"
            className="h-full w-full resize-none rounded-xl bg-[var(--bg)] px-3 py-2.5 text-sm leading-6 outline-none placeholder:text-[var(--dim)]"
          />
        </div>
      ) : (
        <>
          <div
            className="relative mx-2 overflow-hidden rounded-xl bg-black/50"
            style={{ height: bodyH }}
          >
            {node.mediaUrl ? (
              isVideo ? (
                <video
                  data-nodrag
                  src={node.mediaUrl}
                  controls
                  muted
                  loop
                  playsInline
                  preload="metadata"
                  className="h-full w-full object-cover"
                />
              ) : (
                <img
                  src={node.mediaUrl}
                  alt={node.prompt || "节点图片"}
                  draggable={false}
                  className="h-full w-full object-cover"
                  onDoubleClick={onPreview}
                />
              )
            ) : node.status === "generating" ? (
              <div className="h-full" />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-[var(--dim)]">
                <Icon size={26} aria-hidden />
                <p className="text-xs leading-5">
                  {node.type === "image"
                    ? "写提示词文生图，或上传 / 连入参考图"
                    : "写提示词文生视频，或连入首帧图"}
                </p>
                <p className="text-[11px] tabular-nums">
                  {node.params.ratio}
                  {node.type === "video" &&
                    ` · ${node.params.duration}秒 · ${node.params.resolution}`}
                </p>
              </div>
            )}

            {node.status === "generating" && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/82 px-4 text-center text-white">
                <Loader2 size={26} className="canvas-spinner" aria-hidden />
                <p className="canvas-pulse text-sm">
                  {node.job ? STAGE_LABEL[node.job.stage] : "Muse 正在生成"}… {elapsed}
                </p>
                {stuckSuspected ? (
                  <p className="text-xs leading-5 text-[var(--warn)]">
                    超 30 分钟无阶段进展，疑似卡住；未标失败，慢生成不会被误杀
                  </p>
                ) : elapsedSec > 8 * 60 ? (
                  <p className="text-xs leading-5 text-white/70">
                    已超过 8 分钟仍在生成，阶段有进展就不会被判失败
                  </p>
                ) : (
                  node.type === "video" && (
                    <p className="text-xs leading-5 text-white/70">视频通常需要几分钟，可先去编辑其他节点</p>
                  )
                )}
              </div>
            )}

            {node.status === "failed" && node.error && (
              <div className="absolute inset-x-2 bottom-2 rounded-lg bg-black/75 px-2.5 py-2 text-xs leading-5 text-[var(--bad)]">
                <p className="line-clamp-3">{node.error}</p>
                <button
                  type="button"
                  data-nodrag
                  onClick={onRetry}
                  className="mt-1 rounded-full bg-[var(--accent)] px-3 py-1 font-medium text-[var(--on-accent)]"
                >
                  重新生成
                </button>
              </div>
            )}

            {node.mediaUrl && node.status !== "generating" && (
              <button
                type="button"
                data-nodrag
                aria-label="全屏预览"
                onClick={onPreview}
                className="absolute right-2 top-2 flex h-8 w-8 items-center justify-center rounded-full bg-black/55 text-white"
              >
                <Maximize size={14} aria-hidden />
              </button>
            )}
          </div>
          <p className="truncate px-3 py-2 text-xs text-[var(--dim)]" style={{ height: 36 }}>
            {node.prompt || "未写提示词，点选节点在下方填写"}
          </p>
        </>
      )}
    </article>
  );
}
