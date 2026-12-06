import { useEffect, useRef, useState } from "react";
import { formatTimer } from "../shared/timer";
import type { AiConfigSummary, Pose } from "../shared/types";
import { AiConfigPanel } from "./components/AiConfigPanel";
import { Buddy } from "./components/Buddy";
import { ChatPanel } from "./components/ChatPanel";
import { useTaskStore } from "./hooks/useTaskStore";
import { useTimerStore } from "./hooks/useTimerStore";
import { useHitTest, usePetDrag } from "./hooks/useWindowChrome";

const poseLabel: Record<Pose, string> = {
  sit: "刘看山在安静待着，双击打开聊天",
  lookup: "刘看山在听，双击打开聊天",
  read: "刘看山在看书，双击打开聊天",
  closeBook: "刘看山合上了书，双击打开聊天",
  ack: "刘看山在，双击打开聊天",
  draw: "刘看山在画画，双击打开聊天",
  pack: "刘看山在整理背包，双击打开聊天",
  play: "刘看山在玩，双击打开聊天",
  stretch: "刘看山在伸展，双击打开聊天",
};

export function App() {
  const store = useTaskStore();
  const timer = useTimerStore(store.expanded);
  const session = timer.view.session;
  const [systemStill, setSystemStill] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [configOpen, setConfigOpen] = useState(false);
  const [aiConfig, setAiConfig] = useState<AiConfigSummary | null>(null);
  const still = store.settings.reduceMotion || store.settings.doNotDisturb || systemStill;
  const { openExpanded } = store;

  useEffect(() => {
    const bridge = window.desktopBuddy;
    if (!bridge) return;
    let mounted = true;
    void bridge.loadAiConfig().then((summary) => {
      if (mounted) setAiConfig(summary);
    }).catch(() => undefined);
    const unsubscribe = bridge.onOpenAiConfig(() => {
      openExpanded();
      setConfigOpen(true);
    });
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [openExpanded]);

  useEffect(() => {
    if (!configOpen) return;
    let mounted = true;
    void window.desktopBuddy?.loadAiConfig().then((summary) => {
      if (mounted) setAiConfig(summary);
    }).catch(() => undefined);
    return () => {
      mounted = false;
    };
  }, [configOpen]);

  useEffect(() => {
    if (!store.expanded) setConfigOpen(false);
  }, [store.expanded]);
  const timerTag = session?.status === "elapsed" ? "时间到了" : session
    ? `${session.status === "paused" ? "已暂停 " : session.phase === "break" ? "休息 " : ""}${formatTimer(session.remainingMs)}`
    : null;
  const dragging = useRef(false);
  useHitTest(dragging, store.expanded);
  const onPetPointerDown = usePetDrag(dragging, store.openFromPet);
  const timerText = session
    ? `${session.status === "paused" ? "已暂停 " : session.phase === "break" ? "休息 " : ""}${formatTimer(session.remainingMs)}`
    : null;

  useEffect(() => {
    if (!store.expanded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (configOpen) {
        setConfigOpen(false);
        return;
      }
      store.collapseChat();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [store.expanded, store.collapseChat, configOpen]);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const apply = () => setSystemStill(media.matches);
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, []);

  return (
    <div className="stage">
      {store.expanded && (configOpen ? (
        <AiConfigPanel
          summary={aiConfig}
          onSave={async (input) => {
            if (!window.desktopBuddy) throw new Error("请在桌面窗口里保存设置。");
            const next = await window.desktopBuddy.saveAiConfig(input);
            setAiConfig(next);
            return next;
          }}
          onTest={(input) => {
            if (!window.desktopBuddy) {
              return Promise.resolve({ ok: false, endpoint: "", message: "请在桌面窗口里测试连接。" });
            }
            return window.desktopBuddy.testAiConfig(input);
          }}
          onSwitchProfile={async (profileId) => {
            if (!window.desktopBuddy) throw new Error("请在桌面窗口里切换配置。");
            const next = await window.desktopBuddy.switchAiProfile(profileId);
            setAiConfig(next);
            return next;
          }}
          onDeleteProfile={async (profileId) => {
            if (!window.desktopBuddy) throw new Error("请在桌面窗口里删除配置。");
            const next = await window.desktopBuddy.deleteAiProfile(profileId);
            setAiConfig(next);
            return next;
          }}
          onBack={() => setConfigOpen(false)}
        />
      ) : (
        <ChatPanel
          lines={store.chatLines}
          timerText={timerText}
          busy={store.chatBusy}
          aiConfig={aiConfig}
          onSubmit={(text) => void store.submitChat(text)}
          onChoose={(option) => void store.chooseChat(option)}
          onSwitchProfile={(profileId) => {
            void window.desktopBuddy?.switchAiProfile(profileId).then(setAiConfig).catch(() => undefined);
          }}
          onSelectEffort={(nextEffort) => {
            if (!aiConfig || !window.desktopBuddy) return;
            void window.desktopBuddy.saveAiConfig({
              profileId: aiConfig.activeProfileId,
              profileName: aiConfig.activeProfileName,
              baseUrl: aiConfig.baseUrl,
              model: aiConfig.model,
              apiFormat: aiConfig.apiFormat,
              stream: aiConfig.stream,
              supportsThinking: aiConfig.supportsThinking,
              reasoningEffort: nextEffort,
              reasoningEfforts: aiConfig.reasoningEfforts,
              contextWindow: aiConfig.contextWindow,
              maxOutputTokens: aiConfig.maxOutputTokens,
            }).then(setAiConfig).catch(() => undefined);
          }}
          onOpenConfig={() => setConfigOpen(true)}
        />
      ))}
      {!store.expanded && !still && !store.settings.doNotDisturb && !store.settings.hidden && store.reminderBubble && (
        <span className="timer-bubble reminder-bubble" aria-hidden="true">{store.reminderBubble}</span>
      )}
      {!store.expanded && !store.settings.doNotDisturb && !store.reminderBubble && timer.bubble && (
        <span className="timer-bubble" aria-hidden="true">
          {timer.bubble === "focus-ended" ? "这轮时间到了" : "休息时间到了"}
        </span>
      )}
      <div className="visually-hidden" role="status" aria-atomic="true">{store.reminderSpoken || timer.spoken}</div>
      <div
        className="pet"
        data-interactive
        role="button"
        tabIndex={0}
        aria-label={!store.expanded && session?.status === "elapsed" ? "时间到了，双击打开聊天" : poseLabel[store.pose]}
        aria-expanded={store.expanded}
        onPointerDown={onPetPointerDown}
        onContextMenu={(event) => {
          event.preventDefault();
          void window.desktopBuddy?.showMenu();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            store.openFromPet();
          }
        }}
      >
        <Buddy pose={store.pose} resting={store.resting} still={still} />
        {store.reminderMark && <span className="reminder-mark">记</span>}
        {!store.expanded && timerTag && <span className="timer-tag" role="timer" aria-live="off">{timerTag}</span>}
      </div>
    </div>
  );
}
