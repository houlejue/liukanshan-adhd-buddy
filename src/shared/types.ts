import type { ChatRouteInput, ChatTool } from "./chat-tool";
import type { Reminder, ReminderCue, ReminderKind } from "./reminders";
import type { TimerCommand, TimerUpdate, TimerView } from "./timer";

export type BuddyState = "idle" | "working" | "paused" | "completed";

export type TaskStatus = "active" | "paused" | "completed";

export type StepMode = "start" | "shrink" | "unstick";

export type SuggestedAction = "start" | "continue" | "pause";

export type AiSource = "model" | "fallback" | "demo";

export type AiApiFormat = "responses" | "chat_completions" | "anthropic_messages";

export type AiReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

export interface AiProfileSummary {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  apiFormat: AiApiFormat;
  stream: boolean;
  supportsThinking: boolean;
  reasoningEffort: AiReasoningEffort;
  reasoningEfforts: AiReasoningEffort[];
  contextWindow: number;
  maxOutputTokens: number;
  hasApiKey: boolean;
  apiKeyMasked: string;
}

export interface AiConfigSummary {
  activeProfileId: string;
  activeProfileName: string;
  baseUrl: string;
  model: string;
  apiFormat: AiApiFormat;
  stream: boolean;
  supportsThinking: boolean;
  reasoningEffort: AiReasoningEffort;
  reasoningEfforts: AiReasoningEffort[];
  contextWindow: number;
  maxOutputTokens: number;
  demoMode: boolean;
  hasApiKey: boolean;
  apiKeyMasked: string;
  configPath: string;
  profiles: AiProfileSummary[];
  envOverrides: {
    baseUrl: boolean;
    apiKey: boolean;
    model: boolean;
    apiFormat: boolean;
    stream: boolean;
    reasoningEffort: boolean;
    contextWindow: boolean;
    maxOutputTokens: boolean;
    demoMode: boolean;
  };
}

export interface SaveAiConfigInput {
  profileId?: string;
  profileName?: string;
  baseUrl: string;
  apiKey?: string;
  clearApiKey?: boolean;
  model: string;
  apiFormat: AiApiFormat;
  stream?: boolean;
  supportsThinking?: boolean;
  reasoningEffort?: AiReasoningEffort;
  reasoningEfforts?: AiReasoningEffort[];
  contextWindow?: number;
  maxOutputTokens?: number;
  demoMode?: boolean;
}

export interface TestAiConfigInput {
  profileId?: string;
  baseUrl: string;
  apiKey?: string;
  clearApiKey?: boolean;
  model: string;
  apiFormat: AiApiFormat;
  stream?: boolean;
  supportsThinking?: boolean;
  reasoningEffort?: AiReasoningEffort;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface TestAiConfigResult {
  ok: boolean;
  endpoint: string;
  latencyMs?: number;
  message: string;
}

export type WindowLayout = "collapsed" | "expanded";

export const HELP_INTENTS = [
  "auto",
  "refuse",
  "support",
  "resume",
  "clarify",
  "tooMany",
  "explain",
  "prepare",
  "shrink",
  "draft",
  "alternative",
] as const;

export type HelpIntent = (typeof HELP_INTENTS)[number];

export type InteractionState =
  | "ambient"
  | "listening"
  | "helping"
  | "proposing"
  | "accompanying"
  | "returning"
  | "resting"
  | "closing";

export type Pose = "sit" | "lookup" | "read" | "closeBook" | "ack" | "draw" | "pack" | "play" | "stretch";

export type CompanionMode = "quiet" | "arranged";

export interface TaskBookmark {
  done: string;
  difficulty?: string;
  nextAction: string;
}

export interface ParkedNote {
  id: string;
  text: string;
  createdAt: string;
}

export interface PetSettings {
  reduceMotion: boolean;
  doNotDisturb: boolean;
  hidden: boolean;
  companion: CompanionMode;
}

export const createDefaultPetSettings = (): PetSettings => ({
  reduceMotion: false,
  doNotDisturb: false,
  hidden: false,
  companion: "arranged",
});

export interface Task {
  id: string;
  title: string;
  status: TaskStatus;
  currentStep: string;
  stepId?: string;
  completedSteps: string[];
  lastUserNote?: string;
  bookmark?: TaskBookmark;
  createdAt: string;
  updatedAt: string;
}

export interface AppState {
  schemaVersion: 1;
  activeTaskId: string | null;
  tasks: Task[];
  notes?: ParkedNote[];
  buddyState: BuddyState;
  updatedAt: string;
}

export interface ProposeStepInput {
  requestId: string;
  taskTitle: string;
  currentStep?: string;
  userMessage: string;
  mode: StepMode;
  intent?: HelpIntent;
}

export interface AiStepResult {
  requestId: string;
  message: string;
  nextStep: string;
  suggestedAction: SuggestedAction;
  source: AiSource;
}

export interface LoadResult {
  state: AppState;
  notice: string | null;
}

export interface DesktopBuddyApi {
  loadState(): Promise<LoadResult>;
  saveState(state: AppState): Promise<AppState>;
  proposeStep(input: ProposeStepInput): Promise<AiStepResult>;
  routeChat(input: ChatRouteInput): Promise<ChatTool | null>;
  shrinkStep(input: ProposeStepInput): Promise<AiStepResult>;
  unstick(input: ProposeStepInput): Promise<AiStepResult>;
  loadAiConfig(): Promise<AiConfigSummary>;
  saveAiConfig(input: SaveAiConfigInput): Promise<AiConfigSummary>;
  testAiConfig(input: TestAiConfigInput): Promise<TestAiConfigResult>;
  switchAiProfile(profileId: string): Promise<AiConfigSummary>;
  deleteAiProfile(profileId: string): Promise<AiConfigSummary>;
  onOpenAiConfig(listener: () => void): () => void;
  setBuddyState(state: BuddyState): Promise<void>;
  closePanel(): Promise<void>;
  setLayout(layout: WindowLayout): Promise<void>;
  setIgnoreMouseEvents(ignore: boolean): Promise<void>;
  moveBy(dx: number, dy: number): Promise<void>;
  getTimer(): Promise<TimerView>;
  commandTimer(command: TimerCommand): Promise<TimerView>;
  onTimerUpdate(listener: (update: TimerUpdate) => void): () => void;
  loadSettings(): Promise<PetSettings & { tray: boolean }>;
  saveSettings(settings: PetSettings): Promise<PetSettings>;
  onSettings(listener: (settings: PetSettings) => void): () => void;
  showMenu(): Promise<void>;
  hideToTray(): Promise<boolean>;
  quit(): Promise<void>;
  loadReminders(): Promise<{ reminders: Reminder[]; notice: string | null }>;
  createReminder(input: { kind: ReminderKind; purpose: string; eventAt: string; leadMinutes?: number }): Promise<Reminder[]>;
  cancelReminder(id: string): Promise<Reminder[]>;
  setReminderActivity(activity: { composing: boolean; still: boolean }): Promise<void>;
  onReminders(listener: (reminders: Reminder[]) => void): () => void;
  onReminderCue(listener: (cue: ReminderCue) => void): () => void;
}

export const MAX_TASKS = 8;
export const MAX_NOTES = 20;

export const createInitialAppState = (): AppState => ({
  schemaVersion: 1,
  activeTaskId: null,
  tasks: [],
  buddyState: "idle",
  updatedAt: new Date().toISOString(),
});
