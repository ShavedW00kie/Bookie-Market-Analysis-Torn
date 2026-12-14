// ==UserScript==
// @name         Torn Bookie Market Analyst
// @namespace    https://github.com/ShavedW00kie/
// @version      0.2.11
// @description  Verification release: read-only external odds, paper analysis, and sanitized DOM capture. Observed Torn rows with calculated returns; external matching remains unverified.
// @author       ShavedW00kie (Torn: ThaWookie [2954173] )
// @license      BSD-3-Clause
// @match        https://www.torn.com/page.php*
// @run-at       document-end
// @noframes
// @grant        GM_info
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.xmlHttpRequest
// @connect      api.the-odds-api.com
// @connect      gamma-api.polymarket.com
// @connect      clob.polymarket.com
// ==/UserScript==

/* VERIFIED-CORE / DOM-EVIDENCE RELEASE, NOT A FINISHED AUTOMATIC BOOKIE ANALYST.
 * Torn parser limited to supplied fixtures; external matching unverified. No bet placement.
 * See README and provider audit for blocked requirements.
 */
(function (nativeInfo) {
    "use strict";
    if (location.hostname !== "www.torn.com" || location.pathname !== "/page.php" ||
        new URLSearchParams(location.search).get("sid") !== "bookie") return;
/* Pure analysis functions. No DOM, credentials, or network. BSD-3-Clause. */
const Core = (() => {
    const fail = message => { throw new Error(message); };
    const number = (value, name = 'number') => {
        if (value === null || value === undefined || typeof value === 'boolean' || String(value).trim() === '') fail(`Missing ${name}`);
        const n = Number(value);
        if (!Number.isFinite(n)) fail(`Invalid ${name}`);
        return n;
    };
    const decimal = (value, format = 'decimal') => {
        let d;
        if (format === 'fractional') {
            const match = String(value).trim().match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
            if (!match || Number(match[2]) <= 0) fail('Invalid fractional odds');
            d = 1 + Number(match[1]) / Number(match[2]);
        } else if (format === 'american') {
            const a = number(value, 'American odds');
            if (Math.abs(a) < 100) fail('American odds must be at least +100 or at most -100');
            d = a > 0 ? 1 + a / 100 : 1 + 100 / -a;
        } else if (format === 'decimal') d = number(value, 'decimal odds');
        else fail('Unsupported odds format');
        if (d <= 1 || d > 1000000) fail('Decimal odds must exceed 1 and be at most 1,000,000');
        return d;
    };
    const probability = value => {
        const p = number(value, 'probability');
        if (p < 0 || p > 1) fail('Probability outside [0,1]');
        return p;
    };
    const normalize = values => {
        if (!Array.isArray(values) || values.length < 2) fail('At least two exhaustive outcomes required');
        const v = values.map(probability), sum = v.reduce((a, b) => a + b, 0);
        if (sum <= 0) fail('Zero probability mass');
        return v.map(x => x / sum);
    };
    const devig = odds => normalize(odds.map(o => 1 / decimal(o)));
    const payouts = (stake, odds, p, settlement = 'win-lose') => {
        const s = number(stake, 'stake'), d = decimal(odds);
        if (s < 0 || s > 1e9) fail('Stake must be from 0 through 1,000,000,000');
        if (settlement !== 'win-lose') fail('Expected value unavailable for this settlement model');
        const result = {gross: s * d, net: s * (d - 1), loss: s, breakEven: 1 / d};
        if (p !== null && p !== undefined) {
            p = probability(p);
            Object.assign(result, {expected: s * (p * d - 1), roi: p * d - 1, edge: p - 1 / d});
        }
        return result;
    };
    const settledNet = (stake, odds, result) => {
        const x = payouts(stake, odds, null);
        if (result === 'win') return x.net;
        if (result === 'loss') return -x.loss;
        if (result === 'void' || result === 'push') return 0;
        fail('Unsupported settlement; do not approximate partial wins');
    };
    const name = value => String(value ?? '').normalize('NFKC').toLocaleLowerCase('en-US').replace(/\s+/g, ' ').trim();
    const timestamp = value => {
        if (typeof value !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/.test(value)) fail('Explicit ISO time zone required');
        const n = Date.parse(value);
        if (!Number.isFinite(n)) fail('Invalid timestamp');
        return n;
    };
    const median = array => {
        if (!array.length) fail('No observations');
        const a = [...array].sort((x, y) => x - y), mid = Math.floor(a.length / 2);
        return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
    };
    const sourceId = value => name(value).replace(/[^a-z0-9]/g, '');
    const compareEvents = (a, b, aliases = {}) => {
        // Aliases are sport-scoped exact name pairs, never fuzzy substring matches.
        const canon = v => name(aliases[`${name(a.sport)}:${name(v)}`] || v);
        const bad = reason => ({ok: false, score: 0, reason});
        if (!a || !b) return bad('Missing event');
        for (const field of ['sport','league','marketType','period','scope','settlementSignature']) {
            if (!name(a[field]) || !name(b[field])) return bad(`Unknown ${field}`);
            if (name(a[field]) !== name(b[field])) return bad(`Different ${field}`);
        }
        if (a.rulesVerified !== true || b.rulesVerified !== true) return bad('Settlement rules not independently verified');
        if (a.marketType !== 'winner' || !['match','series'].includes(a.scope)) return bad('Unsupported market structure');
        if (a.status !== 'prematch' || b.status !== 'prematch') return bad('Live, postponed, or closed event');
        if (a.scope === 'series' && (!Number.isInteger(a.bestOf) || a.bestOf !== b.bestOf)) return bad('Unknown or different best-of format');
        if (!Array.isArray(a.participants) || !Array.isArray(b.participants)) return bad('Missing participants');
        const ap = a.participants.map(canon).sort(), bp = b.participants.map(canon).sort();
        if (ap.length !== 2 || bp.length !== 2 || new Set(ap).size !== 2 || new Set(bp).size !== 2 || ap.join('\u0000') !== bp.join('\u0000')) return bad('Participant mismatch');
        let delta;
        try { delta = Math.abs(timestamp(a.start) - timestamp(b.start)); } catch (_) { return bad('Unknown start time'); }
        if (delta > 5 * 60000) return bad('Start differs by more than five minutes; rescheduling requires review');
        if (a.exhaustive !== true || b.exhaustive !== true) return bad('Incomplete outcomes');
        const ao = (a.outcomes || []).map(canon), bo = (b.outcomes || []).map(canon);
        if (ao.length < 2 || ao.length > 3 || new Set(ao).size !== ao.length || new Set(bo).size !== bo.length || [...ao].sort().join('\u0000') !== [...bo].sort().join('\u0000')) return bad('Outcome mismatch');
        return {ok: true, score: delta === 0 ? 100 : 95, reason: 'Exact identity and verified rule match; score is not a win probability', order: ao.map(x => bo.indexOf(x))};
    };
    const chooseEvent = (target, candidates, aliases = {}) => {
        const matches = candidates.map(event => ({event, match: compareEvents(target, event, aliases)})).filter(x => x.match.ok);
        const unique = new Map(matches.map(x => [x.event.id, x]));
        if (unique.size !== 1) return {ok:false, reason: unique.size ? 'Ambiguous matching fixtures' : 'No verified compatible fixture'};
        return [...unique.values()][0];
    };
    const consensus = (sources, outcomes, now, maxAgeMs = 300000) => {
        const accepted = new Map(), rejected = [];
        for (const s of sources) {
            try {
                if (!s.compatible || !s.exhaustive) fail('Rules/outcome completeness unverified');
                if (!Array.isArray(s.probabilities) || s.probabilities.length !== outcomes.length) fail('Missing outcomes');
                const t = timestamp(s.updatedAt);
                if (t > now + 30000 || now - t > maxAgeMs) fail('Stale or future source timestamp');
                if (!s.underlyingSource) fail('Unknown underlying source');
                const values = s.probabilities.map(probability);
                if (Math.abs(values.reduce((a,b)=>a+b,0)-1) > 1e-6) fail('Source probabilities do not sum to one');
                const id = sourceId(s.underlyingSource);
                if (!id) fail('Unknown source');
                const existing = accepted.get(id);
                if (!existing || timestamp(existing.updatedAt) < t) accepted.set(id, {...s, probabilities: values});
            } catch (e) { rejected.push({source:s.underlyingSource || 'unknown', reason:e.message}); }
        }
        const data = [...accepted.values()];
        if (!data.length) return {available:false, rejected};
        const raw = outcomes.map((_,i) => median(data.map(s=>s.probabilities[i])));
        const probabilities = normalize(raw);
        const spread = outcomes.map((_,i) => Math.max(...data.map(s=>s.probabilities[i]))-Math.min(...data.map(s=>s.probabilities[i])));
        return {available:true, probabilities, spread, count:data.length, sources:data, rejected,
            renormalized:Math.abs(raw.reduce((a,b)=>a+b,0)-1)>1e-9,
            label:data.length===1?'Single-source estimate':'Median consensus'};
    };
    const quoteQuality = (book, now, maxAgeMs) => {
        const reasons=[];
        const spread=book.ask-book.bid;
        if(!Number.isFinite(spread)||spread<0)reasons.push('Invalid spread');
        else if(spread>0.05+1e-12)reasons.push('Wide spread: exceeds 5 percentage points');
        if(!Number.isFinite(book.bidSize)||!Number.isFinite(book.askSize)||Math.min(book.bidSize,book.askSize)<100)reasons.push('Thin best-price liquidity: fewer than 100 shares on a side');
        const age=now-Date.parse(book.updatedAt);
        if(!Number.isFinite(age)||age>maxAgeMs||age < -30000)reasons.push('Stale or invalid quote time');
        return {ok:reasons.length===0,reasons,spread};
    };
    const midpoint = (bid, ask, bidSize, askSize, maxSpread = 0.1) => {
        bid=probability(bid); ask=probability(ask);
        if (bid <= 0 || ask >= 1 || ask < bid) fail('Empty or crossed order book');
        if (number(bidSize)<=0 || number(askSize)<=0) fail('No two-sided liquidity');
        if (ask-bid>maxSpread) fail('Wide spread');
        return {p:(bid+ask)/2, spread:ask-bid};
    };
    const redact = (value, secrets = []) => {
        let text = typeof value === 'string' ? value : JSON.stringify(value, (key, item) => /api.?key|token|authorization|password|cookie|secret|signature|email/i.test(key) ? '[REDACTED]' : item);
        text = String(text ?? '');
        for (const secret of secrets.filter(Boolean).sort((a,b)=>b.length-a.length)) {
            text = text.split(secret).join('[REDACTED]').split(encodeURIComponent(secret)).join('[REDACTED]');
        }
        return text.replace(/([?&](?:api[_-]?key|key|token|signature|auth)[^=\s]*=)[^&\s"<>]+/gi,'$1[REDACTED]')
            .replace(/Bearer\s+[^\s"<>]+/gi,'Bearer [REDACTED]')
            .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,'[EMAIL]');
    };
    const journalStats = rows => {
        const settled = rows.filter(r=>r.result !== 'pending').sort((a,b)=>a.settledAt-b.settledAt);
        let profit=0, turnover=0, peak=0, drawdown=0, brier=0, scored=0;
        for (const r of settled) {
            profit+=settledNet(r.stake,r.odds,r.result);
            if (r.result!=='void' && r.result!=='push') turnover+=r.stake;
            peak=Math.max(peak,profit); drawdown=Math.max(drawdown,peak-profit);
            if (r.p !== null && ['win','loss'].includes(r.result)) { brier+=(r.p-(r.result==='win'?1:0))**2; scored++; }
        }
        return {profit,turnover,roi:turnover?profit/turnover:null,drawdown,brier:scored?brier/scored:null,scored,pending:rows.filter(r=>r.result==='pending').reduce((a,b)=>a+b.stake,0)};
    };
    return {number, decimal, probability, normalize, devig, payouts, settledNet, name, timestamp, median, sourceId, compareEvents, chooseEvent, consensus, midpoint, quoteQuality, redact, journalStats};
})();

/**
 * File: userscript-debugger-module.js
 * Version: 1.0.5
 * Module ID: userscript-debugger-module
 * 2026-12-12: preserve named counters, filter private fields before clipping,
 * stop on focus loss or detach, batch watch paints and isolate debugger UI.
 * In-memory only. No network, storage, interception or independent matches.
 * Send reviewed event names, numeric counts/statuses and route templates only.
 * Never supply page text, raw responses, secrets, proxies or personal data.
 * Filters cannot identify arbitrary prose or private application identifiers.
 * Structural selectors are best effort. Review reports before sharing.
 * Limits below count UTF-16 units. Copy includes all retained entries.
 * Sample up to 8 changes per delivery, retain 40. Re-pick after replacement.
 * Host owns settings, donations and teardown. If GM_info.script.name is
 * unavailable use the literal host name. Bind once per mounted settings row.
 * Keep the toggle and Copy Logs to Clipboard beside the support controls.
 * Frozen API. log(message, level="INFO"), info/warn/error(message), clear(),
 * stopInspection() and destroy() return undefined. toggleView() returns
 * visibility. inspect(), inspectElement(node) and watchElement(node=selection)
 * return success booleans. getInspectionReport() returns plain text.
 * copy(button=null) and copyInspection(button=null) resolve to booleans.
 * Only use inspection on the page the user opened and is actively viewing.
 * Blur ends selection. Stop watch retains only selection lifecycle tracking.
 * Clipboard fallback briefly creates a read-only textarea in the page.
 * Reserved count labels are literal only as keys. Other ambiguous credential-
 * shaped names get distinct masked labels. No raw headers or stack traces.
 * Advanced Modular Userscript Debugger with optional DOM Inspector
 * Author: ShavedW00kie (Torn: ThaWookie [2954173] )
 * Namespace: https://github.com/ShavedW00kie/
 * Target: Embedded inside a Torn.com userscript IIFE (desktop and TornPDA).
 * License: BSD-3-Clause
 *
 * Copyright (c) 2026 ShavedW00kie
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 * 1. Redistributions of source code must retain the above copyright notice,
 *    this list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the documentation
 *    and/or other materials provided with the distribution.
 * 3. Neither the name of the copyright holder nor the names of its contributors
 *    may be used to endorse or promote products derived from this software
 *    without specific prior written permission.
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
 * AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
 * IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
 * ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
 * LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
 * CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
 * SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
 * INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
 * CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
 * ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
 * POSSIBILITY OF SUCH DAMAGE.
 *
 * Integration inside the host userscript's IIFE, AFTER this function definition:
 *   const MyDebug = initializeModularDebugger(GM_info.script.name);
 *   MyDebug.log("Ready");
 *   bugButton.addEventListener("click", () => MyDebug.toggleView());
 *   copyButton.addEventListener("click", function () { void MyDebug.copy(this); });
 *   // Optional: MyDebug.inspect(), MyDebug.inspectElement(element),
 *   // MyDebug.watchElement(element), MyDebug.stopInspection(), MyDebug.destroy().
 *
 * This file is a source module, not an independently installable userscript.
 * The host userscript supplies its own ==UserScript== metadata and IIFE.
 */
function initializeModularDebugger(scriptNamespace) {
    "use strict";
    if (scriptNamespace === undefined) scriptNamespace = "App";


    const randomId = (() => {
        try {
            if (typeof crypto !== "undefined" && crypto.randomUUID) {
                return crypto.randomUUID().replace(/-/g, "");
            }
        } catch (_) { /* WebView fallback. */ }
        return Math.random().toString(36).slice(2) + Date.now().toString(36);
    })();
    const id = `tw-debug-${randomId}`;
    const LIMITS = Object.freeze({
        buffer: (10 * 1024 * 1024) - (900 * 1024),
        entry: 64 * 1024,
        renderEntries: 180,
        renderChars: 128 * 1024,
        report: 15000,
        html: 6000,
        parents: 6,
        children: 12,
        nodes: 65,
        mutations: 40
    });
    const state = {
        logs: [], head: 0, length: 0, destroyed: false, 
        controls: new Map(), frames: new Set(), statuses: new Map(), resizeObserver: null,
        root: null, logArea: null, inspector: null, inspectorText: null,
        style: null, statusBar: null, highlight: null,
        panelMode: "logs", selected: null, picking: false,
        watching: false, changeLog: [],
        observer: null, parentObserver: null, uiObserver: null,
        observedBody: null, renderPending: false,
        pendingMutations: 0, mutationLogPending: false,
        viewportListeners: false, highlightPending: false
    };
    const SENSITIVE = /(?:key$|headers?|payload|postdata|requestbody|response(?!Status|Time|Code|Count)|body$|private|^form|formData|value$|^text$|pageText|innerText|textContent|html|stack|url|href|query|^data$|api[_-]?key|apikey|token|auth|authorization|cookie|secret|passwd|password|csrf|session|bearer|credential|client[_-]?secret|refresh[_-]?token|access[_-]?token)/i;
    const SAFE_ATTRIBUTES = new Set([
        "id", "class", "role", "type", "aria-expanded",
        "aria-hidden", "data-testid", "data-test", "data-role", "data-state"
    ]);

    /* ---------- Redacted, bounded logging ---------- */
    const counters = new Set(["outsideContainer", "comparisonErrors"]);
    const namespace = typeof scriptNamespace === "string" ? redact(scriptNamespace) : "App";
    function redact(value) {
        const text = String(value);
        // Drop whole credential-bearing lines, including multi-cookie tails.
        // Match each assignment name once even on long repeated input.
        const clean = /[:=]|\b(?:bearer|basic|apikey)\s/i.test(text) ?
            text.split(/\r?\n/).map(line => {
                if (/\b(?:bearer|basic|apikey)\s/i.test(line)) return "[REDACTED]";
                const assignment = /(?:^|[^\w-])([\w-]+)["']?\s*[:=]/g;
                let match;
                while ((match = assignment.exec(line))) {
                    if (SENSITIVE.test(match[1])) return "[REDACTED]";
                    assignment.lastIndex--; // Reuse the delimiter for chained assignments.
                }
                return line;
            }).join("\n") : text;
        return clean
            .replace(/(?:[a-z][\w+.-]{0,20}:\/\/|\/\/|(?:^|\s)\/[^\s?]*[?#]|\?\w+=|\b(?:data|javascript|mailto):)[^\s]*/gi, "[URL OMITTED]")
            .replace(/(^|[^A-Za-z0-9])[A-Za-z0-9]{16}(?![A-Za-z0-9])/g, "$1[POSSIBLE KEY REDACTED]");
    }
    function fieldName(result, key) {
        const base = counters.has(key) ? key : trim(redact(key), 160);
        let name = base;
        for (let i = 2; Object.prototype.hasOwnProperty.call(result, name); i++) name = base + "#" + i;
        return name;
    }

    // Does not call getters or toJSON. Proxies can still execute traps; never
    // deliberately pass hostile proxies to an in-process diagnostic function.
    function safeSerialize(value) {
        let remaining = 240;
        const path = new WeakSet();
        function visit(item, depth) {
            if (--remaining < 0) return "[Traversal limit]";
            if (typeof item === "string") return trim(redact(item), 8192);
            if (typeof item === "number" && /^\d{16}$/.test(String(item))) return "[POSSIBLE KEY REDACTED]";
            if (item === null || typeof item === "boolean" || typeof item === "number") return item;
            if (typeof item === "undefined") return "[undefined]";
            if (typeof item === "bigint" || typeof item === "symbol") return redact(item);
            if (typeof item === "function") return "[Function]";
            if (path.has(item)) return "[Circular]";
            if (depth >= 5) return "[Depth limit]";
            path.add(item);
            try {
                const result = Object.create(null);
                let count = 0;
                // Lazy stack formatting can invoke custom message/name getters.
                if (item instanceof Error) {
                    for (const key of ["name", "message"]) {
                        const d = Object.getOwnPropertyDescriptor(item, key);
                        result[key] = d && "value" in d ? visit(d.value, depth + 1) : "[Unavailable/accessor]";
                    }
                    result.stack = "[REDACTED]";
                }
                if (typeof Node === "function" && item instanceof Node) return "[DOM omitted]";
                // for-in permits early exit without allocating Object.keys for
                // every property. Reflection itself is not a hard time limit.
                for (const key in item) {
                    if (!Object.prototype.hasOwnProperty.call(item, key)) continue;
                    if (++count > 40 || remaining <= 0) { result["[Truncated]"] = true; break; }
                    const descriptor = Object.getOwnPropertyDescriptor(item, key);
                    if (item instanceof Error && ["name", "message", "stack"].includes(key)) continue;
                    result[fieldName(result, key)] = SENSITIVE.test(key) ? "[REDACTED]"
                        : descriptor && "value" in descriptor ? visit(descriptor.value, depth + 1) : "[Accessor omitted]";
                }
                return result;
            } catch (_) { return "[Unserializable]"; }
            finally { path.delete(item); }
        }
        try {
            if (typeof value === "string") return trim(redact(value), LIMITS.entry);
            return JSON.stringify(visit(value, 0));
        } catch (_) { return "[Unserializable]"; }
    }
    function scheduleFrame(callback) {
        if (state.destroyed) return;
        if (typeof requestAnimationFrame !== "function") { callback(); return; }
        const handle = requestAnimationFrame(() => {
            state.frames.delete(handle);
            if (!state.destroyed) callback();
        });
        state.frames.add(handle);
    }
    function trim(text, max) {
        text = String(text);
        return text.length > max ? `${text.slice(0, Math.max(0, max - 17))}[TRUNCATED]` : text;
    }
    function log(message, level = "INFO") {
        if (state.destroyed) return;
        const label = typeof level === "string" && /^(INFO|WARN|ERROR|DEBUG)$/i.test(level) ? level.toUpperCase() : "INFO";
        const timestamp = new Date().toISOString();
        const entry = trim(`[${timestamp}] [${label}] ${safeSerialize(message)}`, LIMITS.entry);
        const size = entry.length + 1;
        while (state.head < state.logs.length && state.length + size > LIMITS.buffer) {
            state.length -= state.logs[state.head].length + 1;
            state.logs[state.head++] = null; // Release pruned strings immediately.
        }
        if (state.head > 2048) { state.logs = state.logs.slice(state.head); state.head = 0; }
        state.logs.push(entry);
        state.length += size;
        queueRender();
    }
    const info = message => log(message, "INFO");
    const warn = message => log(message, "WARN");
    const error = message => log(message, "ERROR");
    function clear() {
        state.logs.length = 0;
        state.head = 0;
        state.length = 0;
        renderLogs();
    }
    function queueRender() {
        if (!state.logArea || !state.root || state.root.hidden || state.panelMode !== "logs") return;
        if (state.renderPending) return;
        state.renderPending = true;
        scheduleFrame(() => { state.renderPending = false; renderLogs(); });
    }
    function renderLogs() {
        if (state.destroyed || !state.root || state.root.hidden || !state.logArea || !state.logArea.isConnected || state.panelMode !== "logs") return;
        const subset = [];
        let chars = 0;
        for (let i = state.logs.length - 1; i >= state.head && subset.length < LIMITS.renderEntries; i--) {
            if (chars + state.logs[i].length + 1 > LIMITS.renderChars) break;
            subset.unshift(state.logs[i]); chars += state.logs[i].length + 1;
        }
        const skipped = state.logs.length - state.head - subset.length;
        state.logArea.textContent = (skipped ? `[${skipped} earlier entries retained for copying]\n` : "") + subset.join("\n");
        state.logArea.scrollTop = state.logArea.scrollHeight;
    }

    /* ---------- Clipboard (Tampermonkey, TornPDA, browser) ---------- */
    function copyFallback(text) {
        if (!document.body) return false;
        const input = document.createElement("textarea");
        const previousFocus = document.activeElement;
        const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
        const ranges = [];
        if (selection) for (let i = 0; i < selection.rangeCount; i++) ranges.push(selection.getRangeAt(i).cloneRange());
        let caret = null;
        try { if (previousFocus && typeof previousFocus.selectionStart === "number") caret = [previousFocus.selectionStart, previousFocus.selectionEnd, previousFocus.selectionDirection]; } catch (_) {}
        markUI(input);
        input.value = text;
        input.readOnly = true;
        input.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;z-index:-1";
        try {
            document.body.appendChild(input);
            input.focus();
            input.select();
            input.setSelectionRange(0, text.length);
            return Boolean(document.execCommand("copy"));
        } catch (_) { return false; }
        finally {
            input.remove();
            try { if (previousFocus && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
                if (caret) previousFocus.setSelectionRange(...caret);
                else if (selection) { selection.removeAllRanges(); ranges.forEach(range => selection.addRange(range)); } } catch (_) { /* Non-focusable element. */ }
        }
    }
    async function writeClipboard(text) {
        try {
            if (typeof GM_setClipboard === "function") {
                if (await Promise.resolve(GM_setClipboard(text, "text")) !== false) return true;
            }
        } catch (_) { /* Try modern manager. */ }
        try {
            if (typeof GM !== "undefined" && typeof GM.setClipboard === "function") {
                if (await GM.setClipboard(text, "text") !== false) return true;
            }
        } catch (_) { /* Try browser APIs. */ }
        try {
            if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text);
                return true;
            }
        } catch (_) { /* Restricted WebView. */ }
        return copyFallback(text);
    }
    function showCopyResult(button, result) {
        if (state.destroyed || !button || !button.isConnected) return;
        let saved = state.statuses.get(button);
        if (saved) clearTimeout(saved.timer);
        else saved = { nodes: Array.from(button.childNodes), timer: null };
        button.textContent = result;
        // This timer is only UI feedback, never element discovery or polling.
        saved.timer = setTimeout(() => {
            button.replaceChildren(...saved.nodes);
            state.statuses.delete(button);
        }, 1300);
        state.statuses.set(button, saved);
    }
    async function copy(button = null) {
        if (!active()) return false;
        const text = state.logs.slice(state.head).join("\n");
        if (!text) { showCopyResult(button, "Empty"); return false; }
        const success = await writeClipboard(text);
        showCopyResult(button, success ? "Copied!" : "Failed");
        if (!success) warn("Clipboard unavailable. Open debugger to select and copy manually.");
        return success;
    }

    /* ---------- Safe DOM descriptions ---------- */
    function isElement(node) { return Boolean(node && node.nodeType === 1 && node.tagName); }
    function tag(node) { return isElement(node) ? redact(node.tagName.toLowerCase()) : "(none)"; }
    function safeToken(name) {
        return /^[\w-]+$/.test(name) && !SENSITIVE.test(name) && redact(name) === name;
    }
    function firstChildren(element) {
        const list = [];
        for (let child = element.firstElementChild; child && list.length < LIMITS.children; child = child.nextElementSibling) {
            if (!isOurUI(child)) list.push(child);
        }
        return list;
    }
    function describe(node) {
        if (!isElement(node) || isOurUI(node)) return "(none)";
        let text = tag(node);
        const nodeId = node.getAttribute("id");
        if (nodeId && safeToken(nodeId)) text += `#${trim(redact(nodeId), 50)}`;
        const classes = Array.from(node.classList || []).filter(name => safeToken(name)).slice(0, 3);
        if (classes.length) text += "." + classes.map(name => trim(redact(name), 48)).join(".");
        return trim(text, 180);
    }
    function selectorSegment(node) {
        if (!isElement(node)) return "";
        const nodeId = node.getAttribute("id");
        if (nodeId && /^[A-Za-z_][\w-]{0,60}$/.test(nodeId) && safeToken(nodeId)) {
            return `#${nodeId}`;
        }
        let part = tag(node);
        const classNames = Array.from(node.classList || [])
            .filter(name => /^[A-Za-z_][\w-]{0,45}$/.test(name) && safeToken(name))
            .slice(0, 2);
        part += classNames.map(name => `.${name}`).join("");
        if (node.parentElement) {
            const same = Array.from(node.parentElement.children).filter(sibling => sibling.tagName === node.tagName);
            if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
        }
        return part;
    }
    function makeSelector(element) {
        const segments = [];
        let current = element;
        for (let step = 0; step < LIMITS.parents && isElement(current); step++) {
            const segment = selectorSegment(current);
            segments.unshift(segment);
            if (segment.startsWith("#")) break;
            current = current.parentElement;
        }
        const selector = segments.join(" > ");
        if (selector.length > 500) return "(selector exceeds safe length)";
        if (redact(selector) !== selector) return "(selector omitted: possible credential)";
        return selector;
    }
    function safeAttributeText(element) {
        const result = [];
        if (!isElement(element)) return "";
        for (const attr of Array.from(element.attributes || [])) {
            if (!SAFE_ATTRIBUTES.has(attr.name) || SENSITIVE.test(attr.name)) continue;
            if (!attr.value.split(/\s+/).every(safeToken)) continue;
            if (attr.name !== "class" && /\s/.test(attr.value)) continue;
            result.push(`${attr.name}="${escapeHTML(trim(redact(attr.value), 90))}"`);
            if (result.length >= 8) break;
        }
        return result.length ? ` ${result.join(" ")}` : "";
    }
    function escapeHTML(value) {
        return String(value).replace(/[&<>"']/g, character => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
        })[character]);
    }
    function structuralHTML(element) {
        let budget = LIMITS.nodes;
        const skip = /^(script|style|noscript|template|iframe|object|embed)$/i;
        function recurse(node, depth) {
            if (!isElement(node) || budget-- <= 0) return "";
            const name = tag(node);
            const open = `<${name}${safeAttributeText(node)}>`;
            if (skip.test(name)) return `${open}[contents omitted]</${name}>`;
            if (depth >= 2) return `${open}[descendants omitted]</${name}>`;
            const kids = firstChildren(node);
            const nested = kids.map(child => recurse(child, depth + 1)).join("\n");
            const note = node.children.length > LIMITS.children ? "\n[additional children omitted]" : "";
            return `${open}${nested ? `\n${nested}${note}\n` : "[text omitted]"}</${name}>`;
        }
        return trim(recurse(element, 0), LIMITS.html);
    }
    function reactRootHint(element) {
        let node = element;
        for (let i = 0; i < LIMITS.parents && isElement(node); i++, node = node.parentElement) {
            const candidateId = node.getAttribute("id") || "";
            if (/^(?:react-root|root|__next)$/i.test(candidateId) || node.hasAttribute("data-reactroot")) {
                return `${describe(node)} (heuristic only)`;
            }
        }
        return "Not detected (does not rule out React)";
    }
    function getInspectionReport() {
        const element = state.selected;
        if (!active() || !isElement(element) || !element.isConnected) return "No element selected.";
        const ancestors = [];
        let ancestor = element.parentElement;
        for (let i = 0; i < LIMITS.parents && isElement(ancestor); i++, ancestor = ancestor.parentElement) {
            ancestors.push(`  ${i + 1}. ${describe(ancestor)}`);
        }
        const children = firstChildren(element)
            .map((child, index) => `  ${index + 1}. ${describe(child)}`);
        const page = typeof location !== "undefined" && location.hostname === "www.torn.com"
            ? "www.torn.com" : "(origin omitted)";
        return trim([
            `DOM INSPECTION | ${redact(namespace)}`,
            `Time: ${new Date().toISOString()}`,
            `Page (path and query omitted): ${redact(page)}`,
            `Selected: ${describe(element)}`,
            `Connected: ${element.isConnected}`,
            `Selector (best effort): ${makeSelector(element)}`,
            `React container hint: ${reactRootHint(element)}`,
            `Parent chain:\n${ancestors.join("\n") || "  (none)"}`,
            `Immediate children (${element.children.length}):\n${children.join("\n") || "  (none)"}`,
            `Sibling context: previous=${describe(element.previousElementSibling)}, next=${describe(element.nextElementSibling)}`,
            `Structural preview (text nodes, form values, URLs and scripts omitted; review attributes before sharing):\n${structuralHTML(element)}`,
            `Recent observed mutations (${state.changeLog.length}):\n${state.changeLog.join("\n") || "  (none)"}`
        ].join("\n\n"), LIMITS.report);
    }

    /* ---------- On-demand DOM selection and mutation watch ---------- */
    function active() {
        return !state.destroyed && typeof document !== "undefined" && !document.hidden &&
            (typeof document.hasFocus !== "function" || document.hasFocus());
    }
    function markUI(node) { node.setAttribute("data-tw-debug-ui", ""); }
    function isOurUI(node) {
        return Boolean(isElement(node) && ((node.closest && node.closest("[data-tw-debug-ui]")) ||
            (state.root && state.root.contains(node)) || node === state.highlight));
    }
    function leavePage() {
        if (state.selected || state.picking || state.panelMode === "inspect") stopInspection();
    }
    function onVisibility() { if (!active()) leavePage(); }
    function ensureHighlight() {
        if (state.destroyed || !state.selected || !state.root || state.root.hidden || state.panelMode !== "inspect") return null;
        if (state.highlight && state.highlight.isConnected) return state.highlight;
        if (!document.body) return null;
        const node = document.createElement("div");
        markUI(node);
        node.setAttribute("aria-hidden", "true");
        node.style.cssText = "position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #00dbff;box-shadow:0 0 0 1px #001e28;box-sizing:border-box;display:none";
        document.body.appendChild(node);
        state.highlight = node;
        return node;
    }
    function updateHighlight() {
        if (!active()) return;
        const marker = ensureHighlight();
        if (!marker) return;
        const node = state.selected;
        if (!isElement(node) || !node.isConnected || !state.root || state.root.hidden || state.panelMode !== "inspect") {
            marker.style.display = "none";
            return;
        }
        const rect = node.getBoundingClientRect();
        marker.style.display = "block";
        marker.style.top = `${rect.top}px`;
        marker.style.left = `${rect.left}px`;
        marker.style.width = `${rect.width}px`;
        marker.style.height = `${rect.height}px`;
    }
    function onViewportChanged() {
        if (state.destroyed || !state.selected || state.highlightPending || state.panelMode !== "inspect") return;
        state.highlightPending = true;
        scheduleFrame(() => {
            state.highlightPending = false;
            updateHighlight();
        });
    }
    function setViewportListeners(enable) {
        if (typeof window === "undefined" || enable === state.viewportListeners) return;
        state.viewportListeners = enable;
        const method = enable ? "addEventListener" : "removeEventListener";
        window[method]("blur", leavePage);
        window[method]("pagehide", leavePage);
        document[method]("visibilitychange", onVisibility);
        window[method]("scroll", onViewportChanged, true);
        window[method]("resize", onViewportChanged);
    }
    function removeHighlight() {
        if (state.highlight) { state.highlight.remove(); state.highlight = null; }
    }
    function updateInspector() {
        if (!state.inspectorText || !active() || state.panelMode !== "inspect") return;
        state.inspectorText.textContent = state.selected ? trim([
            `Selected: ${describe(state.selected)}`,
            `Parent: ${describe(state.selected.parentElement)}`,
            `Children: ${state.selected.children.length}`,
            `Selector: ${makeSelector(state.selected)}`,
            `Connected: ${state.selected.isConnected}`,
            `Watch: ${state.watching ? "ON" : "OFF"} | Changes: ${state.changeLog.length}`
        ].join("\n"), 1100) : "Tap Pick, then tap a Torn page element.\nNo page data is collected until inspection is used.";
        if (state.statusBar) state.statusBar.textContent = state.picking ? "PICK MODE: tap a page element or press Esc" : "Inspector idle";
        updateHighlight();
    }
    function suppressPickAction(event) {
        if (isOurUI(event.target)) return;
        event.stopImmediatePropagation();
        // Preserve the browser synthetic click needed for tap selection.
    }
    function onPickClick(event) {
        if (isOurUI(event.target)) return;
        // Capture before Torn/React click handlers so selecting a link does not navigate.
        event.preventDefault();
        event.stopImmediatePropagation();
        if (isElement(event.target)) inspectElement(event.target);
        stopPicker();
    }
    function onPickKey(event) {
        if (event.key === "Escape") {
            event.stopImmediatePropagation();
            event.preventDefault();
            stopPicker();
            updateInspector();
        }
    }
    function startPicker() {
        if (!active() || !state.root || !state.root.isConnected || state.root.hidden || state.picking) return;
        state.picking = true;
        document.addEventListener("click", onPickClick, true);
        ["pointerdown", "pointerup", "touchstart", "touchend", "mousedown", "mouseup"].forEach(type => document.addEventListener(type, suppressPickAction, { capture: true, passive: false }));
        document.addEventListener("keydown", onPickKey, true);
        updateInspector();
    }
    function stopPicker() {
        if (!state.picking) return;
        state.picking = false;
        document.removeEventListener("click", onPickClick, true);
        ["pointerdown", "pointerup", "touchstart", "touchend", "mousedown", "mouseup"].forEach(type => document.removeEventListener(type, suppressPickAction, true));
        document.removeEventListener("keydown", onPickKey, true);
        updateInspector();
    }
    function stopWatch() {
        if (state.observer) state.observer.disconnect();
        state.observer = null;
        state.watching = false;
        state.pendingMutations = 0;
        updateInspector();
    }
    function handleMutations(mutations) {
        if (!active()) { leavePage(); return; }
        if (!state.watching || !state.selected) return;
        const stamp = new Date().toISOString();
        let changed = 0;
        for (const mutation of mutations) {
            if (changed >= 8) break;
            if (isOurUI(mutation.target)) continue;
            if (mutation.type === "childList" &&
                Array.prototype.every.call(mutation.addedNodes, isOurUI) &&
                Array.prototype.every.call(mutation.removedNodes, isOurUI)) continue;
            const detail = mutation.type === "characterData" ? "text node changed (content omitted)" : mutation.type === "attributes"
                ? `attribute ${mutation.attributeName} on ${describe(mutation.target)}`
                : `childList (+${mutation.addedNodes.length}/-${mutation.removedNodes.length}) on ${describe(mutation.target)}`;
            state.changeLog.push(`[${stamp}] ${detail}`);
            changed++;
        }
        while (state.changeLog.length > LIMITS.mutations) state.changeLog.shift();
        if (changed) {
            state.pendingMutations += changed;
            if (!state.mutationLogPending) {
                state.mutationLogPending = true;
                scheduleFrame(() => {
                    state.mutationLogPending = false;
                    const count = state.pendingMutations;
                    state.pendingMutations = 0;
                    if (!active()) { leavePage(); return; }
                    if (count && state.watching) updateInspector();
                    if (count && state.watching) log(`DOM watch: ${count} sampled change(s) near ${describe(state.selected)}`, "DEBUG");
                });
            }
        }
        checkSelection();
    }
    function parentOf(node) {
        return node.parentNode || (node.nodeType === 11 ? node.host : null);
    }
    function checkSelection() {
        if (!state.selected) return;
        if (!active()) { leavePage(); return; }
        if (!state.selected.isConnected || isOurUI(state.selected)) {
            warn("DOM selection detached or replaced. Pick again.");
            stopInspection();
        } else if (state.ancestors.some((node, i) => node !==
            parentOf(i ? state.ancestors[i - 1] : state.selected))) {
            observeParents();
        }
    }
    function observeParents() {
        if (state.parentObserver) state.parentObserver.disconnect();
        state.ancestors = [];
        if (!state.selected || typeof MutationObserver === "undefined") return;
        state.parentObserver = new MutationObserver(records => {
            if (state.watching) handleMutations(records);
            else checkSelection();
        });
        for (let node = state.selected.parentNode; node; node = parentOf(node)) {
            state.ancestors.push(node);
            state.parentObserver.observe(node, { childList: true });
        }
    }
    function watchElement(element = state.selected) {
        if (!active() || !isElement(element) || isOurUI(element) || !element.isConnected || element === document.documentElement || element === document.body) {
            warn("DOM watch requires a specific element, not the document root/body.");
            return false;
        }
        if (typeof MutationObserver === "undefined") {
            warn("MutationObserver is unavailable in this WebView.");
            return false;
        }
        stopWatch();
        if (element !== state.selected && !inspectElement(element)) return false;
        state.changeLog.length = 0;
        // Observe the chosen subtree and direct child lists along its ancestor chain.
        state.observer = new MutationObserver(handleMutations);
        state.observer.observe(element, {
            attributes: true, childList: true, characterData: true, subtree: true,
            attributeFilter: ["class", "id", "role", "aria-expanded", "hidden", "disabled", "data-state"]
        });
        state.watching = true;
        info(`DOM watch enabled: ${describe(element)}`);
        updateInspector();
        return true;
    }
    function moveSelection(direction) {
        const selected = state.selected;
        if (!isElement(selected)) return;
        const next = direction === "parent" ? selected.parentElement : selected.firstElementChild;
        if (next && next !== document.body && next !== document.documentElement) inspectElement(next);
    }
    function inspectElement(element) {
        if (!active() || !isElement(element) || !element.isConnected || (element.ownerDocument && element.ownerDocument !== document) || isOurUI(element) || !ensureUI()) return false;
        if (state.watching && state.selected !== element) stopWatch();
        state.selected = element;
        observeParents();
        if (state.resizeObserver) state.resizeObserver.disconnect();
        if (typeof ResizeObserver === "function") {
            state.resizeObserver = new ResizeObserver(onViewportChanged);
            state.resizeObserver.observe(element);
        }
        state.changeLog.length = 0;
        showPanel("inspect");
        info(`DOM selected: ${describe(element)} | ${makeSelector(element)}`);
        return true;
    }
    function inspect() {
        if (!active() || !showPanel("inspect")) return false;
        startPicker();
        return true;
    }
    function stopInspection() {
        stopPicker();
        stopWatch();
        state.selected = null;
        if (state.parentObserver) state.parentObserver.disconnect();
        state.parentObserver = null;
        state.ancestors = [];
        if (state.resizeObserver) state.resizeObserver.disconnect();
        state.resizeObserver = null;
        state.changeLog.length = 0;
        removeHighlight();
        setViewportListeners(false);
        if (!state.destroyed && state.root && state.root.isConnected && !state.root.hidden) showPanel("logs");
        state.panelMode = "logs";
        if (state.inspectorText) state.inspectorText.textContent = "";
    }
    async function copyInspection(button = null) {
        if (state.destroyed) return false;
        if (!active() || !state.selected || !state.selected.isConnected) { showCopyResult(button, "No selection"); return false; }
        const result = await writeClipboard(getInspectionReport());
        showCopyResult(button, result ? "Copied!" : "Failed");
        return result;
    }

    /* ---------- Compact UI, created on first use ---------- */
    function createButton(text, label, handler) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = text;
        button.title = label;
        button.setAttribute("aria-label", label);
        button.className = `${id}-btn`;
        button.addEventListener("click", handler);
        state.controls.set(button, handler);
        return button;
    }
    function ensureStyles() {
        if (state.destroyed) return;
        if (state.style && state.style.isConnected) return;
        if (!document.head && !document.body) return;
        const style = document.createElement("style");
        markUI(style);
        style.id = `${id}-styles`;
        style.textContent = `
          @keyframes ${id}-reset {from{opacity:.7}to{opacity:1}}
          .${id}-flash{animation:${id}-reset 1.3s ease 1}
          #${id}{position:fixed;right:12px;bottom:12px;width:min(430px,calc(100vw - 24px));
            height:320px;max-height:70vh;display:flex;flex-direction:column;gap:8px;padding:10px;
            background:#191919;color:#e2ffe7;border:1px solid #46db85;border-radius:8px;
            box-shadow:0 6px 25px #0009;box-sizing:border-box;font:12px/1.45 monospace;
            z-index:2147483647;touch-action:manipulation}
          #${id}[hidden],#${id} [hidden]{display:none!important}
          #${id} button{font:11px/1.2 sans-serif;min-height:30px;cursor:pointer}
          #${id} .${id}-btn{border:1px solid #616161;border-radius:4px;background:#292929;
            color:#fff;padding:6px;touch-action:manipulation}
          #${id} .${id}-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
          #${id} .${id}-title{font-weight:bold;flex:1 1 120px;min-width:0;overflow:hidden;text-overflow:ellipsis}
          #${id} .${id}-body{flex:1;min-height:0;overflow:auto;white-space:pre-wrap;
            overflow-wrap:anywhere;user-select:text}
          #${id} .${id}-actions{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:5px}
          #${id} .${id}-status{font-size:11px;color:#ace3fc}
          #${id} button:focus-visible{outline:2px solid #91dfff;outline-offset:2px}
          @media(max-width:480px){#${id}{right:8px;bottom:8px;width:calc(100vw - 16px);
            height:290px;font-size:11px}}
          @media(prefers-reduced-motion:reduce){.${id}-flash{animation:none}}
        `;
        (document.head || document.body).appendChild(style);
        state.style = style;
    }
    function ensureUI() {
        if (state.destroyed || typeof document === "undefined") return false;
        if (state.root && state.root.isConnected && state.observedBody === document.body) { ensureStyles(); return true; }
        if (state.root && !state.uiObserver && state.root.isConnected) { ensureStyles(); return true; }
        if (state.root) releasePanel();
        if (!document.body) return false;
        ensureStyles();
        const root = document.createElement("section");
        markUI(root);
        root.id = id;
        root.hidden = true;
        root.setAttribute("aria-label", `Debug console: ${namespace}`);
        const toolbar = document.createElement("div");
        toolbar.className = `${id}-toolbar`;
        const title = document.createElement("span");
        title.className = `${id}-title`;
        title.textContent = `🪲 ${namespace}`;
        toolbar.append(title,
            createButton("Copy", "Copy logs", function () { void copy(this); }),
            createButton("Clear", "Clear logs", clear),
            createButton("🔍", "Inspect Torn DOM element", inspect),
            createButton("Hide", "Hide debugger", () => toggleView()));
        const logArea = document.createElement("pre");
        logArea.className = `${id}-body`;
        logArea.style.margin = "0";
        const inspector = document.createElement("div");
        inspector.className = `${id}-body`;
        inspector.hidden = true;
        const actions = document.createElement("div");
        actions.className = `${id}-actions`;
        actions.append(
            createButton("Pick", "Pick element by tapping it", startPicker),
            createButton("↑ Parent", "Inspect parent element", () => moveSelection("parent")),
            createButton("↓ Child", "Inspect first child element", () => moveSelection("child")),
            createButton("Watch", "Watch selected element for DOM mutations", () => { watchElement(); }),
            createButton("Stop watch", "Stop recording changes", stopWatch),
            createButton("Copy DOM", "Copy sanitized DOM report", function () { void copyInspection(this); }),
            createButton("Exit", "Close inspector", stopInspection));
        const status = document.createElement("div");
        status.className = `${id}-status`;
        const details = document.createElement("pre");
        details.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;margin:5px 0;font:inherit";
        inspector.append(actions, status, details);
        root.append(toolbar, logArea, inspector);
        document.body.appendChild(root);
        Object.assign(state, { root, logArea, inspector, inspectorText: details, statusBar: status });
        attachUIObserver();
        return true;
    }
    function releasePanel() {
        if (state.uiObserver) state.uiObserver.disconnect();
        state.uiObserver = state.observedBody = null;
        for (const [button, handler] of state.controls) {
            button.removeEventListener("click", handler);
            const saved = state.statuses.get(button);
            if (saved) {
                clearTimeout(saved.timer);
                button.replaceChildren(...saved.nodes);
                state.statuses.delete(button);
            }
        }
        state.controls.clear();
        stopInspection();
        if (state.root) state.root.remove();
        state.root = state.logArea = state.inspector = state.inspectorText = state.statusBar = null;
    }
    function attachUIObserver() {
        if (typeof MutationObserver === "undefined" || !document.body) return;
        if (state.uiObserver) state.uiObserver.disconnect();
        // Only direct children of body, not the constantly changing React subtree.
        state.uiObserver = new MutationObserver(() => {
            if (state.root && (!state.root.isConnected || state.observedBody !== document.body)) {
                releasePanel();
            }
        });
        state.uiObserver.observe(document.body, { childList: true });
        if (document.documentElement) state.uiObserver.observe(document.documentElement, { childList: true });
        state.observedBody = document.body;
    }
    function showPanel(panel) {
        if (!ensureUI()) return false;
        state.root.hidden = false;
        state.panelMode = panel;
        setViewportListeners(panel === "inspect");
        state.logArea.hidden = panel !== "logs";
        state.inspector.hidden = panel !== "inspect";
        if (panel === "logs") renderLogs();
        else updateInspector();
        return true;
    }
    function toggleView() {
        if (!ensureUI()) return false;
        if (!state.root.hidden) {
            // A hidden debugger must not keep an active DOM picker or watch.
            stopInspection();
            state.root.hidden = true;
            return false;
        }
        showPanel("logs");
        return true;
    }

    function destroy() {
        if (state.destroyed) return;
        state.destroyed = true;
        releasePanel();

        for (const handle of state.frames) {
            if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle);
        }
        state.frames.clear();
        for (const [button, saved] of state.statuses) {
            clearTimeout(saved.timer);
            button.replaceChildren(...saved.nodes);
        }
        state.statuses.clear();
        if (state.style) state.style.remove();
        removeHighlight();
        state.root = state.logArea = state.inspector = state.inspectorText = state.statusBar = state.style = null;
        clear();
    }

    return Object.freeze({
        log, info, warn, error, copy, clear, toggleView,
        inspect, inspectElement, watchElement, stopInspection,
        getInspectionReport, copyInspection, destroy
    });
}


/* Runtime services. Fail closed on storage, quota, or transport uncertainty. */
const VERSION = '0.2.11';
const APP = 'Torn Bookie Market Analyst';
const GM_info = nativeInfo?.script?.name ? nativeInfo :
    (typeof GM !== 'undefined' && GM.info ? GM.info : {script:{name:APP,version:VERSION}});
const PREFIX = 'tbma.v1.';
const sessionKeys = new Map();
const MyDebug = initializeModularDebugger(GM_info.script.name);
/* W00kie Command Deck 1.0.0 | Client 1.0.0 | Debugger 1.0.5 | Donation UI 1.4 (inline tip) | API Master Codex 1.0.1 | Usage Guide 1.0.1 | OpenAPI 6.24.1 */
/* Local lifecycle for the host. Only public capabilities cross the DOM. */
let wd=null, wdShared=false, wdSlot=null, wdTip=null;
function wdLocal(target) {
    if (target) wdSlot = target;
    if (wdShared || !wdSlot) {wdTip?.remove();return;}
    if (!wdTip) wdTip = deckSupport('analyst');
    if (wdTip.parentNode!==wdSlot) wdSlot.append(wdTip);
    return wdTip;
}
function wdJoin(render, info, change) {
    if(wd){wd.refresh();return;}
    wd=createDeckClient('analyst', MyDebug, render, joined=>{
        wdShared=joined;wdLocal();change?.(joined);
    },info);
}
function wdRemove(){
    wd?.destroy();wd=null;wdShared=false;wdTip?.remove();wdSlot=null;
}
function wdReport(ok) {
    if(!wd?.mounted)return;
    const msg=document.querySelector('#wdc-host .wdc-status');
    if(msg){msg.textContent=ok?'Settings saved':'Could not save. Check storage.';msg.classList.toggle('wdc-warn',!ok);}
}
function wdActive(){
    return !document.hidden && (typeof document.hasFocus!=='function'||document.hasFocus());
}

/* W00kie Command Deck client 1.0.0 | BSD-3-Clause | ShavedW00kie
 * An owner offers its existing settings element on the current route.
 * Events have no payload. No settings, authentication or network operations via events. */
function createDeckClient(id, debug, provide, after, describe) {
    "use strict";
    if(!/^[a-z][a-z0-9-]{0,23}$/.test(id))throw TypeError('Invalid Deck client ID');
    const doc = document, marker = doc.createElement("span");
    const findHub = () => doc.getElementById("wdc-host");
    marker.hidden = true;
    marker.dataset.wdcClient = id;
    marker.dataset.wdcProtocol = "1";
    let node, origin, restore, host, claimed = false, ownDebug, opened = false, busy = false;
    const send = name => marker.dispatchEvent(new Event("wdc:" + name, {bubbles:true}));
    function release() {
        if (!node) return;
        const old = node;
        node = null;
        try {
            delete old.dataset.wdcPanel;
            if (origin?.parentNode?.isConnected) origin.replaceWith(old);
            else if (!old.isConnected || old.closest("#wdc-host")) doc.body.append(old);
            origin?.remove();
            restore?.();
        } finally {
            origin = restore = null;
            ownDebug?.remove();
            ownDebug = null;
            delete marker.dataset.wdcMounted;
            opened = false;
        }
    }
    function attach() {
        if (busy) return;
        const hub = findHub();
        const slot = hub?.querySelector('[data-wdc-slot="' + id + '"]');
        const valid = hub?.dataset.wdcHub === "1" && hub.parentNode === doc.body && marker.isConnected &&
            marker.dataset.wdcProtocol==='1' && !!hub.querySelector('[data-wdc-owner-tools]');
        if (!valid || !slot || node && !slot.contains(node)) release();
        if (claimed !== valid || host !== hub) {
            host = hub; claimed = !!valid;
            marker.toggleAttribute('data-wdc-joined', claimed);
            after?.(claimed);
        }
        if (!valid || !slot || node) return;
        busy = true;
        try {
            const item = provide();
            if (!item || !item.panel || item.panel.ownerDocument !== doc || item.panel.contains(hub)) return;
            node = item.panel;
            restore = item.restore;
            if (node.parentNode) {
                origin = doc.createComment('Settings return point');
                node.before(origin);
            }
            node.dataset.wdcPanel = id;
            slot.append(node);
            item.show?.();
            const bar = hub.querySelector('[data-wdc-owner-tools]');
            if (bar) {
                ownDebug = deckDebugControls(debug);
                bar.append(ownDebug);
            }
            marker.dataset.wdcMounted = '1';
            opened = true;
        } catch (_) {
            release();
            debug.log({event:'Settings mount failed'},'WARN');
        } finally { busy = false; }
    }
    function publish() {
        if (!doc.body) return;
        if (!marker.isConnected) doc.body.append(marker);
        if (describe) {
            let state;
            try { state = describe(); } catch (_) {}
            if (['session','configured','missing','partial','ready','paused','external'].includes(state) && marker.dataset.wdcAccess !== state)
                marker.dataset.wdcAccess = state;
        }
        attach();
        send("ready");
    }
    function select() {
        if (busy || !findHub() || !marker.isConnected) return false;
        send('select');
        return !!node && opened && node.isConnected;
    }
    function close() { if (!node || busy) return false; send('close'); return !node; }
    const observer = new MutationObserver(records=>{
        if (!marker.isConnected || host !== findHub() || (node && !node.isConnected)) publish();
    });
    function start(){
        if (!doc.body) return;
        if (doc.querySelector('[data-wdc-client="'+id+'"]')) return;
        marker.addEventListener('wdc:layout', attach);
        marker.addEventListener('wdc:query', publish);
        observer.observe(doc.body,{childList:true});
        publish();
    }
    function destroy(){
        doc.removeEventListener('DOMContentLoaded',start);
        observer.disconnect();
        release();
        marker.removeEventListener('wdc:layout',attach);
        marker.removeEventListener('wdc:query',publish);
        marker.remove();
        doc.dispatchEvent(new Event('wdc:removed'));
    }
    if(doc.body) start(); else doc.addEventListener('DOMContentLoaded',start,{once:true});
    return {select,close,refresh:publish,destroy,get active(){return claimed},get mounted(){return !!node}};
}
function deckDebugControls(debug) {
    const group=document.createElement('span');
    group.className='wdc-diag';
    function action(label,call){
        const b=document.createElement('button');
        b.type='button';
        b.textContent=label;
        b.addEventListener('click',function(event){
            if(event.isTrusted) call.call(this);
        });
        group.append(b);
        return b;
    }
    action('View logs',()=>debug.toggleView());
    action('📋 Copy Logs to Clipboard',function(){ void debug.copy(this); });
    return group;
}
function deckPanel(panel, extra) {
    if(!panel) return null;
    const before = [panel.hidden,panel.getAttribute("aria-hidden"),panel.classList.contains('open'),panel.open];
    return {panel,show(){
        panel.hidden=false;
        panel.removeAttribute("aria-hidden");
        if(panel.tagName==='DETAILS')panel.open=true;
        panel.classList.add('open');
        extra?.(true);
    },restore(){
        panel.hidden=before[0];
        if(before[1]!==null)panel.setAttribute('aria-hidden',before[1]);
        if(panel.tagName==='DETAILS')panel.open=before[3];
        panel.classList.toggle('open',before[2]);
        extra?.(false);
    }};
}

// Donation UI Module 1.4, inline in-game option. Real-money control omitted pending permission.
function deckSupport(owner) {
    const tornUserId='2954173';
const tipLink =
    document.createElement("a");

tipLink.href =
    "https://www.torn.com/item.php";

tipLink.target =
    "_blank";

tipLink.rel =
    "noopener noreferrer";

tipLink.className =
    "tw-support-btn tw-torn-tip";

tipLink.title =
    `Opens Items - search "Xanax", ` +
    `tap Send, enter ThaWookie ` +
    `[${tornUserId}]`;

tipLink.setAttribute(
    "aria-label",
    `Send a Xanax tip to ThaWookie ` +
    `[${tornUserId}]`
);

tipLink.textContent =
    "💊 Send a Xanax Tip";
    tipLink.classList.add('wd-tip');
    tipLink.dataset.wdSupport=owner;
    tipLink.style.cssText='display:inline-flex;align-items:center;min-height:36px;color:#a4f1f2;background:#12303a;border:1px solid #366675;border-radius:7px;padding:5px 10px;font:600 13px system-ui;text-decoration:none';
    return tipLink;
}
// Local entry. Never populate a DOM input with a stored credential.
const wdSecrets = new WeakMap();
function wdProtect(input,label='API key') {
    if(!input || wdSecrets.has(input)) return;
    input.value='';
    const shell=document.createElement('span');
    shell.style.cssText="display:inline-block;max-width:100%;min-width:120px;flex:1";
    const root=shell.attachShadow({mode:'closed'});
    const secret=document.createElement('input');
    secret.type='password';secret.autocomplete='off';secret.spellcheck=false;
    secret.placeholder=input.placeholder||label;
    secret.setAttribute('aria-label',label);
    if(input.maxLength>0)secret.maxLength=input.maxLength;
    secret.style.cssText='box-sizing:border-box;display:block;width:100%;min-height:38px;padding:7px;border:1px solid #548496;border-radius:5px;background:#0d1923;color:white;font:16px system-ui';
    for(const event of ['input','beforeinput','change','keydown','keyup','keypress','paste','copy','cut','compositionupdate','drop'])
        secret.addEventListener(event,e=>e.stopPropagation());
    input.hidden=true;input.style.setProperty('display','none','important');input.after(shell);
    root.append(secret);wdSecrets.set(input,secret);

}
function wdField(input) {
    const secret=wdSecrets.get(input);
    if(!secret)throw new Error('Protected entry unavailable. Reopen settings.');
    return secret;
}
function wdPrivateStore(){
    return typeof PDA_storage==='undefined' && typeof PDA_httpGet!=='function' && !window.flutter_inappwebview &&
        typeof GM_info!=='undefined' && /^(Tampermonkey|Violentmonkey|Greasemonkey)$/i.test(GM_info?.scriptHandler||'');
}

const gmRead = typeof GM_getValue === 'function' ? GM_getValue :
    (typeof GM !== 'undefined' && typeof GM.getValue === 'function' ? GM.getValue.bind(GM) : null);
const gmWrite = typeof GM_setValue === 'function' ? GM_setValue :
    (typeof GM !== 'undefined' && typeof GM.setValue === 'function' ? GM.setValue.bind(GM) : null);
const isolatedStorage = Boolean(wdPrivateStore() && gmRead && gmWrite);
const wdNative=typeof PDA_storage!=='undefined'&&PDA_storage?.get&&PDA_storage?.set?PDA_storage:null;
const Storage = {
    async read(key, fallback) {
        try {
        if(wdNative){const val=await wdNative.get(PREFIX+key,null);if(val!=null)return val;if(gmRead)return await gmRead(PREFIX+key,fallback);}
            if (isolatedStorage) return await gmRead(PREFIX+key,fallback);
            const raw=localStorage.getItem(PREFIX+key);
            return raw===null?fallback:JSON.parse(raw);
        } catch (_) { return fallback; }
    },
    async required(key, fallback) {
        if(wdNative){const val=await wdNative.get(PREFIX+key,null);if(val!=null)return val;if(gmRead)return await gmRead(PREFIX+key,fallback);}
        if (isolatedStorage) return await gmRead(PREFIX+key,fallback);
        const raw=localStorage.getItem(PREFIX+key);
        return raw===null?fallback:JSON.parse(raw);
    },
    async write(key,value) {
        if(wdNative){if(await wdNative.set(PREFIX+key,value)===false)throw Error('Storage denied');}
        else if (isolatedStorage){if(await gmWrite(PREFIX+key,value)===false)throw Error('Storage denied');}
        else localStorage.setItem(PREFIX+key,JSON.stringify(value));
    },
    async key(provider) {
        if (sessionKeys.has(provider)) return sessionKeys.get(provider);
        if (!isolatedStorage) return '';
        try { const key=await gmRead(PREFIX+'secret.'+provider,''); if(typeof key==='string') {sessionKeys.set(provider,key);return key;} } catch (_) {}
        return '';
    },
    async credentialStatus(provider) {
        if(isolatedStorage){try{const saved=await gmRead(PREFIX+'secret.'+provider,'');if(typeof saved==='string'&&saved)return 'Credential saved in userscript storage';}catch(_){return 'Credential storage could not be read';}}
        return sessionKeys.get(provider)?'Credential available for this page session only':'No credential saved';
    },
    async saveKey(provider,value,persist) {
        if (value && (value.length>256 || /\s/.test(value))) throw new Error('Invalid credential: no whitespace; maximum 256 characters');
        if(value&&/^[a-z0-9]{16}$/i.test(value))throw Error('Use an external provider key, never your Torn key.');
        if (persist && !isolatedStorage) throw new Error('Isolated userscript storage unavailable; use session-only entry');
        if (isolatedStorage) await gmWrite(PREFIX+'secret.'+provider,persist?value:'');
        sessionKeys.set(provider,value);
    }
};
function log(operation, detail, level='INFO') {
    MyDebug.log(Core.redact({operation,detail},[...sessionKeys.values()]),level);
}
const DEFAULTS={collapsed:false,stake:10000,maxStake:100000,bankroll:0,dailyStake:500000,maxExposure:500000,lossLimit:0,profitTarget:0,minEdge:0.03,minSources:2,maxAge:300,
    toaEnabled:false,papiEnabled:false,polyEnabled:false,toaBudget:100,papiBudget:50,polyBudget:1000};
let settings={...DEFAULTS};
const PROVIDERS={
    toa:{name:'The Odds API',host:'api.the-odds-api.com',limit:500,gap:1100},
    papi:{name:'OddsPapi',host:'api.oddspapi.io',limit:250,gap:2100},
    poly:{name:'Polymarket',host:'gamma-api.polymarket.com',limit:1000,gap:1100}
};
const networkState=new Map();
const inflight=new Map();
let networkTail=Promise.resolve();
let routeGeneration=0;
const isBookie=()=>location.hostname==='www.torn.com' && location.pathname==='/page.php' && new URLSearchParams(location.search).get('sid')==='bookie';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)); // Network scheduling only; never DOM polling.
function headersMap(raw) {
    if (raw instanceof Headers) return Object.fromEntries([...raw.entries()]);
    const out={}; for(const line of String(raw||'').split(/\r?\n/)) {const i=line.indexOf(':');if(i>0)out[line.slice(0,i).trim().toLowerCase()]=line.slice(i+1).trim();} return out;
}
function allowedURL(url) {
    const u=new URL(url);
    if(u.protocol!=='https:' || u.username || u.password || u.hash) throw new Error('Invalid API destination');
    const rules={
        'api.the-odds-api.com':/^\/v4\/sports\/?$|^\/v4\/sports\/[a-z0-9_]+\/events(?:\/[a-zA-Z0-9_-]+\/odds)?\/?$/,
        'api.oddspapi.io':/^\/v4\/(account|fixtures|markets|odds)$/,
        'gamma-api.polymarket.com':/^(?:\/markets\/\d+|\/public-search)$/,
        'clob.polymarket.com':/^\/book$/
    };
    if(!rules[u.hostname]?.test(u.pathname)) throw new Error('API path is not allowlisted');
    return u;
}
async function rawGET(url,secret) {
    allowedURL(url);
    if(!wdActive()||secret&&new URL(url).origin!=='https://api.the-odds-api.com')throw Error('Provider unavailable');
    const headers={Accept:'application/json'};if(secret&&/^[a-z0-9]{16}$/i.test(secret))throw Error("Torn credentials are not provider credentials.");if(secret)headers['x-api-key']=secret;
    const gm=typeof GM_xmlhttpRequest==='function'?GM_xmlhttpRequest:
        (typeof GM!=='undefined' && typeof GM.xmlHttpRequest==='function'?GM.xmlHttpRequest.bind(GM):null);
    if(gm) return new Promise((resolve,reject)=>{
        let done=false;
        const ok=r=>{if(done)return;done=true;try{
            if(r.finalUrl && new URL(r.finalUrl).origin!==new URL(url).origin) throw new Error('Cross-origin redirect rejected');
            resolve({status:r.status,headers:headersMap(r.responseHeaders),text:String(r.responseText||'')});
        }catch(_){reject(new Error('Unexpected API redirect'));}};
        const bad=message=>{if(!done){done=true;reject(new Error(message));}};
        try {
            const handle=gm({method:'GET',url,anonymous:true,timeout:15000,redirect:'error',headers,
                onload:ok,onerror:()=>bad('Network request failed'),ontimeout:()=>bad('API timeout'),onabort:()=>bad('Request aborted')});
            if(handle && typeof handle.then==='function') handle.then(ok,()=>bad('Network request failed'));
        }catch(_){bad('GM request transport unavailable');}
    });
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),15000);
    try {
        const r=await fetch(url,{method:'GET',mode:'cors',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',headers,signal:controller.signal});
        return {status:r.status,headers:headersMap(r.headers),text:await r.text()};
    } catch (_) {throw new Error('Cross-origin fetch failed or CORS is unavailable. Use a supported userscript request transport.');}
    finally {clearTimeout(timer);}
}
async function serializedNetwork(fn) {
    const next=networkTail.then(async()=>{
        if(!navigator.locks?.request) throw new Error('Cross-tab request lock unavailable in this environment; API reads disabled to protect quotas');
        return navigator.locks.request(PREFIX+'network',fn);
    });
    networkTail=next.catch(()=>{}); return next;
}
async function api(provider,path,params={},cost=1,ttl=60000) {
    if(provider==='papi')throw Error('OddsPapi paused. URL credentials disabled.');
    if(!PROVIDERS[provider]) throw new Error('Provider not implemented');
    if(!settings[provider+'Enabled']) throw new Error('Enable this provider in settings first');
    const generation=routeGeneration;
    const cacheName=provider+':'+path+':'+JSON.stringify(params)+(ttl===0?':fresh':'');
    if(inflight.has(cacheName)) return inflight.get(cacheName);
    const work=serializedNetwork(async()=>{
        if(!isBookie() || generation!==routeGeneration || document.hidden) throw new Error('Page changed or hidden; request cancelled');
        const conf=PROVIDERS[provider];
        let key='';
        if(provider!=='poly') { key=await Storage.key(provider); if(!key)throw new Error('Enter an API key in settings'); }
        const cache=ttl?await Storage.read('cache.'+cacheName,null):null;
        if(cache && cache.expires>Date.now()) {networkState.set(provider,{...networkState.get(provider),status:'Cached data available (not a fresh key test)'});return cache.data;}
        const url=new URL(path,'https://'+(path==='/book'?'clob.polymarket.com':conf.host));
        for(const [k,v] of Object.entries(params)) url.searchParams.set(k,String(v));

        allowedURL(url.href);
        for(let attempt=0;attempt<3;attempt++) {
            let budget=await Storage.required('budget.'+provider,{});
            if (!budget || typeof budget!=='object') throw new Error('Corrupt quota state; requests disabled');
            const month=new Date().toISOString().slice(0,7);
            if(budget.month!==month)budget={month,used:0,nextAt:0,blockedUntil:0};
            if (!Number.isFinite(budget.used) || budget.used<0) throw new Error('Corrupt quota counter; requests disabled');
            if(budget.blockedUntil>Date.now()) throw new Error('Provider in cooldown; try after '+new Date(budget.blockedUntil).toISOString());
            if(cost && budget.used+cost>Math.min(settings[provider+'Budget'],conf.limit)) throw new Error('Local monthly request budget exhausted');
            if(cost && budget.remaining===0) throw new Error('Provider reports no remaining quota');
            const delay=Math.max(0,(budget.nextAt||0)-Date.now());
            if(delay>30000)throw new Error('Provider cooldown active');
            if(delay)await sleep(delay);
            if(generation!==routeGeneration || document.hidden || !isBookie())throw new Error('Page changed; request cancelled');
            budget.used+=cost; budget.nextAt=Date.now()+conf.gap;
            await Storage.write('budget.'+provider,budget); // Reserve before send, including errors/retries.
            networkState.set(provider,{status:'Requesting',used:budget.used});
            let r;
            try {r=await rawGET(url.href,key);} catch(e) {networkState.set(provider,{status:e.message,used:budget.used});throw e;}
            if(r.headers['x-requests-remaining']!==undefined && /^\d+$/.test(r.headers['x-requests-remaining']))budget.remaining=Number(r.headers['x-requests-remaining']);
            if(r.status===429) {
                const h=r.headers['retry-after'];
                const seconds=h && /^\d+(?:\.\d+)?$/.test(h)?Number(h):null;
                const until=seconds!==null?Date.now()+seconds*1000:Date.parse(h||'');
                // Do not repeatedly probe monthly exhaustion. Even an unspecified 429 pauses ten minutes.
                budget.blockedUntil=Number.isFinite(until)?Math.max(Date.now()+2000,until):Date.now()+600000;
                await Storage.write('budget.'+provider,budget);
                throw new Error('Rate limit or quota reached; automatic retries paused');
            }
            await Storage.write('budget.'+provider,budget);
            if(r.status===401 || r.status===403) {
                budget.blockedUntil=Date.now()+3600000; await Storage.write('budget.'+provider,budget);
                throw new Error('Authentication or permission rejected; update credentials or review access');
            }
            if(r.status>=500 && attempt<2) {await sleep(1000*2**attempt+Math.floor(Math.random()*250));continue;}
            if(r.status<200 || r.status>=300)throw new Error('API returned HTTP '+r.status);
            if(generation!==routeGeneration || !isBookie() || document.hidden)throw new Error('Page changed; response discarded');
            if(r.text.length>5*1024*1024)throw new Error('API response too large');
            let data; try{data=JSON.parse(r.text);}catch(_){throw new Error('Malformed API JSON');}
            if(data && typeof data==='object' && data.error) throw new Error('API reported an error');
            if(provider==='papi' && path==='/v4/account') {
                const active=Array.isArray(data.subscriptions)?data.subscriptions.find(s=>s.is_active===true):null;
                if(!active)throw new Error('No active OddsPapi subscription in response');
                const count=Core.number(active.request_count),limit=Core.number(active.request_limit);
                data={requestCount:count,requestLimit:limit,remaining:Math.max(0,limit-count)};
                budget.remaining=data.remaining; await Storage.write('budget.'+provider,budget);
            }
            // Never cache account responses or any raw credential-bearing result.
            if(ttl && path!=='/v4/account') {
                const index=await Storage.read('cacheIndex',[]);
                const entries=(Array.isArray(index)?index:[]).filter(x=>x!==cacheName);
                entries.push(cacheName);
                while(entries.length>40) await Storage.write('cache.'+entries.shift(),null);
                await Storage.write('cache.'+cacheName,{expires:Date.now()+ttl,data});
                await Storage.write('cacheIndex',entries);
            }
            networkState.set(provider,{status:'OK',used:budget.used,remaining:budget.remaining,at:Date.now()});
            log('api',{provider,path,status:r.status,cost});
            return data;
        }
        throw new Error('Retry limit reached');
    }).catch(e=>{networkState.set(provider,{status:e.message});log('api-failure',{provider,message:e.message},'WARN');throw e;}).finally(()=>inflight.delete(cacheName));
    inflight.set(cacheName,work);return work;
}

/* Read-only provider adapters. Reference estimates never authorize a Torn match. */
const Providers = (()=>{
    const str=(v,label)=>{if(typeof v!=='string' || !v.trim() || v.length>1000)throw new Error('Invalid '+label);return v;};
    const array=(v,label)=>{if(!Array.isArray(v) || v.length>10000)throw new Error('Invalid '+label);return v;};
    const id=(v)=>{v=String(v);if(!/^[a-zA-Z0-9_-]{1,128}$/.test(v))throw new Error('Invalid provider identifier');return v;};
    const date=v=>new Date(Core.timestamp(v)).toISOString();
    function toaEvent(e) {
        return {id:id(e.id),sportKey:id(e.sport_key),league:str(e.sport_title||e.sport_key,'league'),start:date(e.commence_time),participants:[str(e.home_team,'home team'),str(e.away_team,'away team')]};
    }
    function toaParse(data) {
        const event=toaEvent(data),sources=[],rejected=[];
        for(const book of array(data.bookmakers,'bookmakers')) {
            try {
                const key=id(book.key),markets=array(book.markets,'markets');
                const selected=markets.filter(m=>m.key==='h2h');
                if(selected.length!==1)throw new Error('Missing or ambiguous head-to-head market');
                const m=selected[0],outcomes=array(m.outcomes,'outcomes');
                const names=outcomes.map(o=>str(o.name,'outcome'));
                if(names.length<2 || names.length>3 || new Set(names.map(Core.name)).size!==names.length)throw new Error('Invalid outcome set');
                const canonical=[...event.participants,...(names.some(n=>Core.name(n)==='draw')?['Draw']:[])];
                if(canonical.length!==names.length || canonical.some(n=>!names.some(x=>Core.name(x)===Core.name(n))))throw new Error('Incomplete or unexpected outcomes');
                const odds=canonical.map(n=>Core.decimal(outcomes.find(o=>Core.name(o.name)===Core.name(n)).price));
                // Exchange h2h prices need bid/ask depth; do not de-vig them as fixed-odds books.
                if(/betfair|exchange|kalshi|polymarket|novig|sxbet/i.test(key))throw new Error('Exchange quote excluded: missing two-sided depth and rule validation');
                sources.push({underlyingSource:key,label:book.title||key,outcomes:canonical,odds,probabilities:Core.devig(odds),updatedAt:date(m.last_update||book.last_update),exhaustive:true,compatible:true});
            }catch(e){rejected.push({source:book.key||'unknown',reason:e.message});}
        }
        return {provider:'toa',event,sources,rejected,ruleStatus:'Provider h2h reference only. Torn settlement compatibility unverified.'};
    }
    function papiEvent(e) {
        return {id:id(e.fixtureId),sportKey:String(Core.number(e.sportId)),league:str(e.tournamentName,'tournament'),start:date(e.startTime),participants:[str(e.participant1Name,'participant 1'),str(e.participant2Name,'participant 2')],statusId:Core.number(e.statusId)};
    }
    function papiParse(data,dictionary) {
        const event=papiEvent(data),sources=[],rejected=[];
        if(event.statusId!==0)throw new Error('Only pre-match fixtures are supported');
        if(!data.bookmakerOdds || typeof data.bookmakerOdds!=='object')throw new Error('Missing bookmaker odds');
        const markets=array(dictionary,'market dictionary').filter(m=>m.sportId===data.sportId && m.marketType==='1x2' && m.period==='fulltime' && m.playerProp===false && m.marketLength===3);
        if(markets.length!==1)throw new Error('Only one unambiguous full-time 1X2 market is supported in this release');
        const def=markets[0],labels={'1':event.participants[0],'X':'Draw','2':event.participants[1]};
        if(!Array.isArray(def.outcomes) || def.outcomes.length!==3 || new Set(def.outcomes.map(o=>o.outcomeName)).size!==3 || def.outcomes.some(o=>!labels[o.outcomeName]))throw new Error('Unsupported outcome dictionary');
        for(const [key,book] of Object.entries(data.bookmakerOdds)) {
            try {
                if(/exchange|betfair|kalshi|polymarket|novig|sxbet/i.test(key))throw new Error('Exchange prices excluded');
                if(book.bookmakerIsActive!==true || book.suspended===true)throw new Error('Bookmaker inactive/suspended');
                const market=book.markets?.[String(def.marketId)];
                if(!market || market.marketActive===false)throw new Error('Full-time market unavailable');
                const odds=[],times=[],names=[];
                for(const out of def.outcomes) {
                    const players=market.outcomes?.[String(out.outcomeId)]?.players;
                    if(!players || Object.keys(players).length!==1 || !players['0'])throw new Error('Ambiguous/player-prop outcome');
                    const price=players['0'];
                    if(price.active!==true)throw new Error('Inactive outcome');
                    odds.push(Core.decimal(price.price));times.push(Core.timestamp(price.changedAt));names.push(labels[out.outcomeName]);
                }
                sources.push({underlyingSource:key,label:key,outcomes:names,odds,probabilities:Core.devig(odds),updatedAt:new Date(Math.min(...times)).toISOString(),exhaustive:true,compatible:true});
            }catch(e){rejected.push({source:key,reason:e.message});}
        }
        return {provider:'papi',event,sources,rejected,ruleStatus:'Full-time 1X2 reference only. Changed-at time is conservatively used; unchanged prices may appear stale. Torn cancellation rules unverified.'};
    }
    function polyBook(book,token) {
        if(String(book.asset_id)!==String(token))throw new Error('Orderbook token mismatch');
        const bids=array(book.bids,'bids').map(o=>({price:Core.probability(o.price),size:Core.number(o.size)})).filter(o=>o.size>0);
        const asks=array(book.asks,'asks').map(o=>({price:Core.probability(o.price),size:Core.number(o.size)})).filter(o=>o.size>0);
        const bid=bids.sort((a,b)=>b.price-a.price)[0],ask=asks.sort((a,b)=>a.price-b.price)[0];
        if(!bid || !ask)throw new Error('No two-sided orderbook');
        const middle=Core.midpoint(bid.price,ask.price,bid.size,ask.size);
        const n=Core.number(book.timestamp,'book timestamp');
        const time=n<1e11?n*1000:n;
        if(time<946684800000 || time>Date.now()+30000)throw new Error('Unexpected orderbook timestamp');
        return {...middle,bid:bid.price,ask:ask.price,bidSize:bid.size,askSize:ask.size,updatedAt:new Date(time).toISOString()};
    }
    return {
        toaParse,papiParse,polyBook,
        async sports(fresh=false,includeInactive=false,includeOutrights=false) {
            return array(await api('toa','/v4/sports',includeInactive?{all:true}:{},0,fresh?0:86400000),'sports').filter(s=>(s.active===true || (includeInactive && s.active===false)) && (s.has_outrights===false || (includeOutrights && s.has_outrights===true)))
                .map(s=>({key:id(s.key),title:str(s.title,'title'),group:str(s.group,'group'),active:s.active,hasOutrights:s.has_outrights}));
        },
        async toaEvents(sport) {
            return array(await api('toa','/v4/sports/'+id(sport)+'/events',{},0,300000),'events').map(toaEvent);
        },
        async toaOdds(sport,event) {
            return toaParse(await api('toa','/v4/sports/'+id(sport)+'/events/'+id(event)+'/odds',{markets:'h2h',regions:'us',oddsFormat:'decimal',dateFormat:'iso'},1,60000));
        },
        async papiAccount() {return api('papi','/v4/account',{},0,0);},
        async papiFixtures(tournament) {
            if(!/^\d+$/.test(tournament))throw new Error('Numeric tournament ID required');
            return array(await api('papi','/v4/fixtures',{tournamentId:tournament,statusId:0,hasOdds:true,language:'en'},1,300000),'fixtures').map(papiEvent);
        },
        async papiOdds(event) {
            const dict=await api('papi','/v4/markets',{language:'en'},1,7*86400000);
            const data=await api('papi','/v4/odds',{fixtureId:id(event),oddsFormat:'decimal',language:'en',verbosity:3},1,60000);
            return papiParse(data,dict);
        },
        async polySearch(query,page=1) {
            query=String(query).trim();
            if(query.length<3||query.length>120)throw new Error('Search requires 3–120 characters');
            if(!Number.isInteger(page)||page<1||page>10)throw new Error('Search page must be 1–10');
            const data=await api('poly','/public-search',{q:query,page,limit_per_type:10,search_profiles:false,search_tags:false},1,300000);
            if(!data||typeof data!=='object'||Array.isArray(data))throw new Error('Invalid search response');
            const optional=v=>v==null?'':str(v,'search text');
            const longText=v=>{if(v==null)return '';if(typeof v!=='string'||v.length>100000)throw new Error('Invalid resolution description');return v;};
            const bool=v=>typeof v==='boolean'?v:null;
            const events=array(data.events??[],'search events').map(e=>({id:id(e.id),title:str(e.title,'event title'),endDate:optional(e.endDate),active:bool(e.active),closed:bool(e.closed),
                markets:array(e.markets??[],'search markets').map(m=>({id:id(m.id),question:str(m.question,'market question'),description:longText(m.description),endDate:optional(m.endDate),active:bool(m.active),closed:bool(m.closed),enableOrderBook:bool(m.enableOrderBook)}))}));
            const more=data.pagination?.hasMore;
            if(more!=null&&typeof more!=='boolean')throw new Error('Invalid search pagination');
            return {query,page,events,hasMore:more??null,retrievedAt:new Date().toISOString()};
        },
        async polyMarket(marketId) {
            if(!/^\d{1,30}$/.test(marketId))throw new Error('Enter a numeric Polymarket market ID, not an event slug');
            const data=await api('poly','/markets/'+marketId,{},1,60000);
            if(String(data.id)!==marketId || data.active!==true || data.closed!==false || data.enableOrderBook!==true)throw new Error('Market is inactive, closed, or has no order book');
            const parse=v=>typeof v==='string'?JSON.parse(v):v;
            const outcomes=array(parse(data.outcomes),'outcomes'),tokens=array(parse(data.clobTokenIds),'token IDs');
            if(outcomes.length!==2 || tokens.length!==2 || new Set(tokens).size!==2)throw new Error('Only complete two-outcome contracts supported');
            const books=[];
            for(const token of tokens) {
                if(!/^\d{1,100}$/.test(String(token)))throw new Error('Invalid token ID');
                const book=await api('poly','/book',{token_id:String(token)},1,60000);
                if(book.market!==data.conditionId)throw new Error('Orderbook condition mismatch');
                books.push(polyBook(book,token));
            }
            if(Math.abs(books[0].p+books[1].p-1)>0.05)throw new Error('Inconsistent outcome books');
            return {provider:'poly',title:str(data.question,'question'),description:String(data.description||''),outcomes:outcomes.map(x=>str(x,'outcome')),books,
                probabilities:Core.normalize(books.map(b=>b.p)),volume:data.volumeNum??data.volume??null,
                ruleStatus:'Standalone binary contract. No mapping of No to the opposing team; no Torn match has been verified.'};
        }
    };
})();

/* Torn DOM reader: selectors grounded in user-supplied October 2026 samples.
 * No external probability or settlement equivalence is inferred from markup.
 */
const TornDOM = (() => {
    const text=n=>(n?.textContent||'').replace(/\s+/g,' ').trim();
    const clean=n=>{const c=n.cloneNode(true);c.querySelectorAll('.label,.tbma-inline').forEach(x=>x.remove());return text(c);};
    function stake(raw,fallback) {
        const s=String(raw??'').trim();
        if(!s)return {amount:Core.number(fallback,'default stake'),hypothetical:true};
        if(!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(s))throw new Error('Enter a plain numeric stake');
        const n=Number(s.replace(/,/g,''));if(n<0||n>1e9)throw new Error('Stake outside supported range');
        return {amount:n,hypothetical:false};
    }
    function card(node,hash) {
        const route=String(hash).match(/^#\/([^/]+)\/(\d+)\/?$/);
        const name=node.querySelector('.matchName .name p');if(!name)return null;
        let participants=Array.from(name.querySelectorAll('b')).map(text);
        const race=route?.[1]==='formula-1'&&participants.length===1&&participants[0]==='Race';
        if(!race&&participants.length!==2)return null;
        const competition=text(name).replace(/^.*?\s-\s/,'');
        const markets=[];
        // Each supplied market list holds its own heading and outcome rows.
        for(const list of node.querySelectorAll('ul.bets-wrap')) {
            let current=null;
            for(const li of list.children) {
                if(li.tagName!=='LI'||!li.classList.contains('bets'))continue;
                const header=li.querySelector('.market-name-cell');
                if(header){current={label:text(header.querySelector('.bold')),startText:text(header).split('due to start at')[1]?.trim()||null,outcomes:[]};markets.push(current);continue;}
                if(!current)continue;
                const cells=li.querySelector('.cells-wrap'),dest=cells?.querySelector('.result'),odds=cells?.querySelector('.odds.decimal');
                if(!dest||!odds)continue;
                let decimal=null;try{decimal=Core.decimal(clean(odds).replace(/^x\s*/i,''));}catch(_){}
                const input=cells.querySelector('input.amount[type="text"]');
                const label=text(dest.querySelector('span'));
                current.outcomes.push({label,decimal,input,dest,suspended:/suspended/i.test(input?.value||'')||Boolean(input?.disabled),row:li});
            }
        }
        const supported=markets.filter(m=>race ? m.label==='Winner Full event'&&m.outcomes.length>=2 :
            (m.label==='3-Way Ordinary time'&&m.outcomes.length===3&&m.outcomes.some(o=>o.label==='Draw'))||
            (m.label==='2-Way Full event'&&m.outcomes.length===2));
        if(race)participants=supported.length===1?supported[0].outcomes.map(o=>o.label):[];
        for(const m of supported)m.valid=(!race||(participants.length>=2&&new Set(participants.map(Core.name)).size===participants.length&&participants.every(Boolean)))&&participants.every(p=>m.outcomes.filter(o=>o.label===p).length===1)&&m.outcomes.every(o=>o.decimal!==null);
        // Route ID is valid only for the expanded/active card, never siblings.
        return {id:route&&node.classList.contains('active')?route[2]:null,sport:route?.[1]||null,participants,competition,markets:supported,eventTitle:race?competition:null,fieldCompleteness:race?'unverified':null};
    }
    return {stake,card};
})();
let tornDiscovery,tornCards=new Map(),tornFrame=null;
function clearTorn() {
    tornDiscovery?.disconnect();tornDiscovery=null;
    for(const [card,entry]of tornCards){entry.observer.disconnect();card.removeEventListener('input',entry.input,true);card.removeEventListener('change',entry.input,true);card.querySelectorAll('.tbma-inline').forEach(n=>n.remove());}
    tornCards.clear();if(tornFrame!==null)cancelAnimationFrame(tornFrame);tornFrame=null;
}
function renderTornCard(card) {
    const entry=tornCards.get(card);if(!entry)return;
    entry.observer.disconnect();
    try {
        card.querySelectorAll('.tbma-inline').forEach(n=>n.remove());
        const event=TornDOM.card(card,location.hash);if(!event)return;
        for(const market of event.markets)for(const outcome of market.outcomes){
            const wrap=el('li','','tbma-inline'),details=el('details'),summary=el('summary');
            wrap.setAttribute('data-tbma-outcome',outcome.label);
            details.append(summary);wrap.append(details);wrap.addEventListener('click',e=>e.stopPropagation());
            let explanation=`${event.eventTitle||event.participants.join(' v ')} · ${market.label}. External match not verified; win probability and value unavailable. `;
            try {
                if(!market.valid||outcome.suspended)throw new Error(outcome.suspended?'Suspended / unavailable':'Incomplete or unsupported odds');
                const s=TornDOM.stake(outcome.input?.value,settings.stake);
                summary.textContent=`${outcome.label}: calc. profit if won ${money(s.amount*(outcome.decimal-1))} · ${s.hypothetical?'default':'entered'} stake ${money(s.amount)}`;
                explanation+=`Calculated gross return ${money(s.amount*outcome.decimal)}; net profit ${money(s.amount*(outcome.decimal-1))}. Uses displayed ×${outcome.decimal}; assumes a full win with stake returned and no fees. Actual Torn rounding and special settlements are unverified. `;
                if(event.fieldCompleteness)explanation+='Race field completeness, dead heats and non-starter rules are unverified. This is a full-win illustration, not a probability estimate. ';
                if(s.amount>settings.maxStake)explanation+='Above your advisory stake cap. ';
            }catch(e){summary.textContent=outcome.label+': calculation unavailable';explanation+=e.message;}
            details.append(el('p',explanation));outcome.row.after(wrap);
        }
    }finally{if(card.isConnected)entry.observer.observe(card,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['value','disabled','class']});}
}
function queueTorn() {
    if(tornFrame!==null)return;
    tornFrame=requestAnimationFrame(()=>{tornFrame=null;
        for(const [card,entry]of tornCards){if(!card.isConnected){entry.observer.disconnect();card.removeEventListener('input',entry.input,true);card.removeEventListener('change',entry.input,true);tornCards.delete(card);}else renderTornCard(card);}
    });
}
function discoverTorn(node) {
    if(!(node instanceof Element)||root?.contains(node)||node.closest('.tbma-inline'))return;
    const names=[...(node.matches('.matchName')?[node]:[]),...node.querySelectorAll('.matchName')];
    for(const name of names){const card=name.closest('li.c-pointer');if(!card||tornCards.has(card))continue;
        const input=()=>queueTorn(),observer=new MutationObserver(queueTorn);
        tornCards.set(card,{input,observer});card.addEventListener('input',input,true);card.addEventListener('change',input,true);renderTornCard(card);
        // A verified card gives an anchor without guessing Torn content IDs.
        const list=card.parentElement;if(list?.tagName==='UL'&&root&&!list.contains(root)&&!root.contains(list))list.before(root);
    }
}
function startTorn() {
    clearTorn();if(!isBookie())return;
    discoverTorn(document.body);
    // Discovery examines added subtrees only. Card observers handle content changes.
    tornDiscovery=new MutationObserver(records=>{for(const r of records)for(const n of r.addedNodes)discoverTorn(n);if([...tornCards.keys()].some(c=>!c.isConnected))queueTorn();});
    tornDiscovery.observe(document.body,{childList:true,subtree:true});
}

/* Candidate identity matching is separate from settlement compatibility. */
const EventBridge=(()=>{
 // Fold diacritics attached to Latin letters only. Preserve non-Latin marks,
 // punctuation, words, numbers and team qualifiers. No broad transliteration.
 const participantName=value=>Core.name(value).normalize('NFD').replace(/(\p{Script=Latin})\p{M}+/gu,'$1').normalize('NFC');
 function time(value){
  const m=String(value).match(/^(\d{2}):(\d{2}):(\d{2}) - (\d{2})\/(\d{2})\/(\d{4}) TCT$/);
  if(!m)throw new Error('Unrecognized Torn start time');
  const [h,n,s,d,mo,y]=m.slice(1).map(Number),t=new Date(Date.UTC(y,mo-1,d,h,n,s));
  if(t.getUTCFullYear()!==y||t.getUTCMonth()!==mo-1||t.getUTCDate()!==d||t.getUTCHours()!==h||t.getUTCMinutes()!==n||t.getUTCSeconds()!==s)throw new Error('Invalid Torn date');
  return t.toISOString();
 }
 function key(t){return JSON.stringify([t.id,t.sport,t.competition,t.participants,t.markets.map(m=>[m.label,m.startText,m.outcomes.map(o=>o.label)])]);}
 // Exact sport routing. Unknown sports never fall through to American Football.
 const sportToken=value=>String(value||'').toLowerCase().replace(/[^a-z0-9]/g,'');
 function groupFor(sport){
  const token=sportToken(sport);
  const aliases={football:'soccer',americanfootball:'americanfootball',australianfootball:'aussierules',hockey:'icehockey',mmaufc:'mixedmartialarts'};
  return aliases[token]||token;
 }
 function catalogFor(t,all){const group=groupFor(t.sport);return group?all.filter(s=>sportToken(s.group)===group):[];}
 function comparisonSupport(t){
  const configs={football:{prefix:'soccer_',market:'3-Way Ordinary time'},americanfootball:{prefix:'americanfootball_',market:'2-Way Full event'},basketball:{prefix:'basketball_',market:'2-Way Full event'}};
  return configs[sportToken(t?.sport)]||null;
 }
 function selection(catalog,prior){
  const exact=catalog.filter(s=>s.exactTitle);
  if(exact.length===1)return {key:exact[0].key,reason:'Exact primary competition title suggested; review country, category and settlement rules before confirming.'};
  if(prior&&catalog.some(s=>s.key===prior))return {key:prior,reason:'Restored your previously confirmed competition. Review it for this event.'};
  const top=catalog[0],gap=(top?.suggestion||0)-(catalog[1]?.suggestion||0);
  if(top?.suggestion>=0.5&&gap>=0.1)return {key:top.key,reason:'Clear keyword suggestion selected; confirmation still required.'};
  return {key:'',reason:!top?'No same-sport competition in the returned catalog.':top.suggestion===0?'No shared competition keywords. Choose manually only if you recognize the exact competition.':`No automatic selection: best keyword score ${top.suggestion.toFixed(3)}, lead ${gap.toFixed(3)}; requires score ≥0.500 and lead ≥0.100. This is not event confidence.`};
 }
 function candidates(t,events,competition,now=Date.now()){
  const support=comparisonSupport(t);
  if(!t?.id||!support)throw new Error('Guided reference matching currently supports football, American Football and basketball only. Catalog diagnostics are available for other sports.');
  if(t.markets.length!==1||!t.markets[0].valid)throw new Error('Exactly one complete supported market is required');
  const expected=support.market;
  if(t.markets[0].label!==expected)throw new Error('Incompatible Torn market');
  if(!competition||!competition.startsWith(support.prefix))throw new Error('Provider sport does not match Torn sport');
  const start=Date.parse(time(t.markets[0].startText));if(start<=now)throw new Error('Event has started; pre-match comparison only');
  const folded=t.participants.map(participantName);
  if(folded.length!==2||new Set(folded).size!==2)throw new Error('Participant names collide after accent normalization');
  const names=folded.sort().join('|'),accepted=new Map(),rejected=[];
  for(const e of events){
   let reason='';const delta=Math.abs(Date.parse(e.start)-start);
   if(e.sportKey!==competition)reason='Different competition key';
   else if(!Array.isArray(e.participants)||e.participants.length!==2||new Set(e.participants.map(participantName)).size!==2||e.participants.map(participantName).sort().join('|')!==names)reason='Participant mismatch';
   else if(!Number.isFinite(delta)||delta>300000)reason='Start differs by more than five minutes';
   else if(Date.parse(e.start)<=now)reason='Provider event has started';
   if(reason)rejected.push({id:e.id,reason});else accepted.set(e.id,{event:e,score:delta===0?100:95,delta,accentAdjusted:t.participants.map(Core.name).sort().join('|')!==e.participants.map(Core.name).sort().join('|')});
  }
  return {matches:[...accepted.values()],rejected};
 }
 function align(t,r){
  const names=t.markets[0].outcomes.map(o=>o.label),sources=[],rejected=[...r.rejected];
  for(const s of r.sources){
   const order=names.map(n=>s.outcomes.findIndex(o=>participantName(o)===participantName(n)));
   if(new Set(names.map(participantName)).size!==names.length||new Set(s.outcomes.map(participantName)).size!==s.outcomes.length||s.outcomes.length!==names.length||order.some(i=>i<0)||new Set(order).size!==names.length){rejected.push({source:s.underlyingSource,reason:'Torn/provider outcome set differs'});continue;}
   sources.push({...s,outcomes:names,odds:order.map(i=>s.odds[i]),probabilities:order.map(i=>s.probabilities[i])});
  }
  return {...r,sources,rejected};
 }

 // Accent/punctuation folding is for suggestions only, never the identity gate.
 const tokens=value=>new Set(String(value).normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/\b(?:19|20)\d{2}\b/g,' ').split(/[^a-z0-9]+/).filter(x=>x&&!['soccer','americanfootball','football','grp'].includes(x)));
 function overlap(a,b){const aa=tokens(a),bb=tokens(b),both=[...aa].filter(x=>bb.has(x));if(!both.some(x=>/[a-z]/.test(x)))return 0;return both.length/Math.max(1,new Set([...aa,...bb]).size);}
 function suggestions(t,catalog){const primary=participantName(t.competition.replace(/\s*\([^)]*\)/g,' ').replace(/\b(?:19|20)\d{2}(?:\/(?:19|20)\d{2})?\b/g,' ').trim());return catalog.map(s=>({...s,exactTitle:!!primary&&primary===participantName(s.title),suggestion:overlap(t.competition,s.title+' '+s.key)})).sort((a,b)=>b.suggestion-a.suggestion||a.title.localeCompare(b.title));}
 function diagnostics(t,list,competition,now=Date.now()){
  const result=candidates(t,list,competition,now),start=Date.parse(time(t.markets[0].startText)),reasons=new Map(result.rejected.map(r=>[r.id,r.reason]));
  return list.map(e=>{const a=t.participants,b=e.participants;const similarity=Math.max(overlap(a[0],b[0])+overlap(a[1],b[1]),overlap(a[0],b[1])+overlap(a[1],b[0]))/2;
   return {id:e.id,participants:e.participants,start:e.start,deltaMinutes:(Date.parse(e.start)-start)/60000,similarity,reason:reasons.get(e.id)||'Identity candidate'};
  }).sort((a,b)=>b.similarity-a.similarity||Math.abs(a.deltaMinutes)-Math.abs(b.deltaMinutes)).slice(0,6);
 }
 return {time,key,candidates,align,suggestions,diagnostics,participantName,groupFor,catalogFor,comparisonSupport,selection};
})();
function activeTornTarget(){
 const items=[...tornCards.keys()].filter(n=>n.isConnected&&n.classList.contains('active')).map(n=>TornDOM.card(n,location.hash)).filter(e=>e?.id);
 if(items.length!==1)throw new Error('Open exactly one supported Torn event first');return items[0];
}
function buildEventComparison(parent){
 const box=detail(parent,'Compare the open Torn event - The Odds API');
 box.append(el('p','Enable The Odds API and save its free-plan key in Settings first. Choose the same competition, confirm the mapping, then find the event. Names are compared without Latin accents; team qualifiers and start times are checked; settlement equivalence remains unverified.'));
 const target=el('p','Open an expanded event. Guided reference matching supports football, American Football and basketball.'),status=el('p');box.append(target);
 const diagnostic=detail(box,'Matching diagnostics - nearby provider fixtures');let report=null;
 diagnostic.append(el('p','Run a comparison to see actual provider names, kickoff differences and rejection reasons.'));
 const select=selectInput(box,'Provider competition',[['','Load competitions first']]);
 const inactive=labelInput(box,'Include out-of-season competitions (does not guarantee event coverage)','checkbox');inactive.checked=false;
 box.append(el('p','This list contains provider competitions, not individual matches. A league is not its national cup; national-team friendlies are not club leagues. If the exact competition is absent, leave it unmatched.'));
 const confirm=labelInput(box,'I confirm this provider competition is the same competition shown in Torn','checkbox');confirm.checked=false;
 let catalog=[],shownKey='',sequence=0,catalogReport=null;
 const catalogDetails=detail(box,'Competition catalog diagnostics');
 catalogDetails.append(el('p','Identify an event to inspect detected sport, returned provider groups and selection reasons.')); 
 const reset=()=>{sequence++;report=null;catalogReport=null;confirm.checked=false;status.textContent='Selection changed. Confirm the competition before comparing.';};select.addEventListener('change',reset);inactive.addEventListener('change',()=>{reset();shownKey='';select.replaceChildren(el('option','Reload competitions to apply this change'));select.firstChild.value='';catalog=[];});
 box.append(button('Load competitions / identify open event',async()=>{
  const token=++sequence,g=routeGeneration,t=activeTornTarget(),k=EventBridge.key(t),includeInactive=inactive.checked;shownKey='';confirm.checked=false;catalogReport=null;catalog=[];select.replaceChildren(el('option','Loading competitions…'));select.firstChild.value='';target.textContent=(t.eventTitle||t.participants.join(' v '))+' · '+t.competition+' · Sport route: '+t.sport+' · '+(t.markets[0]?.startText||'Supported market start unavailable');
  const saved=await Storage.read('competitionMappings',{}),all=await Providers.sports(true,includeInactive,true);if(g!==routeGeneration||token!==sequence||EventBridge.key(activeTornTarget())!==k)return;
  shownKey=k;catalog=EventBridge.suggestions(t,EventBridge.catalogFor(t,all.filter(s=>s.hasOutrights===false)));select.replaceChildren(el('option','Choose the matching competition'));select.firstChild.value='';
  for(const s of catalog){const o=el('option',s.title+(s.active===false?' [out of season]':'')+(s.suggestion>0?' - keyword suggestion':''));o.value=s.key;select.append(o);}
  const prior=saved?.[t.sport+'|'+t.competition],decision=EventBridge.selection(catalog,prior);select.value=decision.key;
  const support=EventBridge.comparisonSupport(t),groups={};for(const item of all)groups[item.group]=(groups[item.group]||0)+1;
  const outrightEntries=all.filter(s=>s.hasOutrights===true),nonOutrightCount=all.length-outrightEntries.length;
  const mode=includeInactive?'including out of season':'in season only';
  status.textContent=`${catalog.length} same-sport competitions of ${all.length} catalog entries returned (${nonOutrightCount} non-outright, ${outrightEntries.length} outright) (${mode}; fresh request). ${decision.reason} `+(!support?'Guided event matching for this sport is not implemented; catalog inspection only.':'Settlement comparison remains unverified.');
  catalogReport={version:VERSION,capturedAt:new Date().toISOString(),catalogMode:mode,includesOutrights:true,outrightCount:outrightEntries.length,nonOutrightCount,freshRequest:true,torn:{id:t.id,sport:t.sport,competition:t.competition,participants:[...t.participants],markets:t.markets.map(m=>({label:m.label,startText:m.startText,valid:m.valid}))},expectedGroup:EventBridge.groupFor(t.sport),guidedMatchingSupported:!!support,providerGroups:groups,selection:decision,competitions:catalog.map(s=>({key:s.key,title:s.title,group:s.group,active:s.active,keywordScore:s.suggestion,exactPrimaryTitle:s.exactTitle===true})),allCompetitions:all.map(s=>({key:s.key,title:s.title,group:s.group,active:s.active,hasOutrights:s.hasOutrights}))};
  catalogDetails.replaceChildren(el('summary','Competition catalog diagnostics'));
  catalogDetails.append(el('p',`Detected Torn sport: ${t.sport}. Expected provider group (normalized): ${catalogReport.expectedGroup}. ${decision.reason}`));
  table(catalogDetails,['Returned group','Competitions'],Object.entries(groups));
  table(catalogDetails,['Same-sport competition','Provider key','Active','Keyword score'],catalog.map(s=>[s.title,s.key,s.active?'Yes':'No',s.suggestion.toFixed(3)]));
  catalogDetails.append(el('p','Scores rank names only. A blank selection is not proof of missing coverage. Zero same-sport entries can mean absent coverage or an unrecognized provider group; the export now includes both outright and non-outright entries across all returned groups so we can distinguish these.'));
  const outrightBox=detail(catalogDetails,'Outright entries - inspection only');
  outrightBox.append(el('p','These entries were excluded from earlier exports. A season champion is not a race winner. No outright entry is eligible for guided event matching or an odds request in this release.'));
  if(!outrightEntries.length)outrightBox.append(el('p','No outright entries returned for this catalog scope.'));
  table(outrightBox,['Provider group','Title','Key','Active','has_outrights'],outrightEntries.map(s=>[s.group,s.title,s.key,s.active?'Yes':'No','true']));
  if(!support)outrightBox.open=true;
  const captured=catalogReport;
  catalogDetails.append(button('Download competition diagnostics (no keys)',()=>{if(captured!==catalogReport||EventBridge.key(activeTornTarget())!==k)throw new Error('Event or options changed. Identify again before exporting.');return download('TBMA_Competition_Diagnostics.json',JSON.stringify(captured,null,2));}));
  if(!decision.key||!support)catalogDetails.open=true;

 }));
 box.append(button('Find event and load reference odds',async()=>{
  const token=++sequence,g=routeGeneration,t=activeTornTarget(),k=EventBridge.key(t),competition=select.value;
  if(k!==shownKey)throw new Error('Torn event changed. Load competitions / identify open event again');
  if(!EventBridge.comparisonSupport(t))throw new Error('This sport supports catalog diagnostics only; guided event matching is not implemented.');
  if(!confirm.checked||!catalog.some(s=>s.key===competition))throw new Error('Choose and confirm the corresponding competition');
  EventBridge.candidates(t,[],competition);
  const saved=await Storage.read('competitionMappings',{}),maps=saved&&typeof saved==='object'&&!Array.isArray(saved)?saved:{};
  maps[t.sport+'|'+t.competition]=competition;await Storage.write('competitionMappings',Object.fromEntries(Object.entries(maps).slice(-100)));
  status.textContent='Looking for participants (Latin accents normalized) and a start within five minutes…';
  const fresh=()=>g===routeGeneration&&token===sequence&&competition===select.value&&confirm.checked&&EventBridge.key(activeTornTarget())===k;
  const list=await Providers.toaEvents(competition);if(!fresh())return;
  const found=EventBridge.candidates(t,list,competition);
  const rows=EventBridge.diagnostics(t,list,competition);report={version:VERSION,capturedAt:new Date().toISOString(),torn:{id:t.id,competition:t.competition,participants:t.participants,start:EventBridge.time(t.markets[0].startText)},providerCompetition:competition,returnedCount:list.length,nearby:rows};
  diagnostic.replaceChildren(el('summary','Matching diagnostics - nearby provider fixtures'));
  diagnostic.append(el('p',list.length+' fixtures returned. Keyword similarity is for diagnosis only; it cannot approve a match.'));
  table(diagnostic,['Provider participants','Provider start (UTC)','Minutes from Torn start','Rejection / status'],rows.map(e=>[e.participants.join(' v '),e.start,Number.isFinite(e.deltaMinutes)?e.deltaMinutes.toFixed(1):'Invalid',e.reason]));
  diagnostic.append(button('Download matching diagnostics (no keys)',()=>download('TBMA_Matching_Diagnostics.json',JSON.stringify(report,null,2))));
  if(found.matches.length!==1){status.textContent=found.matches.length?'Ambiguous: more than one fixture matches. No odds requested.':'Unmatched: no participant/time match after Latin accent normalization. No odds requested. Expand Matching diagnostics to see returned names and kickoff differences.';diagnostic.open=true;return;}
  const match=found.matches[0];status.textContent='Unique identity candidate found; loading selected event odds…';
  const raw=await Providers.toaOdds(competition,match.event.id);if(!fresh())return;
  const verified=EventBridge.candidates(activeTornTarget(),[raw.event],competition);
  if(verified.matches.length!==1)throw new Error('Provider event changed while loading odds');
  const result=EventBridge.align(t,raw);
  result.identityNote=`Torn event ${t.id}: ${t.participants.join(' v ')}. Identity score ${match.score}/100 (not win probability). Competition mapping confirmed by you: ${t.competition} → ${competition}. Start difference ${match.delta/1000} seconds. Latin accent normalization ${match.accentAdjusted?'was needed':'did not change the match'}. Settlement rules remain unverified; no Torn win estimate, EV, favorite or value recommendation.`;
  showReference(result);status.textContent='Reference results opened immediately below this comparison section. Identity candidate only; settlement comparison remains blocked.';
 }));
 box.append(status);
}

/* Verification-release interface. No selectors for unobserved Torn event markup. */
const CATEGORIES=['American Football','Australian Football','Badminton','Baseball','Basketball','Boxing','Counter-Strike','Dota 2','Football','Formula 1','Handball','Hockey','Horse Racing','League of Legends','MMA UFC','Overwatch','Rugby','Rugby League','Snooker','StarCraft 2','Tennis','Volleyball'];
let root,content,statusLine,sourceArea,referencePanel,settingsArea,ledgerArea,support,lifeObserver;
let journal=[],currentReference=null,cancelPick=null,freshnessTimer=null;
const listeners=new AbortController();
const el=(tag,text='',className='')=>{const n=document.createElement(tag);n.textContent=text;if(className)n.className=className;return n;};
const percent=p=>(p*100).toFixed(1)+'%';
const money=n=>'$'+n.toLocaleString('en-US',{maximumFractionDigits:2});
function button(label,fn) {
    const b=el('button',label);b.type='button';b.addEventListener('click',async function(e){if(!e.isTrusted)return;
        if(b.disabled)return;b.disabled=true;
        try{await fn.call(this);}catch(e){showError(e);}finally{b.disabled=false;renderHealth();}
    });return b;
}
function showError(error){if(wd?.mounted)wdReport(false);if(statusLine)statusLine.textContent='⚠ '+Core.redact(error?.message||'Operation failed',[...sessionKeys.values()]);log('ui-error',error?.message||'Operation failed','WARN');}
function labelInput(parent,label,type='text',value='') {
    const wrap=el('label','', 'tbma-field'),text=el('span',label),input=el('input');input.type=type;input.value=String(value);wrap.append(text,input);parent.append(wrap);return input;
}
function selectInput(parent,label,choices) {
    const wrap=el('label','', 'tbma-field'),select=el('select');wrap.append(el('span',label),select);parent.append(wrap);
    for(const [value,text]of choices) {const o=el('option',text);o.value=value;select.append(o);}return select;
}
function detail(parent,title){const d=el('details'),s=el('summary',title);d.append(s);parent.append(d);return d;}
function table(parent,headers,rows) {
    const wrap=el('div','', 'tbma-scroll'),t=el('table'),head=el('thead'),tr=el('tr');headers.forEach(h=>tr.append(el('th',h)));head.append(tr);t.append(head);
    const body=el('tbody');for(const row of rows){const r=el('tr');for(const cell of row){const td=el('td');if(cell instanceof Node)td.append(cell);else td.textContent=String(cell??'Unknown');r.append(td);}body.append(r);}t.append(body);wrap.append(t);parent.append(wrap);
}
function safeLink(parent,label,url){const a=el('a',label);a.href=url;a.target='_blank';a.rel='noopener noreferrer';parent.append(a);return a;}
async function download(name,text,type='application/json') {
    const url=URL.createObjectURL(new Blob([text],{type}));const a=el('a');a.download=name;a.href=url;root.append(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000); // Download URL lifetime, not DOM discovery.
}
function renderHealth(){if(!root)return;const area=root.querySelector('[data-tbma-health]');if(!area)return;area.replaceChildren();
    for(const [id,p]of Object.entries(PROVIDERS)){const h=networkState.get(id);area.append(el('span',`${p.name}: ${settings[id+'Enabled']?(h?.status||'ready, not tested'):'disabled'}${h?.used!==undefined?' · local credits '+h.used:''}${h?.remaining!==undefined?' · server remaining '+h.remaining:''}`));}}
async function changeKey(id,value,persist){await Storage.saveKey(id,value,persist);const b=await Storage.read('budget.'+id,{});b.blockedUntil=0;delete b.remaining;await Storage.write('budget.'+id,b);networkState.delete(id);statusLine.textContent=value?(persist?'Key saved in userscript storage.':'Key kept for this page session only.'):'Key deleted.';}
async function buildSettings() {
    settingsArea.replaceChildren(el('h3','Settings'));
    settingsArea.append(el('p',isolatedStorage?'Keys can be saved in userscript-manager storage. They are not encrypted by this script.':'No isolated GM storage: credentials are session-only. Other settings use local storage.'));
    const grid=el('div','','tbma-grid');settingsArea.append(grid);
    const fields={};
    for(const [k,label]of [['stake','Default hypothetical stake'],['maxStake','Advisory stake cap'],['bankroll','Optional bankroll (0 = unset)'],['dailyStake','Daily stake advisory'],['maxExposure','Pending exposure advisory'],['lossLimit','Daily loss advisory (0 = off)'],['profitTarget','Aspirational daily profit (0 = off)'],['minSources','Minimum sources for future value signals'],['maxAge','Maximum source age (seconds)'],['toaBudget','The Odds API monthly credit budget (max 500)'],['papiBudget','OddsPapi monthly request budget (max 250)'],['polyBudget','Polymarket local monthly request budget (max 1000)']])fields[k]=labelInput(grid,label,'number',settings[k]);
    fields.minEdge=labelInput(grid,'Minimum probability edge (percentage points)','number',settings.minEdge*100);fields.minEdge.step='0.1';
    settingsArea.append(button('Save settings',async()=>{
        const next={...settings};for(const [k,input]of Object.entries(fields)){const n=Core.number(input.value,k);if(n<0 || n>1e9)throw new Error('Setting out of range');next[k]=n;}
        next.minEdge/=100;
        if(next.minEdge>1 || next.maxAge<30 || next.maxAge>3600 || !Number.isInteger(next.minSources)||next.minSources<1||next.minSources>20)throw new Error('Invalid quality threshold');
        for(const p of ['toa','papi','poly'])if(!Number.isInteger(next[p+'Budget']) || next[p+'Budget']>PROVIDERS[p].limit)throw new Error('Budget exceeds free/local cap');
        await Storage.write('settings',next);settings=next;wdReport(true);queueTorn();statusLine.textContent='Settings saved. Limits are advisory and apply only to locally recorded paper bets.';
    }));
    settingsArea.append(el('p','All amounts are Torn dollars. Daily summaries use UTC. Profit targets never change stakes. This release does not know your actual bets or full account exposure. API refresh is manual and cache-aware. Local monthly budgets use calendar months; provider billing quotas may reset on different dates.'));
    for(const [id,p]of Object.entries(PROVIDERS)) {
        const box=detail(settingsArea,p.name);
        if(id==='papi'){box.append(el('p','Paused because the provider requires credentials in URLs.'),button('Delete saved key',async()=>{await changeKey(id,'',false);wdReport(true);}));continue;}
        const enabled=labelInput(box,'Enable read-only requests','checkbox');enabled.checked=settings[id+'Enabled'];
        enabled.addEventListener('change',()=>void(async()=>{try{const next={...settings,[id+'Enabled']:enabled.checked};await Storage.write('settings',next);settings=next;renderHealth();}catch(e){showError(e);}})());
        if(id!=='poly') {
            const shell=labelInput(box,'The Odds API key','password','');wdProtect(shell,'The Odds API key');const input=wdField(shell);
            box.append(el('p','Manual comparison sends your provider key, competition and market filters to The Odds API. No Torn key required.'));
            const policy=el('a','Provider terms');policy.href='https://the-odds-api.com/terms-and-conditions.html';policy.target='_blank';policy.rel='noopener noreferrer';box.append(policy);
            const credentialState=el('p',await Storage.credentialStatus(id));box.append(credentialState);
            const persist=labelInput(box,'Remember key in isolated userscript storage','checkbox');persist.checked=isolatedStorage;persist.disabled=!isolatedStorage;
            box.append(button('Show / hide',()=>{input.type=input.type==='password'?'text':'password';}),button('Save key',async()=>{await changeKey(id,input.value.trim(),persist.checked);wd?.refresh();input.value='';credentialState.textContent=await Storage.credentialStatus(id);}),button('Delete saved key',async()=>{await changeKey(id,'',false);input.value='';credentialState.textContent=await Storage.credentialStatus(id);}));
            box.append(button('Test saved key',async()=>{
                if(id==='toa'){const s=await Providers.sports(true);networkState.set(id,{...networkState.get(id),status:'Key verified by fresh request'});statusLine.textContent='Fresh key test passed; '+s.length+' active sports/competitions.';}
                else{const q=await Providers.papiAccount();networkState.set(id,{...networkState.get(id),status:'Key verified by fresh request'});statusLine.textContent='Key test passed; provider quota '+q.requestCount+'/'+q.requestLimit+'.';}
            }));
        }else box.append(Object.assign(el('a','Polymarket terms'),{href:'https://polymarket.com/tos',target:'_blank',rel:'noopener noreferrer'}),el('p','Public market and order-book reads require no key. Trading is not implemented. Availability is checked by your actual request; blocks are not bypassed.'));
    }
    const excluded=detail(settingsArea,'Providers not activated');
    excluded.append(el('p','Kalshi: its published API agreement limits use to the member’s own Kalshi trading. Betfair: live read-only access is disallowed and live activation is paid. PandaScore: free stats terms exclude betting use. Novig: open free data access not verified. SX Bet: US read-only data permission unresolved. Azuro: appropriate free feed terms/access unresolved. PredictionData.io: ongoing free plan not established.'));
    const tools=detail(settingsArea,'Diagnostics and backup');
    tools.append(button('🪲',()=>MyDebug.toggleView()),button('📋 Copy Logs to Clipboard',function(){return MyDebug.copy(this);}),button('Export settings + paper journal',()=>download('TBMA_Backup.json',JSON.stringify({schema:1,version:VERSION,settings,journal},null,2))));
    for(const b of [...tools.querySelectorAll('button')].slice(0,2))b.dataset.wdDiagnostics='';
    const file=labelInput(tools,'Import a non-secret TBMA backup','file');file.accept='.json,application/json';
    tools.append(button('Validate and merge backup',async()=>{
        if(!file.files?.[0] || file.files[0].size>2*1024*1024)throw new Error('Select a JSON backup under 2 MB');
        const data=JSON.parse(await file.files[0].text());if(data.schema!==1 || !Array.isArray(data.journal) || data.journal.length>1000)throw new Error('Unsupported backup');
        const imported=data.journal.map(validateJournalRow),merged=new Map(journal.map(r=>[r.id,r]));
        for(const r of imported)if(!merged.has(r.id))merged.set(r.id,{...r,origin:'imported-unverified'});
        if(merged.size>1000)throw new Error('Journal limit exceeded');
        const next={...settings};
        for(const k of Object.keys(DEFAULTS))if(k in (data.settings||{}) && typeof data.settings[k]===typeof DEFAULTS[k]){
            if(typeof DEFAULTS[k]==='number' && (!Number.isFinite(data.settings[k]) || data.settings[k]<0))throw new Error('Invalid setting');next[k]=data.settings[k];}
        if(next.maxAge<30 || next.maxAge>3600 || next.minSources<1 || next.minSources>20 || !Number.isInteger(next.minSources) || next.minEdge>1 || next.stake>1e9)throw new Error('Invalid imported thresholds');
        for(const p of ['toa','papi','poly']) {next[p+'Enabled']=false;if(next[p+'Budget']>PROVIDERS[p].limit || !Number.isInteger(next[p+'Budget']))throw new Error('Invalid imported budget');}
        const nextJournal=[...merged.values()];await Storage.write('journal',nextJournal);await Storage.write('settings',next);journal=nextJournal;settings=next;renderJournal();await buildSettings();statusLine.textContent='Backup merged. Providers disabled for review. Imported records are excluded from calibration.';
    }));
    tools.append(el('p','Backup excludes API keys, cached provider responses, DOM samples, and debug logs. Imported records are not treated as independently timestamped evidence.'));
    const supportHost=el('div');settingsArea.append(supportHost);
    wdLocal(supportHost);
}
function buildReferencePanel(parent) {
    referencePanel=detail(parent,'Reference results');
    sourceArea=el('div');sourceArea.tabIndex=-1;sourceArea.setAttribute('aria-label','External reference results');
    sourceArea.append(el('p','No reference loaded. Use Find event and load reference odds above.'));
    referencePanel.append(sourceArea);
}
function showReference(result) {
    renderReference(result);
    referencePanel.open=true;
    sourceArea.focus({preventScroll:true});
    referencePanel.scrollIntoView({block:'nearest'});
}
function referenceDiagnostics(result) {
    // Explicit allowlist: never serialize the transport, settings or entire result object.
    const event=result.event||{};
    const report={version:VERSION,capturedAt:new Date().toISOString(),provider:result.provider,
        settlementStatus:'unverified - reference only',
        event:{id:event.id,sportKey:event.sportKey,league:event.league,start:event.start,participants:event.participants},
        identityNote:result.identityNote||null,
        sources:(result.sources||[]).map(s=>({underlyingSource:s.underlyingSource,label:s.label,
            outcomes:s.outcomes,decimalOdds:s.odds,normalizedProbabilities:s.probabilities,updatedAt:s.updatedAt,
            settlementStatus:'unverified'})),
        rejected:(result.rejected||[]).map(r=>({source:r.source,reason:r.reason}))};
    return JSON.parse(Core.redact(JSON.stringify(report),[...sessionKeys.values()]));
}
function buildReferenceExport(parent,result) {
    const box=detail(parent,'Export reference odds - bookmaker review');
    box.append(el('p','Exports this loaded snapshot, including bookmaker names, odds, quote times and exclusions. No additional API request. Source settlement rules remain unverified.'));
    const text=el('textarea');text.readOnly=true;text.rows=8;text.style.width='100%';text.hidden=true;text.setAttribute('aria-label','Reference odds diagnostics JSON');
    const note=el('p');note.setAttribute('role','status');
    const prepare=()=>{if(currentReference!==result)throw new Error('Reference changed. Export the current result.');text.value=JSON.stringify(referenceDiagnostics(result),null,2);text.hidden=false;};
    box.append(button('Download reference odds diagnostics (no keys)',async()=>{
        try{prepare();await download('TBMA_Reference_Odds.json',text.value);note.textContent='Download requested. If absent from Downloads, use Show / select reference JSON.';}
        catch(e){note.textContent='Export failed. Use Show / select reference JSON if downloading is unavailable.';throw e;}
    }),button('Show / select reference JSON',()=>{prepare();text.focus();text.select();note.textContent='Selected. Copy and save as TBMA_Reference_Odds.json, or paste into chat.';}),note,text);
}
function renderReference(result) {
    clearTimeout(freshnessTimer);
    currentReference=result;sourceArea.replaceChildren();
    const times=result.provider==='poly'?result.books.map(b=>Date.parse(b.updatedAt)):result.sources.map(s=>Date.parse(s.updatedAt));
    const expiries=times.map(t=>t+settings.maxAge*1000-Date.now()).filter(t=>t>0);
    if(expiries.length)freshnessTimer=setTimeout(()=>{if(currentReference===result && root?.isConnected)renderReference(result);},Math.min(...expiries)+20);
    sourceArea.append(el('p','Reference freshness evaluated at '+new Date().toISOString()+'. Refresh is manual.'));
    sourceArea.append(el('h3','External market reference - not a verified Torn match'));
    if(result.identityNote)sourceArea.append(el('p',result.identityNote,'tbma-notice'));
    sourceArea.append(el('p',result.ruleStatus,'tbma-notice'));
    if(result.provider==='poly') {
        sourceArea.append(el('strong',result.title));
        const quality=result.books.map(b=>Core.quoteQuality(b,Date.now(),settings.maxAge*1000));
        const usable=quality.every(q=>q.ok);
        sourceArea.append(el('p',usable?'Single-source reference estimate; screening passed, not proof of accuracy.':'⚠ Probability estimate withheld: one or more outcome books failed quality screening.','tbma-notice'));
        table(sourceArea,['Contract outcome','Screened reference estimate','Bid / ask','Spread (percentage points)','Quote age','Best-price quantity (shares)','Quality'],result.outcomes.map((o,i)=>{
            const b=result.books[i],q=quality[i],age=Math.max(0,Math.round((Date.now()-Date.parse(b.updatedAt))/1000));
            return [o,usable?percent(result.probabilities[i]):'WITHHELD',`${b.bid} / ${b.ask}`,(q.spread*100).toFixed(2),age+' seconds',`${b.bidSize} bid / ${b.askSize} ask`,q.ok?'Pass':q.reasons.join('; ')];
        }));
        sourceArea.append(el('p','Screening policy: maximum 5-percentage-point spread, minimum 100 shares at each best price, and the configured maximum quote age. These are conservative heuristics, not validated accuracy guarantees. Quantities are at the best bid/ask only, not total order-book depth.'));
        if(usable)sourceArea.append(el('p','Reference rule: midpoint of best bid and ask for each outcome, then normalize the two midpoints to sum to 100%. Display rounding may differ. This is one exchange, not consensus.'));
        sourceArea.append(el('p','Cumulative contract volume (provider units): '+String(result.volume??'Unavailable')+'. Volume is not the percentage of people backing an outcome.'));
        detail(sourceArea,'Resolution description').append(el('p',result.description));return;
    }
    buildReferenceExport(sourceArea,result);
    const e=result.event;sourceArea.append(el('strong',e.participants.join(' vs ')+' · '+e.league));sourceArea.append(el('p','Start: '+e.start+' · External event ID: '+e.id));
    const outcomeSets=new Map();
    for(const s of result.sources){const key=[...s.outcomes].map(Core.name).sort().join('|');if(!outcomeSets.has(key))outcomeSets.set(key,[]);outcomeSets.get(key).push(s);}
    if(!outcomeSets.size)sourceArea.append(el('p','No usable complete market. See rejected sources.'));
    for(const group of outcomeSets.values()) {
        const outcomes=group[0].outcomes;
        const aligned=group.map(s=>({...s,probabilities:outcomes.map(o=>s.probabilities[s.outcomes.findIndex(n=>Core.name(n)===Core.name(o))])}));
        const c=Core.consensus(aligned,outcomes,Date.now(),settings.maxAge*1000);
        if(c.available){
            sourceArea.append(el('p',c.label+` · ${c.count} underlying sources · `+(c.renormalized?'Median vector renormalized.':'Probabilities sum to 100%.')));
            table(sourceArea,['Outcome','Reference probability','Source range width'],outcomes.map((o,i)=>[o,percent(c.probabilities[i]),(c.spread[i]*100).toFixed(1)+' percentage points']));
        }else sourceArea.append(el('p','No fresh estimate. Prices may be old, missing, or invalid.'));
        const breakdown=detail(sourceArea,'Source odds, freshness, and exclusions');
        table(breakdown,['Source','Decimal odds','Last quote/change time','Torn settlement compatibility'],group.map(s=>[s.label,s.outcomes.map((o,i)=>o+': '+s.odds[i]).join(' · '),s.updatedAt,'Unverified - reference only']));
        for(const r of c.rejected)breakdown.append(el('p',r.source+': '+r.reason));
    }
    const rejected=detail(sourceArea,'Rejected sources');for(const r of result.rejected)rejected.append(el('p',r.source+': '+r.reason));
    sourceArea.append(el('p','Estimates use proportional margin removal. Two-way estimates may be conditional on a decisive result when a tie refunds. Bookmaker settlement rules are not verified equivalent; no Torn edge, favorite, or value badge is generated.'));
}
function buildPublicExport(parent,payload,isCurrent) {
    const note=el('p');note.setAttribute('role','status');note.setAttribute('aria-live','polite');
    const fallback=detail(parent,'Public search JSON - manual copy fallback');
    const text=el('textarea');text.readOnly=true;text.rows=10;text.style.width='100%';
    text.setAttribute('aria-label','Public search diagnostics JSON');
    fallback.append(el('p','If no file downloads, select this text, copy it, and save it as TBMA_Polymarket_Search.json in a text editor. This is the public search response summary, not an order-book result.'),text);
    const prepare=()=>{if(!isCurrent())throw new Error('Search context changed. Search again.');text.value=JSON.stringify({version:VERSION,...payload},null,2);fallback.open=true;};
    parent.append(button('Download public search diagnostics',async()=>{
        try{prepare();note.textContent='Requesting download… JSON is also available in the copy box.';
            await download('TBMA_Polymarket_Search.json',text.value);
            note.textContent='Download requested. Check browser Downloads (Ctrl+J on Windows). Saving cannot be confirmed by the script. If absent, use the JSON copy box.';
        }catch(e){note.textContent='Export failed: '+Core.redact(e?.message||'Unknown error',[...sessionKeys.values()]);throw e;}
    }),button('Show / select public search JSON',()=>{prepare();text.focus();text.select();note.textContent='JSON selected. Press Ctrl+C, or use your device’s Copy action.';}),note);
}
function buildPolyReader(parent,market) {
    const note=el('p','Read market displays reference results; it does not download JSON.');
    note.setAttribute('role','status');note.setAttribute('aria-live','polite');
    let sequence=0;
    market.addEventListener('input',()=>{sequence++;note.textContent='Market changed. Click Read market to inspect it.';});
    parent.append(button('Read market (≤3 public reads)',async()=>{
        const g=routeGeneration,id=market.value.trim(),token=++sequence;
        const current=()=>g===routeGeneration&&token===sequence&&id===market.value.trim();
        note.textContent='Reading market '+id+' and checking both outcome books…';
        try{const r=await Providers.polyMarket(id);
            if(!current()){if(g===routeGeneration&&token===sequence)note.textContent='Selection changed; previous result discarded. Click Read market again.';return;}
            showReference(r);note.textContent='Reference loaded in the open Reference results section. This is not a verified Torn match.';
        }catch(e){if(current()){note.textContent='Market read failed: '+Core.redact(e?.message||'Unknown error',[...sessionKeys.values()]);showError(e);}}
    }),note);
}
function buildPolyDiscovery(parent,marketInput) {
    const box=detail(parent,'Find Polymarket events - public search');
    box.append(el('p','Enable Polymarket in Settings; no key or wallet is needed. Search returns candidates, not verified Torn matches. Check race versus season, date and resolution conditions. No prices are inferred from search metadata.'));
    const query=labelInput(box,'Public event search','text','Singapore Grand Prix');
    const resultArea=el('div');let sequence=0,last=null;
    const next=el('button','Next search page (1 public read)');next.type='button';next.disabled=true;
    next.addEventListener('click',async()=>{if(next.disabled||!last)return;try{await run(last.page+1);}catch(e){showError(e);next.disabled=true;}finally{renderHealth();}});
    query.addEventListener('input',()=>{sequence++;last=null;next.disabled=true;resultArea.replaceChildren(el('p','Search changed. Run a new search.'));});
    async function run(page){
        const q=query.value.trim(),token=++sequence,g=routeGeneration;last=null;next.disabled=true;resultArea.replaceChildren(el('p','Searching public event metadata…'));
        const r=await Providers.polySearch(q,page);if(g!==routeGeneration||token!==sequence||query.value.trim()!==q)return;
        last=r;resultArea.replaceChildren(el('p',`Page ${r.page}: ${r.events.length} events. Search may include old, closed or unrelated contracts. End dates below are provider metadata, not verified race start times.`));
        if(!r.events.length)resultArea.append(el('p','No events on this search page. This does not prove the provider never covers this sport.'));
        for(const event of r.events){
            const eventBox=detail(resultArea,event.title);eventBox.append(el('p','Event ID: '+event.id+' · End: '+(event.endDate||'Unknown')+' · Active: '+event.active+' · Closed: '+event.closed));
            for(const m of event.markets){
                const item=detail(eventBox,m.question);item.append(el('p',`Market ID: ${m.id} · End: ${m.endDate||'Unknown'} · Active: ${m.active} · Closed: ${m.closed}`),el('p',m.description||'Resolution description absent from search result.'));
                const pick=button('Use this market ID for reference inspection',()=>{if(g!==routeGeneration||token!==sequence)throw new Error('Search context changed. Search again.');marketInput.value=m.id;pick.textContent='Selected market '+m.id+' - use Read market';statusLine.textContent='Market ID selected. Use Read market to inspect current books; Torn equivalence remains unverified.';});
                pick.disabled=event.active!==true||event.closed!==false||m.active!==true||m.closed!==false||m.enableOrderBook!==true||!/^\d{1,30}$/.test(m.id);item.append(pick);
            }
        }
        buildPublicExport(resultArea,r,()=>g===routeGeneration&&token===sequence);
        next.disabled=r.hasMore!==true||r.page>=10;
        if(r.hasMore===null)resultArea.append(el('p','Pagination status unavailable; completeness unknown.'));
        if(r.hasMore&&r.page>=10)resultArea.append(el('p','Ten-page safety limit reached. Refine the search.'));
    }
    box.append(button('Search events (1 public read)',()=>run(1)),next,resultArea);
}
function buildProviderExplorer(parent) {
    const explorer=detail(parent,'External data - manual, quota-aware inspection');
    explorer.append(el('p','Inspect only an event you are viewing in Torn. No requests run on page load. These readers do not establish that a provider market matches Torn. Refresh uses the same cache for at least 60 seconds.'));
    const toa=detail(explorer,'The Odds API - events and head-to-head odds');
    const sport=selectInput(toa,'Sport / competition', [['','Load sports first']]);
    toa.append(button('Load sports (0 credits)',async()=>{const g=routeGeneration,s=await Providers.sports();if(g!==routeGeneration)return;sport.replaceChildren();for(const item of s){const o=el('option',item.group+' - '+item.title);o.value=item.key;sport.append(o);}}));
    const events=selectInput(toa,'External event',[['','Load events first']]);let loadedSport='';
    sport.addEventListener('change',()=>{events.replaceChildren();loadedSport='';});
    toa.append(button('Load events (0 credits)',async()=>{const g=routeGeneration,key=sport.value;if(!key)throw new Error('Select a sport');const list=await Providers.toaEvents(key);if(g!==routeGeneration||key!==sport.value)return;
        events.replaceChildren();loadedSport=key;for(const e of list){const o=el('option',e.participants.join(' vs ')+' - '+e.start);o.value=e.id;events.append(o);}statusLine.textContent=list.length+' external events; not matched to Torn.';
    }),button('Read selected odds (≤1 credit)',async()=>{if(!events.value||loadedSport!==sport.value)throw new Error('Load events for this sport');const g=routeGeneration,r=await Providers.toaOdds(sport.value,events.value);if(g===routeGeneration)showReference(r);}));
    safeLink(toa,'Free key / provider plans','https://the-odds-api.com/');
    const papi=detail(explorer,'OddsPapi - tournament fixtures and full-time 1X2');
    const tournament=labelInput(papi,'Numeric tournament ID from OddsPapi documentation');
    const fixtures=selectInput(papi,'External fixture',[['','Load fixtures first']]);let loadedTournament='';
    tournament.addEventListener('input',()=>{fixtures.replaceChildren();loadedTournament='';});
    papi.append(button('Load fixtures (≤1 request)',async()=>{const g=routeGeneration,t=tournament.value.trim(),list=await Providers.papiFixtures(t);if(g!==routeGeneration||t!==tournament.value.trim())return;loadedTournament=t;fixtures.replaceChildren();for(const e of list){const o=el('option',e.participants.join(' vs ')+' - '+e.start);o.value=e.id;fixtures.append(o);}}),button('Read selected odds (≤2 requests)',async()=>{if(!fixtures.value||loadedTournament!==tournament.value.trim())throw new Error('Load fixtures first');const g=routeGeneration,r=await Providers.papiOdds(fixtures.value);if(g===routeGeneration)showReference(r);}));
    safeLink(papi,'Free account','https://oddspapi.io/us/sign-up');papi.append(el('p','This adapter validates the provider’s market dictionary. Other esports and market formats remain unsupported until their schema and settlement rules are verified.'));
    const poly=detail(explorer,'Polymarket - binary market and two-sided books');
    const market=labelInput(poly,'Numeric market ID (not event ID or slug)');
    buildPolyDiscovery(poly,market);
    buildPolyReader(poly,market);
    safeLink(poly,'Public API documentation','https://docs.polymarket.com/api-reference/predictions/overview');

}
function buildCalculator(parent) {
    const calc=detail(parent,'Hypothetical payout calculator and paper journal');
    calc.append(el('p','Manual sandbox calculations only. Enter decimal odds that INCLUDE returned stake, or select another format. No values are read from your Torn bet slip. Expected value is available only for a simple win/lose model; ties, pushes, voids and partial settlements are not modeled in that estimate.'));
    const grid=el('div','','tbma-grid');calc.append(grid);
    const event=labelInput(grid,'Paper event label'),outcome=labelInput(grid,'Outcome label'),stake=labelInput(grid,'Hypothetical stake','number',settings.stake),odds=labelInput(grid,'Odds','text','');
    const format=selectInput(grid,'Odds format',[['decimal','Decimal'],['fractional','Fractional'],['american','American']]);
    const prob=labelInput(grid,'Optional probability % - your assumption','number','');prob.step='0.1';
    const start=labelInput(grid,'Scheduled start (UTC ISO, e.g. 2026-10-05T18:00:00Z)','text','');
    const result=el('div');calc.append(result);
    const values=()=>{const s=Core.number(stake.value),d=Core.decimal(odds.value,format.value),p=prob.value.trim()===''?null:Core.probability(Core.number(prob.value)/100);return{s,d,p};};
    calc.append(button('Calculate',()=>{const {s,d,p}=values(),x=Core.payouts(s,d,p);result.replaceChildren();
        table(result,['Calculation','Value'],[['Gross return if successful',money(x.gross)],['Net profit if successful',money(x.net)],['Loss if unsuccessful',money(x.loss)],['Break-even probability',percent(x.breakEven)],['Expected net profit (your assumption)',p===null?'No probability entered':money(x.expected)],['Expected ROI (your assumption)',p===null?'Unknown':percent(x.roi)],['Probability edge',p===null?'Unknown':(x.edge*100).toFixed(2)+' percentage points']]);
        result.append(el('p','Unrounded mathematical estimates; Torn rounding is not yet verified. This is not an automated recommendation.'));for(const warning of advisory(s,event.value))result.append(el('p','⚠ '+warning));
    }),button('Record paper bet (no real bet)',async()=>{
        const {s,d,p}=values();if(!event.value.trim()||!outcome.value.trim())throw new Error('Enter event and outcome labels');
        const startAt=Core.timestamp(start.value.trim());if(startAt<=Date.now())throw new Error('Record pre-event predictions only: start must be in the future');
        if(s<=0)throw new Error('Paper stake must exceed zero');if(journal.length>=1000)throw new Error('Export journal; the 1,000-record limit is reached');
        const row=validateJournalRow({id:crypto.randomUUID(),event:event.value.trim(),outcome:outcome.value.trim(),stake:s,odds:d,p,startAt,createdAt:Date.now(),settledAt:null,result:'pending',origin:'manual'});
        await Storage.write('journal',[...journal,row]);journal.push(row);renderJournal();statusLine.textContent='Paper bet recorded locally. Nothing was placed in Torn.';
    }));
    ledgerArea=el('div');calc.append(ledgerArea);renderJournal();
}
function validateJournalRow(r) {
    if(!r || typeof r!=='object' || !/^[a-zA-Z0-9-]{1,80}$/.test(r.id))throw new Error('Invalid journal ID');
    if(typeof r.event!=='string'||!r.event.trim()||r.event.length>200||typeof r.outcome!=='string'||!r.outcome.trim()||r.outcome.length>200)throw new Error('Invalid journal label');
    const stake=Core.number(r.stake),odds=Core.decimal(r.odds),p=r.p===null?null:Core.probability(r.p);
    Core.payouts(stake,odds,p);if(stake<=0)throw new Error('Invalid paper stake');
    if(!['pending','win','loss','void','push'].includes(r.result))throw new Error('Invalid result');
    const createdAt=Core.number(r.createdAt),startAt=Core.number(r.startAt),settledAt=r.result==='pending'?null:Core.number(r.settledAt);
    if(createdAt<946684800000||createdAt>Date.now()+30000||startAt<=createdAt||!Number.isFinite(new Date(startAt).getTime())||(settledAt!==null&&(settledAt<createdAt||settledAt>Date.now()+30000)))throw new Error('Invalid journal timestamps');
    return {id:r.id,event:r.event,outcome:r.outcome,stake,odds,p,startAt,createdAt,settledAt,result:r.result,origin:r.origin==='manual'?'manual':'imported-unverified'};
}
function advisory(stake,eventLabel) {
    const out=[],day=new Date().toISOString().slice(0,10),today=journal.filter(r=>new Date(r.createdAt).toISOString().slice(0,10)===day);
    const pending=journal.filter(r=>r.result==='pending');
    if(stake>settings.maxStake)out.push('Stake exceeds your advisory per-bet cap.');
    if(settings.bankroll>0 && stake>settings.bankroll)out.push('Stake exceeds your entered bankroll.');
    if(today.reduce((s,r)=>s+r.stake,0)+stake>settings.dailyStake)out.push('Recorded daily paper stakes would exceed the advisory limit.');
    if(pending.reduce((s,r)=>s+r.stake,0)+stake>settings.maxExposure)out.push('Recorded pending paper exposure would exceed the advisory limit.');
    const settledToday=journal.filter(r=>r.settledAt && new Date(r.settledAt).toISOString().slice(0,10)===day);
    if(settings.lossLimit>0 && Core.journalStats(settledToday).profit<=-settings.lossLimit)out.push('Recorded daily paper loss threshold reached.');
    if(eventLabel && pending.some(r=>Core.name(r.event)===Core.name(eventLabel)))out.push('Another pending paper bet has the same event label; exposure may be correlated.');
    return out;
}
function renderJournal(){if(!ledgerArea)return;ledgerArea.replaceChildren();const stats=Core.journalStats(journal);
    ledgerArea.append(el('h3','Local paper bets'),el('p',`Settled P/L ${money(stats.profit)} · Pending ${money(stats.pending)} · ROI ${stats.roi===null?'-':percent(stats.roi)} · Max drawdown ${money(stats.drawdown)}`));
    const scored=Core.journalStats(journal.filter(r=>r.origin==='manual'));ledgerArea.append(el('p',`Brier score ${scored.brier===null?'-':scored.brier.toFixed(4)} over ${scored.scored} manually recorded, binary settled predictions. Lower is better. Records use your device clock and are not tamper-proof.`));
    const today=new Date().toISOString().slice(0,10),dayPL=Core.journalStats(journal.filter(r=>r.settledAt&&new Date(r.settledAt).toISOString().slice(0,10)===today)).profit;
    if(settings.profitTarget>0)ledgerArea.append(el('p','Today’s paper settled P/L: '+money(dayPL)+' / aspirational target '+money(settings.profitTarget)+'. No stake adjustment.'));
    table(ledgerArea,['Event / outcome','Stake / locked odds','Result','Action'],journal.slice(-50).reverse().map(r=>{
        const action=el('div');if(r.result==='pending') {
            const select=el('select');for(const value of ['win','loss','void','push']){const o=el('option',value);o.value=value;select.append(o);}select.setAttribute('aria-label','Paper result for '+r.event);
            action.append(select,button('Settle paper entry',async()=>{if(Date.now()<r.startAt)throw new Error('Cannot settle before scheduled start');const next=journal.map(x=>x.id===r.id?{...x,result:select.value,settledAt:Date.now()}:x);await Storage.write('journal',next);journal=next;renderJournal();}));
        }
        return [r.event+' / '+r.outcome,money(r.stake)+' / '+r.odds,r.result,action];
    }));
}
function sanitizedElement(element) {
    if(!(element instanceof Element) || ['BODY','HTML'].includes(element.tagName) || root.contains(element)||element.contains(root))throw new Error('Select a single event card or bet row, not the whole page');
    if(element.querySelectorAll('*').length>500)throw new Error('Selection is too large; choose a smaller event card');
    const keep=new Set(['class','id','role','aria-label','type','name','colspan','rowspan']);
    const blocked=new Set(['SCRIPT','STYLE','LINK','META','IFRAME','OBJECT','EMBED','NOSCRIPT','SVG','IMG','VIDEO','AUDIO']);
    function copy(n) {
        if(n.nodeType===Node.TEXT_NODE) return document.createTextNode(Core.redact(n.textContent,[...sessionKeys.values()]).replace(/\b[A-Za-z0-9_-]{32,}\b/g,'[LONG_TOKEN]'));
        if(n.nodeType!==Node.ELEMENT_NODE || blocked.has(n.tagName))return null;
        const dest=document.createElement(n.tagName.toLowerCase());
        for(const attribute of n.attributes)if(keep.has(attribute.name))dest.setAttribute(attribute.name,Core.redact(attribute.value,[...sessionKeys.values()]).slice(0,500));
        if(['INPUT','TEXTAREA','SELECT'].includes(n.tagName)){dest.setAttribute('data-value-redacted','true');return dest;}
        for(const child of n.childNodes){const clean=copy(child);if(clean)dest.append(clean);}return dest;
    }
    const fragment=copy(element);if(!fragment)throw new Error('Choose the enclosing event card, not media');
    return fragment.outerHTML;
}
function buildEvidence(parent) {
    const box=detail(parent,'Needed to finish automatic Torn integration');
    box.append(el('p','Please provide one event-list card, its event-detail market, and one existing-bet row. The selector below intercepts the selection click, removes input values, URLs, scripts and most attributes, and shows a preview. Review text for personal data before sharing. Nothing is uploaded.'));
    let selected=null;const preview=el('textarea');preview.rows=10;preview.readOnly=true;preview.setAttribute('aria-label','Sanitized DOM sample preview');
    const refresh=()=>{if(!selected)return;preview.value=sanitizedElement(selected);};
    box.append(button('Select event card / bet row',()=>{
        if(cancelPick)cancelPick();statusLine.textContent='Click one event card or bet row. Selection will not activate its control. Press Escape to cancel.';
        const clean=()=>{window.removeEventListener('click',pick,true);window.removeEventListener('keydown',escape,true);cancelPick=null;};
        const pick=e=>{if(root.contains(e.target))return;e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();clean();selected=e.target;try{refresh();statusLine.textContent='Selected. Use Parent element until the preview contains just the event/market, then review and save.';}catch(err){showError(err);}};
        const escape=e=>{if(e.key==='Escape'){clean();statusLine.textContent='Selection cancelled.';}};
        window.addEventListener('click',pick,true);window.addEventListener('keydown',escape,true);cancelPick=clean;
    }),button('Parent element',()=>{if(!selected?.parentElement)throw new Error('Select an element first');const next=selected.parentElement;let html;try{html=sanitizedElement(next);}catch(error){statusLine.textContent='Stopped at the capture limit. Your previous valid selection remains below and can be saved.';return;}selected=next;preview.value=html;}),preview,button('Save reviewed sample',()=>{
        if(!preview.value)throw new Error('Select an event card first');return download('TBMA_DOM_sample.txt','TBMA sanitized DOM sample\nRoute: '+location.pathname+'?sid=bookie'+location.hash+'\nCaptured: '+new Date().toISOString()+'\n\n'+preview.value,'text/plain');
    }));
    box.append(el('p','Existing-bet samples are optional: collect one only when you naturally have a bet. No bet is required for testing. The supplied football and NFL samples are already incorporated.'));
}
function styles() {
    if(document.getElementById('tbma-style'))return;const s=el('style');s.id='tbma-style';s.textContent=`
li.tbma-inline{display:block!important;position:static!important;float:none!important;clear:both!important;height:auto!important;min-height:0!important;max-height:none!important;box-sizing:border-box!important;width:100%!important;overflow:visible!important;white-space:normal!important;list-style:none!important;margin:0!important;padding:5px 10px!important;background:#202b37!important;color:#eaf0f8!important;font:12px/1.5 system-ui,sans-serif!important;text-align:left!important;border-bottom:1px solid #536171!important}li.tbma-inline details{display:block!important;position:static!important;height:auto!important;white-space:normal!important}li.tbma-inline summary{display:list-item!important;position:static!important;height:auto!important;white-space:normal!important;cursor:pointer;color:#a8dcff!important;overflow-wrap:anywhere;line-height:1.5!important;margin:0!important;padding:2px 0!important}li.tbma-inline p{display:block!important;position:static!important;height:auto!important;white-space:normal!important;margin:4px 0!important;padding:0!important;color:#eaf0f8!important;line-height:1.5!important}li.tbma-inline summary:focus-visible{outline:2px solid #87cfff}

#tbma-root{box-sizing:border-box;max-width:1100px;margin:8px auto;padding:8px;background:#17202c;color:#eaf0f8;border:1px solid #52647c;border-radius:8px;font:14px/1.5 system-ui,sans-serif;position:relative;z-index:100}
#tbma-root *{box-sizing:border-box}#tbma-root [hidden]{display:none!important}#tbma-root header{display:flex;align-items:center;gap:8px;flex-wrap:wrap}#tbma-root header strong{flex:1}#tbma-root button,#tbma-root select,#tbma-root input{font:inherit;border:1px solid #798ca4;border-radius:5px;min-height:38px;padding:6px 9px;background:#25364b;color:#fff;max-width:100%}#tbma-root button{cursor:pointer;margin:3px}#tbma-root button:disabled{opacity:.5;cursor:default}#tbma-root :focus-visible{outline:3px solid #7cbfff;outline-offset:2px}#tbma-root input[type=checkbox]{min-height:22px;width:22px}#tbma-root h3{font-size:16px;margin:12px 0 6px;color:#fff}#tbma-root p{margin:8px 0}#tbma-root a{color:#9bcdff}#tbma-root details{border-top:1px solid #40516a;padding:9px 0;margin-top:6px}#tbma-root summary{cursor:pointer;padding:7px 0;font-weight:600}#tbma-root table{width:100%;border-collapse:collapse;font-size:13px}#tbma-root td,#tbma-root th{color:#eaf0f8!important;background:#17202c!important;text-align:left;border-bottom:1px solid #40516a;padding:8px;vertical-align:top;overflow-wrap:anywhere}#tbma-root .tbma-scroll{overflow-x:auto}#tbma-root .tbma-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}#tbma-root .tbma-field{display:flex;flex-direction:column;gap:4px;margin:7px 0}#tbma-root textarea{width:100%;background:#0f1722;color:#dce8f8;font:12px/1.4 monospace;padding:8px}#tbma-root .tbma-notice{border-left:3px solid #e9b85a;padding:8px;background:#283044}#tbma-root [data-tbma-health]{display:flex;flex-direction:column;font-size:12px;color:#b9c9de}#tbma-root #tbma-support{position:static!important;inset:auto!important;z-index:auto!important;max-width:360px;margin-top:16px}#tbma-root #tbma-support .tw-torn-tip{color:#112000!important}
@media(max-width:500px){#tbma-root{margin:6px;padding:9px}#tbma-root .tbma-grid{grid-template-columns:1fr}#tbma-root table{font-size:12px}}
`;document.head.append(s);
}
async function mount() {
    if(!isBookie())return;
    if(root?.isConnected)return;
    if(root){document.body.prepend(root);return;}
    styles();root=el('section');root.id='tbma-root';root.setAttribute('aria-label',APP);
    const head=el('header'),title=el('strong',APP+' · '+VERSION+' verification release');
    content=el('div');content.id='tbma-content';content.hidden=settings.collapsed;
    const collapse=button(settings.collapsed?'Expand':'Collapse',async()=>{settings.collapsed=!settings.collapsed;content.hidden=settings.collapsed;collapse.textContent=settings.collapsed?'Expand':'Collapse';collapse.setAttribute('aria-expanded',String(!settings.collapsed));await Storage.write('settings',settings);});collapse.setAttribute('aria-controls',content.id);collapse.setAttribute('aria-expanded',String(!settings.collapsed));
    settingsArea=el('div');settingsArea.hidden=true;settingsArea.id='tbma-settings';
    const gear=button('⚙ Settings',()=>{if(wd?.select())return;settingsArea.hidden=!settingsArea.hidden;gear.setAttribute('aria-expanded',String(!settingsArea.hidden));});gear.setAttribute('aria-controls',settingsArea.id);gear.setAttribute('aria-expanded','false');
    head.append(title,collapse,gear);statusLine=el('p','Calculated returns on supported expanded markets. External win probabilities and value matching are not yet verified.','tbma-notice');statusLine.setAttribute('role','status');
    const health=el('div');health.setAttribute('data-tbma-health','');
    root.append(head,content,settingsArea);content.append(statusLine,health);document.body.prepend(root);
    content.append(el('p','This verification build supplies real API readers, an independent calculator, a paper journal, and a DOM sample collector. Supported expanded Torn markets show calculated returns. Guided reference identity matching supports football, American Football and basketball. Other sports have catalog diagnostics. Settlement-based recommendations and real-bet accounting remain unavailable.'));
    buildEventComparison(content);buildReferencePanel(content);buildEvidence(content);buildProviderExplorer(content);buildCalculator(content);await buildSettings();renderHealth();
    wdJoin(()=>isBookie()?deckPanel(settingsArea):null,()=>sessionKeys.get('toa')?'configured':'external');
    log('mounted',{version:VERSION,mode:'verification',automaticTornIntegration:"observed-layouts-only"});
}
async function start() {
    const saved=await Storage.read('settings',{});
    for(const k of Object.keys(DEFAULTS))if(typeof saved[k]===typeof DEFAULTS[k])settings[k]=saved[k];
    // Discard corrupted/untrusted setting ranges; imports validate separately.
    for(const k of Object.keys(DEFAULTS))if(typeof DEFAULTS[k]==='number' && (!Number.isFinite(settings[k]) || settings[k]<0 || settings[k]>1e9))settings[k]=DEFAULTS[k];
    settings.maxAge=Math.min(3600,Math.max(30,settings.maxAge));settings.minEdge=Math.min(1,settings.minEdge);settings.minSources=Math.min(20,Math.max(1,Math.round(settings.minSources)));
    for(const p of ['toa','papi','poly'])settings[p+'Budget']=Math.min(PROVIDERS[p].limit,Math.floor(settings[p+'Budget']));
    const stored=await Storage.read('journal',[]);if(Array.isArray(stored))for(const r of stored.slice(0,1000)){try{journal.push(validateJournalRow(r));}catch(_){log('journal','Skipped malformed saved record','WARN');}}
    await mount();startTorn();
    const navigate=()=>{clearTorn();routeGeneration++;cancelPick?.();clearTimeout(freshnessTimer);currentReference=null;if(sourceArea)sourceArea.replaceChildren(el('p','Route changed. Select and refresh the relevant external event.'));if(!isBookie()){root?.remove();return;}void mount().then(startTorn).catch(showError);};
    window.addEventListener('hashchange',navigate,{signal:listeners.signal});window.addEventListener('popstate',navigate,{signal:listeners.signal});
    document.addEventListener('visibilitychange',()=>{if(document.hidden){routeGeneration++;clearTimeout(freshnessTimer);currentReference=null;if(sourceArea)sourceArea.replaceChildren(el('p','Page hidden; refresh references after returning.'));}},{signal:listeners.signal});
    // Observe direct body children only, to reattach our own panel after a layout replacement.
    lifeObserver=new MutationObserver(()=>{if(isBookie() && root && !root.isConnected)document.body.prepend(root);});
    lifeObserver.observe(document.body,{childList:true});
    window.addEventListener('pagehide',()=>{clearTorn();routeGeneration++;cancelPick?.();clearTimeout(freshnessTimer);lifeObserver?.disconnect();},{signal:listeners.signal});
    window.addEventListener('pageshow',()=>{if(isBookie()){lifeObserver?.observe(document.body,{childList:true});startTorn();}},{signal:listeners.signal});
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',()=>void start().catch(showError),{once:true});
else void start().catch(showError);

})(typeof GM_info !== "undefined" ? GM_info : null);
