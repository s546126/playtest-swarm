/**
 * PlaytestSwarm — unified sandbox protocol.
 *
 * Every sandbox (web browser, Android device, iOS-on-Android bridge, deterministic
 * replay) implements the same small surface so that personas and fault detectors
 * never need to know which runtime they are talking to.
 */

export interface Viewport {
  width: number;
  height: number;
  /** Human label, e.g. "mobile-390x844". */
  label?: string;
  isMobile?: boolean;
  hasTouch?: boolean;
  deviceScaleFactor?: number;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ElementRole =
  | 'button'
  | 'link'
  | 'input'
  | 'select'
  | 'checkbox'
  | 'canvas'
  | 'tab'
  | 'cell'
  | 'other';

/** An interactive hot-zone discovered by the sandbox. */
export interface InteractiveElement {
  /** Stable id within one observation (selector-derived for web, resource-id for mobile). */
  id: string;
  /** Selector that a repro script can use (CSS for web, resource-id / label for mobile). */
  selector: string;
  role: ElementRole;
  text: string;
  box: Box;
  visible: boolean;
  enabled: boolean;
  /** Fully inside the current viewport. */
  inViewport: boolean;
  /** Part of the box (or the centre) lies outside the viewport horizontally. */
  horizontallyClipped: boolean;
  /** Id/selector of the element that wins the hit-test at the centre, if it is not this element. */
  occludedBy?: string;
  /** Box of the occluding element, when present. */
  occluderBox?: Box;
  /** Free-form hints, e.g. input type, data-testid, aria-label. */
  attrs?: Record<string, string>;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'pageerror' | 'crash' | 'anr' | 'fatal';

export interface LogEntry {
  /** Virtual time (ms since session start). */
  t: number;
  level: LogLevel;
  source: 'console' | 'pageerror' | 'logcat' | 'replay' | 'ikernel' | 'sandbox';
  message: string;
  stack?: string;
  /** Script url/line when known. */
  location?: string;
}

export interface OverlapRecord {
  a: string;
  b: string;
  area: number;
  boxA: Box;
  boxB: Box;
}

export interface LayoutMetrics {
  viewport: Viewport;
  scrollWidth: number;
  scrollHeight: number;
  /** Document is wider than the viewport. */
  horizontalOverflow: boolean;
  /** Document can actually be scrolled horizontally (overflow not clipped). */
  horizontallyScrollable: boolean;
  /** Elements explicitly marked as HUD (data-hud / role=status / fixed overlays). */
  hudIds: string[];
  overlaps: OverlapRecord[];
}

/** Optional game/app telemetry published through the Playtest Probe protocol. */
export interface ProbeState {
  /** Monotonic progress metric (distance, score, step of a funnel…). */
  progress?: number;
  /** Logical scene/state name ("playing", "menu", "gameover", "checkout"…). */
  scene?: string;
  /** Scenes in which a stalled progress value is expected (menus, game over…). */
  idleScenes?: string[];
  [key: string]: unknown;
}

export interface Observation {
  sessionId: string;
  step: number;
  /** Virtual time in ms since the session started. */
  t: number;
  url: string;
  viewport: Viewport;
  /** sha1 of the encoded frame. */
  frameHash: string;
  /** Path of the persisted frame (PNG), if recording is enabled. */
  framePath?: string;
  elements: InteractiveElement[];
  /** Logs emitted since the previous observation. */
  logs: LogEntry[];
  layout: LayoutMetrics;
  /** Digest of the semantic UI state (DOM text, input values, view hierarchy…). */
  stateDigest: string;
  /** Monotonic counter of DOM / view-tree mutations since the session started. */
  mutationCount: number;
  probe?: ProbeState;
  /** False once the app process died / page crashed. */
  alive: boolean;
  /** Focused window / activity (mobile). */
  focus?: string;
}

export type Action =
  | { kind: 'click'; target: string; label?: string }
  | { kind: 'tapXY'; x: number; y: number; label?: string }
  | { kind: 'burstClick'; target: string; count: number; intervalMs: number; label?: string }
  | { kind: 'key'; key: string; holdMs?: number; label?: string }
  | { kind: 'keyBurst'; key: string; count: number; intervalMs: number; label?: string }
  | { kind: 'keyDown'; key: string; label?: string }
  | { kind: 'keyUp'; key: string; label?: string }
  | { kind: 'type'; target: string; text: string; label?: string }
  | { kind: 'swipe'; x1: number; y1: number; x2: number; y2: number; durationMs?: number; label?: string }
  | { kind: 'scroll'; dx: number; dy: number; label?: string }
  | { kind: 'back'; label?: string }
  | { kind: 'wait'; ms: number; label?: string };

export interface ActResult {
  ok: boolean;
  /** Why the action could not be delivered (element missing, outside viewport…). */
  error?: string;
  /** Resolved coordinates actually used. */
  point?: { x: number; y: number };
  /** Box of the target element at the time of the action. */
  targetBox?: Box;
}

export interface FrameRecord {
  sessionId: string;
  step: number;
  t: number;
  path: string;
  viewport: Viewport;
}

export interface StartOptions {
  /** Web: URL. Mobile: package / bundle / flow module path. */
  target: string;
  viewport: Viewport;
  sessionId: string;
  /** Deterministic seed for Math.random and time origin. */
  seed: number;
  /** Directory where frames are persisted. Recording is disabled if omitted. */
  recordDir?: string;
}

export interface SandboxCapabilities {
  keyboard: boolean;
  pointer: boolean;
  touch: boolean;
  deterministicClock: boolean;
  domIntrospection: boolean;
  logcat: boolean;
}

/**
 * The unified sandbox protocol.
 *
 * Lifecycle: start() → (setViewport() | observe() | act() | step())* → exportRecording() → close().
 * reset() restarts the app/page with the same options (and the same seed), which is what
 * makes minimisation and replay deterministic.
 */
export interface SandboxDriver {
  readonly kind: string;
  readonly capabilities: SandboxCapabilities;
  start(opts: StartOptions): Promise<void>;
  reset(): Promise<void>;
  setViewport(viewport: Viewport): Promise<void>;
  observe(): Promise<Observation>;
  act(action: Action): Promise<ActResult>;
  /** Advance (virtual) time. */
  step(ms: number): Promise<void>;
  exportRecording(): FrameRecord[];
  close(): Promise<void>;
}

export const MOBILE_PORTRAIT: Viewport = {
  width: 390,
  height: 844,
  label: 'mobile-390x844',
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 1,
};

export const DESKTOP: Viewport = { width: 1280, height: 800, label: 'desktop-1280x800' };

export const FUZZ_VIEWPORTS: Viewport[] = [
  MOBILE_PORTRAIT,
  { width: 360, height: 740, label: 'mobile-360x740', isMobile: true, hasTouch: true, deviceScaleFactor: 1 },
  { width: 768, height: 1024, label: 'tablet-768x1024', isMobile: true, hasTouch: true, deviceScaleFactor: 1 },
  DESKTOP,
];
