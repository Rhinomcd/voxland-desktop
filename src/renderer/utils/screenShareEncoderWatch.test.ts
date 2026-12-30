/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
    evaluateOutboundVideoSample,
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
    function share() {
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
        const remote = { fractionLost: 0, packetsLost: 0, roundTripTime: 0.02, jitter: 0.001 };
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

        const track = Object.assign(new EventTarget(), { kind: "video", readyState: "live", muted: false });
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
                                frames: Math.round(totals.sourceFrames)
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
            onEvent: (event, data) => events.push({ event, data }),
            onStop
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

    it("reports once when the share is over, including a track stopped without an ended event", async () => {
        const s = share();
        await s.run(60_000);

        s.track.readyState = "ended";
        await s.run(60_000);
        s.stop();
        expect(s.onStop).toHaveBeenCalledOnce();
    });
});
