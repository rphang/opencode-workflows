// The part of the desktop app's GUI plugin API (OpenCode's Psychoscript plugins, contract 1.21) that
// the companion uses, as plain structural types. src/gui/window.ts and src/gui/panel.ts are written
// against these, so they typecheck in the root program and run in tests with fakes; src/gui/init.ts
// binds the real host to them, and `tsc -p src/gui` checks there that the installed host types
// (@opencode/plugin/gui-experimental, contract 1.22 in 2.6.4) fit. Types only: nothing here exists at
// runtime.
//
// Contract 1.21 (opencode 2.6.0–2.6.3) is the floor. `Sessions.SetOwner` (1.22) is optional and checked
// for at run time (X35); nothing else from 1.22 (ui.tree, progressBar,
// `allServers`, the `server-rpc` capability) is used. tsc cannot see that against the newer types, so
// tests/unit/gui-contract.test.ts reads the host's `@since` tags and fails on a member newer than the
// manifest's contract (it cannot see a newer overload of an older member). `N` is the host's node
// type (UiNode).

/** Icon names: the app's catalog, or the plugin's own `icons/<name>.svg` by file name. */
export type IconName = string
export type Tone = "success" | "warning" | "danger" | "accent"
/** The semantic color tokens the panel uses (a subset of the host's SemanticToken). */
export type Color = "text-base" | "text-weak" | "text-weaker" | "status-danger" | "status-warning" | "status-success" | "surface-selected" | "surface-hover"
export type ToastVariant = "default" | "success" | "error" | "loading"

export interface ToastSpec {
  title: string
  description?: string
  variant?: ToastVariant
  icon?: IconName
}

export interface NotifySpec {
  /** Deduplicates repeats and the same alert from several windows. */
  id: string
  title: string
  body: string
  /** Follows the user's Agent (`default`) or Errors (`error`) notification setting. */
  variant: "default" | "error"
  /** The session a click opens, on `server`. */
  sessionId: string
  server: string
}

export interface Signal<T extends unknown[] = []> {
  Connect(callback: (...args: T) => void): unknown
}

export interface ScriptSignal {
  Fire(): void
  Version(): number
}

export interface Contribution {
  Refresh(): void
}

export interface View<N> {
  Memo(key: string, version: string | number, build: () => N | null | undefined): N | null
}

export interface ServerResponse {
  ok: boolean
  status: number
  json?: any
  text: string
  error?: string
}

export interface ServerEvent {
  type: string
  data: any
  serverId: string
  directory?: string
}

export interface ServerResource {
  json?: any
}

export interface RequestOptions {
  server?: string
  directory?: string
  timeout?: number
}

export interface SessionInfo {
  id: string
  directory: string
  version: number
}

/** How this plugin's sessions show in the app's lists (`Sessions.SetOwner`, contract 1.22). */
export interface SessionOwner {
  /** Hides the row and the tab. */
  hideFromList?: boolean
  badge?: string
}

export interface TabInfo {
  kind: string
  server: string
  directory: string
  sessionId?: string
}

export interface Services {
  Server: {
    RpcAsync(rpcId: string, method: string, input?: unknown, options?: RequestOptions): Promise<ServerResponse>
    Resource(path: string, version: string | number, options?: { server?: string }): ServerResource
    OnEvent(prefix: string, options?: { server?: string }): Signal<[ServerEvent]>
    EncodeUri(text: string): string
    readonly Connected: Signal<[boolean]>
  }
  Servers: { Current(): string | null }
  Sessions: {
    Get(sessionId: string, server?: string): SessionInfo | null
    Routed(): SessionInfo | null
    /** Fires as this window routes another session, or none. */
    readonly RoutedChanged: Signal<[SessionInfo | undefined]>
    /** Contract 1.22 (opencode 2.6.4): absent on older apps, so check before calling. */
    SetOwner?(sessionId: string, owner?: SessionOwner): void
  }
  Tabs: {
    List(): TabInfo[]
    Open(spec: { server?: string; sessionId?: string; focus?: boolean }): string | null
    readonly Changed: Signal<[]>
  }
  Layout: {
    OpenPanel(panelId: string, options?: { sessionId?: string }): void
    TogglePanel(panelId: string, options?: { sessionId?: string }): void
  }
  Toast: { Show(spec: ToastSpec): unknown }
  Dialog: {
    ConfirmAsync(spec: { title: string; body?: string; confirmLabel?: string; destructive?: boolean }): Promise<boolean>
    PromptAsync(spec: { title: string; body?: string; placeholder?: string; confirmLabel?: string }): Promise<string | null>
  }
  Notifications: { Notify(spec: NotifySpec): void }
  I18n: { T(key: string, args?: Record<string, string | number | boolean>): string }
}

export interface PillRowSpec {
  id: string
  label: string
  icon?: IconName
  tone?: Tone
  detail?: string
  run?: () => void
}

export interface PillViewSpec {
  label: string
  icon?: IconName
  tone?: Tone
  title?: string
  rows?: PillRowSpec[]
}

export interface PillSpec {
  id: string
  show: (props: { sessionId: string; directory: string }) => PillViewSpec | null | undefined
}

export interface PanelProps {
  sessionId: string
  directory: string
  width: number
}

export interface PanelSpec<N> {
  id: string
  title: string
  description?: string
  icon?: IconName
  width?: number
  /** Offered in the side panel's + menu and the New tab view (the host's default). */
  launcher?: boolean
  mobile?: { title: string; order: number; kind: "tab" | "menu" | "drawer"; icon?: IconName }
  tabTitle?: (sessionId: string) => string
  render: (view: View<N>, props: PanelProps) => N | null | undefined
}

export interface CommandSpec {
  id: string
  title: string
  group?: string
  section?: "general" | "session" | "navigation" | "model" | "terminal" | "prompt"
  slash?: { name: string }
  requiresSession?: boolean
  run: (input?: string) => unknown
}

/** What the companion needs of the window half's context (`plugin.defineWindow(ctx => …)`). */
export interface Host<N> {
  readonly id: string
  readonly services: Services
  CreateSignal(): ScriptSignal
  AddComposerPill: (spec: PillSpec) => Contribution
  AddPanel: (spec: PanelSpec<N>) => Contribution
  AddCommand: (spec: CommandSpec) => Contribution
  readonly Disposing: Signal<[]>
  readonly FocusChanged: Signal<[boolean]>
}

// ---- the node library (`require("@opencode/ui")`) ------------------------------------------------

export type Child<N> = N | null | undefined | false

export interface BoxProps {
  key?: string
  w?: number | "full"
  h?: number | "full"
  minW?: number
  grow?: number
  shrink?: boolean
  gap?: number
  pad?: number
  px?: number
  py?: number
  pt?: number
  pb?: number
  pl?: number
  pr?: number
  align?: "start" | "center" | "end" | "stretch"
  fill?: Color
  hover?: Color
  radius?: number
  opacity?: number
  selected?: boolean
  scrollY?: boolean
  role?: "group" | "list" | "listitem"
  label?: string
  onPress?: () => void
}

export interface TextProps {
  key?: string
  w?: number | "full"
  size?: number
  weight?: "regular" | "medium" | "semibold" | "bold"
  color?: Color
  tabular?: boolean
  truncate?: boolean
  textAlign?: "start" | "center" | "end"
  help?: string
}

export interface IconButtonProps {
  key?: string
  icon: IconName
  label?: string
  help?: string
  size?: "small" | "normal" | "large"
  onPress?: () => void
}

export interface SwitchProps {
  key?: string
  label?: string
  checked: boolean
  onChange?: (event: { checked?: boolean }) => void
}

export interface Ui<N> {
  col(props: BoxProps, children?: Child<N>[]): N
  row(props: BoxProps, children?: Child<N>[]): N
  text(content: string, props?: TextProps): N
  iconButton(props: IconButtonProps): N
  switch(props: SwitchProps): N
}

/** Timers (the host's frame-clock setInterval/setTimeout by default; tests pass their own). */
export interface Clock {
  every(ms: number, fn: () => void): () => void
  later(ms: number, fn: () => void): () => void
  now(): number
}
