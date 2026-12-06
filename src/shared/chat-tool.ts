import { z } from "zod";

const minutesSchema = z.preprocess((value) => {
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return value;
}, z.union([z.literal(5), z.literal(10), z.literal(15)]));

const emptyArgs = z.object({}).passthrough().optional();

const reminderArgs = z.object({
  kind: z.enum(["return", "departure"]),
  purpose: z.string().trim().min(1).max(80),
  eventAt: z.string().trim().min(1),
  leadMinutes: z.number().int().min(0).max(180).optional(),
});

const actionSchemas = {
  reply: emptyArgs,
  startTimer: z.object({ minutes: minutesSchema }),
  pauseTimer: emptyArgs,
  resumeTimer: emptyArgs,
  endTimer: emptyArgs,
  extendTimer: emptyArgs,
  breakTimer: emptyArgs,
  planDay: z.object({ wish: z.string().trim().min(1) }),
  confirmPlan: emptyArgs,
  parkNote: z.object({ text: z.string().trim().min(1) }),
  createReminder: reminderArgs,
  play: emptyArgs,
  stretch: emptyArgs,
  look: emptyArgs,
  pauseTask: emptyArgs,
  continueTask: emptyArgs,
  completeStep: emptyArgs,
  shrinkStep: emptyArgs,
} as const;

export type ChatActionName = keyof typeof actionSchemas;

export type ChatAction = {
  [Name in ChatActionName]: {
    tool: Name;
    args: z.infer<(typeof actionSchemas)[Name]>;
  };
}[ChatActionName];

export interface ChatChoice {
  label: string;
  tool: ChatAction["tool"];
  args: ChatAction["args"];
}

export type ChatTool =
  | (ChatAction & { message: string })
  | { tool: "choose"; message: string; options: ChatChoice[] };

export interface ChatHistoryItem {
  role: "user" | "assistant";
  content: string;
}

export interface ChatRouteInput {
  text: string;
  taskTitle: string;
  currentStep: string;
  focusRunning: boolean;
  history?: ChatHistoryItem[];
}

export function readAction(tool: unknown, args: unknown): ChatAction | null {
  if (typeof tool !== "string" || !(tool in actionSchemas)) return null;
  const name = tool as ChatActionName;
  const parsed = actionSchemas[name].safeParse(args ?? {});
  if (!parsed.success) return null;
  return { tool: name, args: parsed.data } as ChatAction;
}

function readMessage(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function readChatTool(text: string): ChatTool | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(match[0]);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;
  const record = payload as { tool?: unknown; args?: unknown; message?: unknown };
  const message = readMessage(record.message);
  if (record.tool === "choose") {
    const raw = record.args && typeof record.args === "object"
      ? (record.args as { options?: unknown }).options
      : undefined;
    if (!Array.isArray(raw)) return null;
    const options: ChatChoice[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const option = item as { tool?: unknown; args?: unknown; label?: unknown };
      const action = readAction(option.tool, option.args);
      const label = typeof option.label === "string" ? option.label.trim() : "";
      if (!action || !label || action.tool === "reply") continue;
      options.push({ label, tool: action.tool, args: action.args });
      if (options.length === 4) break;
    }
    if (options.length < 2) return null;
    return { tool: "choose", message, options };
  }
  const action = readAction(record.tool, record.args);
  if (!action) return null;
  return { ...action, message };
}
