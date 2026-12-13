// ─────────── Timeline ───────────
// All channel rows share one horizontal time axis whose width represents
// `tMax = max(channel total_duration over all channels)`. Channels
// shorter than tMax show blank tail space.
// Every channel shares the broadcast clock but loops on its own length,
// so each row has its own playhead at `(elapsed + offset) % channel_total`,
// where `offset` is that channel's saved scrub offset.
//
// Two interaction modes, driven by the global pause:
//   - Playing: dragging across a row scrubs that channel only. Clip
//     drag/drop, library drops and right-click eject are locked.
//   - Paused: rows are editable (drag to reorder/move, drop from the
//     library, right-click to eject); scrubbing is off.
//
// Playlist entries arrive from the server (filename-based, schema v4
// central) and are decorated client-side into:
//   { filename, displayName, durationSec, fileType, _uid }
// where _uid is a client-side counter we attach for stable React keys
// and displayName is the basename of `filename` for UI labels. Each
// entry plays exactly once per loop iteration; users drag a clip in
// twice to repeat it.

const PX_PER_MAJOR_TICK = 200;    // visual density: each major tick spans 200px
const MIN_ROW_WIDTH_PX  = 600;    // minimum row width when content is shorter than one tick
const HEADER_PX = 180;            // must match CSS .tl-chan-cell width
const TMAX_FALLBACK_S = 60;       // when no channel has content (rare)
const TIMELINE_SCALE_FALLBACK = 15;   // minutes per major tick if prop is missing

function fmtTickLabel(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h) return `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
  if (m) return `${m}:${String(s).padStart(2,'0')}`;
  return `${s}s`;
}

function ChannelTimeline({
  channels, playlists, positionsByChannel, currentChannel,
  broadcastElapsedSec,
  mountRoot, onSavePlaylist, onMovePoolFileToChannel, renderChannelHeader,
  timelineScale, onTimelineScaleChange, paused, channelOffsets, onSeekChannel,
}) {
  const dragRef = React.useRef(null);
  const [clipMenu, setClipMenu] = React.useState(null);
  const [rulerMenu, setRulerMenu] = React.useState(null);
  // Active per-row scrub while playing. Null when idle.
  // { ch, totalSec, rowEl, posSec } — `rowEl` is the .tl-row being
  // scrubbed; `posSec` is the live cursor position in that channel's loop.
  const [scrub, setScrub] = React.useState(null);
  const editable = !!paused;

  React.useEffect(() => {
    if (!clipMenu && !rulerMenu) return;
    const close = () => { setClipMenu(null); setRulerMenu(null); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    window.addEventListener('mousedown', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [clipMenu, rulerMenu]);

  // Pool drag bridge — VideoPoolSidebar fires an onDragStart that calls
  // window.__poolDragBridge with the file payload, which we stash here.
  React.useEffect(() => {
    window.__poolDragBridge = (payload) => { dragRef.current = payload; };
    return () => { delete window.__poolDragBridge; };
  }, []);

  // Per-channel total durations and tMax.
  const channelTotals = React.useMemo(() => {
    const out = {};
    for (const ch of channels) {
      const items = playlists[ch.num] || [];
      // ROM entries have durationSec=0; sum naturally excludes them so
      // ROM-only channels stay total=0 and don't drive tMax.
      out[ch.num] = items.reduce((a, e) => a + (e.durationSec || 0), 0);
    }
    return out;
  }, [channels, playlists]);

  const tMax = React.useMemo(() => {
    let m = 0;
    for (const ch of channels) {
      if (channelTotals[ch.num] > m) m = channelTotals[ch.num];
    }
    return m;
  }, [channels, channelTotals]);

  const effectiveTMax = tMax > 0 ? tMax : TMAX_FALLBACK_S;
  // User-selected zoom: each major tick spans `timelineScale` minutes
  // and a fixed PX_PER_MAJOR_TICK on screen. Block widths derive from
  // pxPerSec so they stay time-accurate at every scale.
  const scaleMin = (typeof timelineScale === 'number' && timelineScale > 0)
    ? timelineScale : TIMELINE_SCALE_FALLBACK;
  const tickStep = scaleMin * 60;                          // seconds between ticks
  const pxPerSec = PX_PER_MAJOR_TICK / tickStep;
  const totalPx = Math.max(MIN_ROW_WIDTH_PX, effectiveTMax * pxPerSec);

  // Ruler ticks — one tick per chosen interval, plus a final cap at tMax.
  const ticks = React.useMemo(() => {
    const out = [];
    for (let s = 0; s <= effectiveTMax; s += tickStep) out.push(s);
    return out;
  }, [effectiveTMax, tickStep]);

  const elapsedSafe = (typeof broadcastElapsedSec === 'number'
                       && isFinite(broadcastElapsedSec))
    ? Math.max(0, broadcastElapsedSec) : 0;

  // Cursor x within a row → position in that channel's loop, clamped to
  // the channel's content (the blank tail past it maps to the last frame).
  const rowPosFromEvent = (clientX, rowEl, totalSec) => {
    const rect = rowEl.getBoundingClientRect();
    const sec = (clientX - rect.left) / pxPerSec;
    return Math.max(0, Math.min(totalSec - 0.5, sec));
  };

  const onRowMouseDown = (e, chanNum) => {
    if (editable || e.button !== 0) return;
    const totalSec = channelTotals[chanNum] || 0;
    if (totalSec <= 0) return;
    e.preventDefault();
    const rowEl = e.currentTarget;
    setScrub({
      ch: chanNum, totalSec, rowEl,
      posSec: rowPosFromEvent(e.clientX, rowEl, totalSec),
    });
  };

  const scrubRef = React.useRef(null);
  scrubRef.current = scrub;
  const scrubActive = !!scrub;
  React.useEffect(() => {
    if (!scrubActive) return;
    const onMove = (ev) => {
      setScrub(s => (s ? {
        ...s, posSec: rowPosFromEvent(ev.clientX, s.rowEl, s.totalSec),
      } : s));
    };
    const onUp = () => {
      const s = scrubRef.current;
      setScrub(null);
      if (s && onSeekChannel) onSeekChannel(s.ch, s.posSec, s.totalSec);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [scrubActive, onSeekChannel, pxPerSec]);

  // Resuming/pausing mid-scrub cancels the scrub.
  React.useEffect(() => { setScrub(null); }, [paused]);

  const onDragOverRow = (e, chanNum, items) => {
    e.preventDefault();
    if (!editable) {
      e.dataTransfer.dropEffect = 'none';
      return;
    }
    const d = dragRef.current;
    if (!d) return;
    const draggingNes = d.fileType === 'nes';
    const rowHasContent = items.length > 0;
    if (draggingNes && rowHasContent
        && !(d.source === 'timeline' && d.originChan === chanNum)) {
      e.dataTransfer.dropEffect = 'none';
      return;
    }
    const rowHasNes = items.some(i => i.fileType === 'nes');
    if (!draggingNes && rowHasNes) {
      e.dataTransfer.dropEffect = 'none';
      return;
    }
    e.dataTransfer.dropEffect = d.source === 'pool' ? 'copy' : 'move';
  };

  const computeDropIndex = (e, rowEl, items) => {
    const rect = rowEl.getBoundingClientRect();
    const x = e.clientX - rect.left;
    let acc = 0;
    for (let i = 0; i < items.length; i++) {
      const w = clipPxWidth(items[i], pxPerSec);
      if (x < acc + w / 2) return i;
      acc += w;
    }
    return items.length;
  };

  const onDropRow = async (e, chanNum) => {
    e.preventDefault();
    if (!editable) {
      dragRef.current = null;
      return;
    }
    const d = dragRef.current;
    if (!d) return;
    const items = playlists[chanNum] || [];
    const draggingNes = d.fileType === 'nes';
    const rowHasNes = items.some(i => i.fileType === 'nes');
    // ROM cap of 1 per row — UI-side rule. Backend stays lenient.
    if (draggingNes && items.length > 0
        && !(d.source === 'timeline' && d.originChan === chanNum)) {
      dragRef.current = null;
      return;
    }
    if (!draggingNes && rowHasNes) {
      dragRef.current = null;
      return;
    }
    const idx = computeDropIndex(e, e.currentTarget, items);

    if (d.source === 'pool') {
      onMovePoolFileToChannel(chanNum, d.poolItem, idx);
    } else {
      onSavePlaylist(d.originChan, chanNum, d.originUid, idx);
    }
    dragRef.current = null;
  };

  return (
    <div className="tl-wrap">
      <div className="tl-scroll">
        <div className="tl-inner" style={{ width: HEADER_PX + totalPx + 80 }}>
          <div className="tl-ruler">
            <div className="tl-ruler-corner" />
            <div
              className="tl-ruler-ticks"
              style={{ width: totalPx }}
              onContextMenu={(e) => {
                e.preventDefault();
                setRulerMenu({ x: e.clientX, y: e.clientY });
              }}>
              {ticks.map(s => (
                <div
                  key={s}
                  className="tl-tick hour"
                  style={{ left: s * pxPerSec }}>
                  <span className="tl-tick-label">{fmtTickLabel(s)}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="tl-rows-wrap" style={{ position: 'relative' }}>
            {channels.map(ch => {
              const items = playlists[ch.num] || [];
              const isNesRow = items.some(i => i.fileType === 'nes');
              const drag = dragRef.current;
              let dragInvalid = false;
              const dragLocked = !editable && !!drag;
              if (editable && drag && drag.fileType !== undefined) {
                const draggingNes = drag.fileType === 'nes';
                if (draggingNes && items.length > 0
                    && !(drag.source === 'timeline' && drag.originChan === ch.num)) {
                  dragInvalid = true;
                } else if (!draggingNes && isNesRow) {
                  dragInvalid = true;
                }
              }
              const isCurrent = ch.num === currentChannel;
              const palette = (window.CHANNEL_COLORS || {})[ch.num];

              return (
                <div key={ch.num} className={`tl-row-wrap${isCurrent ? ' is-current' : ''}`}>
                  {renderChannelHeader && renderChannelHeader(ch.num)}
                  <div
                    className={`tl-row${isNesRow ? ' nes-row' : ''}${dragInvalid ? ' drop-invalid' : ''}${dragLocked ? ' drop-locked' : ''}${editable ? ' edit-mode' : ' scrub-mode'}${scrub && scrub.ch === ch.num ? ' is-scrubbing' : ''}`}
                    style={{ width: totalPx }}
                    onMouseDown={(e) => onRowMouseDown(e, ch.num)}
                    onDragOver={(e) => onDragOverRow(e, ch.num, items)}
                    onDrop={(e) => onDropRow(e, ch.num)}>
                    {items.map((entry, i) => {
                      const isNesClip = entry.fileType === 'nes';
                      const w = isNesClip ? totalPx : clipPxWidth(entry, pxPerSec);
                      return (
                        <ClipBlock
                          key={entry._uid || `${entry.displayName}-${i}`}
                          entry={entry}
                          width={w}
                          isNes={isNesClip}
                          colorStripe={palette ? palette.stripe : null}
                          colorBg={palette ? palette.bg : null}
                          editable={editable}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            if (!editable) return;
                            setClipMenu({
                              x: e.clientX, y: e.clientY,
                              entry, chan: ch.num,
                            });
                          }}
                          onDragStart={(e) => {
                            dragRef.current = {
                              source: 'timeline',
                              originChan: ch.num,
                              originUid: entry._uid,
                              fileType: entry.fileType,
                            };
                            e.dataTransfer.effectAllowed = 'move';
                            e.dataTransfer.setData('text/plain', entry.displayName);
                          }}
                        />
                      );
                    })}
                    {items.length === 0 && (
                      <div className="tl-empty">— DROP CLIPS HERE —</div>
                    )}
                    {channelTotals[ch.num] > 0 && (
                      <RowPlayhead
                        posSec={scrub && scrub.ch === ch.num
                          ? scrub.posSec
                          : (elapsedSafe + (channelOffsets[ch.num] || 0))
                            % channelTotals[ch.num]}
                        pxPerSec={pxPerSec}
                        scrubbing={!!scrub && scrub.ch === ch.num}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {clipMenu && (
        <ClipContextMenu
          x={clipMenu.x}
          y={clipMenu.y}
          entry={clipMenu.entry}
          chan={clipMenu.chan}
          onRemove={() => {
            onSavePlaylist(clipMenu.chan, null, clipMenu.entry._uid, null);
            setClipMenu(null);
          }}
          onClose={() => setClipMenu(null)}
        />
      )}

      {rulerMenu && (
        <RulerContextMenu
          x={rulerMenu.x}
          y={rulerMenu.y}
          value={scaleMin}
          options={window.TIMELINE_SCALE_OPTIONS || [5, 15, 30, 60]}
          onPick={(m) => onTimelineScaleChange && onTimelineScaleChange(m)}
          onClose={() => setRulerMenu(null)}
        />
      )}
    </div>
  );
}

// Per-channel playhead at `posSec` within the channel's loop. When the
// position moves backwards (loop wrap or a seek), bump a key so React
// remounts the element instead of animating backwards across the row.
function RowPlayhead({ posSec, pxPerSec, scrubbing }) {
  const prevRef = React.useRef(posSec);
  const wrapKeyRef = React.useRef(0);
  if (!scrubbing && posSec < prevRef.current - 0.001) {
    wrapKeyRef.current += 1;
  }
  prevRef.current = posSec;
  return (
    <div
      key={wrapKeyRef.current}
      className={`tl-playhead-row-live${scrubbing ? ' is-scrubbing' : ''}`}
      style={{ left: posSec * pxPerSec }}>
      <div className="tl-playhead-row-live-line" />
    </div>
  );
}

function clipPxWidth(entry, pxPerSec) {
  // Each entry plays exactly once per loop iteration; repetition is
  // encoded by adding the same filename twice. Width is just duration.
  const dur = entry.durationSec || 0;
  return Math.max(8, dur * pxPerSec);
}

function ClipBlock({ entry, width, isNes, colorStripe, colorBg, editable, onContextMenu, onDragStart }) {
  const tooSmall = width < 60;
  if (isNes) {
    return (
      <div
        className="clip clip-nes"
        draggable={editable}
        onDragStart={editable ? onDragStart : undefined}
        onContextMenu={onContextMenu}
        style={{ width }}
        title={editable
          ? `${entry.displayName} — interactive ROM (right-click to eject)`
          : `${entry.displayName} — interactive ROM (pause to edit)`}>
        <div className="clip-nes-body">
          <span className="clip-nes-badge">NES</span>
          <span className="clip-nes-name">{entry.displayName}</span>
          <span className="clip-nes-tag">INTERACTIVE · FULL CHANNEL</span>
        </div>
      </div>
    );
  }
  const style = { width };
  if (colorStripe) style['--clip-stripe'] = colorStripe;
  if (colorBg) style['--clip-bg'] = colorBg;
  return (
    <div
      className="clip"
      draggable={editable}
      onDragStart={editable ? onDragStart : undefined}
      onContextMenu={onContextMenu}
      style={style}
      title={`${entry.displayName} — ${fmtDur(entry.durationSec)}`}>
      <div className="clip-stripe" />
      <div className="clip-body">
        {!tooSmall && <div className="clip-name">{entry.displayName}</div>}
        {!tooSmall && (
          <div className="clip-dur">{fmtDur(entry.durationSec)}</div>
        )}
        {tooSmall && <div className="clip-mini">{fmtDur(entry.durationSec)}</div>}
      </div>
    </div>
  );
}

function ClipContextMenu({ x, y, entry, chan, onRemove, onClose }) {
  const ref = React.useRef(null);
  const [pos, setPos] = React.useState({ left: x, top: y });

  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    let left = x, top = y;
    if (left + rect.width + 4 > window.innerWidth) left = window.innerWidth - rect.width - 4;
    if (top + rect.height + 4 > window.innerHeight) top = window.innerHeight - rect.height - 4;
    if (left < 4) left = 4;
    if (top < 4) top = 4;
    setPos({ left, top });
  }, [x, y]);

  return (
    <div
      ref={ref}
      className="pool-ctx"
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}>
      <div className="pool-ctx-hd">
        <span className="pool-ctx-icon">▸</span>
        <span className="pool-ctx-title" title={entry.displayName}>{entry.displayName}</span>
      </div>
      <div className="pool-ctx-meta">
        CH {String(chan).padStart(2,'0')} · {entry.fileType === 'nes' ? 'NES ROM' : fmtDur(entry.durationSec)}
      </div>
      <div className="pool-ctx-sep" />
      <button className="pool-ctx-item danger" onClick={onRemove}>
        <span className="pool-ctx-key">×</span>
        <span>EJECT</span>
        <span className="pool-ctx-hint">DEL</span>
      </button>
      <div className="pool-ctx-sep" />
      <button className="pool-ctx-item subtle" onClick={onClose}>
        <span className="pool-ctx-key">×</span>
        <span>CANCEL</span>
        <span className="pool-ctx-hint">ESC</span>
      </button>
    </div>
  );
}

function RulerContextMenu({ x, y, value, options, onPick, onClose }) {
  const ref = React.useRef(null);
  const [pos, setPos] = React.useState({ left: x, top: y });

  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    let left = x, top = y;
    if (left + rect.width + 4 > window.innerWidth) left = window.innerWidth - rect.width - 4;
    if (top + rect.height + 4 > window.innerHeight) top = window.innerHeight - rect.height - 4;
    if (left < 4) left = 4;
    if (top < 4) top = 4;
    setPos({ left, top });
  }, [x, y]);

  return (
    <div
      ref={ref}
      className="pool-ctx tl-scale-ctx"
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}>
      <div className="pool-ctx-hd">
        <span className="pool-ctx-icon">▸</span>
        <span className="pool-ctx-title">TIMELINE SCALE</span>
      </div>
      <div className="pool-ctx-sep" />
      {options.map(m => {
        const active = m === value;
        return (
          <button
            key={m}
            className={`pool-ctx-item${active ? ' on' : ''}`}
            onClick={() => { onPick(m); onClose(); }}>
            <span className="pool-ctx-key">{active ? '●' : ' '}</span>
            <span>{m === 60 ? '1 HOUR' : `${m} MIN`}</span>
          </button>
        );
      })}
    </div>
  );
}

window.ChannelTimeline = ChannelTimeline;
