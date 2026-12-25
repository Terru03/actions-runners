#!/usr/bin/env node
// fleetd — the runner fleet dashboard daemon.
//
// One process, deliberately: collector and server share the snapshot in memory,
// so the live view needs no polling between them, and there is one LaunchAgent
// to reason about at 3am instead of two. Unlike the runner plists, ours sets
// KeepAlive — the whole reason health.sh exists is that theirs do not.
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync, statSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';

import { openDb, setMeta, getMeta, UPSERT_JOB, UPSERT_REPO } from './lib/db.js';
import { reposToPrune, repoIsGone, workflowFilesFor } from './lib/workflow-cache.js';
import { GitHub, isActiveRunStatus, newerRun } from './lib/github.js';
import {
  discoverRunnerDirs,
  launchdJobs,
  runnerProcesses,
  hostVitals,
  dirSizes,
  diagTail,
  diagSummary,
  runnerVersions,
  hostDrainState,
  sh,
} from './lib/local.js';
import { buildBundle, redact } from './lib/bundle.js';
import { buildRunners, deriveDrift, shapeRun, shapeJob, markGitHubDisagreement } from './lib/state.js';
import { deriveGroups } from './lib/groups.js';
import { Backfill } from './lib/backfill.js';
import { RunSettler } from './lib/settle.js';
import { createPrSweep, SWEEP_ACTION, SWEEP_DRY_ACTION } from './lib/pr-sweep.js';
import { RunStatus } from './lib/run-status.js';
import { JobPriority } from './lib/priority.js';
import { createJobClass, admitLaneSettings, admitLaneOf } from './lib/job-class.js';
import { createJobTimeouts } from './lib/job-timeout.js';
import { parseYaml } from './lib/yaml.js';
import { loadByBusy } from './lib/load-table.js';
import { StepRecorder } from './lib/steps.js';
import { speedMeasures } from './lib/speed.js';
import { createLanePinCheck, lanePinAlert } from './lib/lane-pins.js';
import { nightlyReport } from './lib/nightly.js';
import { analytics, repoDetail } from './lib/analytics.js';
import { buildActions, ActionError, ACTION_ARGS } from './lib/actions.js';
import { handleApi, ApiError, API_PREFIX } from './lib/api.js';
import { handleMcp } from './lib/mcp.js';
import { createOAuth, parsePublicUrl } from './lib/oauth.js';
import { createPublicHandler } from './lib/public.js';
import { findOrphans, trimJob } from './lib/orphans.js';
import { waitForChecks, parseGitHubChecks, latestRuns } from './lib/checks.js';
import { loadOrCreateToken, authorize, bearerToken, tokenMatches } from './lib/auth.js';
import {
  initAllowedHosts, refreshNetworkIdentity, reachableUrls, ensureHostAllowed, pairingUrl,
  sameOrigin, isLocalRequest, viewerContext, clientAddress,
} from './lib/remote.js';
import { hasHostToken, hostTokenMatches } from './lib/host-auth.js';
import {
  createPairingCode, exchangeCode, redeemCode, deviceTokenEntry, addToken, refreshGrant,
  listDevices, revokeDevice, PAIRING_CODE_TTL_MS,
} from './lib/devices.js';
import { ALL_SCOPES, scopeForAction, parseScopes } from './lib/scopes.js';
import { issueConfirmation, consumeConfirmation } from './lib/confirm.js';
import { Alerts, loadConfig as loadAlertConfig } from './lib/alerts.js';
import { lintAll, isLintableRepo } from './lib/lint.js';
import { adviseAll } from './lib/concurrency-advisor.js';
import { classifyQueuedRuns, classifyQueueCause, queuedJobLabels, lintFindingForRun } from './lib/queue-cause.js';
import { createSettings, SCHEMA as SETTINGS_SCHEMA, ENV_ONLY } from './lib/settings.js';
import { headroom, busyCount } from './lib/capacity.js';
import { sizeFleet, sizingKey } from './lib/sizing.js';
import { planScaleUp, planScaleDown } from './lib/autoscale.js';
import { compareScenarios } from './lib/simulator.js';
import {
  choosePlacement, mergeHostSnapshots, requiredLabelsFromPlan, STALE_HEARTBEAT_MS,
} from './lib/placement.js';
import {
  buildFleetRunners, buildHostList, anyHostHasCapacity,
} from './lib/fleet.js';
import {
  buildBaseline, forecastDemand, extractSchedules, evaluateGate,
} from './lib/forecast.js';
import { planPrewarm } from './lib/prewarm.js';
import { createAdmission } from './lib/admission.js';
import { ingestTestOutcomes, ingestShippedOutcomes } from './lib/test-results.js';
import { annotateActiveRuns, createBaselineCache } from './lib/long-running.js';
import { createLoopLagWatch } from './lib/loop-lag.js';
import { createDbReadWorker } from './lib/db-read-worker.js';
import { renderPrometheusMetrics } from './lib/metrics.js';
import { classifyAnnotations, classifyCancelled, heldSeconds, HOLD_BLAME_MIN_S, workPassedFromSteps, runFailureClass } from './lib/failures.js';
import { HaCoordinator } from './lib/ha.js';
import { collectHostReport } from './lib/host-report.js';
import { createShmSampler, lowFreeFromEnv } from './lib/shm.js';
import { createXcodeFacts, xcodeLabelDrift, DEFAULT_CHECK_MS as XCODE_CHECK_MS } from './lib/xcode-label.js';
import { createVerdictTracker, computeVerdict, buildGlance, loadFailureFacts, compactRun } from './lib/verdict.js';
import { createEtaBaselines, estimateQueue } from './lib/eta.js';
import { createDiskForecaster } from './lib/disk-forecast.js';
import { checkPosture } from './lib/posture.js';
import { timeline } from './lib/timeline.js';
import { TickGuard, stage } from './lib/tick-guard.js';
import { decideTiers, queueEntries, tiersConfigFromEnv, tiersLaneCaps, primaryRungs, DRAIN_OWNER } from './lib/tiers.js';
import { admissionSettings, admissionBlocker, parseEnvFile } from './lib/admit-gate.js';
import { switchOffImpact, drainsToReassert, reassertArgs, markerStillHeld } from './lib/host-switch.js';
import { handleArtifacts, ARTIFACTS_PREFIX } from './lib/artifacts.js';
import { runBillingGuard, guardDue, guardAccount, statusEntry } from './lib/billing-guard.js';
import { nightCapConfig, nightWindow, decideNightCap, queuedJobs, NIGHT_CAP_OWNER } from './lib/night-cap.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(HERE, 'public');

// Most runners one agent host may report in a heartbeat (and name in one drain).
const MAX_HOST_RUNNERS = 256;

const CONFIG = {
  port: Number(process.env.FLEET_PORT ?? 7878),
  // Loopback by default. The control plane in phase 3 executes shell commands as
  // this user, so the safe default is an SSH tunnel:
  //   ssh -L 7878:localhost:7878 your-runner-host
  host: process.env.FLEET_HOST ?? '127.0.0.1',
  root: process.env.FLEET_ROOT ?? join(os.homedir(), 'actions-runners'),
  db: process.env.FLEET_DB ?? join(HERE, 'fleet.db'),
  databaseUrl: process.env.FLEET_DATABASE_URL
    ?? (process.env.FLEET_DATABASE_URL_FILE && existsSync(process.env.FLEET_DATABASE_URL_FILE)
      ? readFileSync(process.env.FLEET_DATABASE_URL_FILE, 'utf8').trim()
      : ''),
  replicaId: process.env.FLEET_REPLICA_ID
    ?? process.env.FLEET_HOST_ID
    ?? os.hostname().replace(/\.local$/, ''),
  hostName: process.env.FLEET_HOST_NAME ?? os.hostname().replace(/\.local$/, ''),
  fastMs: Number(process.env.FLEET_FAST_MS ?? 15000),
  // Ceiling on a single fast tick. The loop re-arms itself only after the tick
  // resolves, so one await that never settles silently ends collection for the
  // life of the process. Generous enough that a slow-but-working tick is never
  // cut short — the last healthy pass here took 8s — and short enough that a
  // wedged one costs a cycle rather than the afternoon.
  fastDeadlineMs: Number(process.env.FLEET_FAST_DEADLINE_MS ?? 120000),
  // How long a tick past its deadline is still waited for before the loop gives
  // up on it and starts the next, and how many such ticks may be outstanding.
  fastAbandonMs: Number(process.env.FLEET_FAST_ABANDON_MS ?? 240000),
  fastMaxAbandoned: Number(process.env.FLEET_FAST_MAX_ABANDONED ?? 3),
  jobFetchConcurrency: Math.max(1, Number(process.env.FLEET_JOB_FETCH_CONCURRENCY ?? 8)),
  repoFetchConcurrency: Math.max(1, Number(process.env.FLEET_REPO_FETCH_CONCURRENCY ?? 6)),
  // How old the newest completed tick may be before this daemon calls itself
  // unhealthy. watch/fleet-watch.mjs already raises `collector-not-ok` the
  // moment /api/health stops saying ok, so reporting staleness here is the
  // whole watchdog — and its absence is why a 65-minute collection outage was
  // never reported by anything. Comfortably above one deadlined tick, so a slow
  // pass on a loaded host is not mistaken for a stopped one.
  collectorStaleMs: Number(process.env.FLEET_COLLECTOR_STALE_MS ?? 240000),
  idleMs: Number(process.env.FLEET_IDLE_MS ?? 45000),
  // The share of the login's hourly GitHub allowance this daemon keeps to. The
  // allowance is shared with every session, agent and hook on the login; past its
  // share the fast loop slows (lib/github.js cadenceMs). 0 or 1 turns it off.
  githubShare: Number(process.env.FLEET_GITHUB_SHARE ?? 0.5),
  slowMs: Number(process.env.FLEET_SLOW_MS ?? 15 * 60 * 1000),
  backfillMs: Number(process.env.FLEET_BACKFILL_MS ?? 10 * 60 * 1000),
  // Per pass. ~1,100 runs need ~1,100 job calls, so this deliberately takes
  // several passes rather than one greedy sweep that starves the fast loop.
  backfillCalls: Number(process.env.FLEET_BACKFILL_CALLS ?? 350),
  backfillFloor: Number(process.env.FLEET_BACKFILL_FLOOR ?? 1500),
  // Per fast tick: re-fetches of jobs whose run just completed (lib/settle.js).
  settleCalls: Number(process.env.FLEET_SETTLE_CALLS ?? 12),
  tokenFile: process.env.FLEET_TOKEN_FILE ?? join(HERE, '.fleet-token'),
  // Agent token is separate from the browser control token so operators can
  // rotate them independently. Falls back to the control token if unset, for
  // backward compatibility with single-token deployments.
  agentTokenFile: process.env.FLEET_AGENT_TOKEN_FILE ?? join(HERE, '.fleet-agent-token'),
  agentTokensFile: process.env.FLEET_AGENT_TOKENS_FILE ?? join(HERE, '.fleet-agent-tokens.json'),
  // Read-only mode disables the control plane entirely, for a deployment that
  // should only ever look.
  readOnly: process.env.FLEET_READ_ONLY === '1',
  // Stop a drained runner on this host that is running anyway, which is what
  // every drained runner does after a reboot (lib/host-switch.js).
  holdDrains: process.env.FLEET_HOLD_DRAINS !== '0',
  // Capability labels for the coordinator host itself. Placement uses these to
  // determine which jobs this host can serve — Xcode version, OS release, etc.
  // Set FLEET_HOST_LABELS=xcode-16,macos-15 in fleet.env on the coordinator.
  hostLabels: (process.env.FLEET_HOST_LABELS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  alertConfig: process.env.FLEET_ALERT_CONFIG ?? join(HERE, 'alerts.config.json'),
  alertsEnabled: process.env.FLEET_ALERTS !== '0',
  // Where hooks/job-started.sh appends its decisions. Configurable for the same
  // reason FLEET_DB is: the default assumes the dashboard lives inside the fleet
  // root, which is true here but is an assumption rather than a guarantee — and
  // a second daemon run for testing must not ingest into the real database from
  // the real log.
  admissionLog: process.env.FLEET_ADMISSION_LOG ?? join(HERE, 'logs', 'admission.ndjson'),
  // The nightly dispatcher (scripts/nightly-dispatch.sh): its manifest and log.
  nightlyManifest: process.env.FLEET_NIGHTLY_MANIFEST
    ?? join(process.env.FLEET_ROOT ?? join(os.homedir(), 'actions-runners'), 'nightly-dispatch.tsv'),
  nightlyLog: process.env.FLEET_NIGHTLY_LOG ?? join(HERE, 'logs', 'nightly-dispatch.ndjson'),
  // hooks/shm-reap.sh's log of orphaned shared memory it removed (lib/shm.js).
  shmLog: process.env.FLEET_SHM_LOG ?? join(HERE, 'logs', 'shm.ndjson'),
  testOutcomesSpool: process.env.FLEET_TEST_OUTCOMES_SPOOL ?? join(HERE, '..', '.playwright-outcomes.ndjson'),
  // Extra names accepted in the Host header, beyond the ones discovered from
  // this machine. Coordinator URLs are included because an HA replica is
  // addressed by whatever name its peers and agents were configured with.
  allowedHosts: [
    ...(process.env.FLEET_ALLOWED_HOSTS ?? '').split(','),
    ...[process.env.FLEET_COORDINATOR, ...(process.env.FLEET_COORDINATORS ?? '').split(',')]
      .map((u) => { try { return new URL(String(u).trim()).hostname; } catch { return ''; } }),
  ].map((s) => s.trim()).filter(Boolean),
  deviceTokensFile: process.env.FLEET_DEVICE_TOKENS_FILE ?? join(HERE, '.fleet-device-tokens.json'),
  // The internet-facing listener for chat tools (lib/public.js): off unless
  // both are set. It always binds loopback; a tunnel publishes it at publicUrl.
  publicPort: Number(process.env.FLEET_PUBLIC_PORT || 0),
  publicUrl: process.env.FLEET_PUBLIC_URL ?? '',
  oauthClientsFile: process.env.FLEET_OAUTH_CLIENTS_FILE ?? join(HERE, '.fleet-oauth-clients.json'),
  // The hooks' own admission settings, handed to this process by fleetctl.sh so
  // the verdict and the admission alerts judge a hold by the limits actually in
  // force. Unset means an older plist: the Capacity tab's disk floor stands in.
  admitMaxWaitS: Number(process.env.FLEET_ADMIT_MAX_WAIT_S ?? 600),
  admitMinFreeDiskGb: process.env.FLEET_ADMIT_MIN_FREE_DISK_GB
    ? Number(process.env.FLEET_ADMIT_MIN_FREE_DISK_GB) : null,
  // What self-hosted jobs keep instead of uploading to GitHub, served
  // read-only at /artifacts/ (lib/artifacts.js). The runner hooks prune it.
  artifactsRoot: process.env.FLEET_CI_ARTIFACTS || join(os.homedir(), 'ci-artifacts'),
  // Where the daemon's own checks are written for other tools to read: the
  // billing guard's last result, and checks.json in the Homelab Map's
  // product-check shape. Beside the database by default, so a test daemon
  // with its own FLEET_DB never writes into the real one.
  stateDir: process.env.FLEET_STATE_DIR
    || join(dirname(process.env.FLEET_DB ?? join(HERE, 'fleet.db')), 'state'),
};

// Grouping, capacity and autoscaling settings do NOT live in CONFIG. They are
// editable while the daemon runs and are read fresh where they are used, so
// caching them in a frozen object here would be a way to serve a stale value
// for the rest of the process's life. See lib/settings.js.

const log = (...a) => console.log(new Date().toISOString(), ...a);
const warn = (...a) => console.error(new Date().toISOString(), 'WARN', ...a);

const fastGuard = new TickGuard({
  name: 'fast tick',
  deadlineMs: CONFIG.fastDeadlineMs,
  abandonMs: CONFIG.fastAbandonMs,
  maxAbandoned: CONFIG.fastMaxAbandoned,
  warn,
});

// The newest request path, for the loop-lag warning: a block that a request
// handler caused is named by the request that started it.
let lastRequestPath = null;
// The slow loop's current step, for the stall warning: blocks between fast
// ticks named only "last request ..." (forge 2026-12-13) were the slow loop's.
let slowStage = null;
const loopLag = createLoopLagWatch({
  warn,
  context: () => {
    const stageNow = fastGuard.current?.progress?.stage;
    return [
      stageNow ? `fast tick in "${stageNow}"` : null,
      slowStage ? `slow tick in "${slowStage}"` : null,
      lastRequestPath ? `last request ${lastRequestPath}` : null,
    ].filter(Boolean).join('; ') || null;
  },
});

// History aggregates run on a worker thread with its own read-only connection
// (lib/db-read-worker.js): duration baselines for the long-running flag, the
// queue ETA and the alert engine, and the slow loop's sizing history.
const dbReadWorker = createDbReadWorker({ dbPath: CONFIG.db, warn: (m) => warn(m) });
const baselineCache = createBaselineCache({ worker: dbReadWorker, warn: (m) => warn(m) });

// Every job's lane and timeout budget, written where hooks/job-started.sh reads
// them ($FLEET_ROOT/.admission/job-class.tsv, lib/job-table.js), so starting a
// job never waits on this daemon's event loop. Built on the read worker every
// FLEET_ADMIT_CLASS_TABLE_S (300 s; the hook trusts the file for 900).
// FLEET_ADMIT_CLASS_TABLE=off stops it; the hook then asks /api/job-class.
const JOB_TABLE_PATH = join(CONFIG.root, '.admission', 'job-class.tsv');
const JOB_TABLE_MS = Math.max(60, Number(process.env.FLEET_ADMIT_CLASS_TABLE_S) || 300) * 1000;
let jobTableRun = null;
function refreshJobTable() {
  if (process.env.FLEET_ADMIT_CLASS_TABLE === 'off') return Promise.resolve();
  if (jobTableRun) return jobTableRun;
  const started = Date.now();
  jobTableRun = dbReadWorker.run('jobTable', {
    path: JOB_TABLE_PATH,
    shortJobS: admissionSettings({ root: CONFIG.root }).shortJobS,
    now: started,
  })
    .then(({ rows }) => {
      if (!jobTableWritten) log(`job table: ${rows} rows in ${Date.now() - started} ms -> ${JOB_TABLE_PATH}`);
      jobTableWritten = true;
    })
    .catch((err) => warn('job table:', err.message))
    .finally(() => { jobTableRun = null; });
  return jobTableRun;
}
let jobTableWritten = false;

// Lets requests that arrived during a long tick in between its stages, so the
// longest a request waits is the longest single stage, not the whole tick.
const yieldToRequests = () => new Promise((resolve) => setImmediate(resolve));

const ha = new HaCoordinator({
  url: CONFIG.databaseUrl,
  replicaId: CONFIG.replicaId,
  log,
  warn,
});
const db = openDb(CONFIG.db);
const settings = createSettings(db);
const gh = new GitHub({ log });

// The ETag cache outlives a restart (GitHub.exportCache says why). Saved from the
// slow loop and on SIGTERM, read once here. A missing or broken file only means
// the first tick pays full price, as it always did.
const GH_CACHE_FILE = join(CONFIG.stateDir, 'github-etags.json');
try {
  const kept = gh.importCache(JSON.parse(readFileSync(GH_CACHE_FILE, 'utf8')));
  if (kept) log(`github: ${kept} cached responses kept from before the restart`);
} catch { /* first start, or an unreadable file: start cold */ }
// Built a slice at a time, yielding between slices: one JSON.stringify of the
// whole cache held the event loop for as long as it took, and once the cache
// passed 512 MB (forge, 2026-12-10) it threw "Invalid string length" after
// doing so. `sync` is for SIGTERM, where nothing is waiting any more.
async function saveGithubCache({ sync = false } = {}) {
  try {
    const { version, savedAt, windows, entries } = gh.exportCache();
    const parts = [];
    for (let i = 0; i < entries.length; i++) {
      parts.push(JSON.stringify(entries[i]));
      if (!sync && i % 200 === 199) await yieldToRequests();
    }
    const text = `{"version":${JSON.stringify(version)},"savedAt":${JSON.stringify(savedAt)},"windows":${JSON.stringify(windows)},"entries":[${parts.join(',')}]}`;
    mkdirSync(CONFIG.stateDir, { recursive: true });
    const tmp = `${GH_CACHE_FILE}.tmp-${process.pid}`;
    if (sync) writeFileSync(tmp, text);
    else await writeFile(tmp, text);
    renameSync(tmp, GH_CACHE_FILE);
  } catch (err) {
    warn('github cache save:', err.message);
  }
}

// ------------------------------------------------------------ billing guard
// Once a day, from the slow loop: is anything running or kept at GitHub
// (lib/billing-guard.js)? The result is kept in memory, published in the
// snapshot, and written to the state directory so a restart does not ask
// again and the Homelab Map can read it (checks.json).
const BILLING_GUARD_FILE = join(CONFIG.stateDir, 'billing-guard.json');
const CHECKS_FILE = join(CONFIG.stateDir, 'checks.json');
let billingGuardResult = (() => {
  try { return JSON.parse(readFileSync(BILLING_GUARD_FILE, 'utf8')); } catch { return null; }
})();
let billingGuardRunning = false;

function writeStateFile(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

function billingGuardView() {
  const r = billingGuardResult;
  if (!r) return { state: settings.get('billingGuard') ? 'pending' : 'off', summary: null };
  return {
    state: r.state, account: r.account, checkedAt: r.checkedAt, window: r.window, summary: r.summary,
    findings: (r.findings ?? []).slice(0, 25).map(({ kind, repo, sku, amount, unit, detail }) => ({ kind, repo, sku, amount, unit, detail })),
    more: Math.max(0, (r.findings ?? []).length - 25),
  };
}

async function maybeBillingGuard(now = Date.now()) {
  if (!settings.get('billingGuard') || billingGuardRunning || !guardDue(billingGuardResult, now)) return;
  const account = guardAccount(settings.get('billingGuardAccount'), repoRoster);
  if (!account) return;
  billingGuardRunning = true;
  try {
    const result = await runBillingGuard({
      gh,
      account,
      repos: repoRoster,
      now,
      config: {
        exempt: settings.get('billingGuardExempt'),
        storageFloorGbh: settings.get('billingGuardStorageFloorGbh'),
      },
    });
    billingGuardResult = result;
    log(`billing guard: ${result.state} — ${result.summary}`);
    try {
      writeStateFile(BILLING_GUARD_FILE, result);
      let checks = {};
      try { checks = JSON.parse(readFileSync(CHECKS_FILE, 'utf8')) ?? {}; } catch { /* first write */ }
      writeStateFile(CHECKS_FILE, { ...checks, 'billing-guard': statusEntry(result) });
    } catch (err) {
      warn('billing guard state:', err.message);
    }
  } finally {
    billingGuardRunning = false;
  }
}

const backfill = new Backfill({ db, gh, log, warn });
const runSettler = new RunSettler({ db, gh, warn });
const runStatus = new RunStatus({
  fetchRun: (repo, runId) => gh.run(repo, runId),
  knownRepo: (repo) => {
    const want = repo.toLowerCase();
    return (snapshot.repos ?? []).some((r) => r.fullName?.toLowerCase() === want);
  },
});
const servedRepo = (repo) => {
  const want = repo.toLowerCase();
  return (snapshot.repos ?? []).some((r) => r.fullName?.toLowerCase() === want);
};
const jobPriority = new JobPriority({
  fetchRun: (repo, runId) => gh.run(repo, runId),
  fetchLabels: (repo, pr) => gh.issueLabels(repo, pr),
  knownRepo: servedRepo,
});
const CONTROL_TOKEN = CONFIG.readOnly ? null : loadOrCreateToken(CONFIG.tokenFile, log);
// Agent token authenticates remote host agents (heartbeat / results routes).
// A separate token lets operators rotate agent credentials without invalidating
// the browser session, and lets fleet admins share agent tokens across hosts
// without granting them control-plane authority. Falls back to CONTROL_TOKEN
// so existing single-token deployments keep working without any migration step.
const AGENT_TOKEN = CONFIG.readOnly ? null : (() => {
  const envToken = process.env.FLEET_AGENT_TOKEN;
  if (envToken && envToken.length >= 32) {
    log('using FLEET_AGENT_TOKEN from environment for agent routes');
    return envToken;
  }
  if (process.env.FLEET_AGENT_TOKEN_FILE || existsSync(CONFIG.agentTokenFile)) {
    return loadOrCreateToken(CONFIG.agentTokenFile, (msg) => log('[agent-token]', msg));
  }
  // No separate agent token configured — reuse the control token (backward compat).
  return CONTROL_TOKEN;
})();

// Accepts either the master control token or any valid per-device token so
// paired phones can use the control plane without the master token.
function checkDevice(token) {
  // Read-only mode has no control plane: a device paired before the switch must
  // not keep working where the master token no longer exists.
  if (CONFIG.readOnly) return false;
  // The UI's write routes predate scopes and can do anything, so only a
  // token holding every scope gets through them. A scoped token's way in is
  // /api/v1, which checks the scope each action needs; a chat tool's OAuth
  // token is for /mcp.
  const d = deviceTokenEntry(CONFIG.deviceTokensFile, token);
  return Boolean(d) && d.kind !== 'oauth'
    && (d.scopes === null || ALL_SCOPES.every((s) => d.scopes.includes(s)));
}
// Who a request's bearer token belongs to: { principal } (null without a
// token), or { error } for a token that is not ours. A device paired before
// scopes existed holds every scope, as it always has.
function principalFor(req) {
  const given = bearerToken(req);
  if (!given) return { principal: null };
  if (tokenMatches(given, CONTROL_TOKEN)) {
    return { principal: { id: 'master', name: 'master token', kind: 'master', scopes: ALL_SCOPES } };
  }
  const d = CONFIG.readOnly ? null : deviceTokenEntry(CONFIG.deviceTokensFile, given);
  if (d) return { principal: { id: `${d.kind}:${d.key}`, name: d.name, kind: d.kind, scopes: d.scopes ?? ALL_SCOPES } };
  return { error: { status: 403, code: 'bad_token', message: 'bad token', hint: 'It may have been revoked. ./dashboard/fleetctl.sh devices lists the live ones.' } };
}

function authConfig() { return { port: CONFIG.port, host: CONFIG.host }; }
function authorizeRequest(req) { return authorize(req, CONTROL_TOKEN, authConfig(), checkDevice); }

function authorizeHost(req, host) {
  const given = bearerToken(req);
  if (!given) return { ok: false, status: 401, error: 'missing bearer token' };
  if (hasHostToken(CONFIG.agentTokensFile, host)) {
    return hostTokenMatches(CONFIG.agentTokensFile, host, given)
      ? { ok: true }
      : { ok: false, status: 403, error: `bad token for host ${host}` };
  }
  return tokenMatches(given, AGENT_TOKEN)
    ? { ok: true }
    : { ok: false, status: 403, error: 'bad token' };
}
const ACTIONS = buildActions({
  root: CONFIG.root,
  gh,
  getSnapshot: () => snapshot,
  // A function, not a value: an operator lowering the ceiling must affect the
  // very next action, not actions taken after the next restart.
  getLimits: () => settings.limits(),
  getOrphans: () => findOrphans(activeRunJobs, currentGlance().runners),
  onBackground: (result) => {
    logCallerAction.run(Date.now(), 'run.recoverOrphan (re-run)', null, result.command ?? null, null,
      result.ok ? 1 : 0, (result.output ?? '').slice(0, 4000), 'fleetd');
    (result.ok ? log : warn)(`orphan recovery: ${result.command}: ${result.output}`);
  },
});
// Lane pins that rotted (lib/lane-pins.js): checked once a week from the slot log.
const lanePins = createLanePinCheck({ db, warn });

const nightly = (now = Date.now()) => nightlyReport({
  manifestPath: CONFIG.nightlyManifest, logPath: CONFIG.nightlyLog, db, now,
});

function periodicAlerts(now = Date.now()) {
  const out = [];
  try {
    out.push(...nightly(now).alerts);
  } catch (err) {
    warn('nightly dispatch report:', err.message);
  }
  try {
    const pins = lanePinAlert(lanePins.current(now));
    if (pins) out.push(pins);
  } catch (err) {
    warn('lane pins:', err.message);
  }
  if (tiersCheckAlert && now - tiersCheckAlert.at < TIERS_CHECK_ALERT_MS) out.push(tiersCheckAlert.finding);
  return out;
}

const alerts = CONFIG.alertsEnabled
  ? new Alerts({
    db,
    config: { admissionMaxWaitS: CONFIG.admitMaxWaitS, ...loadAlertConfig(CONFIG.alertConfig, log) },
    log,
    warn,
    durationBaselines: (opts) => baselineCache.get(opts),
  })
  : null;
// Notifications can take longer than the fast cadence. Chain evaluations so two
// snapshots never reconcile the same in-memory open-alert map concurrently.
let alertRun = Promise.resolve();
// Decisions made by hooks/job-started.sh, read from the NDJSON those hooks
// append to. This process never makes an admission decision itself — a job's
// ability to start must not depend on the dashboard being alive.
const admission = createAdmission({ db, logPath: CONFIG.admissionLog, warn, hostId: CONFIG.replicaId });
// Admission lanes ask a job's class here (hooks/common.sh admit_classify). The
// threshold is the hook's own FLEET_ADMIT_SHORT_JOB_S, sent with the request;
// this host's fleet.env stands in for a hook that does not send it.
const jobClass = createJobClass({
  db,
  shortJobS: () => admissionSettings({ root: CONFIG.root }).shortJobS,
});
// ...and the job's own timeout-minutes, from the cached workflow files, so the
// hook can stop holding a job before the hold costs it its timeout
// (hooks/common.sh admit_budget_init). `stmt` is read at call time.
const jobTimeouts = createJobTimeouts({ files: () => stmt.workflowFiles.all(), parseYaml });
const sampleShm = createShmSampler({ logPath: CONFIG.shmLog, lowFree: lowFreeFromEnv() });
// This host's Xcode, read once a day; agents report theirs in the heartbeat.
// Compared with every runner's xcode-* labels below (lib/xcode-label.js).
const sampleXcode = createXcodeFacts({
  root: CONFIG.root,
  script: join(HERE, '..', 'scripts', 'xcode-label.sh'),
  everyMs: Number(process.env.FLEET_XCODE_CHECK_HOURS ?? 24) * 3_600_000 || XCODE_CHECK_MS,
  onError: (err) => warn('xcode facts:', err.message),
});
let localXcode = null;
// host_samples rows from before host_id existed are this host's own vitals.
try {
  db.prepare('UPDATE host_samples SET host_id = ? WHERE host_id IS NULL').run(CONFIG.replicaId);
} catch (err) {
  warn('host_samples host stamp:', err.message);
}
const logAction = db.prepare(
  'INSERT INTO action_log (ts, action, args, command, exit_code, ok, output) VALUES (?,?,?,?,?,?,?)'
);
const logCallerAction = db.prepare(
  'INSERT INTO action_log (ts, action, args, command, exit_code, ok, output, caller) VALUES (?,?,?,?,?,?,?,?)'
);

// Queued pull_request runs whose PR already merged or closed (lib/pr-sweep.js).
// Runs on the fast loop's own run list, at most every five minutes; off and dry
// run by default. Each cancel, and each run a dry run would cancel, is one
// action_log row, which /api/timeline reads back as `sweeps`.
const prSweep = createPrSweep({
  gh,
  config: () => ({
    enabled: settings.get('sweepClosedPr'),
    // A read-only daemon never mutates: it can still say what it would do.
    dryRun: CONFIG.readOnly || settings.get('sweepClosedPrDryRun'),
    repos: settings.get('sweepClosedPrRepos'),
  }),
  record: (item) => logCallerAction.run(
    Date.now(),
    item.dryRun ? SWEEP_DRY_ACTION : SWEEP_ACTION,
    JSON.stringify({ repo: item.repo, runId: item.runId, pr: item.pr, merged: item.merged,
      workflow: item.workflow, branch: item.branch, queuedSince: item.queuedSince }),
    `POST repos/${item.repo}/actions/runs/${item.runId}/cancel`,
    null,
    item.ok ? 1 : 0,
    `${item.outcome}: ${item.reason}`.slice(0, 4000),
    'fleetd',
  ),
  log,
  warn,
});

// Read fresh on every rebuild rather than captured once, so changing a grouping
// setting regroups the fleet on the next tick instead of on the next restart.
const groupOpts = () => ({
  min: settings.get('groupMin'),
  ignore: settings.get('groupIgnore'),
  pinned: settings.get('projects'),
  enabled: settings.get('groupsEnabled'),
});

// Declared before the first snapshot because that snapshot publishes the group
// order. Empty until refreshGroups() runs on the first tick, which is correct:
// with no repos known yet there are no groups to claim.
let groups = deriveGroups([], groupOpts());

let snapshot = {
  ts: 0,
  starting: true,
  host: null,
  runners: [],
  elsewhere: [],
  active: [],
  recent: [],
  repos: [],
  drift: [],
  projects: groups.order,
  capacity: { ok: false, busy: 0, ceiling: 0, reasons: ['still starting'] },
  sizing: [],
  scaleEffect: [],
  api: {},
  collector: { lastFast: null, lastSlow: null, lastError: null, fastMs: CONFIG.fastMs },
};

const clients = new Set();
// Subscribers to the compact view. Kept apart so a phone on a tailnet is not
// sent 130 KB every tick to draw a menu bar.
const glanceClients = new Set();

function publish() {
  const payload = `data: ${JSON.stringify(snapshot)}\n\n`;
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
    }
  }
  if (!glanceClients.size) return;
  const glancePayload = `data: ${JSON.stringify(currentGlance())}\n\n`;
  for (const res of glanceClients) {
    try {
      res.write(glancePayload);
    } catch {
      glanceClients.delete(res);
    }
  }
}

// The verdict remembers one thing between ticks — when each runner went
// offline — so it lives for the life of the process.
const verdictTracker = createVerdictTracker();
const etaBaselines = createEtaBaselines(db, { cache: baselineCache });
const diskForecaster = createDiskForecaster(db);
let postureCache = null;
// When each GitHub-only runner (lib/fleet.js `unattributed`) was last listed
// online, for posture's stale-registration item. In memory: a restart forgets
// it and the item then says "not online since <start>".
const ghOnlyLastOnline = new Map();
const FLEETD_STARTED = Date.now();

// What the lint needs to know about each repo: archived ones are skipped (GitHub
// will not run them), and public ones do not bill for hosted macOS. Read from the
// roster table, which the slow loop keeps current, archived repos included.
function lintRepoFacts() {
  const facts = new Map();
  try {
    for (const r of db.prepare('SELECT full_name, archived, private FROM repos').all()) {
      facts.set(r.full_name, {
        archived: Boolean(r.archived),
        private: r.private == null ? null : Boolean(r.private),
      });
    }
  } catch { /* a fresh database: lint everything, treat everything as private */ }
  return facts;
}

function lintFindings() {
  const runnersByRepo = new Map();
  const addRunner = (repo, labels) => {
    if (!runnersByRepo.has(repo)) runnersByRepo.set(repo, []);
    runnersByRepo.get(repo).push({ labels: (labels ?? []).map((l) => String(l).toLowerCase()) });
  };
  for (const r of snapshot.runners ?? []) if (r.registered) addRunner(r.repo, r.labels);
  for (const e of snapshot.elsewhere ?? []) addRunner(e.repo, e.labels);
  return lintAll({ files: stmt.workflowFiles.all(), runnersByRepo, repos: lintRepoFacts() });
}

// Standing risks, on the slow loop: every probe is a read, none is free.
async function refreshPosture() {
  try {
    postureCache = await checkPosture({
      sh, root: CONFIG.root, snapshot, lint: (() => { try { return lintFindings(); } catch { return []; } })(),
      labelPrefix: process.env.FLEET_LABEL_PREFIX ?? 'com.runner-fleet',
    });
  } catch (err) {
    warn('posture:', err.message);
  }
}
let lastVerdict = null;

// ---- standby tiers (lib/tiers.js) ------------------------------------------
// Read once: fleet.env reaches this process through the plist, so a change
// needs `fleetctl.sh install` anyway.
const TIERS = tiersConfigFromEnv(process.env, { localHostId: CONFIG.replicaId });
let tiersState = null;
let tiersSignature = '';
let tiersLocalChain = Promise.resolve();
const tiersHistory = [];
// The hook's admissions per repo and lane over two weeks (lightRepoShare), read
// every ten minutes: a GROUP BY over the admission table, not every tick.
let tiersRepoLanes = { at: 0, value: null };
// The controller's self-checks (decision.violations, decision.healed): the last
// one logged, and the alert row they keep open for TIERS_CHECK_ALERT_MS.
let tiersCheckSignature = '';
let tiersCheckAlert = null;
const TIERS_CHECK_ALERT_MS = 30 * 60_000;
let lastFacts = null;

// ---- the night cap (lib/night-cap.js) -----------------------------------------
// Its settings are reread from fleet.env on every tick, so FLEET_NIGHT_CAP_MODE=off
// there takes effect within a tick, with no restart.
let nightCapState = null;
// How many runners GitHub listed offline that the host showed alive, last tick.
let lastDisagreeing = 0;
let nightCapSignature = '';
const nightCapHistory = [];
// The standby tiers' night rule (lib/tiers.js "THE NIGHT RULE"): the night
// cap's window and maximum applied to the standby hosts, under its own switch
// FLEET_TIERS_NIGHT_MODE, also reread from fleet.env on every tick.
let tiersNightSignature = '';

function diskFloorGb() {
  return CONFIG.admitMinFreeDiskGb ?? settings.limits().minFreeDiskGb ?? null;
}

function currentGlance(now = Date.now()) {
  const result = lastVerdict ?? computeVerdict(snapshot, {}, { now, floorGb: diskFloorGb() });
  return buildGlance(snapshot, result, {
    now,
    staleMs: CONFIG.collectorStaleMs,
    floorGb: diskFloorGb(),
    localHostId: LOCAL_HOST_ID,
    failures: lastFacts?.recentFailures ?? [],
    posture: postureCache,
  });
}

// Every active run's jobs with their steps, as the last fast tick fetched
// them. The snapshot keeps shaped jobs without steps; orphan detection needs
// the steps, and keeping them here costs no extra GitHub call.
let activeRunJobs = [];

// GitHub's own answer for a wait's target (lib/checks.js `gc`): the head
// commit, every workflow run for it with the jobs of each completed run, and
// the other checks and statuses. Every wait asks before it ends green, and a
// stale or empty fleet view asks more often. Shared for 10 s, so ten agents
// waiting on one PR cost GitHub what one does; the answer keeps its own
// fetchedAt, so a shared copy never looks quieter than it was.
const githubChecksCache = new Map();
const refPath = (ref) => ref.split('/').map(encodeURIComponent).join('/');

// The head as of now. A PR's head.sha catches up with a push a moment after
// the branch moves, so an open PR's branch ref is asked as well, and wins.
async function githubHeadFor(target) {
  const { repo } = target;
  if (target.sha) {
    if (/^[0-9a-f]{40}$/i.test(target.sha)) return target.sha;
    return (await gh.get(`repos/${repo}/commits/${encodeURIComponent(target.sha)}`)).data?.sha ?? null;
  }
  if (target.branch) {
    return (await gh.get(`repos/${repo}/git/ref/heads/${refPath(target.branch)}`)).data?.object?.sha ?? null;
  }
  if (target.pr == null) return null;
  const pr = (await gh.get(`repos/${repo}/pulls/${target.pr}`)).data;
  let head = pr?.head?.sha ?? null;
  const from = pr?.head?.repo?.full_name;
  if (pr?.state === 'open' && from && pr.head.ref) {
    const moved = await gh.get(`repos/${from}/git/ref/heads/${refPath(pr.head.ref)}`).catch(() => null);
    head = moved?.data?.object?.sha ?? head;
  }
  return head;
}

async function githubChecksFor(target) {
  const key = `${target.repo}|${target.pr ?? ''}|${target.sha ?? ''}|${target.branch ?? ''}`;
  const hit = githubChecksCache.get(key);
  if (hit && Date.now() - hit.at < 10_000) return hit.value;
  const fetchedAt = Date.now();
  const head = await githubHeadFor(target);
  if (!head) return null;
  const { repo } = target;
  const [checkRuns, status, runs] = await Promise.all([
    gh.get(`repos/${repo}/commits/${head}/check-runs?per_page=100`),
    gh.get(`repos/${repo}/commits/${head}/status`),
    gh.get(`repos/${repo}/actions/runs?head_sha=${head}&per_page=100`),
  ]);
  const workflowRuns = runs.data?.workflow_runs ?? [];
  // Jobs only for runs that completed (a running run is pending whatever its
  // jobs say), and only for the newest run of each workflow.
  const jobs = new Map();
  const done = latestRuns(workflowRuns.map((r) => ({ id: r.id, workflowId: r.workflow_id, workflow: r.name, status: r.status })))
    .filter((r) => r.status === 'completed');
  await Promise.all(done.map(async (r) => {
    const all = [];
    for (let page = 1; page <= 5; page++) {
      const { data } = await gh.get(`repos/${repo}/actions/runs/${r.id}/jobs?filter=latest&per_page=100&page=${page}`);
      all.push(...(data?.jobs ?? []));
      if (all.length >= (data?.total_count ?? 0) || !(data?.jobs ?? []).length) break;
    }
    jobs.set(r.id, all);
  }));
  const value = parseGitHubChecks(head, checkRuns.data, status.data, { runs: workflowRuns, jobs, fetchedAt });
  if (githubChecksCache.size > 200) githubChecksCache.clear();
  githubChecksCache.set(key, { at: fetchedAt, value });
  return value;
}

// A red run's class for a wait's answer (lib/checks.js holdAnswer): its
// latest attempt's red jobs put through runFailureClass. `pending` while a
// job the hook held for two minutes or more was cancelled and is not
// classified yet: the fast tick asks GitHub for its annotation shortly.
const redJobsOfRun = () => db.prepare(`
  SELECT j.failure_class AS cls, j.conclusion, j.started_at AS startedAt, j.completed_at AS completedAt,
         j.runner_name AS runner, j.hold_s AS heldS, j.work_passed AS workPassed
  FROM jobs j
  WHERE j.run_id = ? AND j.conclusion IN ('failure', 'timed_out', 'cancelled') AND j.completed_at >= ?`);
function runFailure(repo, runId, sinceMs) {
  let rows;
  try {
    rows = redJobsOfRun().all(runId, new Date(sinceMs || 0).toISOString());
  } catch {
    return null;
  }
  const red = rows
    .filter((r) => r.conclusion !== 'cancelled' || r.cls === 'admission-hold')
    .map((r) => ({ ...r, workPassed: r.workPassed == null ? null : Boolean(r.workPassed) }));
  let pending = false;
  const unclassified = rows.filter((r) => r.conclusion === 'cancelled' && r.cls == null);
  if (unclassified.length) {
    try {
      const events = db.prepare('SELECT ts, event, runner, waited_s FROM admission_events WHERE run_id = ?').all(String(runId));
      pending = unclassified.some((j) => heldSeconds(events, { runner_name: j.runner, started_at: j.startedAt, completed_at: j.completedAt }) >= HOLD_BLAME_MIN_S);
    } catch { /* pre-migration db */ }
  }
  const c = runFailureClass(red);
  return c ? { ...c, pending } : (pending ? { cls: null, heldS: null, workPassed: null, pending } : null);
}

const CHECKS_SOURCE = {
  glance: () => currentGlance(),
  orphans: (glance) => findOrphans(activeRunJobs, glance.runners),
  prChecks: githubChecksFor,
  run: async (repo, id) => compactRun(shapeRun(repo, await gh.run(repo, id)), Date.now()),
  runFailure,
};

function actionInfo(id) {
  if (!Object.prototype.hasOwnProperty.call(ACTIONS, id)) return null;
  const a = ACTIONS[id];
  return {
    id, label: a.label, danger: a.danger, confirm: a.confirm ?? null,
    scope: scopeForAction(id), args: ACTION_ARGS[id] ?? [],
  };
}

// An action's refusal (unknown runner, busy runner, no headroom) is the
// caller's to read, in the API's error shape.
function asApiError(err) {
  if (err instanceof ActionError) {
    return new ApiError(err.status, err.status === 404 ? 'not_found' : err.status === 409 ? 'refused' : 'invalid_args', err.message);
  }
  return err;
}

const API_CONTEXT = {
  glance: () => currentGlance(),
  billingGuard: () => billingGuardResult ?? billingGuardView(),
  orphans: (glance) => findOrphans(activeRunJobs, glance.runners),
  waitForChecks: (target, opts) => waitForChecks(target, CHECKS_SOURCE, opts),
  readOnly: () => CONFIG.readOnly,
  actions: () => ({
    readOnly: CONFIG.readOnly,
    items: Object.keys(ACTIONS).map(actionInfo),
  }),
  actionInfo,
  previewAction: async (id, args) => {
    try {
      return ACTIONS[id].summary?.(args) ?? id;
    } catch (err) {
      throw asApiError(err);
    }
  },
  runAction: async (id, args, principal) => {
    try {
      return await runAction(id, args, principal.name);
    } catch (err) {
      throw asApiError(err);
    }
  },
  confirmations: { issue: issueConfirmation, consume: consumeConfirmation },
  issueToken: ({ name, scopes }) => addToken(CONFIG.deviceTokensFile, { name, scopes, kind: 'token' }),
};

// ---------------------------------------------------------------- persistence

const stepRecorder = new StepRecorder(db);

const stmt = {
  upsertRun: db.prepare(`
    INSERT INTO runs (id, repo, workflow_id, workflow_name, run_number, event, status,
                      conclusion, head_branch, head_sha, created_at, run_started_at,
                      updated_at, html_url, duration_ms, seen_at,
                      run_attempt, display_title, workflow_path, pr_number, actor, head_commit_msg)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      status=excluded.status, conclusion=excluded.conclusion,
      updated_at=excluded.updated_at, duration_ms=excluded.duration_ms,
      seen_at=excluded.seen_at,
      run_attempt=COALESCE(excluded.run_attempt, runs.run_attempt),
      display_title=COALESCE(excluded.display_title, runs.display_title),
      workflow_path=COALESCE(excluded.workflow_path, runs.workflow_path),
      pr_number=COALESCE(excluded.pr_number, runs.pr_number),
      actor=COALESCE(excluded.actor, runs.actor),
      head_commit_msg=COALESCE(excluded.head_commit_msg, runs.head_commit_msg)`),
  upsertJob: db.prepare(UPSERT_JOB),
  upsertRunner: db.prepare(`
    INSERT INTO runner_state (name, repo, dir, labels, gh_id, gh_status, gh_busy,
                              launchd_label, launchd_state, pid, rss_kb, work_kb, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(name) DO UPDATE SET
      repo=excluded.repo, dir=excluded.dir, labels=excluded.labels, gh_id=excluded.gh_id,
      gh_status=excluded.gh_status, gh_busy=excluded.gh_busy,
      launchd_label=excluded.launchd_label, launchd_state=excluded.launchd_state,
      pid=excluded.pid, rss_kb=excluded.rss_kb,
      work_kb=COALESCE(excluded.work_kb, runner_state.work_kb),
      updated_at=excluded.updated_at`),
  insertEvent: db.prepare('INSERT INTO runner_events (ts, name, repo, kind, detail) VALUES (?,?,?,?,?)'),
  insertSample: db.prepare(`
    INSERT INTO host_samples (ts, load1, mem_used_mb, mem_total_mb, swap_used_mb,
                              swap_total_mb, disk_free_gb, disk_total_gb, listeners, busy_runners,
                              mem_free_pct, pressure, swapins_per_sec, swapouts_per_sec,
                              mem_compressed_mb, host_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(ts) DO NOTHING`),
  upsertWorkflowFile: db.prepare(`
    INSERT INTO workflow_files (repo, path, ref, name, sha, content, fetched_at, is_default)
    VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(repo, path, ref) DO UPDATE SET
      name=excluded.name, sha=excluded.sha, content=excluded.content,
      fetched_at=excluded.fetched_at, is_default=excluded.is_default`),
  deleteWorkflowFile: db.prepare(
    'DELETE FROM workflow_files WHERE repo = ? AND path = ? AND ref = ?'
  ),
  workflowFilesOf: db.prepare(
    'SELECT path, ref, sha, content FROM workflow_files WHERE repo = ?'
  ),
  workflowFiles: db.prepare(
    'SELECT repo, path, ref, name, content, is_default FROM workflow_files'
  ),

  // Queue-cause transitions. lastQueueEvent is what makes this a transition log
  // rather than a sample: a row is written only when the newest row for a run
  // carries a different cause.
  lastQueueEvent: db.prepare(
    'SELECT id, cause, resolved_at FROM queue_events WHERE run_id = ? ORDER BY ts DESC LIMIT 1'
  ),
  insertQueueEvent: db.prepare(`
    INSERT INTO queue_events (ts, run_id, repo, cause, confidence, evidence, recommended)
    VALUES (?,?,?,?,?,?,?)`),
  resolveQueueEvent: db.prepare('UPDATE queue_events SET resolved_at = ? WHERE id = ?'),

  // Host federation. hosts is the roster, host_heartbeats the history — the
  // roster answers "what is in this fleet" without scanning a table that grows
  // by one row per host every 30 seconds.
  upsertHost: db.prepare(`
    INSERT INTO hosts (host_id, hostname, platform, fleet_root, first_seen, last_seen,
                       agent_version, reachable, labels, last_payload)
    VALUES (?,?,?,?,?,?,?,1,?,?)
    ON CONFLICT(host_id) DO UPDATE SET
      hostname=excluded.hostname, platform=excluded.platform, fleet_root=excluded.fleet_root,
      last_seen=excluded.last_seen, agent_version=excluded.agent_version, reachable=1,
      labels=excluded.labels, last_payload=excluded.last_payload`),
  // Scalars only. The full report lives on the hosts row; this is the time series,
  // and it grows by one row per host every 30 seconds.
  insertHeartbeat: db.prepare(`
    INSERT INTO host_heartbeats (host_id, ts, load1, mem_free_pct, disk_free_gb,
                                 runner_count, busy_count)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(host_id, ts) DO NOTHING`),
  // Only commands that have not been picked up. Without the status guard a host
  // that was slow to answer would receive the same command on every beat, which
  // for runner.duplicate means another runner each time.
  pendingCommands: db.prepare(
    "SELECT id, action, args, idempotency_key FROM host_commands "
    + "WHERE host_id = ? AND status = 'pending' AND attempts < 3 "
    + 'ORDER BY id LIMIT 8'
  ),
  markCommandSent: db.prepare(
    "UPDATE host_commands SET status = 'sent', started_at = ?, attempts = attempts + 1 "
    + "WHERE id = ? AND status = 'pending' AND attempts < 3"
  ),
  releaseCommandClaim: db.prepare(
    "UPDATE host_commands SET status = 'pending', started_at = NULL, "
    + "attempts = MAX(attempts - 1, 0) WHERE id = ? AND status = 'sent'"
  ),
  completeCommand: db.prepare(`
    UPDATE host_commands SET completed_at = ?, status = ?, result = ?
    WHERE id = ? AND status = 'sent'`),
  commandById: db.prepare(
    'SELECT id, host_id, action, args, status FROM host_commands WHERE id = ?'
  ),
  queueCommand: db.prepare(`
    INSERT INTO host_commands (host_id, ts, action, args, status, idempotency_key)
    VALUES (?,?,?,?,'pending',?)
    ON CONFLICT(idempotency_key) DO UPDATE
      SET idempotency_key=excluded.idempotency_key
    RETURNING id`),
  insertPlacement: db.prepare(`
    INSERT INTO placement_decisions (ts, repo, host_id, action, reason, dry_run)
    VALUES (?,?,?,?,?,?)`),
  recentPlacements: db.prepare(
    'SELECT ts, repo, host_id, action, reason, dry_run FROM placement_decisions '
    + 'ORDER BY ts DESC LIMIT 50'
  ),

  // Drain state and runner version, written alongside the main upsert rather
  // than folded into it so that adding these columns did not change the shape of
  // a statement every tick depends on.
  updateRunnerDrain: db.prepare(
    'UPDATE runner_state SET drain_state = ?, runner_version = ?, version_seen_at = ? WHERE name = ?'
  ),
  queueEventsFor: db.prepare(
    'SELECT ts, cause, confidence, evidence, recommended, resolved_at FROM queue_events '
    + 'WHERE run_id = ? ORDER BY ts DESC LIMIT 20'
  ),
  pushedRefs: db.prepare(`
    SELECT head_branch, COUNT(*) AS n FROM runs
    WHERE repo = ? AND event = 'push' AND run_started_at >= ?
    GROUP BY head_branch HAVING n >= 2
    ORDER BY n DESC`),
  defaultBranchOf: db.prepare('SELECT default_branch FROM repos WHERE full_name = ?'),
  upsertRepo: db.prepare(UPSERT_REPO),
};

const b = (v) => (v ? 1 : 0);
// SQLite rejects NaN and undefined but accepts NULL. An agent that could not read
// its own load average should record a missing value, not fail the heartbeat.
const num = (v) => (Number.isFinite(v) ? v : null);

async function mapWithConcurrency(items, limit, worker) {
  const queue = [...items];
  const count = Math.min(Math.max(1, limit), queue.length);
  await Promise.all(Array.from({ length: count }, async () => {
    while (queue.length) {
      const item = queue.shift();
      await worker(item);
    }
  }));
}

function persistRun(run) {
  stmt.upsertRun.run(run.id, run.repo, run.workflowId ?? null, run.workflowName ?? null,
    run.runNumber ?? null, run.event ?? null, run.status ?? null, run.conclusion ?? null,
    run.branch ?? null, run.sha ?? null, run.createdAt ?? null, run.startedAt ?? null,
    run.updatedAt ?? null, run.url ?? null, run.durationMs ?? null, Date.now(),
    run.runAttempt ?? null, run.displayTitle ?? null, run.workflowPath ?? null,
    run.prNumber ?? null, run.actor ?? null, run.headCommitMsg ?? null);
}

// Runs fn (synchronous writes only: no await inside) in one transaction, or
// as it is when one is already open, so a nested caller cannot break it.
function persistInOneTransaction(fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

// `steps` is the job's step list as GitHub sent it, where the caller has it:
// its setup steps are kept so a job's admission wait can be told from its work
// (lib/steps.js). Costs no call: every job list already carries them.
function persistJob(job, steps = null) {
  if (steps) {
    try { stepRecorder.record(job.id, steps); } catch (err) { warn('steps:', err.message); }
  }
  stmt.upsertJob.run(job.id, job.runId, job.repo, job.name ?? null, job.status ?? null,
    job.conclusion ?? null, job.createdAt ?? null, job.startedAt ?? null, job.completedAt ?? null,
    job.runnerName, job.runnerId, JSON.stringify(job.labels ?? []), job.queuedMs, job.durationMs,
    job.url ?? null, Date.now());
}

// Transitions only. A row per 15s tick would be 5760 rows per runner per day to
// answer a question nobody asks; a row per change answers "when did this break".
const lastRunnerState = new Map();
const lastDrainState = new Map();
const lastVersionState = new Map();

// Remote hosts, keyed by name. In memory as well as in the database because the
// Hosts view is read on every render and a heartbeat table grows by one row per
// host every 30 seconds — reconstructing the current picture from it each time
// would mean scanning history to answer a question about the present.
//
// Rebuilt from the newest heartbeat per host at startup, so a coordinator
// restart does not blank the fleet.
const hostState = new Map();
const LOCAL_HOST_ID = CONFIG.replicaId;
// A record under this machine's own id is the coordinator reporting itself
// through the agent path; the live local entry always supersedes it, and once
// it ages out it reads as a second host that has gone down.
const remoteHosts = () => [...hostState.values()].filter((h) => h.id !== LOCAL_HOST_ID);

// The hosts the daily Xcode label check reads (lib/xcode-label.js): this one
// and every agent host, each with the runners it reported itself and the
// labels GitHub lists for those exact names.
function xcodeHosts(localRunners, elsewhere) {
  const ghLabels = new Map((elsewhere ?? []).map((r) => [r.name, r.labels ?? []]));
  const hosts = [{
    name: CONFIG.hostName ?? 'this host',
    labels: CONFIG.hostLabels,
    xcode: localXcode,
    runners: (localRunners ?? []).filter((r) => r.registered)
      .map((r) => ({ name: r.name, dirName: r.dirName, labels: r.labels ?? [] })),
  }];
  for (const h of remoteHosts()) {
    hosts.push({
      name: h.name ?? h.id,
      labels: h.labels ?? [],
      xcode: h.xcode ?? null,
      runners: (h.runners ?? []).filter((r) => ghLabels.has(r.name))
        .map((r) => ({ name: r.name, dirName: r.dirName, labels: ghLabels.get(r.name) })),
    });
  }
  return hosts;
}

const REMOTE_ACTIONS = new Set([
  'runner.duplicate',
  'runner.drain',
  'runner.resume',
  'runner.restart',
  'runner.deregisterPreview',
  'runner.deregister',
  'fleet.health',
  'fleet.healthRepair',
  'host.drain',
  'host.resume',
  'host.off',
  'host.on',
]);

function remoteTargetFor(action, args) {
  if (!REMOTE_ACTIONS.has(action)) return null;

  if (action.startsWith('runner.')) {
    const runners = snapshot.fleetRunners?.length
      ? snapshot.fleetRunners
      : buildFleetRunners(snapshot.runners ?? [], snapshot.elsewhere ?? [], hostState);
    const runner = runners.find((r) => r.name === args.name);
    if (!runner) throw new ActionError(`unknown runner: ${args.name}`, 404);
    if (!runner.hostId || runner.hostId === LOCAL_HOST_ID) return null;
    return { hostId: runner.hostId, repo: runner.repo, runner };
  }

  const hostId = String(args.hostId ?? '');
  if (!hostId || hostId === LOCAL_HOST_ID) return null;
  return { hostId, repo: null };
}

// Every way of running an action ends here (the UI's /api/action and
// /api/v1/actions/{id}), so each is sent to the right host, logged with who
// ran it, and followed by a refresh.
async function runAction(id, args, caller) {
  const def = ACTIONS[id];
  const started = Date.now();
  log(`action ${id} ${JSON.stringify(args)}${caller ? ` by ${caller}` : ''}`);
  try {
    const remote = await queueRemoteAction(id, args);
    const result = remote ?? await def.exec(args);
    // The action decides what counts as success — see okCodes in actions.js.
    const ok = result.ok ?? result.code === 0;
    logCallerAction.run(started, id, JSON.stringify(args), result.command ?? null,
      result.code ?? null, ok ? 1 : 0, (result.output ?? '').slice(0, 20000), caller);
    // Local actions change launchd state; refresh so the UI does not show a
    // runner as dead for another 15 seconds after you restarted it.
    if (ha.isLeader) {
      fastTick().catch(() => {});
    } else {
      reportSelfToHa()
        .then(() => refreshStandbySnapshot())
        .catch(() => {});
    }
    return { ok, ...result, durationMs: Date.now() - started };
  } catch (err) {
    logCallerAction.run(started, id, JSON.stringify(args), null, null, 0, String(err.message).slice(0, 4000), caller);
    warn(`action ${id} failed: ${err.message}`);
    throw err;
  }
}

async function queueRemoteAction(action, args) {
  const target = remoteTargetFor(action, args);
  if (!target) return null;

  const host = hostState.get(target.hostId)
    ?? [...hostState.values()].find((h) => h.id === target.hostId || h.name === target.hostId);
  if (!host) throw new ActionError(`unknown host: ${target.hostId}`, 404);
  if (Date.now() - (host.lastHeartbeat ?? 0) > STALE_HEARTBEAT_MS) {
    throw new ActionError(`refusing: host ${host.name} has a stale heartbeat`, 409);
  }

  let queuedAction = action;
  let commandArgs = {
    ...args,
    ...(target.repo ? { repo: target.repo } : {}),
  };
  if (action === 'runner.duplicate') {
    const siblings = (snapshot.fleetRunners ?? []).filter((r) => r.repo === target.repo);
    const instance = Math.max(...siblings.map((r) => r.instance ?? 1)) + 1;
    queuedAction = 'runner.register';
    commandArgs = {
      repo: target.repo,
      instance,
      labels: target.runner?.extraLabels ?? [],
    };
  }
  const idempotencyKey = `ui.${queuedAction}.${randomUUID()}`;
  const commandId = CONFIG.databaseUrl
    ? await ha.queueCommand(target.hostId, queuedAction, commandArgs, idempotencyKey)
    : Number(stmt.queueCommand.get(
        target.hostId,
        Date.now(),
        queuedAction,
        JSON.stringify(commandArgs),
        idempotencyKey,
      ).id);
  return {
    ok: true,
    queued: true,
    commandId,
    host: host.name,
    command: queuedAction,
    output: `queued for ${host.name}; the agent will receive it on its next heartbeat`,
  };
}

function hostRecordFromPayload(hostId, lastSeen, payload) {
  const runners = payload.runners ?? [];
  return {
    id: hostId,
    name: payload.name ?? hostId,
    lastHeartbeat: Number(lastSeen),
    labels: payload.labels ?? [],
    runners,
    repos: payload.repos ?? [],
    host: payload.host ?? {},
    capacity: payload.capacity ?? null,
    admission: payload.admission ?? null,
    xcode: payload.xcode ?? null,
    runnerCount: runners.length,
    version: payload.version ?? 1,
    drained: Boolean(payload.drained),
    off: Boolean(payload.off),
  };
}

async function syncHaHosts() {
  if (!CONFIG.databaseUrl) return;
  for (const row of await ha.loadHosts()) {
    if (row.host_id === CONFIG.replicaId) continue;
    hostState.set(row.host_id, hostRecordFromPayload(row.host_id, row.last_seen, row.payload ?? {}));
  }
}

async function syncHaSettings() {
  if (!CONFIG.databaseUrl) return;
  for (const [key, value] of Object.entries(await ha.loadSettings())) {
    if (!Object.prototype.hasOwnProperty.call(SETTINGS_SCHEMA, key)) continue;
    if (value?.__fleetReset === true) {
      settings.reset(key);
    } else if (JSON.stringify(settings.get(key)) !== JSON.stringify(value)) {
      settings.set(key, value);
    }
  }
}

async function resetExpiredCommands() {
  const before = Date.now() - (5 * 60 * 1000);
  const maxAttempts = 3;
  if (CONFIG.databaseUrl) {
    await ha.resetExpiredCommands(before, maxAttempts);
    return;
  }
  db.prepare(`
    UPDATE host_commands
    SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END,
        completed_at = CASE WHEN attempts >= ? THEN ? ELSE completed_at END,
        result = CASE WHEN attempts >= ? THEN 'delivery acknowledgement timed out' ELSE result END
    WHERE status = 'sent' AND started_at < ?
  `).run(maxAttempts, maxAttempts, Date.now(), maxAttempts, before);
}

function claimLocalCommands(hostId, now, limit = 8) {
  const claimed = [];
  for (const command of stmt.pendingCommands.all(hostId).slice(0, limit)) {
    if (stmt.markCommandSent.run(now, command.id).changes === 1) claimed.push(command);
  }
  return claimed;
}

async function reportSelfToHa() {
  if (!CONFIG.databaseUrl) return;
  const report = await collectHostReport({
    root: CONFIG.root,
    hostId: CONFIG.replicaId,
    hostName: CONFIG.hostName,
    labels: CONFIG.hostLabels,
    limits: settings.limits(),
  });
  // The leader holds its drains in fastTick; a standby replica has no fast
  // tick, and its runners need the same.
  if (!ha.isLeader) holdLocalDrains(report.runners, report.reportedAt);
  await ha.upsertHost(CONFIG.replicaId, report, report.reportedAt);
}

async function refreshStandbySnapshot() {
  if (!CONFIG.databaseUrl || ha.isLeader) return;
  const [row] = await Promise.all([
    ha.loadSnapshot(),
    syncHaHosts(),
  ]);
  if (!row?.payload) return;
  snapshot = {
    ...row.payload,
    control: {
      enabled: true,
      role: 'standby',
      replicaId: CONFIG.replicaId,
      leaderId: row.leader_id,
      sourceTs: Number(row.ts),
    },
  };
  publish();
}

async function pollSelfCommands() {
  if (!CONFIG.databaseUrl) return;
  const commands = await ha.claimCommands(CONFIG.replicaId);
  for (const command of commands) {
    const args = command.args ?? {};
    const def = ACTIONS[command.action];
    if (!def) {
      await ha.completeCommand(command.id, false, `unsupported local command: ${command.action}`);
      continue;
    }
    try {
      const actionArgs = command.action === 'runner.register'
        ? { repo: args.repo, label: args.labels ?? [], instance: args.instance }
        : args;
      const result = await def.exec(actionArgs);
      const ok = result.ok ?? result.code === 0;
      await ha.completeCommand(command.id, ok, (result.output ?? '').slice(0, 4000));
      if (ok && command.action === 'runner.register') {
        const cooldowns = await ha.getMeta('autoscale_last_up', {});
        const next = recordScaleUpMeta(cooldowns, {
          repo: args.repo,
          role: args.cooldown?.role ?? null,
          mode: args.cooldown?.mode ?? 'sustained',
        }, Date.now());
        await ha.setMeta('autoscale_last_up', next);
      }
    } catch (err) {
      await ha.completeCommand(command.id, false, String(err.message).slice(0, 4000));
    }
  }
}

function recordTransitions(runners) {
  const now = Date.now();
  for (const r of runners) {
    const key = r.name;
    const cur = `${r.launchdState}|${r.registered ? r.ghStatus : 'unregistered'}|${r.ghBusy ? 'busy' : 'idle'}`;
    const prev = lastRunnerState.get(key);
    if (prev !== undefined && prev !== cur) {
      stmt.insertEvent.run(now, r.name, r.repo, 'state', `${prev} -> ${cur}`);
      log(`runner ${r.name}: ${prev} -> ${cur}`);
    }
    lastRunnerState.set(key, cur);

    // Drain is tracked separately from the state string above, because it is a
    // different kind of fact: that string is what the machine observed, and this
    // is what somebody decided. Kept as its own event kind so "who stopped this
    // runner, and when" is answerable from the runner drawer during an incident
    // — the case this exists for is finding out that the reason a repo has no CI
    // is a drain from three days ago that nobody resumed.
    const drainNow = r.drainState ?? 'none';
    const drainPrev = lastDrainState.get(key);
    if (drainPrev !== undefined && drainPrev !== drainNow) {
      stmt.insertEvent.run(now, r.name, r.repo, 'drain', `${drainPrev} -> ${drainNow}`);
      log(`runner ${r.name}: drain ${drainPrev} -> ${drainNow}`);
    }
    lastDrainState.set(key, drainNow);

    // Version changes, which is the only record that an auto-update happened.
    // GitHub updates runners without announcing it and keeps no per-runner
    // history, so if this is not captured as it changes the information does not
    // exist anywhere. It is what makes "did anything change just before this
    // started failing" answerable.
    const verNow = r.version ?? 'unknown';
    const verPrev = lastVersionState.get(key);
    if (verPrev !== undefined && verPrev !== verNow) {
      stmt.insertEvent.run(now, r.name, r.repo, 'version', `${verPrev} -> ${verNow}`);
      log(`runner ${r.name}: version ${verPrev} -> ${verNow}`);
    }
    lastVersionState.set(key, verNow);

    stmt.upsertRunner.run(r.name, r.repo, r.dir, JSON.stringify(r.labels), r.ghId,
      r.ghStatus, b(r.ghBusy), r.launchdLabel, r.launchdState, r.pid,
      r.rssMb != null ? r.rssMb * 1024 : null, null, now);
    stmt.updateRunnerDrain.run(r.drainState ?? null, r.version ?? null, now, r.name);
  }
}

// Version drift for one runner: what it runs, what register.sh installs today,
// and what the rest of the fleet is on.
//
// GitHub auto-updates runners and there is no supported way to gate that, so
// this is deliberately not a rollout control. What it is for is answering the
// question that comes up after an update breaks something: which runners moved,
// when, and is this one an outlier. A runner alone on a version is the one to
// look at first, and that is invisible without comparing across the fleet.
function versionReport(runner) {
  const versions = runnerVersions(runner.dir);

  // What a runner registered right now would get. Read from register.sh rather
  // than duplicated here, so the two cannot drift apart.
  let pinned = null;
  try {
    const src = readFileSync(join(CONFIG.root, 'register.sh'), 'utf8');
    pinned = src.match(/^VERSION="([^"]+)"/m)?.[1] ?? null;
  } catch { /* a fleet root without register.sh is not a reason to fail */ }

  // How many runners share each version, so "everything is on this" and "only
  // this one is" are distinguishable.
  const counts = new Map();
  for (const r of snapshot.runners ?? []) {
    const v = r.version ?? 'unknown';
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  const fleet = [...counts].sort((a, b) => b[1] - a[1]).map(([version, count]) => ({ version, count }));

  const active = versions.active;
  const alone = active != null && (counts.get(active) ?? 0) === 1 && (snapshot.runners?.length ?? 0) > 1;

  // The most recent auto-update this runner went through, from its own event
  // log. This is the only record that it happened at all.
  let lastUpdate = null;
  try {
    lastUpdate = db.prepare(
      "SELECT ts, detail FROM runner_events WHERE name = ? AND kind = 'version' ORDER BY ts DESC LIMIT 1"
    ).get(runner.name) ?? null;
  } catch { /* the column may not have rows yet */ }

  return {
    active,
    sideBySide: versions.sideBySide,
    // Downloaded and newer than what is running: takes effect on next restart.
    stagedUpdate: versions.stagedUpdate,
    installVersion: pinned,
    // Not called "behind": a runner ahead of register.sh's pin is the normal
    // state after an auto-update, and calling that drift would report the whole
    // fleet as wrong.
    differsFromInstall: Boolean(pinned && active && pinned !== active),
    fleet,
    aloneOnVersion: alone,
    lastUpdate,
  };
}

// Shadow-mode forecast scoring.
//
// A forecast nobody scores is a forecast nobody can trust, and the cost of
// trusting a bad one is a runner pre-warmed for work that never arrives. So the
// daemon predicts, waits for the window to pass, and writes down what actually
// happened. evaluateGate() reads those rows; until it passes, no forecast is
// allowed to act.
//
// Scored one window BEHIND: the hour just gone is the newest one whose outcome
// is fully known. Scoring the current hour would compare a prediction against a
// window still filling up and record a miss for every burst that had not
// happened yet.
async function scoreForecasts() {
  const HOUR = 3600_000;
  const now = Date.now();
  const windowStart = Math.floor(now / HOUR) * HOUR - HOUR;
  const windowEnd = windowStart + HOUR;

  // Already scored? This runs every slow tick, which is more often than hourly.
  const existing = db.prepare(
    'SELECT COUNT(*) AS n FROM forecast_evals WHERE window_start = ?'
  ).get(windowStart);
  if ((existing?.n ?? 0) > 0) return;

  // The 60-day read, the baseline and the comparison run on the read worker
  // (lib/forecast-score.js): on the event loop they held every request for up
  // to 630 ms at load 25-40, more under heavier load.
  const rows = await dbReadWorker.run('forecastScore', { windowStart, windowEnd });
  if (!rows.length) return;
  // Scored while the worker ran? Another slow tick got there first.
  if ((db.prepare('SELECT COUNT(*) AS n FROM forecast_evals WHERE window_start = ?').get(windowStart)?.n ?? 0) > 0) return;

  const insert = db.prepare(`
    INSERT INTO forecast_evals
      (ts, window_start, window_end, repo, predicted_peak, actual_peak, false_positive, model_version)
    VALUES (?,?,?,?,?,?,?,?)`);
  db.exec('BEGIN');
  try {
    for (const [repo, predictedPeak, actualPeak, falsePositive] of rows) {
      insert.run(now, windowStart, windowEnd, repo, predictedPeak, actualPeak, falsePositive, 'weekday-hour-v1');
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

// ------------------------------------------------------------------ the loops

let dirsCache = [];
// Seeded from the repos table rather than starting empty, because the slow loop
// is what fills it and the slow loop may be fifteen minutes away. Everything
// that reads the roster for DISPLAY tolerated that gap; reposToPoll() does not.
// It uses the roster to find repos with no runner directory, so an empty roster
// means a trimmed repo's queued work is not merely late to appear, it is not
// collected at all — and the first live test of provisioning missed its window
// for exactly this reason: the daemon restarted, the roster came back empty, and
// a run that had been queued for four minutes stopped being visible.
//
// The table is written by the same slow loop, so this is that loop's own last
// answer, reused until it produces a new one.
let repoRoster = loadRosterFromDb();
let lastSampleAt = 0;

function loadRosterFromDb() {
  try {
    return db
      .prepare(
        `SELECT full_name, name, archived, private, pushed_at, workflows, has_runner, default_branch
           FROM repos WHERE archived = 0 AND (workflows > 0 OR has_runner = 1)`
      )
      .all()
      .map((r) => ({
        fullName: r.full_name,
        name: r.name,
        project: null,
        archived: Boolean(r.archived),
        private: Boolean(r.private),
        pushedAt: r.pushed_at,
        workflows: r.workflows ?? 0,
        hasRunner: Boolean(r.has_runner),
        defaultBranch: r.default_branch ?? null,
      }));
  } catch {
    // A fresh database has no repos table content yet. Starting empty is the
    // old behaviour and the slow loop will fill it.
    return [];
  }
}

// Per-repo concurrent demand, from job history. Refreshed in the slow loop
// because it sweeps every job in the retention window — cheap enough every 15
// minutes, wasteful every 15 seconds, and the answer moves on the order of days.
let concurrencyCache = new Map();

// Whether the duplicates that exist actually shortened their repo's queue.
let effectCache = [];

// On the read worker: 60 days of jobs for the concurrency history and the
// queue-effect splits took 2.5 s of the event loop in one block on forge's
// busy days, once per slow tick. The page keeps the previous figures until
// the new ones land.
let concurrencyRefresh = null;
function refreshConcurrency() {
  if (concurrencyRefresh) return concurrencyRefresh;
  // One split per repo that has a duplicate, at the moment its FIRST duplicate
  // was created. Earliest wins, because that is when the repo stopped being
  // served by a single runner — which is the change being measured.
  const splits = new Map();
  for (const r of snapshot.runners ?? []) {
    if ((r.instance ?? 1) < 2) continue;
    let at;
    try {
      at = statSync(r.dir).birthtimeMs;
    } catch {
      continue;
    }
    const prev = splits.get(r.repo);
    if (prev == null || at < prev) splits.set(r.repo, at);
  }
  concurrencyRefresh = dbReadWorker.run('sizing', { days: 60, splits: [...splits].map(([repo, at]) => ({ repo, at })) })
    .then(({ concurrency, effect }) => {
      concurrencyCache = concurrency;
      effectCache = effect;
    })
    .catch((err) => {
      // Sizing degrades to "live queue only", which is still useful. Losing the
      // history is not a reason to stop serving the page.
      warn('sizing: concurrency history unavailable:', err.message);
    })
    .finally(() => { concurrencyRefresh = null; });
  return concurrencyRefresh;
}

// The names groups are inferred from, and the reason this is not simply "the
// repos we polled this tick".
//
// A group derived from one tick's API results dissolves the moment a call
// fails, and a heading that vanishes and comes back moves every tile on the
// page under it. That is the same failure the drift rules already guard
// against — a single 503 once produced a 46-second phantom orphan alert — so
// the corpus is drawn from the two sources that do not depend on this tick
// succeeding: the runner directories on disk, and every repo the roster has
// ever persisted.
function refreshGroups() {
  // Only repos the fleet has something to do with — the same test the roster
  // uses. An account's worth of boilerplates, tutorial checkouts and
  // dependency-sized modules otherwise votes on the grouping: two unrelated
  // repos that happen to start `github-` were enough to invent a `github`
  // heading, and a second repo under a prefix whose only real member has no
  // runner was enough to promote a singleton out of "other".
  let persisted = [];
  try {
    persisted = db
      .prepare('SELECT full_name FROM repos WHERE workflows > 0 OR has_runner = 1')
      .all()
      .map((r) => r.full_name);
  } catch (err) {
    warn('group corpus: could not read repos table:', err.message);
  }
  const corpus = [...dirsCache.map((d) => d.repo), ...persisted, ...repoRoster.map((r) => r.fullName)];
  groups = deriveGroups(corpus, groupOpts());
  // Roster entries loaded from the database at startup carry no project: the
  // grouping did not exist when they were read. The slow loop stamps the ones it
  // fetches, which leaves the hydrated ones unfiled for up to fifteen minutes
  // unless they are stamped here too.
  for (const r of repoRoster) if (r.project == null) r.project = groups.of(r.fullName);
}
// Swapins/Swapouts from vm_stat are cumulative since boot; only the rate means
// anything. Held across ticks so the difference can be turned into per-second.
let lastSwapCounters = null;

// ------------------------------------------------------------------ autoscale

// The last decision, acted on or not, published in the snapshot. A scaler that
// refuses silently is indistinguishable from a scaler that is broken, and this
// one is expected to refuse most of the time.
let lastAutoscale = { at: null, action: null, acted: false, reason: 'not run yet' };

const lastJobStmt = () =>
  db.prepare('SELECT MAX(completed_at) AS last FROM jobs WHERE runner_name = ?');

// How long each runner has been idle, and how old it is. Both come from durable
// sources — the job history and the directory's own creation time — rather than
// from a counter held in memory, so a daemon restart does not reset every timer
// and hand the scaler a fleet that looks brand new.
function idleInfo(runners) {
  const stmt = lastJobStmt();
  const now = Date.now();
  const map = new Map();
  for (const r of runners) {
    let lastJobAt = null;
    try {
      const row = stmt.get(r.name);
      const parsed = row?.last ? Date.parse(row.last) : NaN;
      if (Number.isFinite(parsed)) lastJobAt = parsed;
    } catch {
      // No history for this runner is itself meaningful — it has run nothing.
    }
    let ageMs = 0;
    if (Number.isFinite(r.createdAt)) {
      ageMs = now - r.createdAt;
    } else try {
      ageMs = now - statSync(r.dir).birthtimeMs;
    } catch {
      // Unreadable age is treated as brand new, which makes the runner
      // ineligible for removal. Failing towards "leave it alone" is the only
      // safe direction for a delete.
      ageMs = 0;
    }
    map.set(r.name, { lastJobAt, ageMs });
  }
  return map;
}

function autoscaleLimits() {
  return {
    ...settings.limits(),
    ...settings.autoscaleLimits(),
  };
}

function recordScaleUpMeta(lastUpByRepo, plan, now) {
  const key = sizingKey(plan.repo, plan.role ?? null);
  const next = {
    ...lastUpByRepo,
    [plan.repo]: now,
    [key]: now,
  };
  setMeta(db, 'autoscale_last_up', JSON.stringify(next));
  if (plan.mode === 'prewarm') {
    let previous = {};
    try {
      previous = JSON.parse(getMeta(db, 'prewarm_last_by_repo', '{}')) ?? {};
    } catch {
      previous = {};
    }
    setMeta(db, 'prewarm_last_by_repo', JSON.stringify({ ...previous, [plan.repo]: now }));
  }
  return next;
}

async function autoscaleTick(forcedPlan = null) {
  const autoscaleEnabled = settings.get('autoscale');
  const prewarmEnabled = settings.get('prewarm');
  if (CONFIG.readOnly || (!autoscaleEnabled && !prewarmEnabled)) {
    lastAutoscale = {
      at: Date.now(),
      action: null,
      acted: false,
      reason: CONFIG.readOnly ? 'daemon is read-only' : 'autoscaling and pre-warm are off',
    };
    return;
  }

  const dryRun = settings.get('autoscaleDryRun');
  const limits = autoscaleLimits();
  const snap = snapshot;

  // Fleet-wide runner list for sizing and scale decisions.
  const fleetRunners = buildFleetRunners(snap.runners ?? [], snap.elsewhere ?? [], hostState);

  // Build the host list for placement: coordinator as first-class member, then
  // all connected agents. Stale hosts are included so choosePlacement can name
  // them explicitly as the reason they were skipped.
  const coordinatorDrained = Boolean(hostDrainState(CONFIG.root));
  const coordinatorOff = hostDrainState(CONFIG.root) === 'off';
  // choosePlacement returns host.name (not .id) as the chosen value. Store the
  // coordinator's name separately so the local vs. remote branch below can
  // compare against it without re-deriving it.
  const coordinatorName = CONFIG.hostName;
  const allHosts = buildHostList(
    { ts: snap.ts ?? Date.now(), runners: snap.runners ?? [], host: snap.host ?? {}, capacity: snap.capacity ?? null },
    hostState,
    {
      coordinatorLabels: CONFIG.hostLabels,
      coordinatorDrained,
      coordinatorOff,
      coordinatorName,
      coordinatorId: CONFIG.replicaId,
    }
  );

  // Fleet-wide capacity gate: if any non-stale host has headroom, scale-up can
  // proceed — on whichever host placement chooses. This prevents a saturated
  // coordinator from blocking a remote scale-up.
  const fleetCapacity = anyHostHasCapacity(allHosts)
    ? { ok: true, reasons: [] }
    : { ok: false, reasons: ['no eligible host has capacity for a new runner'] };

  // JSON by hand: setMeta stores String(value), so an object handed to it
  // becomes the literal "[object Object]" and every cooldown silently vanishes.
  let lastUpByRepo = {};
  try {
    lastUpByRepo = CONFIG.databaseUrl
      ? await ha.getMeta('autoscale_last_up', {})
      : (JSON.parse(getMeta(db, 'autoscale_last_up', '{}')) ?? {});
  } catch {
    lastUpByRepo = {};
  }

  // The classifier's verdicts, keyed by run, so planScaleUp can refuse to add a
  // runner for anything it has diagnosed as not being a capacity problem.
  const queueCauses = new Map(
    (snap.queue ?? []).map((q) => [q.id, {
      repo: q.repo, cause: q.cause, confidence: q.confidence, actionEligible: q.actionEligible,
    }])
  );

  const up = forcedPlan ?? (autoscaleEnabled
    ? planScaleUp({
        sizing: snap.sizing ?? [],
        // Fleet-wide capacity so planScaleUp does not refuse when the coordinator is
        // saturated but a remote host has room.
        capacity: fleetCapacity,
        // Fleet-wide runners so sizing sees runners on all hosts.
        runners: fleetRunners,
        active: snap.active ?? [],
        lastUpByRepo,
        limits,
        queueCauses,
        revalidate: true,
      })
    : { act: false, reason: 'reactive autoscaling is off', deficit: 0 });

  // Scale up wins. Considering removal in the same sweep that wanted to add
  // would let one tick both add and remove a runner on contradictory evidence.
  let plan = up;
  let kind = 'up';
  if (autoscaleEnabled && !up.act && settings.get('scaleDown')) {
    const down = planScaleDown({
      runners: fleetRunners,
      active: snap.active ?? [],
      idle: idleInfo(fleetRunners),
      limits,
    });
    if (down.act) {
      plan = down;
      kind = 'down';
    }
  }

  if (!plan.act && prewarmEnabled) {
    const prewarmCfg = settings.prewarmLimits();
    const hoursAhead = Math.ceil(prewarmCfg.prewarmLeadMs / 3_600_000) + 1;
    const since = new Date(Date.now() - 60 * 86400000).toISOString();
    const history = db.prepare(`
      SELECT id, repo, started_at, queued_ms, duration_ms FROM jobs
      WHERE started_at >= ? AND duration_ms IS NOT NULL`).all(since);
    const baseline = buildBaseline(history);
    const schedules = extractSchedules(stmt.workflowFiles.all());
    const predictions = forecastDemand({ baseline, schedules, hoursAhead });
    const evals = db.prepare(
      'SELECT predicted_peak, actual_peak, false_positive FROM forecast_evals ORDER BY ts DESC LIMIT 500'
    ).all();
    const gate = evaluateGate(evals);
    let lastPrewarmByRepo = {};
    try {
      lastPrewarmByRepo = JSON.parse(getMeta(db, 'prewarm_last_by_repo', '{}')) ?? {};
    } catch {
      lastPrewarmByRepo = {};
    }
    const prewarm = planPrewarm({
      enabled: prewarmCfg.prewarm,
      predictions,
      gate,
      runners: fleetRunners,
      active: snap.active ?? [],
      lastPrewarmByRepo,
      now: Date.now(),
      leadMs: prewarmCfg.prewarmLeadMs,
      cooldownMs: prewarmCfg.prewarmCooldownMs,
      minConfidence: prewarmCfg.prewarmMinConfidence,
      cap: prewarmCfg.maxInstancesPerRepo,
    });
    if (prewarm.act) {
      plan = prewarm;
      kind = 'up';
    } else if (!autoscaleEnabled) {
      lastAutoscale = {
        at: Date.now(),
        action: null,
        acted: false,
        reason: prewarm.reason,
        mode: 'prewarm',
        deficit: prewarm.deficit ?? 0,
      };
      return;
    }
  }

  if (!plan.act) {
    lastAutoscale = {
      at: Date.now(),
      action: null,
      acted: false,
      reason: plan.reason,
      mode: plan.mode ?? 'none',
      deficit: plan.deficit ?? 0,
    };
    return;
  }

  if (kind === 'down') {
    const action = 'runner.deregister';
    const label = 'autoscale.down';
    const detail = `${plan.name} (${plan.repo}): ${plan.reason}`;

    if (dryRun) {
      log(`${label} DRY RUN: would ${action} ${detail}`);
      logAction.run(Date.now(), `${label} (dry run)`, JSON.stringify({ name: plan.name }),
        `${action} ${plan.name}`, 0, 1, `DRY RUN — no change made.\n${detail}`);
      lastAutoscale = { at: Date.now(), action, acted: false, reason: `dry run: ${detail}` };
      return;
    }

    log(`${label}: ${action} ${detail}`);
    const started = Date.now();
    try {
      const remote = await queueRemoteAction(action, { name: plan.name });
      const result = remote ?? await ACTIONS[action].exec({ name: plan.name });
      const ok = result.ok ?? result.code === 0;
      logAction.run(started, label, JSON.stringify({ name: plan.name }), result.command ?? null,
        result.code ?? null, ok ? 1 : 0, `${detail}\n\n${(result.output ?? '').slice(0, 18000)}`);
      lastAutoscale = { at: started, action, acted: ok, reason: detail };
      if (!ok) warn(`${label} failed:`, (result.output ?? '').slice(0, 300));
      await fastTick().catch(() => {});
    } catch (err) {
      logAction.run(Date.now(), label, JSON.stringify({ name: plan.name }), action, null, 0,
        `${detail}\n\nrefused: ${err.message}`);
      lastAutoscale = { at: Date.now(), action, acted: false, reason: `refused: ${err.message}` };
    }
    return;
  }

  // Scale-up: choose the best host for the new runner.
  // Labels are copied from the source runner (returned by planScaleUp) so the
  // new runner matches the same `runs-on:` as its siblings.
  const sourceRunner = fleetRunners.find((r) => r.name === plan.name);
  const requiredLabels = requiredLabelsFromPlan(plan, sourceRunner);

  const placement = choosePlacement({
    hosts: allHosts,
    repo: plan.repo,
    requiredLabels,
    // A first runner is placed on a busy host deliberately. See the parameter's
    // own note: the alternative is that a trimmed repo gets its runner back only
    // when the fleet is quiet, which on this host is not when anyone is pushing.
    requireHeadroom: !plan.firstRunner,
  });

  const now = Date.now();
  const detail = `${plan.repo}${plan.role ? `/${plan.role}` : ''}: ${plan.reason}`;
  const scaleLabel = plan.mode === 'prewarm' ? 'autoscale.prewarm' : 'autoscale.up';
  const chosenHostId = placement.chosenId ?? placement.chosen;

  // Record every placement decision, including refused ones. The operator needs
  // to see why a host was skipped — "stale heartbeat" and "missing xcode-16"
  // are different problems with different remedies.
  try {
    stmt.insertPlacement.run(
      now, plan.repo, chosenHostId ?? null,
      'runner.register', placement.reason, dryRun ? 1 : 0,
    );
    if (CONFIG.databaseUrl) {
      await ha.insertPlacement({
        ts: now,
        repo: plan.repo,
        hostId: chosenHostId ?? null,
        action: 'runner.register',
        reason: placement.reason,
        dryRun,
      });
    }
  } catch (err) {
    warn('placement record:', err.message);
  }

  if (!placement.chosen) {
    log(`${scaleLabel}: no eligible host for ${plan.repo}: ${placement.reason}`);
    logAction.run(now, scaleLabel, JSON.stringify({ repo: plan.repo }),
      null, null, 0, `no eligible host\n${placement.reason}`);
    lastAutoscale = { at: now, action: 'runner.register', acted: false, reason: placement.reason };
    return;
  }

  if (dryRun) {
    log(`${scaleLabel} DRY RUN: would runner.register on ${placement.chosen} for ${detail}`);
    logAction.run(now, `${scaleLabel} (dry run)`,
      JSON.stringify({ host: placement.chosen, repo: plan.repo }),
      'runner.register', 0, 1,
      `DRY RUN — no change made.\n${detail}\nwould place on ${placement.chosen}`);
    lastAutoscale = {
      at: now, action: 'runner.register', acted: false,
      reason: `dry run: ${placement.chosen} — ${detail}`,
      mode: plan.mode,
      deficit: plan.deficit,
    };
    return;
  }

  const isLocal = chosenHostId === CONFIG.replicaId;

  if (isLocal) {
    // Coordinator path: use the same actions the UI uses, so autoscale actions
    // appear identically in the action_log.
    //
    // Which action depends on whether the repo has a runner to copy. duplicate
    // is addressed by an existing runner NAME and derives the rest from it,
    // which a repo with none cannot supply; register is addressed by the repo
    // and needs the labels stated outright. Same intent, different arguments.
    const label = scaleLabel;
    const action = plan.register ? 'runner.register' : 'runner.duplicate';
    const siblings = fleetRunners.filter((r) => r.repo === plan.repo);
    const nextInstance = Math.max(...siblings.map((r) => r.instance ?? 1), 0) + 1;
    const args = plan.register
      ? {
          repo: plan.repo,
          label: plan.extraLabels ?? [],
          instance: plan.firstRunner ? 1 : nextInstance,
        }
      : { name: plan.name };
    log(`${label}: ${action} ${plan.register ? plan.repo : plan.name} (${plan.repo}): ${plan.reason}`);
    const started = now;
    try {
      const result = await ACTIONS[action].exec(args);
      const ok = result.ok ?? result.code === 0;
      logAction.run(started, label, JSON.stringify(args), result.command ?? null,
        result.code ?? null, ok ? 1 : 0, `${detail}\n\n${(result.output ?? '').slice(0, 18000)}`);
      if (ok) {
        const nextCooldowns = recordScaleUpMeta(lastUpByRepo, plan, now);
        if (CONFIG.databaseUrl) await ha.setMeta('autoscale_last_up', nextCooldowns);
      }
      lastAutoscale = {
        at: started,
        action,
        acted: ok,
        reason: detail,
        host: 'local',
        mode: plan.mode,
        deficit: plan.deficit,
      };
      if (!ok) warn(`${label} failed:`, (result.output ?? '').slice(0, 300));
      await fastTick().catch(() => {});
      if (ok && plan.revalidate && (plan.actions?.length ?? 0) > 1) {
        for (const next of plan.actions.slice(1)) {
          await autoscaleTick({ ...next, revalidate: false, actions: [] });
        }
      }
    } catch (err) {
      // A refusal from the action layer is the expected failure, not an anomaly:
      // headroom can close between the snapshot and the call.
      logAction.run(now, label, JSON.stringify(args), action, null, 0,
        `${detail}\n\nrefused: ${err.message}`);
      lastAutoscale = { at: now, action, acted: false, reason: `refused: ${err.message}` };
    }
  } else {
    // Remote path: fetch a short-lived GitHub registration token and queue a
    // runner.register command for the chosen agent host.
    const siblings = fleetRunners.filter((r) => r.repo === plan.repo);
    const next = Math.max(...siblings.map((r) => r.instance ?? 1), 0) + 1;

    // Idempotency key scoped to repo + instance + minute. The minute window
    // prevents two rapid autoscaleTick calls from queuing the same command
    // twice; the agent's runner-directory check handles the restart case.
    const idempotencyKey = `register.${plan.repo}.${next}.${Math.floor(now / 60000)}`;
    const cmdArgs = JSON.stringify({
      repo: plan.repo,
      labels: requiredLabels,
      instance: next,
      // Tokens are minted when the command is delivered. Keeping a one-hour
      // GitHub credential in fleet.db and its backups is unnecessary exposure.
      cooldown: { mode: plan.mode, role: plan.role ?? null },
    });

    try {
      if (CONFIG.databaseUrl) {
        await ha.queueCommand(
          chosenHostId, 'runner.register', JSON.parse(cmdArgs), idempotencyKey, now
        );
      } else {
        stmt.queueCommand.get(chosenHostId, now, 'runner.register', cmdArgs, idempotencyKey);
      }
      const cmdDetail = `${plan.repo} instance ${next} on ${placement.chosen}: ${plan.reason}`;
      logAction.run(now, scaleLabel,
        JSON.stringify({ host: placement.chosen, repo: plan.repo, instance: next }),
        'runner.register', null, 1, `queued ${cmdDetail}`);
      lastAutoscale = {
        at: now, action: 'runner.register', acted: false,
        reason: `queued: ${plan.reason}`,
        host: placement.chosen,
        mode: plan.mode,
        deficit: plan.deficit,
      };
    } catch (err) {
      warn(`${scaleLabel}: could not queue command:`, err.message);
      lastAutoscale = {
        at: now, action: 'runner.register', acted: false,
        reason: `queue failed: ${err.message}`,
      };
    }
  }
}

function reposToPoll() {
  const fromRunners = [...new Set(dirsCache.map((d) => d.repo))];
  if (!fromRunners.length) {
    // A machine with no runners of its own can still watch the fleet. Fall back to
    // whatever the roster last knew had workflows.
    return repoRoster.filter((r) => !r.archived && r.workflows).map((r) => r.fullName);
  }
  if (!settings.get('provisionUnserved')) return fromRunners;

  // Provisioning a first runner needs to SEE the queue it is provisioning for,
  // and the list above cannot: it is derived from runner directories, so a repo
  // with no runner is never polled, its queued runs never enter the snapshot,
  // and classifyQueueCause never gets the chance to call it `unserved`. Trimming
  // a repo's last runner without this would not degrade its CI, it would hide
  // it — the queue would grow on GitHub and the dashboard would show nothing.
  //
  // The roster is every non-archived owned repo that has workflows, refreshed on
  // the slow tick. Polling the union costs one extra runs query per repo per
  // tick, which is cheap for the reason the collector is already built around:
  // lib/github.js sends If-None-Match, and an idle repo answers 304 without
  // spending rate budget. The repos this adds are by definition the quiet ones.
  const union = new Set(fromRunners);
  for (const r of repoRoster) {
    if (!r.archived && r.workflows) union.add(r.fullName);
  }
  return [...union];
}

// The ten-minute backfill is durable history, but it is too slow for a failure
// that should be classified while it is still news. Pull
// job detail and annotations for only the newest failed runs, under a tiny call
// budget; the regular backfill still fills steps and older history.
// Cancelled jobs already looked at for an admission-hold timeout: most are
// superseded runs, which keep failure_class NULL and would be fetched again.
const heldChecked = new Set();
async function classifyRecentFailures(runs, maxCalls = 4) {
  let calls = 0;
  const hasJobs = db.prepare('SELECT 1 FROM jobs WHERE run_id = ? LIMIT 1');
  const unclassified = db.prepare(`
    SELECT id, repo FROM jobs
    WHERE run_id = ? AND conclusion IN ('failure','timed_out')
      AND failure_class IS NULL AND id > 0`);
  const setClass = db.prepare(
    'UPDATE jobs SET failure_class = ?, failure_detail = ? WHERE id = ?'
  );

  const newest = runs
    .filter((run) =>
      run.status === 'completed'
      && (run.conclusion === 'failure' || run.conclusion === 'timed_out'))
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));

  for (const run of newest) {
    if (calls >= maxCalls || (gh.rate.remaining != null && gh.rate.remaining <= CONFIG.backfillFloor)) break;
    if (!hasJobs.get(run.id)) {
      try {
        const jobs = await gh.jobsForRun(run.repo, run.id);
        calls++;
        for (const raw of jobs) persistJob(shapeJob(run.repo, raw), raw.steps);
      } catch (err) {
        warn(`fast failure jobs ${run.repo}#${run.id}:`, err.message);
        continue;
      }
    }
    for (const job of unclassified.all(run.id)) {
      if (calls >= maxCalls || (gh.rate.remaining != null && gh.rate.remaining <= CONFIG.backfillFloor)) break;
      try {
        const messages = await gh.failureAnnotations(job.repo, job.id);
        calls++;
        setClass.run(classifyAnnotations(messages), messages[0]?.slice(0, 2000) ?? null, job.id);
      } catch (err) {
        warn(`fast failure cause ${job.repo}#${job.id}:`, err.message);
      }
    }
  }

  // A job that ran out of timeout-minutes while the admission hook held it
  // concludes `cancelled`, like a superseded one, so the pass above never sees
  // it, and the PR shows a red check nobody can explain from the log. Only
  // runs the hook held are looked at, each job once. The run itself is
  // `failure`, not `cancelled`, as soon as a job that needs the held one
  // fails for it (agents' `gate`, run 47752325867 on 2026-12-07), so both
  // conclusions are read.
  const holds = db.prepare(`SELECT ts, event, runner, waited_s FROM admission_events WHERE run_id = ?`);
  const cancelledJobs = db.prepare(`
    SELECT id, repo, runner_name, started_at, completed_at FROM jobs
    WHERE run_id = ? AND conclusion = 'cancelled' AND failure_class IS NULL AND id > 0`);
  const setHeld = db.prepare(
    'UPDATE jobs SET failure_class = ?, failure_detail = ?, hold_s = ?, work_passed = ? WHERE id = ?'
  );
  const cancelled = runs
    .filter((run) => run.status === 'completed' && (run.conclusion === 'cancelled' || run.conclusion === 'failure')
      && Date.now() - (Date.parse(run.updatedAt) || 0) <= 2 * 60 * 60 * 1000)
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  for (const run of cancelled) {
    if (calls >= maxCalls || (gh.rate.remaining != null && gh.rate.remaining <= CONFIG.backfillFloor)) break;
    let events;
    try { events = holds.all(String(run.id)); } catch { return; /* pre-migration db */ }
    if (!events.some((e) => e.event === 'held')) continue;
    if (!hasJobs.get(run.id)) {
      try {
        const jobs = await gh.jobsForRun(run.repo, run.id);
        calls++;
        for (const raw of jobs) persistJob(shapeJob(run.repo, raw), raw.steps);
      } catch (err) {
        warn(`fast held jobs ${run.repo}#${run.id}:`, err.message);
        continue;
      }
    }
    for (const job of cancelledJobs.all(run.id)) {
      if (heldChecked.has(job.id)) continue;
      if (calls >= maxCalls || (gh.rate.remaining != null && gh.rate.remaining <= CONFIG.backfillFloor)) break;
      const held = heldSeconds(events, job);
      if (held < HOLD_BLAME_MIN_S) {
        heldChecked.add(job.id);
        continue;
      }
      try {
        const messages = await gh.failureAnnotations(job.repo, job.id);
        calls++;
        heldChecked.add(job.id);
        const cls = classifyCancelled(messages, held);
        if (!cls) continue;
        // Its steps, as GitHub finished them: the row's own were saved while
        // the job was still held. One call, for a job already blamed on the host.
        let passed = null;
        if (calls < maxCalls) {
          try {
            passed = workPassedFromSteps((await gh.job(job.repo, job.id))?.steps);
            calls++;
          } catch (err) {
            warn(`fast held steps ${job.repo}#${job.id}:`, err.message);
          }
        }
        const work = passed === true ? 'its work passed' : passed === false ? 'its work did not finish' : null;
        setHeld.run(cls,
          [`held ${Math.round(held / 60)} min by the admission hook`, work, messages[0] ?? ''].filter(Boolean).join('; ').slice(0, 2000),
          held, passed == null ? null : passed ? 1 : 0, job.id);
      } catch (err) {
        warn(`fast held cause ${job.repo}#${job.id}:`, err.message);
      }
    }
  }
  if (heldChecked.size > 5000) heldChecked.clear();
}

// A run's final jobs were last fetched while the run was still active, so
// their rows still read queued or in progress. Settle them on the tick the run
// is first seen completed — typically one call per run. Whatever this tick's
// budget leaves, and anything that completed while the daemon was down, the
// backfill's settle phase picks up.
//
// Runs still active in the database but missing from this tick are refreshed
// first (a few per tick): a run that finished out of sight would otherwise keep
// its last active status, and its jobs would never qualify for settling.
async function settleCompletedRuns(runs) {
  const stranded = await runSettler.settle(runSettler.find(Date.now(), 4), {
    persistRun: (repo, raw) => persistRun(shapeRun(repo, raw, groups)),
    maxCalls: 4,
    minRemaining: CONFIG.backfillFloor,
  });
  const ids = runs.filter((r) => r.status === 'completed').map((r) => r.id)
    .concat(stranded.completed);
  if (!ids.length) return;
  await backfill.settler.settle(backfill.settler.staleForRuns(ids), {
    persistJob,
    maxCalls: Math.max(0, CONFIG.settleCalls - stranded.calls),
    minRemaining: CONFIG.backfillFloor,
  });
}

// `progress` is stamped with the stage the tick is in, so a tick that overruns
// or never finishes is reported with where it was (lib/tick-guard.js).
async function fastTick(progress = null) {
  const started = Date.now();
  stage(progress, 'shared state');
  await resetExpiredCommands().catch((err) => warn('command retry cleanup:', err.message));
  await syncHaSettings().catch((err) => warn('shared settings:', err.message));
  await syncHaHosts().catch((err) => warn('shared hosts:', err.message));
  dirsCache = discoverRunnerDirs(CONFIG.root);
  // Before anything is shaped: shapeRun and buildRunners both stamp a group
  // onto what they build, so the grouping has to be current by this point.
  refreshGroups();

  stage(progress, 'local probes');
  const [launchd, processes, vitals, shm, xcode] = await Promise.all([
    launchdJobs(),
    runnerProcesses(),
    hostVitals(),
    sampleShm().catch((err) => { warn('shm sample:', err.message); return null; }),
    sampleXcode().catch(() => null),
  ]);
  localXcode = xcode;

  const repos = reposToPoll();
  const ghRunnersByRepo = new Map();
  // A normal recent-runs page keeps the completed-history strip current while
  // status-filtered pagination guarantees that an older queued run cannot be
  // pushed out of view by newer completions. Both sources can contain the same
  // run, so merge by repo+id before shaping the active set. The copy of the
  // latest attempt wins: first-wins once kept a failed attempt from the recent
  // page over its re-run from the in-progress page (jot-ios #181, 10-11).
  const rawRunsByKey = new Map();
  const rememberRun = (repo, run) => {
    const key = `${repo}:${run.id}`;
    const held = rawRunsByKey.get(key);
    rawRunsByKey.set(key, { repo, run: newerRun(held?.run, run) });
  };
  // Per tick, not per client. One repo failing must not be reported as "the
  // collector is broken", and a tick where everything succeeds clears the
  // error by construction rather than by remembering to reset a field.
  const failures = [];

  // Repos whose RUNNER list was actually fetched this tick. Not the same as
  // "repos we asked about": if the call failed we know nothing about that repo's
  // runners, which is a different state from knowing it has none.
  const runnersKnownFor = new Set();

  stage(progress, `GitHub runners+runs for ${repos.length} repos`);
  // Bounded: each repo is five requests (runners, runs, three active-run
  // statuses). All 39 repos at once was ~195 in flight, past GitHub's 100
  // concurrent-request secondary limit; its 429 stopped every read until the
  // backoff lifted (2026-10-14).
  await mapWithConcurrency(repos, CONFIG.repoFetchConcurrency,
    async (repo) => {
      // allSettled, not all: these are independent questions, and a failure to
      // list runs used to take the runner list down with it — which then made
      // every runner for that repo look deregistered.
      const [runnersRes, runsRes, activeRunsRes] = await Promise.allSettled([
        gh.runners(repo),
        gh.runs(repo),
        gh.activeRuns(repo),
      ]);
      if (runnersRes.status === 'fulfilled') {
        ghRunnersByRepo.set(repo, runnersRes.value);
        runnersKnownFor.add(repo);
      } else {
        failures.push({ repo, message: runnersRes.reason?.message ?? String(runnersRes.reason) });
      }
      if (runsRes.status === 'fulfilled') {
        for (const r of runsRes.value) rememberRun(repo, r);
      } else {
        failures.push({ repo, message: runsRes.reason?.message ?? String(runsRes.reason) });
      }
      if (activeRunsRes.status === 'fulfilled') {
        for (const r of activeRunsRes.value) rememberRun(repo, r);
      } else {
        failures.push({ repo, message: activeRunsRes.reason?.message ?? String(activeRunsRes.reason) });
      }
    });

  const allRuns = [...rawRunsByKey.values()].map(({ repo, run }) => shapeRun(repo, run, groups));

  // Not awaited: its PR lookups and cancels must not stretch the tick. It
  // never overlaps itself and runs at most every five minutes.
  prSweep.maybeRun([...rawRunsByKey.values()], started)
    ?.catch((err) => warn('closed-PR sweep:', err.message));

  // Only worth showing when it survived the retries inside gh.get().
  //
  // Counted by distinct REPO, not by failed call. Each repo contributes two
  // independent calls, so a total outage of 24 repos reported "48 of 24 repos
  // failed" and named every one of them twice — a summary that reads like the
  // collector is confused, at the moment it most needs to be believed.
  const failedRepos = [...new Set(failures.map((f) => f.repo))];
  const repoErrors = Object.fromEntries(
    failedRepos.map((repo) => [
      repo,
      [...new Set(failures.filter((f) => f.repo === repo).map((f) => f.message))].join('; '),
    ])
  );
  const ghError = failures.length
    ? failedRepos.length === 1
      ? failures[0].message
      : `${failedRepos.length} of ${repos.length} repos failed: ${failedRepos.map((r) => r.split('/').pop()).join(', ')}`
    : null;

  // Turn the cumulative swap counters into a rate before anything reads them.
  // A counter reset (reboot) shows up as a negative delta and is discarded
  // rather than reported as a huge negative rate.
  let swapinsPerSec = null;
  let swapoutsPerSec = null;
  if (lastSwapCounters) {
    const dt = (started - lastSwapCounters.at) / 1000;
    const di = vitals.swapins - lastSwapCounters.swapins;
    const doo = vitals.swapouts - lastSwapCounters.swapouts;
    if (dt > 0 && di >= 0 && doo >= 0) {
      swapinsPerSec = di / dt;
      swapoutsPerSec = doo / dt;
    }
  }
  lastSwapCounters = { at: started, swapins: vitals.swapins, swapouts: vitals.swapouts };

  const { runners, elsewhere } = buildRunners({ dirs: dirsCache, ghRunnersByRepo, launchd, processes, runnersKnownFor, groups });
  holdLocalDrains(runners, started);
  const localDrain = hostDrainState(CONFIG.root);

  // The night cap's window, worked out once per tick. While it is enforcing,
  // the headroom gate refuses new runners (each would only be parked) and the
  // queue classifier names the cap as the cause of what it holds.
  const nightCfg = nightCapConfig({ root: CONFIG.root });
  const nightWin = nightWindow(started, nightCfg);
  const nightCtx = nightCfg.mode === 'enforce' && nightWin.active
    ? {
      active: true,
      until: nightWin.until,
      maxBusy: nightCfg.maxBusy,
      window: `${nightWin.start}-${nightWin.end}`,
      busy: busyCount(runners),
      host: CONFIG.hostName ?? 'this host',
      hostId: LOCAL_HOST_ID,
      endsAt: nightWin.endsAt,
    }
    : null;

  // Fleet-wide runner list: local runners plus runners on agent hosts, enriched
  // with agent heartbeat data (workingLocally, drainState, launchdState).
  // Used for sizing, queue classification, and placement decisions.
  // Control actions (drain, duplicate, deregister) keep using local `runners`.
  const localHostName = CONFIG.hostName;
  // A GitHub-only runner (lib/fleet.js `unattributed`: no directory here, no
  // agent) keeps no host. Until 12-06 it was stamped as this host, so a
  // retired host's registration GitHub listed offline read as a dead service
  // on the primary and woke ultra's whole overflow tier 18 times in a day.
  const fleetRunners = buildFleetRunners(runners, elsewhere, hostState, started).map((r) =>
    r.hostId || r.unattributed ? r : {
      ...r,
      hostId: LOCAL_HOST_ID,
      hostName: localHostName,
      hostStale: false,
      staleForMs: 0,
      hostOff: localDrain === 'off',
    }
  );
  for (const r of fleetRunners) {
    if (!r.unattributed) continue;
    if (r.ghStatus === 'online') ghOnlyLastOnline.set(r.name, started);
    r.lastOnlineAt = ghOnlyLastOnline.get(r.name) ?? null;
    r.watchedSince = FLEETD_STARTED;
  }

  const active = allRuns
    .filter((r) => isActiveRunStatus(r.status))
    .sort((a, b2) => new Date(a.startedAt) - new Date(b2.startedAt));
  const recent = allRuns
    .filter((r) => r.status === 'completed')
    .sort((a, b2) => new Date(b2.updatedAt) - new Date(a.updatedAt))
    .slice(0, 40);

  // Which runner claimed each active run is a per-job fact, so it costs an extra
  // call. Spend it only on active runs — that is where the question is live.
  stage(progress, `jobs for ${active.length} active runs`);
  const stepsByRun = new Map();
  await mapWithConcurrency(
    active,
    CONFIG.jobFetchConcurrency,
    async (run) => {
      try {
        const raw = await gh.jobsForRun(run.repo, run.id);
        stepsByRun.set(run.id, { repo: run.repo, runId: run.id, jobs: raw.map(trimJob) });
        const jobs = raw.map((j) => shapeJob(run.repo, j));
        run.jobs = jobs;
        jobs.forEach((j, i) => persistJob(j, raw[i].steps));
        const claimed = jobs.find((j) => j.runnerName);
        run.runnerName = claimed?.runnerName ?? null;
        run.onThisHost = jobs.some((j) => runners.some((r) => r.name === j.runnerName));
      } catch {
        run.jobs = [];
        run.runnerName = null;
      }
    }
  );
  activeRunJobs = [...stepsByRun.values()];

  // A busy runner with no timeout can block its repo indefinitely. Compare each
  // live run with the p95 of its own workflow (falling back to repo/fleet
  // history) so the Runs view and alert engine agree on what "running long"
  // means. Sparse history abstains rather than guessing.
  try {
    annotateActiveRuns(active, baselineCache.get({ now: started }), { now: started });
  } catch (err) {
    warn('long-running:', err.message);
  }

  await yieldToRequests();
  // One transaction for the lot, not one per run: each commit appends to the
  // WAL, and enough of them run a checkpoint into the 500 MB file on this
  // thread, which is where much of this loop's 2.1 s in five busy minutes on
  // forge went (2026-12-13 profile).
  persistInOneTransaction(() => { for (const r of allRuns) persistRun(r); });
  await yieldToRequests();
  // Before the failure pass, so a job that just settled as failed is classified
  // on this tick rather than ten minutes later.
  stage(progress, 'settle completed runs');
  await settleCompletedRuns(allRuns).catch((err) => warn('settle jobs:', err.message));
  stage(progress, 'classify recent failures');
  await classifyRecentFailures(allRuns).catch((err) => warn('fast failure classification:', err.message));
  persistInOneTransaction(() => recordTransitions(runners));
  await yieldToRequests();

  if (started - lastSampleAt >= 60000) {
    lastSampleAt = started;
    stmt.insertSample.run(Math.floor(started / 1000) * 1000, vitals.load1, vitals.memUsedMb,
      vitals.memTotalMb, Math.round(vitals.swapUsedMb ?? 0), Math.round(vitals.swapTotalMb ?? 0),
      vitals.diskFreeGb, vitals.diskTotalGb, processes.listeners.size, processes.workers.size,
      vitals.memFreePct, vitals.memPressure, swapinsPerSec, swapoutsPerSec, vitals.memCompressedMb,
      LOCAL_HOST_ID);
  }

  // Named rather than inlined into the snapshot because the capacity gate and
  // the queue classifier both need these numbers, and computing them more than
  // once invites the several views of the host to disagree.
  const host = {
    ...vitals,
    swapinsPerSec,
    swapoutsPerSec,
    root: CONFIG.root,
    listeners: processes.listeners.size,
    workers: processes.workers.size,
    runnerCount: runners.length,
    totalRssMb: [...processes.listeners.values()].reduce((s, p) => s + p.rssKb, 0) / 1024,
    shm,
  };

  // Where free disk is heading, against the admission floor.
  const forecast = diskForecaster(started, diskFloorGb());
  host.diskForecast = forecast;
  host.diskFloorEtaMs = forecast?.etaMs ?? null;

  const capacity = headroom({ host, runners, limits: settings.limits(), nightCap: nightCtx });

  // Fleet-wide capacity: if any connected, non-stale, non-drained agent has
  // headroom, the queue classifier should not report HOST_SATURATION for a
  // coordinator that is at its own ceiling. The correct diagnosis is
  // REPO_CAPACITY — adding a runner on an agent would help.
  const allHosts = buildHostList(
    { ts: started, runners, host, capacity },
    hostState,
    {
      coordinatorLabels: CONFIG.hostLabels,
      coordinatorDrained: Boolean(localDrain),
      coordinatorOff: localDrain === 'off',
      coordinatorName: localHostName,
      coordinatorId: CONFIG.replicaId,
    },
  );
  const fleetCapacity = anyHostHasCapacity(allHosts) ? { ok: true, reasons: [] } : capacity;
  const mergedFleet = mergeHostSnapshots({ hosts: allHosts, now: started });
  const federation = {
    enabled: mergedFleet.totalHosts > 1,
    totalHosts: mergedFleet.totalHosts,
    staleHosts: mergedFleet.staleHosts,
    fleetCapacityOk: fleetCapacity.ok,
    runnersOnline: fleetRunners.filter((r) => r.ghStatus === 'online').length,
    runnersBusy: fleetRunners.filter((r) => r.ghBusy || r.workingLocally).length,
  };

  // Ordered before deriveDrift because the classifier needs capacity: "every
  // runner is busy" and "the host is saturated" are indistinguishable without
  // it, and only the first is fixed by adding a runner.
  //
  // The lint findings that matter here are the critical ones — unserved and
  // unmatched-label — because those are a structural proof that a job's
  // `runs-on:` can never be satisfied. Recomputed per tick from the cached
  // workflow files, which costs no API calls.
  //
  // Uses fleetRunners so that runners on agent hosts are included in the label
  // map — a remote runner carrying xcode-16 should clear an xcode-16 label
  // check rather than having the classifier report LABEL_MISMATCH.
  //
  // The findings are kept whole, not reduced to a set of repos: each queued run
  // is matched to a finding in its own workflow file and job (lintFindingForRun),
  // so a mismatch in one workflow no longer brands every queued run in the repo.
  const criticalLintFindings = (() => {
    try {
      const byRepo = new Map();
      for (const r of fleetRunners) {
        if (!r.registered) continue;
        if (!byRepo.has(r.repo)) byRepo.set(r.repo, []);
        byRepo.get(r.repo).push({ labels: (r.labels ?? []).map((l) => String(l).toLowerCase()) });
      }
      return lintAll({ files: stmt.workflowFiles.all(), runnersByRepo: byRepo, repos: lintRepoFacts() })
        .filter((f) => f.severity === 'critical');
    } catch {
      // A lint failure must not take the drift view with it. Without these
      // findings the classifier simply loses one input and falls through to
      // its other evidence, which is the right way to degrade.
      return [];
    }
  })();

  // GitHub's runner list sometimes calls a working runner offline. Mark the
  // runners the host shows alive before anything reasons about "offline":
  // the classifier, drift and the verdict all read the mark (lib/state.js).
  markGitHubDisagreement(runners, active);
  const disagreeing = markGitHubDisagreement(fleetRunners, active);
  if (disagreeing !== lastDisagreeing) {
    if (disagreeing) log(`github: ${disagreeing} runner(s) listed offline that the host shows alive: ${fleetRunners.filter((r) => r.ghDisagrees).map((r) => r.name).slice(0, 8).join(', ')}`);
    else if (lastDisagreeing) log('github: runner list agrees with the host again');
    lastDisagreeing = disagreeing;
  }

  const classifyRun = (run, runLabels = queuedJobLabels(run)) => {
    return classifyQueueCause({
      run,
      // Fleet-wide runner list so remote runners count toward busy/idle state.
      runners: fleetRunners,
      // Fleet-wide capacity so a saturated coordinator does not block a
      // repo-capacity diagnosis when an agent has room.
      capacity: fleetCapacity,
      api: gh.rate,
      collector: { lastError: ghError, repoErrors },
      runLabels,
      lintFinding: lintFindingForRun(run, criticalLintFindings, runLabels),
      nightCap: nightCtx,
    });
  };

  const drift = deriveDrift({
    runners, elsewhere, active, repos: repoRoster, now: started, classify: classifyRun,
  });
  // A runner label that names an Xcode its host no longer gives its jobs
  // (Xcode updated or reselected under it). Each host's own runner list,
  // joined to GitHub's labels by exact name: the labels come from the polling
  // above, so this costs no API call.
  try {
    drift.push(...xcodeLabelDrift(xcodeHosts(runners, elsewhere)));
  } catch (err) {
    warn('xcode labels:', err.message);
  }

  // Persist cause TRANSITIONS only, never one row per tick. A run stuck for an
  // hour is one row that changes when the diagnosis changes, which is what makes
  // "how long was this a label mismatch before someone noticed" answerable
  // without keeping a time series of a value that rarely moves.
  for (const run of active) {
    if (run.status !== 'queued') continue;
    try {
      const c = classifyRun(run);
      const prior = stmt.lastQueueEvent.get(run.id);
      if (!prior || prior.cause !== c.cause) {
        if (prior && !prior.resolved_at) stmt.resolveQueueEvent.run(started, prior.id);
        stmt.insertQueueEvent.run(started, run.id, run.repo, c.cause, c.confidence,
          JSON.stringify(c.evidence), c.recommended);
      }
    } catch (err) {
      warn('queue event:', err.message);
    }
  }
  // Close intervals only when GitHub positively reports that run in another
  // state. Absence is not proof: a repo call may have failed or an old run may
  // be outside the recent page.
  const observedNotQueued = new Set(
    allRuns.filter((run) => run.status !== 'queued').map((run) => run.id)
  );
  if (observedNotQueued.size) {
    try {
      for (const row of db.prepare(
        'SELECT id, run_id FROM queue_events WHERE resolved_at IS NULL'
      ).all()) {
        if (observedNotQueued.has(row.run_id)) stmt.resolveQueueEvent.run(started, row.id);
      }
    } catch (err) {
      warn('queue event resolve:', err.message);
    }
  }

  // Before the snapshot is built, so a hold that started seconds ago is in this
  // tick rather than the next one. Reads only bytes appended since last pass.
  try {
    admission.ingest();
  } catch (err) {
    warn('admission ingest:', err.message);
  }

  // Playwright per-test outcomes — non-blocking, appended by job-completed.sh.
  try {
    stage(progress, 'ingest test outcomes');
    await ingestTestOutcomes(db, CONFIG.testOutcomesSpool);
  } catch (err) {
    warn('test outcomes ingest:', err.message);
  }

  await yieldToRequests();
  stage(progress, 'build snapshot');
  // Once per tick: it reads the database, and the snapshot needs it twice.
  const alertState = alerts ? alerts.snapshot() : { disabled: true, open: [], recent: [], channels: {} };
  snapshot = {
    ts: started,
    starting: false,
    host,
    runners,
    elsewhere,
    fleetRunners,
    hosts: mergedFleet.hosts,
    // Per host, what its off switch would cost: the busy jobs that finish
    // first and the repos left with no runner online anywhere else. The
    // confirmation names them, so nobody switches off the only Mac a repo has
    // without being told.
    hostImpact: Object.fromEntries(mergedFleet.hosts.map((h) => [h.id, switchOffImpact(h.id, fleetRunners)])),
    federation,
    active,
    recent,
    repos: repoRoster,
    // Is anything running or kept at GitHub? (lib/billing-guard.js, daily)
    billingGuard: billingGuardView(),
    drift,
    projects: groups.order,
    // Published on every tick, not computed when a button is pressed, so the UI
    // can grey out and explain a scale-up that will be refused instead of
    // offering it and reporting a 409.
    capacity,
    // Fleet-wide capacity for UI display (Capacity tab headroom indicator).
    fleetCapacity,
    // Sizing uses fleet runners so remote runners count toward "have" — a repo
    // already served by an agent runner is not recommended for another one here.
    sizing: sizeFleet({
      runners: fleetRunners,
      active,
      concurrency: concurrencyCache,
      limits: settings.limits(),
      includeUnserved: settings.get('provisionUnserved'),
    }),
    autoscale: {
      ...lastAutoscale,
      enabled: settings.get('autoscale'),
      prewarm: settings.get('prewarm'),
      dryRun: settings.get('autoscaleDryRun'),
    },
    scaleEffect: effectCache,
    // Job admission, from hooks/job-started.sh. Published on every tick because
    // a job being HELD right now is the state an operator most needs to see —
    // an unexplained pause before a job's first step is otherwise invisible.
    admission: admission.summary(),
    alertState,
    api: { ...gh.rate, backoffUntil: gh.backoffUntil || null },
    collector: {
      lastFast: started,
      durationMs: Date.now() - started,
      lastSlow: snapshot.collector?.lastSlow ?? null,
      lastError: ghError,
      // The summary above is for operators; classifiers use this map so one
      // inaccessible repo cannot make every queued job look unknowable.
      repoErrors,
      // Distinct repos, not failed calls. Each repo makes two calls per tick
      // (runners and runs), so publishing failures.length showed 2 for a single
      // repo whose pair both failed — under a label that reads "Repos failing
      // this tick", which is how one broken repo looked like two. The deduped
      // list is already computed above for the message.
      failedRepos: failedRepos.length,
      transientRetries: gh.transientRetries,
      apiUsage: gh.usage,
      apiWindow: { ...gh.window, share: CONFIG.githubShare, limit: gh.rate.limit },
      // GitHub keeps more than one allowance per login (lib/github.js
      // RateWindows); apiWindow above is the tightest of these.
      apiWindows: gh.windows.report(),
      fastMs: currentCadence(active, runners),
      tokenSource: gh.tokenSource ?? null,
      backfill: { ...backfill.progress },
      // `open` counts what is still speaking, not everything still true. A badge
      // reading 6 while the Alerts tab shows two open and four dismissed is a
      // badge nobody trusts a second time; `dismissed` carries the rest so the
      // page can say where they went.
      alerts: alerts
        ? { ...alerts.counts(), channels: alertState.channels }
        : null,
    },
    // Queued-run labels and queue age, surfaced here so the Fleet tab can show
    // concise capacity summaries without separate API calls.
    //
    // Each entry now carries its own diagnosis. Classifying here rather than in
    // the UI means the autoscaler and the screen are reading one verdict: a
    // button that offers to add a runner appears exactly when the autoscaler
    // would have been allowed to add one itself.
    queue: active
      .filter((r) => r.status === 'queued')
      .map((r) => {
        const c = classifyRun(r);
        return {
          id: r.id,
          repo: r.repo,
          project: r.project,
          workflowName: r.workflowName,
          // One queued job's labels, never the union: autoscale sizes a runner
          // from this, and a merged set would advertise labels no single job
          // asked for.
          labels: queuedJobLabels(r) ?? [],
          queuedSinceMs: started - Math.max(
            new Date(r.createdAt).getTime(),
            new Date(r.startedAt ?? r.createdAt).getTime()
          ),
          cause: c.cause,
          confidence: c.confidence,
          evidence: c.evidence,
          recommended: c.recommended,
          actionEligible: c.actionEligible,
          remediation: c.remediation,
        };
      }),
    control: {
      enabled: Boolean(CONFIG.databaseUrl),
      role: ha.isLeader ? 'leader' : 'standby',
      replicaId: CONFIG.replicaId,
      leaderId: ha.leaderId,
      leaderSince: ha.leaderSince,
    },
  };
  try {
    stage(progress, 'night cap');
    snapshot.nightCap = runNightCap(snapshot, runners, started, nightCfg, nightWin, localDrain === 'off');
  } catch (err) {
    warn('night cap:', err.message);
  }
  try {
    const publicRepos = new Set((repoRoster ?? []).filter((r) => r.private === false).map((r) => r.fullName));
    const etas = estimateQueue({
      queue: snapshot.queue, active, baselines: etaBaselines(started), now: started, publicRepos, nightCap: nightCtx,
    });
    for (const q of snapshot.queue) {
      const e = etas.get(q.id);
      if (e) Object.assign(q, { etaStartMs: e.etaStartMs, etaDoneMs: e.etaDoneMs, etaBasis: e.basis });
    }
  } catch (err) {
    warn('queue eta:', err.message);
  }
  try {
    lastFacts = loadFailureFacts(db, started);
    lastVerdict = verdictTracker.observe(snapshot, lastFacts, started);
    snapshot.verdict = lastVerdict.verdict;
  } catch (err) {
    warn('verdict:', err.message);
  }
  await yieldToRequests();
  try {
    stage(progress, 'standby tiers');
    snapshot.tiers = await runTiers(snapshot, runners, started, (run, labels) => classifyRun(run, labels).cause);
  } catch (err) {
    warn('tiers:', err.message);
  }
  if (CONFIG.databaseUrl) {
    stage(progress, 'publish shared snapshot');
    await ha.publishSnapshot(snapshot).catch((err) => warn('publish shared snapshot:', err.message));
  }
  publish();
  await yieldToRequests();

  // Checks on their own clock, raised as alert rows (lib/alerts.js).
  stage(progress, 'periodic alerts');
  snapshot.periodicAlerts = periodicAlerts(started);

  if (alerts) {
    if (CONFIG.databaseUrl) {
      try {
        stage(progress, 'shared dismissals');
        const intents = await ha.listMeta('dismissal.');
        for (const [key, value] of Object.entries(intents)) {
          if (value?.dismissed === false) alerts.restore(key);
          else alerts.dismiss(key);
        }
      } catch (err) {
        warn('shared dismissals:', err.message);
      }
    }
    // Never let a notification failure take down collection: the fleet view is
    // the more important of the two, and a webhook that times out must not stop
    // the next tick from happening. Serializing here also prevents duplicate
    // opens when a slow macOS notification spans two collector ticks.
    const alertSnapshot = snapshot;
    alertRun = alertRun
      .catch(() => {})
      .then(() => alerts.run(alertSnapshot))
      .catch((e) => warn('alerts:', e.message));
  }

  // Pure autoscaling evaluator — records decisions without acting. Every repo
  // with a queued run is evaluated against current capacity. The result goes into
  // autoscale_decisions for the dashboard to show; no registration is triggered.
  try {
    stage(progress, 'evaluate autoscaling');
    await evaluateAutoscaling(snapshot);
  } catch (err) {
    warn('autoscale eval:', err.message);
  }
}

// One step of the standby-tiers controller (lib/tiers.js, docs/design/tiers.md):
// gather its inputs from this tick, decide, and in enforce mode carry out the
// drains and resumes. The primary's own runners are drained here with
// drain-runner.sh; a standby host's are queued as one tiers.drain/tiers.resume
// command for its agent. Every drain is written --by=tiers, and only those are
// ever resumed.
async function runTiers(snap, localRunners, now, causeFor) {
  const primaryId = TIERS.primaryHost ?? LOCAL_HOST_ID;
  const primaryIsLocal = primaryId === LOCAL_HOST_ID;
  const findHost = (id) => hostState.get(id) ?? [...hostState.values()].find((h) => h.name === id) ?? null;
  const primaryHost = primaryIsLocal ? null : findHost(primaryId);
  const staleHostIds = (snap.hosts ?? []).filter((h) => !h.local && (h.stale || h.hostStale)).map((h) => h.id);
  const localNames = new Set(localRunners.map((r) => r.name));
  const standby = TIERS.standbyHosts.map((id) => {
    const h = findHost(id);
    return h
      ? {
        id: h.id, name: h.name, lastHeartbeat: h.lastHeartbeat, memPressure: h.host?.memPressure ?? null, off: Boolean(h.off),
        // Null from an agent too old to report it: unknown, never "blocked".
        cannotAdmit: h.admission?.blocked ?? null,
      }
      : { id, name: id, lastHeartbeat: null, memPressure: null, off: false, cannotAdmit: null };
  });
  // The hook's lanes (FLEET_ADMIT_LANES and their caps and patterns) are read
  // from fleet.env on every step, as the hook reads them for every job: they
  // are not in the plist. A remote primary's are taken to be the same.
  let fleetEnv = {};
  try { fleetEnv = parseEnvFile(readFileSync(join(CONFIG.root, 'fleet.env'), 'utf8')); } catch { /* none */ }
  const laneEnv = { ...process.env, ...fleetEnv };
  const laneCaps = tiersLaneCaps(laneEnv);
  const config = laneCaps ? { ...TIERS, caps: { ...TIERS.caps, ...laneCaps } } : TIERS;
  const lanePatterns = admitLaneSettings(laneEnv);
  const laneCache = new Map();
  const laneOf = (repo, job) => {
    const key = `${repo}\u0000${job}`;
    if (!laneCache.has(key)) {
      laneCache.set(key, admitLaneOf({
        repo, job, ...lanePatterns,
        history: (r, j) => jobClass.lookup({ repo: r, job: j }).class,
      }).lane);
    }
    return laneCache.get(key);
  };
  // Each primary runner's current job: the hook's own lane for it while its
  // newest line is about that run, else GitHub's job on that runner put
  // through the hook's order, else none (heavy in tiers, as in the hook).
  const hookLanes = laneCaps ? admission.currentLanes(primaryIsLocal ? undefined : primaryId) : new Map();
  if (laneCaps && now - tiersRepoLanes.at > 10 * 60_000) {
    try {
      tiersRepoLanes = { at: now, value: admission.repoLanes(primaryIsLocal ? undefined : primaryId, now - 14 * 86_400_000) };
    } catch (err) {
      warn('tiers: repo lanes:', err.message);
      tiersRepoLanes = { at: now, value: tiersRepoLanes.value };
    }
  }
  const jobOn = new Map();
  const runsById = new Map();
  for (const run of snap.active ?? []) {
    runsById.set(run.id, run);
    for (const j of run.jobs ?? []) {
      if (j.runnerName && j.status !== 'completed') jobOn.set(j.runnerName, { repo: run.repo, name: j.name, runId: run.id });
    }
  }
  const runnerLane = (r) => {
    if (!laneCaps || r.hostId !== primaryId || !(r.workingLocally || r.ghBusy)) return null;
    const hook = hookLanes.get(r.name);
    const gh = jobOn.get(r.name);
    if (hook && (!gh || !hook.run || String(hook.run) === String(gh.runId))) return hook.lane === 'light' ? 'light' : 'heavy';
    return gh?.name ? laneOf(gh.repo, gh.name) : null;
  };
  // A queued run's entries: one per label set of its queued self-hosted jobs,
  // each with its own lanes and cause.
  const entriesOf = (q) => {
    const run = runsById.get(q.id);
    return queueEntries(q, run?.jobs, {
      laneOf: laneCaps ? laneOf : null,
      causeOf: run && causeFor ? (labels) => causeFor(run, labels) : null,
    });
  };

  // The coordinator's own hook reads its own fleet.env; so does this.
  const primaryAdmission = primaryIsLocal
    ? admissionBlocker(snap.host ?? {}, admissionSettings({ root: CONFIG.root }))
    : primaryHost?.admission?.blocked ?? null;

  // The night rule's settings, from fleet.env on every step: the night cap's
  // window, zone and maximum, under FLEET_TIERS_NIGHT_MODE.
  const nightCfg = nightCapConfig({ root: CONFIG.root, modeKey: 'FLEET_TIERS_NIGHT_MODE' });
  const nightWin = nightWindow(now, nightCfg);

  const { state, decision } = decideTiers({
    config,
    now,
    state: tiersState,
    primary: {
      id: primaryId,
      lastHeartbeat: primaryIsLocal ? now : primaryHost?.lastHeartbeat ?? null,
      memPressure: primaryIsLocal ? snap.host?.memPressure ?? null : primaryHost?.host?.memPressure ?? null,
      off: primaryIsLocal ? hostDrainState(CONFIG.root) === 'off' : Boolean(primaryHost?.off),
      cannotAdmit: primaryAdmission,
      rungs: primaryRungs(lastVerdict?.verdict, lastVerdict?.runners?.values?.() ?? [], {
        primaryId, primaryIsLocal, staleHostIds,
      }),
    },
    standby,
    runners: (snap.fleetRunners ?? []).map((r) => ({
      name: r.name,
      dirName: r.dirName ?? null,
      repo: r.repo,
      hostId: r.hostId,
      local: localNames.has(r.name),
      labels: r.labels ?? [],
      ghStatus: r.ghStatus,
      ghUnknown: Boolean(r.ghUnknown),
      workingLocally: Boolean(r.workingLocally),
      ghBusy: Boolean(r.ghBusy),
      drainState: r.drainState ?? null,
      drainBy: r.drainBy ?? null,
      ephemeral: Boolean(r.ephemeral),
      lane: runnerLane(r),
    })),
    queue: (snap.queue ?? []).flatMap(entriesOf),
    // The hook's live holders and its per-repo history: what the lane counts
    // are checked against (lib/tiers.js "evidence and self-checks").
    hook: laneCaps ? { runners: Object.fromEntries(hookLanes) } : null,
    repoLanes: laneCaps ? tiersRepoLanes.value : null,
    night: {
      mode: nightCfg.mode,
      active: nightWin.active,
      maxBusy: nightCfg.maxBusy,
      until: nightWin.until,
      window: `${nightWin.start}-${nightWin.end}`,
      timeZone: nightWin.timeZone,
    },
  });

  // Self-checks: a count the hook or GitHub does not back, a phantom Worker, a
  // timer in the future, a lane that shed with no evidence. The decision has
  // already corrected for each; say so loudly, once per change, and keep an
  // alert open so it is seen.
  const checks = [
    ...(decision.violations ?? []).map((v) => ({ key: `${v.id}${v.lane ? `:${v.lane}` : ''}`, line: `${v.id}${v.lane ? ` (${v.lane})` : ''}: ${v.detail}` })),
    ...(decision.healed ?? []).map((h) => ({ key: `healed:${h.lane}`, line: `self-healed (${h.lane}): ${h.detail}` })),
  ];
  const checkSignature = checks.map((c) => c.key).sort().join(',');
  if (checks.length) {
    if (checkSignature !== tiersCheckSignature) {
      warn(`tiers: SELF-CHECK FAILED, corrected: ${checks.map((c) => c.line).join(' | ')}`);
      try {
        stmt.insertEvent.run(now, '(tiers)', null, 'tiers', `self-check: ${checks.map((c) => c.line).join(' | ')}`.slice(0, 2000));
      } catch { /* best-effort */ }
    }
    tiersCheckAlert = {
      at: now,
      finding: {
        key: 'tiers:self-check',
        rule: 'tiers-self-check',
        severity: 'warning',
        title: `Standby tiers corrected its own lane counts (${checks.length})`,
        body: `${checks.map((c) => `- ${c.line}`).join('\n')}\n\nThe controller counted the lanes as the hook and GitHub `
          + 'see them and resumed any runner it had drained on the wrong count. A repeat means a Worker, a hook line or '
          + 'a clock is wrong on the primary: see `tiers: SELF-CHECK` in dashboard/logs/fleetd.log and '
          + 'docs/design/tiers.md "Evidence and self-checks".',
      },
    };
  }
  tiersCheckSignature = checkSignature;

  // A standby replica, or a read-only daemon, decides but never acts.
  const mayAct = !CONFIG.readOnly && (!CONFIG.databaseUrl || ha.isLeader);
  const act = decision.applied && mayAct;
  if (act) tiersState = state;
  else tiersState = { ...state, pending: tiersState?.pending ?? {} };

  const transition = decision.overflow !== (tiersSignature.split('|')[0] || decision.overflow);
  const signature = `${decision.overflow}|${decision.actions.map((a) => `${a.action}:${a.name}`).sort().join(',')}`;
  if (signature !== tiersSignature) {
    const what = decision.actions.length
      ? decision.actions.map((a) => `${a.action} ${a.name}`).join(', ')
      : 'no runner changes';
    const laneLine = Object.entries(decision.lanes)
      .map(([k, l]) => `${k} ${l.running ?? l.busy}/${l.cap}${l.held ? ` +${l.held} held` : ''}`).join(', ');
    const released = decision.release ? Object.keys(decision.release.runners).length : 0;
    const starved = decision.release?.starving?.[0];
    const reservedFor = starved
      ? `, ${starved.lanes.join('+')} reserved for ${String(starved.repo).split('/').pop()} run ${starved.run} (queued ${Math.round(starved.queuedForMs / 60_000)}m)`
      : '';
    log(`tiers[${decision.mode}${act || !decision.actions.length ? '' : ', not applied'}]: overflow ${decision.overflow} — ${decision.reason}; lanes ${laneLine || 'none'}; ${released} slotted${reservedFor}; ${what}`);
    tiersSignature = signature;
  }
  if (transition && TIERS.mode !== 'off') {
    try {
      stmt.insertEvent.run(now, '(tiers)', null, 'tiers', `overflow ${decision.overflow}: ${decision.reason}`);
    } catch { /* event log is best-effort */ }
  }

  // The night rule: one line on every step inside the window, so a night can
  // be read back from fleetd.log step by step; outside it, one line per change
  // (the window closing, the switch moving).
  const nd = decision.night;
  if (nd) {
    const nightSig = `${nd.mode}|${nd.active}|${nd.reason}|${nd.actions.map((a) => `${a.action}:${a.name}`).sort().join(',')}`;
    if ((nd.active && nd.mode !== 'off') || nightSig !== tiersNightSignature) {
      const verb = nd.mode === 'observe' ? 'would ' : '';
      const what = nd.actions.length
        ? nd.actions.map((a) => `${verb}${a.action} ${a.name}`).join(', ')
        : 'no runner changes';
      const notApplied = nd.mode === 'enforce' && nd.actions.length && !act ? ', not applied' : '';
      log(`standby night[${nd.mode}${notApplied}]: ${nd.reason}; ${what}`);
      if (nightSig !== tiersNightSignature) for (const p of nightCfg.problems) warn(`standby night: ${p}`);
      tiersNightSignature = nightSig;
    }
  }

  if (act && decision.actions.length) {
    const remote = new Map();
    for (const a of decision.actions) {
      try {
        stmt.insertEvent.run(now, a.name, a.repo ?? null, 'tiers', `${a.action} (${a.tier}): ${a.reason}`);
      } catch { /* best-effort */ }
      tiersHistory.unshift({ ts: now, ...a });
      if (a.hostId === LOCAL_HOST_ID) {
        tiersLocalChain = tiersLocalChain.then(() => tiersLocal(a)).catch((err) => warn('tiers local:', err.message));
      } else {
        const key = `${a.hostId}\u0000${a.action}`;
        if (!remote.has(key)) remote.set(key, { hostId: a.hostId, action: a.action, names: [] });
        remote.get(key).names.push(a.name);
      }
    }
    tiersHistory.length = Math.min(tiersHistory.length, 40);
    for (const c of remote.values()) {
      const action = `tiers.${c.action}`;
      const args = { names: c.names, by: DRAIN_OWNER };
      const key = `tiers.${c.action}.${c.hostId}.${now}`;
      try {
        if (CONFIG.databaseUrl) await ha.queueCommand(c.hostId, action, args, key);
        else stmt.queueCommand.get(c.hostId, now, action, JSON.stringify(args), key);
      } catch (err) {
        warn(`tiers: could not queue ${action} for ${c.hostId}:`, err.message);
      }
    }
  }

  return {
    ...decision,
    applied: act,
    primary: primaryId,
    standby: TIERS.standbyHosts,
    floorRepos: TIERS.floorRepos,
    primaryOnlyRepos: TIERS.primaryOnlyRepos,
    thresholds: {
      resumeAfterBusyMs: TIERS.resumeAfterBusyMs,
      queueAgeMs: TIERS.queueAgeMs,
      drainAfterQuietMs: TIERS.drainAfterQuietMs,
      starveAfterMs: TIERS.starveAfterMs,
      selfDrainAfterMs: TIERS.selfDrainAfterMs,
      selfResumeAfterMs: TIERS.selfResumeAfterMs,
      selfMinHoldMs: TIERS.selfMinHoldMs,
      selfMinOpenMs: TIERS.selfMinOpenMs,
    },
    deferred: decision.deferred.slice(0, 20),
    history: tiersHistory.slice(0, 20),
  };
}

// One step of the night cap (lib/night-cap.js, docs/admission-and-scaling.md):
// this host's runners only, carried out with drain-runner.sh --by=night-cap on
// the same chain as the tiers controller's drains, so the two never race over
// one runner. Only markers it wrote are ever resumed.
function runNightCap(snap, localRunners, now, config, window, hostOff) {
  const causes = new Map((snap.queue ?? []).map((q) => [q.id, q.cause]));
  const { state, decision } = decideNightCap({
    config,
    window,
    now,
    state: nightCapState,
    hostOff,
    runners: localRunners.map((r) => ({
      name: r.name,
      dirName: r.dirName ?? null,
      repo: r.repo,
      labels: r.labels ?? [],
      ghStatus: r.ghStatus,
      ghUnknown: Boolean(r.ghUnknown),
      workingLocally: Boolean(r.workingLocally),
      ghBusy: Boolean(r.ghBusy),
      drainState: r.drainState ?? null,
      drainBy: r.drainBy ?? null,
      ephemeral: Boolean(r.ephemeral),
    })),
    jobs: queuedJobs(snap.active ?? [], now, causes),
  });

  // A standby replica, or a read-only daemon, decides but never acts.
  const mayAct = !CONFIG.readOnly && (!CONFIG.databaseUrl || ha.isLeader);
  const act = decision.applied && mayAct;
  nightCapState = act ? state : { ...state, pending: nightCapState?.pending ?? {} };

  const signature = `${decision.active}|${decision.actions.map((a) => `${a.action}:${a.name}`).sort().join(',')}`;
  if (signature !== nightCapSignature) {
    const what = decision.actions.length
      ? decision.actions.map((a) => `${a.action} ${a.name}`).join(', ')
      : 'no runner changes';
    log(`night cap[${decision.mode}${act || !decision.actions.length ? '' : ', not applied'}]: ${decision.reason}; ${what}`);
    for (const p of decision.problems) warn(`night cap: ${p}`);
    nightCapSignature = signature;
  }
  if (act && decision.actions.length) {
    for (const a of decision.actions) {
      try {
        stmt.insertEvent.run(now, a.name, a.repo ?? null, 'night-cap', `${a.action}: ${a.reason}`);
      } catch { /* event log is best-effort */ }
      nightCapHistory.unshift({ ts: now, ...a });
      tiersLocalChain = tiersLocalChain.then(() => drainLocal(a, NIGHT_CAP_OWNER, 'night cap')).catch((err) => warn('night cap local:', err.message));
    }
    nightCapHistory.length = Math.min(nightCapHistory.length, 40);
  }
  return {
    ...decision,
    applied: act,
    host: CONFIG.hostName ?? null,
    deferred: decision.deferred.slice(0, 20),
    history: nightCapHistory.slice(0, 20),
  };
}

// drain-runner.sh does the work, as it does for the Drain button: it knows to
// let a busy runner finish its job and refuses a marker somebody else wrote.
function drainLocal(a, by, who) {
  const flag = a.action === 'drain' ? '--drain' : '--resume';
  return new Promise((resolve) => {
    execFile('./scripts/drain-runner.sh', [a.dirName, flag, `--by=${by}`],
      { cwd: CONFIG.root, timeout: 60_000, maxBuffer: 256 * 1024 },
      (err, stdout, stderr) => {
        if (err) warn(`${who}: ${a.action} ${a.name} failed:`, String(stderr || err.message).trim().slice(0, 300));
        resolve();
      });
  });
}

function tiersLocal(a) {
  return drainLocal(a, DRAIN_OWNER, 'tiers');
}

// A drained runner on this host whose service is running anyway is drained
// again, under the owner its marker already names (lib/host-switch.js). One at
// a time and off the tick: each is a launchctl call, and the next tick sees
// the result. It queues behind the controller's own drains and resumes, and
// rereads each marker first, so it never re-drains a runner tiers just resumed.
let drainHoldSeen = new Map();
let drainHoldBusy = false;
function holdLocalDrains(runners, now) {
  if (!CONFIG.holdDrains || CONFIG.readOnly || drainHoldBusy) return;
  const { due, seen } = drainsToReassert({ runners, now, seen: drainHoldSeen });
  drainHoldSeen = seen;
  if (!due.length) return;
  drainHoldBusy = true;
  tiersLocalChain = tiersLocalChain.then(async () => {
    for (const d of due) {
      let marker = null;
      try { marker = readFileSync(join(CONFIG.root, d.dirName, '.drain'), 'utf8'); } catch { /* gone */ }
      if (!markerStillHeld(marker, d.by)) continue;
      await new Promise((resolve) => {
        execFile('./scripts/drain-runner.sh', reassertArgs(d),
          { cwd: CONFIG.root, timeout: 60_000, maxBuffer: 256 * 1024 },
          (err, stdout, stderr) => {
            const out = String(stdout || stderr || err?.message || '').trim().split('\n').pop()?.slice(0, 300) ?? '';
            if (err) warn(`drain hold: ${d.name} is drained but running; re-drain failed:`, out);
            else log(`drain hold: ${d.name} is drained but was running — drained again${d.by ? ` (by=${d.by})` : ''}`);
            try {
              stmt.insertEvent.run(Date.now(), d.name, null, 'drain', `held: drained but running, ${err ? 're-drain failed' : 'drained again'}`);
            } catch { /* event log is best-effort */ }
            resolve();
          });
      });
    }
  }).catch((err) => warn('drain hold:', err.message)).finally(() => { drainHoldBusy = false; });
}

// Poll hard while anything is happening, back off when the fleet is asleep. The
// local Runner.Worker check is what makes this cheap — it answers "is anything
// building" with no API call at all.
function currentCadence(active, runners) {
  const busy = active.length > 0 || runners.some((r) => r.workingLocally || r.ghBusy);
  return Math.max(busy ? CONFIG.fastMs : CONFIG.idleMs, gh.cadenceMs({ share: CONFIG.githubShare }));
}

// Records what an autoscaler WOULD do for each queued repo — purely for
// observability. No runners are added or removed here. Every call writes at most
// one row per repo and is idempotent within the same minute, so the table stays
// small rather than growing 4 rows per minute per queued run.
const lastAutoEvalMinute = new Map();
const insertAutoscaleDecision = db.prepare(
  'INSERT INTO autoscale_decisions (ts, repo, action, reason, dry_run) VALUES (?,?,?,?,1)'
);
async function evaluateAutoscaling(snap) {
  const now = Date.now();
  const minuteKey = Math.floor(now / 60000);
  const limits = autoscaleLimits();
  const runners = buildFleetRunners(snap.runners ?? [], snap.elsewhere ?? [], hostState);
  const capacity = snap.fleetCapacity ?? snap.capacity ?? {};
  const repos = new Set((snap.queue ?? []).map((q) => q.repo));
  const queueCauses = new Map(
    (snap.queue ?? []).map((q) => [q.id, {
      repo: q.repo,
      cause: q.cause,
      confidence: q.confidence,
      actionEligible: q.actionEligible,
    }])
  );
  let lastUpByRepo = {};
  try {
    lastUpByRepo = CONFIG.databaseUrl
      ? await ha.getMeta('autoscale_last_up', {})
      : JSON.parse(getMeta(db, 'autoscale_last_up', '{}')) ?? {};
  } catch {
    lastUpByRepo = {};
  }

  // Shadow decisions use the exact planner that performs live scale-up. Running
  // a second, simplified policy here previously produced "proposed" rows for
  // actions the real scaler would refuse on labels, federation or cooldown.
  for (const repo of repos) {
    if (lastAutoEvalMinute.get(repo) === minuteKey) continue;
    lastAutoEvalMinute.set(repo, minuteKey);

    const plan = planScaleUp({
      sizing: (snap.sizing ?? []).filter((row) => row.repo === repo),
      capacity,
      runners,
      active: (snap.active ?? []).filter((run) => run.repo === repo),
      lastUpByRepo,
      limits,
      now,
      queueCauses,
    });
    const action = plan.act ? 'proposed' : 'refused';
    const reason = plan.act
      ? `${plan.mode ?? 'sustained'}: ${plan.reason}; remaining deficit ${plan.deficit ?? 0}`
      : plan.reason;
    try {
      insertAutoscaleDecision.run(now, repo, action, reason);
    } catch { /* table may not exist on a very old db — migrations run at startup but race is possible */ }
  }
}

// Which refs of a repo are worth linting.
//
// GitHub runs the workflow file from the ref that triggered the run, so the only
// file worth checking is one that some ref actually executes. That set comes from
// the local runs table rather than the API: it costs nothing, and it is the
// record of what really ran on this fleet.
//
// Push events only. A pull_request run's head_branch is the PR's own branch —
// 188 distinct ones for one repo in 30 days, all transient. Pushes land on
// the handful of long-lived branches, which is also the set someone can still
// fix. Requiring two pushes drops the single-push leftovers (a stale
// ci/… branch), and semver-looking refs are dropped because a finding against an
// immutable tag is not actionable.
const TAGLIKE = /^v?\d+\.\d+/;

function activeRefsFor(repo, defaultBranch) {
  const rows = stmt.pushedRefs.all(repo, new Date(Date.now() - 30 * 86400000).toISOString());
  const refs = [];
  for (const r of rows) {
    if (!r.head_branch || TAGLIKE.test(r.head_branch)) continue;
    refs.push(r.head_branch);
    if (refs.length >= 4) break;
  }
  // The default branch is always linted even with no pushes in the window: it is
  // the branch a new PR is opened against, so a finding there is the one most
  // likely to matter next.
  if (defaultBranch && !refs.includes(defaultBranch)) refs.unshift(defaultBranch);
  return refs.length ? refs : ['__default__'];
}

async function slowTick() {
  try {
    return await slowTickSteps();
  } finally {
    slowStage = null;
  }
}

async function slowTickSteps() {
  const started = Date.now();
  slowStage = 'posture';
  refreshPosture();
  slowStage = 'roster';
  // The owner's non-archived repos as of this tick, or null when the roster
  // refresh failed. Workflow files for anything outside it are dropped below.
  let liveRepos = null;
  try {
    const owned = await gh.ownedRepos();
    liveRepos = new Set(owned.filter((r) => !r.archived).map((r) => r.full_name));
    const withRunners = new Set(dirsCache.map((d) => d.repo));
    const roster = [];
    for (const r of owned) {
      if (r.archived) {
        // Recorded, not just skipped. A repo archived after the roster first saw
        // it otherwise stays `archived = 0` in this table forever, and its cached
        // workflow files keep the lint reporting "no runner is registered" for a
        // repo GitHub will never run (a web repo archived when its product moved
        // to a single repo, still reported CRITICAL weeks later).
        // workflows is null so the existing count is kept without an API call.
        stmt.upsertRepo.run(r.full_name, r.name, 1, b(r.private), r.pushed_at, null,
          b(withRunners.has(r.full_name)), Date.now());
        continue;
      }
      let workflows = null;
      try {
        workflows = await gh.workflowCount(r.full_name);
      } catch {
        workflows = null;
      }
      const entry = {
        fullName: r.full_name,
        name: r.name,
        project: groups.of(r.full_name),
        archived: Boolean(r.archived),
        private: Boolean(r.private),
        pushedAt: r.pushed_at,
        workflows: workflows ?? 0,
        hasRunner: withRunners.has(r.full_name),
        defaultBranch: r.default_branch ?? null,
      };
      roster.push(entry);
      stmt.upsertRepo.run(entry.fullName, entry.name, b(entry.archived), b(entry.private),
        entry.pushedAt, entry.workflows, b(entry.hasRunner), Date.now());
      db.prepare('UPDATE repos SET default_branch = ? WHERE full_name = ?')
        .run(entry.defaultBranch, entry.fullName);
    }
    repoRoster = roster.filter((r) => r.workflows > 0 || r.hasRunner);
    // A newly discovered repo can be the second member that brings a group into
    // existence, so the grouping is rebuilt now and the roster re-stamped with
    // it. Without this the new group appears on the next fast tick for runners
    // and runs, but not for the repo list, until the next roster refresh — the
    // same repo filed under two different headings in one page.
    refreshGroups();
    refreshConcurrency();
    for (const r of repoRoster) r.project = groups.of(r.fullName);
    log(`roster: ${repoRoster.length} repos with workflows, ${withRunners.size} served here`);
    log(`groups: ${groups.order.filter((g) => g !== 'other').join(', ') || 'none inferred'}`);
  } catch (err) {
    warn('roster refresh failed:', err.message);
  }

  // Shadow scoring. In its own try block because it is the least important thing
  // in this tick: losing an hour of forecast evaluation delays the gate, while a
  // throw here would cost the roster refresh above it.
  slowStage = 'forecast score';
  try {
    await scoreForecasts();
  } catch (err) {
    warn('forecast scoring:', err.message);
  }

  // Workflow YAML for the lint screen. One listing per branch, ETag'd, and a
  // download only for a file whose sha changed (lib/workflow-cache.js), so a
  // refresh with nothing changed costs almost no rate limit.
  slowStage = 'workflow files';
  try {
    let held = 0;
    let fetched = 0;
    let dropped = 0;
    // Repos to reconcile: those the roster says have workflows, UNION those we
    // already hold files for. The union matters — a repo whose LAST workflow is
    // deleted drops to zero in the roster, and iterating the roster alone would
    // skip it forever, leaving the lint reporting on a file nobody can see.
    const cachedRepos = db.prepare('SELECT DISTINCT repo FROM workflow_files').all().map((r) => r.repo);
    const archived = new Set(
      db.prepare('SELECT full_name FROM repos WHERE archived = 1').all().map((r) => r.full_name)
    );
    const forget = (repo) => {
      for (const row of db.prepare('SELECT path, ref FROM workflow_files WHERE repo = ?').all(repo)) {
        stmt.deleteWorkflowFile.run(repo, row.path, row.ref);
        dropped++;
      }
    };

    // Repos no longer on the owner's roster are dropped without being listed.
    // A deleted repo would 404 below, but a renamed or transferred one still
    // answers under its old name through GitHub's redirect, so its files were
    // kept and linted under a name the roster no longer has.
    const gone = new Set(reposToPrune({ cachedRepos, liveRepos }));
    for (const repo of gone) {
      log(`workflow cache: ${repo} is no longer on the roster, dropping its cached workflow files`);
      forget(repo);
    }
    const toCheck = [...new Set([
      ...repoRoster.filter((r) => r.workflows > 0).map((r) => r.fullName),
      ...cachedRepos,
    ])].filter((repo) => !gone.has(repo));

    for (const repo of toCheck) {
      // An archived repo cannot run workflows; its files are dropped rather than
      // refreshed, so nothing downstream reads them.
      if (archived.has(repo)) {
        forget(repo);
        continue;
      }
      let list;
      try {
        list = await gh.workflowList(repo);
      } catch (err) {
        // A 404 or 410 is not transient: the repo was deleted (or renamed away
        // from this name). Without this its cached files were re-checked and
        // kept forever, linted under a name that no longer exists. Anything else
        // must not be read as "this repo has no workflows" and wipe its cache:
        // skip the repo entirely and try again next tick.
        if (repoIsGone(err)) {
          warn(`workflow list ${repo}: ${err.status}, dropping its cached workflow files`);
          forget(repo);
          continue;
        }
        warn(`workflow list ${repo}: ${err.message}`);
        continue;
      }
      const defaultBranch = stmt.defaultBranchOf.get(repo)?.default_branch ?? null;
      const refs = activeRefsFor(repo, defaultBranch);
      const refArg = (ref) => (ref === '__default__' ? null : ref);
      const { files, keep, downloaded } = await workflowFilesFor({
        list,
        refs,
        held: stmt.workflowFilesOf.all(repo),
        listDir: (ref) => gh.directory(repo, '.github/workflows', refArg(ref)),
        fetchFile: (path, ref) => gh.fileContent(repo, path, refArg(ref)),
      });
      const seen = new Set(keep.map((r) => JSON.stringify([r.path, r.ref])));
      for (const f of files) {
        stmt.upsertWorkflowFile.run(repo, f.path, f.ref, f.name, f.sha, f.content, Date.now(),
          b(f.ref === defaultBranch || f.ref === '__default__'));
        seen.add(JSON.stringify([f.path, f.ref]));
      }
      held += files.length + keep.length;
      fetched += downloaded;
      // Drop rows for (path, ref) pairs that no longer exist — a deleted
      // workflow, or a branch that has stopped being pushed to and is no longer
      // in the active set. Otherwise the lint keeps reporting a file nobody can
      // see, on a branch nobody uses.
      for (const row of db.prepare('SELECT path, ref FROM workflow_files WHERE repo = ?').all(repo)) {
        if (!seen.has(JSON.stringify([row.path, row.ref]))) {
          stmt.deleteWorkflowFile.run(repo, row.path, row.ref);
          dropped++;
        }
      }
    }
    log(`workflow cache: ${held} files, ${fetched} downloaded, ${dropped} dropped`);
  } catch (err) {
    warn('workflow cache:', err.message);
  }

  slowStage = 'runner dir sizes';
  try {
    const sizes = await dirSizes(dirsCache.map((d) => d.dir));
    for (const [dir, kb] of sizes) {
      const d = dirsCache.find((x) => x.dir === dir);
      if (d) db.prepare('UPDATE runner_state SET work_kb = ? WHERE name = ?').run(kb, d.name);
    }
  } catch (err) {
    warn('dir sizing failed:', err.message);
  }

  // Reading 29 small files is slow-loop work, and the answer only changes when
  // somebody runs scripts/install-hooks.sh.
  slowStage = 'hook install check';
  try {
    admission.countInstalled(dirsCache);
  } catch (err) {
    warn('hook install check:', err.message);
  }

  snapshot.collector.lastSlow = started;
  setMeta(db, 'last_slow_tick', started);
  // The roster and the sizes only reach the UI through a snapshot, and the next
  // one is up to 45s away on an idle fleet. Rebuild now so a repo you created a
  // minute ago appears when the roster notices it, not a poll later.
  slowStage = null;
  await fastTick().catch((e) => warn('post-slow fast tick:', e.message));
  slowStage = 'billing';

  // Optional billing probe — called after fastTick so it does not hold up the
  // snapshot, and only if the operator has set a billing org/user.
  const billingOrg = settings.get('billingOrg');
  if (billingOrg) {
    try {
      const result = await gh.billingUsage(billingOrg);
      if (result.unavailable) {
        log(`billing: unavailable for ${billingOrg} (${result.reason}) — token may lack billing scope`);
        db.prepare(`INSERT INTO billing_snapshots (ts, raw) VALUES (?, ?)
          ON CONFLICT(ts) DO NOTHING`)
          .run(Math.floor(started / 1000) * 1000,
            JSON.stringify({ unavailable: true, reason: result.reason }));
      } else if (result.data && !result.cached) {
        const d = result.data;
        // GitHub's consolidated billing endpoint structure varies by plan; extract
        // what we can and store the raw payload for future use.
        const minutesUsed = d.total_minutes_used ?? d.included_minutes?.used ?? null;
        const minutesLimit = d.included_minutes?.total ?? null;
        const storageGb = d.total_gb_used != null ? d.total_gb_used / 1024 : null;
        const storageLimitGb = d.included_storage_gb ?? null;
        db.prepare(`INSERT OR REPLACE INTO billing_snapshots
          (ts, minutes_used, minutes_limit, storage_gb, storage_limit_gb, raw)
          VALUES (?, ?, ?, ?, ?, ?)`)
          .run(Math.floor(started / 1000) * 1000, minutesUsed, minutesLimit,
            storageGb, storageLimitGb, JSON.stringify(d));
        log(`billing: ${minutesUsed ?? '?'} min used`);
      }
    } catch (err) {
      warn(`billing probe for ${billingOrg}:`, err.message);
    }
  }

  // The billing guard, once a day. Not awaited: it is ~2 calls per private
  // repo, and the next slow tick should not wait on them.
  maybeBillingGuard().catch((err) => warn('billing guard:', err.message));
}

// --------------------------------------------------------------------- server

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.ico': 'image/x-icon' };

// Security headers added to every response (both API and static).
// The dashboard is intentionally loopback-only by default; these headers defend
// the case where an operator forwards the port or binds to a LAN interface.
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  // Read routes stay unauthenticated on loopback (by design), so no
  // strict-transport-security — the dashboard is http only.
  // Content-Security-Policy is kept permissive: the UI uses inline scripts and
  // styles from the same origin, and tightening it would require a nonce build
  // step we do not have. Operators who forward to LAN should add a reverse
  // proxy that sets a stricter CSP.
};

function json(res, body, status = 200, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(text);
}

async function serveStatic(res, urlPath) {
  const rel = normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^(\.\.[/\\])+/, '');
  const file = join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC) || !existsSync(file)) {
    res.writeHead(404, { ...SECURITY_HEADERS, 'content-type': 'text/plain' });
    return res.end('not found');
  }
  const body = await readFile(file);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    ...(rel === '/sw.js' ? { 'service-worker-allowed': '/' } : {}),
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-cache',
  });
  res.end(body);
}

// owner/repo for an artifact folder's name, from the repositories the fleet
// tracks, so a run folder can link to its run log. Null when two owners hold
// the name or the fleet does not know it.
function artifactRepo(name) {
  const want = String(name).toLowerCase();
  const hits = (snapshot.repos ?? []).filter((r) => r.fullName?.split('/')[1]?.toLowerCase() === want);
  return hits.length === 1 ? hits[0].fullName : null;
}

// Rejected Host values are logged so an operator who reaches the dashboard by a
// name we did not discover sees why, rather than only a 421 in the browser.
// Throttled per host so a scanner cannot fill the log.
const rejectedHostLog = new Map();
function logRejectedHost(host) {
  const now = Date.now();
  if (now - (rejectedHostLog.get(host) ?? 0) < 10 * 60 * 1000) return;
  if (rejectedHostLog.size > 200) rejectedHostLog.clear();
  rejectedHostLog.set(host, now);
  warn(`refused request for unrecognised Host "${host}" — if that is a real name for this machine, add it to FLEET_ALLOWED_HOSTS`);
}

// What /api/v1 and /mcp need from a request: who sent it, its body, and a
// signal that fires when the caller hangs up, so a long-poll stops at its
// next tick. Returns { error } instead when the request is refused.
async function programRequest(req, res) {
  const who = principalFor(req);
  if (who.error) return { error: who.error };
  let body = '';
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // Same rule as the UI's write routes: a page in another tab cannot set
    // Authorization, and this closes what is left.
    const origin = sameOrigin(req, authConfig());
    if (!origin.ok) return { error: { status: origin.status, code: 'cross_origin', message: origin.error, hint: null } };
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16384) return { error: { status: 413, code: 'too_large', message: 'body too large', hint: null } };
    }
  }
  const gone = new AbortController();
  res.on('close', () => gone.abort());
  return { principal: who.principal, body, signal: gone.signal };
}

const server = http.createServer(async (req, res) => {
  // DNS-rebinding defence: a browser request must carry a Host we recognise as
  // our own. Agent routes are exempt — they are bearer-authenticated machine
  // calls that a rebinding page cannot make without the token, and agents
  // address the coordinator by whatever name their fleet.env was given.
  const path = (req.url ?? '/').split('?')[0];
  lastRequestPath = path;
  if (!path.startsWith('/api/host/')) {
    const hostCheck = await ensureHostAllowed(req);
    if (!hostCheck.ok) {
      logRejectedHost(String(req.headers.host ?? ''));
      return json(res, { error: hostCheck.error }, hostCheck.status);
    }
  }
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === ARTIFACTS_PREFIX || url.pathname.startsWith(`${ARTIFACTS_PREFIX}/`)) {
    try {
      return await handleArtifacts(req, res, url, {
        root: CONFIG.artifactsRoot,
        rootLabel: CONFIG.artifactsRoot.replace(os.homedir(), '~'),
        githubRepo: artifactRepo,
      });
    } catch (err) {
      warn('artifacts:', err.message);
      if (!res.headersSent) return json(res, { error: 'could not read the artifact' }, 500);
      return res.destroy();
    }
  }

  if (url.pathname === API_PREFIX || url.pathname.startsWith(`${API_PREFIX}/`)) {
    const v1 = { 'fleet-api-version': '1' };
    const r = await programRequest(req, res);
    if (r.error) return json(res, { error: r.error }, r.error.status, v1);
    const out = await handleApi({ method: req.method, url, ...r }, API_CONTEXT);
    if (res.destroyed) return;
    return json(res, out.body, out.status, out.headers);
  }

  if (url.pathname === '/mcp') {
    const r = await programRequest(req, res);
    if (r.error) return json(res, { error: r.error }, r.error.status);
    const out = await handleMcp({ method: req.method, headers: req.headers, ...r }, API_CONTEXT);
    if (res.destroyed) return;
    if (!out.body) {
      res.writeHead(out.status, SECURITY_HEADERS);
      return res.end();
    }
    return json(res, out.body, out.status, out.headers);
  }

  if (url.pathname === '/api/access') {
    const ctx = viewerContext(req);
    return json(res, {
      via: ctx.via,
      tailscaleUser: ctx.tailscaleUser,
      urls: reachableUrls(CONFIG.port, { bindHost: CONFIG.host }),
      host: CONFIG.host,
      port: CONFIG.port,
      readOnly: CONFIG.readOnly,
      publicUrl: publicServer ? `${PUBLIC_URL}/mcp` : null,
    });
  }

  if (url.pathname === '/api/state') return json(res, snapshot);

  if (url.pathname === '/metrics') {
    const now = Date.now();
    const remotes = remoteHosts();
    const staleHosts = remotes.filter((h) =>
      !h.lastHeartbeat || now - h.lastHeartbeat > STALE_HEARTBEAT_MS
    ).length;
    const body = renderPrometheusMetrics(snapshot, {
      now,
      collectorStaleMs: CONFIG.collectorStaleMs,
      hostCount: 1 + remotes.length,
      hostStaleCount: staleHosts,
    });
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'cache-control': 'no-store',
    });
    return res.end(body);
  }

  if (url.pathname === '/api/glance') return json(res, currentGlance());

  if (url.pathname === '/api/posture') {
    if (!postureCache || url.searchParams.get('refresh') === '1') await refreshPosture();
    return json(res, postureCache ?? { items: [], open: 0 });
  }

  // The closed-PR sweep's switches and what its last pass found (or, in dry
  // run, would cancel). Readable without a token, like /api/settings.
  if (url.pathname === '/api/sweeps/closed-prs') return json(res, prSweep.status());

  if (url.pathname === '/api/timeline') {
    const days = Math.min(Math.max(Number(url.searchParams.get('days') ?? 7) || 7, 1), 30);
    return json(res, timeline(db, { days, cores: snapshot.host?.cores ?? null }));
  }

  if (url.pathname === '/api/stream') {
    const glance = url.searchParams.get('view') === 'glance';
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // Tells nginx-style proxies not to buffer the stream into silence.
      'x-accel-buffering': 'no',
    });
    res.write(`data: ${JSON.stringify(glance ? currentGlance() : snapshot)}\n\n`);
    const set = glance ? glanceClients : clients;
    set.add(res);
    // Comment frames keep the connection from being reaped by anything in the
    // middle during a quiet fleet.
    const beat = setInterval(() => {
      try { res.write(': keepalive\n\n'); } catch { /* closed */ }
    }, 25000);
    req.on('close', () => { clearInterval(beat); set.delete(res); });
    return;
  }

  if (url.pathname === '/api/runner') {
    const name = url.searchParams.get('name');
    const localRunner = snapshot.runners.find((x) => x.name === name);
    const r = localRunner
      ?? snapshot.fleetRunners?.find((x) => x.name === name)
      ?? [...hostState.values()].flatMap((host) =>
        (host.runners ?? []).map((runner) => ({
          ...runner,
          hostId: host.id,
          hostName: host.name,
          hostStale: Date.now() - (host.lastHeartbeat ?? 0) > STALE_HEARTBEAT_MS,
        }))
      ).find((x) => x.name === name);
    if (!r) return json(res, { error: 'unknown runner' }, 404);
    const events = localRunner
      ? db.prepare('SELECT ts, kind, detail FROM runner_events WHERE name = ? ORDER BY ts DESC LIMIT 30').all(name)
      : [];
    // `status` matters as much as `conclusion`: an in-progress job has no
    // conclusion and no duration, and without the status it renders as "– · –".
    const jobs = db.prepare(`SELECT id, repo, name, status, conclusion, started_at, completed_at,
                                    duration_ms, html_url
                             FROM jobs WHERE runner_name = ? ORDER BY started_at DESC LIMIT 20`).all(name);

    // Per-runner utilization derived from the same job history analytics use.
    // Kept outside analytics() so the drawer can show it without opening a tab.
    const sinceMs = Date.now() - 7 * 86400000;
    const sinceIso = new Date(sinceMs).toISOString();
    const utilRows = db.prepare(`
      SELECT COUNT(*) AS job_count,
             SUM(CASE WHEN conclusion = 'failure' OR conclusion = 'timed_out' THEN 1 ELSE 0 END) AS failures,
             SUM(duration_ms) AS total_ms,
             MAX(started_at) AS last_job_at
      FROM jobs
      WHERE runner_name = ? AND started_at >= ? AND id > 0 AND runner_name IS NOT NULL`).get(name, sinceIso);

    // Disk used by this runner's work directory (persisted by the slow loop).
    const workKb = db.prepare('SELECT work_kb FROM runner_state WHERE name = ?').get(name)?.work_kb ?? null;

    const diagRaw = localRunner ? diagTail(r.dir) : null;
    return json(res, {
      runner: r,
      remote: !localRunner,
      events,
      jobs,
      // Redact before serving even on loopback: the same policy as bundle.js.
      // The runner _diag can contain Authorization headers and token fragments
      // from failed API calls, and the dashboard is often port-forwarded over SSH
      // to a laptop where the browser is less tightly controlled than the host.
      diag: diagRaw ? { ...diagRaw, tail: redact(diagRaw.tail ?? '') } : diagRaw,
      // Parsed counts alongside the verbatim tail. The tail answers "what did
      // this runner last say"; this answers "is it logging errors at all",
      // which is the question you have before you know which runner to open.
      diagSummary: localRunner ? diagSummary(r.dir) : null,
      versions: localRunner
        ? versionReport(r)
        : (r.version ? { active: r.version } : null),
      utilization: {
        days: 7,
        jobCount: utilRows?.job_count ?? 0,
        failureCount: utilRows?.failures ?? 0,
        totalMs: utilRows?.total_ms ?? null,
        lastJobAt: utilRows?.last_job_at ?? null,
        workKb,
      },
    });
  }

  // Token-gated: a bundle is redacted and allowlisted, but it is still a dump of
  // one runner's configuration and recent history, and that is not something to
  // serve to an unauthenticated caller.
  if (url.pathname === '/api/runner/bundle') {
    const auth = authorizeRequest(req);
    if (!auth.ok) return json(res, { error: auth.error }, auth.status);
    const name = url.searchParams.get('name');
    const r = snapshot.runners.find((x) => x.name === name);
    if (!r) return json(res, { error: 'unknown runner' }, 404);

    const events = db.prepare(
      'SELECT ts, kind, detail FROM runner_events WHERE name = ? ORDER BY ts DESC LIMIT 50'
    ).all(name);
    const jobs = db.prepare(`SELECT name, status, conclusion, started_at, created_at, duration_ms
                             FROM jobs WHERE runner_name = ? ORDER BY started_at DESC LIMIT 20`).all(name);

    const summary = diagSummary(r.dir);
    const tail = diagTail(r.dir, 200);
    const bundle = buildBundle({
      runner: r,
      host: snapshot.host ?? {},
      events,
      jobs,
      diag: summary ? { ...summary, tail: tail?.tail ?? null } : null,
    });

    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'content-disposition': `attachment; filename="${bundle.filename}"`,
      'cache-control': 'no-store',
    });
    return res.end(bundle.text);
  }

  if (url.pathname === '/api/history') {
    const repo = url.searchParams.get('repo');
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 100), 500);
    const rows = repo
      ? db.prepare(`SELECT * FROM runs WHERE repo = ? ORDER BY run_started_at DESC LIMIT ?`).all(repo, limit)
      : db.prepare(`SELECT * FROM runs ORDER BY run_started_at DESC LIMIT ?`).all(limit);
    return json(res, rows);
  }

  if (url.pathname === '/api/queue-history') {
    const hours = Math.min(Math.max(Number(url.searchParams.get('hours') ?? 24), 1), 24 * 90);
    const repo = url.searchParams.get('repo');
    const runIdRaw = url.searchParams.get('runId');
    const runId = runIdRaw == null ? null : Number(runIdRaw);
    if (runIdRaw != null && !Number.isInteger(runId)) {
      return json(res, { error: 'runId must be an integer' }, 400);
    }
    const clauses = ['ts >= ?'];
    const args = [Date.now() - hours * 60 * 60 * 1000];
    if (repo) {
      clauses.push('repo = ?');
      args.push(repo);
    }
    if (runId != null) {
      clauses.push('run_id = ?');
      args.push(runId);
    }
    args.push(500);
    try {
      const rows = db.prepare(`
        SELECT id, ts, run_id, repo, cause, confidence, evidence, recommended, resolved_at
        FROM queue_events
        WHERE ${clauses.join(' AND ')}
        ORDER BY ts DESC
        LIMIT ?`).all(...args);
      return json(res, { hours, repo: repo ?? null, runId, rows });
    } catch (err) {
      return json(res, { error: err.message }, 500);
    }
  }

  if (url.pathname === '/api/analytics') {
    const days = Math.min(Math.max(Number(url.searchParams.get('days') ?? 30), 1), 365);
    // How many runners serve each repo, so the second-runner verdict can say
    // "you already have two and they cannot help" rather than only "one would".
    const runnersByRepo = new Map();
    for (const r of snapshot.runners) {
      if (!r.registered) continue;
      runnersByRepo.set(r.repo, (runnersByRepo.get(r.repo) ?? 0) + 1);
    }
    try {
      return json(res, analytics(db, { days, runnersByRepo }));
    } catch (err) {
      warn('analytics:', err.message);
      return json(res, { error: err.message }, 500);
    }
  }

  if (url.pathname === '/api/billing') {
    try {
      const latest = db.prepare(
        'SELECT ts, minutes_used, minutes_limit, storage_gb, storage_limit_gb, raw FROM billing_snapshots ORDER BY ts DESC LIMIT 1'
      ).get();
      if (!latest) return json(res, { available: false, reason: 'no data yet' });
      let rawParsed = null;
      try { rawParsed = JSON.parse(latest.raw ?? 'null'); } catch { /* ignore */ }
      if (rawParsed?.unavailable) {
        return json(res, { available: false, reason: rawParsed.reason });
      }
      return json(res, {
        available: true,
        ts: latest.ts,
        minutesUsed: latest.minutes_used,
        minutesLimit: latest.minutes_limit,
        storageGb: latest.storage_gb,
        storageLimitGb: latest.storage_limit_gb,
        // Usage fractions for UI meters, null when the limit is unknown.
        minutesFrac: latest.minutes_used != null && latest.minutes_limit
          ? latest.minutes_used / latest.minutes_limit : null,
      });
    } catch (err) {
      warn('billing api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  }

  if (url.pathname === '/api/billing-guard') return json(res, billingGuardResult ?? billingGuardView());

  if (url.pathname === '/api/autoscale') {
    try {
      const decisions = db.prepare(
        'SELECT ts, repo, action, reason FROM autoscale_decisions ORDER BY ts DESC LIMIT 50'
      ).all();
      return json(res, { decisions, capacity: snapshot.capacity, sizing: snapshot.sizing });
    } catch (err) {
      warn('autoscale api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  }

  if (url.pathname === '/api/admission') {
    try {
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 60) || 60, 500);
      return json(res, {
        ...admission.summary(),
        recent: admission.recent(limit),
      });
    } catch (err) {
      warn('admission api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  }

  // The lane hooks/job-started.sh should put a job in: { class, p50Ms, p90Ms,
  // n, timeoutS }; timeoutS (the job's timeout-minutes in seconds, or null)
  // and p90Ms set how long the hook may hold it.
  // Read-only, from this database's own history; cheap and cached.
  if (url.pathname === '/api/job-class') {
    try {
      const cls = jobClass.lookup({
        repo: url.searchParams.get('repo'),
        job: url.searchParams.get('job'),
        shortS: url.searchParams.get('short_s'),
      });
      let timeoutS = null;
      try {
        timeoutS = jobTimeouts.lookup(cls.repo, cls.job, url.searchParams.get('workflow'));
      } catch (err) { warn('job-class timeout:', err.message); }
      return json(res, { ...cls, timeoutS });
    } catch (err) {
      if (!err.status) warn('job-class api:', err.message);
      return json(res, { error: err.message }, err.status ?? 500);
    }
  }

  // Host load1 p50/p90 by busy runners, for tuning the heavy-lane limit
  // (`cockpit load`).
  if (url.pathname === '/api/load-by-busy') {
    try {
      return json(res, {
        ...loadByBusy(db, { days: url.searchParams.get('days') ?? 7, hostId: CONFIG.replicaId }),
        cores: os.cpus().length,
        lanes: admission.summary().lanes,
      });
    } catch (err) {
      warn('load-by-busy api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  }

  // Tonight's nightly dispatches and their runs (lib/nightly.js).
  if (url.pathname === '/api/nightly') {
    try {
      return json(res, nightly());
    } catch (err) {
      warn('nightly api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  }

  // The CI speed plan's measures over a window (lib/speed.js): `cockpit speed`.
  if (url.pathname === '/api/speed') {
    try {
      const until = url.searchParams.get('until');
      const pins = url.searchParams.get('refresh') === '1' ? lanePins.refresh() : lanePins.current();
      return json(res, {
        ...speedMeasures(db, {
          days: url.searchParams.get('days') ?? 14,
          until: until ? (Date.parse(until) || Number(until) || Date.now()) : Date.now(),
        }),
        lanePins: pins,
      });
    } catch (err) {
      warn('speed api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  }

  if (url.pathname === '/api/run-status') {
    try {
      return json(res, await runStatus.lookup(url.searchParams.get('repo'), url.searchParams.get('run')));
    } catch (err) {
      if (!err.status) warn('run-status api:', err.message);
      return json(res, { error: err.message }, err.status ?? 502);
    }
  }

  // Whether a held job's run belongs to a PR carrying the priority label
  // (hooks/common.sh, PRIORITY LANE): { priority, pr, label }.
  if (url.pathname === '/api/job-priority') {
    try {
      return json(res, await jobPriority.lookup(
        url.searchParams.get('repo'), url.searchParams.get('run'), url.searchParams.get('label'),
      ));
    } catch (err) {
      if (!err.status) warn('job-priority api:', err.message);
      return json(res, { error: err.message }, err.status ?? 502);
    }
  }

  if (url.pathname === '/api/repo') {
    const name = url.searchParams.get('name');
    if (!name) return json(res, { error: 'name required' }, 400);
    try {
      return json(res, repoDetail(db, name, { days: 30 }));
    } catch (err) {
      warn('repoDetail:', err.message);
      return json(res, { error: err.message }, 500);
    }
  }

  // The catalogue is readable without a token: knowing which buttons exist is
  // not the same as being able to press them, and the UI needs it to render.
  if (url.pathname === '/api/actions') {
    return json(res, {
      readOnly: CONFIG.readOnly,
      actions: Object.entries(ACTIONS).map(([id, a]) => ({
        id, label: a.label, danger: a.danger, confirm: a.confirm ?? null,
      })),
      recent: db.prepare(
        'SELECT ts, action, args, command, exit_code, ok, output FROM action_log ORDER BY ts DESC LIMIT 25'
      ).all(),
    });
  }

  // Readable without a token, like /api/actions: seeing the current thresholds
  // is how you understand why a scale-up was refused, and that is diagnosis
  // rather than control. Writing needs the token.
  if (url.pathname === '/api/settings' && req.method === 'GET') {
    const values = settings.all();
    const meta = settings.meta();
    return json(res, {
      readOnly: CONFIG.readOnly,
      envOnly: ENV_ONLY,
      settings: Object.entries(SETTINGS_SCHEMA).map(([key, spec]) => ({
        key,
        label: spec.label,
        type: spec.type,
        value: values[key],
        default: spec.default,
        min: spec.min ?? null,
        max: spec.max ?? null,
        // Which of the three layers this value came from. Without it, "why is
        // this 8 when the plist says 3" has no answer visible anywhere.
        source: meta[key]?.source ?? 'default',
        updatedAt: meta[key]?.updatedAt ?? null,
      })),
    });
  }

  if (url.pathname === '/api/settings' && req.method === 'POST') {
    if (CONFIG.readOnly) return json(res, { error: 'this daemon is running read-only' }, 403);
    const auth = authorizeRequest(req);
    if (!auth.ok) return json(res, { error: auth.error }, auth.status);

    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16384) return json(res, { error: 'body too large' }, 413);
    }
    let parsed;
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      return json(res, { error: 'malformed JSON' }, 400);
    }

    try {
      // reset removes the row so the environment or default applies again,
      // which is not the same as writing the default value back.
      const value = parsed.reset ? settings.reset(parsed.key) : settings.set(parsed.key, parsed.value);
      if (CONFIG.databaseUrl) {
        await ha.setMeta(
          `setting.${parsed.key}`,
          parsed.reset ? { __fleetReset: true } : value
        );
      }
      log(`setting ${parsed.key} = ${JSON.stringify(value)}${parsed.reset ? ' (reset)' : ''}`);
      // Grouping and capacity are read on the next tick; force one so the change
      // is visible immediately rather than up to 45 seconds later.
      if (ha.isLeader) fastTick().catch(() => {});
      else refreshStandbySnapshot().catch(() => {});
      return json(res, { ok: true, key: parsed.key, value });
    } catch (err) {
      return json(res, { error: err.message }, 400);
    }
  }

  if (url.pathname === '/api/action' && req.method === 'POST') {
    if (CONFIG.readOnly) return json(res, { error: 'this daemon is running read-only' }, 403);

    const auth = authorizeRequest(req);
    if (!auth.ok) return json(res, { error: auth.error }, auth.status);

    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16384) return json(res, { error: 'body too large' }, 413);
    }

    let parsed;
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      return json(res, { error: 'malformed JSON' }, 400);
    }

    const def = Object.prototype.hasOwnProperty.call(ACTIONS, parsed.action)
      ? ACTIONS[parsed.action]
      : null;
    if (!def) return json(res, { error: `unknown action: ${parsed.action}` }, 404);

    const args = parsed.args ?? {};
    try {
      return json(res, await runAction(parsed.action, args, principalFor(req).principal?.name ?? null));
    } catch (err) {
      const status = err instanceof ActionError ? err.status : 500;
      return json(res, { ok: false, error: err.message }, status);
    }
  }

  if (url.pathname === '/api/lint') {
    // Label sets come from every runner GitHub knows about for the repo, not
    // just the ones on this host: a repo whose `release` jobs are served by a
    // runner on another machine would otherwise have a perfectly good workflow
    // reported as unmatched.
    const runnersByRepo = new Map();
    const addRunner = (repo, labels) => {
      if (!runnersByRepo.has(repo)) runnersByRepo.set(repo, []);
      runnersByRepo.get(repo).push({ labels: (labels ?? []).map((l) => String(l).toLowerCase()) });
    };
    for (const r of snapshot.runners) if (r.registered) addRunner(r.repo, r.labels);
    for (const e of snapshot.elsewhere) addRunner(e.repo, e.labels);

    const repoFacts = lintRepoFacts();
    // Archived and no-longer-owned repos are not linted, so they are not
    // counted as checked either.
    const files = stmt.workflowFiles.all().filter((f) => isLintableRepo(repoFacts, f.repo));
    try {
      const findings = lintAll({ files, runnersByRepo, repos: repoFacts });
      return json(res, {
        // `files` counts distinct workflow files; `checks` counts file×ref pairs
        // actually linted. Reporting only the latter as "files" would claim 54
        // workflows exist when there are 27 on two branches each.
        files: new Set(files.map((f) => `${f.repo}\n${f.path}`)).size,
        checks: files.length,
        refs: [...new Set(files.map((f) => f.ref))].filter((r) => r && r !== '__default__').sort(),
        repos: new Set(files.map((f) => f.repo)).size,
        findings,
      });
    } catch (err) {
      warn('lint:', err.message);
      return json(res, { error: err.message }, 500);
    }
  }

  if (url.pathname === '/api/concurrency') {
    const runnersByRepo = new Map();
    for (const r of snapshot.runners) {
      if (r.registered) {
        if (!runnersByRepo.has(r.repo)) runnersByRepo.set(r.repo, []);
        runnersByRepo.get(r.repo).push(r);
      }
    }
    const files = stmt.workflowFiles.all();
    const limits = settings.limits();
    try {
      const findings = adviseAll({
        files,
        runnersByRepo,
        hostCap: limits.maxTotalRunners ?? 16,
        perRepoCap: limits.maxInstancesPerRepo,
      });
      return json(res, { findings });
    } catch (err) {
      warn('concurrency-advisor:', err.message);
      return json(res, { error: err.message }, 500);
    }
  }

  if (url.pathname === '/api/queue-causes') {
    // Classify why each queued run is not being picked up.
    const fleetRunners = buildFleetRunners(
      snapshot.runners ?? [], snapshot.elsewhere ?? [], hostState
    );
    markGitHubDisagreement(fleetRunners, snapshot.active ?? []);
    const lintFindings = (() => {
      try {
        const runnersByRepo = new Map();
        for (const r of fleetRunners) if (r.registered) {
          if (!runnersByRepo.has(r.repo)) runnersByRepo.set(r.repo, []);
          runnersByRepo.get(r.repo).push({ labels: r.labels.map((l) => l.toLowerCase()) });
        }
        return lintAll({ files: stmt.workflowFiles.all(), runnersByRepo, repos: lintRepoFacts() });
      } catch { return []; }
    })();
    // Whole findings, matched per run by workflow file and job labels.
    const causes = classifyQueuedRuns({
      ...snapshot,
      runners: fleetRunners,
      capacity: snapshot.fleetCapacity ?? snapshot.capacity,
    }, lintFindings.filter((f) => f.severity === 'critical'));
    return json(res, { causes: Object.fromEntries(causes) });
  }

  // Host federation. Agents POST here; nothing polls them, so no host needs an
  // inbound port. See dashboard/agent.js.
  if (url.pathname === '/api/host/heartbeat' && req.method === 'POST') {
    if (!bearerToken(req)) return json(res, { error: 'missing bearer token' }, 401);
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      // Larger than the settings limit because a heartbeat carries every runner
      // on the host, but still bounded — a buggy agent must not be able to make
      // the coordinator hold an unbounded string.
      if (raw.length > 512 * 1024) return json(res, { error: 'body too large' }, 413);
    }
    let body;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      return json(res, { error: 'malformed JSON' }, 400);
    }

    const name = String(body?.name ?? '').trim();
    if (!name || name.length > 128) return json(res, { error: 'name is required' }, 400);
    const hostId = String(body?.id ?? name).trim();
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(hostId)) {
      return json(res, { error: 'id must contain only letters, numbers, dot, underscore, or dash' }, 400);
    }
    const auth = authorizeHost(req, hostId);
    if (!auth.ok) return json(res, { error: auth.error }, auth.status);
    // 256, not 64: an agent host reports every runner it has, and a former
    // coordinator (ultra, 80 runners when forge took over on 2026-11-24) is far
    // past 64. The body cap above still bounds the request.
    if (!Array.isArray(body.runners) || body.runners.length > MAX_HOST_RUNNERS) {
      return json(res, { error: `runners must be an array of at most ${MAX_HOST_RUNNERS}` }, 400);
    }

    const now = Date.now();
    const hostVitalsIn = body.host ?? {};
    try {
      stmt.upsertHost.run(
        hostId,
        String(hostVitalsIn.hostname ?? name),
        String(hostVitalsIn.platform ?? ''),
        String(body.fleetRoot ?? ''),
        now, now,
        String(body.version ?? 1),
        JSON.stringify(body.labels ?? []),
        JSON.stringify({
          id: hostId,
          name,
          runners: body.runners,
          host: hostVitalsIn,
          capacity: body.capacity ?? null,
          admission: body.admission ?? null,
          xcode: body.xcode ?? null,
          repos: body.repos ?? [],
          // Persisted with the rest so a coordinator restart does not put a
          // deliberately drained host back into rotation the moment it comes up,
          // before that host's next heartbeat has had a chance to say otherwise.
          drained: Boolean(body.drained),
          off: Boolean(body.off),
        })
      );
      stmt.insertHeartbeat.run(
        hostId, now,
        num(hostVitalsIn.load1), num(hostVitalsIn.memFreePct), num(hostVitalsIn.diskFreeGb),
        body.runners.length,
        body.runners.filter((r) => r?.ghBusy || r?.workingLocally).length
      );
      hostState.set(hostId, {
        id: hostId,
        name,
        lastHeartbeat: now,
        labels: body.labels ?? [],
        runners: body.runners,
        repos: body.repos ?? [],
        host: body.host ?? {},
        capacity: body.capacity ?? null,
        admission: body.admission ?? null,
        xcode: body.xcode ?? null,
        runnerCount: body.runners.length,
        version: body.version ?? 1,
        drained: Boolean(body.drained),
        off: Boolean(body.off),
      });
      if (CONFIG.databaseUrl) await ha.upsertHost(hostId, body, now);
    } catch (err) {
      warn('host heartbeat:', err.message);
      return json(res, { error: 'could not record heartbeat' }, 500);
    }

    // Queued commands ride back on the response, which is what lets the
    // coordinator drive a host that has no inbound port.
    let commands = [];
    try {
      const claimed = CONFIG.databaseUrl
        ? await ha.claimCommands(hostId, now)
        : claimLocalCommands(hostId, now);
      for (const c of claimed) {
        const args = typeof c.args === 'string' ? JSON.parse(c.args ?? '{}') : (c.args ?? {});
        try {
          if (c.action === 'runner.register') {
            args.token = await gh.registrationToken(args.repo);
          } else if (c.action === 'runner.deregister') {
            args.token = await gh.removalToken(args.repo);
          }
        } catch (err) {
          // Release a claim that never reached the host. A later heartbeat can
          // retry after a transient GitHub or rate-limit failure without
          // storing the short-lived token or consuming a delivery attempt.
          if (CONFIG.databaseUrl) await ha.releaseCommandClaim(c.id);
          else stmt.releaseCommandClaim.run(c.id);
          warn(`host command token ${c.id}:`, err.message);
          continue;
        }
        commands.push({
          id: c.id,
          key: c.idempotency_key ?? null,
          action: c.action,
          args,
        });
      }
    } catch (err) {
      warn('host commands:', err.message);
    }

    // Admission decisions made on that host. Its hooks write NDJSON locally,
    // exactly as here, and the agent ships the lines that are new since its
    // last accepted heartbeat. Acknowledged by count so the agent advances its
    // read offset only when they landed: an older coordinator that ignores the
    // field sends no count, and the lines are offered again next time.
    let admissionAccepted;
    if (Array.isArray(body.admissionLines)) {
      try {
        admission.ingestLines(body.admissionLines.slice(0, 2000), hostId);
        admissionAccepted = Math.min(body.admissionLines.length, 2000);
      } catch (err) {
        warn(`admission lines from ${hostId}:`, err.message);
      }
    }

    // Playwright outcomes that host's job hooks spooled (hooks/job-completed.sh),
    // acknowledged by count the same way. Without this, a test run on any host
    // but the coordinator never reached test_outcomes.
    let testOutcomesAccepted;
    if (Array.isArray(body.testOutcomeLines)) {
      try {
        testOutcomesAccepted = ingestShippedOutcomes(db, body.testOutcomeLines).accepted;
      } catch (err) {
        warn(`test outcomes from ${hostId}:`, err.message);
      }
    }

    return json(res, {
      ok: true,
      commands,
      ...(admissionAccepted != null ? { admissionAccepted } : {}),
      ...(testOutcomesAccepted != null ? { testOutcomesAccepted } : {}),
    });
  }

  if (url.pathname === '/api/host/results' && req.method === 'POST') {
    if (!bearerToken(req)) return json(res, { error: 'missing bearer token' }, 401);
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 512 * 1024) return json(res, { error: 'body too large' }, 413);
    }
    let body;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      return json(res, { error: 'malformed JSON' }, 400);
    }

    const host = String(body?.host ?? '').trim();
    if (!host) return json(res, { error: 'host is required' }, 400);
    const auth = authorizeHost(req, host);
    if (!auth.ok) return json(res, { error: auth.error }, auth.status);
    const results = Array.isArray(body?.results) ? body.results : [];
    const now = Date.now();
    let recorded = 0;
    for (const r of results.slice(0, 64)) {
      const commandId = Number(r?.id);
      if (!Number.isSafeInteger(commandId) || commandId <= 0) continue;
      try {
        const command = CONFIG.databaseUrl
          ? await ha.commandById(commandId)
          : stmt.commandById.get(commandId);
        if (!command || command.host_id !== host) {
          warn(`host result ${commandId}: command does not belong to ${host}`);
          continue;
        }
        if (command.status !== 'sent') {
          warn(`host result ${commandId}: refusing completion from status ${command.status}`);
          continue;
        }
        const resultText = String(r.error ?? r.output ?? '').slice(0, 4000);
        const completed = CONFIG.databaseUrl
          ? await ha.completeCommand(commandId, Boolean(r.ok), resultText, now)
          : stmt.completeCommand.run(now, r.ok ? 'done' : 'failed', resultText, commandId).changes === 1;
        if (!completed) continue;
        recorded++;
        if (r.ok && command.action === 'runner.register') {
          const args = typeof command.args === 'string'
            ? JSON.parse(command.args ?? '{}')
            : (command.args ?? {});
          let lastUpByRepo = {};
          try {
            lastUpByRepo = JSON.parse(getMeta(db, 'autoscale_last_up', '{}')) ?? {};
          } catch { /* start a clean cooldown map */ }
          const nextCooldowns = recordScaleUpMeta(lastUpByRepo, {
            repo: args.repo,
            role: args.cooldown?.role ?? null,
            mode: args.cooldown?.mode ?? 'sustained',
          }, now);
          if (CONFIG.databaseUrl) await ha.setMeta('autoscale_last_up', nextCooldowns);
          lastAutoscale = {
            at: now,
            action: command.action,
            acted: true,
            host,
            reason: `remote registration completed for ${args.repo}`,
            mode: args.cooldown?.mode ?? 'sustained',
          };
        }
      } catch (err) {
        warn('host result:', err.message);
      }
    }
    return json(res, { ok: true, recorded });
  }

  if (url.pathname === '/api/hosts') {
    await syncHaHosts().catch((err) => warn('shared hosts route:', err.message));
    // The local host is included as a first-class member rather than as a special
    // case. A federated view where "this machine" is rendered differently is a
    // view that has to be read twice.
    const local = {
      id: LOCAL_HOST_ID,
      name: `${CONFIG.hostName} (this machine)`,
      local: true,
      lastHeartbeat: snapshot.ts ?? Date.now(),
      labels: CONFIG.hostLabels,
      runners: snapshot.runners ?? [],
      repos: [...new Set((snapshot.runners ?? []).map((r) => r.repo))],
      host: snapshot.host ?? {},
      capacity: snapshot.capacity ?? null,
      runnerCount: (snapshot.runners ?? []).length,
      // Read here rather than cached on the snapshot: a host-level drain is a
      // file somebody just created by hand, and the point of it is to take effect
      // now rather than on the next tick.
      drained: Boolean(hostDrainState(CONFIG.root)),
      off: hostDrainState(CONFIG.root) === 'off',
    };
    const merged = mergeHostSnapshots({ hosts: [local, ...remoteHosts()] });
    for (const h of merged.hosts) h.impact = snapshot.hostImpact?.[h.id] ?? null;

    // Recent placement decisions for the Hosts tab. Operators need to see why
    // a host was chosen or refused, and which commands are in-flight.
    let recentPlacements = [];
    let pendingCommands = [];
    try {
      recentPlacements = CONFIG.databaseUrl
        ? await ha.recentPlacements(50)
        : stmt.recentPlacements.all();
      pendingCommands = CONFIG.databaseUrl
        ? await ha.recentCommands(20)
        : db.prepare(
            "SELECT host_id, action, status, ts, started_at, attempts FROM host_commands "
            + "WHERE status IN ('pending','sent') ORDER BY ts DESC LIMIT 20"
          ).all();
    } catch { /* table may not exist on a very old db; degrade gracefully */ }

    return json(res, {
      ...merged,
      // Federation is off unless an agent has actually reported. Said explicitly
      // so a single-host fleet does not present an empty Hosts tab as a problem.
      federated: hostState.size > 0,
      staleHeartbeatMs: STALE_HEARTBEAT_MS,
      recentPlacements,
      pendingCommands,
    });
  }

  // Read-only, and bounded on both axes: at most 90 days of history and at most
  // 8 runners per repo in a scenario. A simulation is a replay over a table this
  // daemon already holds, but it is still the one endpoint where a caller
  // chooses how much work to do, so the limits are not optional.
  if (url.pathname === '/api/simulate') {
    const days = Math.min(Math.max(Number(url.searchParams.get('days') ?? 30), 1), 90);
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const jobs = db.prepare(`
      SELECT id, repo, started_at, queued_ms, duration_ms FROM jobs
      WHERE started_at >= ? AND queued_ms IS NOT NULL AND duration_ms IS NOT NULL
      ORDER BY started_at`).all(since);

    // Current shape, from the live fleet.
    const current = new Map();
    for (const r of snapshot.runners ?? []) {
      if (!r.registered) continue;
      current.set(r.repo, (current.get(r.repo) ?? 0) + 1);
    }

    // The proposal. `?add=repo:n` overrides one repo; with nothing given, the
    // sizing recommendation is used, which makes the default view "what would
    // happen if I did what the Capacity tab suggests".
    const proposed = new Map(current);
    const addParams = url.searchParams.getAll('add');
    if (addParams.length) {
      for (const spec of addParams) {
        const idx = spec.lastIndexOf(':');
        if (idx < 1) continue;
        const repo = spec.slice(0, idx);
        const n = Number(spec.slice(idx + 1));
        if (!current.has(repo) || !Number.isInteger(n)) continue;
        proposed.set(repo, Math.min(Math.max(n, 0), 8));
      }
    } else {
      for (const row of snapshot.sizing ?? []) {
        if (row.delta > 0) proposed.set(row.repo, Math.min(row.want, 8));
      }
    }

    const limits = settings.limits();
    try {
      const out = compareScenarios(jobs, current, proposed, {
        hostCap: limits.maxTotalRunners ?? 16,
        idleTtlMs: limits.idleTtlMs,
      });
      return json(res, {
        days,
        jobsConsidered: jobs.length,
        currentCounts: Object.fromEntries(current),
        proposedCounts: Object.fromEntries(proposed),
        ...out,
        // Said explicitly because the numbers look identical to the measured
        // ones on the Analytics tab and they are not the same thing: these come
        // from replaying real arrivals against a fleet shape that never existed.
        note: 'Replay of real job arrivals and durations against a hypothetical runner count. '
          + 'Queue waits are simulated; job durations are measured.',
      });
    } catch (err) {
      warn('simulate:', err.message);
      return json(res, { error: err.message }, 500);
    }
  }

  if (url.pathname === '/api/forecast') {
    const hoursAhead = Math.min(Math.max(Number(url.searchParams.get('hours') ?? 12), 1), 48);
    const days = Math.min(Math.max(Number(url.searchParams.get('days') ?? 60), 7), 180);
    const since = new Date(Date.now() - days * 86400000).toISOString();
    try {
      const jobs = db.prepare(`
        SELECT id, repo, started_at, queued_ms, duration_ms FROM jobs
        WHERE started_at >= ? AND duration_ms IS NOT NULL
        ORDER BY started_at`).all(since);

      const baseline = buildBaseline(jobs);
      const schedules = extractSchedules(stmt.workflowFiles.all());
      const predictions = forecastDemand({ baseline, schedules, hoursAhead });

      // The gate, reported alongside the predictions rather than hidden. Nothing
      // acts on a forecast until this passes, and showing the numbers is what
      // lets the operator decide whether to believe them.
      const evals = db.prepare(
        'SELECT predicted_peak, actual_peak, false_positive FROM forecast_evals ORDER BY ts DESC LIMIT 500'
      ).all();
      const gate = evaluateGate(evals);

      return json(res, {
        hoursAhead,
        historyDays: days,
        weeksCovered: baseline.weeksCovered,
        bucketsLearned: baseline.buckets.size,
        schedulesFound: schedules.length,
        predictions,
        gate,
        shadowMode: !settings.get('prewarm'),
        prewarmEnabled: settings.get('prewarm'),
        note: settings.get('prewarm')
          ? 'Pre-warming is enabled, but acts only after this evidence gate passes and every planner guard succeeds.'
          : 'Forecasts are shadow-only: they are recorded and scored, and nothing acts on them. '
            + 'Pre-warming stays locked until the gate below passes.',
      });
    } catch (err) {
      warn('forecast:', err.message);
      return json(res, { error: err.message }, 500);
    }
  }

  // ------------------------------------------------------------------ pairing
  // POST /api/pair/start — authenticated call from an already-authed session.
  // Returns a 6-digit code and a URL the remote device can scan as a QR code.
  if (url.pathname === '/api/pair/start' && req.method === 'POST') {
    if (CONFIG.readOnly) return json(res, { error: 'read-only mode' }, 403);
    const pairAuth = authorizeRequest(req);
    if (!pairAuth.ok) return json(res, { error: pairAuth.error }, pairAuth.status);
    // Optional { scopes }: a code for a chat tool's OAuth sign-in can grant
    // less than a browser pairing does. Only a session holding every scope
    // may hand out every scope.
    let scopes = null;
    let startBody = '';
    for await (const chunk of req) {
      startBody += chunk;
      if (startBody.length > 1024) return json(res, { error: 'body too large' }, 413);
    }
    if (startBody.trim()) {
      let parsed;
      try { parsed = JSON.parse(startBody); } catch { return json(res, { error: 'malformed JSON' }, 400); }
      if (parsed.scopes != null) {
        scopes = parseScopes(parsed.scopes);
        if (!scopes) return json(res, { error: 'scopes must be a comma-separated list of read, act, act:danger' }, 400);
      }
    }
    const pairer = principalFor(req).principal;
    if (pairer && !ALL_SCOPES.every((s) => pairer.scopes.includes(s))) {
      return json(res, { error: 'only the master token or a fully scoped device can start a pairing' }, 403);
    }
    const code = createPairingCode({ scopes });
    const target = pairingUrl(req, { port: CONFIG.port, bindHost: CONFIG.host });
    return json(res, {
      code,
      url: `${target.url}/#pair=${code}`,
      alternatives: target.alternatives.map((u) => `${u}/#pair=${code}`),
      warning: target.warning,
      expiresAt: Date.now() + PAIRING_CODE_TTL_MS,
    });
  }

  // POST /api/pair — the remote device submits its pairing code.
  // Rate-limited; no token, since getting one is the point. The Origin check
  // still applies so a page in another tab cannot spend guesses for someone.
  if (url.pathname === '/api/pair' && req.method === 'POST') {
    if (CONFIG.readOnly) return json(res, { error: 'read-only mode' }, 403);
    const pairOrigin = sameOrigin(req, authConfig());
    if (!pairOrigin.ok) return json(res, { error: pairOrigin.error }, pairOrigin.status);
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1024) return json(res, { error: 'body too large' }, 413);
    }
    let parsed;
    try { parsed = JSON.parse(body || '{}'); } catch { return json(res, { error: 'malformed JSON' }, 400); }
    const ip = clientAddress(req);
    const result = exchangeCode(CONFIG.deviceTokensFile, parsed.code, parsed.name ?? 'device', ip);
    if (result.error) {
      if (result.rateLimited) warn(`pairing: rate limit hit (client ${ip})`);
      return json(res, { error: result.error }, result.rateLimited ? 429 : 403);
    }
    log(`device paired: ${result.name} (client ${ip})`);
    return json(res, { ok: true, token: result.token, name: result.name });
  }

  // GET /api/devices — list paired devices (auth required)
  if (url.pathname === '/api/devices' && req.method === 'GET') {
    const devAuth = authorizeRequest(req);
    if (!devAuth.ok) return json(res, { error: devAuth.error }, devAuth.status);
    return json(res, { devices: listDevices(CONFIG.deviceTokensFile) });
  }

  // POST /api/devices/revoke — revoke a device token (auth required)
  if (url.pathname === '/api/devices/revoke' && req.method === 'POST') {
    if (CONFIG.readOnly) return json(res, { error: 'read-only mode' }, 403);
    const devAuth = authorizeRequest(req);
    if (!devAuth.ok) return json(res, { error: devAuth.error }, devAuth.status);
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1024) return json(res, { error: 'body too large' }, 413);
    }
    let parsed;
    try { parsed = JSON.parse(body || '{}'); } catch { return json(res, { error: 'malformed JSON' }, 400); }
    const revoked = revokeDevice(CONFIG.deviceTokensFile, parsed.key);
    if (!revoked) return json(res, { error: 'device not found' }, 404);
    log(`device revoked: key=${parsed.key}`);
    return json(res, { ok: true });
  }

  if (url.pathname === '/api/alerts') {
    if (!alerts) return json(res, { disabled: true, open: [], recent: [], channels: {} });
    if (CONFIG.databaseUrl && !ha.isLeader && snapshot.alertState) {
      return json(res, snapshot.alertState);
    }
    return json(res, alerts.snapshot());
  }

  // No token from the machine the daemon runs on. Dismissing changes what this
  // page and the notifier tell you; it starts nothing and stops nothing — so a
  // prompt to go and run `./fleetctl.sh token` buys
  // nothing that reading the same alert on the same page had not already given
  // away, and it costs the one thing this control needs, which is being one
  // click. From anywhere else the token still applies, because hiding alerts on
  // a dashboard other people are reading is a different act. Either way the
  // Origin check runs: without a token it is the only thing standing between
  // this route and a page in another tab.
  if ((url.pathname === '/api/alerts/dismiss' || url.pathname === '/api/alerts/restore')
      && req.method === 'POST') {
    if (!alerts) return json(res, { error: 'alerting is disabled (FLEET_ALERTS=0)' }, 409);
    if (CONFIG.readOnly) return json(res, { error: 'this daemon is running read-only' }, 403);
    const origin = sameOrigin(req, { port: CONFIG.port, host: CONFIG.host });
    if (!origin.ok) return json(res, { error: origin.error }, origin.status);
    if (!isLocalRequest(req)) {
      const auth = authorizeRequest(req);
      if (!auth.ok) return json(res, { error: auth.error }, auth.status);
    }

    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16384) return json(res, { error: 'body too large' }, 413);
    }
    let parsed;
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      return json(res, { error: 'malformed JSON' }, 400);
    }

    const key = typeof parsed.key === 'string' ? parsed.key : '';
    if (!key) return json(res, { error: 'key is required' }, 400);

    if (url.pathname === '/api/alerts/restore') {
      if (CONFIG.databaseUrl) {
        await ha.setMeta(`dismissal.${key}`, { dismissed: false, at: Date.now() });
        if (!ha.isLeader) return json(res, { ok: true, key, queued: true });
      }
      if (!alerts.restore(key)) return json(res, { error: `${key} is not a dismissed open alert` }, 404);
      log(`restored ${key}`);
      return json(res, { ok: true, key });
    }

    if (CONFIG.databaseUrl) {
      const known = (snapshot.alertState?.open ?? []).some((a) => a.key === key);
      if (!ha.isLeader && !known) return json(res, { error: `${key} is not an open alert` }, 404);
      await ha.setMeta(`dismissal.${key}`, { dismissed: true, at: Date.now() });
      if (!ha.isLeader) return json(res, { ok: true, key, queued: true, dismissed_at: Date.now() });
    }
    const dismissed = alerts.dismiss(key);
    if (!dismissed) return json(res, { error: `${key} is not an open alert` }, 404);
    return json(res, { ok: true, ...dismissed });
  }

  // `ok` answers "is this daemon still collecting", not "is it still serving".
  // Those came apart once: the fast loop stopped for 65 minutes while the HTTP
  // server went on handing out the frozen snapshot, and because ok was derived
  // from `starting` alone it read true the entire time — so the fleet view was
  // an hour stale, every alert in it was fiction, and nothing said so.
  //
  // The status stays 200 on purpose. fleetctl.sh and the screenshot tools use
  // `curl -fsS` and `res.ok` to mean "the daemon answered", which is still true
  // and still worth distinguishing from a daemon that is down.
  if (url.pathname === '/api/health') {
    const ageMs = snapshot.ts ? Date.now() - snapshot.ts : null;
    const stale = ageMs !== null && ageMs > CONFIG.collectorStaleMs;
    const role = ha.isLeader ? 'leader' : 'standby';
    // The slow loop also runs fastTick directly, which kept the snapshot fresh
    // enough to read healthy for 19 hours while the fast loop itself was dead
    // (2026-10-06). A fast loop that has run out of ticks to abandon is down,
    // whatever the snapshot's age says.
    const fastLoop = ha.isLeader ? fastGuard.state() : null;
    const fastStuck = Boolean(fastLoop && fastLoop.abandonedPending >= CONFIG.fastMaxAbandoned);
    return json(res, {
      ok: !snapshot.starting && !stale && !fastStuck,
      servingOk: true,
      collectorOk: ha.isLeader ? !snapshot.starting && !stale && !fastStuck : null,
      fastLoop,
      // Blocks of the event loop past a second since start, the worst and the
      // newest with what was running (lib/loop-lag.js).
      loopLag: loopLag.state(),
      role,
      replicaId: CONFIG.replicaId,
      leaderId: ha.leaderId ?? snapshot.control?.leaderId ?? null,
      leaderSince: ha.leaderSince,
      ts: snapshot.ts,
      ageMs,
      stale,
      collectorStaleMs: CONFIG.collectorStaleMs,
      runners: (snapshot.runners ?? []).length,
      drift: (snapshot.drift ?? []).filter((d) => d.severity !== 'info').length,
      lastError: stale
        ? `collector stalled — no completed tick for ${Math.round(ageMs / 1000)}s`
        : snapshot.collector?.lastError ?? null,
    });
  }

  if (url.pathname === '/api/leader') {
    return json(res, {
      enabled: Boolean(CONFIG.databaseUrl),
      replicaId: CONFIG.replicaId,
      role: ha.isLeader ? 'leader' : 'standby',
      leaderId: ha.leaderId ?? snapshot.control?.leaderId ?? CONFIG.replicaId,
      leaderSince: ha.leaderSince,
    });
  }

  return serveStatic(res, url.pathname);
});

const PUBLIC_URL = CONFIG.publicPort ? parsePublicUrl(CONFIG.publicUrl) : null;
const publicServer = PUBLIC_URL && !CONFIG.readOnly
  ? http.createServer(createPublicHandler({
    oauth: createOAuth({
      publicUrl: PUBLIC_URL,
      clientsFile: CONFIG.oauthClientsFile,
      redeemCode,
      issueGrant: (grant) => addToken(CONFIG.deviceTokensFile, { ...grant, kind: 'oauth' }),
      refreshGrant: (token, opts) => refreshGrant(CONFIG.deviceTokensFile, token, opts),
      revokeGrant: (key) => revokeDevice(CONFIG.deviceTokensFile, key),
    }),
    authenticate: (token) => {
      const d = deviceTokenEntry(CONFIG.deviceTokensFile, token);
      if (d?.kind !== 'oauth') return null;
      return { id: `oauth:${d.key}`, name: d.name, kind: 'oauth', scopes: d.scopes ?? [] };
    },
    mcp: (request) => handleMcp(request, API_CONTEXT),
  }))
  : null;

// ---------------------------------------------------------------------- start

async function main() {
  log(`fleetd starting — root=${CONFIG.root} db=${CONFIG.db}`);
  await ha.start(({ isLeader }) => {
    if (isLeader) {
      fastTick().catch((err) => warn('promotion fast tick:', err.message));
    } else {
      refreshStandbySnapshot().catch((err) => warn('standby snapshot:', err.message));
    }
  });
  if (CONFIG.databaseUrl) {
    try {
      await syncHaSettings();
    } catch (err) {
      warn('shared settings:', err.message);
    }
  }
  try {
    await gh.resolveToken();
    log(`github token resolved from ${gh.tokenSource}`);
  } catch (err) {
    warn(err.message);
    warn('continuing — local state will still be collected, GitHub state will be empty');
  }

  // Listen before collecting, not after. The first fast tick fans out across
  // every repo and takes seconds; doing it first means the page is refused
  // during exactly the window where someone is reloading it wondering why the
  // dashboard is down. The UI renders the `starting` snapshot meanwhile.
  // Host allowlist first, so the very first request is judged against it.
  // The Tailscale/Bonjour lookup is not awaited: a hung tailscale CLI must not
  // hold up startup, and a request that arrives by a name the lookup has not
  // produced yet waits on it inside ensureHostAllowed anyway.
  initAllowedHosts(CONFIG.allowedHosts);
  const identity = refreshNetworkIdentity({ port: CONFIG.port, force: true }).catch(() => {});
  // Tailscale can come up, rename, or start serving after we did.
  setInterval(() => {
    refreshNetworkIdentity({ port: CONFIG.port, force: true }).catch(() => {});
  }, 5 * 60 * 1000).unref();

  await new Promise((resolve) => {
    server.listen(CONFIG.port, CONFIG.host, () => {
      log(`listening on http://${CONFIG.host}:${CONFIG.port}`);
      resolve();
    });
  });
  if (publicServer) {
    publicServer.on('error', (err) => warn(`public listener on 127.0.0.1:${CONFIG.publicPort}:`, err.message));
    publicServer.listen(CONFIG.publicPort, '127.0.0.1', () => {
      log(`public MCP listener on http://127.0.0.1:${CONFIG.publicPort}, published as ${PUBLIC_URL}/mcp`);
    });
  } else if (CONFIG.publicPort) {
    warn(CONFIG.readOnly
      ? 'FLEET_PUBLIC_PORT is ignored in read-only mode'
      : `FLEET_PUBLIC_PORT is set but FLEET_PUBLIC_URL "${CONFIG.publicUrl}" is not an https origin — public listener off`);
  }
  identity.then(() => {
    for (const { label, url } of reachableUrls(CONFIG.port, { bindHost: CONFIG.host })) {
      log(`reachable via ${label}: ${url}`);
    }
    if (CONFIG.host === '127.0.0.1') {
      log(`loopback only — for LAN access: ./fleetctl.sh remote lan on (or ssh -L ${CONFIG.port}:localhost:${CONFIG.port} your-runner-host)`);
    }
  });

  // Before the first tick, so the first page served already has sizing on it.
  // The slow loop refreshes this afterwards; without it here, the sizing panel
  // would show history-free recommendations for up to fifteen minutes after a
  // restart, which reads as the feature being broken rather than warming up.
  // Awaited, not run here: it is built on the read worker.
  await refreshConcurrency();

  // Remote hosts, restored from their newest heartbeat. Without this a
  // coordinator restart shows an empty fleet until every agent's next beat, which
  // during an incident looks exactly like every host having gone away.
  //
  // Restored heartbeats keep their ORIGINAL timestamps, so a host that was
  // already stale before the restart still reads as stale rather than being
  // silently refreshed by the act of restarting.
  try {
    const rows = db.prepare(
      'SELECT host_id, labels, agent_version, last_seen, last_payload FROM hosts'
    ).all();
    for (const row of rows) {
      if (row.host_id === LOCAL_HOST_ID) continue;
      try {
        const payload = JSON.parse(row.last_payload ?? '{}');
        hostState.set(row.host_id, {
          id: row.host_id,
          name: payload.name ?? row.hostname ?? row.host_id,
          // The ORIGINAL last_seen, not now. A host that was already stale before
          // the restart must still read as stale — refreshing it here would mean
          // restarting the coordinator made every dead host look healthy.
          lastHeartbeat: row.last_seen,
          labels: JSON.parse(row.labels ?? '[]'),
          runners: payload.runners ?? [],
          repos: payload.repos ?? [],
          host: payload.host ?? {},
          capacity: payload.capacity ?? null,
          admission: payload.admission ?? null,
          xcode: payload.xcode ?? null,
          runnerCount: (payload.runners ?? []).length,
          version: row.agent_version ?? 1,
          drained: Boolean(payload.drained),
          off: Boolean(payload.off),
        });
      } catch { /* one unreadable row must not cost the others */ }
    }
    if (hostState.size) log(`federation: restored ${hostState.size} remote host(s) from their last report`);
  } catch (err) {
    warn('could not restore host state:', err.message);
  }

  await reportSelfToHa().catch((e) => warn('self heartbeat:', e.message));
  await syncHaHosts().catch((e) => warn('shared host restore:', e.message));
  // The first tick's long-running flags need baselines; the build runs on its
  // worker, so waiting for it here holds up no request.
  await baselineCache.refresh().catch((e) => warn('first duration baselines:', e.message));
  if (ha.isLeader) {
    await fastTick().catch((e) => warn('first fast tick failed:', e.message));
    slowTick().catch((e) => warn('first slow tick failed:', e.message));
  } else {
    await refreshStandbySnapshot().catch((e) => warn('first standby snapshot:', e.message));
  }

  // Abandons the wait, not the work — there is no way to cancel a promise, so a
  // tick that blows its deadline may still be running when the next one starts.
  // Every write it makes is an upsert keyed by id, so a late finisher costs a
  // duplicated effort rather than a corrupted row, and that is a much better
  // trade than the alternative: the loop stopping altogether. TickGuard holds
  // the next tick back while the last one is plausibly still working, and stops
  // waiting for one that is stuck (see lib/tick-guard.js for the outage that
  // taught this).
  //
  // Chained timeouts, not setInterval: the cadence changes with fleet activity,
  // and a slow tick must never overlap itself.
  const scheduleFast = () => {
    const delay = snapshot.collector?.fastMs ?? CONFIG.fastMs;
    setTimeout(async () => {
      try {
        if (ha.isLeader) {
          await fastGuard.run((progress) => fastTick(progress));
        } else {
          await refreshStandbySnapshot();
        }
      } catch (e) {
        warn('fast tick:', e.message);
      }
      scheduleFast();
    }, delay).unref?.();
  };

  // Its own clock, deliberately slower than the fast loop. Scaling reads the
  // snapshot the fast loop just produced, so it never needs to run more often
  // than a decision can be acted on — and registering a runner takes tens of
  // seconds, so evaluating every 15 would mostly re-decide mid-registration.
  const scheduleAutoscale = () => {
    setTimeout(async () => {
      try {
        if (ha.isLeader) await autoscaleTick();
      } catch (e) { warn('autoscale:', e.message); }
      scheduleAutoscale();
    }, 60000).unref?.();
  };
  const scheduleSlow = () => {
    setTimeout(async () => {
      try {
        if (ha.isLeader) await slowTick();
      } catch (e) { warn('slow tick:', e.message); }
      await saveGithubCache();
      scheduleSlow();
    }, CONFIG.slowMs).unref?.();
  };

  // History runs on its own clock and idles once it has caught up. Everything
  // GitHub still holds gets captured; after that the fast loop keeps the head of
  // the list current and this has nothing to do until new runs complete.
  //
  // The gate is a live database question rather than backfill.progress.done,
  // which was a latch — it is only recomputed inside pass(), so using it to
  // decide whether to call pass() meant that once it went true it stayed true
  // and history stopped accumulating silently.
  const scheduleBackfill = () => {
    setTimeout(async () => {
      try {
        // History can wait: behind its share of the allowance the daemon keeps
        // what is left for the live view.
        const behind = gh.cadenceMs({ share: CONFIG.githubShare }) >= 60_000;
        if (ha.isLeader && !behind && backfill.hasWork()) {
          await backfill.pass(reposToPoll(), {
            persistRun, persistJob,
            maxCalls: CONFIG.backfillCalls,
            minRemaining: CONFIG.backfillFloor,
          });
          publish();
        }
      } catch (e) {
        warn('backfill:', e.message);
      }
      scheduleBackfill();
    }, CONFIG.backfillMs).unref?.();
  };

  scheduleFast();
  scheduleSlow();
  scheduleAutoscale();

  refreshJobTable();
  setInterval(() => { refreshJobTable(); }, JOB_TABLE_MS).unref();

  if (CONFIG.databaseUrl) {
    pollSelfCommands().catch((e) => warn('self command poll:', e.message));
    setInterval(() => {
      reportSelfToHa()
        .then(() => syncHaHosts())
        .catch((e) => warn('shared host heartbeat:', e.message));
    }, 30000).unref?.();
    setInterval(() => {
      pollSelfCommands().catch((e) => warn('self command poll:', e.message));
    }, 5000).unref?.();
  }

  // First pass shortly after startup rather than immediately — let the fast loop
  // and the roster settle so the repo list is real before walking a thousand runs.
  setTimeout(() => {
    if (!ha.isLeader) return;
    backfill
      .pass(reposToPoll(), {
        persistRun, persistJob,
        maxCalls: CONFIG.backfillCalls,
        minRemaining: CONFIG.backfillFloor,
      })
      .then(() => publish())
      .catch((e) => warn('backfill:', e.message));
  }, 20000).unref?.();

  scheduleBackfill();
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    log(`${sig} — closing`);
    await saveGithubCache({ sync: true });
    loopLag.stop();
    try { await dbReadWorker.close(); } catch {}
    try { await ha.close(); } catch {}
    try { db.close(); } catch {}
    process.exit(0);
  });
}

main().catch((err) => { warn('fatal:', err.stack ?? err.message); process.exit(1); });
