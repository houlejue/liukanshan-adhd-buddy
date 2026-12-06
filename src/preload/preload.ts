import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";
import type { ChatRouteInput, ChatTool } from "../shared/chat-tool";
import type { Reminder, ReminderCue } from "../shared/reminders";
import type { TimerUpdate } from "../shared/timer";
import type {
  AiConfigSummary,
  AppState,
  BuddyState,
  DesktopBuddyApi,
  LoadResult,
  PetSettings,
  ProposeStepInput,
  SaveAiConfigInput,
  TestAiConfigInput,
  TestAiConfigResult,
  WindowLayout,
} from "../shared/types";

const IPC_CHANNELS = {
  stateLoad: "state:load",
  stateSave: "state:save",
  aiProposeStep: "ai:propose-step",
  aiRouteChat: "ai:route-chat",
  aiShrinkStep: "ai:shrink-step",
  aiUnstick: "ai:unstick",
  aiConfigLoad: "ai:config-load",
  aiConfigSave: "ai:config-save",
  aiConfigTest: "ai:config-test",
  aiProfileSwitch: "ai:profile-switch",
  aiProfileDelete: "ai:profile-delete",
  aiOpenConfig: "ai:open-config",
  buddySetState: "buddy:set-state",
  timerGet: "timer:get",
  timerCommand: "timer:command",
  timerUpdate: "timer:update",
  windowClosePanel: "window:close-panel",
  windowSetLayout: "window:set-layout",
  windowSetIgnoreMouse: "window:set-ignore-mouse",
  windowMoveBy: "window:move-by",
  settingsLoad: "settings:load",
  settingsSave: "settings:save",
  settingsUpdated: "settings:updated",
  windowShowMenu: "window:show-menu",
  windowHide: "window:hide",
  windowQuit: "window:quit",
  remindersLoad: "reminders:load",
  remindersCreate: "reminders:create",
  remindersCancel: "reminders:cancel",
  remindersActivity: "reminders:activity",
  remindersUpdated: "reminders:updated",
  remindersCue: "reminders:cue",
} as const;

const api: DesktopBuddyApi = {
  loadState: () => ipcRenderer.invoke(IPC_CHANNELS.stateLoad) as Promise<LoadResult>,
  saveState: (state: AppState) => ipcRenderer.invoke(IPC_CHANNELS.stateSave, state) as Promise<AppState>,
  proposeStep: (input: ProposeStepInput) => ipcRenderer.invoke(IPC_CHANNELS.aiProposeStep, input),
  routeChat: (input: ChatRouteInput) => ipcRenderer.invoke(IPC_CHANNELS.aiRouteChat, input) as Promise<ChatTool | null>,
  shrinkStep: (input: ProposeStepInput) => ipcRenderer.invoke(IPC_CHANNELS.aiShrinkStep, input),
  unstick: (input: ProposeStepInput) => ipcRenderer.invoke(IPC_CHANNELS.aiUnstick, input),
  loadAiConfig: () => ipcRenderer.invoke(IPC_CHANNELS.aiConfigLoad) as Promise<AiConfigSummary>,
  saveAiConfig: (input: SaveAiConfigInput) => ipcRenderer.invoke(IPC_CHANNELS.aiConfigSave, input) as Promise<AiConfigSummary>,
  testAiConfig: (input: TestAiConfigInput) => ipcRenderer.invoke(IPC_CHANNELS.aiConfigTest, input) as Promise<TestAiConfigResult>,
  switchAiProfile: (profileId: string) => ipcRenderer.invoke(IPC_CHANNELS.aiProfileSwitch, profileId) as Promise<AiConfigSummary>,
  deleteAiProfile: (profileId: string) => ipcRenderer.invoke(IPC_CHANNELS.aiProfileDelete, profileId) as Promise<AiConfigSummary>,
  onOpenAiConfig: (listener) => {
    const receive = () => listener();
    ipcRenderer.on(IPC_CHANNELS.aiOpenConfig, receive);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.aiOpenConfig, receive);
  },
  setBuddyState: (state: BuddyState) => ipcRenderer.invoke(IPC_CHANNELS.buddySetState, state),
  closePanel: () => ipcRenderer.invoke(IPC_CHANNELS.windowClosePanel),
  setLayout: (layout: WindowLayout) => ipcRenderer.invoke(IPC_CHANNELS.windowSetLayout, layout),
  setIgnoreMouseEvents: (ignore: boolean) => ipcRenderer.invoke(IPC_CHANNELS.windowSetIgnoreMouse, ignore),
  moveBy: (dx: number, dy: number) => ipcRenderer.invoke(IPC_CHANNELS.windowMoveBy, dx, dy),
  getTimer: () => ipcRenderer.invoke(IPC_CHANNELS.timerGet),
  commandTimer: (command) => ipcRenderer.invoke(IPC_CHANNELS.timerCommand, command),
  onTimerUpdate: (listener) => {
    const receive = (_event: IpcRendererEvent, update: TimerUpdate) => listener(update);
    ipcRenderer.on(IPC_CHANNELS.timerUpdate, receive);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.timerUpdate, receive);
  },
  loadSettings: () => ipcRenderer.invoke(IPC_CHANNELS.settingsLoad),
  saveSettings: (settings: PetSettings) => ipcRenderer.invoke(IPC_CHANNELS.settingsSave, settings),
  onSettings: (listener) => {
    const receive = (_event: IpcRendererEvent, settings: PetSettings) => listener(settings);
    ipcRenderer.on(IPC_CHANNELS.settingsUpdated, receive);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.settingsUpdated, receive);
  },
  showMenu: () => ipcRenderer.invoke(IPC_CHANNELS.windowShowMenu),
  hideToTray: () => ipcRenderer.invoke(IPC_CHANNELS.windowHide),
  quit: () => ipcRenderer.invoke(IPC_CHANNELS.windowQuit),
  loadReminders: () => ipcRenderer.invoke(IPC_CHANNELS.remindersLoad),
  createReminder: (input) => ipcRenderer.invoke(IPC_CHANNELS.remindersCreate, input) as Promise<Reminder[]>,
  cancelReminder: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.remindersCancel, id) as Promise<Reminder[]>,
  setReminderActivity: (activity) => ipcRenderer.invoke(IPC_CHANNELS.remindersActivity, activity),
  onReminders: (listener) => {
    const receive = (_event: IpcRendererEvent, reminders: Reminder[]) => listener(reminders);
    ipcRenderer.on(IPC_CHANNELS.remindersUpdated, receive);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.remindersUpdated, receive);
  },
  onReminderCue: (listener) => {
    const receive = (_event: IpcRendererEvent, cue: ReminderCue) => listener(cue);
    ipcRenderer.on(IPC_CHANNELS.remindersCue, receive);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.remindersCue, receive);
  },
};

contextBridge.exposeInMainWorld("desktopBuddy", api);
