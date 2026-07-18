import * as http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as os from 'os';

// Node.js version check (Requires 18+)
const [major] = process.versions.node.split('.').map(Number);
if (major < 18) {
    console.error(`[ARBITER] Error: Node.js version ${process.versions.node} is not supported.`);
    console.error(`[ARBITER] Please upgrade to Node.js 18 or higher (Recommended: 20+).`);
    process.exit(1);
}

import { leaseManager } from '../state/lease';
import { queueManager } from '../queue/index';
import { LeaseRequest, YieldRequest } from '../api/types';

// Analytics tracking cost-engine mapping for Agents. (Resource -> Command pattern -> List of durations in ms)
const durationHistory: Record<string, Record<string, number[]>> = {};

// Session-Scoped Device State trackers
const stateSnapshots: Record<string, { 
    installed_packages: Record<string, any>, 
    config_changes: any[], 
    command_history: { timestamp: string, command: string, token: string }[] 
}> = {};

// Resource alias groups: tools that share the same physical device share one lease slot.
// The user-facing resource name is preserved in logs; only the internal scheduling key is normalized.
const RESOURCE_ALIASES: Record<string, string> = {
    'adb':     'android',  // adb and android-cli address the same device
};

function getAverageDuration(resource: string, command: string): number | null {
    if (!durationHistory[resource] || !durationHistory[resource][command]) return null;
    const history = durationHistory[resource][command];
    if (history.length === 0) return null;
    // Rolling average over last N calls
    const recent = history.slice(-8); 
    const avgMs = recent.reduce((a, b) => a + b, 0) / recent.length;
    return Math.round(avgMs / 1000); // return in seconds
}

import { ConfigManager } from '../config/index';
import { ContextManager } from '../context/index';
import { log, warn, logBuffer, sseClients, debug } from './logger';
import * as fs from 'fs';
import * as pathModule from 'path';

const globalConfig = ConfigManager.loadConfig('arbiter.yaml');
const PORT = parseInt(process.env.ARBITER_PORT || (globalConfig.port ? globalConfig.port.toString() : '38401'));

// --- Remote Broker: Resolve real binary path for a given resource type ---
function resolveRemoteBin(resource: string): string {
    const envKey = `ARBITER_REAL_${resource.toUpperCase()}_PATH`;
    const override = process.env[envKey];
    if (override) return override;
    const defaults: Record<string, string> = {
        'adb':    '/usr/bin/adb',
        'sdb':    '/usr/bin/sdb',
        'simctl': '/usr/bin/xcrun',
        'tdb':    `node ${pathModule.resolve(__dirname, '../../node_modules/ts-node/dist/bin.js')} ${pathModule.resolve(__dirname, '../tests/tdb.ts')}`,
    };
    return defaults[resource] || `/usr/bin/${resource}`;
}

function readJsonBody<T>(req: http.IncomingMessage, maxBytes: number = 1024 * 1024): Promise<T> {
    return new Promise((resolve, reject) => {
        let body = '';
        let bytesReceived = 0;
        
        const timeout = setTimeout(() => {
            cleanup();
            req.destroy();
            reject(new Error('Request body timeout'));
        }, 10000);

        const onData = (chunk: Buffer) => {
            bytesReceived += chunk.length;
            if (bytesReceived > maxBytes) {
                cleanup();
                req.destroy();
                reject(new Error('Request body too large'));
                return;
            }
            body += chunk.toString();
        };

        const onAborted = () => {
            cleanup();
            reject(new Error('Request aborted'));
        };

        const onEnd = () => {
            cleanup();
            try {
                resolve(JSON.parse(body || '{}'));
            } catch (e) {
                reject(e);
            }
        };

        const onError = (err: Error) => {
            cleanup();
            reject(err);
        };

        const cleanup = () => {
            clearTimeout(timeout);
            req.off('data', onData);
            req.off('aborted', onAborted);
            req.off('end', onEnd);
            req.off('error', onError);
        };

        req.on('data', onData);
        req.on('aborted', onAborted);
        req.on('end', onEnd);
        req.on('error', onError);
    });
}

const LOG_BUFFER_SIZE = 500;

export const startBroker = (options: { resume?: boolean } = {}) => {
  leaseManager.experimentalScheduling = true;
  queueManager.experimentalScheduling = true;

  // Background cleanup for abandoned temporary uploads/downloads
  const uploadDir = pathModule.resolve(os.tmpdir(), 'arbiter-uploads');
  setInterval(() => {
      try {
          if (fs.existsSync(uploadDir)) {
              const files = fs.readdirSync(uploadDir);
              const now = Date.now();
              for (const file of files) {
                  const fp = pathModule.join(uploadDir, file);
                  const stat = fs.statSync(fp);
                  if (now - stat.mtimeMs > 3600000) { // 1 hour
                      fs.unlinkSync(fp);
                      log(`[Broker] Cleaned up expired temporary file: ${file}`);
                  }
              }
          }
      } catch (e) {
          warn(`[Broker] Temporary file cleanup error: ${e}`);
      }
  }, 600000); // run every 10 minutes

  const stateFile = pathModule.join(process.env.ARBITER_CONTEXT_DIR || process.cwd(), '.arbiter_broker_state.json');
  if (options.resume) {
      try {
          if (fs.existsSync(stateFile)) {
              const raw = fs.readFileSync(stateFile, 'utf8');
              const data = JSON.parse(raw);
              leaseManager.importState(data.leaseManager || {});
              queueManager.importState(data.queueManager || {});
              log(`[Broker] Restored previous broker state from ${stateFile}`);
          }
      } catch (e) {
          warn(`[Broker] Failed to restore state: ${e}`);
      }
  }

  setInterval(() => {
      try {
          const state = {
              leaseManager: leaseManager.exportState(),
              queueManager: queueManager.exportState(),
              timestamp: Date.now()
          };
          fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
      } catch (e) {
          warn(`[Broker] State serialization failed: ${e}`);
          leaseManager.persistenceErrors++;
      }
  }, 5000);

  // Graceful shutdown handling
  const shutdown = () => {
      try {
          const state = { leaseManager: leaseManager.exportState(), queueManager: queueManager.exportState(), timestamp: Date.now() };
          fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
          log(`[Broker] Final state persisted successfully.`);
      } catch (e) {}
      process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  log(`[Broker] Smart Scheduling Enabled (Default).`);

  // Dependency Injection for circular dependency avoidance
  leaseManager.queueDepthResolver = (res: string) => queueManager.getQueueDepth(res);
  leaseManager.onResourceFree = (res: string) => queueManager.pump(res);
  leaseManager.globalConfig = globalConfig;

  try {
      leaseManager.ceilingConfig = globalConfig.resources || {};
      log(`[Broker] Loaded Global Ceiling configurations natively.`);
      
      const defLease = globalConfig.default_lease_seconds || 300;
      const maxLease = globalConfig.max_lease_seconds || globalConfig.global_ceiling_seconds || 'unlimited';
      const hbTimeout = globalConfig.heartbeat_timeout_seconds || 15;

      // --- Async Ticket Mode ---
      // Precedence: env var (runtime override) > yaml config (persistent default) > 0 (disabled).
      // ARBITER_TICKET_THRESHOLD_WAIT being set explicitly in the environment always wins,
      // allowing operators/CI to override the yaml config without editing files.
      const envThreshold = process.env.ARBITER_TICKET_THRESHOLD_WAIT;
      const asyncThresholdSecs = envThreshold !== undefined
          ? (parseInt(envThreshold) || 0)
          : (globalConfig.async_ticket_threshold_seconds ?? 0);
      queueManager.asyncTicketThresholdMs = asyncThresholdSecs * 1000;
      if (asyncThresholdSecs > 0) {
          const source = envThreshold !== undefined ? 'ARBITER_TICKET_THRESHOLD_WAIT env var' : 'async_ticket_threshold_seconds config';
          log(`[Broker] Async Ticket Mode ENABLED (threshold: ${asyncThresholdSecs}s, source: ${source}).`);
      } else {
          log(`[Broker] Async Ticket Mode DISABLED (blocking-only). Set async_ticket_threshold_seconds in arbiter.yaml to enable.`);
      }

      
      log(`[Broker] Effective Global Defaults: default_lease=${defLease}s, max_lease=${maxLease}s, heartbeat_timeout=${hbTimeout}s`);
  } catch(e: any) {
      log(`[Broker] Notice: No explicit arbiter.yaml mapped. Using internal defaults.`);
  }

  // --- Permit Auto-Deny Watchdog ---
  // Deny any PENDING permit that has not been resolved within permit_auto_deny_seconds (default: 30).
  // This prevents agents from getting stuck waiting forever on a permit that nobody resolves.
  // Safe default: auto-deny keeps the lease system exclusive (two agents never run simultaneously).
  setInterval(() => {
      const resources = leaseManager.getAllResources();
      for (const resource of resources) {
          const permits = leaseManager.getPermitsForResource(resource);
          if (!permits) continue;
          const resourceCfg = globalConfig.resources?.[resource] || globalConfig.resources?.['default'];
          const autoDelaySecs = resourceCfg?.permit_auto_deny_seconds ?? 30;
          if (autoDelaySecs <= 0) continue; // disabled for this resource
          const now = Date.now();
          for (const [id, permit] of Object.entries(permits)) {
              if (permit.status === 'PENDING' && now > permit.expires_at) {
                  warn(`[Broker] Permit auto-denied (timed out after ${autoDelaySecs}s): id=${id}, resource=${resource}`);
                  // Resolve as denied — leaseManager.resolvePermit with grant=false
                  // We call with a dummy token for the resource owner since auto-deny needs no owner token.
                  leaseManager.autoExpirePermit(id, resource);
              }
          }
      }
  }, 5000);

  const server = http.createServer(async (req: http.IncomingMessage, res: http.ServerResponse) => {
    res.setHeader('Content-Type', 'application/json');

    try {
        const urlObj = new URL(req.url || '/', `http://${req.headers.host}`);
        const path = urlObj.pathname;

        if (req.method === 'GET' && path === '/healthz') {
            const leaseDiag = leaseManager.getDiagnostics();
            const queueDiag = queueManager.getDiagnostics();
            const isHealthy = (Date.now() - leaseDiag.lastWatchdogRun < 30000) && 
                              (Date.now() - queueDiag.lastWatchdogRun < 30000);
            
            res.writeHead(isHealthy ? 200 : 503);
            res.end(JSON.stringify({
                status: isHealthy ? 'healthy' : 'degraded',
                timestamp: Date.now(),
                lease_watchdog: leaseDiag,
                queue_watchdog: queueDiag
            }));
            return;
        }

        if (req.method === 'GET' && path === '/status') {
            const authHeader = req.headers['authorization'];
            if (authHeader && authHeader.startsWith('Bearer ')) {
                // Shim Validation check
                const token = authHeader.substring(7);
                const reactivate = urlObj.searchParams.get('reactivate') !== 'false';
                const isValid = leaseManager.validateToken(token, reactivate);
                if (isValid) {
                    const resource = leaseManager.getResourceByToken(token);
                    const depth = queueManager.getQueueDepth(resource || '');
                    let expires = Date.now();
                    // extract raw lease object for expiry
                    const privateState = leaseManager.getActiveLeaseInfo(resource || '');
                    if (privateState) expires = privateState.expires_at;

                    const pending = leaseManager.getPendingPermits(token);
                    let installAvg = getAverageDuration(resource || '', 'adb install') || 30; // fallback to 30s
                    let estimates = { 'install': installAvg };

                    const statusResp: any = { valid: true, resource: resource, expires_at: expires, queueDepth: depth, estimates, pending_permits: pending };
                    
                    // Check if it's a permit token specifically
                    const permit = leaseManager.getPermitsForResource(resource || '')?.[token];
                    // Wait, getPermitsForResource returns Record<id, PermitRequestInfo>. 
                    // Let's rely on validateToken logic... Actually, if it's a permit token, it's NOT the active lease token usually.
                    // Let's find the permit.
                    let isPermit = false;
                    let permitCommands = "";
                    const allPermits = leaseManager.getPermitsForResource(resource || '');
                    if (allPermits) {
                        for (const p of Object.values(allPermits)) {
                            if (p.permit_token === token) {
                                isPermit = true;
                                permitCommands = p.commands;
                                break;
                            }
                        }
                    }

                    if (isPermit) {
                        statusResp.is_permit = true;
                        statusResp.permitted_commands = permitCommands;
                    }
                    
                    if (leaseManager.experimentalScheduling && resource) {
                        statusResp.headType = queueManager.getHeadType(resource);
                        statusResp.drainingActivePermitCount = leaseManager.getDrainingPermitCount(resource);
                        if (privateState) {
                            statusResp.holderAgeSeconds = Math.round((Date.now() - (privateState.expires_at - privateState.requested_duration_ms)) / 1000);
                        }
                    }

                    res.writeHead(200);
                    res.end(JSON.stringify(statusResp));
                } else {
                    const status = leaseManager.getTokenStatus(token);
                    res.writeHead(401);
                    res.end(JSON.stringify({ valid: false, message: status.message }));
                }
                return;
            }

            const rawResource = urlObj.searchParams.get('resource');
            if (rawResource) {
                const resource = RESOURCE_ALIASES[rawResource] ?? rawResource;
                const leaseData = leaseManager.getActiveLeaseToken(resource); // we'll use internally known remaining time soon
                
                const response: any = {
                    resource,
                    state: leaseManager.getResourceState(resource),
                    queueDepth: queueManager.getQueueDepth(resource)
                };

                const activeLease = leaseManager.getActiveLeaseInfo(resource);
                if (leaseManager.experimentalScheduling) {
                    response.headType = queueManager.getHeadType(resource);
                    response.drainingPermitCount = leaseManager.getDrainingPermitCount(resource);
                    response.oldestQueueAgeMs = queueManager.getOldestWaitTime(resource);
                    response.holderSessionName = activeLease?.session_name;
                    response.queueSnapshot = queueManager.getQueueSnapshot(resource);
                    if (activeLease) {
                        response.holderAgeSeconds = Math.round((Date.now() - (activeLease.expires_at - activeLease.requested_duration_ms)) / 1000);
                        response.lastTransitionReason = activeLease.last_transition_reason;
                    }
                }

                res.writeHead(200);
                res.end(JSON.stringify(response));
                return;
            }

            // Global Status (All resources)
            const resources = leaseManager.getAllResources();
            const response: any = { 
                resources: {},
                diagnostics: {
                    lease: leaseManager.getDiagnostics(),
                    queue: queueManager.getDiagnostics()
                }
            };
            for (const r of resources) {
                const activeLease = leaseManager.getActiveLeaseInfo(r);
                response.resources[r] = {
                    state: leaseManager.getResourceState(r),
                    queueDepth: queueManager.getQueueDepth(r),
                    headType: queueManager.getHeadType(r),
                    drainingPermitCount: leaseManager.getDrainingPermitCount(r),
                    holderSessionName: activeLease?.session_name,
                    queueSnapshot: queueManager.getQueueSnapshot(r)
                };
            }
            res.writeHead(200);
            res.end(JSON.stringify(response));
            return;
        }

        if (req.method === 'GET' && path === '/api/diagnostics/stuck') {
            const resource = urlObj.searchParams.get('resource');
            if (!resource) {
                const resources = leaseManager.getAllResources();
                const stuck = resources.map(r => leaseManager.getStuckResourceInfo(r)).filter(i => i !== null);
                res.writeHead(200);
                return res.end(JSON.stringify({ stuck }));
            }
            const info = leaseManager.getStuckResourceInfo(resource);
            res.writeHead(info ? 200 : 404);
            return res.end(JSON.stringify(info || { error: 'not_found' }));
        }

        // --- Admin: Queue Inspection (for TUI / operator tooling) ---
        if (req.method === 'GET' && path === '/api/admin/queue') {
            const resources = leaseManager.getAllResources();
            const result: Record<string, any> = {};
            for (const r of resources) {
                const activeLease = leaseManager.getActiveLeaseInfo(r);
                const ageSeconds = activeLease
                    ? Math.round((Date.now() - (activeLease.expires_at - activeLease.requested_duration_ms)) / 1000)
                    : undefined;
                result[r] = {
                    state: leaseManager.getResourceState(r),
                    holder: activeLease ? {
                        token_short: activeLease.token.substring(0, 8),
                        session_name: activeLease.session_name,
                        age_seconds: ageSeconds,
                        state: activeLease.state
                    } : null,
                    queue: queueManager.getQueueSnapshot(r).map((e, idx) => ({
                        position: idx + 1,
                        id: e.id,
                        session_name: e.session_name,
                        wait_mode: e.wait_mode,
                        waiting_seconds: Math.round((Date.now() - e.waiting_since) / 1000),
                        status: e.status
                    }))
                };
            }
            res.writeHead(200);
            return res.end(JSON.stringify({
                prioritySessions: queueManager.prioritySessions,
                resources: result
            }));
        }

        // --- Admin: Priority List Management ---
        if (req.method === 'GET' && path === '/api/admin/priority') {
            res.writeHead(200);
            return res.end(JSON.stringify({ priority_sessions: queueManager.prioritySessions }));
        }

        if (req.method === 'POST' && path === '/api/admin/priority') {
            const body = await readJsonBody<{ priority_sessions: string[] }>(req);
            if (!body.priority_sessions || !Array.isArray(body.priority_sessions)) {
                res.writeHead(400);
                return res.end(JSON.stringify({ error: 'invalid_priority_sessions' }));
            }
            queueManager.prioritySessions = body.priority_sessions;
            queueManager.sortAllQueuesByPriority();
            log(`[Admin] Priority sessions updated: ${JSON.stringify(queueManager.prioritySessions)}`);
            res.writeHead(200);
            return res.end(JSON.stringify({ success: true, priority_sessions: queueManager.prioritySessions }));
        }

        // --- Admin: Adjust Queue Order manually ---
        if (req.method === 'POST' && path === '/api/admin/queue/move') {
            const body = await readJsonBody<{ resource: string, queue_id: string, direction: 'up' | 'down' }>(req);
            if (!body.resource || !body.queue_id || !body.direction) {
                res.writeHead(400);
                return res.end(JSON.stringify({ error: 'missing_parameters' }));
            }
            let success = false;
            if (body.direction === 'up') {
                success = queueManager.moveUp(body.resource, body.queue_id);
            } else if (body.direction === 'down') {
                success = queueManager.moveDown(body.resource, body.queue_id);
            } else {
                res.writeHead(400);
                return res.end(JSON.stringify({ error: 'invalid_direction' }));
            }
            res.writeHead(success ? 200 : 400);
            return res.end(JSON.stringify({ success }));
        }

        // --- Admin: Forcibly kill active lease or remove a queue entry ---
        if (req.method === 'POST' && path === '/api/admin/lease/kill') {
            const body = await readJsonBody<{resource: string, queue_id?: string}>(req);
            if (!body.resource) {
                res.writeHead(400);
                return res.end(JSON.stringify({ error: 'missing_resource' }));
            }
            if (body.queue_id) {
                // Remove a specific entry from the queue
                const removed = queueManager.cancelTicket(body.queue_id);
                res.writeHead(removed ? 200 : 404);
                return res.end(JSON.stringify({ success: removed, action: 'queue_entry_removed', queue_id: body.queue_id }));
            }
            // Force-reclaim the active lease
            const activeLease = leaseManager.getActiveLeaseInfo(body.resource);
            if (!activeLease) {
                res.writeHead(404);
                return res.end(JSON.stringify({ error: 'no_active_lease', resource: body.resource }));
            }
            const killed = await leaseManager.yieldLease({ token: activeLease.token, reason: 'release' }, true);
            queueManager.pump(body.resource);
            log(`[Admin] Force-killed lease for ${body.resource} (session: ${activeLease.session_name || activeLease.token.substring(0, 8)})`);
            res.writeHead(killed ? 200 : 400);
            return res.end(JSON.stringify({ success: killed, action: 'lease_killed', resource: body.resource }));
        }

        if (req.method === 'POST' && path === '/api/lease/heartbeat') {
            const body = await readJsonBody<{token: string}>(req);
            if (!body.token) {
                res.writeHead(400);
                return res.end(JSON.stringify({ error: 'missing_token' }));
            }
            const touched = leaseManager.touchHeartbeat(body.token);
            res.writeHead(touched ? 200 : 404);
            res.end(JSON.stringify({ success: touched }));
            return;
        }

        if (req.method === 'POST' && path === '/request') {
            const body = await readJsonBody<{resource: string, duration_seconds?: number, allow_conflict?: boolean, wait_mode?: 'BLOCKING' | 'ASYNC', session_name?: string}>(req);
            if (!body.resource) {
                res.writeHead(400);
                return res.end(JSON.stringify({ error: 'missing_resource' }));
            }

            const originalResource = body.resource;
            body.resource = RESOURCE_ALIASES[body.resource] ?? body.resource;
            if (body.resource !== originalResource) {
                log(`[Broker] Resource alias: '${originalResource}' -> '${body.resource}'`);
            }

            log(`[Broker] Incoming Request: resource=${body.resource}, duration=${body.duration_seconds || 'default'}`);
            debug(`[Broker] Request body: ${JSON.stringify(body)}`);
            
            const ADAPTER_KEYWORDS = ['auto', 'adb', 'android', 'sdb', 'simctl', 'windows', 'macos', 'linux'];
            // If requested resource matches a known generic adapter/auto keyword natively, AND it is not explicitly registered as an exact string literal in ceilingConfig...
            if (ADAPTER_KEYWORDS.includes(body.resource) && !(leaseManager.ceilingConfig || {})[body.resource]) {
                const isGlobalAuto = body.resource === 'auto';
                
                const candidates = Object.keys(leaseManager.ceilingConfig || {}).filter(k => {
                    if (k === 'default') return false; // Default abstracted node
                    if (!isGlobalAuto) {
                        const nodeAdapter = leaseManager.ceilingConfig?.[k]?.adapter || 'adb';
                        if (nodeAdapter !== body.resource) return false;
                    }
                    return true;
                });

                if (candidates.length === 0) {
                    // Fallback intuitively if no filtered candidates match!
                    // If requested 'adb'/'sdb' but nothing is explicitly configured bridging it, fallback string to just restrict to generic global bounds named after adapter organically.
                    body.resource = isGlobalAuto ? 'default' : body.resource; 
                } else {
                    let best = candidates[0];
                    let bestScore = Infinity;
                    for (const c of candidates) {
                        const state = leaseManager.getResourceState(c);
                        const depth = queueManager.getQueueDepth(c);
                        const score = state === 'FREE' ? depth : depth + 1;
                        if (score < bestScore) {
                            bestScore = score;
                            best = c;
                        }
                    }
                    body.resource = best;
                }
            }
            
            // Wait for queue (blocks request until granted)
            const currentState = leaseManager.getResourceState(body.resource);
            if (currentState !== 'FREE' && currentState !== 'AVAILABLE') {
                log(`[Broker] Resource ${body.resource} busy (${currentState}). Enqueuing requester...`);
            }

            // Bounded Blocking: Only promote to ASYNC ticket when async mode is explicitly enabled.
            // When disabled (asyncTicketThresholdMs = 0, the default), every request blocks
            // until the lease is granted — no 202 responses, no ticket IDs.
            if (queueManager.asyncTicketThresholdMs > 0) {
                const thresholdWaitMs = queueManager.asyncTicketThresholdMs;
                const estimatedWait = queueManager.getEstimatedWait(body.resource) * 1000;
                
                // Compatibility for older API callers: default allow_conflict to BLOCKING
                if (body.allow_conflict && !body.wait_mode) {
                    body.wait_mode = 'BLOCKING';
                }

                if (estimatedWait > thresholdWaitMs && body.wait_mode !== 'BLOCKING' && currentState !== 'FREE' && currentState !== 'AVAILABLE') {
                    // If the user didn't EXPLICITLY ask for BLOCKING, and it's going to be long,
                    // and the resource isn't immediately ready to be grabbed (preempted),
                    // we treat it as ASYNC to be safe and avoid HTTP timeouts.
                    body.wait_mode = 'ASYNC';
                }
            } else {
                // Async mode is off: always block, regardless of what caller requested.
                // Compatibility for older API callers: default allow_conflict to BLOCKING
                if (body.allow_conflict && !body.wait_mode) {
                    body.wait_mode = 'BLOCKING';
                }
                body.wait_mode = 'BLOCKING';
            }

            const token = await queueManager.enqueue(body as unknown as LeaseRequest);
            const actualResource = leaseManager.getResourceByToken(token) || body.resource;
            const state_snapshot = stateSnapshots[actualResource] || {};

            const isTicket = token.startsWith('q_'); // Ticket IDs always start with q_

            if ((body.wait_mode === 'ASYNC' || isTicket) && !leaseManager.getResourceByToken(token)) {
                // If it's async or dynamically shifted, and not immediately granted
                const estWait = queueManager.getEstimatedWait(actualResource);
                res.writeHead(202);
                res.end(JSON.stringify({ 
                    token, 
                    resource: actualResource, 
                    status: 'RESERVED',
                    estimated_wait_seconds: estWait,
                    wait_deadline_ms: Date.now() + (estWait * 1000),
                    diagnostics: {
                        queue_depth: queueManager.getQueueDepth(actualResource),
                        resource_state: leaseManager.getResourceState(actualResource)
                    }
                }));
                return;
            }

            log(`[Broker] Lease GRANTED: resource=${actualResource}, token=${token.substring(0,8)}...`);
            res.writeHead(200);
            res.end(JSON.stringify({ token, resource: actualResource, state_snapshot }));
            return;
        }

        if (req.method === 'POST' && path === '/api/lease/extend') {
            const body = await readJsonBody<{token: string, reason?: string}>(req);
            if (!body.token) return res.writeHead(400).end();
            const resource = leaseManager.getResourceByToken(body.token);
            if (!resource) return res.writeHead(401).end();

            const waitTime = queueManager.getOldestWaitTime(resource);
            if (waitTime > 300000) {
                warn(`[Broker] Extension Denied for ${resource}: Queue depth too large.`);
                res.writeHead(403);
                return res.end(JSON.stringify({ error: 'denied_queue_too_long' }));
            }
            const success = leaseManager.extendGracePeriod(body.token);
            if (success) log(`[Broker] Lease EXTENDED: resource=${resource}`);
            res.writeHead(success ? 200 : 400);
            return res.end(JSON.stringify({ success }));
        }

        if (req.method === 'POST' && path === '/api/lease/release') {
            const body = await readJsonBody<{token: string, msg?: string}>(req);
            if (!body.token) return res.writeHead(400).end();
            const resource = leaseManager.getResourceByToken(body.token);
            const yielded = await leaseManager.releaseLease(body.token);
            const release_state = resource ? leaseManager.getResourceState(resource) : 'UNKNOWN';
            log(`[Broker] Lease RELEASED: resource=${resource || 'unknown'}, yielded=${yielded}`);
            res.writeHead(200);
            return res.end(JSON.stringify({ 
                yielded, 
                artifacts_pending: true,
                release_state,
                transition_reason: body.msg || 'release'
            }));
        }

        if (req.method === 'POST' && path === '/api/permit/request') {
            const body = await readJsonBody<{resource: string, commands: string}>(req);
            const actualResource = RESOURCE_ALIASES[body.resource] ?? body.resource;
            log(`[Broker] Permit Request: resource=${actualResource} (requested: ${body.resource}), commands=${body.commands}`);
            const { permit, error } = leaseManager.requestPermit(actualResource, body.commands);
            if (!permit) {
                warn(`[Broker] Permit Denied: resource=${actualResource} reason=${error}`);
                return res.writeHead(403).end(JSON.stringify({ error: error || 'resource_not_leased' }));
            }
            log(`[Broker] Permit Created: id=${permit.id}, status=${permit.status}`);
            res.writeHead(200);
            return res.end(JSON.stringify(permit));
        }

        if (req.method === 'POST' && path === '/api/permit/resolve') {
            const body = await readJsonBody<{token: string, permit_id: string, grant: boolean}>(req);
            log(`[Broker] Permit Resolve: id=${body.permit_id}, grant=${body.grant}`);
            const token = leaseManager.resolvePermit(body.token, body.permit_id, body.grant);
            if (!token) return res.writeHead(403).end(JSON.stringify({error: 'invalid_permit_id_or_unauthorized'}));
            res.writeHead(200);
            return res.end(JSON.stringify({ success: true, permit_token: token }));
        }

        // --- Permit Execution Tracking (Milestone 1) ---
        if (req.method === 'POST' && path === '/api/permit/execution/start') {
            const body = await readJsonBody<{token: string}>(req);
            const success = leaseManager.startPermitExecution(body.token);
            res.writeHead(success ? 200 : 404);
            return res.end(JSON.stringify({ success }));
        }

        if (req.method === 'POST' && path === '/api/permit/execution/heartbeat') {
            const body = await readJsonBody<{token: string}>(req);
            const success = leaseManager.touchPermitHeartbeat(body.token);
            res.writeHead(success ? 200 : 404);
            return res.end(JSON.stringify({ success }));
        }

        if (req.method === 'POST' && path === '/api/permit/execution/finish') {
            const body = await readJsonBody<{token: string}>(req);
            const success = leaseManager.finishPermitExecution(body.token);
            res.writeHead(success ? 200 : 404);
            return res.end(JSON.stringify({ success }));
        }

        // --- Reservation Tickets (Milestone 3) ---
        if (req.method === 'POST' && path === '/api/reservation/claim') {
            const body = await readJsonBody<{ticketId: string}>(req);
            debug(`[Broker] Claiming ticket: ${body.ticketId}`);
            const { token, error } = await queueManager.claimTicket(body.ticketId);
            if (token) {
                const resource = leaseManager.getResourceByToken(token);
                if (!resource) {
                    // Token doesn't map to an active lease — defence against leaked ticket IDs
                    log(`[Broker] Claim returned token ${token.substring(0, 8)}... but it has no active lease. Rejecting as ticket_still_waiting.`);
                    debug(`[Broker] Claimed token ${token} has no active lease mapping.`);
                    res.writeHead(400);
                    res.end(JSON.stringify({ error: 'ticket_still_waiting' }));
                    return;
                }
                debug(`[Broker] Ticket ${body.ticketId} claimed successfully: ${token}`);
                res.writeHead(200);
                res.end(JSON.stringify({ token, resource }));
            } else {
                debug(`[Broker] Ticket claim failed: ${error}`);
                res.writeHead(400);
                const ticketStatus = queueManager.getTicketStatus(body.ticketId);
                res.end(JSON.stringify({ 
                    error: error || 'ticket_invalid',
                    diagnostics: ticketStatus ? {
                        position: ticketStatus.position,
                        estimated_wait_seconds: ticketStatus.estimated_wait_seconds,
                        resource_state: leaseManager.getResourceState(ticketStatus.resource)
                    } : undefined
                }));
            }
            return;
        }

        if (req.method === 'GET' && path === '/api/reservation/status') {
            const ticketId = urlObj.searchParams.get('ticketId');
            if (!ticketId) return res.writeHead(400).end();
            const status = queueManager.getTicketStatus(ticketId);
            if (status) {
                res.writeHead(200);
                res.end(JSON.stringify({
                    ...status,
                    wait_deadline_ms: status.claim_deadline || (Date.now() + (status.estimated_wait_seconds * 1000)),
                    diagnostics: {
                        resource_state: leaseManager.getResourceState(status.resource)
                    }
                }));
            } else {
                res.writeHead(404);
                res.end(JSON.stringify({ error: 'ticket_not_found' }));
            }
            return;
        }

        if (req.method === 'POST' && path === '/api/reservation/cancel') {
            const body = await readJsonBody<{ticketId: string}>(req);
            const success = queueManager.cancelTicket(body.ticketId);
            res.writeHead(success ? 200 : 404);
            res.end(JSON.stringify({ success }));
            return;
        }

        if (req.method === 'GET' && path === '/api/permit/status') {
             const rawRc = urlObj.searchParams.get('resource');
             const pid = urlObj.searchParams.get('id');
             if (!rawRc || !pid) return res.writeHead(400).end();
             const rc = RESOURCE_ALIASES[rawRc] ?? rawRc;
             const permits = leaseManager.getPermitsForResource(rc);
             if (!permits || !permits[pid]) return res.writeHead(404).end();
             res.writeHead(200);
             return res.end(JSON.stringify(permits[pid]));
        }

        // --- Session-Scoped State ---
        if (req.method === 'POST' && path === '/api/session/command') {
            const body = await readJsonBody<{token: string, command: string, args: string[], apk_hash?: string}>(req);
            const resource = leaseManager.getResourceByToken(body.token || '');
            if (resource) {
                log(`[Broker] session command logged for ${resource}: ${body.command}`);
                leaseManager.touchHeartbeat(body.token); // Keep the lease alive when command starts
                if (!stateSnapshots[resource]) {
                    stateSnapshots[resource] = { installed_packages: {}, config_changes: [], command_history: [] };
                }
                const fullCmd = `${body.command} ${body.args.join(' ')}`;
                
                // Roll-out Global Audit Trail (capped at 100)
                stateSnapshots[resource].command_history.push({
                    timestamp: new Date().toISOString(),
                    command: fullCmd,
                    token: body.token || 'unknown'
                });
                if (stateSnapshots[resource].command_history.length > 100) {
                    stateSnapshots[resource].command_history.shift();
                }

                if (fullCmd.includes('install')) {
                    const pkgMatch = body.args.find(a => a.endsWith('.apk') || a.endsWith('.app')); // basic heuristic
                    if (pkgMatch) {
                        stateSnapshots[resource].installed_packages[pkgMatch] = {
                            installed_by_session: body.token,
                            installed_at: new Date().toISOString(),
                            apk_hash: body.apk_hash
                        };
                        // Cap recorded packages to prevent memory leak
                        const pkgs = Object.keys(stateSnapshots[resource].installed_packages);
                        if (pkgs.length > 50) {
                            delete stateSnapshots[resource].installed_packages[pkgs[0]];
                        }
                    }
                } else if (fullCmd.includes('setprop') || fullCmd.includes('settings put')) {
                    stateSnapshots[resource].config_changes.push({
                         changed_by_session: body.token,
                         changed_at: new Date().toISOString(),
                         command: fullCmd
                    });
                    if (stateSnapshots[resource].config_changes.length > 50) {
                        stateSnapshots[resource].config_changes.shift();
                    }
                }
            }
            // Notify Mode is strictly async, unblocking
            res.writeHead(202).end();
            return;
        }

        if (req.method === 'POST' && path === '/api/state/query') {
            const body = await readJsonBody<{token: string, package_name: string}>(req);
            if (!body.token || !body.package_name) return res.writeHead(400).end();
            const resource = leaseManager.getResourceByToken(body.token);
            if (!resource) return res.writeHead(401).end();
            
            const snap = stateSnapshots[resource];
            const pkg = snap?.installed_packages[body.package_name];
            res.writeHead(200);
            return res.end(JSON.stringify({ apk_hash: pkg?.apk_hash || null, installed_at: pkg?.installed_at }));
        }

        if (req.method === 'POST' && path === '/api/state/history') {
            const body = await readJsonBody<{token: string}>(req);
            if (!body.token) return res.writeHead(400).end(JSON.stringify({ error: 'missing_token' }));
            const resource = leaseManager.getResourceByToken(body.token);
            if (!resource) return res.writeHead(401).end(JSON.stringify({ error: 'invalid_token' }));

            const snap = stateSnapshots[resource];
            res.writeHead(200);
            return res.end(JSON.stringify({ history: snap?.command_history || [] }));
        }

        // --- Analytics Engine Routes ---
        if (req.method === 'POST' && path === '/api/stat/duration') {
            const body = await readJsonBody<{token: string, command: string, duration_ms: number}>(req);
            const resource = leaseManager.getResourceByToken(body.token || '');
            if (resource && body.command && body.duration_ms > 0) {
                const fullCmd = body.command;
                const parts = fullCmd.split(' ');
                const pattern = parts.length > 1 ? `${parts[0]} ${parts[1]}` : parts[0];
                
                if (!durationHistory[resource]) durationHistory[resource] = {};
                
                // Track both exact command AND generic pattern
                if (!durationHistory[resource][fullCmd]) durationHistory[resource][fullCmd] = [];
                durationHistory[resource][fullCmd].push(body.duration_ms);
                if (durationHistory[resource][fullCmd].length > 20) durationHistory[resource][fullCmd].shift();

                if (fullCmd !== pattern) {
                    if (!durationHistory[resource][pattern]) durationHistory[resource][pattern] = [];
                    durationHistory[resource][pattern].push(body.duration_ms);
                    if (durationHistory[resource][pattern].length > 20) durationHistory[resource][pattern].shift();
                }
            }
            res.writeHead(202).end(); // Fire and forget Accepted
            return;
        }

        if (req.method === 'POST' && path === '/api/lease/estimate') {
            const body = await readJsonBody<{token: string, command: string}>(req);
            if (!body.token || !body.command) return res.writeHead(400).end(JSON.stringify({ error: 'missing_parameters' }));
            
            const resource = leaseManager.getResourceByToken(body.token);
            if (!resource) return res.writeHead(401).end(JSON.stringify({ error: 'invalid_token' }));

            const fullCmd = body.command;
            const parts = fullCmd.split(' ');
            const pattern = parts.length > 1 ? `${parts[0]} ${parts[1]}` : parts[0];
            
            // Try exact match first, then fall back to pattern
            let avgSecs = getAverageDuration(resource, fullCmd);
            if (avgSecs === null && fullCmd !== pattern) {
                avgSecs = getAverageDuration(resource, pattern);
            }
            
            res.writeHead(200);
            return res.end(JSON.stringify({
                command: body.command,
                estimated_seconds: avgSecs,
                based_on: `last ${durationHistory[resource]?.[pattern]?.length || 0} executions on this resource`,
                recommendation: avgSecs ? "Historical context available" : "Insufficient execution history"
            }));
        }

        if (req.method === 'POST' && path === '/relay') {
            const body = await readJsonBody<{token: string, args: string[]}>(req);
            if (!body.token || !body.args) {
                res.writeHead(400);
                return res.end(JSON.stringify({ error: 'missing_payload' }));
            }
            
            const resource = leaseManager.getResourceByToken(body.token);
            if (!resource) {
                res.writeHead(401);
                return res.end(JSON.stringify({ error: 'unauthorized_token' }));
            }
            
            leaseManager.touchActivity(body.token);
            const adapter = await leaseManager.getAdapter(resource);
            try {
                // Execute natively on the host's actual binary mapping
                const out = await adapter.execute(body.args);
                res.writeHead(200);
                res.end(JSON.stringify(out));
            } catch (e: any) {
                res.writeHead(500);
                res.end(JSON.stringify({ error: e.message }));
            }
            return;
        }

        if (req.method === 'POST' && path === '/yield') {
            const body = await readJsonBody<YieldRequest>(req);
            if (!body.token) {
                res.writeHead(400);
                return res.end(JSON.stringify({ error: 'missing_token' }));
            }
            const resource = leaseManager.getResourceByToken(body.token);
            const success = await leaseManager.yieldLease(body);
            const release_state = resource ? leaseManager.getResourceState(resource) : 'UNKNOWN';
            
            // Kick the queue for all empty resources
            queueManager.pump('*'); 

            res.writeHead(success ? 200 : 400);
            res.end(JSON.stringify({ 
                success, 
                artifacts_pending: true,
                release_state,
                transition_reason: body.reason || 'yielded'
            }));
            return;
        }

        if (req.method === 'GET' && path === '/api/context') {
            const resource = urlObj.searchParams.get('resource');
            if (!resource) {
                res.writeHead(400);
                return res.end(JSON.stringify({ error: 'missing_resource' }));
            }
            const ctx = ContextManager.loadLastContext(resource);
            res.writeHead(ctx ? 200 : 404);
            return res.end(JSON.stringify(ctx || { error: 'no_context_found' }));
        }

        if (req.method === 'GET' && path === '/api/logs') {
            const limitParam = urlObj.searchParams.get('limit');
            const limit = Math.min(parseInt(limitParam || '200', 10), LOG_BUFFER_SIZE);
            res.writeHead(200);
            return res.end(JSON.stringify({ lines: logBuffer.slice(-limit) }));
        }

        if (req.method === 'GET' && path === '/api/logs/stream') {
            // Server-Sent Events for real-time log tailing
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no'
            });
            // Flush recent history first so the client sees context immediately
            const recentLines = logBuffer.slice(-50);
            for (const line of recentLines) {
                res.write(`data: ${JSON.stringify(line)}\n\n`);
            }
            sseClients.add(res);
            req.on('close', () => sseClients.delete(res));
            req.on('error', () => sseClients.delete(res));
        }

        if (req.method === 'POST' && path === '/api/remote/upload') {
            const secret = process.env.ARBITER_AUTH_SECRET;
            if (secret) {
                const clientSecret = req.headers['x-arbiter-secret'];
                if (clientSecret !== secret) {
                    res.writeHead(401);
                    res.end(JSON.stringify({ error: 'unauthorized' }));
                    return;
                }
            }

            const fileName = req.headers['x-file-name'] || 'file.bin';
            const uploadDir = pathModule.resolve(os.tmpdir(), 'arbiter-uploads');
            if (!fs.existsSync(uploadDir)) {
                fs.mkdirSync(uploadDir, { recursive: true });
            }

            const cleanFileName = pathModule.basename(fileName.toString()).replace(/[^a-zA-Z0-9_.-]/g, '_');
            const targetPath = pathModule.join(uploadDir, `${crypto.randomUUID()}-${cleanFileName}`);

            const writeStream = fs.createWriteStream(targetPath);
            req.pipe(writeStream);

            req.on('error', (err) => {
                writeStream.destroy();
                try { fs.unlinkSync(targetPath); } catch {}
                res.writeHead(500);
                res.end(JSON.stringify({ error: `Upload error: ${err.message}` }));
            });

            writeStream.on('error', (err) => {
                try { fs.unlinkSync(targetPath); } catch {}
                res.writeHead(500);
                res.end(JSON.stringify({ error: `Write error: ${err.message}` }));
            });

            writeStream.on('finish', () => {
                res.writeHead(200);
                res.end(JSON.stringify({ remotePath: targetPath }));
            });
            return;
        }

        if (req.method === 'GET' && path === '/api/remote/download') {
            const secret = process.env.ARBITER_AUTH_SECRET;
            if (secret) {
                const clientSecret = req.headers['x-arbiter-secret'];
                if (clientSecret !== secret) {
                    res.writeHead(401);
                    res.end(JSON.stringify({ error: 'unauthorized' }));
                    return;
                }
            }

            const requestedPath = urlObj.searchParams.get('path');
            if (!requestedPath) {
                res.writeHead(400);
                return res.end(JSON.stringify({ error: 'missing_path' }));
            }

            const uploadDir = pathModule.resolve(os.tmpdir(), 'arbiter-uploads');
            const targetPath = pathModule.resolve(requestedPath);

            if (!targetPath.startsWith(uploadDir)) {
                res.writeHead(400);
                return res.end(JSON.stringify({ error: 'invalid_path' }));
            }

            if (!fs.existsSync(targetPath)) {
                res.writeHead(404);
                return res.end(JSON.stringify({ error: 'file_not_found' }));
            }

            res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Disposition': `attachment; filename="${pathModule.basename(targetPath)}"`
            });

            const readStream = fs.createReadStream(targetPath);
            readStream.pipe(res);

            res.on('finish', () => {
                try { fs.unlinkSync(targetPath); } catch {}
            });

            readStream.on('error', (err) => {
                log(`[Broker] Error reading download file: ${err.message}`);
            });
            return;
        }

        res.writeHead(404);
        res.end(JSON.stringify({ error: 'not_found' }));
    } catch (e: any) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: e.message }));
    }
  });

  const BIND_HOST = process.env.ARBITER_BIND || '127.0.0.1';

  // --- WebSocket server for Remote Broker exec ---
  const wss = new WebSocketServer({ noServer: true });

  wss.on('connection', (ws: WebSocket) => {
      let child: ReturnType<typeof spawn> | null = null;
      let execToken: string | null = null;
      let finalArgs: string[] = [];
      let pulledFiles: string[] = [];
      const uploadDir = pathModule.resolve(os.tmpdir(), 'arbiter-uploads');

      ws.on('message', (raw) => {
          let msg: any;
          try { msg = JSON.parse(raw.toString()); } catch { return; }

          if (msg.type === 'heartbeat' && execToken) {
              leaseManager.touchHeartbeat(execToken);
              return;
          }

          if (msg.type === 'exec') {
              // Validate token
              if (!leaseManager.validateToken(msg.token)) {
                  ws.send(JSON.stringify({ type: 'error', message: 'invalid_token' }));
                  ws.close(1008, 'invalid_token');
                  return;
              }
              execToken = msg.token as string;
              leaseManager.touchHeartbeat(execToken); // keep lease alive

              const binPath = resolveRemoteBin(msg.resource || '');
              const binParts = binPath.split(' ');

              // Rewrite placeholders for pulled files
              pulledFiles = [];
              finalArgs = (msg.args || []).map((arg: string) => {
                  if (arg === 'ARBITER_PULL_FILE') {
                      if (!fs.existsSync(uploadDir)) {
                          fs.mkdirSync(uploadDir, { recursive: true });
                      }
                      const p = pathModule.join(uploadDir, `pulled-${crypto.randomUUID()}.bin`);
                      pulledFiles.push(p);
                      return p;
                  }
                  return arg;
              });

              log(`[Remote] exec ${msg.resource}: ${binParts[0]} ${finalArgs.join(' ')}`);

              child = spawn(binParts[0], [...binParts.slice(1), ...finalArgs], {
                  stdio: ['pipe', 'pipe', 'pipe'],
                  env: process.env
              });

              // Bounded Execution: Timeout & Escalation
              const timeoutMs = 3600000; // 1 hour default for remote long-running tasks
              const timer = setTimeout(() => {
                  if (child && !child.killed) {
                      log(`[Remote] Force-killing long-running command on ${msg.resource}`);
                      child.kill('SIGTERM');
                      setTimeout(() => { if (child && !child.killed) child.kill('SIGKILL'); }, 2000).unref();
                  }
              }, timeoutMs);

              child.stdout!.on('data', (d: Buffer) => {
                  if (ws.readyState === WebSocket.OPEN)
                      ws.send(JSON.stringify({ type: 'stdout', data: d.toString('base64') }));
              });
              child.stderr!.on('data', (d: Buffer) => {
                  if (ws.readyState === WebSocket.OPEN)
                      ws.send(JSON.stringify({ type: 'stderr', data: d.toString('base64') }));
              });
              child.on('exit', (code) => {
                  clearTimeout(timer);
                  log(`[Remote] exec exited with code ${code}`);

                  // Auto-cleanup uploaded files (files that were inputs in finalArgs)
                  for (const arg of finalArgs) {
                      if (arg.startsWith(uploadDir) && !pulledFiles.includes(arg)) {
                          try { fs.unlinkSync(arg); } catch {}
                      }
                  }

                  if (ws.readyState === WebSocket.OPEN) {
                      ws.send(JSON.stringify({ 
                          type: 'exit', 
                          code: code ?? -1,
                          pulledFiles: code === 0 ? pulledFiles : [] // only return pulled files on success
                      }));
                      ws.close(1000);
                  }

                  // If code !== 0, clean up pulled files too because they won't be downloaded
                  if (code !== 0) {
                      for (const p of pulledFiles) {
                          try { fs.unlinkSync(p); } catch {}
                      }
                  }
              });
              child.on('error', (e: Error) => {
                  clearTimeout(timer);
                  // Cleanup
                  for (const arg of finalArgs) {
                      if (arg.startsWith(uploadDir)) {
                          try { fs.unlinkSync(arg); } catch {}
                      }
                  }
                  for (const p of pulledFiles) {
                      try { fs.unlinkSync(p); } catch {}
                  }
                  ws.send(JSON.stringify({ type: 'error', message: `spawn failed: ${e.message}` }));
                  ws.close(1011);
              });
          }

          else if (msg.type === 'stdin' && child?.stdin) {
              child.stdin.write(Buffer.from(msg.data, 'base64'));
              if (execToken) leaseManager.touchHeartbeat(execToken); // Phase 2
          }
          else if (msg.type === 'stdin_end' && child?.stdin) {
              child.stdin.end();
          }

          else if (msg.type === 'signal' && child) {
              child.kill(msg.signal || 'SIGINT');
          }
      });

      ws.on('close', () => {
          if (child && !child.killed) {
              child.kill('SIGTERM');
              const c = child;
              setTimeout(() => { if (c && !c.killed) c.kill('SIGKILL'); }, 1500).unref();
          }
          // Clean up uploaded input files only — do NOT delete pulled output files,
          // as the shim still needs to download them after WS close.
          if (finalArgs) {
              for (const arg of finalArgs) {
                  if (arg.startsWith(uploadDir) && !pulledFiles.includes(arg)) {
                      try { fs.unlinkSync(arg); } catch {}
                  }
              }
          }
      });
      ws.on('error', () => {
          if (child && !child.killed) {
              child.kill('SIGTERM');
              const c = child;
              setTimeout(() => { if (c && !c.killed) c.kill('SIGKILL'); }, 1500).unref();
          }
          // On error, pulled files won't be downloaded — clean them up too
          if (finalArgs) {
              for (const arg of finalArgs) {
                  if (arg.startsWith(uploadDir)) {
                      try { fs.unlinkSync(arg); } catch {}
                  }
              }
          }
      });
  });

  server.on('upgrade', (req, socket, head) => {
      log(`[Broker] Upgrade request received for ${req.url}`);
      if (req.url === '/api/remote/exec') {
          // Phase 3: validate shared secret on WS upgrade
          const secret = process.env.ARBITER_AUTH_SECRET;
          if (secret) {
              const auth = req.headers['x-arbiter-secret'];
              if (auth !== secret) {
                  log(`[Broker] WS Auth failed`);
                  socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
                  socket.destroy();
                  return;
              }
          }
          log(`[Broker] Upgrading to WS...`);
          wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      } else {
          socket.destroy();
      }
  });

  server.listen(PORT, BIND_HOST, () => {
    const boundPort = (server.address() as { port: number }).port;
    // Emit a structured ready-line so the test harness can discover the
    // actual port when PORT=0 (OS-assigned). Must go to stdout directly
    // so it is always parseable regardless of log buffering.
    process.stdout.write(`ARBITER_PORT_READY=${boundPort}\n`);
    log(`ARBITER Broker running on http://${BIND_HOST}:${boundPort}`);
    if (BIND_HOST !== '127.0.0.1') {
        log(`[Broker] Remote Broker mode active — listening on ${BIND_HOST}:${boundPort}`);
        if (!process.env.ARBITER_AUTH_SECRET) {
            warn(`[Broker] WARNING: ARBITER_AUTH_SECRET is not set. Remote connections are unauthenticated.`);
        }
    }
  });
};

if (require.main === module) {
  const resume = process.argv.includes('--resume') || process.argv.includes('-r');
  const debugMode = process.argv.includes('--debug') || process.argv.includes('-d');
  if (debugMode) process.env.ARBITER_DEBUG = 'true';
  startBroker({ resume });
}
