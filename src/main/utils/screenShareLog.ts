/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { appendFile, chmod, mkdir, rename, stat } from "fs/promises";
import { join } from "path";

import { RENDERER_LOG_EVENTS, RENDERER_LOG_KEYS } from "shared/screenShareLog";

export type ScreenShareLogSource = "main" | "renderer";

export interface ScreenShareLoggerOptions {
    dir: string;
    maxBytes?: number;
    maxPendingLines?: number;
    maxPendingBytes?: number;
    now?: () => number;
    pid?: number;
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_PENDING_LINES = 256;
const DEFAULT_MAX_PENDING_BYTES = 256 * 1024;
const MAX_EVENT_LENGTH = 64;
const MAX_KEY_LENGTH = 128;
const MAX_STRING_LENGTH = 1024;
const MAX_DEPTH = 6;
const MAX_DATA_COST = 8 * 1024;
const MAX_RENDERER_ARRAY_LENGTH = 16;

const rendererEvents = new Set<unknown>(RENDERER_LOG_EVENTS);

// Order matters: a bearer token has to go before "token: Bearer x" is cut at the space
const REDACTIONS: [RegExp, string][] = [
    [/\bdata:[^\s,]*,\S*/gi, "[data URL]"],
    [/\b(bearer)\s+[^\s"',;]+/gi, "$1 [redacted]"],
    // JWTs, including ones cut short, and Discord tokens
    [/\beyJ[\w-]{8,}(?:\.[\w-]*)*/g, "[redacted]"],
    [/\b(?:mfa\.[\w-]{20,}|[\w-]{23,28}\.[\w-]{6,7}\.[\w-]{20,})/g, "[redacted]"],
    // These headers hold several parts with spaces and quotes, so the rest of the line goes
    [/((?:cookie|authorization)[\\"']*\s*[:=]\s*)[^\r\n]+/gi, "$1[redacted]"],
    [
        /((?:token|password|passwd|secret|api[-_]?key)s?[\\"']*\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\s&,;]+)/gi,
        "$1[redacted]"
    ]
];

function redact(text: string) {
    return REDACTIONS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}

const isPrimitive = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);

/** The renderer runs Discord's code, so only known keys with plain values are kept. */
function pickRendererData(data: unknown) {
    if (typeof data !== "object" || data === null) return;

    const entries = RENDERER_LOG_KEYS.filter(key => Object.hasOwn(data, key))
        .map(key => [key, (data as Record<string, unknown>)[key]] as const)
        .filter(([, value]) =>
            Array.isArray(value)
                ? value.length <= MAX_RENDERER_ARRAY_LENGTH && value.every(isPrimitive)
                : isPrimitive(value)
        );
    return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Returns a function that says whether another call fits in the last `windowMs`. */
export function createRateLimiter(limit: number, windowMs: number, now = () => performance.now()) {
    const accepted: number[] = [];
    return () => {
        const time = now();
        while (accepted.length && time - accepted[0] >= windowMs) accepted.shift();
        if (accepted.length >= limit) return false;
        accepted.push(time);
        return true;
    };
}

function sanitizeData(data: unknown): Record<string, unknown> | undefined {
    if (data === undefined || data === null) return;

    const ancestors = new Set<object>();
    let remaining = MAX_DATA_COST;
    let truncated = false;

    const sanitizeString = (value: string) => {
        const kept = value.slice(0, Math.min(MAX_STRING_LENGTH, Math.max(remaining, 0)));
        remaining -= kept.length;
        const text = redact(kept);
        return kept.length < value.length ? `${text}… [${value.length} chars]` : text;
    };

    const visitObject = (value: object): unknown => {
        if (value instanceof Error) return sanitizeString(String(value));
        if (value instanceof Date) return String(value);
        if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `[binary, ${value.byteLength} bytes]`;
        if (ancestors.has(value)) return "[circular]";
        if (ancestors.size >= MAX_DEPTH) return "[nested too deeply]";

        ancestors.add(value);
        const entries: [string, unknown][] = [];
        for (const key of Object.keys(value)) {
            if (remaining <= 0) {
                truncated = true;
                break;
            }
            const name = key.slice(0, MAX_KEY_LENGTH);
            remaining -= name.length + 8;
            entries.push([name, visit(() => (value as Record<string, unknown>)[key])]);
        }
        ancestors.delete(value);
        return Array.isArray(value) ? entries.map(([, entry]) => entry) : Object.fromEntries(entries);
    };

    const visit = (read: () => unknown): unknown => {
        try {
            const value = read();
            switch (typeof value) {
                case "string":
                    return sanitizeString(value);
                case "bigint":
                    return sanitizeString(String(value));
                case "number":
                    return Number.isFinite(value) ? value : String(value);
                case "object":
                    return value && visitObject(value);
                case "boolean":
                    return value;
            }
        } catch {
            return "[unserializable]";
        }
    };

    const isRecord = typeof data === "object" && !Array.isArray(data);
    const result = visit(() => (isRecord ? data : { value: data }));
    if (typeof result !== "object") return { value: result };
    return truncated ? { ...result, truncated } : { ...result };
}

export function createScreenShareLogger({
    dir,
    maxBytes = DEFAULT_MAX_BYTES,
    maxPendingLines = DEFAULT_MAX_PENDING_LINES,
    maxPendingBytes = DEFAULT_MAX_PENDING_BYTES,
    now = Date.now,
    pid = process.pid
}: ScreenShareLoggerOptions) {
    const file = join(dir, "screenshare.jsonl");
    const backup = join(dir, "screenshare.1.jsonl");
    let queue = Promise.resolve();
    let pendingLines = 0;
    let pendingBytes = 0;
    let dropped = 0;
    let hasRestrictedAccess = process.platform === "win32";

    // The modes passed when creating these don't change ones that already exist
    async function restrictAccess() {
        if (hasRestrictedAccess) return;
        hasRestrictedAccess = true;
        await Promise.allSettled([chmod(dir, 0o700), chmod(file, 0o600), chmod(backup, 0o600)]);
    }

    async function append(line: string) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await restrictAccess();
        const size = await stat(file).then(
            s => s.size,
            () => 0
        );
        if (size >= maxBytes) await rename(file, backup);
        await appendFile(file, line, { mode: 0o600 });
    }

    const toLine = (event: string, data: Record<string, unknown> | undefined, source: ScreenShareLogSource) =>
        JSON.stringify({ ts: new Date(now()).toISOString(), pid, source, event, data }) + "\n";

    async function write(line: string, bytes: number) {
        await append(line).catch(() => {});
        pendingLines--;
        pendingBytes -= bytes;

        if (dropped && !pendingLines) {
            const summary = toLine("log-dropped", { count: dropped }, "main");
            dropped = 0;
            await append(summary).catch(() => {});
        }
    }

    return {
        log(event: string, data?: Record<string, unknown>, source: ScreenShareLogSource = "main") {
            const name = typeof event === "string" ? event.trim().slice(0, MAX_EVENT_LENGTH) : "";
            if (!name) return;

            const isFromRenderer = source === "renderer";
            if (isFromRenderer && !rendererEvents.has(event)) return;

            if (pendingLines >= maxPendingLines) {
                dropped++;
                return;
            }
            const line = toLine(name, sanitizeData(isFromRenderer ? pickRendererData(data) : data), source);
            const bytes = Buffer.byteLength(line);
            if (pendingBytes + bytes > maxPendingBytes) {
                dropped++;
                return;
            }

            pendingLines++;
            pendingBytes += bytes;
            queue = queue.then(() => write(line, bytes));
        },
        flush: () => queue
    };
}
