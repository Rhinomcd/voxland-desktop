/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { RendererLogData, RendererLogEvent } from "shared/screenShareLog";

export interface OutboundVideoSample {
    timestamp: number;
    framesEncoded: number;
    bytesSent: number;
    frameWidth?: number;
    frameHeight?: number;
    encoderImplementation?: string;
    powerEfficientEncoder?: boolean;
    qualityLimitationReason?: string;
}

export type EncoderWatchFinding =
    | {
          kind: "cpu-fallback";
          encoder: string;
          bitrateKbps: number;
      }
    | {
          kind: "bitrate-stall";
          encoder: string;
          bitrateKbps: number;
          width: number;
          height: number;
      };

const SOFTWARE_ENCODER_RE = /openh264|libvpx|libaom|software/i;
const MIN_FRAMES_DELTA = 15;
const MIN_DURATION_MS = 1500;
const BITRATE_STALL_KBPS = 400;
const MIN_WIDTH_FOR_BITRATE_STALL = 960;

export function evaluateOutboundVideoSample(
    prev: OutboundVideoSample,
    curr: OutboundVideoSample
): EncoderWatchFinding | null {
    const deltaMs = curr.timestamp - prev.timestamp;
    const deltaFrames = curr.framesEncoded - prev.framesEncoded;
    const deltaBytes = curr.bytesSent - prev.bytesSent;

    if (deltaMs < MIN_DURATION_MS || deltaFrames < MIN_FRAMES_DELTA || deltaBytes <= 0) {
        return null;
    }

    const bitrateKbps = Math.round((deltaBytes * 8) / deltaMs);
    const encoder = curr.encoderImplementation ?? "unknown";

    if (
        (curr.encoderImplementation && SOFTWARE_ENCODER_RE.test(curr.encoderImplementation)) ||
        curr.powerEfficientEncoder === false
    ) {
        return {
            kind: "cpu-fallback",
            encoder,
            bitrateKbps
        };
    }

    const width = curr.frameWidth ?? 0;
    const height = curr.frameHeight ?? 0;
    if (
        bitrateKbps < BITRATE_STALL_KBPS &&
        width >= MIN_WIDTH_FOR_BITRATE_STALL &&
        curr.qualityLimitationReason === "none"
    ) {
        return {
            kind: "bitrate-stall",
            encoder,
            bitrateKbps,
            width,
            height
        };
    }

    return null;
}

type StatsReport = Record<string, unknown>;

function num(report: StatsReport | undefined, key: string) {
    const value = report?.[key];
    return typeof value === "number" ? value : undefined;
}

function str(report: StatsReport | undefined, key: string) {
    const value = report?.[key];
    return typeof value === "string" ? value : undefined;
}

function bool(report: StatsReport | undefined, key: string) {
    const value = report?.[key];
    return typeof value === "boolean" ? value : undefined;
}

function findOutboundVideoReport(stats: RTCStatsReport, trackId?: string): StatsReport | undefined {
    const reports: StatsReport[] = [];
    for (const report of stats.values()) {
        if (report.type !== "outbound-rtp" || report.kind !== "video") continue;
        const framesEncoded = Number(report.framesEncoded ?? 0);
        const bytesSent = Number(report.bytesSent ?? 0);
        if (Number.isFinite(framesEncoded) && Number.isFinite(bytesSent)) reports.push(report);
    }

    const trackIdOf = (report: StatsReport) => str(stats.get(str(report, "mediaSourceId") ?? ""), "trackIdentifier");
    const canMatchTrack = trackId !== undefined && reports.some(r => trackIdOf(r) !== undefined);
    const candidates = canMatchTrack ? reports.filter(r => trackIdOf(r) === trackId) : reports;

    // A layer that was replaced stays in the stats as inactive, often with the most frames
    const [best] = candidates.sort(
        (a, b) =>
            Number(b.active !== false) - Number(a.active !== false) ||
            Number(b.framesEncoded ?? 0) - Number(a.framesEncoded ?? 0)
    );
    return best;
}

function toOutboundVideoSample(report: StatsReport): OutboundVideoSample {
    return {
        timestamp: Number(report.timestamp ?? Date.now()),
        framesEncoded: Number(report.framesEncoded ?? 0),
        bytesSent: Number(report.bytesSent ?? 0),
        frameWidth: num(report, "frameWidth"),
        frameHeight: num(report, "frameHeight"),
        encoderImplementation: str(report, "encoderImplementation"),
        powerEfficientEncoder: bool(report, "powerEfficientEncoder"),
        qualityLimitationReason: str(report, "qualityLimitationReason")
    };
}

export function extractOutboundVideoSample(stats: RTCStatsReport): OutboundVideoSample | null {
    const report = findOutboundVideoReport(stats);
    return report ? toOutboundVideoSample(report) : null;
}

function findMediaSourceReport(stats: RTCStatsReport, outbound: StatsReport, trackId: string): StatsReport | undefined {
    const linked: StatsReport | undefined = stats.get(str(outbound, "mediaSourceId") ?? "");
    if (linked) return linked;

    const reports: StatsReport[] = [...stats.values()].filter(r => r.type === "media-source" && r.kind === "video");
    const canMatchTrack = reports.some(r => str(r, "trackIdentifier") !== undefined);
    return canMatchTrack ? reports.find(r => r.trackIdentifier === trackId) : reports[0];
}

/** Never falls back to another stream's report, whose loss would be blamed on the share. */
function findRemoteInboundReport(stats: RTCStatsReport, outbound: StatsReport): StatsReport | undefined {
    const linked: StatsReport | undefined = stats.get(str(outbound, "remoteId") ?? "");
    if (linked) return linked;

    const id = str(outbound, "id");
    const ssrc = num(outbound, "ssrc");
    const reports: StatsReport[] = [...stats.values()].filter(r => r.type === "remote-inbound-rtp");
    return (
        reports.find(r => id !== undefined && r.localId === id) ??
        reports.find(r => ssrc !== undefined && r.ssrc === ssrc)
    );
}

function findActiveCandidatePair(stats: RTCStatsReport): StatsReport | undefined {
    const pairs: StatsReport[] = [];
    let selectedId: unknown;
    for (const report of stats.values()) {
        if (report.type === "candidate-pair" && report.state === "succeeded") pairs.push(report);
        if (report.type === "transport") selectedId ??= report.selectedCandidatePairId;
    }
    return pairs.find(p => selectedId !== undefined && p.id === selectedId) ?? pairs.find(p => p.nominated) ?? pairs[0];
}

function readSenderParameters(pc: RTCPeerConnection, track: MediaStreamTrack) {
    try {
        const senders = pc.getSenders().filter(s => s.track?.kind === "video");
        const params = (senders.find(s => s.track === track) ?? senders[0])?.getParameters();
        const encoding = params?.encodings?.find(e => e.active) ?? params?.encodings?.[0];
        return {
            encodingActive: encoding?.active,
            degradationPreference: params?.degradationPreference as string | undefined,
            scaleResolutionDownBy: encoding?.scaleResolutionDownBy,
            maxBitrate: encoding?.maxBitrate,
            maxFramerate: encoding?.maxFramerate
        };
    } catch {
        return {};
    }
}

function extractShareSnapshot(stats: RTCStatsReport, pc: RTCPeerConnection, track: MediaStreamTrack) {
    const outbound = findOutboundVideoReport(stats, track.id);
    if (!outbound) return null;

    const codecId = str(outbound, "codecId");
    const codec: StatsReport | undefined = codecId === undefined ? undefined : stats.get(codecId);
    const source = findMediaSourceReport(stats, outbound, track.id);
    const remote = findRemoteInboundReport(stats, outbound);
    const pair = findActiveCandidatePair(stats);
    const sender = readSenderParameters(pc, track);

    return {
        ...toOutboundVideoSample(outbound),
        ...sender,
        ssrc: num(outbound, "ssrc"),
        encodingActive: bool(outbound, "active") ?? sender.encodingActive,
        framesSent: num(outbound, "framesSent"),
        framesPerSecond: num(outbound, "framesPerSecond"),
        qualityLimitationResolutionChanges: num(outbound, "qualityLimitationResolutionChanges"),
        keyFramesEncoded: num(outbound, "keyFramesEncoded"),
        pliCount: num(outbound, "pliCount"),
        nackCount: num(outbound, "nackCount"),
        firCount: num(outbound, "firCount"),
        packetsSent: num(outbound, "packetsSent"),
        totalEncodeTime: num(outbound, "totalEncodeTime"),
        totalPacketSendDelay: num(outbound, "totalPacketSendDelay"),
        codec: [str(codec, "mimeType"), str(codec, "sdpFmtpLine")].filter(Boolean).join(" ") || undefined,
        sourceWidth: num(source, "width"),
        sourceHeight: num(source, "height"),
        sourceFrames: num(source, "frames"),
        sourceFramesPerSecond: num(source, "framesPerSecond"),
        remoteTimestamp: num(remote, "timestamp"),
        packetsLost: num(remote, "packetsLost"),
        fractionLost: num(remote, "fractionLost"),
        roundTripTime: num(remote, "roundTripTime"),
        jitter: num(remote, "jitter"),
        availableOutgoingBitrate: num(pair, "availableOutgoingBitrate"),
        currentRoundTripTime: num(pair, "currentRoundTripTime"),
        connectionState: pc.connectionState,
        iceConnectionState: pc.iceConnectionState
    };
}

type ShareSnapshot = NonNullable<ReturnType<typeof extractShareSnapshot>>;
type EmitEvent = (event: RendererLogEvent, data: RendererLogData) => void;

function round(value: number | undefined, digits = 0) {
    return value === undefined ? undefined : Number(value.toFixed(digits));
}

function delta(prev: number | undefined, curr: number | undefined) {
    return prev === undefined || curr === undefined ? undefined : curr - prev;
}

function measureInterval(prev: ShareSnapshot, curr: ShareSnapshot) {
    const ms = curr.timestamp - prev.timestamp;
    const frames = curr.framesEncoded - prev.framesEncoded;
    const bytes = curr.bytesSent - prev.bytesSent;
    if (prev.ssrc !== curr.ssrc || ms <= 0 || frames < 0 || bytes < 0) return null;

    const encodeTime = delta(prev.totalEncodeTime, curr.totalEncodeTime);
    const sendDelay = delta(prev.totalPacketSendDelay, curr.totalPacketSendDelay);
    const packets = delta(prev.packetsSent, curr.packetsSent);
    const sourceFrames = delta(prev.sourceFrames, curr.sourceFrames);
    return {
        ms,
        frames,
        // A pause or resume between polls also lowers the averages
        wasPaused: prev.encodingActive === false || curr.encodingActive === false,
        encodedFps: (frames * 1000) / ms,
        bitrateKbps: Math.round((bytes * 8) / ms),
        encodeMs: encodeTime !== undefined && frames > 0 ? (encodeTime * 1000) / frames : undefined,
        packetSendDelayMs: sendDelay !== undefined && packets ? (sendDelay * 1000) / packets : undefined,
        sourceFrames,
        sourceFps: sourceFrames === undefined ? undefined : (sourceFrames * 1000) / ms,
        framesSent: delta(prev.framesSent, curr.framesSent),
        keyFrames: delta(prev.keyFramesEncoded, curr.keyFramesEncoded),
        pli: delta(prev.pliCount, curr.pliCount),
        fir: delta(prev.firCount, curr.firCount),
        nack: delta(prev.nackCount, curr.nackCount)
    };
}

type ShareInterval = NonNullable<ReturnType<typeof measureInterval>>;

function describe(curr: ShareSnapshot, interval: ShareInterval | null): RendererLogData {
    const rtt = curr.roundTripTime ?? curr.currentRoundTripTime;
    return {
        encoder: curr.encoderImplementation,
        powerEfficientEncoder: curr.powerEfficientEncoder,
        codec: curr.codec,
        width: curr.frameWidth,
        height: curr.frameHeight,
        sourceWidth: curr.sourceWidth,
        sourceHeight: curr.sourceHeight,
        fps: curr.framesPerSecond,
        sourceFps: round(curr.sourceFramesPerSecond, 1),
        qualityLimitationReason: curr.qualityLimitationReason,
        qualityLimitationResolutionChanges: curr.qualityLimitationResolutionChanges,
        encodingActive: curr.encodingActive,
        degradationPreference: curr.degradationPreference,
        scaleResolutionDownBy: round(curr.scaleResolutionDownBy, 4),
        maxBitrate: curr.maxBitrate,
        maxFramerate: curr.maxFramerate,
        availableOutgoingBitrate: round(curr.availableOutgoingBitrate),
        packetsLost: curr.packetsLost,
        fractionLost: round(curr.fractionLost, 4),
        rttMs: rtt === undefined ? undefined : round(rtt * 1000, 1),
        jitterMs: curr.jitter === undefined ? undefined : round(curr.jitter * 1000, 1),
        connectionState: curr.connectionState,
        iceConnectionState: curr.iceConnectionState,
        ...(interval && {
            intervalMs: Math.round(interval.ms),
            bitrateKbps: interval.bitrateKbps,
            encodeMs: round(interval.encodeMs, 2),
            packetSendDelayMs: round(interval.packetSendDelayMs, 2),
            framesEncodedDelta: interval.frames,
            framesSentDelta: interval.framesSent,
            sourceFramesDelta: interval.sourceFrames,
            keyFramesDelta: interval.keyFrames,
            pliDelta: interval.pli,
            firDelta: interval.fir,
            nackDelta: interval.nack
        })
    };
}

const ENCODE_SPIKE_MS = 30;
const ENCODE_RECOVERED_MS = 20;
const MIN_FRAMES_FOR_ENCODE_TIME = 5;
const BITRATE_RECOVERED_KBPS = 600;
/** A still window is captured and encoded below this rate. */
const MIN_ACTIVE_FPS = 5;
const MIN_STALL_MS = 2500;
const LOSS_QUIET_MS = 15_000;
const LOSS_FRACTION = 0.05;

type StallKind = "encoder" | "capture-or-static" | "paused";

function createDegradationTracker(track: MediaStreamTrack, emit: EmitEvent) {
    let baselineLogged = false;
    let encoder: Pick<ShareSnapshot, "encoderImplementation" | "powerEfficientEncoder" | "codec"> | undefined;
    let limitation: string | undefined;
    let size: { width: number; height: number } | undefined;
    let latencySince: number | undefined;
    let bitrateSince: number | undefined;
    let stall: { kind: StallKind; since: number } | undefined;
    let loss: { since: number; lastSeen: number; lastLogged: number } | undefined;
    let lastRemoteTimestamp: number | undefined;

    const trackTransitions = (curr: ShareSnapshot, data: RendererLogData) => {
        const nextEncoder = {
            encoderImplementation: curr.encoderImplementation ?? encoder?.encoderImplementation,
            powerEfficientEncoder: curr.powerEfficientEncoder ?? encoder?.powerEfficientEncoder,
            codec: curr.codec ?? encoder?.codec
        };
        if (
            encoder &&
            (encoder.encoderImplementation !== nextEncoder.encoderImplementation ||
                encoder.powerEfficientEncoder !== nextEncoder.powerEfficientEncoder ||
                encoder.codec !== nextEncoder.codec)
        ) {
            emit("encoder-change", {
                ...data,
                previousEncoder: encoder.encoderImplementation,
                previousPowerEfficientEncoder: encoder.powerEfficientEncoder,
                previousCodec: encoder.codec
            });
        }
        encoder = nextEncoder;

        const nextLimitation = curr.qualityLimitationReason ?? limitation;
        if (limitation !== undefined && nextLimitation !== limitation) {
            emit("quality-limitation-change", { ...data, previousReason: limitation });
        }
        limitation = nextLimitation;

        if (curr.frameWidth && curr.frameHeight) {
            if (size && (size.width !== curr.frameWidth || size.height !== curr.frameHeight)) {
                emit("resolution-change", { ...data, previousWidth: size.width, previousHeight: size.height });
            }
            size = { width: curr.frameWidth, height: curr.frameHeight };
        }
    };

    const trackEncodeLatency = (interval: ShareInterval, now: number, data: RendererLogData) => {
        if (interval.encodeMs === undefined || interval.frames < MIN_FRAMES_FOR_ENCODE_TIME) return;
        if (latencySince === undefined && interval.encodeMs >= ENCODE_SPIKE_MS) {
            latencySince = now;
            emit("encode-latency-spike", data);
        } else if (latencySince !== undefined && interval.encodeMs < ENCODE_RECOVERED_MS) {
            emit("encode-latency-recovered", { ...data, durationMs: Math.round(now - latencySince) });
            latencySince = undefined;
        }
    };

    const trackBitrate = (interval: ShareInterval, curr: ShareSnapshot, data: RendererLogData) => {
        const { bitrateKbps, frames, encodedFps, sourceFps = 0, wasPaused } = interval;
        const isEncodingActively = encodedFps >= MIN_ACTIVE_FPS && frames >= MIN_FRAMES_DELTA;
        const isCapturingActively = sourceFps >= MIN_ACTIVE_FPS && frames > 0 && !wasPaused;
        if (bitrateSince !== undefined) {
            if (bitrateKbps < BITRATE_RECOVERED_KBPS) return;
            emit("bitrate-recovered", { ...data, durationMs: Math.round(curr.timestamp - bitrateSince) });
            bitrateSince = undefined;
        } else if (
            bitrateKbps < BITRATE_STALL_KBPS &&
            (curr.frameWidth ?? 0) >= MIN_WIDTH_FOR_BITRATE_STALL &&
            (isEncodingActively || isCapturingActively)
        ) {
            bitrateSince = curr.timestamp;
            emit("bitrate-degraded", data);
        }
    };

    const findStall = ({ frames, encodedFps, sourceFps = 0, wasPaused }: ShareInterval): StallKind | null => {
        if (encodedFps < MIN_ACTIVE_FPS && wasPaused) return "paused";
        if (encodedFps < MIN_ACTIVE_FPS && sourceFps >= MIN_ACTIVE_FPS) return "encoder";
        return frames === 0 ? "capture-or-static" : null;
    };

    const trackStall = (interval: ShareInterval, curr: ShareSnapshot, data: RendererLogData) => {
        if (track.readyState !== "live" || track.muted || interval.ms < MIN_STALL_MS) return;

        const kind = findStall(interval);
        if (kind) {
            if (stall?.kind === kind) return;
            stall = { kind, since: stall?.since ?? curr.timestamp - interval.ms };
            emit("frame-stall", { ...data, stallKind: kind });
        } else if (stall) {
            emit("frame-stall-recovered", {
                ...data,
                stallKind: stall.kind,
                durationMs: Math.round(curr.timestamp - stall.since)
            });
            stall = undefined;
        }
    };

    const trackLoss = (interval: ShareInterval, curr: ShareSnapshot, data: RendererLogData) => {
        const now = curr.timestamp;
        // The viewer's last report stays in the stats until a new one arrives
        const isFreshReport = curr.remoteTimestamp === undefined || curr.remoteTimestamp !== lastRemoteTimestamp;
        lastRemoteTimestamp = curr.remoteTimestamp ?? lastRemoteTimestamp;
        const isLossy = isFreshReport && (curr.fractionLost ?? 0) >= LOSS_FRACTION;

        if (isLossy || (interval.pli ?? 0) >= 3 || (interval.fir ?? 0) >= 2) {
            const since = loss?.since ?? now;
            const isDue = !loss || now - loss.lastLogged >= LOSS_QUIET_MS;
            loss = { since, lastSeen: now, lastLogged: isDue ? now : loss!.lastLogged };
            if (isDue) emit("packet-loss-or-pli", { ...data, ongoingMs: Math.round(now - since) });
        } else if (loss && now - loss.lastSeen >= LOSS_QUIET_MS) {
            emit("packet-loss-or-pli-recovered", { ...data, durationMs: Math.round(loss.lastSeen - loss.since) });
            loss = undefined;
        }
    };

    return {
        update(prev: ShareSnapshot | null, curr: ShareSnapshot) {
            const interval = prev && measureInterval(prev, curr);
            const data = describe(curr, interval);

            if (!baselineLogged && interval && interval.frames > 0) {
                baselineLogged = true;
                emit("stats-baseline", data);
            }
            // The encoder is unknown until it produces a frame
            if (curr.framesEncoded > 0) trackTransitions(curr, data);

            if (!interval) return;
            trackEncodeLatency(interval, curr.timestamp, data);
            trackBitrate(interval, curr, data);
            trackStall(interval, curr, data);
            trackLoss(interval, curr, data);
        },
        /** Forgets open incidents, which belong to the replaced connection or SSRC. */
        resetStream() {
            latencySince = undefined;
            bitrateSince = undefined;
            stall = undefined;
            loss = undefined;
            lastRemoteTimestamp = undefined;
        },
        isDegraded: () =>
            latencySince !== undefined ||
            bitrateSince !== undefined ||
            stall?.kind === "encoder" ||
            loss !== undefined ||
            (limitation !== undefined && limitation !== "none")
    };
}

function createConnectionStateTracker(emit: EmitEvent) {
    let pc: RTCPeerConnection | undefined;
    let connectionState: string | undefined;
    let iceConnectionState: string | undefined;

    const check = () => {
        if (!pc || (pc.connectionState === connectionState && pc.iceConnectionState === iceConnectionState)) return;
        const previous = { previousConnectionState: connectionState, previousIceConnectionState: iceConnectionState };
        ({ connectionState, iceConnectionState } = pc);
        emit("pc-state-change", { connectionState, iceConnectionState, ...previous });
    };

    const detach = () => {
        pc?.removeEventListener?.("connectionstatechange", check);
        pc?.removeEventListener?.("iceconnectionstatechange", check);
    };

    return {
        /** Returns whether the share moved to another connection. */
        observe(next: RTCPeerConnection) {
            if (next === pc) {
                check();
                return false;
            }

            const moved = pc !== undefined;
            detach();
            pc = next;
            pc.addEventListener?.("connectionstatechange", check);
            pc.addEventListener?.("iceconnectionstatechange", check);
            if (moved) check();
            else ({ connectionState, iceConnectionState } = pc);
            return moved;
        },
        detach
    };
}

export interface WatchEncoderDeps {
    getPeerConnection: () => RTCPeerConnection | undefined;
    onFinding: (finding: EncoderWatchFinding) => void;
    onEvent?: EmitEvent;
    /** When false, software encoding is intended and never reported as a finding. Defaults to true. */
    expectHardwareEncoding?: boolean;
    /** Called once when the watch stops. */
    onStop?: () => void;
    sampleDelayMs?: number;
    intervalMs?: number;
    steadyIntervalMs?: number;
    startupAttempts?: number;
}

export function startScreenShareEncoderWatch(track: MediaStreamTrack, deps: WatchEncoderDeps): () => void {
    const sampleDelayMs = deps.sampleDelayMs ?? 6000;
    const intervalMs = deps.intervalMs ?? 3000;
    const steadyIntervalMs = deps.steadyIntervalMs ?? 10_000;
    const startupAttempts = deps.startupAttempts ?? 6;
    const expectHardwareEncoding = deps.expectHardwareEncoding ?? true;

    const emit: EmitEvent = (event, data) => deps.onEvent?.(event, data);
    const degradation = createDegradationTracker(track, emit);
    const connection = createConnectionStateTracker(emit);

    let stopped = false;
    let attempts = 0;
    let startingUp = true;
    let onSoftware = false;
    let reportedFallback = false;
    let prev: ShareSnapshot | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
        if (stopped) return;
        stopped = true;
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        connection.detach();
        track.removeEventListener("ended", cleanup);
        deps.onStop?.();
    };

    const scheduleNext = (delay: number) => {
        if (stopped) return;
        timer = setTimeout(() => {
            void poll();
        }, delay);
    };

    const isEnded = () => stopped || track.readyState === "ended";

    const reportFinding = (finding: EncoderWatchFinding) => {
        emit("watchdog-finding", { ...finding });
        deps.onFinding(finding);
    };

    const evaluate = (last: ShareSnapshot, curr: ShareSnapshot) => {
        const finding = evaluateOutboundVideoSample(last, curr);
        const wasOnSoftware = onSoftware;
        onSoftware = finding?.kind === "cpu-fallback";
        // Resizing the shared window can use the software encoder for a moment
        if (finding && onSoftware && wasOnSoftware && !reportedFallback) {
            reportedFallback = true;
            reportFinding(finding);
        }
        // A still picture also sends little data, so a low bitrate only counts at the start
        if (finding?.kind === "bitrate-stall" && startingUp && !reportedFallback) reportFinding(finding);
        if (curr.framesEncoded - last.framesEncoded >= MIN_FRAMES_DELTA) startingUp = false;
    };

    const resetStream = () => {
        onSoftware = false;
        degradation.resetStream();
    };

    const observeConnection = () => {
        const pc = deps.getPeerConnection();
        if (pc && connection.observe(pc)) {
            prev = null;
            resetStream();
        }
        return pc;
    };

    const poll = async () => {
        if (isEnded()) {
            cleanup();
            return;
        }

        attempts++;
        try {
            const pc = observeConnection();
            if (pc && pc.connectionState !== "closed") {
                const stats = await pc.getStats();
                if (isEnded()) {
                    cleanup();
                    return;
                }
                const curr = extractShareSnapshot(stats, pc, track);
                if (curr && (curr.framesEncoded > 0 || (curr.sourceFrames ?? 0) > 0)) {
                    const last = prev;
                    prev = curr;
                    if (last && last.ssrc !== curr.ssrc) resetStream();
                    degradation.update(last, curr);

                    // The interval in which encoding starts has too little data to judge the bitrate
                    const canEvaluate = last && last.framesEncoded > 0 && measureInterval(last, curr);
                    if (expectHardwareEncoding && canEvaluate) evaluate(last, curr);
                }
            }
        } catch {
            // Ignore transient stats errors while negotiating
        }

        if (attempts >= startupAttempts) startingUp = false;
        scheduleNext(startingUp || onSoftware || degradation.isDegraded() ? intervalMs : steadyIntervalMs);
    };

    track.addEventListener("ended", cleanup, { once: true });
    observeConnection();
    scheduleNext(sampleDelayMs);
    return cleanup;
}
