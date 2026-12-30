/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { RENDERER_LOG_EVENTS, RENDERER_LOG_KEYS } from "shared/screenShareLog";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
    evaluateOutboundVideoSample,
    extractOutboundVideoSample,
    type OutboundVideoSample,
    startScreenShareEncoderWatch,
    type WatchEncoderDeps
} from "./screenShareEncoderWatch";

function sample(overrides: Partial<OutboundVideoSample> = {}): OutboundVideoSample {
    return {
        timestamp: 1000,
        framesEncoded: 30,
        bytesSent: 500_000,
        frameWidth: 1746,
        frameHeight: 1386,
        encoderImplementation: "VaapiVideoEncodeAccelerator",
        powerEfficientEncoder: true,
        qualityLimitationReason: "none",
        ...overrides
    };
}

describe("evaluateOutboundVideoSample", () => {
    it("returns null for healthy high-bitrate hardware encoding", () => {
        const prev = sample({ timestamp: 1000, framesEncoded: 60, bytesSent: 500_000 });
        const curr = sample({ timestamp: 4000, framesEncoded: 150, bytesSent: 1_700_000 });

        expect(evaluateOutboundVideoSample(prev, curr)).toBeNull();
    });

    it("detects silent OpenH264 CPU fallback", () => {
        const prev = sample({
            timestamp: 1000,
            framesEncoded: 60,
            bytesSent: 500_000,
            encoderImplementation: "OpenH264",
            powerEfficientEncoder: false
        });
        const curr = sample({
            timestamp: 4000,
            framesEncoded: 150,
            bytesSent: 1_400_000,
            encoderImplementation: "OpenH264",
            powerEfficientEncoder: false
        });

        expect(evaluateOutboundVideoSample(prev, curr)).toEqual({
            kind: "cpu-fallback",
            encoder: "OpenH264",
            bitrateKbps: 2400
        });
    });

    it("detects NVENC bitrate lock when qualityLimitationReason is none", () => {
        const prev = sample({ timestamp: 1000, framesEncoded: 60, bytesSent: 80_000 });
        const curr = sample({ timestamp: 4000, framesEncoded: 150, bytesSent: 170_000 });

        expect(evaluateOutboundVideoSample(prev, curr)).toEqual({
            kind: "bitrate-stall",
            encoder: "VaapiVideoEncodeAccelerator",
            bitrateKbps: 240,
            width: 1746,
            height: 1386
        });
    });

    it("does not flag low bitrate when Discord/WebRTC is genuinely bandwidth-limited", () => {
        const prev = sample({
            timestamp: 1000,
            framesEncoded: 60,
            bytesSent: 80_000,
            qualityLimitationReason: "bandwidth"
        });
        const curr = sample({
            timestamp: 4000,
            framesEncoded: 150,
            bytesSent: 170_000,
            qualityLimitationReason: "bandwidth"
        });

        expect(evaluateOutboundVideoSample(prev, curr)).toBeNull();
    });

    it("ignores idle streams when no viewers are watching (no frames encoded)", () => {
        const prev = sample({ timestamp: 1000, framesEncoded: 5, bytesSent: 10_000 });
        const curr = sample({ timestamp: 4000, framesEncoded: 5, bytesSent: 10_000 });

        expect(evaluateOutboundVideoSample(prev, curr)).toBeNull();
    });
});

describe("extractOutboundVideoSample", () => {
    it("prefers an active layer over an inactive one with more frames", () => {
        const layer = { type: "outbound-rtp", kind: "video", bytesSent: 1 };
        const stats = new Map([
            ["old", { ...layer, active: false, framesEncoded: 9000 }],
            ["low", { ...layer, active: true, framesEncoded: 10 }],
            ["high", { ...layer, active: true, framesEncoded: 20 }]
        ]) as unknown as RTCStatsReport;

        expect(extractOutboundVideoSample(stats)?.framesEncoded).toBe(20);
    });
});

describe("startScreenShareEncoderWatch", () => {
    afterEach(() => vi.useRealTimers());

    function watch(encoderAt: (ms: number) => string, framesAt = (ms: number) => Math.round(ms * 0.03)) {
        vi.useFakeTimers({ now: 0 });
        const track = Object.assign(new EventTarget(), { readyState: "live" }) as unknown as MediaStreamTrack;
        const onFinding = vi.fn<WatchEncoderDeps["onFinding"]>();
        const getStats = async () => {
            const now = Date.now();
            const framesEncoded = framesAt(now);
            const encoderImplementation = encoderAt(now);
            const report = {
                type: "outbound-rtp",
                kind: "video",
                ...sample({
                    timestamp: now,
                    framesEncoded,
                    bytesSent: framesEncoded * 20_000,
                    encoderImplementation,
                    powerEfficientEncoder: encoderImplementation !== "OpenH264"
                })
            };
            return new Map([["video", report]]);
        };
        const pc = { connectionState: "connected", getStats } as unknown as RTCPeerConnection;
        const stop = startScreenShareEncoderWatch(track, { getPeerConnection: () => pc, onFinding });
        return { onFinding, stop };
    }

    it("reports a fallback that happens long after a healthy start", async () => {
        const { onFinding } = watch(ms => (ms < 600_000 ? "VaapiVideoEncodeAccelerator" : "OpenH264"));

        await vi.advanceTimersByTimeAsync(590_000);
        expect(onFinding).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(600_000);
        expect(onFinding).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "cpu-fallback" }));
    });

    it("keeps watching a share that starts with a still picture", async () => {
        const { onFinding } = watch(
            ms => (ms < 600_000 ? "VaapiVideoEncodeAccelerator" : "OpenH264"),
            ms => Math.round(ms < 60_000 ? ms * 0.001 : ms * 0.03)
        );

        await vi.advanceTimersByTimeAsync(700_000);
        expect(onFinding).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "cpu-fallback" }));
    });

    it("ignores a moment on the software encoder", async () => {
        const { onFinding } = watch(ms => (ms > 98_000 && ms < 100_000 ? "OpenH264" : "VaapiVideoEncodeAccelerator"));

        await vi.advanceTimersByTimeAsync(300_000);
        expect(onFinding).not.toHaveBeenCalled();
    });

    it("stops when asked", async () => {
        const { onFinding, stop } = watch(() => "OpenH264");
        stop();

        await vi.advanceTimersByTimeAsync(60_000);
        expect(onFinding).not.toHaveBeenCalled();
    });
});

describe("degradation events", () => {
    beforeEach(() => vi.useFakeTimers({ now: 0 }));
    afterEach(() => vi.useRealTimers());

    const HOUR = 3_600_000;

    /** Counters that grow with time; tests change the rates and gauges mid-share. */
    function share(deps: Partial<WatchEncoderDeps> = {}) {
        const rates = { frames: 30, sourceFrames: 30, bytes: 500_000, encodeMs: 5, pli: 0, fir: 0 };
        const totals = { frames: 0, sourceFrames: 0, bytes: 0, encodeTime: 0, pli: 0, fir: 0 };
        const video: Record<string, unknown> = {
            frameWidth: 1920,
            frameHeight: 1080,
            encoderImplementation: "VaapiVideoEncodeAccelerator",
            powerEfficientEncoder: true,
            qualityLimitationReason: "none",
            qualityLimitationResolutionChanges: 0
        };
        const codec = { mimeType: "video/H264", sdpFmtpLine: "profile-level-id=640034" };
        const remote: Record<string, unknown> = { fractionLost: 0, packetsLost: 0, roundTripTime: 0.02, jitter: 0.001 };
        const source: Record<string, unknown> = {};
        /** Reports besides those of the shared track. */
        const extraStats: [string, unknown][] = [];
        const encoding = { active: true, scaleResolutionDownBy: 1, maxBitrate: 9_000_000, maxFramerate: 60 };

        let last = 0;
        const advance = () => {
            const seconds = (Date.now() - last) / 1000;
            last = Date.now();
            totals.frames += rates.frames * seconds;
            totals.sourceFrames += rates.sourceFrames * seconds;
            totals.bytes += rates.bytes * seconds;
            totals.encodeTime += (rates.frames * seconds * rates.encodeMs) / 1000;
            totals.pli += rates.pli * seconds;
            totals.fir += rates.fir * seconds;
        };

        const track = Object.assign(new EventTarget(), {
            id: "shared",
            kind: "video",
            readyState: "live",
            muted: false
        });
        const createPc = () =>
            Object.assign(new EventTarget(), {
                connectionState: "connected",
                iceConnectionState: "connected",
                getSenders: () => [
                    { track, getParameters: () => ({ degradationPreference: "balanced", encodings: [encoding] }) }
                ],
                getStats: async () => {
                    advance();
                    return new Map<string, unknown>([
                        ...extraStats,
                        [
                            "out",
                            {
                                type: "outbound-rtp",
                                kind: "video",
                                ssrc: 1,
                                codecId: "codec",
                                mediaSourceId: "source",
                                remoteId: "remote",
                                timestamp: Date.now(),
                                framesEncoded: Math.round(totals.frames),
                                bytesSent: totals.bytes,
                                totalEncodeTime: totals.encodeTime,
                                pliCount: Math.round(totals.pli),
                                firCount: Math.round(totals.fir),
                                ...video
                            }
                        ],
                        ["codec", { type: "codec", ...codec }],
                        [
                            "source",
                            {
                                type: "media-source",
                                kind: "video",
                                width: 2560,
                                height: 1440,
                                frames: Math.round(totals.sourceFrames),
                                ...source
                            }
                        ],
                        ["remote", { type: "remote-inbound-rtp", kind: "video", ...remote }],
                        ["stale", { type: "candidate-pair", state: "succeeded", availableOutgoingBitrate: 1 }],
                        [
                            "pair",
                            {
                                type: "candidate-pair",
                                state: "succeeded",
                                nominated: true,
                                availableOutgoingBitrate: 12_000_000
                            }
                        ]
                    ]);
                }
            });

        const connection = { pc: createPc() };
        const events: { event: string; data: Record<string, unknown> }[] = [];
        const onFinding = vi.fn<WatchEncoderDeps["onFinding"]>();
        const onStop = vi.fn();
        const stop = startScreenShareEncoderWatch(track as unknown as MediaStreamTrack, {
            getPeerConnection: () => connection.pc as unknown as RTCPeerConnection,
            onFinding,
            onEvent: (event, data) => {
                expect(RENDERER_LOG_EVENTS).toContain(event);
                expect(RENDERER_LOG_KEYS).toEqual(expect.arrayContaining(Object.keys(data)));
                events.push({ event, data });
            },
            onStop,
            ...deps
        });

        const run = async (ms: number) => {
            events.length = 0;
            await vi.advanceTimersByTimeAsync(ms);
            return events.map(e => e.event);
        };
        /** Changes what the stats report from now on, not for the time since the last poll. */
        const change = (apply: () => void) => {
            advance();
            apply();
        };
        return {
            rates,
            video,
            codec,
            remote,
            source,
            extraStats,
            encoding,
            track,
            connection,
            createPc,
            events,
            onFinding,
            onStop,
            stop,
            run,
            change
        };
    }

    it("logs one full baseline and then nothing while healthy", async () => {
        const s = share();

        expect(await s.run(HOUR)).toEqual(["stats-baseline"]);
        expect(s.events[0].data).toMatchObject({
            encoder: "VaapiVideoEncodeAccelerator",
            codec: "video/H264 profile-level-id=640034",
            width: 1920,
            height: 1080,
            sourceWidth: 2560,
            sourceHeight: 1440,
            bitrateKbps: 4000,
            encodeMs: 5,
            qualityLimitationReason: "none",
            availableOutgoingBitrate: 12_000_000,
            degradationPreference: "balanced",
            maxBitrate: 9_000_000,
            rttMs: 20
        });
    });

    it("logs a single-sample software fallback and its recovery without a toast", async () => {
        const s = share();
        await s.run(60_000);

        Object.assign(s.video, { encoderImplementation: "OpenH264", powerEfficientEncoder: false });
        while (!(await s.run(1000)).length);
        expect(s.events).toMatchObject([
            { event: "encoder-change", data: { encoder: "OpenH264", previousEncoder: "VaapiVideoEncodeAccelerator" } }
        ]);

        Object.assign(s.video, { encoderImplementation: "VaapiVideoEncodeAccelerator", powerEfficientEncoder: true });
        expect(await s.run(60_000)).toEqual(["encoder-change"]);
        expect(s.onFinding).not.toHaveBeenCalled();
    });

    it("keeps logging after the CPU fallback toast, which fires once", async () => {
        const s = share();
        await s.run(60_000);

        Object.assign(s.video, { encoderImplementation: "OpenH264", powerEfficientEncoder: false });
        expect(await s.run(HOUR)).toEqual(["encoder-change", "watchdog-finding"]);
        expect(s.onFinding).toHaveBeenCalledOnce();

        s.codec.mimeType = "video/VP8";
        expect(await s.run(60_000)).toEqual(["encoder-change"]);
        expect(s.onFinding).toHaveBeenCalledOnce();
    });

    it("logs quality limitation and resolution changes", async () => {
        const s = share();
        await s.run(60_000);

        Object.assign(s.video, { qualityLimitationReason: "bandwidth", frameWidth: 1280, frameHeight: 720 });
        expect(await s.run(60_000)).toEqual(["quality-limitation-change", "resolution-change"]);
        expect(s.events[0].data).toMatchObject({ previousReason: "none", qualityLimitationReason: "bandwidth" });
        expect(s.events[1].data).toMatchObject({
            previousWidth: 1920,
            previousHeight: 1080,
            width: 1280,
            height: 720,
            sourceWidth: 2560,
            scaleResolutionDownBy: 1
        });

        s.video.qualityLimitationReason = "none";
        expect(await s.run(60_000)).toEqual(["quality-limitation-change"]);
    });

    it("logs an encode latency spike once, and recovery only under the lower threshold", async () => {
        const s = share();
        await s.run(60_000);

        s.change(() => (s.rates.encodeMs = 45));
        expect(await s.run(60_000)).toEqual(["encode-latency-spike"]);
        s.change(() => (s.rates.encodeMs = 25));
        expect(await s.run(60_000)).toEqual([]);
        s.change(() => (s.rates.encodeMs = 8));
        expect(await s.run(60_000)).toEqual(["encode-latency-recovered"]);
        expect(s.events[0].data.durationMs).toBeGreaterThan(100_000);
    });

    it("logs a bitrate drop mid-share, even when bandwidth-limited, without a toast", async () => {
        const s = share();
        await s.run(60_000);

        s.video.qualityLimitationReason = "bandwidth";
        s.change(() => (s.rates.bytes = 30_000));
        expect(await s.run(60_000)).toEqual(["quality-limitation-change", "bitrate-degraded"]);
        s.change(() => (s.rates.bytes = 65_000));
        expect(await s.run(60_000)).toEqual([]);
        s.change(() => (s.rates.bytes = 500_000));
        expect(await s.run(60_000)).toEqual(["bitrate-recovered"]);
        expect(s.onFinding).not.toHaveBeenCalled();
    });

    it("logs a startup bitrate stall along with its finding", async () => {
        const s = share();
        s.rates.bytes = 30_000;

        expect(await s.run(60_000)).toEqual(["stats-baseline", "bitrate-degraded", "watchdog-finding"]);
        expect(s.onFinding).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "bitrate-stall" }));
    });

    it("tells an encoder stall from a still or stalled capture, and logs each once", async () => {
        const s = share();
        await s.run(60_000);

        s.change(() => (s.rates.frames = 0));
        expect(await s.run(HOUR)).toEqual(["frame-stall"]);
        expect(s.events[0].data.stallKind).toBe("encoder");
        s.change(() => (s.rates.frames = 30));
        expect(await s.run(60_000)).toEqual(["frame-stall-recovered"]);

        s.change(() => Object.assign(s.rates, { frames: 0, sourceFrames: 0 }));
        expect(await s.run(HOUR)).toEqual(["frame-stall"]);
        expect(s.events[0].data.stallKind).toBe("capture-or-static");
        s.change(() => Object.assign(s.rates, { frames: 30, sourceFrames: 30 }));
        expect(await s.run(60_000)).toEqual(["frame-stall-recovered"]);
    });

    it("does not blame the encoder when Discord pauses sending", async () => {
        const s = share();
        await s.run(60_000);

        s.encoding.active = false;
        s.change(() => (s.rates.frames = 0));
        await s.run(60_000);
        expect(s.events).toMatchObject([{ event: "frame-stall", data: { stallKind: "paused" } }]);
    });

    it("ignores missing frames while the track is muted", async () => {
        const s = share();
        await s.run(60_000);

        s.track.muted = true;
        s.change(() => Object.assign(s.rates, { frames: 0, sourceFrames: 0 }));
        expect(await s.run(60_000)).toEqual([]);
    });

    it.each([
        ["packet loss", (s: ReturnType<typeof share>, bad: boolean) => (s.remote.fractionLost = bad ? 0.1 : 0)],
        ["PLI storms", (s: ReturnType<typeof share>, bad: boolean) => (s.rates.pli = bad ? 2 : 0)],
        ["FIR storms", (s: ReturnType<typeof share>, bad: boolean) => (s.rates.fir = bad ? 2 : 0)]
    ])("logs %s at most every 15 seconds, then recovery", async (_name, setBad) => {
        const s = share();
        await s.run(60_000);

        s.change(() => setBad(s, true));
        const ongoing = await s.run(60_000);
        expect(new Set(ongoing)).toEqual(new Set(["packet-loss-or-pli"]));
        expect(ongoing.length).toBeGreaterThanOrEqual(3);
        expect(ongoing.length).toBeLessThanOrEqual(4);

        s.change(() => setBad(s, false));
        expect((await s.run(60_000)).at(-1)).toBe("packet-loss-or-pli-recovered");
        expect(await s.run(HOUR)).toEqual([]);
    });

    it("logs connection state changes as they happen, between polls", async () => {
        const s = share();
        await s.run(60_000);
        s.events.length = 0;

        const { pc } = s.connection;
        pc.iceConnectionState = "disconnected";
        pc.dispatchEvent(new Event("iceconnectionstatechange"));
        pc.connectionState = "failed";
        pc.dispatchEvent(new Event("connectionstatechange"));

        expect(s.events).toMatchObject([
            {
                event: "pc-state-change",
                data: { iceConnectionState: "disconnected", previousIceConnectionState: "connected" }
            },
            { event: "pc-state-change", data: { connectionState: "failed", previousConnectionState: "connected" } }
        ]);
    });

    it("follows the share to a new connection and stops listening to the old one", async () => {
        const s = share();
        await s.run(60_000);

        const old = s.connection.pc;
        s.connection.pc = s.createPc();
        s.connection.pc.connectionState = "connecting";
        expect(await s.run(60_000)).toEqual(["pc-state-change"]);

        s.events.length = 0;
        old.connectionState = "closed";
        old.dispatchEvent(new Event("connectionstatechange"));
        expect(s.events).toEqual([]);
    });

    const software = { encoderImplementation: "OpenH264", powerEfficientEncoder: false };
    const hardware = { encoderImplementation: "VaapiVideoEncodeAccelerator", powerEfficientEncoder: true };

    const replacements: [string, (s: ReturnType<typeof share>) => void][] = [
        ["connection", s => (s.connection.pc = s.createPc())],
        ["SSRC", s => (s.video.ssrc = 2)]
    ];

    it.each(replacements)("does not carry incidents over to a healthy stream on a new %s", async (_name, replace) => {
        const s = share();
        await s.run(60_000);

        s.change(() => {
            Object.assign(s.rates, { bytes: 30_000, encodeMs: 45 });
            s.remote.fractionLost = 0.1;
        });
        expect(await s.run(12_000)).toEqual(
            expect.arrayContaining(["encode-latency-spike", "bitrate-degraded", "packet-loss-or-pli"])
        );
        s.change(() => (s.rates.frames = 0));
        expect(await s.run(12_000)).toContain("frame-stall");

        s.change(() => {
            Object.assign(s.rates, { frames: 30, bytes: 500_000, encodeMs: 5 });
            s.remote.fractionLost = 0;
            replace(s);
        });
        expect(await s.run(HOUR)).toEqual([]);
    });

    it.each(replacements)("logs a stall again when the stream on a new %s stalls too", async (_name, replace) => {
        const s = share();
        await s.run(60_000);

        s.change(() => (s.rates.frames = 0));
        expect(await s.run(60_000)).toEqual(["frame-stall"]);

        s.change(() => replace(s));
        expect(await s.run(60_000)).toEqual(["frame-stall"]);
        expect(s.events[0].data.stallKind).toBe("encoder");

        s.change(() => (s.rates.frames = 30));
        expect(await s.run(60_000)).toEqual(["frame-stall-recovered"]);
        expect(s.events[0].data.durationMs).toBeLessThan(70_000);
    });

    it.each(replacements)("does not add up software samples from before and after a new %s", async (_name, replace) => {
        const s = share();
        await s.run(60_000);

        Object.assign(s.video, software);
        while (!(await s.run(1000)).length);
        replace(s);
        // One poll to see the replacement, one software interval on it
        await s.run(6000);
        Object.assign(s.video, hardware);
        await s.run(60_000);
        expect(s.onFinding).not.toHaveBeenCalled();

        Object.assign(s.video, software);
        expect(await s.run(60_000)).toContain("watchdog-finding");
    });

    it("logs an encoder that never produces a frame, and its first frames", async () => {
        const s = share();
        s.rates.frames = 0;
        s.rates.bytes = 0;
        s.video.encoderImplementation = undefined;

        expect(await s.run(60_000)).toEqual(["frame-stall"]);
        expect(s.events[0].data).toMatchObject({ stallKind: "encoder", framesEncodedDelta: 0 });

        s.video.encoderImplementation = "VaapiVideoEncodeAccelerator";
        s.change(() => Object.assign(s.rates, { frames: 30, bytes: 500_000 }));
        expect(await s.run(60_000)).toEqual(["stats-baseline", "frame-stall-recovered"]);
        expect(s.onFinding).not.toHaveBeenCalled();
    });

    it("watches the shared track's stream, not another track's or a replaced layer's", async () => {
        const s = share();
        s.source.trackIdentifier = "shared";
        s.video.active = true;
        const other = { type: "outbound-rtp", kind: "video", bytesSent: 1e9, framesEncoded: 1e6, frameWidth: 640 };
        s.extraStats.push(
            ["camera-source", { type: "media-source", kind: "video", trackIdentifier: "camera" }],
            ["camera", { ...other, ssrc: 8, active: true, mediaSourceId: "camera-source" }],
            ["old", { ...other, ssrc: 9, active: false, mediaSourceId: "source" }]
        );

        expect(await s.run(60_000)).toEqual(["stats-baseline"]);
        expect(s.events[0].data).toMatchObject({ width: 1920, bitrateKbps: 4000 });
    });

    it("treats software encoding as normal when hardware encoding is off", async () => {
        const s = share({ expectHardwareEncoding: false });
        Object.assign(s.video, software);
        const getStats = vi.spyOn(s.connection.pc, "getStats");

        expect(await s.run(60_000)).toEqual(["stats-baseline"]);
        getStats.mockClear();
        expect(await s.run(60_000)).toEqual([]);
        expect(getStats).toHaveBeenCalledTimes(6);

        s.change(() => (s.rates.frames = 0));
        expect(await s.run(60_000)).toEqual(["frame-stall"]);
        expect(s.onFinding).not.toHaveBeenCalled();
    });

    it("counts a loss report once, however long it stays in the stats", async () => {
        const s = share();
        s.remote.timestamp = 1;
        await s.run(60_000);

        Object.assign(s.remote, { timestamp: 2, fractionLost: 0.1 });
        expect(await s.run(120_000)).toEqual(["packet-loss-or-pli", "packet-loss-or-pli-recovered"]);

        s.remote.timestamp = 3;
        expect(await s.run(10_000)).toEqual(["packet-loss-or-pli"]);
    });

    it("does not blame a webcam's packet loss on the share", async () => {
        const s = share();
        s.video.remoteId = undefined;
        s.extraStats.push(["webcam", { type: "remote-inbound-rtp", kind: "video", ssrc: 8, fractionLost: 0.2 }]);

        expect(await s.run(60_000)).toEqual(["stats-baseline"]);
        expect(s.events[0].data.fractionLost).toBeUndefined();
    });

    it.each([
        ["localId", { localId: "out" }],
        ["SSRC", { ssrc: 1 }]
    ])("finds the share's loss report by %s when remoteId is missing", async (_name, link) => {
        const s = share();
        Object.assign(s.video, { id: "out", remoteId: undefined });
        Object.assign(s.remote, { ...link, fractionLost: 0.1 });
        s.extraStats.push(["webcam", { type: "remote-inbound-rtp", kind: "video", ssrc: 8, fractionLost: 0 }]);

        expect(await s.run(12_000)).toContain("packet-loss-or-pli");
    });

    it("stays quiet for a still window at 1 fps, and still logs a later bitrate drop", async () => {
        const s = share();
        Object.assign(s.rates, { frames: 1, sourceFrames: 1, bytes: 1000 });
        const getStats = vi.spyOn(s.connection.pc, "getStats");

        expect(await s.run(HOUR)).toEqual(["stats-baseline"]);
        expect(s.events[0].data).toMatchObject({ width: 1920, bitrateKbps: 8 });
        getStats.mockClear();
        expect(await s.run(60_000)).toEqual([]);
        expect(getStats).toHaveBeenCalledTimes(6);

        s.change(() => Object.assign(s.rates, { frames: 30, sourceFrames: 30, bytes: 30_000 }));
        expect(await s.run(60_000)).toEqual(["bitrate-degraded"]);
    });

    it("logs a drop from 30 fps to 1 fps between slow polls", async () => {
        const s = share();
        await s.run(60_000);

        s.change(() => Object.assign(s.rates, { frames: 1, bytes: 1000 }));
        expect(await s.run(60_000)).toEqual(["frame-stall", "bitrate-degraded"]);
        expect(s.events[0].data.stallKind).toBe("encoder");
        expect(s.events[1].data.bitrateKbps).toBe(8);

        s.change(() => Object.assign(s.rates, { frames: 30, bytes: 500_000 }));
        expect(await s.run(60_000)).toEqual(["bitrate-recovered", "frame-stall-recovered"]);
    });

    it.each([
        [3, 3000],
        [4, 3000],
        [3, 10_000],
        [4, 10_000]
    ])("logs a 30 fps capture encoded at %i fps and 80 kbps when polled every %i ms", async (frames, intervalMs) => {
        const s = share({ steadyIntervalMs: intervalMs });
        await s.run(60_000);

        s.change(() => Object.assign(s.rates, { frames, bytes: 10_000 }));
        expect(await s.run(60_000)).toEqual(["bitrate-degraded", "frame-stall"]);
        expect(s.events[1].data).toMatchObject({ stallKind: "encoder", bitrateKbps: 80 });

        s.change(() => Object.assign(s.rates, { frames: 30, bytes: 500_000 }));
        expect(await s.run(60_000)).toEqual(["bitrate-recovered", "frame-stall-recovered"]);
    });

    it("does not blame the encoder for a pause or resume between slow polls", async () => {
        const s = share();
        await s.run(60_000);
        const getStats = vi.spyOn(s.connection.pc, "getStats");
        const runToPoll = async () => {
            getStats.mockClear();
            while (!getStats.mock.calls.length) await s.run(1000);
        };

        // Each switch leaves 1 s of frames in a 10 s interval
        await runToPoll();
        await s.run(1000);

        s.encoding.active = false;
        s.change(() => Object.assign(s.rates, { frames: 0, bytes: 0 }));
        expect(await s.run(20_000)).toEqual(["frame-stall"]);
        expect(s.events[0].data.stallKind).toBe("paused");
        await runToPoll();
        await s.run(9000);

        s.encoding.active = true;
        s.change(() => Object.assign(s.rates, { frames: 30, bytes: 300_000 }));
        expect(await s.run(60_000)).toEqual(["frame-stall-recovered"]);
    });

    it.each([
        ["its own source is identified", "shared"],
        ["its own source is missing", undefined]
    ])("does not take a webcam's frame rate for a still window's when %s", async (_name, trackIdentifier) => {
        const s = share();
        s.video.mediaSourceId = undefined;
        Object.assign(s.source, trackIdentifier ? { trackIdentifier } : { type: "unavailable" });
        Object.assign(s.rates, { frames: 1, sourceFrames: 1, bytes: 1000 });
        const webcam = { type: "media-source", kind: "video", trackIdentifier: "camera" };
        s.extraStats.push([
            "webcam",
            Object.defineProperty({ ...webcam }, "frames", { get: () => Math.round(Date.now() * 0.03) })
        ]);

        expect(await s.run(HOUR)).toEqual(["stats-baseline"]);
    });

    it("reports once when the share is over, including a track stopped without an ended event", async () => {
        const s = share();
        await s.run(60_000);

        s.track.readyState = "ended";
        await s.run(60_000);
        s.stop();
        expect(s.onStop).toHaveBeenCalledOnce();
    });
});
