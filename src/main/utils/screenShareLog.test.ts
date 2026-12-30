/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createRateLimiter, createScreenShareLogger } from "./screenShareLog";

describe("createScreenShareLogger", () => {
    let root: string;
    let dir: string;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "screenshare-log-"));
        dir = join(root, "profile", "logs");
    });
    afterEach(() => rm(root, { recursive: true, force: true }));

    const read = async (file = "screenshare.jsonl") =>
        (await readFile(join(dir, file), "utf8"))
            .trimEnd()
            .split("\n")
            .map(line => JSON.parse(line));

    async function logged(data: unknown) {
        const logger = createScreenShareLogger({ dir });
        logger.log("event", data as Record<string, unknown>);
        await logger.flush();
        return (await read()).at(-1).data;
    }

    it("writes one private JSON record per line", async () => {
        const logger = createScreenShareLogger({ dir, now: () => 0, pid: 7 });
        logger.log("app-start", { version: "1" });
        logger.log("encoder-change", undefined, "renderer");
        await logger.flush();

        expect(await read()).toEqual([
            { ts: "1970-01-01T00:00:00.000Z", pid: 7, source: "main", event: "app-start", data: { version: "1" } },
            { ts: "1970-01-01T00:00:00.000Z", pid: 7, source: "renderer", event: "encoder-change" }
        ]);
        if (process.platform !== "win32") {
            expect((await stat(dir)).mode & 0o777).toBe(0o700);
            expect((await stat(join(dir, "screenshare.jsonl"))).mode & 0o777).toBe(0o600);
        }
    });

    it("keeps concurrent records whole and in order", async () => {
        const logger = createScreenShareLogger({ dir });
        for (let i = 0; i < 200; i++) logger.log("tick", { i });
        await logger.flush();

        expect((await read()).map(r => r.data.i)).toEqual(Array.from({ length: 200 }, (_, i) => i));
    });

    it("rotates once the file reaches maxBytes and overwrites the old backup", async () => {
        const logger = createScreenShareLogger({ dir, maxBytes: 1 });
        for (const i of [1, 2, 3]) logger.log("tick", { i });
        await logger.flush();

        expect((await read()).map(r => r.data.i)).toEqual([3]);
        expect((await read("screenshare.1.jsonl")).map(r => r.data.i)).toEqual([2]);
        expect(await readdir(dir)).toHaveLength(2);
    });

    it("appends below maxBytes across restarts", async () => {
        for (const i of [1, 2]) {
            const logger = createScreenShareLogger({ dir });
            logger.log("tick", { i });
            await logger.flush();
        }
        expect(await read()).toHaveLength(2);
    });

    it("ignores invalid events and bounds long names", async () => {
        const logger = createScreenShareLogger({ dir });
        for (const event of ["", "  ", 5, null, undefined, {}]) logger.log(event as string);
        logger.log("x".repeat(5000));
        await logger.flush();

        expect((await read()).map(r => r.event)).toEqual(["x".repeat(64)]);
    });

    it("truncates long strings and removes data URLs and binary", async () => {
        const data = await logged({
            long: "a".repeat(5000),
            url: "data:image/png;base64,AAAA",
            nested: { text: "thumb data:image/png;base64,BBBB end" },
            bytes: new Uint8Array(4096)
        });

        expect(data.long).toBe("a".repeat(1024) + "… [5000 chars]");
        expect(data.url).toBe("[data URL]");
        expect(data.nested.text).toBe("thumb [data URL] end");
        expect(data.bytes).toBe("[binary, 4096 bytes]");
    });

    it("bounds the size of the whole record", async () => {
        const data = await logged(Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [i, "b".repeat(1000)])));

        expect(data.truncated).toBe(true);
        expect((await stat(join(dir, "screenshare.jsonl"))).size).toBeLessThan(16 * 1024);
    });

    it("survives values JSON cannot represent", async () => {
        const circular: Record<string, unknown> = { big: 10n, nan: NaN, fn: () => 1, error: new TypeError("bad") };
        circular.self = circular;
        Object.defineProperty(circular, "getter", {
            enumerable: true,
            get() {
                throw new Error("no");
            }
        });

        expect(await logged(circular)).toEqual({
            big: "10",
            nan: "NaN",
            error: "TypeError: bad",
            self: "[circular]",
            getter: "[unserializable]"
        });
        expect(await logged("text")).toEqual({ value: "text" });
        expect(await logged([1, 2])).toEqual({ value: [1, 2] });
    });

    it("swallows I/O errors and keeps logging once the directory works", async () => {
        const blocker = join(root, "profile");
        await writeFile(blocker, "a file where the directory should be");
        const logger = createScreenShareLogger({ dir });
        logger.log("lost");
        await expect(logger.flush()).resolves.toBeUndefined();

        await rm(blocker);
        logger.log("kept");
        await logger.flush();
        expect((await read()).map(r => r.event)).toEqual(["kept"]);
    });

    it("keeps only known events, keys and plain values from the renderer", async () => {
        const logger = createScreenShareLogger({ dir });
        logger.log("app-start", { width: 1 }, "renderer");
        logger.log("message-sent", { width: 1 }, "renderer");
        logger.log(
            "share-start",
            {
                width: 1920,
                contentHint: "",
                hardwareEncoding: true,
                error: null,
                size: [1, "2", false],
                message: "private",
                __proto__: { height: 1 },
                codec: { nested: "private" },
                reason: ["ok", { nested: "private" }],
                encoder: Array.from({ length: 1000 }, () => 1)
            },
            "renderer"
        );
        logger.log("share-end", { message: "private" }, "renderer");
        logger.log("share-error", "private" as unknown as Record<string, unknown>, "renderer");
        await logger.flush();

        expect((await read()).map(({ event, data }) => [event, data])).toEqual([
            [
                "share-start",
                { width: 1920, contentHint: "", hardwareEncoding: true, error: null, size: [1, "2", false] }
            ],
            ["share-end", undefined],
            ["share-error", undefined]
        ]);
    });

    it.each([
        ["Bearer abc.SECRET-1 failed", "Bearer [redacted] failed"],
        ["token: Bearer SECRET", "token: [redacted] [redacted]"],
        ["Authorization: Basic SECRET==\nnext line", "Authorization: [redacted]\nnext line"],
        ['Cookie: a="SECRET"; b=SECRET', "Cookie: [redacted]"],
        ['{"token":"SEC \\" RET","code":4}', '{"token":[redacted],"code":4}'],
        ["GET /x?access_token=SECRET&v=9", "GET /x?access_token=[redacted]&v=9"],
        ["password = 'SEC RET', retry", "password = [redacted], retry"],
        ["bad eyJhbGciOiJIUzI1NiJ9.eyJTRUNSRVQi.SECRET_sig end", "bad [redacted] end"],
        [`sent ${"A".repeat(26)}.Gabcde.${"SECRET-".repeat(5)} end`, "sent [redacted] end"],
        ["see data:text/plain,SECRET end", "see [data URL] end"],
        ["NotReadableError: Could not start video source", "NotReadableError: Could not start video source"]
    ])("redacts secrets in %j", async (error, expected) => {
        expect((await logged({ error })).error).toBe(expected);
    });

    it.each([
        ["lines", { maxPendingLines: 3 }],
        ["bytes", { maxPendingBytes: 300 }]
    ])("drops records while too many %s are pending, then logs how many", async (_name, limits) => {
        const logger = createScreenShareLogger({ dir, now: () => 0, pid: 7, ...limits });
        for (let i = 0; i < 1000; i++) logger.log("tick", { i });
        await logger.flush();

        const records = await read();
        const ticks = records.filter(r => r.event === "tick");
        expect(ticks.map(r => r.data.i)).toEqual([0, 1, 2]);
        expect(records.slice(3)).toMatchObject([{ event: "log-dropped", data: { count: 997 } }]);

        logger.log("tick", { i: 1000 });
        await logger.flush();
        expect((await read()).slice(4)).toMatchObject([{ event: "tick", data: { i: 1000 } }]);
    });

    it.skipIf(process.platform === "win32")("tightens permissions on an existing directory and files", async () => {
        const files = ["screenshare.jsonl", "screenshare.1.jsonl"].map(name => join(dir, name));
        await mkdir(dir, { recursive: true });
        await chmod(dir, 0o755);
        for (const file of files) {
            await writeFile(file, "{}\n");
            await chmod(file, 0o644);
        }

        await logged({});
        expect((await stat(dir)).mode & 0o777).toBe(0o700);
        for (const file of files) expect((await stat(file)).mode & 0o777).toBe(0o600);
    });
});

describe("createRateLimiter", () => {
    it("allows a burst, then only as many calls as fit in the window", () => {
        let time = 0;
        const allow = createRateLimiter(60, 10_000, () => time);
        const accepted = (calls: number) => Array.from({ length: calls }, () => allow()).filter(Boolean).length;

        expect(accepted(30)).toBe(30);
        time = 5000;
        expect(accepted(100)).toBe(30);
        time = 9999;
        expect(accepted(100)).toBe(0);
        time = 10_000;
        expect(accepted(100)).toBe(30);
        time = 60_000;
        expect(accepted(100)).toBe(60);
    });
});
