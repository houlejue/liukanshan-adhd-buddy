import { ipcMain } from "electron";
import type { ChatHistoryItem } from "../shared/chat-tool";
import { IPC_CHANNELS } from "../shared/ipc";
import { timerCommandSchema, timerStep } from "../shared/timer";
import type { AppState, BuddyState, StepMode, WindowLayout } from "../shared/types";
import { appStateSchema, proposeStepSchema, readPetSettings, saveAiConfigSchema, testAiConfigSchema } from "../shared/validators";
import {
  deleteAiProfile,
  getAiConfigSummary,
  loadAiConfig,
  resolveTestAiConfig,
  saveAiConfig,
  switchAiProfile,
} from "./services/ai-config";
import { createProposal, fallbackProposal, routeChat, testAiConnection } from "./services/ai-gateway";
import { saveState } from "./services/storage-service";
import { prepareForSave } from "./services/task-service";
import { sameTaskMachine } from "../shared/task";
import type { TimerService } from "./services/timer-service";
import type { Presence } from "./presence";
import type { ReminderService } from "./services/reminder-service";
import { moveWindowBy, setWindowIgnoreMouse, setWindowLayout } from "./window";

interface StateStore {
  getState(): AppState;
  getNotice(): string | null;
  setState(state: AppState): void;
}

const BUDDY_STATES = new Set<BuddyState>(["idle", "working", "paused", "completed"]);

function asRecord(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
}

async function propose(mode: StepMode, payload: unknown) {
  const source = asRecord(payload);
  const parsed = proposeStepSchema.safeParse({ ...source, mode });
  if (!parsed.success) {
    return fallbackProposal({
      requestId: typeof source.requestId === "string" ? source.requestId : "invalid",
      taskTitle: typeof source.taskTitle === "string" ? source.taskTitle : "",
      currentStep: typeof source.currentStep === "string" ? source.currentStep : undefined,
      userMessage: typeof source.userMessage === "string" ? source.userMessage : "",
      mode,
    });
  }
  return createProposal(parsed.data, loadAiConfig());
}

export function registerIpcHandlers(
  store: StateStore,
  timer: TimerService,
  presence: Presence,
  reminders: ReminderService,
): void {
  const save = (state: AppState) => {
    const next = prepareForSave(state);
    return timer.saveTaskChange(next, () => saveState(next), store.setState);
  };

  ipcMain.handle(IPC_CHANNELS.stateLoad, () => ({ state: store.getState(), notice: store.getNotice() }));

  ipcMain.handle(IPC_CHANNELS.stateSave, async (_event, payload: unknown) => {
    const parsed = appStateSchema.safeParse(payload);
    if (!parsed.success) throw new Error("还没能保存，请再试一次");
    const next = prepareForSave(parsed.data);
    if (sameTaskMachine(store.getState(), next)) {
      const saved = await saveState(next);
      store.setState(saved);
      return saved;
    }
    return save(parsed.data);
  });

  ipcMain.handle(IPC_CHANNELS.buddySetState, async (_event, state: BuddyState) => {
    if (!BUDDY_STATES.has(state)) throw new Error("无法切换角色状态");
    await save({ ...store.getState(), buddyState: state, updatedAt: new Date().toISOString() });
  });

  ipcMain.handle(IPC_CHANNELS.timerGet, () => timer.read());
  ipcMain.handle(IPC_CHANNELS.timerCommand, (_event, payload: unknown) => {
    const parsed = timerCommandSchema.safeParse(payload);
    if (!parsed.success) throw new Error("无法执行计时操作");
    return timer.command(parsed.data, store.getState());
  });

  ipcMain.handle(IPC_CHANNELS.aiProposeStep, (_event, payload: unknown) => propose("start", payload));
  ipcMain.handle(IPC_CHANNELS.aiConfigLoad, () => getAiConfigSummary());
  ipcMain.handle(IPC_CHANNELS.aiConfigSave, async (_event, payload: unknown) => {
    const parsed = saveAiConfigSchema.safeParse(payload);
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "配置没能保存，请检查输入");
    return saveAiConfig(parsed.data);
  });
  ipcMain.handle(IPC_CHANNELS.aiConfigTest, async (_event, payload: unknown) => {
    const parsed = testAiConfigSchema.safeParse(payload);
    if (!parsed.success) {
      return {
        ok: false,
        endpoint: "",
        message: parsed.error.issues[0]?.message ?? "请检查配置输入",
      };
    }
    return testAiConnection(resolveTestAiConfig(parsed.data));
  });
  ipcMain.handle(IPC_CHANNELS.aiProfileSwitch, async (_event, profileId: unknown) => {
    if (typeof profileId !== "string" || !profileId.trim()) throw new Error("未指定模型配置");
    return switchAiProfile(profileId);
  });
  ipcMain.handle(IPC_CHANNELS.aiProfileDelete, async (_event, profileId: unknown) => {
    if (typeof profileId !== "string" || !profileId.trim()) throw new Error("未指定模型配置");
    return deleteAiProfile(profileId);
  });
  ipcMain.handle(IPC_CHANNELS.aiRouteChat, (_event, payload: unknown) => {
    const source = asRecord(payload);
    const text = typeof source.text === "string" ? source.text : "";
    const taskTitle = typeof source.taskTitle === "string" ? source.taskTitle : "";
    const currentStep = typeof source.currentStep === "string" ? source.currentStep : "";
    const history: ChatHistoryItem[] = [];
    if (Array.isArray(source.history)) {
      for (const item of source.history.slice(-20)) {
        if (!item || typeof item !== "object") continue;
        const entry = item as { role?: unknown; content?: unknown };
        if ((entry.role === "user" || entry.role === "assistant") && typeof entry.content === "string") {
          const trimmed = entry.content.trim().slice(0, 2000);
          if (trimmed) history.push({ role: entry.role, content: trimmed });
        }
      }
    }
    return routeChat({
      text,
      taskTitle,
      currentStep,
      focusRunning: source.focusRunning === true,
      history,
    }, loadAiConfig());
  });
  for (const [channel, mode] of [
    [IPC_CHANNELS.aiShrinkStep, "shrink"], [IPC_CHANNELS.aiUnstick, "unstick"],
  ] as const) {
    ipcMain.handle(channel, (_event, payload: unknown) => {
      const state = store.getState();
      const step = timerStep(state);
      if (step) timer.command({ type: "hold", step }, state);
      return propose(mode, payload);
    });
  }

  ipcMain.handle(IPC_CHANNELS.windowClosePanel, () => {
    setWindowLayout("collapsed");
  });

  ipcMain.handle(IPC_CHANNELS.windowSetLayout, (_event, layout: WindowLayout) => {
    if (layout !== "collapsed" && layout !== "expanded") return;
    setWindowLayout(layout);
  });

  ipcMain.handle(IPC_CHANNELS.windowSetIgnoreMouse, (_event, ignore: unknown) => {
    if (typeof ignore !== "boolean") return;
    setWindowIgnoreMouse(ignore);
  });

  ipcMain.handle(IPC_CHANNELS.windowMoveBy, (_event, dx: unknown, dy: unknown) => {
    if (typeof dx !== "number" || typeof dy !== "number") return;
    moveWindowBy(dx, dy);
  });

  ipcMain.handle(IPC_CHANNELS.settingsLoad, () => ({ ...presence.getSettings(), tray: presence.trayAvailable }));
  ipcMain.handle(IPC_CHANNELS.settingsSave, (_event, payload: unknown) => {
    const parsed = readPetSettings(payload);
    if (!parsed) throw new Error("设置没能保存");
    return presence.update(parsed);
  });
  ipcMain.handle(IPC_CHANNELS.remindersLoad, () => reminders.read());
  ipcMain.handle(IPC_CHANNELS.remindersCreate, (_event, payload: unknown) => reminders.create(payload));
  ipcMain.handle(IPC_CHANNELS.remindersCancel, (_event, id: unknown) => {
    if (typeof id !== "string") throw new Error("没能取消。");
    return reminders.cancel(id);
  });
  ipcMain.handle(IPC_CHANNELS.remindersActivity, (_event, payload: unknown) => reminders.setActivity(payload));
  ipcMain.handle(IPC_CHANNELS.windowShowMenu, () => presence.showMenu());
  ipcMain.handle(IPC_CHANNELS.windowHide, () => presence.hideToTray());
  ipcMain.handle(IPC_CHANNELS.windowQuit, () => presence.quit());
}
