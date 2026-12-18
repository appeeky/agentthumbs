/** A point in native device pixels, origin at the top-left of the screen. */
export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Something on screen an agent can refer to. Drivers that expose an
 * accessibility or UI tree report elements with `source: "tree"`; element
 * sources that read the pixels (OCR) report `source: "ocr"`.
 */
export interface UiElement {
  label: string;
  role?: string;
  /** Bounds in native device pixels. */
  rect: Rect;
  clickable?: boolean;
  enabled?: boolean;
  source: "tree" | "ocr";
}

export type Key =
  | "home"
  | "back"
  | "enter"
  | "delete"
  | "app_switch"
  | "volume_up"
  | "volume_down"
  | "lock";

export type Platform = "android" | "ios";

export interface DeviceInfo {
  /** Stable id, unique across drivers (for example `adb:emulator-5554`). */
  id: string;
  name: string;
  platform: Platform;
  driver: string;
  /** Native screen size in pixels. */
  screen: { width: number; height: number };
  /** The hardware id when the driver knows it: the adb serial, or the iPhone's UDID. */
  serial?: string;
}

export interface AppInfo {
  /** Bundle id on iOS, package name on Android. */
  id: string;
  name: string;
}

export interface DriverCapabilities {
  uiTree: boolean;
  listApps: boolean;
  openApp: boolean;
  pushMedia: boolean;
  keys: readonly Key[];
}

/**
 * The only thing a new transport (adb, WebDriverAgent, iPhone Mirroring,
 * Bluetooth HID) has to implement. Drivers stay dumb: they move pixels and
 * events. Waiting, element resolution, scaling and safety live in the runtime.
 */
export interface DeviceDriver {
  readonly info: DeviceInfo;
  readonly capabilities: DriverCapabilities;

  /** PNG at native resolution. */
  screenshot(): Promise<Buffer>;
  tap(point: Point): Promise<void>;
  longPress(point: Point, durationMs: number): Promise<void>;
  swipe(from: Point, to: Point, durationMs: number): Promise<void>;
  /** Types into the focused field. */
  type(text: string): Promise<void>;
  key(key: Key): Promise<void>;

  uiTree?(): Promise<UiElement[]>;
  listApps?(): Promise<AppInfo[]>;
  openApp?(appId: string): Promise<void>;
  /** Copies a local image or video into the phone's gallery. Returns the on-device path. */
  pushMedia?(localPath: string): Promise<string>;
  /**
   * Puts the device in a known state before a test run: language, text size,
   * theme, network, a fresh install. Settings the device cannot take are
   * reported in `skipped`, never thrown; only a bad request throws.
   */
  prepare?(settings: PrepareSettings, log?: (line: string) => void): Promise<PrepareReport>;
  /** Crash summaries of one app since a point in time, one short line each. */
  crashes?(appId: string, since: Date): Promise<string[]>;
}

export type Theme = "light" | "dark";
export type NetworkProfile = "normal" | "slow" | "flaky" | "offline";

/** What `prepare` should change. Every field is optional; validated before it reaches a driver. */
export interface PrepareSettings {
  /** BCP 47 language tag, for example "es-MX". */
  locale?: string;
  /** Text size multiplier, 0.85 to 2.0. */
  fontScale?: number;
  theme?: Theme;
  network?: NetworkProfile;
  /**
   * A local app package to install: an .apk on Android, a zipped Simulator
   * .app (or an unzipped .app directory) on an iOS Simulator.
   */
  installPath?: string;
  /** The app the install and `clearData` are about (package name or bundle id). */
  appId?: string;
  /** Clear the app's data so the run starts like a fresh install. */
  clearData?: boolean;
}

export interface PrepareReport {
  /** Human-readable lines for what changed, e.g. "language es-MX". */
  applied: string[];
  /** Settings the device could not take, with why. */
  skipped: Array<{ setting: string; reason: string }>;
}

/** The names of the settings a request asks for, in the order drivers apply them. */
export function requestedSettings(settings: PrepareSettings): string[] {
  const names: string[] = [];
  if (settings.locale !== undefined) names.push("locale");
  if (settings.fontScale !== undefined) names.push("fontScale");
  if (settings.theme !== undefined) names.push("theme");
  if (settings.network !== undefined) names.push("network");
  if (settings.installPath !== undefined) names.push("install");
  if (settings.clearData) names.push("clearData");
  return names;
}

/** Finds devices reachable through one transport. */
export interface DriverProvider {
  readonly name: string;
  discover(): Promise<DeviceDriver[]>;
  /** Human-readable reasons this provider finds no devices, such as missing permissions. */
  diagnose?(): Promise<string[]>;
  /** Stops anything the provider started, such as helper processes. */
  stop?(): void;
}

/** Produces elements from pixels when a driver has no UI tree (for example OCR). */
export interface ElementSource {
  readonly name: string;
  detect(png: Buffer): Promise<UiElement[]>;
}
