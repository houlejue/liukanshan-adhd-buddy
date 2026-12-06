import { useEffect, useRef, useState } from "react";
import { ACTIVITY_MS, activityChoices, activityPose, requestActivity, type ActivityKind } from "../../shared/activity";
import { AMBIENT_GAP_MS, ambientAllowed, nextAmbientPose } from "../../shared/ambient";
import type { ChatAction, ChatChoice, ChatTool } from "../../shared/chat-tool";
import { departureOccupancy, planDay, type DayPlan, type PlanBlock } from "../../shared/day-plan";
import { poseFor, shouldHoldTimer, type TimerTouch } from "../../shared/interaction";
import { classifyIntent, rejectionAfter } from "../../shared/intent";
import {
  activeTask,
  addParkedNote,
  completeStep,
  confirmStep,
  createTask,
  finishTask,
  latestDone,
  pauseTask,
  releaseActive,
  removeParkedNote,
  resumeSummary,
  resumeTask,
  upsertTask,
  withNote,
} from "../../shared/task";
import {
  createDefaultPetSettings,
  createInitialAppState,
  type AiStepResult,
  type AppState,
  type HelpIntent,
  type InteractionState,
  type PetSettings,
  type Pose,
  type StepMode,
  type Task,
} from "../../shared/types";
import type { Reminder, ReminderCue } from "../../shared/reminders";
import { REMINDER_CUE_MS } from "../../shared/reminders";
import { formatTimer, sameStep, timerStep, type TimerStep } from "../../shared/timer";

export interface StatusNote {
  text: string;
  tone: "info" | "saved" | "warn";
}

export interface PanelAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

export interface PanelField {
  value: string;
  placeholder: string;
  aria: string;
  onChange: (value: string) => void;
  type?: "text" | "time" | "number";
}

export interface PanelReminder {
  id: string;
  text: string;
  action: string;
  onAction: () => void;
  disabled?: boolean;
}

export interface PanelNote {
  id: string;
  text: string;
  onStart: () => void;
  onDelete: () => void;
  disabled?: boolean;
}

type Composer = "start" | "tooMany" | "clarify" | "aside" | "park" | "remindReturn" | "remindLeave" | "dayPlan";

export interface PanelPlanLine {
  id: string;
  text: string;
  onRemove?: () => void;
}

export interface PanelPlan {
  until: string;
  onUntil: (value: string) => void;
  lines: PanelPlanLine[];
  name: string;
  start: string;
  end: string;
  important: boolean;
  onName: (value: string) => void;
  onStart: (value: string) => void;
  onEnd: (value: string) => void;
  onImportant: () => void;
  onAdd: () => void;
  wish: string;
  onWish: (value: string) => void;
}
type CloseKind = "pause" | "finish";

type ChatDraft =
  | { kind: "text"; role: "user" | "buddy"; text: string }
  | { kind: "plan"; text: string }
  | { kind: "choices"; options: ChatChoice[] };

export type ChatLine =
  | { id: string; kind: "text"; role: "user" | "buddy"; text: string }
  | { id: string; kind: "plan"; text: string }
  | { id: string; kind: "choices"; options: ChatChoice[] };

export interface TaskPanelModel {
  title: string;
  field: PanelField | null;
  entries: PanelAction[];
  summary: string | null;
  message: string | null;
  notes: PanelNote[] | null;
  extraFields: PanelField[] | null;
  reminders: PanelReminder[] | null;
  plan: PanelPlan | null;
  ack: string | null;
  stepLabel: string | null;
  stepText: string | null;
  status: StatusNote | null;
  primary: PanelAction | null;
  secondary: PanelAction[];
  timerStep: TimerStep | null;
  timerDisabled: boolean;
  settings: {
    reduceMotion: boolean;
    doNotDisturb: boolean;
    companion: PetSettings["companion"];
    canHide: boolean;
    onToggleMotion: () => void;
    onToggleDnd: () => void;
    onToggleCompanion: () => void;
    onHide: () => void;
  };
  onCollapse: () => void;
}

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `task-${Date.now()}`;
}

function todayAt(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const next = new Date();
  next.setHours(Number(match[1]), Number(match[2]), 0, 0);
  return next.getTime();
}

function reminderClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function planClock(ms: number): string {
  return reminderClock(new Date(ms).toISOString());
}

function reminderText(item: Reminder): string {
  const when = reminderClock(item.eventAt);
  if (item.status === "missed") return `已错过：${item.purpose}`;
  if (item.kind === "departure") return `${when} 出发前 ${item.leadMinutes ?? 0} 分钟 · ${item.purpose}`;
  if (item.status === "scheduled") return `${when} ${item.purpose}`;
  return item.purpose;
}

function canResume(task: Task | null): boolean {
  if (!task || task.status === "completed") return false;
  return Boolean(task.bookmark || task.currentStep.trim() || task.completedSteps.length || task.status === "paused");
}

function interactionOf(input: {
  closing: boolean;
  awaitingProposal: boolean;
  proposal: boolean;
  listening: boolean;
  awaitingContinue: boolean;
  quiet: boolean;
  task: Task | null;
}): InteractionState {
  if (input.closing) return "closing";
  if (input.awaitingProposal) return "helping";
  if (input.proposal) return "proposing";
  if (input.listening) return "listening";
  if (input.awaitingContinue) return "returning";
  if (input.quiet) return input.task?.status === "paused" ? "resting" : "ambient";
  if (!input.task) return "ambient";
  if (input.task.status === "completed" || input.task.status === "paused") return "resting";
  if (input.task.currentStep.trim()) return "accompanying";
  return "listening";
}

export function useTaskStore() {
  const [appState, setAppState] = useState<AppState | null>(null);
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const [ready, setReady] = useState(false);
  const [proposal, setProposal] = useState<AiStepResult | null>(null);
  const [stuck, setStuck] = useState(false);
  const [awaitingProposal, setAwaitingProposal] = useState(false);
  const [awaitingContinue, setAwaitingContinue] = useState(false);
  const [titleInput, setTitleInput] = useState("");
  const [noteInput, setNoteInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<StatusNote | null>(null);
  const [rejections, setRejections] = useState(0);
  const [composer, setComposer] = useState<Composer | null>(null);
  const [comfort, setComfort] = useState(false);
  const [words, setWords] = useState<string | null>(null);
  const [quiet, setQuiet] = useState(false);
  const [noteList, setNoteList] = useState(false);
  const [freshStart, setFreshStart] = useState(false);
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [reminderList, setReminderList] = useState(false);
  const [remindTime, setRemindTime] = useState("");
  const [remindPurpose, setRemindPurpose] = useState("");
  const [remindLead, setRemindLead] = useState("15");
  const [reminderBubble, setReminderBubble] = useState<string | null>(null);
  const [reminderSpoken, setReminderSpoken] = useState("");
  const [closing, setClosing] = useState<CloseKind | null>(null);
  const [closeFailed, setCloseFailed] = useState(false);
  const [lookingUp, setLookingUp] = useState(false);
  const [acknowledging, setAcknowledging] = useState(false);
  const [justClosed, setJustClosed] = useState(false);
  const [settings, setSettings] = useState<PetSettings>(createDefaultPetSettings());
  const [focusRunning, setFocusRunning] = useState(false);
  const [ambientPose, setAmbientPose] = useState<Pose | null>(null);
  const [activity, setActivity] = useState<{ kind: ActivityKind; startedAt: number; motion: boolean } | null>(null);
  const [activityEnded, setActivityEnded] = useState(false);
  const [planUntil, setPlanUntil] = useState("23:00");
  const [planBlocks, setPlanBlocks] = useState<PlanBlock[]>([]);
  const [planName, setPlanName] = useState("");
  const [planStart, setPlanStart] = useState("");
  const [planEnd, setPlanEnd] = useState("");
  const [planImportant, setPlanImportant] = useState(false);
  const [planWish, setPlanWish] = useState("");
  const [planReady, setPlanReady] = useState<DayPlan | null>(null);
  const [chatLines, setChatLines] = useState<ChatLine[]>([]);
  const chatLinesRef = useRef<ChatLine[]>([]);
  const [chatBusy, setChatBusy] = useState(false);
  const [tray, setTray] = useState(false);
  const stateRef = useRef<AppState | null>(null);
  const planReadyRef = useRef<DayPlan | null>(null);
  const chatLock = useRef(false);
  const settingsRef = useRef(settings);
  const requestRef = useRef(0);
  const savingRef = useRef(false);
  const lookTimer = useRef(0);
  const ackTimer = useRef(0);
  const closeTimer = useRef(0);
  const reminderTimer = useRef(0);
  const activityTimer = useRef(0);

  const remember = (next: AppState) => {
    stateRef.current = next;
    setAppState(next);
  };

  const rememberSettings = (next: PetSettings) => {
    settingsRef.current = next;
    setSettings(next);
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const bridge = window.desktopBuddy;
        const loaded = bridge
          ? await bridge.loadState()
          : { state: createInitialAppState(), notice: null };
        if (cancelled) return;
        remember(loaded.state);
        if (loaded.notice) setStatus({ text: loaded.notice, tone: "warn" });
        const current = activeTask(loaded.state);
        if (loaded.notice) {
          setExpanded(true);
        } else if (current && (current.status === "active" || current.status === "paused" || current.status === "completed")) {
          if (current.status !== "completed" && (current.status === "paused" || current.currentStep.trim())) setAwaitingContinue(true);
          setExpanded(true);
        } else {
          setExpanded(false);
        }
        if (bridge) {
          const stored = await bridge.loadSettings();
          if (!cancelled) {
            rememberSettings(stored);
            setTray(stored.tray);
          }
        }
      } catch {
        if (!cancelled) {
          remember(createInitialAppState());
          setExpanded(false);
          setStatus({ text: "上次的进度没能读出来，可以从一个新任务开始。", tone: "warn" });
        }
      } finally {
        if (!cancelled) setReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const bridge = window.desktopBuddy;
    if (!bridge) return;
    return bridge.onSettings(rememberSettings);
  }, []);

  useEffect(() => {
    const bridge = window.desktopBuddy;
    if (!bridge) return;
    let mounted = true;
    const showCue = (cue: ReminderCue) => {
      if (cue.level === "inline") {
        setStatus({ text: cue.text, tone: "info" });
        return;
      }
      setReminderSpoken(cue.text);
      setStatus({ text: cue.text, tone: "info" });
      window.clearTimeout(reminderTimer.current);
      reminderTimer.current = window.setTimeout(() => {
        setReminderBubble(null);
        setReminderSpoken("");
      }, REMINDER_CUE_MS);
      if (cue.level === "lookup") {
        setLookingUp(true);
        window.clearTimeout(lookTimer.current);
        lookTimer.current = window.setTimeout(() => setLookingUp(false), 1600);
        return;
      }
      setReminderBubble(cue.text);
    };
    const unsubscribeCue = bridge.onReminderCue(showCue);
    const unsubscribeList = bridge.onReminders(setReminders);
    void bridge.loadReminders().then((loaded) => {
      if (!mounted) return;
      setReminders(loaded.reminders);
      if (loaded.notice) setStatus({ text: loaded.notice, tone: "warn" });
    }).catch(() => {
      if (mounted) setStatus({ text: "上次的提醒没能读出来。", tone: "warn" });
    });
    return () => {
      mounted = false;
      unsubscribeCue();
      unsubscribeList();
    };
  }, []);

  useEffect(() => {
    if (!ready || expanded === null || !window.desktopBuddy) return;
    void window.desktopBuddy.setLayout(expanded ? "expanded" : "collapsed");
  }, [expanded, ready]);

  useEffect(() => {
    const bridge = window.desktopBuddy;
    if (!bridge) return;
    let mounted = true;
    const apply = (session: { status: string; phase: string } | null) => {
      if (mounted) setFocusRunning(session?.status === "running" && session.phase === "focus");
    };
    const unsubscribe = bridge.onTimerUpdate(({ view }) => apply(view.session));
    void bridge.getTimer().then((view) => apply(view.session)).catch(() => {
      if (mounted) setFocusRunning(false);
    });
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => () => {
    window.clearTimeout(lookTimer.current);
    window.clearTimeout(ackTimer.current);
    window.clearTimeout(closeTimer.current);
    window.clearTimeout(reminderTimer.current);
    window.clearTimeout(activityTimer.current);
  }, []);

  const persist = async (next: AppState, message?: string) => {
    if (!window.desktopBuddy) {
      remember(next);
      return next;
    }
    if (savingRef.current) throw new Error("任务正在保存");
    savingRef.current = true;
    setSaving(true);
    try {
      const saved = await window.desktopBuddy.saveState(next);
      remember(saved);
      if (message) setStatus({ text: message, tone: "saved" });
      return saved;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const touchTimer = async (action: TimerTouch) => {
    const step = timerStep(stateRef.current);
    if (!step || !shouldHoldTimer(action) || !window.desktopBuddy) return;
    await window.desktopBuddy.commandTimer({ type: "hold", step });
  };

  const ask = async (
    mode: StepMode,
    fields: { taskTitle: string; currentStep?: string; userMessage: string; intent?: HelpIntent },
  ) => {
    const bridge = window.desktopBuddy;
    if (!bridge) {
      setStatus({ text: "请在桌面窗口里使用刘看山。", tone: "warn" });
      return null;
    }
    const token = ++requestRef.current;
    setBusy(true);
    setAwaitingProposal(true);
    setStatus({ text: "正在想一个小步骤…", tone: "info" });
    try {
      await touchTimer("help");
    } catch {
      if (token === requestRef.current) {
        setStatus({ text: "暂时无法打开求助，请再试一次。", tone: "warn" });
        setBusy(false);
        setAwaitingProposal(false);
      }
      return null;
    }
    try {
      const input = { ...fields, mode, requestId: `${Date.now()}-${token}`, intent: fields.intent ?? "auto" };
      const result = mode === "shrink"
        ? await bridge.shrinkStep(input)
        : mode === "unstick"
          ? await bridge.unstick(input)
          : await bridge.proposeStep(input);
      if (token !== requestRef.current) return null;
      setProposal(result);
      setStuck(false);
      setComposer(null);
      setComfort(false);
      setQuiet(false);
      setWords(null);
      setAwaitingContinue(false);
      if (result.source === "fallback") {
        setStatus({ text: "模型暂不可用。下面是本地建议，确认后才会保存。", tone: "warn" });
      } else if (result.suggestedAction === "pause") {
        setStatus({ text: "这一步可以先做，也可以先暂停。", tone: "info" });
      } else {
        setStatus(null);
      }
      return result;
    } catch {
      if (token !== requestRef.current) return null;
      const step = fields.currentStep?.trim();
      setProposal({
        requestId: `${Date.now()}-${token}`,
        message: "模型暂不可用。",
        nextStep: step || `用一句话写下：${fields.taskTitle.trim() || "这件事"}`,
        suggestedAction: "continue",
        source: "fallback",
      });
      setStuck(false);
      setComposer(null);
      setComfort(false);
      setQuiet(false);
      setWords(null);
      setStatus({ text: "模型暂不可用。下面是本地建议，确认后才会保存。", tone: "warn" });
      return {
        requestId: `${Date.now()}-${token}`,
        message: "模型暂不可用。",
        nextStep: step || `用一句话写下：${fields.taskTitle.trim() || "这件事"}`,
        suggestedAction: "continue" as const,
        source: "fallback" as const,
      };
    } finally {
      if (token === requestRef.current) {
        setBusy(false);
        setAwaitingProposal(false);
      }
    }
  };

  const openComposer = (kind: Composer) => {
    setComposer(kind);
    setTitleInput("");
    setQuiet(false);
    setComfort(false);
    setWords(null);
    setStuck(false);
    setNoteList(false);
    setFreshStart(false);
  };

  const openRemind = (kind: "remindReturn" | "remindLeave") => {
    setComposer(kind);
    setReminderList(false);
    setRemindTime("");
    setRemindPurpose("");
    setRemindLead("15");
    setQuiet(false);
    setComfort(false);
    setWords(null);
    setStuck(false);
    setProposal(null);
    setNoteList(false);
  };

  const saveRemind = async () => {
    const bridge = window.desktopBuddy;
    const eventAt = todayAt(remindTime);
    const purpose = remindPurpose.trim();
    const leaving = composer === "remindLeave";
    const lead = Number(remindLead);
    if (!bridge || !purpose || eventAt === null || (leaving && (!Number.isInteger(lead) || lead < 0 || lead > 180))) {
      setStatus({ text: "没能记下提醒。", tone: "warn" });
      return;
    }
    if (eventAt <= Date.now() || (leaving && eventAt - lead * 60_000 <= Date.now())) {
      setStatus({ text: "这个时间已经过去了。", tone: "warn" });
      return;
    }
    setSaving(true);
    try {
      const next = await bridge.createReminder({
        kind: leaving ? "departure" : "return",
        purpose,
        eventAt: new Date(eventAt).toISOString(),
        ...(leaving ? { leadMinutes: lead } : {}),
      });
      setReminders(next);
      setStatus({ text: "提醒已记下。", tone: "saved" });
      setComposer(null);
      setRemindTime("");
      setRemindPurpose("");
    } catch (error) {
      const text = error instanceof Error && error.message.includes("已经过去")
        ? "这个时间已经过去了。"
        : "没能记下提醒。";
      setStatus({ text, tone: "warn" });
    } finally {
      setSaving(false);
    }
  };

  const cancelRemind = async (id: string) => {
    const bridge = window.desktopBuddy;
    if (!bridge) return;
    setSaving(true);
    try {
      setReminders(await bridge.cancelReminder(id));
    } catch {
      setStatus({ text: "没能取消。", tone: "warn" });
    } finally {
      setSaving(false);
    }
  };

  const openPark = () => {
    setComposer("park");
    setTitleInput("");
    setNoteList(false);
    setFreshStart(false);
    setQuiet(false);
    setComfort(false);
    setWords(null);
    setStuck(false);
    setProposal(null);
  };

  const saveParked = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || savingRef.current) return;
    const state = stateRef.current ?? createInitialAppState();
    const next = addParkedNote(state, {
      id: newId(),
      text: trimmed,
      createdAt: new Date().toISOString(),
    });
    try {
      await persist(next);
      setStatus({ text: "记下了。", tone: "saved" });
      setComposer(null);
      setTitleInput("");
      setNoteList(false);
      return true;
    } catch {
      setStatus({ text: "没能记下。", tone: "warn" });
      return false;
    }
  };

  const deleteParked = async (id: string) => {
    const state = stateRef.current;
    if (!state || savingRef.current) return;
    try {
      await persist(removeParkedNote(state, id, new Date().toISOString()));
      setStatus(null);
    } catch {
      setStatus({ text: "没能记下。", tone: "warn" });
    }
  };

  const startFromNote = (text: string) => {
    setNoteList(false);
    setComposer("start");
    setFreshStart(true);
    setTitleInput(text);
    setQuiet(false);
    setComfort(false);
    setWords(null);
    setStuck(false);
    setProposal(null);
  };

  const beQuiet = () => {
    setQuiet(true);
    setComfort(false);
    setWords(null);
    setComposer(null);
    setProposal(null);
    setStuck(false);
  };

  const sayWords = () => {
    setWords("可以先停在这里。不用现在做。");
    setComfort(false);
  };

  const acknowledge = () => {
    setAcknowledging(true);
    window.clearTimeout(ackTimer.current);
    ackTimer.current = window.setTimeout(() => setAcknowledging(false), 1600);
  };

  const openFromPet = () => {
    const opening = expanded !== true;
    setExpanded(opening);
    if (!opening) return;
    setLookingUp(true);
    window.clearTimeout(lookTimer.current);
    lookTimer.current = window.setTimeout(() => setLookingUp(false), 1500);
  };

  const confirm = async () => {
    if (!proposal || busy) return;
    const state = stateRef.current ?? createInitialAppState();
    const current = freshStart ? null : activeTask(state);
    const title = current?.title || titleInput.trim();
    if (!title) return;
    const now = new Date().toISOString();
    const base = withNote(current ?? createTask(newId(), title, "", now), noteInput, now);
    const nextTask = confirmStep(base, proposal.nextStep, now);
    try {
      await persist(upsertTask(state, nextTask, now), "已保存");
      setProposal(null);
      setStuck(false);
      setAwaitingContinue(false);
      setNoteInput("");
      setTitleInput("");
      setFreshStart(false);
      setRejections(rejectionAfter(rejections, "accept"));
      setQuiet(false);
    } catch {
      setStatus({ text: "还没能保存，任务还在原来的地方。", tone: "warn" });
    }
  };

  const complete = async () => {
    const state = stateRef.current;
    const current = activeTask(state);
    if (!state || !current?.currentStep || busy) return false;
    const now = new Date().toISOString();
    try {
      await persist(upsertTask(state, completeStep(current, now), now), "已保存");
    } catch {
      setStatus({ text: "还没能保存，任务还在原来的地方。", tone: "warn" });
      return false;
    }
    await ask("start", {
      taskTitle: current.title,
      currentStep: current.currentStep,
      userMessage: `我完成了：${current.currentStep}`,
      intent: "auto",
    });
    return true;
  };

  const runClose = async (kind: CloseKind) => {
    const state = stateRef.current;
    const current = activeTask(state);
    setClosing(kind);
    setCloseFailed(false);
    if (!state || !current || busy) {
      setCloseFailed(true);
      setStatus({ text: "还没能保存，任务还在原来的地方。", tone: "warn" });
      return false;
    }
    const now = new Date().toISOString();
    const next = kind === "pause" ? pauseTask(current, now) : finishTask(current, now);
    try {
      await persist(upsertTask(state, next, now), "已保存");
      setProposal(null);
      setStuck(false);
      setComposer(null);
      setComfort(false);
      setWords(null);
      setQuiet(false);
      setClosing(null);
      setCloseFailed(false);
      setJustClosed(true);
      window.clearTimeout(closeTimer.current);
      closeTimer.current = window.setTimeout(() => setJustClosed(false), 1600);
      setAwaitingContinue(kind === "pause");
      return true;
    } catch {
      setCloseFailed(true);
      setStatus({ text: "还没能保存，任务还在原来的地方。", tone: "warn" });
      return false;
    }
  };

  const leaveUnsaved = () => {
    setClosing(null);
    setCloseFailed(false);
    setStatus({ text: "还没保存，任务仍停在原来的地方。", tone: "warn" });
  };

  const continueTask = async () => {
    const state = stateRef.current;
    const current = activeTask(state);
    if (!state || !current) return false;
    if (current.status === "paused") {
      const now = new Date().toISOString();
      try {
        await persist(upsertTask(state, resumeTask(current, now), now), "已保存");
      } catch {
        setStatus({ text: "还没能保存，任务还在原来的地方。", tone: "warn" });
        return false;
      }
    }
    setAwaitingContinue(false);
    setQuiet(false);
    return true;
  };

  const endSession = async () => {
    const state = stateRef.current ?? createInitialAppState();
    const now = new Date().toISOString();
    try {
      await persist(releaseActive(state, now));
      setProposal(null);
      setStuck(false);
      setAwaitingContinue(false);
      setStatus(null);
      setExpanded(false);
    } catch {
      setStatus({ text: "还没能保存，任务还在原来的地方。", tone: "warn" });
    }
  };

  const openStuck = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await touchTimer("help");
      setProposal(null);
      setStuck(true);
      setNoteInput("");
    } catch {
      setStatus({ text: "暂时无法打开求助，请再试一次。", tone: "warn" });
    } finally {
      setBusy(false);
    }
  };

  const submitComposer = () => {
    const text = titleInput.trim();
    if (!text || busy) return;
    const task = activeTask(stateRef.current);
    if (composer === "start") {
      void ask("start", { taskTitle: text, userMessage: text, intent: "auto" });
      return;
    }
    if (composer === "tooMany") {
      void ask("start", { taskTitle: text, userMessage: text, intent: "tooMany" });
      return;
    }
    if (composer === "clarify") {
      void ask("start", { taskTitle: text, userMessage: text, intent: "clarify" });
      return;
    }
    const intent = classifyIntent(text, { explicitRejections: rejections, hasBookmark: canResume(task) });
    if (intent === "refuse" || intent === "support") {
      setRejections(rejectionAfter(rejections, intent === "refuse" ? "explicit-reject" : "ignore"));
      setComfort(true);
      setComposer(null);
      return;
    }
    if (intent === "resume") {
      setAwaitingContinue(true);
      setComposer(null);
      setQuiet(false);
      return;
    }
    if (intent === "alternative") setRejections(rejectionAfter(rejections, "explicit-reject"));
    void ask(intent === "shrink" ? "shrink" : "start", {
      taskTitle: task?.title || text,
      currentStep: task?.currentStep,
      userMessage: text,
      intent,
    });
  };

  const rejectProposal = () => {
    const next = rejectionAfter(rejections, "explicit-reject");
    setRejections(next);
    if (next >= 2) {
      const task = activeTask(stateRef.current);
      void ask("start", {
        taskTitle: freshStart ? titleInput.trim() : (task?.title || titleInput.trim()),
        currentStep: freshStart ? proposal?.nextStep : (proposal?.nextStep || task?.currentStep),
        userMessage: "这个不合适",
        intent: "alternative",
      });
      return;
    }
    setProposal(null);
    setComfort(true);
  };

  const changeSettings = async (patch: Partial<PetSettings>) => {
    const next = { ...settingsRef.current, ...patch };
    rememberSettings(next);
    try {
      const saved = await window.desktopBuddy?.saveSettings(next);
      if (saved) rememberSettings(saved);
    } catch {
      setStatus({ text: "设置没能保存。", tone: "warn" });
    }
  };

  const finishActivity = (kind: ActivityKind) => {
    window.clearTimeout(activityTimer.current);
    setActivity(null);
    const current = activeTask(stateRef.current);
    const hadTask = Boolean(current && current.status !== "completed");
    if (activityChoices(hadTask).choices.length > 0) {
      setActivityEnded(true);
      return;
    }
    setActivityEnded(false);
    if (kind !== "play") setStatus({ text: "这轮停了。", tone: "info" });
  };

  const startActivity = async (kind: ActivityKind) => {
    const decision = requestActivity(activity, kind, Date.now(), focusRunning);
    if (decision.action === "refuse") return;
    if (decision.action === "exit") {
      if (activity) finishActivity(activity.kind);
      return;
    }
    if (kind === "play") {
      const step = timerStep(stateRef.current);
      const bridge = window.desktopBuddy;
      if (step && bridge) {
        try {
          const view = await bridge.getTimer();
          const session = view.session;
          if (session?.status === "running" && session.phase === "focus" && sameStep(session.step, step)) {
            await bridge.commandTimer({ type: "hold", step });
          }
        } catch {
          setStatus({ text: "计时操作未能完成，请再试一次。", tone: "warn" });
          return;
        }
      }
    }
    const motion = !settingsRef.current.reduceMotion && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setActivity({ kind, startedAt: decision.activity.startedAt, motion });
    setActivityEnded(false);
    setQuiet(false);
    window.clearTimeout(activityTimer.current);
    activityTimer.current = window.setTimeout(() => finishActivity(kind), ACTIVITY_MS);
  };

  const openDayPlan = () => {
    setComposer("dayPlan");
    setPlanUntil("23:00");
    setPlanBlocks([]);
    setPlanName("");
    setPlanStart("");
    setPlanEnd("");
    setPlanImportant(false);
    setPlanWish(titleInput.trim());
    setPlanReady(null);
    setQuiet(false);
    setComfort(false);
    setWords(null);
    setStuck(false);
    setProposal(null);
    setNoteList(false);
    setReminderList(false);
    setFreshStart(false);
  };

  const addPlanBlock = () => {
    const start = todayAt(planStart);
    const end = todayAt(planEnd);
    if (start === null || end === null || end <= start || !planName.trim()) {
      setStatus({ text: "没能记下这段占用。", tone: "warn" });
      return;
    }
    if (end <= Date.now()) {
      setStatus({ text: "这个时间已经过去了。", tone: "warn" });
      return;
    }
    setPlanBlocks((items) => [...items, {
      id: newId(),
      label: planName.trim(),
      start,
      end,
      importance: planImportant ? "important" : "ordinary",
      locked: false,
    }]);
    setPlanName("");
    setPlanStart("");
    setPlanEnd("");
    setPlanImportant(false);
    setPlanReady(null);
    setStatus(null);
  };

  const lookAtDay = () => {
    const until = todayAt(planUntil);
    const now = Date.now();
    if (until === null || until <= now) {
      setPlanReady({ ok: false, step: null, minutes: 0, reason: "今天要守的时间已经过去了。", window: null });
      return;
    }
    const ready = planDay({
      now,
      until,
      blocks: [...departureOccupancy(reminders, now), ...planBlocks],
      wish: planWish,
    });
    planReadyRef.current = ready;
    setPlanReady(ready);
  };

  const acceptPlan = async () => {
    const ready = planReadyRef.current ?? planReady;
    if (!ready?.ok || !ready.step || savingRef.current) return;
    const state = stateRef.current ?? createInitialAppState();
    const current = activeTask(state);
    const nowIso = new Date().toISOString();
    const title = current?.title || planWish.trim();
    if (!title) return;
    const base = current ?? createTask(newId(), title, "", nowIso);
    try {
      await persist(upsertTask(state, confirmStep(base, ready.step, nowIso), nowIso));
      setStatus({ text: "时间已经排好。", tone: "saved" });
      setComposer(null);
      planReadyRef.current = null;
      setPlanReady(null);
      setPlanBlocks([]);
      setPlanWish("");
      setQuiet(false);
      setAwaitingContinue(false);
      return true;
    } catch {
      setStatus({ text: "还没能保存，任务还在原来的地方。", tone: "warn" });
      return false;
    }
  };

  const pushLine = (line: ChatDraft) => {
    const next = { ...line, id: newId() } as ChatLine;
    const updated = [...chatLinesRef.current, next].slice(-40);
    chatLinesRef.current = updated;
    setChatLines(updated);
  };

  const reminderIso = (value: string): string | null => {
    const clock = todayAt(value);
    if (clock !== null) return new Date(clock).toISOString();
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) return null;
    return new Date(parsed).toISOString();
  };

  const runChatAction = async (action: ChatAction, text: string) => {
    const bridge = window.desktopBuddy;
    if (!bridge) {
      pushLine({ kind: "text", role: "buddy", text: "请在桌面窗口里使用刘看山。" });
      return;
    }
    if (action.tool === "reply") {
      try {
        const current = activeTask(stateRef.current);
        const result = await bridge.proposeStep({
          requestId: newId(),
          taskTitle: current?.title || text,
          currentStep: current?.currentStep,
          userMessage: text,
          mode: "start",
          intent: "auto",
        });
        setProposal(result);
        pushLine({ kind: "text", role: "buddy", text: result.message });
        if (result.nextStep && result.nextStep !== result.message) {
          pushLine({ kind: "plan", text: result.nextStep });
        }
      } catch {
        pushLine({ kind: "text", role: "buddy", text: "这次没能答上。" });
      }
      return;
    }
    if (action.tool === "startTimer") {
      let step = timerStep(stateRef.current);
      if (!step) {
        const state = stateRef.current ?? createInitialAppState();
        const current = activeTask(state);
        const now = new Date().toISOString();
        const title = current?.title || text.trim();
        if (!title) {
          pushLine({ kind: "text", role: "buddy", text: "这次没能完成。" });
          return;
        }
        const base = current ?? createTask(newId(), title, "", now);
        try {
          const saved = await persist(upsertTask(state, confirmStep(base, text.trim() || title, now), now));
          step = timerStep(saved);
        } catch {
          pushLine({ kind: "text", role: "buddy", text: "还没能保存，任务还在原来的地方。" });
          return;
        }
      }
      if (!step) {
        pushLine({ kind: "text", role: "buddy", text: "这次没能完成。" });
        return;
      }
      try {
        const view = await bridge.commandTimer({ type: "start", step, minutes: action.args.minutes });
        const remaining = view.session ? formatTimer(view.session.remainingMs) : "";
        pushLine({ kind: "text", role: "buddy", text: remaining ? `开始计时。${remaining}` : "开始计时。" });
      } catch {
        pushLine({ kind: "text", role: "buddy", text: "计时操作未能完成，请再试一次。" });
      }
      return;
    }
    if (action.tool === "pauseTimer" || action.tool === "resumeTimer" || action.tool === "endTimer" || action.tool === "extendTimer" || action.tool === "breakTimer") {
      const type = action.tool === "pauseTimer" ? "pause"
        : action.tool === "resumeTimer" ? "resume"
          : action.tool === "endTimer" ? "end"
            : action.tool === "extendTimer" ? "extend"
              : "break";
      try {
        const current = await bridge.getTimer();
        if (!current.session) {
          pushLine({ kind: "text", role: "buddy", text: "计时操作未能完成，请再试一次。" });
          return;
        }
        const view = await bridge.commandTimer({ type, sessionId: current.session.id });
        const remaining = view.session ? formatTimer(view.session.remainingMs) : "";
        const label = type === "pause" ? "已暂停计时。"
          : type === "resume" ? "开始计时。"
            : type === "break" ? "开始休息。"
              : type === "extend" ? "再做 5 分钟。"
                : "这轮结束了。";
        pushLine({ kind: "text", role: "buddy", text: remaining ? `${label}${remaining}` : label });
      } catch {
        pushLine({ kind: "text", role: "buddy", text: "计时操作未能完成，请再试一次。" });
      }
      return;
    }
    if (action.tool === "planDay") {
      const until = todayAt("23:00");
      const now = Date.now();
      if (until === null || until <= now) {
        pushLine({ kind: "text", role: "buddy", text: "今天要守的时间已经过去了。" });
        return;
      }
      const ready = planDay({
        now,
        until,
        blocks: departureOccupancy(reminders, now),
        wish: action.args.wish,
      });
      planReadyRef.current = ready;
      setPlanReady(ready);
      setPlanWish(action.args.wish);
      if (!ready.ok || !ready.step) {
        pushLine({ kind: "text", role: "buddy", text: ready.reason });
        return;
      }
      pushLine({ kind: "plan", text: ready.step });
      return;
    }
    if (action.tool === "confirmPlan") {
      const saved = await acceptPlan();
      pushLine({
        kind: "text",
        role: "buddy",
        text: saved ? "时间已经排好。" : "还没能保存，任务还在原来的地方。",
      });
      return;
    }
    if (action.tool === "parkNote") {
      const saved = await saveParked(action.args.text);
      pushLine({ kind: "text", role: "buddy", text: saved ? "记下了。" : "没能记下。" });
      return;
    }
    if (action.tool === "createReminder") {
      const eventAt = reminderIso(action.args.eventAt);
      if (!eventAt) {
        pushLine({ kind: "text", role: "buddy", text: "没能记下提醒。" });
        return;
      }
      try {
        const next = await bridge.createReminder({
          kind: action.args.kind,
          purpose: action.args.purpose,
          eventAt,
          ...(action.args.kind === "departure" ? { leadMinutes: action.args.leadMinutes ?? 15 } : {}),
        });
        setReminders(next);
        pushLine({ kind: "text", role: "buddy", text: "提醒已记下。" });
      } catch (error) {
        const failed = error instanceof Error && error.message.includes("已经过去");
        pushLine({ kind: "text", role: "buddy", text: failed ? "这个时间已经过去了。" : "没能记下提醒。" });
      }
      return;
    }
    if (action.tool === "play" || action.tool === "stretch" || action.tool === "look") {
      const decision = requestActivity(activity, action.tool, Date.now(), focusRunning);
      if (decision.action === "refuse") {
        pushLine({ kind: "text", role: "buddy", text: "这次没能完成。" });
        return;
      }
      await startActivity(action.tool);
      if (decision.action === "exit") {
        pushLine({ kind: "text", role: "buddy", text: "这轮停了。" });
        return;
      }
      pushLine({ kind: "text", role: "buddy", text: action.tool === "play" ? "玩一会儿。" : "歇一下。" });
      return;
    }
    if (action.tool === "pauseTask") {
      const saved = await runClose("pause");
      pushLine({ kind: "text", role: "buddy", text: saved ? "已保存" : "还没能保存，任务还在原来的地方。" });
      return;
    }
    if (action.tool === "continueTask") {
      const saved = await continueTask();
      pushLine({ kind: "text", role: "buddy", text: saved ? "已保存" : "还没能保存，任务还在原来的地方。" });
      return;
    }
    if (action.tool === "completeStep") {
      const saved = await complete();
      pushLine({ kind: "text", role: "buddy", text: saved ? "已保存" : "还没能保存，任务还在原来的地方。" });
      return;
    }
    if (action.tool === "shrinkStep") {
      const current = activeTask(stateRef.current);
      const result = await ask("shrink", {
        taskTitle: current?.title || text,
        currentStep: current?.currentStep,
        userMessage: text || "再小一点",
        intent: "shrink",
      });
      if (!result) {
        pushLine({ kind: "text", role: "buddy", text: "这次没能答上。" });
        return;
      }
      pushLine({ kind: "text", role: "buddy", text: result.message });
      if (result.nextStep && result.nextStep !== result.message) {
        pushLine({ kind: "plan", text: result.nextStep });
      }
    }
  };

  const submitChat = async (text: string) => {
    const trimmed = text.trim();
    const bridge = window.desktopBuddy;
    if (!trimmed || chatLock.current || busy || saving) return;
    chatLock.current = true;
    setChatBusy(true);
    try {
      const history = chatLinesRef.current
        .filter((line): line is Extract<ChatLine, { kind: "text" }> => line.kind === "text")
        .slice(-20)
        .map((line) => ({
          role: line.role === "user" ? ("user" as const) : ("assistant" as const),
          content: line.text,
        }));
      pushLine({ kind: "text", role: "user", text: trimmed });
      if (!bridge) {
        pushLine({ kind: "text", role: "buddy", text: "请在桌面窗口里使用刘看山。" });
        return;
      }
      const current = activeTask(stateRef.current);
      let routed: ChatTool | null = null;
      try {
        routed = await bridge.routeChat({
          text: trimmed,
          taskTitle: current?.title ?? "",
          currentStep: current?.currentStep ?? "",
          focusRunning,
          history,
        });
      } catch {
        routed = null;
      }
      if (!routed) {
        pushLine({ kind: "text", role: "buddy", text: "这次没能判断你要做哪一件。" });
        return;
      }
      if (routed.message) pushLine({ kind: "text", role: "buddy", text: routed.message });
      if (routed.tool === "choose") {
        pushLine({ kind: "choices", options: routed.options });
      } else {
        await runChatAction(routed, trimmed);
      }
    } finally {
      chatLock.current = false;
      setChatBusy(false);
    }
  };

  const chooseChat = async (option: ChatChoice) => {
    if (chatLock.current || busy || saving) return;
    chatLock.current = true;
    setChatBusy(true);
    try {
      pushLine({ kind: "text", role: "user", text: option.label });
      await runChatAction({ tool: option.tool, args: option.args } as ChatAction, option.label);
    } finally {
      chatLock.current = false;
      setChatBusy(false);
    }
  };

  const task = activeTask(appState);
  const blocked = busy || saving;
  const listening = Boolean(comfort || (composer && composer !== "park" && composer !== "remindReturn" && composer !== "remindLeave" && composer !== "dayPlan") || words || stuck);
  const composing = Boolean(comfort || words || stuck || proposal || awaitingProposal || composer);
  const interaction = interactionOf({
    closing: Boolean(closing),
    awaitingProposal,
    proposal: Boolean(proposal),
    listening,
    awaitingContinue,
    quiet,
    task,
  });
  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const publish = () => {
      void window.desktopBuddy?.setReminderActivity({
        composing: composing || expanded === true,
        still: settings.reduceMotion || media.matches,
      });
    };
    publish();
    media.addEventListener("change", publish);
    return () => media.removeEventListener("change", publish);
  }, [composing, expanded, settings.reduceMotion]);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const allowed = () => ambientAllowed({
      interaction,
      focusRunning,
      quietCompanion: settings.companion === "quiet",
      reduceMotion: settings.reduceMotion,
      systemStill: media.matches,
      doNotDisturb: settings.doNotDisturb,
      hidden: settings.hidden,
      engaged: expanded === true || composing || Boolean(activity) || activityEnded,
    });
    if (!allowed()) {
      setAmbientPose(null);
      return undefined;
    }
    const timer = window.setInterval(() => {
      if (!allowed()) {
        setAmbientPose(null);
        return;
      }
      setAmbientPose((current) => nextAmbientPose(current));
    }, AMBIENT_GAP_MS);
    return () => window.clearInterval(timer);
  }, [
    interaction,
    focusRunning,
    settings.companion,
    settings.reduceMotion,
    settings.doNotDisturb,
    settings.hidden,
    expanded,
    composing,
    activity,
    activityEnded,
  ]);

  const basePose: Pose = poseFor({
    interaction,
    acknowledging,
    lookingUp,
    savedClose: justClosed,
  });
  const posed = activity?.motion ? activityPose(activity.kind) : null;
  const pose: Pose = acknowledging || justClosed || lookingUp
    ? basePose
    : posed ?? ambientPose ?? (focusRunning && basePose === "sit" ? "read" : basePose);

  const panel: TaskPanelModel = (() => {
    const entries: PanelAction[] = [];
    let primary: PanelAction | null = null;
    const secondary: PanelAction[] = [];
    let field: PanelField | null = null;
    let extraFields: PanelField[] | null = null;
    let message: string | null = null;
    let summary: string | null = null;
    let stepLabel: string | null = null;
    let stepText: string | null = null;
    let title = task?.title ?? "想怎样都可以";

    const back = () => {
      setComposer(null);
      setComfort(false);
      setWords(null);
      setStuck(false);
      setProposal(null);
      setFreshStart(false);
      setNoteList(false);
    };

    const bookmarkSummary = (item: Task) => [
      resumeSummary(item),
      item.bookmark?.difficulty ? `上次的困难：${item.bookmark.difficulty}` : "",
    ].filter(Boolean).join("");

    const showContext = () => {
      if (!task) return;
      if (awaitingContinue || task.status === "paused") summary = bookmarkSummary(task);
      else if (task.currentStep.trim()) {
        stepLabel = "当前一步";
        stepText = task.currentStep;
      }
    };

    const parked = appState?.notes ?? [];
    let listed: PanelNote[] | null = null;
    const openNotes = () => setNoteList(true);
    const offerNotes = () => {
      if (parked.length) secondary.push({ label: "记下的念头", onClick: openNotes, disabled: blocked });
    };
    const offerReminders = () => {
      secondary.push(
        { label: "提醒我回来", onClick: () => openRemind("remindReturn"), disabled: blocked },
        { label: "要出发", onClick: () => openRemind("remindLeave"), disabled: blocked },
      );
      if (reminders.length) secondary.push({ label: "我的提醒", onClick: () => setReminderList(true), disabled: blocked });
    };
    const offerReminderList = () => {
      if (reminders.length) secondary.push({ label: "我的提醒", onClick: () => setReminderList(true), disabled: blocked });
    };
    const offerLife = () => {
      secondary.push({ label: "玩一下", onClick: () => void startActivity("play"), disabled: blocked });
      if (!focusRunning) {
        secondary.push(
          { label: "伸一下", onClick: () => void startActivity("stretch"), disabled: blocked },
          { label: "看看远处", onClick: () => void startActivity("look"), disabled: blocked },
        );
      }
    };
    const offerDay = () => {
      secondary.push({ label: "今天怎么排", onClick: openDayPlan, disabled: blocked });
    };
    let listedReminders: PanelReminder[] | null = null;
    let plan: PanelPlan | null = null;

    if (closing) {
      title = "先把进度留下";
      message = closeFailed ? "还没能保存，任务还在原来的地方。" : "正在保存…";
      primary = {
        label: closeFailed ? "再试一次" : "正在保存…",
        onClick: () => void runClose(closing),
        disabled: blocked || !closeFailed,
      };
      if (closeFailed) secondary.push({ label: "先离开", onClick: leaveUnsaved, disabled: blocked });
    } else if (composer === "park") {
      showContext();
      field = {
        value: titleInput,
        placeholder: "先写下这一句",
        aria: "要记下的一句",
        onChange: setTitleInput,
      };
      primary = { label: "记下", onClick: () => void saveParked(titleInput), disabled: blocked || !titleInput.trim() };
      secondary.push({ label: task ? "返回原步骤" : "返回", onClick: () => setComposer(null), disabled: blocked });
    } else if (noteList) {
      title = "记下的念头";
      showContext();
      message = parked.length ? null : "还没有记下的念头。";
      listed = parked.map((note) => ({
        id: note.id,
        text: note.text,
        onStart: () => startFromNote(note.text),
        onDelete: () => void deleteParked(note.id),
        disabled: blocked,
      }));
      primary = { label: task ? "返回原步骤" : "返回", onClick: () => setNoteList(false), disabled: blocked };
    } else if (composer === "remindReturn" || composer === "remindLeave") {
      showContext();
      extraFields = [
        { value: remindTime, placeholder: "时间", aria: "提醒时间", type: "time", onChange: setRemindTime },
        ...(composer === "remindLeave" ? [{
          value: remindLead,
          placeholder: "提前几分钟",
          aria: "提前几分钟",
          type: "number" as const,
          onChange: setRemindLead,
        }] : []),
        { value: remindPurpose, placeholder: "提醒你做什么", aria: "提醒用途", onChange: setRemindPurpose },
      ];
      const lead = Number(remindLead);
      const ready = Boolean(remindTime && remindPurpose.trim() && (composer === "remindReturn" || (Number.isInteger(lead) && lead >= 0 && lead <= 180)));
      primary = { label: "记下提醒", onClick: () => void saveRemind(), disabled: blocked || !ready };
      secondary.push({ label: task ? "返回原步骤" : "返回", onClick: () => setComposer(null), disabled: blocked });
    } else if (reminderList) {
      title = "我的提醒";
      showContext();
      message = reminders.length ? null : "还没有提醒。";
      listedReminders = reminders.map((item) => ({
        id: item.id,
        text: reminderText(item),
        action: item.status === "scheduled" ? "取消" : "知道了",
        onAction: () => void cancelRemind(item.id),
        disabled: blocked,
      }));
      primary = { label: task ? "返回原步骤" : "返回", onClick: () => setReminderList(false), disabled: blocked };
    } else if (activity) {
      showContext();
      message = activity.motion ? null : (activity.kind === "play" ? "玩一会儿。" : "歇一下。");
      primary = { label: "停下来", onClick: () => finishActivity(activity.kind), disabled: blocked };
    } else if (activityEnded) {
      showContext();
      message = "这轮停了。";
      primary = { label: "回到刚才一步", onClick: () => setActivityEnded(false), disabled: blocked };
      secondary.push({ label: "继续休息", onClick: () => { setActivityEnded(false); setQuiet(true); }, disabled: blocked });
    } else if (composer === "dayPlan") {
      showContext();
      title = "今天怎么排";
      message = planReady?.reason ?? "先看看今天还剩哪一段。";
      if (planReady?.ok && planReady.step) {
        stepLabel = "可以做的一步";
        stepText = planReady.step;
      }
      const occupied = departureOccupancy(reminders, Date.now());
      plan = {
        until: planUntil,
        onUntil: (value) => { setPlanUntil(value); setPlanReady(null); },
        lines: [
          ...occupied.map((block) => ({
            id: block.id,
            text: `${planClock(block.start)}–${planClock(block.end)} ${block.label}`,
          })),
          ...planBlocks.map((block) => ({
            id: block.id,
            text: `${planClock(block.start)}–${planClock(block.end)} ${block.label}${block.importance === "important" ? " · 重要" : " · 普通"}`,
            onRemove: () => {
              setPlanBlocks((items) => items.filter((item) => item.id !== block.id));
              setPlanReady(null);
            },
          })),
        ],
        name: planName,
        start: planStart,
        end: planEnd,
        important: planImportant,
        onName: (value) => { setPlanName(value); setPlanReady(null); },
        onStart: (value) => { setPlanStart(value); setPlanReady(null); },
        onEnd: (value) => { setPlanEnd(value); setPlanReady(null); },
        onImportant: () => { setPlanImportant((value) => !value); setPlanReady(null); },
        onAdd: addPlanBlock,
        wish: planWish,
        onWish: (value) => { setPlanWish(value); setPlanReady(null); },
      };
      primary = planReady?.ok
        ? { label: "确认这一步", onClick: () => void acceptPlan(), disabled: blocked }
        : { label: "看看空档", onClick: lookAtDay, disabled: blocked || !planWish.trim() };
      if (planReady && !planReady.ok && planWish.trim()) {
        secondary.push({ label: "先记下来", onClick: () => void saveParked(planWish), disabled: blocked });
      }
      secondary.push({ label: task ? "返回原步骤" : "返回", onClick: () => setComposer(null), disabled: blocked });
    } else if (comfort) {
      title = "先接住你";
      message = "可以先不做事。";
      primary = { label: "安静陪我", onClick: beQuiet, disabled: blocked };
      secondary.push({ label: "说两句", onClick: sayWords, disabled: blocked });
      if (task && task.status !== "completed") secondary.push({ label: "暂停任务", onClick: () => void runClose("pause"), disabled: blocked });
      secondary.push({ label: "返回", onClick: back, disabled: blocked });
    } else if (words) {
      title = "先接住你";
      message = words;
      primary = { label: "好", onClick: beQuiet, disabled: blocked };
    } else if (composer) {
      const labels = {
        start: ["开始", "想做什么，一句话就行"],
        tooMany: ["就从这件开始", "先写最想碰的一件"],
        clarify: ["说说这一点", "现在最想先碰哪一件？"],
        aside: ["发送", "想说的一句"],
      } as const;
      title = composer === "aside" ? (task?.title ?? "想怎样都可以") : "想怎样都可以";
      field = {
        value: titleInput,
        placeholder: labels[composer][1],
        aria: labels[composer][1],
        onChange: setTitleInput,
      };
      primary = { label: labels[composer][0], onClick: submitComposer, disabled: blocked || !titleInput.trim() };
      if (composer === "tooMany") {
        secondary.push({ label: "先记下来", onClick: () => void saveParked(titleInput), disabled: blocked || !titleInput.trim() });
        secondary.push({ label: "今天怎么排", onClick: openDayPlan, disabled: blocked });
      }
      if (composer === "clarify" || composer === "tooMany") {
        secondary.push({ label: "安静陪我", onClick: beQuiet, disabled: blocked });
      }
      secondary.push({ label: "返回", onClick: () => { setComposer(null); setFreshStart(false); }, disabled: blocked });
    } else if (proposal) {
      message = proposal.message !== proposal.nextStep ? proposal.message : null;
      stepLabel = "建议的一步";
      stepText = proposal.nextStep;
      primary = { label: "确认这一步", onClick: () => void confirm(), disabled: blocked };
      secondary.push(
        { label: "再小一点", onClick: () => void ask("shrink", {
          taskTitle: freshStart ? titleInput.trim() : (task?.title || titleInput.trim()),
          currentStep: freshStart ? proposal.nextStep : (proposal.nextStep || task?.currentStep),
          userMessage: "再小一点",
          intent: "shrink",
        }), disabled: blocked },
        { label: "这个不合适", onClick: rejectProposal, disabled: blocked },
      );
      if (task?.currentStep || freshStart) {
        secondary.push({
          label: task ? "返回原步骤" : "返回",
          onClick: () => { setProposal(null); setFreshStart(false); },
          disabled: blocked,
        });
      }
      if ((task?.completedSteps.length ?? 0) > 0) secondary.push({ label: "先到这里", onClick: () => void runClose("finish"), disabled: blocked });
    } else if (stuck) {
      field = { value: noteInput, placeholder: "卡在哪里？一句话就行", aria: "卡点", onChange: setNoteInput };
      primary = {
        label: "看看这一步",
        onClick: () => {
          const note = noteInput.trim();
          const current = activeTask(stateRef.current);
          if (!current || !note) return;
          const intent = classifyIntent(note, { explicitRejections: rejections, hasBookmark: canResume(current) });
          if (intent === "refuse" || intent === "support") {
            setRejections(rejectionAfter(rejections, intent === "refuse" ? "explicit-reject" : "ignore"));
            setStuck(false);
            setComfort(true);
            return;
          }
          void ask("unstick", {
            taskTitle: current.title,
            currentStep: current.currentStep,
            userMessage: note,
            intent,
          });
        },
        disabled: blocked || !noteInput.trim(),
      };
      secondary.push({ label: "返回", onClick: () => { setStuck(false); setNoteInput(""); }, disabled: blocked });
    } else if (quiet) {
      message = "我在这儿。";
      if (task) primary = { label: "回到刚才一步", onClick: () => setQuiet(false), disabled: blocked };
      else {
        entries.push(
          { label: "有件事想开始", onClick: () => openComposer("start") },
          { label: "脑子里太多事", onClick: () => openComposer("tooMany") },
          { label: "今天怎么排", onClick: openDayPlan },
          { label: "不知道做什么", onClick: () => openComposer("clarify") },
        );
      }
      offerReminderList();
      offerNotes();
    } else if (!task) {
      entries.push(
        { label: "有件事想开始", onClick: () => openComposer("start") },
        { label: "脑子里太多事", onClick: () => openComposer("tooMany") },
        { label: "今天怎么排", onClick: openDayPlan },
        { label: "不知道做什么", onClick: () => openComposer("clarify") },
        { label: "先陪我待会儿", onClick: beQuiet },
        { label: "玩一下", onClick: () => void startActivity("play") },
      );
      if (!focusRunning) {
        entries.push(
          { label: "伸一下", onClick: () => void startActivity("stretch") },
          { label: "看看远处", onClick: () => void startActivity("look") },
        );
      }
      offerReminderList();
      offerNotes();
    } else if (awaitingContinue || task.status === "paused") {
      summary = bookmarkSummary(task);
      primary = { label: "继续", onClick: () => void continueTask(), disabled: blocked };
      secondary.push(
        { label: "先记下来", onClick: openPark, disabled: blocked },
        { label: "先陪我待会儿", onClick: beQuiet, disabled: blocked },
        { label: "我现在有别的事想说", onClick: () => openComposer("aside"), disabled: blocked },
      );
      offerReminders();
      offerLife();
      offerDay();
      offerNotes();
    } else if (task.status === "completed") {
      message = `你完成了：${latestDone(task)}`;
      primary = { label: "结束", onClick: () => void endSession(), disabled: blocked };
      offerReminderList();
      offerNotes();
    } else if (task.currentStep.trim()) {
      stepLabel = "当前一步";
      stepText = task.currentStep;
      primary = { label: "完成", onClick: () => void complete(), disabled: blocked };
      secondary.push(
        { label: "卡住了", onClick: () => void openStuck(), disabled: blocked },
        { label: "再小一点", onClick: () => void ask("shrink", {
          taskTitle: task.title,
          currentStep: task.currentStep,
          userMessage: "再小一点",
          intent: "shrink",
        }), disabled: blocked },
        { label: "先记下来", onClick: openPark, disabled: blocked },
        { label: "我现在有别的事想说", onClick: () => openComposer("aside"), disabled: blocked },
        { label: "提醒我回来", onClick: () => openRemind("remindReturn"), disabled: blocked },
        { label: "要出发", onClick: () => openRemind("remindLeave"), disabled: blocked },
        { label: "摸摸", onClick: acknowledge, disabled: blocked },
        { label: "暂停任务", onClick: () => void runClose("pause"), disabled: blocked },
        { label: "结束任务", onClick: () => void runClose("finish"), disabled: blocked },
      );
      offerReminderList();
      offerLife();
      offerDay();
      offerNotes();
    } else {
      primary = { label: "下一步", onClick: () => void ask("start", {
        taskTitle: task.title,
        currentStep: task.completedSteps[task.completedSteps.length - 1] ?? "",
        userMessage: task.completedSteps.length ? `我完成了：${latestDone(task)}` : task.title,
        intent: "auto",
      }), disabled: blocked };
      secondary.push(
        { label: "先记下来", onClick: openPark, disabled: blocked },
        { label: "暂停任务", onClick: () => void runClose("pause"), disabled: blocked },
      );
      offerReminders();
      offerLife();
      offerDay();
      offerNotes();
    }

    const capturing = composer === "start" || composer === "tooMany" || composer === "clarify" || composer === "aside"
      || composer === "remindReturn" || composer === "remindLeave" || composer === "dayPlan"
      || Boolean(activity);
    const showTimer = !closing && !comfort && !words && !stuck && !quiet && !proposal && !capturing;
    const stepForTimer = showTimer && task?.status === "active" && task.currentStep.trim() && !awaitingContinue
      ? timerStep(appState)
      : null;

    return {
      title,
      field,
      entries,
      summary,
      message,
      notes: listed,
      extraFields,
      reminders: listedReminders,
      plan,
      ack: acknowledging ? "嗯，我在。" : null,
      stepLabel,
      stepText,
      status,
      primary,
      secondary,
      timerStep: stepForTimer,
      timerDisabled: blocked,
      settings: {
        reduceMotion: settings.reduceMotion,
        doNotDisturb: settings.doNotDisturb,
        companion: settings.companion,
        canHide: tray,
        onToggleMotion: () => void changeSettings({ reduceMotion: !settings.reduceMotion }),
        onToggleDnd: () => void changeSettings({ doNotDisturb: !settings.doNotDisturb }),
        onToggleCompanion: () => void changeSettings({
          companion: settings.companion === "quiet" ? "arranged" : "quiet",
        }),
        onHide: () => void window.desktopBuddy?.hideToTray(),
      },
      onCollapse: () => setExpanded(false),
    };
  })();

  return {
    pose,
    resting: interaction === "resting",
    chatLines,
    chatBusy,
    submitChat,
    chooseChat,
    collapseChat: () => setExpanded(false),
    openExpanded: () => setExpanded(true),
    settings,
    expanded: expanded === true,
    openFromPet,
    panel,
    reminderBubble,
    reminderSpoken,
    reminderMark: reminders.some((item) => item.status === "shown" || item.status === "static" || item.status === "missed"),
  };
}
