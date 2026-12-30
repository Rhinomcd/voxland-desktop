/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import Module from "module";

import { IpcEvents } from "shared/IpcEvents";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { handlers, log, getProcesses } = vi.hoisted(() => ({
    handlers: new Map<string, (...args: unknown[]) => Promise<void> | void>(),
    log: vi.fn(),
    getProcesses: vi.fn()
}));

vi.mock("electron", () => ({ app: { getAppMetrics: () => [] } }));
vi.mock("shared/paths", () => ({ STATIC_DIR: "/static" }));
vi.mock("child_process", () => ({
    execFile: (_file: string, _args: string[], _options: object, done: (error: Error) => void) =>
        done(new Error("no pw-dump"))
}));
vi.mock("./captureTarget", () => ({ getHyprlandWindows: async () => [], getProcesses, withDescendants: () => [] }));
vi.mock("./screenShareLogger", () => ({ screenShareLog: { log } }));
vi.mock("./settings", () => ({ Settings: { store: {} } }));
vi.mock("./utils/ipcWrappers", () => ({
    handle: (event: string, handler: () => void) => handlers.set(event, handler)
}));

class PatchBay {
    static hasPipeWire = () => true;
    list = () => [];
    link = () => true;
    unlink = () => true;
}

describe("virtual mic log", () => {
    const sender = { once() {}, off() {} };
    const start = (kind: string) => handlers.get(IpcEvents.VIRT_MIC_START)!({ sender }, { kind });
    const stop = () => handlers.get(IpcEvents.VIRT_MIC_STOP)!();
    const logged = () => log.mock.calls.filter(([event]) => event !== "virtmic-error");

    beforeAll(async () => {
        vi.useFakeTimers();
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(Module.prototype, "require").mockReturnValue({ PatchBay });
        await import("./venmic");
    });
    afterAll(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });
    beforeEach(() => log.mockClear());

    it("records a start followed by its stop", async () => {
        getProcesses.mockResolvedValue(new Map());
        await start("none");
        stop();

        expect(logged()).toEqual([
            ["virtmic-start", { kind: "none", lookupSucceeded: false }],
            ["virtmic-stop", { kind: "none", reason: "requested" }]
        ]);
    });

    it("records no start after a stop that came while the lookup was running", async () => {
        const lookup = Promise.withResolvers<Map<number, unknown>>();
        getProcesses.mockReturnValue(lookup.promise);
        const starting = start("none");
        stop();
        lookup.resolve(new Map());
        await starting;

        expect(logged()).toEqual([["virtmic-stop", { kind: "none", reason: "requested" }]]);
        expect(vi.getTimerCount()).toBe(0);
    });
});
