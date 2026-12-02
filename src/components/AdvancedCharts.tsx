import React, { useEffect, useRef } from 'react';
import { Box, Paper, Typography } from '@mui/material';
import * as SciChart from 'scichart';
import { useDashboard, type WaveformId } from '../data/DashboardContext';
import { getClinicalColor } from '../utils/colors';
import { applyTimeDisplayToLabelProvider, refreshSurfaceTimeLabels } from '../utils/chartTimeAxis';
import { formatChartTime } from '../utils/timeFormat';
import { addSessionBounds, removeSessionBounds, type SessionBoundsAnnotations } from '../utils/sessionBounds';
import ReplayOverlay from './ReplayOverlay';
import { SymmetricWheelZoomModifier } from '../utils/symmetricWheelZoomModifier';
import { bandWithGapBreaks, gapLegendFor } from '../utils/seriesAgg';
import { sciChartWasmConfig } from '../utils/sciChartWasm';
import { useColorMode } from '../utils/colorMode';
import { sciChartTheme } from '../utils/sciChartTheme';
import { respaceBurstX, samplePeriodSec } from '../utils/burstSpacing';

interface AdvancedChartsProps {
    verticalGroup: SciChart.SciChartVerticalGroup;
    showRawPleth: boolean;
    showEcg: boolean;
    showResp: boolean; // Add RESP prop
}

/** A signal-loss interval [start, end] in epoch seconds, used for gap shading. */
interface Gap { start: number; end: number; }

// Utility to safely append only newer, strictly increasing points to avoid SciChart sorting exceptions.
// Returns the gaps longer than gapSec it detected so the caller can shade them on the trace.
const appendSafe = (series: SciChart.XyDataSeries | undefined, xArr: number[], yArr: (number | null)[], gapSec: number, channel?: string): Gap[] => {
    const stepSec = samplePeriodSec(channel);
    const gaps: Gap[] = [];
    if (!series) return gaps;
    const count = series.count();
    let lastX = count > 0 ? series.getNativeXValues().get(count - 1) : -Infinity;
    const newX: number[] = [];
    const newY: number[] = [];

    for (let i = 0; i < xArr.length; i++) {
        let x = xArr[i];

        if (x <= lastX) {
            // VSCapture outputs multiple points per packet with the identical timestamp.
            // Space them one channel sample period apart (ECG 2.001 ms, pleth 8.004 ms,
            // resp 16.008 ms; 10 ms for unknown channels) to reconstruct the continuous
            // signal and satisfy SciChart's strict ascending rule.
            const respaced = respaceBurstX(lastX, x, stepSec);
            if (respaced === null) continue; // Old out-of-order data, drop it
            x = respaced;
        }

        // Gap Rule: Break the line visually if signal was lost for > gapSec
        // (2 s raw, scaled to the bucket for replayed aggregates), and record
        // the interval so it can be shaded.
        if (lastX !== -Infinity && (x - lastX) > gapSec) {
            gaps.push({ start: lastX, end: x });
            newX.push(x - 0.001);
            newY.push(Number.NaN);
        }
        newX.push(x);
        const yVal = yArr[i];
        newY.push(yVal === null || yVal === undefined ? Number.NaN : yVal);
        lastX = x;
    }
    if (newX.length > 0) {
        series.appendRange(newX, newY);
    }
    return gaps;
};

// Band counterpart of appendSafe for aggregated replay waveforms: appends the
// bucket min/max envelope after the series' last x and returns the gaps it broke across.
const appendBandSafe = (series: SciChart.XyyDataSeries | undefined, x: number[], lo: (number | null)[], hi: (number | null)[], gapSec: number): Gap[] => {
    if (!series) return [];
    const count = series.count();
    const lastX = count > 0 ? series.getNativeXValues().get(count - 1) : -Infinity;
    const { bx, blo, bhi, gaps } = bandWithGapBreaks(x, lo, hi, gapSec, lastX);
    if (bx.length > 0) series.appendRange(bx, bhi, blo);
    return gaps;
};

/** Whether a batch carries a bucket min/max for every point (aggregated replay). */
const hasBand = (s: { x: number[]; lo?: (number | null)[]; hi?: (number | null)[] }): s is { x: number[]; lo: (number | null)[]; hi: (number | null)[] } =>
    s.x.length > 0 && s.lo?.length === s.x.length && s.hi?.length === s.x.length;

const MAX_GAP_BOXES = 60;
const GAP_FILL = 'rgba(244, 67, 54, 0.12)';

type GapState = { surface: SciChart.SciChartSurface; boxes: SciChart.BoxAnnotation[] };

/**
 * Shade signal-loss intervals as translucent full-height boxes on a surface,
 * pruning to a bounded number so a long recording can't accumulate annotations
 * without limit. Wrapped in try/catch — gap shading must never break the trace.
 */
const shadeGaps = (st: GapState | undefined, gaps: Gap[]) => {
    if (!st || gaps.length === 0) return;
    for (const g of gaps) {
        try {
            const box = new SciChart.BoxAnnotation({
                x1: g.start, x2: g.end,
                y1: 0, y2: 1,
                yCoordinateMode: SciChart.ECoordinateMode.Relative,
                fill: GAP_FILL,
                strokeThickness: 0,
                isEditable: false,
            });
            st.surface.annotations.add(box);
            st.boxes.push(box);
        } catch {
            // Annotation API guard.
        }
    }
    while (st.boxes.length > MAX_GAP_BOXES) {
        const old = st.boxes.shift();
        if (old) {
            try { st.surface.annotations.remove(old); } catch { /* already gone */ }
        }
    }
};

const AdvancedCharts: React.FC<AdvancedChartsProps> = ({ verticalGroup, showRawPleth, showEcg, showResp }) => {
    const { state, actions, subscribeToData, dataRef, reportView, subscribeToViewRequest, requestView, gapBreakSecRef } = useDashboard();
    // Name the gap threshold the shading actually uses (it scales with replay resolution).
    const gapLegend = gapLegendFor(state.loadedSession ? (state.replayAgg ?? 'raw') : 'raw');
    // Set while applying a controller-requested range so the resulting
    // visibleRangeChanged isn't echoed back as a user pan/zoom.
    const suppressReportRef = useRef(false);
    const chart1Div = useRef<HTMLDivElement>(null);
    const chartEcgDiv = useRef<HTMLDivElement>(null);
    const chartRespDiv = useRef<HTMLDivElement>(null); // Ref for RESP chart

    const dataSeriesRefs = useRef<Record<string, SciChart.XyDataSeries>>(Object.create(null));
    // ECG min/max envelope, drawn instead of the line when replay sends aggregated rows.
    const ecgBandRef = useRef<SciChart.XyyDataSeries | undefined>(undefined);
    const surfacesRef = useRef<SciChart.SciChartSurface[]>([]);
    // Per-waveform signal-gap shading: the surface to draw on + its live box annotations.
    const gapStateRef = useRef<Record<string, { surface: SciChart.SciChartSurface; boxes: SciChart.BoxAnnotation[] }>>(Object.create(null));
    const observersRef = useRef<ResizeObserver[]>([]);
    const lastDataRef = useRef<{ timestamp: number; receivedAt: number } | null>(null);

    // Surfaces are created in the mode current at creation and re-themed in place after.
    const { mode: colorMode } = useColorMode();
    const colorModeRef = useRef(colorMode);
    useEffect(() => { colorModeRef.current = colorMode; }, [colorMode]);

    // Keep a stable ref for event listeners to check autoScroll status without triggering re-renders
    const autoScrollRef = useRef(state.autoScroll);
    useEffect(() => {
        autoScrollRef.current = state.autoScroll;
    }, [state.autoScroll]);

    // Local/UTC display mode, read by label formatters at format time so the
    // toggle never forces surface re-creation.
    const timeDisplayRef = useRef(state.timeDisplay);
    useEffect(() => {
        timeDisplayRef.current = state.timeDisplay;
    }, [state.timeDisplay]);

    // Kept fresh so the data subscription can scroll replayed (non-live) sources
    // to the loaded data without re-subscribing on every slider/source change.
    const dataSourceRef = useRef(state.dataSource);
    useEffect(() => { dataSourceRef.current = state.dataSource; }, [state.dataSource]);
    const timeWindowRef = useRef(state.timeWindow);
    useEffect(() => { timeWindowRef.current = state.timeWindow; }, [state.timeWindow]);

    // The replayed session, if any: charts start on it instead of on wall-clock
    // now, data autoscroll leaves the view to the replay controller, and each
    // surface carries the session's start/end markers.
    const loadedSessionRef = useRef(state.loadedSession);
    useEffect(() => { loadedSessionRef.current = state.loadedSession; }, [state.loadedSession]);
    const boundsRef = useRef(new Map<SciChart.SciChartSurface, SessionBoundsAnnotations>());
    const applyBounds = (surface: SciChart.SciChartSurface) => {
        const old = boundsRef.current.get(surface);
        if (old) removeSessionBounds(surface, old);
        boundsRef.current.delete(surface);
        const ls = loadedSessionRef.current;
        if (!ls) return;
        boundsRef.current.set(surface, addSessionBounds(surface, ls.start, ls.end, t => formatChartTime(t, timeDisplayRef.current)));
    };
    useEffect(() => {
        surfacesRef.current.forEach(applyBounds);
    }, [state.loadedSession?.start, state.loadedSession?.end, state.timeDisplay]);

    // Each raw-waveform chart is self-contained: showing it ensures its waveform
    // channel is actually being received, so the advanced toggle works on its own
    // (independent of the Configure Data Source channel toggles).
    useEffect(() => {
        const t = state.globalWaveformToggles;
        if (showRawPleth && !t.Pleth) actions.setGlobalWaveformToggle('Pleth', true);
        if (showEcg && !t.ECG) actions.setGlobalWaveformToggle('ECG', true);
        if (showResp && !t.Resp) actions.setGlobalWaveformToggle('Resp', true);
    }, [showRawPleth, showEcg, showResp, state.globalWaveformToggles, actions]);

    // 1. DOM Listeners: Disable auto-scroll when user clicks, touches, or uses the mouse wheel on any chart
    useEffect(() => {
        const disableAutoScroll = () => {
            if (autoScrollRef.current) actions.setAutoScroll(false);
        };

        const divs = [chart1Div.current, chartEcgDiv.current, chartRespDiv.current];
        divs.forEach(container => {
            container?.addEventListener('mousedown', disableAutoScroll);
            container?.addEventListener('wheel', disableAutoScroll);
            container?.addEventListener('touchstart', disableAutoScroll);
        });

        return () => {
            divs.forEach(container => {
                container?.removeEventListener('mousedown', disableAutoScroll);
                container?.removeEventListener('wheel', disableAutoScroll);
                container?.removeEventListener('touchstart', disableAutoScroll);
            });
        };
    }, [actions, showRawPleth, showEcg, showResp]);

    useEffect(() => {
        return () => {
            surfacesRef.current.forEach(s => s.delete());
            surfacesRef.current = [];
            observersRef.current.forEach(o => o.disconnect());
            observersRef.current = [];
        };
    }, []);

    useEffect(() => {
        let isMounted = true;
        const localSurfaces: SciChart.SciChartSurface[] = [];
        const localObservers: ResizeObserver[] = [];

        const initCharts = async () => {
            if (!isMounted) return;

            SciChart.SciChartSurface.UseCommunityLicense();
            SciChart.SciChartDefaults.performanceWarnings = false;
            SciChart.SciChartSurface.configure(sciChartWasmConfig);

            const now = Date.now() / 1000;
            // In replay, start on the session: a now-anchored axis reports a range
            // outside it and the chart opens on an empty stretch.
            const ls = loadedSessionRef.current;
            const initRange = () => ls
                ? new SciChart.NumberRange(ls.start, ls.end)
                : new SciChart.NumberRange(now - state.timeWindow * 60, now);

            // 2. SciChart Listeners: Helper to build modifiers that disable auto-scroll on active interaction
            const getModifiers = () => {
                const onUserZoom = () => {
                    if (autoScrollRef.current) actions.setAutoScroll(false);
                };

                const subscribeIfAvailable = (eventSource: unknown, handler: () => void) => {
                    const candidate = eventSource as { subscribe?: (cb: () => void) => void } | undefined;
                    if (candidate && typeof candidate.subscribe === "function") {
                        candidate.subscribe(handler);
                    }
                };

                const mouseWheelZoomModifier = new SymmetricWheelZoomModifier({ modifierGroup: "GlobalSyncGroup" });
                subscribeIfAvailable((mouseWheelZoomModifier as unknown as { zoomed?: unknown }).zoomed, onUserZoom);

                const zoomPanModifier = new SciChart.ZoomPanModifier({ modifierGroup: "GlobalSyncGroup" });
                subscribeIfAvailable((zoomPanModifier as unknown as { panned?: unknown }).panned, onUserZoom);

                // Double-click: in replay, fit every chart to the whole session
                // (SciChart's zoomExtents only knows the window in memory) and let
                // the replay controller load the overview for it.
                const onZoomExtents = () => {
                    const session = loadedSessionRef.current;
                    if (!session) return true; // live: SciChart's own zoom to extents
                    requestView(session.start, session.end);
                    reportView(session.start, session.end);
                    return false;
                };

                return [
                    new SciChart.ZoomExtentsModifier({ modifierGroup: "GlobalSyncGroup", onZoomExtents }),
                    mouseWheelZoomModifier,
                    zoomPanModifier
                ];
            };

            // Builds an X-axis label provider wired to the Local/UTC display toggle
            const makeTimeLabelProvider = () => {
                const provider = new SciChart.SmartDateLabelProvider({ labelFormat: SciChart.ENumericFormat.Date_HHMMSS });
                applyTimeDisplayToLabelProvider(provider, () => timeDisplayRef.current);
                return provider;
            };

            // Report user-driven range changes to the windowed-replay controller.
            const wireRangeReport = (xAxis: SciChart.NumericAxis) => {
                const vrc = (xAxis as unknown as { visibleRangeChanged?: { subscribe?: (cb: () => void) => void } }).visibleRangeChanged;
                if (vrc && typeof vrc.subscribe === 'function') {
                    vrc.subscribe(() => {
                        if (suppressReportRef.current) return;
                        const r = xAxis.visibleRange;
                        if (r) reportView(r.min, r.max);
                    });
                }
            };

            // --- Chart 1: Time-Domain Waveform Plot (Raw PLETH Signal) ---
            if (chart1Div.current && showRawPleth) {
                const { sciChartSurface, wasmContext } = await SciChart.SciChartSurface.create(chart1Div.current, {
                    theme: sciChartTheme(colorModeRef.current)
                });
                if (!isMounted) {
                    sciChartSurface.delete();
                    return;
                }
                localSurfaces.push(sciChartSurface);
                surfacesRef.current.push(sciChartSurface);
                sciChartSurface.suspendUpdates();
                
                const xAxis = new SciChart.DateTimeNumericAxis(wasmContext, {
                    axisTitle: "Time",
                    visibleRange: initRange(),
                    labelProvider: makeTimeLabelProvider()
                });
                const yAxis = new SciChart.NumericAxis(wasmContext, {
                    axisTitle: "Amplitude (A-D Units)",
                    autoRange: SciChart.EAutoRange.Always,
                    growBy: new SciChart.NumberRange(0.1, 0.1)
                });
                sciChartSurface.xAxes.add(xAxis);
                wireRangeReport(xAxis);
                sciChartSurface.yAxes.add(yAxis);

                const dataSeries = new SciChart.XyDataSeries(wasmContext, { fifoCapacity: 500000, containsNaN: true });
                dataSeriesRefs.current.rawPleth = dataSeries;
                gapStateRef.current.rawPleth = { surface: sciChartSurface, boxes: [] };

                const existingPleth = dataRef.current['NOM_PLETH'];
                if (existingPleth && existingPleth.x.length > 0) {
                    shadeGaps(gapStateRef.current.rawPleth, appendSafe(dataSeries, existingPleth.x, existingPleth.y, gapBreakSecRef.current, 'pleth'));
                }

                sciChartSurface.renderableSeries.add(new SciChart.FastLineRenderableSeries(wasmContext, {
                    dataSeries, stroke: getClinicalColor('NOM_PLETH'), strokeThickness: 2
                }));

                sciChartSurface.chartModifiers.add(...getModifiers());

                const observer = new ResizeObserver(() => sciChartSurface?.invalidateElement());
                observer.observe(chart1Div.current);
                localObservers.push(observer);
                observersRef.current.push(observer);
                sciChartSurface.resumeUpdates();
            }

            // --- Chart 1b: Time-Domain Waveform Plot (Raw ECG Signal) ---
            if (chartEcgDiv.current && showEcg) {
                const { sciChartSurface, wasmContext } = await SciChart.SciChartSurface.create(chartEcgDiv.current, {
                    theme: sciChartTheme(colorModeRef.current)
                });
                if (!isMounted) {
                    sciChartSurface.delete();
                    return;
                }
                localSurfaces.push(sciChartSurface);
                surfacesRef.current.push(sciChartSurface);
                sciChartSurface.suspendUpdates();

                const xAxis = new SciChart.DateTimeNumericAxis(wasmContext, {
                    axisTitle: "Time",
                    visibleRange: initRange(),
                    labelProvider: makeTimeLabelProvider()
                });
                const yAxis = new SciChart.NumericAxis(wasmContext, {
                    axisTitle: "ECG (A-D Units)",
                    autoRange: SciChart.EAutoRange.Always,
                    growBy: new SciChart.NumberRange(0.1, 0.1)
                });
                sciChartSurface.xAxes.add(xAxis);
                wireRangeReport(xAxis);
                sciChartSurface.yAxes.add(yAxis);

                const dataSeries = new SciChart.XyDataSeries(wasmContext, { fifoCapacity: 500000, containsNaN: true });
                dataSeriesRefs.current.rawEcg = dataSeries;
                gapStateRef.current.rawEcg = { surface: sciChartSurface, boxes: [] };
                // An averaged ECG flattens to a line near baseline, so aggregated
                // replay draws the bucket min/max as a band instead (y = max, y1 = min).
                const bandSeries = new SciChart.XyyDataSeries(wasmContext, { containsNaN: true });
                ecgBandRef.current = bandSeries;

                const existingEcg = dataRef.current['NOM_ECG_ELEC_POTL_II'];
                if (existingEcg && hasBand(existingEcg)) {
                    shadeGaps(gapStateRef.current.rawEcg, appendBandSafe(bandSeries, existingEcg.x, existingEcg.lo, existingEcg.hi, gapBreakSecRef.current));
                } else if (existingEcg && existingEcg.x.length > 0) {
                    shadeGaps(gapStateRef.current.rawEcg, appendSafe(dataSeries, existingEcg.x, existingEcg.y, gapBreakSecRef.current, 'ecg'));
                }

                const ecgColor = getClinicalColor('NOM_ECG_ELEC_POTL_II');
                sciChartSurface.renderableSeries.add(new SciChart.FastBandRenderableSeries(wasmContext, {
                    dataSeries: bandSeries, stroke: ecgColor, strokeY1: ecgColor,
                    fill: `${ecgColor}66`, fillY1: `${ecgColor}66`, strokeThickness: 1
                }));
                sciChartSurface.renderableSeries.add(new SciChart.FastLineRenderableSeries(wasmContext, {
                    dataSeries, stroke: ecgColor, strokeThickness: 2
                }));

                sciChartSurface.chartModifiers.add(...getModifiers());

                const observer = new ResizeObserver(() => sciChartSurface?.invalidateElement());
                observer.observe(chartEcgDiv.current);
                localObservers.push(observer);
                observersRef.current.push(observer);
                sciChartSurface.resumeUpdates();
            }

            // --- Chart 5: RESP Waveform ---
            if (chartRespDiv.current && showResp) {
                const { sciChartSurface, wasmContext } = await SciChart.SciChartSurface.create(chartRespDiv.current, {
                    theme: sciChartTheme(colorModeRef.current)
                });
                if (!isMounted) {
                    sciChartSurface.delete();
                    return;
                }
                localSurfaces.push(sciChartSurface);
                surfacesRef.current.push(sciChartSurface);
                sciChartSurface.suspendUpdates();
                
                const xAxis = new SciChart.DateTimeNumericAxis(wasmContext, {
                    axisTitle: "Time",
                    visibleRange: initRange(),
                    labelProvider: makeTimeLabelProvider()
                });
                const yAxis = new SciChart.NumericAxis(wasmContext, {
                    axisTitle: "RESP",
                    autoRange: SciChart.EAutoRange.Always,
                    growBy: new SciChart.NumberRange(0.2, 0.2),
                    drawLabels: false,
                    drawMajorTickLines: false,
                    drawMinorTickLines: false,
                    drawMajorGridLines: false,
                    drawMinorGridLines: false
                });
                sciChartSurface.xAxes.add(xAxis);
                wireRangeReport(xAxis);
                sciChartSurface.yAxes.add(yAxis);

                const dataSeries = new SciChart.XyDataSeries(wasmContext, { fifoCapacity: 500000, containsNaN: true });
                dataSeriesRefs.current.rawResp = dataSeries;
                gapStateRef.current.rawResp = { surface: sciChartSurface, boxes: [] };

                const existingResp = dataRef.current['NOM_RESP'];
                if (existingResp && existingResp.x.length > 0) {
                    shadeGaps(gapStateRef.current.rawResp, appendSafe(dataSeries, existingResp.x, existingResp.y, gapBreakSecRef.current, 'resp'));
                }

                sciChartSurface.renderableSeries.add(new SciChart.FastLineRenderableSeries(wasmContext, {
                    dataSeries, stroke: getClinicalColor('NOM_RESP'), strokeThickness: 2
                }));

                sciChartSurface.chartModifiers.add(...getModifiers());

                const observer = new ResizeObserver(() => sciChartSurface?.invalidateElement());
                observer.observe(chartRespDiv.current);
                localObservers.push(observer);
                observersRef.current.push(observer);
                sciChartSurface.resumeUpdates();
            }
            // Other charts remain unchanged

            // The bounds effect ran before these surfaces existed.
            if (isMounted) localSurfaces.forEach(applyBounds);
        };

        initCharts();

        return () => {
            isMounted = false;
            
            // Clean up ONLY what this specific hook execution created 
            // to protect against React StrictMode double-invocations & race conditions.
            localSurfaces.forEach(s => {
                s.delete();
                boundsRef.current.delete(s);
                surfacesRef.current = surfacesRef.current.filter(ref => ref !== s);
            });
            localObservers.forEach(o => {
                o.disconnect();
                observersRef.current = observersRef.current.filter(ref => ref !== o);
            });
            
            // Clears mapping strictly on unmount so the live data pipeline
            // doesn't attempt to append data to an invalidated/deleted WebGL surface
            dataSeriesRefs.current = {};
            ecgBandRef.current = undefined;
            gapStateRef.current = {};
        }
    }, [showRawPleth, showEcg, showResp, verticalGroup]);

    // Follow the light/dark toggle: background, axis text and gridlines change, line colours stay.
    useEffect(() => {
        surfacesRef.current.forEach(surface => surface.applyTheme(sciChartTheme(colorMode)));
    }, [colorMode]);

    // Re-render axis labels when the Local/UTC toggle changes.
    // Formatting only: existing surfaces are invalidated, never recreated.
    useEffect(() => {
        surfacesRef.current.forEach(surface => refreshSurfaceTimeLabels(surface));
    }, [state.timeDisplay]);

    // Apply a range the windowed-replay controller requests (overview fit / window swap).
    useEffect(() => {
        const unsub = subscribeToViewRequest((min, max) => {
            suppressReportRef.current = true;
            surfacesRef.current.forEach(surface => {
                const xAxis = surface.xAxes.get(0);
                if (xAxis) xAxis.visibleRange = new SciChart.NumberRange(min, max);
            });
            setTimeout(() => { suppressReportRef.current = false; }, 0);
        });
        return () => unsub();
    }, [subscribeToViewRequest]);

    // DATA SUBSCRIPTION EFFECT
    useEffect(() => {
        const unsubscribe = subscribeToData((data) => {
            if (data === 'clear') {
                Object.values(dataSeriesRefs.current).forEach(ds => ds?.clear());
                ecgBandRef.current?.clear();
                Object.values(gapStateRef.current).forEach(st => {
                    st.boxes.forEach(b => { try { st.surface.annotations.remove(b); } catch { /* gone */ } });
                    st.boxes = [];
                });
                return;
            }

            if (state.status === 'Paused') return;

            const updateMap: Record<string, { x: number[], y: (number)[], lo: (number | null)[], hi: (number | null)[] }> = {};
            let maxTimestamp = 0;

            for (const rec of data) {
                if (!rec || rec.value === null) continue;
                if (!updateMap[rec.physio_id]) {
                    updateMap[rec.physio_id] = { x: [], y: [], lo: [], hi: [] };
                }
                updateMap[rec.physio_id].x.push(rec.time);
                updateMap[rec.physio_id].y.push(rec.value);
                if (rec.min !== undefined && rec.max !== undefined) {
                    updateMap[rec.physio_id].lo.push(rec.min);
                    updateMap[rec.physio_id].hi.push(rec.max);
                }
                if (rec.time > maxTimestamp) maxTimestamp = rec.time;
            }

            if (maxTimestamp > 0) {
                lastDataRef.current = { timestamp: maxTimestamp, receivedAt: Date.now() };
            }

            // Suspend WebGL redraws across all active surfaces to prevent render storms
            surfacesRef.current.forEach(s => s.suspendUpdates());

            // --- UPDATE PHYSIO ID FOR PLETH ---
            const plethData = updateMap['NOM_PLETH'];
            if (plethData && dataSeriesRefs.current.rawPleth) {
                shadeGaps(gapStateRef.current.rawPleth, appendSafe(dataSeriesRefs.current.rawPleth, plethData.x, plethData.y, gapBreakSecRef.current, 'pleth'));
            }

            // --- Append ECG data ---
            const ecgData = updateMap['NOM_ECG_ELEC_POTL_II'];
            if (ecgData && hasBand(ecgData) && ecgBandRef.current) {
                shadeGaps(gapStateRef.current.rawEcg, appendBandSafe(ecgBandRef.current, ecgData.x, ecgData.lo, ecgData.hi, gapBreakSecRef.current));
            } else if (ecgData && dataSeriesRefs.current.rawEcg) {
                shadeGaps(gapStateRef.current.rawEcg, appendSafe(dataSeriesRefs.current.rawEcg, ecgData.x, ecgData.y, gapBreakSecRef.current, 'ecg'));
            }

            // --- Append RESP data ---
            const respData = updateMap['NOM_RESP'];
            if (respData && dataSeriesRefs.current.rawResp) {
                shadeGaps(gapStateRef.current.rawResp, appendSafe(dataSeriesRefs.current.rawResp, respData.x, respData.y, gapBreakSecRef.current, 'resp'));
            }

            // Data-driven scroll for non-live sources (file replay / URL): the
            // continuous-scroll effect below only runs while Streaming, so without
            // this the replayed waveforms plot at their real timestamps but stay
            // off-screen — the chart looks empty even though the data is there.
            // A loaded session is positioned by the replay controller instead.
            const ds = dataSourceRef.current;
            if (maxTimestamp > 0 && autoScrollRef.current && state.status !== 'Streaming'
                && ds !== 'mqtt' && ds !== 'websocket' && !loadedSessionRef.current) {
                const windowSec = timeWindowRef.current * 60;
                surfacesRef.current.forEach(surface => {
                    const xAxis = surface.xAxes.get(0);
                    if (xAxis) xAxis.visibleRange = new SciChart.NumberRange(maxTimestamp - windowSec, maxTimestamp);
                });
            }

            // Batch flush the WebGL paints
            surfacesRef.current.forEach(s => s.resumeUpdates());
        });

        return () => unsubscribe();
    }, [state.status, subscribeToData]);

    // Continuous smooth scrolling effect to track live time window
    useEffect(() => {
        if (!state.autoScroll || state.status !== 'Streaming') return;

        const intervalId = setInterval(() => {
            const now = Date.now();
            if (lastDataRef.current) {
                const elapsedSeconds = (now - lastDataRef.current.receivedAt) / 1000;
                const virtualMax = lastDataRef.current.timestamp + elapsedSeconds;
                const timeWindowSeconds = state.timeWindow * 60;
                
                surfacesRef.current.forEach(surface => {
                    surface.suspendUpdates();
                    const xAxis = surface.xAxes.get(0);
                    if (xAxis) {
                        xAxis.visibleRange = new SciChart.NumberRange(virtualMax - timeWindowSeconds, virtualMax);
                    }
                    surface.resumeUpdates();
                });
            }
        }, 50);
        return () => clearInterval(intervalId);
    }, [state.autoScroll, state.status, state.timeWindow]);

    // 3. Recenter/Resize View when the time window slider changes while Auto-Scroll is OFF
    useEffect(() => {
        const timeWindowSeconds = state.timeWindow * 60;

        surfacesRef.current.forEach(surface => {
            const xAxis = surface.xAxes.get(0);
            if (!xAxis) return;
            
            surface.suspendUpdates();
            if (state.autoScroll) {
                const currentRange = xAxis.visibleRange;
                if (currentRange) {
                    xAxis.visibleRange = new SciChart.NumberRange(currentRange.max - timeWindowSeconds, currentRange.max);
                }
            } else {
                const currentRange = xAxis.visibleRange;
                if (currentRange && Math.abs(currentRange.diff - timeWindowSeconds) > 1) {
                    const middle = currentRange.min + currentRange.diff / 2;
                    xAxis.visibleRange = new SciChart.NumberRange(middle - timeWindowSeconds / 2, middle + timeWindowSeconds / 2);
                }
            }
            surface.resumeUpdates();
        });
    }, [state.timeWindow, state.autoScroll]);

    // Task 4: Dynamic Header Text for Upload / Replay tracking
    const getProgressText = (waveformId: WaveformId | null) => {
        if (state.status === 'Loading' && waveformId) {
            return ` - Upload Progress: ${state.uploadProgress[waveformId] || 0}%`;
        }
        if (state.status === 'Streaming' || state.status === 'Paused') {
            return ` - Played: ${state.replayProgress}%`;
        }
        return '';
    };

    return (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, mt: 2, width: '100%' }}>
            {showRawPleth && (
                <Paper sx={{ p: 2, height: 350, display: 'flex', flexDirection: 'column' }}>
                    <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1 }}>
                        <Typography variant="subtitle1" gutterBottom>Raw PLETH Waveform{getProgressText('Pleth')}</Typography>
                        <Typography variant="caption" sx={{ color: 'rgba(211,47,47,0.85)' }}>▦ {gapLegend}</Typography>
                    </Box>
                    <Box sx={{ position: 'relative', flexGrow: 1, minHeight: 0, display: 'flex' }}>
                        <div id="adv-chart-pleth" ref={chart1Div} style={{ flexGrow: 1, width: "100%", minHeight: 0 }} />
                        <ReplayOverlay />
                    </Box>
                </Paper>
            )}
            {showEcg && (
                <Paper sx={{ p: 2, height: 350, display: 'flex', flexDirection: 'column' }}>
                    <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1 }}>
                        <Typography variant="subtitle1" gutterBottom>Raw ECG Waveform</Typography>
                        <Typography variant="caption" sx={{ color: 'rgba(211,47,47,0.85)' }}>▦ {gapLegend}</Typography>
                    </Box>
                    <Box sx={{ position: 'relative', flexGrow: 1, minHeight: 0, display: 'flex' }}>
                        <div id="adv-chart-ecg" ref={chartEcgDiv} style={{ flexGrow: 1, width: "100%", minHeight: 0 }} />
                        <ReplayOverlay />
                    </Box>
                </Paper>
            )}
            {showResp && (
                <Paper sx={{ p: 2, height: 350, display: 'flex', flexDirection: 'column' }}>
                    <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1 }}>
                        <Typography variant="subtitle1" gutterBottom>Respiration Waveform{getProgressText('Resp')}</Typography>
                        <Typography variant="caption" sx={{ color: 'rgba(211,47,47,0.85)' }}>▦ {gapLegend}</Typography>
                    </Box>
                    <Box sx={{ position: 'relative', flexGrow: 1, minHeight: 0, display: 'flex' }}>
                        <div id="adv-chart-resp" ref={chartRespDiv} style={{ flexGrow: 1, width: "100%", minHeight: 0 }} />
                        <ReplayOverlay />
                    </Box>
                </Paper>
            )}
        </Box>
    );
};

export default AdvancedCharts;
