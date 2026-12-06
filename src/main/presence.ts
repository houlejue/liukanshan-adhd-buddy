import { app, dialog, Menu, nativeImage, Tray, type MenuItemConstructorOptions } from "electron";
import type { PetSettings } from "../shared/types";
import { saveSettings } from "./services/settings-service";
import { getMainWindow } from "./window";

export interface Presence {
  trayAvailable: boolean;
  getSettings(): PetSettings;
  update(settings: PetSettings): Promise<PetSettings>;
  showMenu(): void;
  hideToTray(): Promise<boolean>;
  reveal(): void;
  quit(): void;
}

function trayImage() {
  const size = 16;
  const buffer = Buffer.alloc(size * size * 4);
  for (let index = 0; index < size * size; index += 1) {
    const x = index % size;
    const y = Math.floor(index / size);
    const dx = x - 7.5;
    const dy = y - 7.5;
    const inside = dx * dx + dy * dy < 36;
    buffer[index * 4] = inside ? 147 : 0;
    buffer[index * 4 + 1] = inside ? 81 : 0;
    buffer[index * 4 + 2] = inside ? 99 : 0;
    buffer[index * 4 + 3] = inside ? 255 : 0;
  }
  return nativeImage.createFromBitmap(buffer, { width: size, height: size });
}

export function createPresence(
  initial: PetSettings,
  broadcast: (settings: PetSettings) => void,
  onOpenAiConfig?: () => void,
): Presence {
  let settings = initial;
  let tray: Tray | null = null;

  const persist = async (next: PetSettings) => {
    settings = await saveSettings(next);
    broadcast(settings);
    return settings;
  };

  const reveal = () => {
    const window = getMainWindow();
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (settings.hidden) void persist({ ...settings, hidden: false });
  };

  const hideToTray = async () => {
    if (!tray) return false;
    const window = getMainWindow();
    const options = {
      type: "info" as const,
      message: "刘看山会收起到托盘",
      detail: "点托盘图标可以再打开。",
      buttons: ["收起到托盘", "取消"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    };
    const choice = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    if (choice.response !== 0) return false;
    await persist({ ...settings, hidden: true });
    window?.hide();
    return true;
  };

  try {
    tray = new Tray(trayImage());
    tray.setToolTip("刘看山");
    tray.on("click", () => reveal());
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "打开刘看山", click: () => reveal() },
      { label: "模型设置", click: () => { reveal(); onOpenAiConfig?.(); } },
      { label: "退出", click: () => app.quit() },
    ]));
  } catch (error) {
    console.error("[buddy] 托盘不可用:", error instanceof Error ? error.message : "未知错误");
  }

  return {
    trayAvailable: Boolean(tray),
    getSettings: () => settings,
    update: persist,
    reveal,
    showMenu() {
      const window = getMainWindow();
      if (!window) return;
      const template: MenuItemConstructorOptions[] = [
        {
          label: settings.reduceMotion ? "恢复动画" : "少动画",
          click: () => void persist({ ...settings, reduceMotion: !settings.reduceMotion }),
        },
        {
          label: settings.doNotDisturb ? "取消勿扰" : "临时勿扰",
          click: () => void persist({ ...settings, doNotDisturb: !settings.doNotDisturb }),
        },
        {
          label: settings.companion === "quiet" ? "按约定提醒" : "安静陪伴",
          click: () => void persist({
            ...settings,
            companion: settings.companion === "quiet" ? "arranged" : "quiet",
          }),
        },
      ];
      if (tray) template.push({ label: "隐藏到托盘", click: () => void hideToTray() });
      template.push(
        { label: "模型设置", click: () => { reveal(); onOpenAiConfig?.(); } },
        { type: "separator" },
        { label: "退出", click: () => app.quit() },
      );
      Menu.buildFromTemplate(template).popup({ window });
    },
    hideToTray,
    quit: () => app.quit(),
  };
}
