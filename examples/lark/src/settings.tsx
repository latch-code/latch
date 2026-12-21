/// <reference types="@latch-code/plugin-sdk/page" />
import { useEffect, useRef, useState } from 'react'
import { AppBridgeError, defineApp, type AppPluginSettings, type AppPluginStatus, type PageProps } from '@latch-code/app-sdk'

const SERVICE = 'bridge'
const INSTALL_CMD = 'npm install -g @larksuite/cli'
const QUICK_CREATE_CMD = 'lark-cli config init --new --name latch-bot --brand feishu'
const ADD_PROFILE_CMD = 'lark-cli config init --new --name bot-ci --brand feishu'
const MAX_ROUTES = 16
const MAX_ROUTES_BYTES = 4000
const PROFILE_RE = /^[A-Za-z0-9._-]{1,64}$/u
const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{4,128}$/u
const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{4,128}$/u

type ChatScope = 'p2p' | 'mentions' | 'all'
type ReactionFeedbackMode = 'typing-done' | 'typing-only' | 'off'
type ServiceState = AppPluginStatus['services'][number]['state']
type Tone = 'neutral' | 'warn' | 'err' | 'ok'

interface AgentTarget {
  id: string
  name: string
  description: string
  harnessId: string
  available: boolean
  canTrigger: boolean
}

interface ProfileInfo {
  name: string
  botName?: string
  brand?: string
  active: boolean
  botReady?: boolean
  userReady?: boolean
  eventReady?: boolean
  consoleEventOk?: boolean
  scopesOk?: boolean
}

interface LarkRoute {
  id: string
  name?: string
  enabled: boolean
  profile?: string
  agentId: string
  sourceReply?: boolean
  scope: ChatScope
  allowedChatIds?: string
  allowedSenderIds?: string
}

interface ProfileWorkerStatus {
  profile?: string
  scope: ChatScope
  state: 'connecting' | 'listening' | 'restarting' | 'login-required'
  replyReady?: boolean
  received: number
  filtered: number
  lastEventAt?: string
}

interface LarkStatus {
  cli: {
    installed: boolean
    version?: string
    brand?: string
    botReady?: boolean
    userReady?: boolean
    eventReady?: boolean
    consoleEventOk?: boolean
    scopesOk?: boolean
  }
  profiles: ProfileInfo[]
  routes: LarkRoute[]
  bridge?: {
    enabled: boolean
    state: 'standby' | 'idle' | 'connecting' | 'listening' | 'partial' | 'restarting' | 'login-required'
    profiles: ProfileWorkerStatus[]
    queued: number
    leased: number
    received: number
    filtered: number
    dropped: number
    acked: number
    lastEventAt?: string
  }
  conversationReplies?: true
  larkConversationDefaults?: true
  conversationDecisions?: true
  conversationFeedbackSupport?: boolean
  feedback?: {
    reactionMode: ReactionFeedbackMode
    streamingCards: boolean
    conversationFeedbackSupport: boolean
    reactionScopeMissing?: true
    cardkitScopeMissing?: true
  }
  sourceReplySupport?: boolean
  triggerSupport: boolean
  agents: AgentTarget[]
  lastTrigger?: {
    at: string
    ok: boolean
    routeId?: string
    agentId?: string
    profile?: string
    sessionId?: string
    message: string
  }
}

interface RouteDraft {
  id?: string
  name: string
  profile: string
  customProfile: string
  agentId: string
  sourceReply?: boolean
  scope: ChatScope
  allowedChatIds: string
  allowedSenderIds: string
  enabled: boolean
}

const SERVICE_STATES: Record<ServiceState, { label: string; tone: Tone }> = {
  starting: { label: '启动中', tone: 'neutral' },
  running: { label: '运行中', tone: 'ok' },
  stopped: { label: '已停止', tone: 'neutral' },
  'port-in-use': { label: '端口被占用', tone: 'warn' },
  failed: { label: '失败', tone: 'err' },
  'waiting-login': { label: '待登录', tone: 'warn' },
  'waiting-setting': { label: '待配置', tone: 'warn' },
}

const BRIDGE_STATES: Record<string, string> = {
  standby: '已暂停接收飞书消息',
  idle: '等待机器人连接到 Agent',
  connecting: '正在建立飞书 / Lark 长连接…',
  listening: '长连接已就绪，正在实时监听消息',
  partial: '部分账号正在监听，另有账号待登录或重连',
  restarting: '连接中断，正在自动重连…',
  'login-required': '启用的账号尚未完成机器人登录',
}

const WORKER_BADGES: Record<ProfileWorkerStatus['state'], { label: string; tone: Tone }> = {
  connecting: { label: '连接中', tone: 'neutral' },
  listening: { label: '监听中', tone: 'ok' },
  restarting: { label: '重连中', tone: 'warn' },
  'login-required': { label: '待登录', tone: 'warn' },
}

const SCOPE_LABELS: Record<ChatScope, string> = {
  p2p: '仅私聊',
  mentions: '私聊与 @',
  all: '全部消息',
}

const BRAND_LABELS: Record<string, string> = {
  feishu: '飞书',
  lark: 'Lark',
}

const PREVIEW_STATUS: LarkStatus = {
  cli: { installed: true, version: '1.0.x', brand: 'feishu', botReady: true, userReady: true, eventReady: true, consoleEventOk: true, scopesOk: true },
  profiles: [
    { name: 'feishu-chief', botName: '研发统筹机器人', brand: 'feishu', active: true, botReady: true, userReady: true, eventReady: true, consoleEventOk: true, scopesOk: true },
    { name: 'lark-ci', botName: 'CI 值班助手', brand: 'lark', active: false, botReady: true, userReady: false, eventReady: true, consoleEventOk: true, scopesOk: true },
  ],
  routes: [
    {
      id: 'r_chief',
      name: '研发私聊与值班',
      enabled: true,
      profile: 'feishu-chief',
      agentId: 'agt_preview_chief',
      sourceReply: true,
      scope: 'p2p',
    },
    {
      id: 'r_ci',
      name: 'CI 告警群',
      enabled: true,
      profile: 'lark-ci',
      agentId: 'agt_preview_ci',
      sourceReply: true,
      scope: 'mentions',
      allowedChatIds: 'oc_demo_ci_alerts',
    },
  ],
  bridge: {
    enabled: false,
    state: 'standby',
    profiles: [],
    queued: 0,
    leased: 0,
    received: 0,
    filtered: 0,
    dropped: 0,
    acked: 0,
  },
  triggerSupport: true,
  sourceReplySupport: true,
  conversationReplies: true,
  larkConversationDefaults: true,
  conversationDecisions: true,
  conversationFeedbackSupport: true,
  feedback: {
    reactionMode: 'typing-done',
    streamingCards: true,
    conversationFeedbackSupport: true,
  },
  agents: [
    {
      id: 'agt_preview_chief',
      name: '研发统筹',
      description: '统筹项目进展、派发独立工作树代码任务并整理交付草稿',
      harnessId: 'standard',
      available: true,
      canTrigger: true,
    },
    {
      id: 'agt_preview_ci',
      name: 'CI 值班',
      description: '定位失败检查、区分抖动与回归并起草修复方案',
      harnessId: 'standard',
      available: true,
      canTrigger: true,
    },
  ],
}

const PREVIEW_PLUGIN_STATUS: AppPluginStatus = {
  services: [{ id: SERVICE, title: '飞书 / Lark 事件桥接', state: 'stopped', restarts: 0 }],
  modelOffers: [],
  harnessOffers: [],
}

const STYLES = `
.lk-root {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--sp-16);
  width: 100%;
  max-width: 720px;
  margin: 0 auto;
  min-width: 0;
  overflow-x: hidden;
  color: var(--ink);
  font-size: var(--fs-ui);
  line-height: var(--lh-ui);
  box-sizing: border-box;
}
.lk-root *,
.lk-root *::before,
.lk-root *::after {
  box-sizing: border-box;
}

/* Top frameless header */
.lk-header {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--sp-10);
  min-width: 0;
}
.lk-header-top {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--sp-8) var(--sp-12);
  min-width: 0;
}
.lk-header-lead {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--sp-4);
  flex: 1 1 220px;
  min-width: 0;
}
.lk-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-8);
  min-width: 0;
}
.lk-title {
  margin: 0;
  font-size: var(--fs-heading);
  line-height: var(--lh-heading);
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--ink);
}
.lk-subtitle {
  margin: 0;
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption-para);
  overflow-wrap: anywhere;
}
.lk-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-6);
  flex-shrink: 0;
}
.lk-progress {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--sp-6);
}
.lk-progress-seg {
  height: 3px;
  border-radius: var(--r-full);
  background: var(--line);
}
.lk-progress-seg[data-done='true'] {
  background: var(--ink);
}
.lk-progress-seg[data-active='true'] {
  background: var(--amber);
}
.lk-facts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-4) var(--sp-10);
  margin: 0;
  padding: 0;
  list-style: none;
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
}
.lk-facts li {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-6);
}
.lk-facts li::before {
  content: '';
  width: 3px;
  height: 3px;
  border-radius: var(--r-full);
  background: var(--faint);
}
.lk-facts li:first-child::before {
  display: none;
}

/* Native Latch sunken well & sections */
.lk-section {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--sp-8);
  min-width: 0;
}
.lk-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-8);
  min-width: 0;
}
.lk-section-title {
  margin: 0;
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
  font-weight: 500;
}
.lk-section-desc {
  margin: calc(-1 * var(--sp-4)) 0 0;
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption-para);
  overflow-wrap: anywhere;
}
.lk-well {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  border-radius: var(--r-12);
  background: var(--sunken);
  box-shadow: var(--sh-well);
  overflow: hidden;
}
.lk-well-list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.lk-well > * + *,
.lk-well-list > * + * {
  box-shadow: inset 0 1px 0 var(--line);
}

/* Metrics strip (3-up with hairlines) */
.lk-metrics {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  min-width: 0;
  border-radius: var(--r-12);
  background: var(--sunken);
  box-shadow: var(--sh-well);
  overflow: hidden;
}
.lk-metric {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
  min-width: 0;
  padding: var(--sp-12) var(--sp-16);
}
.lk-metric + .lk-metric {
  box-shadow: inset 1px 0 0 var(--line);
}
.lk-metric-label {
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
}
.lk-metric-val {
  color: var(--ink);
  font-size: var(--fs-ui);
  line-height: var(--lh-ui);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Unified 4-step accordion inside a single well */
.lk-step {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  background: transparent;
}
.lk-step[data-open='true'] {
  background: var(--raised);
}
.lk-step-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-10);
  width: 100%;
  min-width: 0;
  padding: var(--sp-12) var(--sp-16);
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.lk-step-head:hover {
  background: var(--hover);
}
.lk-step-lead {
  display: flex;
  align-items: center;
  gap: var(--sp-10);
  flex: 1;
  min-width: 0;
}
.lk-step-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  border-radius: var(--r-full);
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--muted);
  font-size: 11px;
  line-height: 1;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.lk-step[data-state='done'] .lk-step-num {
  border-color: transparent;
  background: var(--ink);
  color: var(--on-accent);
}
.lk-step[data-state='active'] .lk-step-num {
  border-color: var(--ink);
  color: var(--ink);
}
.lk-step-text {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.lk-step-title {
  margin: 0;
  font-size: var(--fs-ui);
  line-height: var(--lh-ui);
  font-weight: 500;
  color: var(--ink);
}
.lk-step-desc {
  margin: 0;
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption-para);
  overflow-wrap: anywhere;
}
.lk-step-end {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-8);
  flex-shrink: 0;
}
.lk-chevron {
  width: 14px;
  height: 14px;
  color: var(--muted);
  flex-shrink: 0;
  transition: transform 140ms ease;
}
.lk-step[data-open='true'] .lk-chevron {
  transform: rotate(90deg);
}
.lk-step-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--sp-12);
  min-width: 0;
  padding: var(--sp-12) var(--sp-16) var(--sp-16);
  box-shadow: inset 0 1px 0 var(--line);
}

/* Recessed inner row container (hairline list, no nested card stack) */
.lk-rows {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: var(--r-8);
  background: var(--surface);
  overflow: hidden;
}
.lk-rows > * + * {
  box-shadow: inset 0 1px 0 var(--line);
}
.lk-row-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-8) var(--sp-12);
  min-width: 0;
  padding: var(--sp-10) var(--sp-12);
}
.lk-row-pad {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--sp-8);
  min-width: 0;
  padding: var(--sp-12) var(--sp-16);
}
.lk-row-main {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
  flex: 1 1 180px;
  min-width: 0;
}
.lk-row-title-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-6);
  min-width: 0;
}
.lk-row-title {
  font-size: var(--fs-ui);
  line-height: var(--lh-ui);
  font-weight: 500;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.lk-row-sub {
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption-para);
  overflow-wrap: anywhere;
}
.lk-row-warn {
  color: var(--amber);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption-para);
  overflow-wrap: anywhere;
}

/* Route row (clean 2-line layout, zero horizontal clipping) */
.lk-route {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--sp-6);
  min-width: 0;
  padding: var(--sp-12) var(--sp-16);
}
.lk-rows .lk-route {
  padding: var(--sp-10) var(--sp-12);
}
.lk-route[data-disabled='true'] {
  opacity: 0.62;
}
.lk-route-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-10);
  min-width: 0;
}
.lk-route-flow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-6);
  flex: 1;
  min-width: 0;
}
.lk-account-name {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-ui);
  font-weight: 500;
  color: var(--ink);
}
.lk-account-id {
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--muted);
}
.lk-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px var(--sp-6);
  border-radius: var(--r-4);
  background: var(--tag);
  color: var(--ink-2);
  font-size: 11px;
  line-height: 16px;
  flex-shrink: 0;
}
.lk-arrow {
  color: var(--faint);
  font-size: var(--fs-caption);
  flex-shrink: 0;
}
.lk-route-agent {
  font-size: var(--fs-ui);
  font-weight: 600;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.lk-route-bottom {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-6) var(--sp-10);
  min-width: 0;
}
.lk-route-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-6);
  min-width: 0;
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
}
.lk-route-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-4);
  flex-shrink: 0;
}

/* Inline subheader */
.lk-subhead {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-8);
  min-width: 0;
}
.lk-inline-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-8);
  min-width: 0;
}

/* CLI command box */
.lk-cmd {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-8);
  min-width: 0;
  padding: var(--sp-8) var(--sp-10);
  border: 1px solid var(--line);
  border-radius: var(--r-8);
  background: var(--surface);
}
.lk-cmd code {
  flex: 1 1 200px;
  min-width: 0;
  font-family: var(--mono);
  font-size: var(--fs-code);
  line-height: var(--lh-caption);
  color: var(--ink);
  user-select: all;
  overflow-wrap: anywhere;
}
.lk-checklist {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--sp-6);
  margin: 0;
  padding-inline-start: 18px;
  color: var(--ink-2);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption-para);
}
.lk-checklist code {
  padding: 1px var(--sp-4);
  border-radius: var(--r-4);
  background: var(--tag);
  font-family: var(--mono);
  font-size: var(--fs-code);
  color: var(--ink);
  overflow-wrap: anywhere;
}

/* Route editor */
.lk-editor {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--sp-12);
  min-width: 0;
  padding: var(--sp-14) var(--sp-16);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-12);
  background: var(--raised);
  box-shadow: var(--sh-lift);
}
.lk-editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-8);
  min-width: 0;
}
.lk-editor-title {
  margin: 0;
  font-size: var(--fs-ui);
  font-weight: 600;
  color: var(--ink);
}
.lk-field-group {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--sp-6);
  min-width: 0;
}
.lk-field-label {
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
  font-weight: 500;
  color: var(--muted);
}
.lk-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-6);
  min-width: 0;
}
.lk-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-6);
  max-width: 100%;
  padding: var(--sp-6) var(--sp-10);
  border: 1px solid var(--line);
  border-radius: var(--r-8);
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
  cursor: pointer;
  text-align: start;
}
.lk-chip:hover {
  background: var(--hover);
}
.lk-chip[data-selected='true'] {
  border-color: var(--ink);
  background: var(--selected);
  font-weight: 500;
}
.lk-chip:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.lk-chip-name {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lk-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--r-full);
  background: var(--muted);
  flex-shrink: 0;
}
.lk-dot[data-tone='ok'] {
  background: var(--ink);
}
.lk-dot[data-tone='warn'] {
  background: var(--amber);
}

/* Collapsible disclosure */
.lk-fold {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--sp-8);
  min-width: 0;
}
.lk-fold-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-8);
  width: 100%;
  min-width: 0;
  padding: var(--sp-4) 0;
  border: 0;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: var(--fs-caption);
  font-weight: 500;
  text-align: start;
  cursor: pointer;
}
.lk-fold-btn:hover {
  color: var(--ink);
}
.lk-fold-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--sp-10);
  min-width: 0;
}
.lk-well-fold {
  padding: var(--sp-10) var(--sp-16);
}

/* Calm Latch-native skeleton */
.lk-skel-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-12);
  padding: var(--sp-14) var(--sp-16);
}
.lk-skel-lead {
  display: flex;
  align-items: center;
  gap: var(--sp-10);
  flex: 1;
  min-width: 0;
}
.lk-skel-lines {
  display: grid;
  gap: var(--sp-6);
  flex: 1;
  min-width: 0;
}
.lk-skel {
  display: block;
  border-radius: var(--r-4);
  background: var(--hover);
}
.lk-skel-circle {
  width: 20px;
  height: 20px;
  border-radius: var(--r-full);
  flex-shrink: 0;
}
.lk-skel-line-lg {
  width: min(180px, 55%);
  height: 13px;
}
.lk-skel-line-sm {
  width: min(300px, 85%);
  height: 10px;
}
.lk-skel-pill {
  width: 56px;
  height: 20px;
  border-radius: var(--r-full);
  flex-shrink: 0;
}
@media (prefers-reduced-motion: no-preference) {
  .lk-skel {
    animation: lk-breathe 2.4s steps(4) infinite alternate;
  }
}
@keyframes lk-breathe {
  from { opacity: 1; }
  to { opacity: 0.52; }
}

@media (max-width: 520px) {
  .lk-step-head,
  .lk-step-body,
  .lk-route,
  .lk-row-pad,
  .lk-well-fold,
  .lk-skel-row {
    padding-inline: var(--sp-12);
  }
  .lk-metrics {
    grid-template-columns: minmax(0, 1fr);
  }
  .lk-metric + .lk-metric {
    box-shadow: inset 0 1px 0 var(--line);
  }
  .lk-metric {
    padding: var(--sp-10) var(--sp-12);
  }
  .lk-account-name {
    max-width: 130px;
  }
}
`

function failure(cause: unknown): string {
  if (!(cause instanceof AppBridgeError)) return cause instanceof Error ? cause.message : '出错了'
  if (cause.code === 'preview') return '预览模式不连接本机服务，应用插件后即可使用。'
  if (cause.code === 'failed') return cause.message
  if (cause.code === 'timeout') return '请求超时，请点刷新重试'
  if (cause.code === 'offline') return '当前处于离线状态'
  if (cause.code === 'rate-limited') return '操作过于频繁，请稍后再试'
  if (cause.code === 'forbidden') return '此操作仅限这台 Mac 执行'
  return '出错了'
}

const boolSetting = (settings: AppPluginSettings | undefined, key: string): boolean => {
  const value = settings?.values[key] ?? settings?.fields.find(field => field.key === key)?.default
  return value === true
}

const reactionSetting = (settings: AppPluginSettings | undefined): ReactionFeedbackMode => {
  const value = settings?.values.reactionFeedback ?? settings?.fields.find(field => field.key === 'reactionFeedback')?.default
  return value === 'typing-only' || value === 'off' ? value : 'typing-done'
}

function splitTokens(raw: string): string[] {
  return raw
    .split(/[\s,，;；]+/u)
    .map(item => item.trim())
    .filter(Boolean)
}

function formatBrand(brand: string | undefined): string {
  if (!brand) return ''
  return BRAND_LABELS[brand.toLowerCase()] ?? brand
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

function nextRouteId(existing: readonly LarkRoute[]): string {
  const used = new Set(existing.map(route => route.id))
  for (let i = 1; i <= 99; i++) {
    const candidate = `r${i}`
    if (!used.has(candidate)) return candidate
  }
  return `r_${Date.now().toString(36).slice(-8)}`
}

function accountReadiness(item: Pick<ProfileInfo, 'botReady' | 'eventReady' | 'consoleEventOk' | 'scopesOk'>): { label: string; tone: Tone } {
  if (!item.botReady) return { label: '待登录', tone: 'warn' }
  if (item.consoleEventOk === false) return { label: '未发布事件订阅', tone: 'warn' }
  if (item.scopesOk === false) return { label: '缺消息权限', tone: 'warn' }
  if (item.eventReady === false) return { label: '订阅未就绪', tone: 'warn' }
  return { label: '已就绪', tone: 'ok' }
}

/** Formats a bot/profile cleanly so raw `cli_...` App IDs do not bloat pills or overflow narrow panes. */
function formatAccountParts(prof: ProfileInfo | undefined, rawProfile: string | undefined, multiProfile: boolean): { title: string; sub?: string } {
  const bot = prof?.botName?.trim()
  const name = rawProfile?.trim() || prof?.name?.trim()
  if (bot) {
    const showSub = Boolean(name && name !== bot && (multiProfile || !/^cli_/u.test(name)))
    return showSub ? { title: bot, sub: name } : { title: bot }
  }
  return { title: name || '默认档案' }
}

function agentBlockHint(agent: AgentTarget | undefined): string | undefined {
  if (!agent) return '目标个人 Agent 已被移除，请编辑路由改选其他 Agent。'
  if (!agent.available) return '该 Agent 当前不可用，请先在「我的 Agent」检查它的模型或配置。'
  if (!agent.canTrigger) return '本机安全策略已收紧为仅内置后台运行，可在「我的 Agent › 定时」放开，或改选其他 Agent。'
  return undefined
}

function CommandBox({ command, ui }: { command: string; ui: PageProps['ui'] }) {
  const codeRef = useRef<HTMLElement>(null)
  const [copied, setCopied] = useState<'idle' | 'copied' | 'selected'>('idle')

  function copy() {
    const fallbackSelect = () => {
      const node = codeRef.current
      if (!node) return
      const range = document.createRange()
      range.selectNodeContents(node)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      let ok = false
      try {
        ok = document.execCommand('copy')
      } catch {
        ok = false
      }
      setCopied(ok ? 'copied' : 'selected')
    }
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(command).then(
        () => setCopied('copied'),
        () => fallbackSelect(),
      )
    } else {
      fallbackSelect()
    }
    setTimeout(() => setCopied('idle'), 2200)
  }

  return (
    <div className="lk-cmd">
      <code ref={codeRef}>{command}</code>
      <ui.Button size="xs" variant="outline" onClick={copy}>
        {copied === 'copied' ? '已复制' : copied === 'selected' ? '已选中（⌘C）' : '复制命令'}
      </ui.Button>
    </div>
  )
}

function MultiAccountGuide({ ui, defaultOpen = false, inWell = false }: { ui: PageProps['ui']; defaultOpen?: boolean; inWell?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className={inWell ? 'lk-fold lk-well-fold' : 'lk-fold'}>
      <button type="button" className="lk-fold-btn" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <span>+ 添加更多飞书 / Lark 机器人（支持国内版与国际版混用）</span>
        <span>{open ? '收起' : '查看命令'}</span>
      </button>
      {open ? (
        <div className="lk-fold-body">
          <ol className="lk-checklist">
            <li>
              在终端运行下方官方命令，扫码即可自动创建新机器人并配置长连接订阅，追加为独立档案（国际版将 <code>--brand feishu</code> 改为 <code>--brand lark</code>）：
            </li>
          </ol>
          <CommandBox command={ADD_PROFILE_CMD} ui={ui} />
          <span className="lk-step-desc">
            扫码完成后点击右上角「刷新」，新机器人会自动出现在账号列表中。已有旧应用可用 <code>lark-cli profile add</code> 导入。
          </span>
        </div>
      ) : null}
    </div>
  )
}

function LoadingSkeleton({ ui }: { ui: PageProps['ui'] }) {
  return (
    <div className="lk-root" aria-busy="true" aria-label="正在检测飞书 / Lark 连接">
      <style>{STYLES}</style>
      <header className="lk-header">
        <div className="lk-header-top">
          <div className="lk-header-lead">
            <div className="lk-title-row">
              <h2 className="lk-title">飞书 / Lark 接入</h2>
              <ui.Status tone="neutral">检测中</ui.Status>
            </div>
            <p className="lk-subtitle">正在读取本机 lark-cli 账号与路由配置…</p>
          </div>
          <div className="lk-actions">
            <ui.Button size="sm" variant="ghost" loading disabled>
              刷新
            </ui.Button>
          </div>
        </div>
      </header>
      <div className="lk-well" aria-hidden="true">
        {[0, 1, 2, 3].map(idx => (
          <div key={idx} className="lk-skel-row">
            <div className="lk-skel-lead">
              <span className="lk-skel lk-skel-circle" />
              <div className="lk-skel-lines">
                <span className="lk-skel lk-skel-line-lg" />
                <span className="lk-skel lk-skel-line-sm" />
              </div>
            </div>
            <span className="lk-skel lk-skel-pill" />
          </div>
        ))}
      </div>
    </div>
  )
}

function Settings({ latch, ui }: PageProps) {
  const hostInfo = latch.host.info()
  const preview = hostInfo.preview === true
  const [settings, setSettings] = useState<AppPluginSettings>()
  const [pluginStatus, setPluginStatus] = useState<AppPluginStatus>()
  const [status, setStatus] = useState<LarkStatus>()
  const [busy, setBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [testNotice, setTestNotice] = useState('')
  const [elsewhere, setElsewhere] = useState(() => !preview && hostInfo.local === false)
  const [draft, setDraft] = useState<RouteDraft | null>(null)
  const [draftAdvanced, setDraftAdvanced] = useState(false)
  const [draftError, setDraftError] = useState('')

  async function refresh(force = false) {
    setBusy(true)
    try {
      const saved = await latch.plugin.settings.get()
      setSettings(saved)
      if (preview) {
        setStatus(PREVIEW_STATUS)
        setPluginStatus(PREVIEW_PLUGIN_STATUS)
        setError('')
        return
      }
      const [own, plugin] = await Promise.all([
        latch.plugin.call<LarkStatus>('status', force ? { force: true } : undefined),
        latch.plugin.status(),
      ])
      setStatus(own)
      setPluginStatus(plugin)
      setError('')
    } catch (cause) {
      setError(failure(cause))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void refresh(false)
  }, [])

  const service = pluginStatus?.services.find(item => item.id === SERVICE)
  const starting = !preview && service?.state === 'starting'
  useEffect(() => {
    if (!starting) return
    let left = 30
    const timer = setInterval(() => {
      if (--left < 0) return clearInterval(timer)
      latch.plugin.status().then(setPluginStatus, () => {})
    }, 1500)
    return () => clearInterval(timer)
  }, [starting])

  async function savePatch(values: Record<string, string | number | boolean | null>) {
    if (!settings || preview) return false
    setSaving(true)
    try {
      const next = await latch.plugin.settings.set(values, settings.revision)
      setSettings(next)
      setError('')
      await refresh(false)
      return true
    } catch (cause) {
      setError(failure(cause))
      return false
    } finally {
      setSaving(false)
    }
  }

  async function persistRoutes(nextRoutes: LarkRoute[]) {
    if (nextRoutes.length > MAX_ROUTES) {
      setDraftError(`最多支持 ${MAX_ROUTES} 条路由规则。`)
      return false
    }
    const compact = nextRoutes.map(route => ({
      id: route.id,
      ...(route.name ? { name: route.name } : {}),
      enabled: route.enabled,
      ...(route.profile ? { profile: route.profile } : {}),
      agentId: route.agentId,
      scope: route.scope,
      ...(typeof route.sourceReply === 'boolean' ? { sourceReply: route.sourceReply } : {}),
      ...(route.allowedChatIds ? { allowedChatIds: route.allowedChatIds } : {}),
      ...(route.allowedSenderIds ? { allowedSenderIds: route.allowedSenderIds } : {}),
    }))
    const json = JSON.stringify(compact)
    if (utf8Bytes(json) > MAX_ROUTES_BYTES) {
      setDraftError('路由配置体积超出上限（4 KB），请精简规则数量或白名单。')
      return false
    }
    return savePatch({
      routesJson: json,
      targetAgentId: null,
      allowedChatIds: null,
      allowedSenderIds: null,
      profile: null,
    })
  }

  function runGestureAction(action: Promise<unknown>) {
    if (preview) return
    action.then(
      () => void refresh(true),
      cause => {
        if (cause instanceof AppBridgeError && cause.code === 'forbidden') setElsewhere(true)
        else setError(failure(cause))
        void refresh(true)
      },
    )
  }

  function openTopic(sessionId: string) {
    void latch.nav.openSession(sessionId).catch(cause => {
      setError(cause instanceof AppBridgeError && (cause.code === 'forbidden' || cause.code === 'not-found')
        ? '请从「我的 Agent」的「外部消息」打开有权查看的话题。' : failure(cause))
    })
  }

  async function sendTest(route?: LarkRoute) {
    if (preview) return
    const key = route?.id ?? 'default'
    setTestingId(key)
    setTestNotice('')
    try {
      const payload = route
        ? { routeId: route.id, agentId: route.agentId, ...(route.profile ? { profile: route.profile } : {}) }
        : {}
      const result = await latch.plugin.call<{ sessionId: string; created: boolean }>('testTrigger', payload)
      const who = route?.profile ? `（${formatAccountParts(profileByName.get(route.profile), route.profile, false).title}）` : ''
      setTestNotice(
        result.created
          ? `已创建测试话题会话${who}，请切到「我的 Agent」对应主页查看。`
          : `已续聊测试话题会话${who}，请切到「我的 Agent」对应主页查看。`,
      )
      setError('')
      await refresh(false)
    } catch (cause) {
      setError(failure(cause))
    } finally {
      setTestingId(null)
    }
  }

  if (!settings || !status || !pluginStatus) {
    if (error) {
      return (
        <div className="lk-root">
          <style>{STYLES}</style>
          <ui.Notice tone="error" title="无法读取飞书 / Lark 状态">
            {error}
          </ui.Notice>
          <div className="lk-actions">
            <ui.Button size="sm" variant="outline" loading={busy} onClick={() => void refresh(true)}>
              重新检测
            </ui.Button>
          </div>
        </div>
      )
    }
    return <LoadingSkeleton ui={ui} />
  }

  const inboundEnabled = boolSetting(settings, 'inboundEnabled')
  const reactionFeedback = reactionSetting(settings)
  const streamingCards = boolSetting(settings, 'streamingCards')
  const routes = status.routes
  const profiles = status.profiles
  const multiProfile = profiles.length > 1
  const agentsById = new Map(status.agents.map(agent => [agent.id, agent]))
  const workerByKey = new Map((status.bridge?.profiles ?? []).map(item => [item.profile ?? '', item]))
  const profileByName = new Map(profiles.map(item => [item.name, item]))

  const eligibleAgents = status.agents.filter(agent => agent.available && agent.canTrigger)
  const readyProfiles = profiles.filter(profile => accountReadiness(profile).tone === 'ok')
  const readyAccount = readyProfiles.length > 0 || (profiles.length === 0 && accountReadiness(status.cli).tone === 'ok')
  const quickConnect = routes.length === 0 && readyAccount && readyProfiles.length <= 1 && eligibleAgents.length === 1
  const recentTopic = status.lastTrigger?.ok ? status.lastTrigger.sessionId : undefined
  const serviceBadge = service ? SERVICE_STATES[service.state] : undefined
  const bridgeState = status.bridge ? BRIDGE_STATES[status.bridge.state] ?? status.bridge.state : service?.error ?? '等待启动'
  const pendingEvents = status.bridge ? status.bridge.queued + status.bridge.leased : 0
  const dropped = status.bridge?.dropped ?? 0
  const bridgeSummary = [
    bridgeState,
    ...(pendingEvents ? [`有 ${pendingEvents} 条来信等待投递或确认，重启桥接可能丢失这些来信`] : []),
    ...(dropped ? [`本次运行中队列已满导致 ${dropped} 次入队失败，请在飞书原会话核对`] : []),
  ].join(' · ')

  function openNewRoute() {
    const chosen = readyProfiles.find(profile => !routes.some(route => route.profile === profile.name))
    setDraftError('')
    setDraftAdvanced(false)
    setDraft({
      name: '', profile: chosen?.name ?? profiles.find(item => item.active)?.name ?? '', customProfile: '',
      agentId: eligibleAgents.length === 1 ? eligibleAgents[0]!.id : '',
      scope: 'mentions', ...(status?.sourceReplySupport ? { sourceReply: true } : {}),
      allowedChatIds: '', allowedSenderIds: '', enabled: true,
    })
  }

  function openEditRoute(route: LarkRoute) {
    const knownNames = new Set(profiles.map(p => p.name))
    const isKnown = Boolean(route.profile && knownNames.has(route.profile))
    setDraftError('')
    setDraftAdvanced(Boolean(route.name || route.sourceReply === false || route.allowedChatIds || route.allowedSenderIds))
    setDraft({
      id: route.id,
      name: route.name ?? '',
      profile: isKnown ? route.profile ?? '' : route.profile ? '__custom__' : '',
      customProfile: !isKnown && route.profile ? route.profile : '',
      agentId: route.agentId,
      scope: route.scope,
      sourceReply: route.sourceReply === true,
      allowedChatIds: route.allowedChatIds ?? '',
      allowedSenderIds: route.allowedSenderIds ?? '',
      enabled: route.enabled,
    })
  }

  async function saveDraft() {
    if (!draft) return
    setDraftError('')
    if (!agentsById.get(draft.agentId)?.canTrigger || !agentsById.get(draft.agentId)?.available) {
      setDraftError('请选择可以接收消息的 Agent。')
      return
    }
    const chosenProfile = draft.profile === '__custom__' ? draft.customProfile.trim() : draft.profile.trim()
    if (chosenProfile && !PROFILE_RE.test(chosenProfile)) {
      setDraftError('档案名称只允许字母、数字、点、下划线与连字符（最多 64 字符）。')
      return
    }
    const chatTokens = splitTokens(draft.allowedChatIds)
    const badChat = chatTokens.find(item => !CHAT_ID_RE.test(item))
    if (badChat) {
      setDraftError(`会话 ID 格式不正确：${badChat}（应为 oc_ 开头）。`)
      return
    }
    const senderTokens = splitTokens(draft.allowedSenderIds)
    const badSender = senderTokens.find(item => !OPEN_ID_RE.test(item))
    if (badSender) {
      setDraftError(`发送者 ID 格式不正确：${badSender}（应为 ou_ 开头）。`)
      return
    }
    const nextRoute: LarkRoute = {
      id: draft.id ?? nextRouteId(routes),
      ...(draft.name.trim() ? { name: draft.name.trim().slice(0, 40) } : {}),
      enabled: draft.enabled,
      ...(chosenProfile ? { profile: chosenProfile } : {}),
      agentId: draft.agentId,
      scope: draft.scope,
      ...(typeof draft.sourceReply === 'boolean' ? { sourceReply: draft.sourceReply } : {}),
      ...(chatTokens.length > 0 ? { allowedChatIds: [...new Set(chatTokens)].join(', ') } : {}),
      ...(senderTokens.length > 0 ? { allowedSenderIds: [...new Set(senderTokens)].join(', ') } : {}),
    }
    const nextRoutes = draft.id
      ? routes.map(item => (item.id === draft.id ? nextRoute : item))
      : [...routes, nextRoute]
    const ok = await persistRoutes(nextRoutes)
    if (ok) setDraft(null)
  }

  function renderRouteBadge(route: LarkRoute) {
    if (!route.enabled) return <ui.Badge tone="neutral">已暂停</ui.Badge>
    const agent = agentsById.get(route.agentId)
    if (!agent) return <ui.Badge tone="warn">Agent 不存在</ui.Badge>
    if (!agent.available) return <ui.Badge tone="warn">不可用</ui.Badge>
    if (!agent.canTrigger) return <ui.Badge tone="warn">不可触发</ui.Badge>
    if (!inboundEnabled) return <ui.Badge tone="neutral">接收已暂停</ui.Badge>
    const worker = workerByKey.get(route.profile ?? '')
    if (worker) {
      const badge = WORKER_BADGES[worker.state]
      return <ui.Status tone={badge.tone}>{badge.label}</ui.Status>
    }
    const profileInfo = route.profile ? profileByName.get(route.profile) : undefined
    if (profileInfo && profileInfo.botReady === false) return <ui.Status tone="warn">待登录</ui.Status>
    return <ui.Badge tone="neutral">等待同步</ui.Badge>
  }

  function renderRouteEditor() {
    if (!draft) return null
    return (
      <div className="lk-editor" aria-label={draft.id ? '编辑连接' : '连接机器人'}>
        <div className="lk-editor-head">
          <h4 className="lk-editor-title">{draft.id ? '编辑连接' : '连接机器人'}</h4>
        </div>

        <div className="lk-field-group">
          <span className="lk-field-label">飞书 / Lark 账号</span>
          <div className="lk-chips">
            <button
              type="button"
              className="lk-chip"
              data-selected={draft.profile === '' ? 'true' : undefined}
              aria-pressed={draft.profile === ''}
              disabled={preview || saving}
              onClick={() => setDraft(cur => (cur ? { ...cur, profile: '', customProfile: '' } : cur))}
            >
              <span>默认档案</span>
              {status?.cli.brand ? <span className="lk-tag">{formatBrand(status.cli.brand)}</span> : null}
            </button>
            {profiles.map(item => {
              const parts = formatAccountParts(item, item.name, multiProfile)
              return (
                <button
                  key={item.name}
                  type="button"
                  className="lk-chip"
                  title={item.name}
                  aria-pressed={draft.profile === item.name}
                  data-selected={draft.profile === item.name ? 'true' : undefined}
                  disabled={preview || saving}
                  onClick={() => setDraft(cur => (cur ? { ...cur, profile: item.name, customProfile: '' } : cur))}
                >
                  <span className="lk-dot" data-tone={item.botReady ? 'ok' : 'warn'} />
                  <span className="lk-chip-name">{parts.title}</span>
                  {item.brand ? <span className="lk-tag">{formatBrand(item.brand)}</span> : null}
                </button>
              )
            })}
            <button
              type="button"
              className="lk-chip"
              aria-pressed={draft.profile === '__custom__'}
              data-selected={draft.profile === '__custom__' ? 'true' : undefined}
              disabled={preview || saving}
              onClick={() => setDraft(cur => (cur ? { ...cur, profile: '__custom__' } : cur))}
            >
              手动填写…
            </button>
          </div>
          {draft.profile === '__custom__' ? (
            <ui.TextField
              label="自定义 lark-cli 档案名"
              value={draft.customProfile}
              placeholder="例如 bot-ci 或 lark-us"
              disabled={preview || saving}
              onChange={value => setDraft(cur => (cur ? { ...cur, customProfile: value } : cur))}
            />
          ) : null}
        </div>

        <div className="lk-field-group">
          <span className="lk-field-label">目标个人 Agent</span>
          {status && status.agents.length > 0 ? (
            <div className="lk-chips">
              {status.agents.map(agent => {
                const ok = agent.available && agent.canTrigger
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className="lk-chip"
                    aria-pressed={draft.agentId === agent.id}
                    data-selected={draft.agentId === agent.id ? 'true' : undefined}
                    disabled={preview || saving || !ok}
                    onClick={() => setDraft(cur => (cur ? { ...cur, agentId: agent.id } : cur))}
                  >
                    <span className="lk-chip-name">{agent.name}</span>
                    {!ok ? <ui.Badge tone="warn">受限</ui.Badge> : null}
                  </button>
                )
              })}
            </div>
          ) : (
            <span className="lk-step-desc">暂无可用的个人 Agent，请先在侧栏「我的 Agent」创建。</span>
          )}
        </div>

        <div className="lk-fold">
          <button
            type="button"
            className="lk-fold-btn"
            aria-expanded={draftAdvanced}
            onClick={() => setDraftAdvanced(open => !open)}
          >
            <span>接收范围与更多设置</span>
            <span>{draftAdvanced ? '收起' : '展开'}</span>
          </button>
          {draftAdvanced ? (
            <div className="lk-fold-body">
              <div className="lk-field-group">
                <span className="lk-field-label">监听范围</span>
                <ui.Segmented
                  label="消息范围"
                  value={draft.scope}
                  disabled={preview || saving}
                  options={[
                    { value: 'p2p', label: '仅私聊' },
                    { value: 'mentions', label: '私聊与 @' },
                    { value: 'all', label: '全部消息' },
                  ]}
                  onChange={value => setDraft(cur => (cur ? { ...cur, scope: value as ChatScope } : cur))}
                />
              </div>

              {status?.sourceReplySupport && (
                <div className="lk-inline-row">
                  <span>仅接收来信</span>
                  <ui.Switch label="仅接收来信" checked={draft.sourceReply === false} disabled={preview || saving}
                    onChange={checked => setDraft(cur => cur ? { ...cur, sourceReply: !checked } : cur)} />
                </div>
              )}
              <ui.TextField
                label="规则备注（可选）"
                value={draft.name}
                placeholder="例如：研发私聊、CI 告警群"
                maxLength={40}
                disabled={preview || saving}
                onChange={value => setDraft(cur => (cur ? { ...cur, name: value } : cur))}
              />
              <ui.TextField
                label="允许的会话 ID（可选，oc_ 开头）"
                value={draft.allowedChatIds}
                placeholder="留空不限；多个以逗号分隔，用于定向特定群聊"
                disabled={preview || saving}
                onChange={value => setDraft(cur => (cur ? { ...cur, allowedChatIds: value } : cur))}
              />
              <ui.TextField
                label="允许的发送者 ID（可选，ou_ 开头）"
                value={draft.allowedSenderIds}
                placeholder="留空不限；多个以逗号分隔，仅放行指定成员"
                disabled={preview || saving}
                onChange={value => setDraft(cur => (cur ? { ...cur, allowedSenderIds: value } : cur))}
              />
            </div>
          ) : null}
        </div>

        {draftError ? <ui.Notice tone="error">{draftError}</ui.Notice> : null}

        <div className="lk-inline-row">
          <div className="lk-actions">
            <ui.Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(null)}>
              取消
            </ui.Button>
            <ui.Button size="sm" variant="primary" disabled={preview || saving} loading={saving} onClick={() => void saveDraft()}>
              {draft.id ? '保存连接' : '连接机器人'}
            </ui.Button>
          </div>
        </div>
      </div>
    )
  }

  function renderRouteItems() {
    return routes.map(route => {
      const agent = agentsById.get(route.agentId)
      const prof = route.profile ? profileByName.get(route.profile) : undefined
      const parts = formatAccountParts(prof, route.profile, multiProfile)
      const chatCount = route.allowedChatIds ? splitTokens(route.allowedChatIds).length : 0
      const senderCount = route.allowedSenderIds ? splitTokens(route.allowedSenderIds).length : 0
      const brandLabel = formatBrand(prof?.brand ?? (!route.profile ? status?.cli.brand : undefined))
      const blockReason = route.enabled ? agentBlockHint(agent) : undefined
      const worker = workerByKey.get(route.profile ?? '')
      const workerState = worker?.state
      let replyStatus = '仅接收来信'
      if (route.sourceReply) {
        if (!status?.sourceReplySupport) replyStatus = '需更新 Host 才能投递'
        else if (workerState === 'login-required' || (workerState === 'listening' && worker?.replyReady === false)) replyStatus = '需核实机器人身份'
        else if (workerState === 'listening' && worker?.replyReady && route.enabled && !blockReason) replyStatus = status.larkConversationDefaults ? '可直接对话' : '在 Latch 审阅回复'
        else replyStatus = '等待连接'
      }
      return (
        <div key={route.id} className="lk-route" data-disabled={!route.enabled ? 'true' : undefined}>
          <div className="lk-route-top">
            <div className="lk-route-flow">
              <span className="lk-account-name" title={route.profile ?? parts.title}>
                {parts.title}
              </span>
              {parts.sub ? (
                <span className="lk-account-id" title={parts.sub}>
                  {parts.sub}
                </span>
              ) : null}
              {brandLabel ? <span className="lk-tag">{brandLabel}</span> : null}
              <span className="lk-arrow" aria-hidden="true">
                →
              </span>
              <span className="lk-route-agent">{agent?.name ?? route.agentId}</span>
              {route.name ? <span className="lk-tag">{route.name}</span> : null}
              {renderRouteBadge(route)}
            </div>
            <ui.Switch
              label={`启用连接 ${route.name || parts.title}`}
              checked={route.enabled}
              disabled={preview || saving}
              onChange={checked =>
                void persistRoutes(routes.map(item => (item.id === route.id ? { ...item, enabled: checked } : item)))
              }
            />
          </div>

          {blockReason ? <div className="lk-row-warn">{blockReason}</div> : null}

          <div className="lk-route-bottom">
            <div className="lk-route-meta">
              <span>{SCOPE_LABELS[route.scope]}</span>
              <span>{replyStatus}</span>
              {chatCount > 0 ? <span className="lk-tag">限定 {chatCount} 个会话</span> : null}
              {senderCount > 0 ? <span className="lk-tag">限定 {senderCount} 位成员</span> : null}
              {route.scope === 'all' && chatCount === 0 && senderCount === 0 ? (
                <ui.Badge tone="warn">群聊建议设白名单</ui.Badge>
              ) : null}
            </div>
            <div className="lk-route-actions">
              <ui.Button
                size="xs"
                variant="outline"
                disabled={preview || saving || !status?.triggerSupport || !agent?.canTrigger}
                loading={testingId === route.id}
                onClick={() => void sendTest(route)}
              >
                测试
              </ui.Button>
              <ui.Button size="xs" variant="ghost" disabled={preview || saving} onClick={() => openEditRoute(route)}>
                编辑
              </ui.Button>
              <ui.Button
                size="xs"
                variant="ghost"
                disabled={preview || saving}
                onClick={() => void persistRoutes(routes.filter(item => item.id !== route.id))}
              >
                删除
              </ui.Button>
            </div>
          </div>
        </div>
      )
    })
  }

  function renderAccountItems() {
    if (profiles.length === 0) {
      return (
        <div className="lk-row-item">
          <div className="lk-row-main">
            <div className="lk-row-title-line">
              <span className="lk-row-title">默认档案</span>
              {status?.cli.brand ? <span className="lk-tag">{formatBrand(status.cli.brand)}</span> : null}
            </div>
          </div>
          <ui.Status tone={status?.cli.botReady ? 'ok' : 'warn'}>{status?.cli.botReady ? '已就绪' : '待登录'}</ui.Status>
        </div>
      )
    }
    return profiles.map(item => {
      const worker = workerByKey.get(item.name)
      const parts = formatAccountParts(item, item.name, multiProfile)
      const routeCount = routes.filter(r => r.enabled && (r.profile === item.name || (!r.profile && item.active))).length
      const badge = worker ? WORKER_BADGES[worker.state] : accountReadiness(item)
      return (
        <div key={item.name} className="lk-row-item">
          <div className="lk-row-main">
            <div className="lk-row-title-line">
              <span className="lk-account-name" title={item.name}>
                {parts.title}
              </span>
              {parts.sub ? (
                <span className="lk-account-id" title={parts.sub}>
                  {parts.sub}
                </span>
              ) : null}
              {item.brand ? <span className="lk-tag">{formatBrand(item.brand)}</span> : null}
              {item.active && multiProfile ? <span className="lk-tag">默认</span> : null}
            </div>
            {routeCount > 0 ? <span className="lk-row-sub">已绑定 {routeCount} 条启用路由</span> : null}
          </div>
          <ui.Status tone={badge.tone}>{badge.label}</ui.Status>
        </div>
      )
    })
  }

  const connectionLabel = !inboundEnabled ? '已暂停' : status.bridge?.state === 'listening' ? '已连接'
    : status.bridge?.state === 'partial' ? '部分已连接' : routes.length ? '等待连接' : '尚未连接'
  const selectedProfile = readyProfiles[0]
  const selectedAgent = eligibleAgents[0]
  return (
    <div className="lk-root">
      <style>{STYLES}</style>
      {preview && <ui.Notice tone="neutral" title="插件预览">正在展示示例连接。</ui.Notice>}
      <header className="lk-header" aria-label="飞书对话">
        <div className="lk-header-top">
          <div className="lk-title-row">
            <h2 className="lk-title">飞书对话</h2>
            <ui.Status tone={connectionLabel === '已连接' ? 'ok' : 'neutral'}>{connectionLabel}</ui.Status>
          </div>
          <div className="lk-actions">
            {recentTopic && !preview && <ui.Button size="sm" variant="outline" onClick={() => openTopic(recentTopic)}>查看最近对话</ui.Button>}
            <ui.Button size="sm" variant="ghost" loading={busy} onClick={() => void refresh(true)}>刷新</ui.Button>
          </div>
        </div>
      </header>

      {!status.cli.installed ? (
        <section className="lk-section">
          <h3 className="lk-section-title">在运行 Latch 的电脑上安装飞书 CLI</h3>
          <CommandBox command={INSTALL_CMD} ui={ui} />
        </section>
      ) : !readyAccount ? (
        <section className="lk-section">
          <h3 className="lk-section-title">连接飞书机器人</h3>
          {profiles.length > 0 && <div className="lk-well">{renderAccountItems()}</div>}
          <p className="lk-section-desc">新建机器人时，在执行电脑运行下方命令并扫码。已有机器人可以直接登录，完成后点刷新。</p>
          <CommandBox command={QUICK_CREATE_CMD} ui={ui} />
          <ui.Button size="sm" variant="outline" disabled={preview || elsewhere || !hostInfo.canRun}
            onClick={() => runGestureAction(latch.plugin.login({ service: SERVICE }))}>登录已有机器人</ui.Button>
        </section>
      ) : null}

      {(routes.length > 0 || readyAccount) && (
        <section className="lk-section" aria-label="机器人与 Agent">
          <div className="lk-section-head">
            <h3 className="lk-section-title">机器人与 Agent</h3>
            {!draft && routes.length > 0 && <ui.Button size="sm" variant="outline"
              disabled={preview || saving || routes.length >= MAX_ROUTES} onClick={openNewRoute}>添加连接</ui.Button>}
          </div>
          {routes.length > 0 && <div className="lk-well">{renderRouteItems()}</div>}
          {draft ? renderRouteEditor() : routes.length === 0 && (
            eligibleAgents.length === 0
              ? <p className="lk-section-desc">请在「我的 Agent」创建一位能接收外部消息的 Agent。</p>
              : quickConnect && selectedAgent ? (
                <div className="lk-row-item">
                  <div className="lk-row-main">
                    <span className="lk-row-title">{formatAccountParts(selectedProfile, selectedProfile?.name, false).title} → {selectedAgent.name}</span>
                    <span className="lk-row-sub">接收私聊和群里明确 @ 机器人的消息。</span>
                  </div>
                  <ui.Button size="sm" variant="primary" loading={saving} disabled={preview || saving}
                    onClick={() => void persistRoutes([{id: nextRouteId(routes), enabled: true, agentId: selectedAgent.id,
                      ...(selectedProfile ? {profile: selectedProfile.name} : {}), scope: 'mentions',
                      ...(status.sourceReplySupport ? {sourceReply: true} : {})}])}>连接</ui.Button>
                </div>
              ) : <ui.Button size="sm" variant="primary" disabled={preview || saving} onClick={openNewRoute}>选择机器人和 Agent</ui.Button>
          )}
          {routes.length > 0 && <p className="lk-section-desc">{bridgeSummary}</p>}
          {readyAccount && !status.larkConversationDefaults && <p className="lk-step-desc">{status.sourceReplySupport ? '当前连接的回复将在 Latch 中提交审阅。' : '此版本的 Latch 仅支持接收来信。'}</p>}
          {routes.length > 0 && status.conversationDecisions && <p className="lk-step-desc">你在 Latch 里允许后，对方可以在飞书对话里回复数字，回答 Agent 的单选提问。</p>}
          {!inboundEnabled && <ui.Button size="sm" variant="outline" disabled={preview || saving}
            onClick={() => void savePatch({inboundEnabled:true})}>恢复接收</ui.Button>}
        </section>
      )}
      {status.cli.installed && (routes.length > 0 || readyAccount) && (
        <section className="lk-section" aria-label="回复体验与反馈">
          <div className="lk-section-head">
            <h3 className="lk-section-title">回复体验与反馈</h3>
            {status.feedback?.conversationFeedbackSupport ? (
              <ui.Badge tone="ok">实时进度可用</ui.Badge>
            ) : status.feedback ? (
              <ui.Badge tone="neutral">基础模式</ui.Badge>
            ) : null}
          </div>
          <div className="lk-well">
            <div className="lk-row-item">
              <div className="lk-row-main">
                <span className="lk-row-title">消息表情反馈</span>
                <span className="lk-row-sub">
                  收到来信立刻贴 Typing 表情提示正在处理；默认在回复送达后自动替换为 DONE。
                </span>
              </div>
              <ui.Segmented
                label="消息表情反馈"
                value={reactionFeedback}
                disabled={preview || saving}
                options={[
                  { value: 'typing-done', label: 'Typing → DONE' },
                  { value: 'typing-only', label: '仅 Typing' },
                  { value: 'off', label: '关闭' },
                ]}
                onChange={value => void savePatch({ reactionFeedback: value })}
              />
            </div>
            <div className="lk-row-item">
              <div className="lk-row-main">
                <div className="lk-row-title-line">
                  <span className="lk-row-title">直回流式进度卡片</span>
                  <span className="lk-tag">CardKit 2.0</span>
                </div>
                <span className="lk-row-sub">
                  仅对已允许直接回复的对话生效：思考较久或输出正文时实时更新卡片，最终原位定稿，不产生重复消息。
                </span>
              </div>
              <ui.Switch
                label="直回流式进度卡片"
                checked={streamingCards}
                disabled={preview || saving}
                onChange={checked => void savePatch({ streamingCards: checked })}
              />
            </div>
            {status.feedback?.reactionScopeMissing ? (
              <div className="lk-row-pad">
                <span className="lk-row-warn">
                  机器人缺少 im:message.reactions:write_only 权限，表情反馈已自动跳过；在飞书开放平台开通并发布版本后点击刷新即可生效。
                </span>
              </div>
            ) : null}
            {status.feedback?.cardkitScopeMissing ? (
              <div className="lk-row-pad">
                <span className="lk-row-warn">
                  机器人缺少 cardkit:card:write 权限，流式进度卡片已自动回退为普通消息回复；开通并发布版本后点击刷新即可生效。
                </span>
              </div>
            ) : null}
            {status.feedback && !status.feedback.conversationFeedbackSupport ? (
              <div className="lk-row-pad">
                <span className="lk-row-sub">
                  当前 Latch Host 尚未启用实时进度通道，将使用基础 Typing → DONE 反馈；升级 Latch 后自动启用流式进度卡片。
                </span>
              </div>
            ) : null}
          </div>
        </section>
      )}
      {status.cli.installed && <details className="lk-section">
        <summary className="lk-section-title">账号与运行设置</summary>
        {profiles.length > 0 && <div className="lk-well">{renderAccountItems()}</div>}
        <MultiAccountGuide ui={ui} inWell />
        <div className="lk-inline-row">
          <span>接收飞书消息</span>
          <ui.Switch label="接收飞书消息" checked={inboundEnabled} disabled={preview || saving}
            onChange={checked => void savePatch({inboundEnabled:checked})} />
          <div className="lk-actions">
            {serviceBadge && <ui.Status tone={serviceBadge.tone}>{serviceBadge.label}</ui.Status>}
            <ui.Button size="xs" variant="ghost" disabled={preview || !service || elsewhere}
              onClick={() => runGestureAction(latch.plugin.services.restart(SERVICE))}>重启连接</ui.Button>
          </div>
        </div>
      </details>}
      {testNotice && <ui.Notice tone="neutral">{testNotice}</ui.Notice>}
      {error && <ui.Notice tone="error">{error}</ui.Notice>}
    </div>
  )
}

export default defineApp({ page: Settings })
