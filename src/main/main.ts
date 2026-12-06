import { app, BrowserWindow, powerMonitor } from "electron";
import path from "node:path";
import { IPC_CHANNELS } from "../shared/ipc";
import { createInitialAppState, type AppState } from "../shared/types";
import { registerIpcHandlers } from "./ipc";
import { userConfigPath } from "./services/ai-config";
import { loadState, stateFilePath } from "./services/storage-service";
import { TimerService } from "./services/timer-service";
import { TimerStorage } from "./services/timer-storage";
import { createPresence } from "./presence";
import { loadSettings } from "./services/settings-service";
import { createReminderService } from "./services/reminder-service";
import { createMainWindow, getMainWindow } from "./window";

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  let appState: AppState = createInitialAppState();
  let loadNotice: string | null = null;

  let reveal = () => {
    const window = getMainWindow();
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
  };

  app.on("second-instance", () => reveal());

  app.whenReady().then(async () => {
    const loaded = await loadState();
    appState = loaded.state;
    loadNotice = loaded.notice;
    const send = (channel: string, payload: unknown) => {
      const window = getMainWindow();
      if (window && !window.webContents.isDestroyed()) window.webContents.send(channel, payload);
    };
    let onTimerEnded = () => {};
    const timer = new TimerService(new TimerStorage(path.join(app.getPath("userData"), "timer.json")), (update) => {
      send(IPC_CHANNELS.timerUpdate, update);
      if (update.event === "focus-ended") onTimerEnded();
    });
    timer.restore(appState);
    const ticker = setInterval(() => timer.tick(), 250);

    const settings = await loadSettings();
    const presence = createPresence(
      settings,
      (next) => {
        send(IPC_CHANNELS.settingsUpdated, next);
      },
      () => send(IPC_CHANNELS.aiOpenConfig, undefined),
    );
    const reminders = createReminderService({
      filePath: path.join(app.getPath("userData"), "reminders.json"),
      settings: () => presence.getSettings(),
      send,
    });
    onTimerEnded = () => reminders.onTimerEnded();
    const freeze = () => {
      timer.interrupt();
      reminders.sleep();
    };
    const thaw = () => {
      timer.interrupt(true);
      reminders.wake();
    };
    powerMonitor.on("suspend", freeze);
    powerMonitor.on("lock-screen", freeze);
    powerMonitor.on("resume", thaw);
    powerMonitor.on("unlock-screen", thaw);
    app.on("before-quit", () => {
      timer.interrupt();
      reminders.stop();
    });
    app.on("will-quit", () => clearInterval(ticker));
    await reminders.load();

    reveal = () => presence.reveal();
    if (presence.getSettings().hidden && !presence.trayAvailable) {
      await presence.update({ ...presence.getSettings(), hidden: false });
    }
    const openWindow = () => {
      const window = createMainWindow(!presence.getSettings().hidden);
      window.on("session-end", freeze);
    };
    console.log(`[buddy] state: ${stateFilePath()}`);
    console.log(`[buddy] config: ${userConfigPath()}`);
    registerIpcHandlers({
      getState: () => appState,
      getNotice: () => loadNotice,
      setState: (next) => {
        appState = next;
      },
    }, timer, presence, reminders);
    openWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) openWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
