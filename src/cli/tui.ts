import * as blessed from 'blessed';
import * as http from 'http';

const BROKER_PORT = process.env.ARBITER_PORT || '38401';
const BROKER_URL = `http://127.0.0.1:${BROKER_PORT}`;

function fetchAdminQueue(): Promise<any> {
    return new Promise((resolve, reject) => {
        http.get(`${BROKER_URL}/api/admin/queue`, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); } catch (e) { resolve(null); }
            });
        }).on('error', reject);
    });
}

function adminKill(resource: string, queueId?: string): Promise<any> {
    return new Promise((resolve) => {
        const body = JSON.stringify({ resource, queue_id: queueId });
        const opts = {
            hostname: '127.0.0.1',
            port: parseInt(BROKER_PORT),
            path: '/api/admin/lease/kill',
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        };
        const req = http.request(opts, (res) => {
            let d = ''; res.on('data', c => d += c);
            res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(null); } });
        });
        req.on('error', () => resolve(null));
        req.write(body);
        req.end();
    });
}

function adminMoveQueue(resource: string, queueId: string, direction: 'up' | 'down'): Promise<any> {
    return new Promise((resolve) => {
        const body = JSON.stringify({ resource, queue_id: queueId, direction });
        const opts = {
            hostname: '127.0.0.1',
            port: parseInt(BROKER_PORT),
            path: '/api/admin/queue/move',
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        };
        const req = http.request(opts, (res) => {
            let d = ''; res.on('data', c => d += c);
            res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(null); } });
        });
        req.on('error', () => resolve(null));
        req.write(body);
        req.end();
    });
}

function adminUpdatePriority(prioritySessions: string[]): Promise<any> {
    return new Promise((resolve) => {
        const body = JSON.stringify({ priority_sessions: prioritySessions });
        const opts = {
            hostname: '127.0.0.1',
            port: parseInt(BROKER_PORT),
            path: '/api/admin/priority',
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
        };
        const req = http.request(opts, (res) => {
            let d = ''; res.on('data', c => d += c);
            res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(null); } });
        });
        req.on('error', () => resolve(null));
        req.write(body);
        req.end();
    });
}

function fmtAge(seconds: number): string {
    if (seconds < 60) return `${seconds}s`;
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}m ${s}s`;
}

function fmtName(name: string | undefined, token_short: string): string {
    return name ? name : `<${token_short}...>`;
}

export function startTui() {
    const screen = blessed.screen({
        smartCSR: true,
        title: 'ARBITER TUI'
    });

    let activePanel: 'left' | 'right' = 'left';
    let resources: string[] = [];
    let selectedResource = 0;
    let selectedQueueRow = -1; // -1 = holder selected, >=0 = queue entry index
    let selectedPriorityRow = 0;
    let prioritySessions: string[] = [];
    let lastData: any = null;
    let inputActive = false;

    // Header bar
    const headerBox = blessed.box({
        top: 0,
        left: 0,
        width: '100%',
        height: 3,
        content: ' {bold}ARBITER TUI{/bold}   [Tab] Switch focus   [q] Quit',
        tags: true,
        style: { fg: 'white', bg: '#1a1a2e' }
    });

    // Left Panel (Resources & Queues)
    const leftPanel = blessed.box({
        top: 3,
        left: 0,
        width: '60%',
        height: '100%-4',
        label: ' {bold}Resources & Queues{/bold} ',
        border: 'line',
        tags: true,
        scrollable: true,
        alwaysScroll: true,
        style: {
            fg: 'white',
            bg: '#0d0d1a',
            border: { fg: '#00f0ff' } // Sleek Cyan for active
        }
    });

    // Right Panel (Priority Sessions List)
    const rightPanel = blessed.box({
        top: 3,
        left: '60%',
        width: '40%',
        height: '100%-4',
        label: ' {bold}Always Prioritize (Sessions){/bold} ',
        border: 'line',
        tags: true,
        scrollable: true,
        alwaysScroll: true,
        style: {
            fg: 'white',
            bg: '#0d0d1a',
            border: { fg: '#333355' } // Muted for inactive
        }
    });

    // Status / Help bar
    const statusBar = blessed.box({
        bottom: 0,
        left: 0,
        width: '100%',
        height: 1,
        content: '  Use Tab to switch focus between Panels',
        tags: true,
        style: { fg: '#aaaaaa', bg: '#111122' }
    });

    // Prompt for adding new prioritized session
    const prompt = blessed.prompt({
        parent: screen,
        border: 'line',
        height: 'shrink',
        width: 'half',
        top: 'center',
        left: 'center',
        label: ' {blue-fg}Add Prioritized Session{/blue-fg} ',
        tags: true,
        keys: true,
        vi: true,
        style: {
            fg: 'white',
            bg: '#1a1a2e',
            border: { fg: '#00f0ff' }
        }
    });

    screen.append(headerBox);
    screen.append(leftPanel);
    screen.append(rightPanel);
    screen.append(statusBar);

    function updateFooterHelp() {
        if (activePanel === 'left') {
            leftPanel.style.border.fg = '#00f0ff';
            rightPanel.style.border.fg = '#333355';
            statusBar.setContent('  {bold}Left Panel active:{/bold} [↑↓] Navigate | [[]/[]] Move item up/down | [K] Kill Holder | [r] Remove queue entry');
        } else {
            leftPanel.style.border.fg = '#333355';
            rightPanel.style.border.fg = '#00f0ff';
            statusBar.setContent('  {bold}Right Panel active:{/bold} [↑↓] Navigate | [[]/[]] Adjust priority level | [a] Add | [x] Delete prioritized');
        }
        screen.render();
    }

    screen.key(['escape', 'q', 'C-c'], () => {
        if (!inputActive) process.exit(0);
    });

    screen.key(['tab'], () => {
        if (inputActive) return;
        activePanel = activePanel === 'left' ? 'right' : 'left';
        updateFooterHelp();
    });

    // Up navigation
    screen.key(['up', 'k'], () => {
        if (inputActive) return;
        if (activePanel === 'left') {
            if (selectedQueueRow > -1) {
                selectedQueueRow--;
            } else {
                // cycle resource
                selectedResource = (selectedResource - 1 + resources.length) % Math.max(resources.length, 1);
                // default selected queue row to bottom of that resource's queue
                const resName = resources[selectedResource];
                const qDepth = lastData?.resources?.[resName]?.queue?.length || 0;
                selectedQueueRow = qDepth - 1;
            }
        } else {
            if (selectedPriorityRow > 0) selectedPriorityRow--;
        }
        render(lastData);
    });

    // Down navigation
    screen.key(['down', 'j'], () => {
        if (inputActive) return;
        if (activePanel === 'left') {
            const resName = resources[selectedResource];
            const qDepth = lastData?.resources?.[resName]?.queue?.length || 0;
            if (selectedQueueRow < qDepth - 1) {
                selectedQueueRow++;
            } else {
                // cycle resource
                selectedResource = (selectedResource + 1) % Math.max(resources.length, 1);
                selectedQueueRow = -1; // select holder
            }
        } else {
            if (selectedPriorityRow < prioritySessions.length - 1) selectedPriorityRow++;
        }
        render(lastData);
    });

    // Move item UP using '['
    screen.key(['['], async () => {
        if (inputActive) return;
        if (activePanel === 'left') {
            if (resources.length === 0 || selectedQueueRow < 0) return;
            const res = resources[selectedResource];
            const q = lastData?.resources?.[res]?.queue || [];
            if (selectedQueueRow >= q.length) return;
            const entry = q[selectedQueueRow];
            statusBar.setContent(`  {yellow-fg}Moving queue entry ${entry.id} up...{/yellow-fg}`);
            screen.render();
            const success = await adminMoveQueue(res, entry.id, 'up');
            if (success) {
                if (selectedQueueRow > 0) selectedQueueRow--;
                statusBar.setContent(`  {green-fg}Done: queue entry moved up.{/green-fg}`);
            } else {
                statusBar.setContent(`  {red-fg}Cannot move item up past ready status.{/red-fg}`);
            }
        } else {
            if (selectedPriorityRow > 0) {
                const temp = prioritySessions[selectedPriorityRow];
                prioritySessions[selectedPriorityRow] = prioritySessions[selectedPriorityRow - 1];
                prioritySessions[selectedPriorityRow - 1] = temp;
                selectedPriorityRow--;
                statusBar.setContent(`  {yellow-fg}Updating prioritized session order...{/yellow-fg}`);
                screen.render();
                await adminUpdatePriority(prioritySessions);
                statusBar.setContent(`  {green-fg}Priorities adjusted.{/green-fg}`);
            }
        }
        render(lastData);
    });

    // Move item DOWN using ']'
    screen.key([']'], async () => {
        if (inputActive) return;
        if (activePanel === 'left') {
            if (resources.length === 0 || selectedQueueRow < 0) return;
            const res = resources[selectedResource];
            const q = lastData?.resources?.[res]?.queue || [];
            if (selectedQueueRow >= q.length) return;
            const entry = q[selectedQueueRow];
            statusBar.setContent(`  {yellow-fg}Moving queue entry ${entry.id} down...{/yellow-fg}`);
            screen.render();
            const success = await adminMoveQueue(res, entry.id, 'down');
            if (success) {
                if (selectedQueueRow < q.length - 1) selectedQueueRow++;
                statusBar.setContent(`  {green-fg}Done: queue entry moved down.{/green-fg}`);
            } else {
                statusBar.setContent(`  {red-fg}Cannot move item down.{/red-fg}`);
            }
        } else {
            if (selectedPriorityRow < prioritySessions.length - 1) {
                const temp = prioritySessions[selectedPriorityRow];
                prioritySessions[selectedPriorityRow] = prioritySessions[selectedPriorityRow + 1];
                prioritySessions[selectedPriorityRow + 1] = temp;
                selectedPriorityRow++;
                statusBar.setContent(`  {yellow-fg}Updating prioritized session order...{/yellow-fg}`);
                screen.render();
                await adminUpdatePriority(prioritySessions);
                statusBar.setContent(`  {green-fg}Priorities adjusted.{/green-fg}`);
            }
        }
        render(lastData);
    });

    // Left Panel Specific: Kill holder
    screen.key(['K'], async () => {
        if (inputActive || activePanel !== 'left') return;
        if (resources.length === 0) return;
        const res = resources[selectedResource];
        statusBar.setContent(`  {yellow-fg}Killing holder for ${res}...{/yellow-fg}`);
        screen.render();
        await adminKill(res);
        statusBar.setContent(`  {green-fg}Done: holder for ${res} killed.{/green-fg}`);
        screen.render();
    });

    // Left Panel Specific: Remove queue entry
    screen.key(['r'], async () => {
        if (inputActive || activePanel !== 'left') return;
        if (resources.length === 0 || selectedQueueRow < 0) return;
        const res = resources[selectedResource];
        const q = lastData?.resources?.[res]?.queue || [];
        if (selectedQueueRow >= q.length) return;
        const entry = q[selectedQueueRow];
        statusBar.setContent(`  {yellow-fg}Removing queue entry ${entry.id}...{/yellow-fg}`);
        screen.render();
        await adminKill(res, entry.id);
        if (selectedQueueRow >= q.length - 1) selectedQueueRow = Math.max(q.length - 2, -1);
        statusBar.setContent(`  {green-fg}Done: queue entry removed.{/green-fg}`);
        screen.render();
    });

    // Right Panel Specific: Add prioritized session name
    screen.key(['a'], () => {
        if (inputActive || activePanel !== 'right') return;
        inputActive = true;
        prompt.input('Enter session name to prioritize:', '', async (err, value) => {
            inputActive = false;
            if (!err && value) {
                const name = value.trim();
                if (name && !prioritySessions.includes(name)) {
                    prioritySessions.push(name);
                    statusBar.setContent(`  {yellow-fg}Saving prioritize list...{/yellow-fg}`);
                    screen.render();
                    await adminUpdatePriority(prioritySessions);
                    statusBar.setContent(`  {green-fg}Added prioritized session: ${name}{/green-fg}`);
                }
            }
            screen.render();
        });
    });

    // Right Panel Specific: Delete prioritized session name
    screen.key(['x'], async () => {
        if (inputActive || activePanel !== 'right') return;
        if (prioritySessions.length === 0) return;
        const removed = prioritySessions.splice(selectedPriorityRow, 1)[0];
        selectedPriorityRow = Math.max(0, Math.min(selectedPriorityRow, prioritySessions.length - 1));
        statusBar.setContent(`  {yellow-fg}Saving prioritize list...{/yellow-fg}`);
        screen.render();
        await adminUpdatePriority(prioritySessions);
        statusBar.setContent(`  {green-fg}Removed prioritize rule for: ${removed}{/green-fg}`);
        screen.render();
        render(lastData);
    });

    function render(data: any) {
        if (!data) return;
        lastData = data;
        resources = Object.keys(data.resources || {});
        prioritySessions = data.prioritySessions || [];

        if (selectedResource >= resources.length) selectedResource = 0;
        if (selectedPriorityRow >= prioritySessions.length) selectedPriorityRow = Math.max(0, prioritySessions.length - 1);

        // --- Render Left Panel ---
        let leftContent = '';
        if (resources.length === 0) {
            leftContent = '\n  {gray-fg}No resources active in broker.{/gray-fg}';
        }

        resources.forEach((resName, ri) => {
            const info = data.resources[resName];
            const isSelected = activePanel === 'left' && ri === selectedResource;
            const resBg = isSelected ? '{cyan-fg}' : '{white-fg}';
            const resBgEnd = isSelected ? '{/cyan-fg}' : '{/white-fg}';

            leftContent += `\n  ${resBg}━━━ ${resName} ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${resBgEnd}\n`;

            const holder = info.holder;
            if (holder) {
                const stateColor = holder.state === 'GRANTED' ? '{green-fg}'
                    : holder.state === 'EXPIRING' ? '{yellow-fg}'
                    : holder.state === 'DRAINING' ? '{magenta-fg}'
                    : '{gray-fg}';
                const stateEnd = holder.state === 'GRANTED' ? '{/green-fg}'
                    : holder.state === 'EXPIRING' ? '{/yellow-fg}'
                    : holder.state === 'DRAINING' ? '{/magenta-fg}'
                    : '{/gray-fg}';
                const holderName = fmtName(holder.session_name, holder.token_short);
                const age = holder.age_seconds !== undefined ? fmtAge(holder.age_seconds) : '?';
                leftContent += `  {bold}HOLDER:{/bold}  ${stateColor}${holderName}${stateEnd} (${holder.state}, ${age})\n`;
                if (isSelected && selectedQueueRow === -1) {
                    leftContent += `          {inverse} ← selected  [K] force-kill this holder {/inverse}\n`;
                }
            } else {
                leftContent += `  {bold}HOLDER:{/bold}  {gray-fg}(free){/gray-fg}\n`;
            }

            const queue: any[] = info.queue || [];
            if (queue.length === 0) {
                leftContent += `  {bold}QUEUE:{/bold}   {gray-fg}(empty){/gray-fg}\n`;
            } else {
                leftContent += `  {bold}QUEUE:{/bold}\n`;
                queue.forEach((entry: any, qi: number) => {
                    const entryName = fmtName(entry.session_name, entry.id.substring(2));
                    const wait = fmtAge(entry.waiting_seconds || 0);
                    const isEntrySelected = isSelected && qi === selectedQueueRow;
                    const prefix = isEntrySelected ? `{inverse}` : '';
                    const suffix = isEntrySelected ? `{/inverse}` : '';
                    const modeTag = entry.wait_mode === 'ASYNC' ? '{yellow-fg}[async]{/yellow-fg}' : '{blue-fg}[block]{/blue-fg}';
                    
                    // Show a star indicator if this session matches a prioritization rule
                    const isPrioritized = prioritySessions.includes(entry.session_name || '');
                    const starTag = isPrioritized ? '{yellow-fg}★{/yellow-fg} ' : '';

                    leftContent += `    ${prefix}${entry.position}. ${starTag}{bold}${entryName}{/bold}  ${modeTag}  {gray-fg}waiting ${wait}{/gray-fg}${suffix}\n`;
                    if (isEntrySelected) {
                        leftContent += `       {inverse} [[]/[]] move row | [r] remove from queue {/inverse}\n`;
                    }
                });
            }
        });
        leftPanel.setContent(leftContent);

        // --- Render Right Panel ---
        let rightContent = '\n';
        if (prioritySessions.length === 0) {
            rightContent += '  {gray-fg}No priority session rules registered.{/gray-fg}\n\n';
            rightContent += '  Sessions added here are automatically\n  promoted to the head of the wait queue.\n\n';
            rightContent += '  Press {bold}[a]{/bold} to register your first rule.';
        } else {
            rightContent += '  {yellow-fg}Session Name (priority order 1=max){/yellow-fg}\n';
            rightContent += '  {gray-fg}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━{/gray-fg}\n';
            prioritySessions.forEach((sessionName, pi) => {
                const isSelected = activePanel === 'right' && pi === selectedPriorityRow;
                const prefix = isSelected ? `{inverse}` : '';
                const suffix = isSelected ? `{/inverse}` : '';
                rightContent += `  ${prefix}${pi + 1}. ★ {bold}${sessionName}{/bold}${suffix}\n`;
                if (isSelected) {
                    rightContent += `     {inverse} [[]/[]] reorder | [x] delete rule {/inverse}\n`;
                }
            });
        }
        rightPanel.setContent(rightContent);

        screen.render();
    }

    // Initial state setup
    updateFooterHelp();

    setInterval(async () => {
        try {
            const data = await fetchAdminQueue();
            if (data) {
                render(data);
            } else {
                leftPanel.setContent(`{red-fg}Broker response parsing failed.{/red-fg}`);
                screen.render();
            }
        } catch (e) {
            leftPanel.setContent(
                `{red-fg}Could not connect to ARBITER daemon on 127.0.0.1:${BROKER_PORT}{/red-fg}\n\n` +
                `{gray-fg}Ensure the broker is running: arbiter start{/gray-fg}`
            );
            screen.render();
        }
    }, 1000);
}

if (require.main === module) {
    startTui();
}
