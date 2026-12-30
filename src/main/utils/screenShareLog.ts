/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { appendFile, mkdir, rename, stat } from "fs/promises";
import { join } from "path";

export type ScreenShareLogSource = "main" | "renderer";

export interface ScreenShareLoggerOptions {
    dir: string;
    maxBytes?: number;
    now?: () => number;
    pid?: number;
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_EVENT_LENGTH = 64;
const MAX_KEY_LENGTH = 128;
const MAX_STRING_LENGTH = 1024;
const MAX_DEPTH = 6;
const MAX_DATA_COST = 8 * 1024;
const DATA_URL_RE = /\bdata:[^\s,]*,\S*/gi;

function sanitizeData(data: unknown): Record<string, unknown> | undefined {
    if (data === undefined || data === null) return;

    const ancestors = new Set<object>();
    let remaining = MAX_DATA_COST;
    let truncated = false;

    const sanitizeString = (value: string) => {
        const kept = value.slice(0, Math.min(MAX_STRING_LENGTH, Math.max(remaining, 0)));
        remaining -= kept.length;
        const text = kept.replace(DATA_URL_RE, "[data URL]");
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
    now = Date.now,
    pid = process.pid
}: ScreenShareLoggerOptions) {
    const file = join(dir, "screenshare.jsonl");
    const backup = join(dir, "screenshare.1.jsonl");
    let queue = Promise.resolve();

    async function append(line: string) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const size = await stat(file).then(
            s => s.size,
            () => 0
        );
        if (size >= maxBytes) await rename(file, backup);
        await appendFile(file, line, { mode: 0o600 });
    }

    return {
        log(event: string, data?: Record<string, unknown>, source: ScreenShareLogSource = "main") {
            const name = typeof event === "string" ? event.trim().slice(0, MAX_EVENT_LENGTH) : "";
            if (!name) return;

            const record = { ts: new Date(now()).toISOString(), pid, source, event: name, data: sanitizeData(data) };
            const line = JSON.stringify(record) + "\n";
            queue = queue.then(() => append(line)).catch(() => {});
        },
        flush: () => queue
    };
}
