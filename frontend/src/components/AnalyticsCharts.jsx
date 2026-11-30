import React, { useState, useMemo } from 'react';

export default function AnalyticsCharts({ jobs = [], jobStats = {}, isLoading = false }) {
  const [hoveredLifespan, setHoveredLifespan] = useState(null);
  const [hoveredConfidence, setHoveredConfidence] = useState(null);
  const [hoveredRun, setHoveredRun] = useState(null);

  const aggregatedData = useMemo(() => {
    const allTracks = [];
    const runPerformance = [];

    const sortedJobs = [...jobs]
      .filter((j) => j.status === 'COMPLETED' && jobStats[j.id])
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

    sortedJobs.forEach((job, idx) => {
      const stats = jobStats[job.id];
      if (!stats) return;

      if (stats.fps && stats.fps > 0) {
        runPerformance.push({
          id: job.id,
          runIndex: idx + 1,
          shortId: job.id.slice(0, 6),
          fps: Number(stats.fps.toFixed(1)),
          tracks: stats.total_tracks || 0,
          date: new Date(job.created_at).toLocaleDateString(undefined, {
            month: 'short',
            day: 'numeric',
          }),
        });
      }

      if (Array.isArray(stats.tracks)) {
        stats.tracks.forEach((t) => allTracks.push(t));
      }
    });

    const lifespanBins = [
      { label: '1-15f', min: 1, max: 15, count: 0 },
      { label: '16-30f', min: 16, max: 30, count: 0 },
      { label: '31-60f', min: 31, max: 60, count: 0 },
      { label: '61-120f', min: 61, max: 120, count: 0 },
      { label: '121-240f', min: 121, max: 240, count: 0 },
      { label: '240f+', min: 241, max: Infinity, count: 0 },
    ];

    allTracks.forEach((track) => {
      const f = track.frames || 0;
      const bin = lifespanBins.find((b) => f >= b.min && f <= b.max);
      if (bin) bin.count += 1;
    });

    const confidenceBins = [
      { label: '20-35%', min: 0.2, max: 0.35, count: 0 },
      { label: '36-50%', min: 0.351, max: 0.5, count: 0 },
      { label: '51-65%', min: 0.501, max: 0.65, count: 0 },
      { label: '66-80%', min: 0.651, max: 0.8, count: 0 },
      { label: '81-95%', min: 0.801, max: 0.95, count: 0 },
      { label: '96-100%', min: 0.951, max: 1.0, count: 0 },
    ];

    let totalConf = 0;
    allTracks.forEach((track) => {
      const c = track.avg_confidence || 0;
      totalConf += c;
      const bin = confidenceBins.find((b) => c >= b.min && c <= b.max);
      if (bin) bin.count += 1;
    });

    const avgConfidence = allTracks.length > 0 ? (totalConf / allTracks.length) * 100 : 0;
    const avgFps =
      runPerformance.length > 0
        ? runPerformance.reduce((s, r) => s + r.fps, 0) / runPerformance.length
        : 0;

    return {
      totalTracks: allTracks.length,
      lifespanBins,
      confidenceBins,
      avgConfidence,
      runPerformance,
      avgFps,
    };
  }, [jobs, jobStats]);

  const { lifespanBins, confidenceBins, avgConfidence, runPerformance, avgFps, totalTracks } =
    aggregatedData;

  const maxLifespanCount = Math.max(1, ...lifespanBins.map((b) => b.count));
  const maxConfCount = Math.max(1, ...confidenceBins.map((b) => b.count));
  const maxFps = Math.max(5, ...runPerformance.map((r) => r.fps));

  if (totalTracks === 0 && runPerformance.length === 0) {
    if (!isLoading) return null;
    return (
      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <h2 style={{ fontSize: '1.1rem', fontWeight: 600, color: 'var(--text-primary)' }}>
              Tracking Analytics &amp; Performance
            </h2>
            <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginTop: '2px' }}>
              Identity persistence, detector confidence distribution, and per-run FPS throughput
            </p>
          </div>
          <span className="font-mono" style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
            Loading telemetry...
          </span>
        </div>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
            gap: '12px',
          }}
        >
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="glass-card glass-card-static"
              style={{
                padding: '16px 18px',
                height: '226px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--text-muted)',
                fontSize: '0.78rem',
              }}
            >
              <span className="font-mono">Loading chart...</span>
            </div>
          ))}
        </div>
      </div>
    );
  }

  const peakFps = runPerformance.length > 0 ? Math.max(...runPerformance.map((r) => r.fps)) : 0;

  return (
    <div>
      {/* Section Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
        <div>
          <h2 style={{ fontSize: '1.1rem', fontWeight: 600, color: 'var(--text-primary)' }}>
            Tracking Analytics &amp; Performance
          </h2>
          <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginTop: '2px' }}>
            Identity persistence, detector confidence distribution, and per-run FPS throughput
          </p>
        </div>
        <span className="font-mono" style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
          {totalTracks.toLocaleString()} identities analyzed
        </span>
      </div>

      {/* 3 Glassmorphic Analytics Cards */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
          gap: '12px',
        }}
      >
        {/* Chart 1: Track Lifespan Distribution */}
        <div className="glass-card kpi-card" style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '8px' }}>
            <span style={{ fontSize: '0.92rem', fontWeight: 500, color: 'var(--text-primary)' }}>
              Track Lifespan Distribution
            </span>
            <span className="font-mono" style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
              Frames
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ height: '124px', position: 'relative', display: 'flex', alignItems: 'flex-end', gap: '10px', paddingTop: '18px', borderBottom: '1px solid #1F1F23' }}>
              <div style={{ position: 'absolute', left: 0, right: 0, top: '33%', borderTop: '1px dashed #1F1F23', pointerEvents: 'none' }} />
              <div style={{ position: 'absolute', left: 0, right: 0, top: '66%', borderTop: '1px dashed #1F1F23', pointerEvents: 'none' }} />

              {lifespanBins.map((bin, idx) => {
                const heightPct = bin.count > 0 ? Math.max(8, Math.round((bin.count / maxLifespanCount) * 100)) : 0;
                const isHovered = hoveredLifespan === idx;
                const hasData = bin.count > 0;
                return (
                  <div
                    key={bin.label}
                    style={{
                      flex: 1,
                      height: '100%',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'flex-end',
                      alignItems: 'center',
                      cursor: 'pointer',
                      position: 'relative',
                    }}
                    onMouseEnter={() => setHoveredLifespan(idx)}
                    onMouseLeave={() => setHoveredLifespan(null)}
                  >
                    {isHovered && (
                      <div
                        className="font-mono"
                        style={{
                          position: 'absolute',
                          top: '-18px',
                          backgroundColor: '#000000',
                          border: '1px solid #3F3F46',
                          padding: '2px 6px',
                          borderRadius: '4px',
                          fontSize: '0.7rem',
                          color: 'var(--text-primary)',
                          whiteSpace: 'nowrap',
                          zIndex: 10,
                        }}
                      >
                        {bin.count} ({totalTracks ? ((bin.count / totalTracks) * 100).toFixed(0) : 0}%)
                      </div>
                    )}

                    {hasData && !isHovered && (
                      <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--accent-cyan)', fontWeight: 600, marginBottom: '4px' }}>
                        {bin.count}
                      </span>
                    )}

                    <div
                      style={{
                        width: '100%',
                        height: hasData ? `${heightPct}%` : '2px',
                        background: hasData
                          ? isHovered
                            ? 'linear-gradient(180deg, rgba(0, 229, 255, 0.95) 0%, rgba(0, 229, 255, 0.14) 100%)'
                            : 'linear-gradient(180deg, rgba(0, 229, 255, 0.85) 0%, rgba(0, 229, 255, 0.06) 100%)'
                          : '#1F1F23',
                        borderTop: hasData ? `2px solid ${isHovered ? '#67E8F9' : '#22E6FB'}` : 'none',
                        boxShadow: hasData
                          ? isHovered
                            ? '0 0 18px rgba(0, 229, 255, 0.35)'
                            : '0 0 12px rgba(0, 229, 255, 0.14)'
                          : 'none',
                        borderRadius: hasData ? '4px 4px 0 0' : '1px',
                        transition: 'all 0.18s ease',
                      }}
                    />
                  </div>
                );
              })}
            </div>

            <div style={{ display: 'flex', gap: '10px' }}>
              {lifespanBins.map((bin, idx) => (
                <div
                  key={bin.label}
                  className="font-mono"
                  style={{
                    flex: 1,
                    textAlign: 'center',
                    fontSize: '0.7rem',
                    color: hoveredLifespan === idx ? 'var(--text-primary)' : 'var(--text-muted)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {bin.label}
                </div>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.76rem', color: 'var(--text-secondary)', borderTop: '1px solid #1F1F23', paddingTop: '8px' }}>
            <span>
              Lost early (&lt;30f): <span className="font-mono" style={{ color: 'var(--text-primary)' }}>{lifespanBins[0].count + lifespanBins[1].count}</span>
            </span>
            <span>
              Stable (&gt;60f): <span className="font-mono" style={{ color: 'var(--accent-emerald)' }}>{lifespanBins.slice(3).reduce((s, b) => s + b.count, 0)}</span>
            </span>
          </div>
        </div>

        {/* Chart 2: Detection Confidence Spread */}
        <div className="glass-card kpi-card" style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
            <span style={{ fontSize: '0.92rem', fontWeight: 500, color: 'var(--text-primary)' }}>
              Detection Confidence Spread
            </span>
            <span className="badge badge-emerald">
              Avg {avgConfidence.toFixed(1)}%
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ height: '124px', position: 'relative', display: 'flex', alignItems: 'flex-end', gap: '10px', paddingTop: '18px', borderBottom: '1px solid #1F1F23' }}>
              <div style={{ position: 'absolute', left: 0, right: 0, top: '33%', borderTop: '1px dashed #1F1F23', pointerEvents: 'none' }} />
              <div style={{ position: 'absolute', left: 0, right: 0, top: '66%', borderTop: '1px dashed #1F1F23', pointerEvents: 'none' }} />

              {confidenceBins.map((bin, idx) => {
                const heightPct = bin.count > 0 ? Math.max(8, Math.round((bin.count / maxConfCount) * 100)) : 0;
                const isHovered = hoveredConfidence === idx;
                const hasData = bin.count > 0;
                return (
                  <div
                    key={bin.label}
                    style={{
                      flex: 1,
                      height: '100%',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'flex-end',
                      alignItems: 'center',
                      cursor: 'pointer',
                      position: 'relative',
                    }}
                    onMouseEnter={() => setHoveredConfidence(idx)}
                    onMouseLeave={() => setHoveredConfidence(null)}
                  >
                    {isHovered && (
                      <div
                        className="font-mono"
                        style={{
                          position: 'absolute',
                          top: '-18px',
                          backgroundColor: '#000000',
                          border: '1px solid #3F3F46',
                          padding: '2px 6px',
                          borderRadius: '4px',
                          fontSize: '0.7rem',
                          color: 'var(--text-primary)',
                          whiteSpace: 'nowrap',
                          zIndex: 10,
                        }}
                      >
                        {bin.count} tracks
                      </div>
                    )}

                    {hasData && !isHovered && (
                      <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--accent-emerald)', fontWeight: 600, marginBottom: '4px' }}>
                        {bin.count}
                      </span>
                    )}

                    <div
                      style={{
                        width: '100%',
                        height: hasData ? `${heightPct}%` : '2px',
                        background: hasData
                          ? isHovered
                            ? 'linear-gradient(180deg, rgba(16, 185, 129, 0.95) 0%, rgba(16, 185, 129, 0.14) 100%)'
                            : 'linear-gradient(180deg, rgba(16, 185, 129, 0.85) 0%, rgba(16, 185, 129, 0.06) 100%)'
                          : '#1F1F23',
                        borderTop: hasData ? `2px solid ${isHovered ? '#6EE7B7' : '#34D399'}` : 'none',
                        boxShadow: hasData
                          ? isHovered
                            ? '0 0 18px rgba(16, 185, 129, 0.35)'
                            : '0 0 12px rgba(16, 185, 129, 0.14)'
                          : 'none',
                        borderRadius: hasData ? '4px 4px 0 0' : '1px',
                        transition: 'all 0.18s ease',
                      }}
                    />
                  </div>
                );
              })}
            </div>

            <div style={{ display: 'flex', gap: '10px' }}>
              {confidenceBins.map((bin, idx) => (
                <div
                  key={bin.label}
                  className="font-mono"
                  style={{
                    flex: 1,
                    textAlign: 'center',
                    fontSize: '0.68rem',
                    color: hoveredConfidence === idx ? 'var(--text-primary)' : 'var(--text-muted)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {bin.label}
                </div>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.76rem', color: 'var(--text-secondary)', borderTop: '1px solid #1F1F23', paddingTop: '8px' }}>
            <span>
              High conf (&gt;65%): <span className="font-mono" style={{ color: 'var(--accent-emerald)' }}>{confidenceBins.slice(3).reduce((s, b) => s + b.count, 0)}</span>
            </span>
            <span>
              Threshold: <span className="font-mono" style={{ color: 'var(--text-primary)' }}>&ge; 0.25</span>
            </span>
          </div>
        </div>

        {/* Chart 3: FPS Throughput Trend */}
        <div className="glass-card kpi-card" style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '8px' }}>
            <span style={{ fontSize: '0.92rem', fontWeight: 500, color: 'var(--text-primary)' }}>
              FPS Throughput per Run
            </span>
            <span className="font-mono" style={{ fontSize: '0.74rem', color: 'var(--text-secondary)' }}>
              Mean {avgFps.toFixed(1)} FPS
            </span>
          </div>

          <div style={{ height: '146px', position: 'relative', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
            {runPerformance.length === 0 ? (
              <div className="font-mono" style={{ fontSize: '0.78rem', color: 'var(--text-muted)', textAlign: 'center', paddingTop: '48px' }}>
                Complete a tracking run to view FPS throughput.
              </div>
            ) : runPerformance.length === 1 ? (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
                <span className="font-mono" style={{ fontSize: '1.75rem', fontWeight: 600, color: '#00DDF5' }}>
                  {runPerformance[0].fps} FPS
                </span>
                <span className="font-mono" style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '4px' }}>
                  Run #{runPerformance[0].shortId} · {runPerformance[0].date}
                </span>
              </div>
            ) : (
              <>
                <div style={{ height: '124px', position: 'relative', borderBottom: '1px solid #1F1F23' }}>
                  <svg width="100%" height="100%" viewBox="0 0 300 112" preserveAspectRatio="none" style={{ overflow: 'visible' }}>
                    {/* Subtle horizontal gridlines */}
                    <line x1="0" y1="36" x2="300" y2="36" stroke="#1F1F23" strokeDasharray="3 3" strokeWidth="1" />
                    <line x1="0" y1="74" x2="300" y2="74" stroke="#1F1F23" strokeDasharray="3 3" strokeWidth="1" />

                    {/* Mean FPS reference line */}
                    {(() => {
                      const avgY = 104 - (avgFps / (maxFps * 1.15)) * 92;
                      return (
                        <line
                          x1="0"
                          y1={avgY}
                          x2="300"
                          y2={avgY}
                          stroke="#3F3F46"
                          strokeDasharray="4 4"
                          strokeWidth="1"
                        />
                      );
                    })()}

                    {/* Line + clear circular vertices */}
                    {(() => {
                      const coords = runPerformance.map((r, i) => ({
                        ...r,
                        x: (i / (runPerformance.length - 1)) * 284 + 8,
                        y: 104 - (r.fps / (maxFps * 1.15)) * 92,
                      }));
                      const polyPoints = coords.map((c) => `${c.x},${c.y}`).join(' ');

                      return (
                        <>
                          <polyline
                            fill="none"
                            stroke="#00DDF5"
                            strokeWidth="1.75"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            points={polyPoints}
                          />
                          {coords.map((c, i) => {
                            const isHovered = hoveredRun === i;
                            return (
                              <circle
                                key={c.id}
                                cx={c.x}
                                cy={c.y}
                                r={isHovered ? 5 : 3.5}
                                fill="#00DDF5"
                                stroke="#000000"
                                strokeWidth="1.5"
                                style={{ cursor: 'pointer' }}
                                onMouseEnter={() => setHoveredRun(i)}
                                onMouseLeave={() => setHoveredRun(null)}
                              />
                            );
                          })}
                        </>
                      );
                    })()}
                  </svg>

                  {hoveredRun !== null && runPerformance[hoveredRun] && (
                    <div
                      className="font-mono"
                      style={{
                        position: 'absolute',
                        top: '0',
                        right: '0',
                        backgroundColor: '#000000',
                        border: '1px solid #3F3F46',
                        padding: '2px 8px',
                        borderRadius: '4px',
                        fontSize: '0.7rem',
                        color: 'var(--text-primary)',
                        zIndex: 10,
                      }}
                    >
                      Run #{runPerformance[hoveredRun].runIndex} ({runPerformance[hoveredRun].date}): {runPerformance[hoveredRun].fps} FPS
                    </div>
                  )}
                </div>

                {/* X-Axis Sequential Run Labels */}
                <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: '4px' }}>
                  <span className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                    Run #1 ({runPerformance[0].date})
                  </span>
                  <span className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                    {runPerformance.length} sequential runs
                  </span>
                  <span className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                    Run #{runPerformance.length} ({runPerformance[runPerformance.length - 1].date})
                  </span>
                </div>
              </>
            )}
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.76rem', color: 'var(--text-secondary)', borderTop: '1px solid #1F1F23', paddingTop: '8px' }}>
            <span>
              Completed runs: <span className="font-mono" style={{ color: 'var(--text-primary)' }}>{runPerformance.length}</span>
            </span>
            <span>
              Peak: <span className="font-mono" style={{ color: '#00DDF5' }}>{peakFps.toFixed(1)} FPS</span>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
