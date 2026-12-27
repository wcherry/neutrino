import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Badges, Cover } from './Cover';
import { COLUMNS, CELL, GAP, GridLayout, VIEW } from './gridLayout';
import { monthOf, type Item, type Timeline } from './model';
import type { Pictures } from './pictures';
import { isPointing, useKeys } from './ui';

export interface Reveal { id: string }

const Cell = memo(function Cell({ pictures, item, index, x, y, focused, onHover, onPick }: { pictures: Pictures; item: Item; index: number; x: number; y: number; focused: boolean; onHover: (i: number) => void; onPick: (i: number) => void }) {
  return (
    <div className={focused ? 'cell focused' : 'cell'} style={{ transform: `translate(${x}px, ${y}px)` }} onMouseEnter={() => onHover(index)} onMouseMove={() => onHover(index)} onClick={() => onPick(index)}>
      <div className="tile"><Cover pictures={pictures} item={item} /><Badges item={item} /></div>
    </div>
  );
});

/** Every month down the left, and its photos. `reveal` is the photo the viewer was left on. */
export function Grid({ pictures, timeline, title, notice, active, reveal, onOpen, onBack }: { pictures: Pictures; timeline: Timeline; title: string; notice: string | null; active: boolean; reveal: Reveal | null; onOpen: (index: number) => void; onBack: () => void }) {
  const layout = useMemo(() => new GridLayout(timeline), [timeline]);
  const [index, setIndex] = useState(0);
  /** The month focused on the left, or null while the focus is among the photos. */
  const [rail, setRail] = useState<number | null>(null);
  /** In half-screens: a step this large is redrawn, not every pixel. */
  const [half, setHalf] = useState(0);
  const scroller = useRef<HTMLDivElement>(null), months = useRef<HTMLDivElement>(null);
  const month = monthOf(timeline, index);

  const go = useCallback((to: number, smooth: boolean) => {
    setIndex(to);
    scroller.current?.scrollTo({ top: layout.scrollFor(to), behavior: smooth ? 'smooth' : 'instant' });
  }, [layout]);

  // A refresh can put photos before this one: it keeps its place on the screen, or what is now there takes it.
  const before = useRef(layout);
  useLayoutEffect(() => {
    const old = before.current;
    if (old === layout) return;
    before.current = layout;
    const id = old.timeline.photos[index]?.id, found = timeline.photos.findIndex((p) => p.id === id);
    const to = found >= 0 ? found : Math.min(index, timeline.photos.length - 1);
    setIndex(to);
    setRail((r) => (r === null ? null : monthOf(timeline, to)));
    if (scroller.current) scroller.current.scrollTop += layout.top(to) - old.top(index);
  }, [layout, timeline, index]);

  const revealed = useRef(reveal);
  useLayoutEffect(() => {
    if (!reveal || revealed.current === reveal) return;
    revealed.current = reveal;
    const at = timeline.photos.findIndex((p) => p.id === reveal.id);
    if (at >= 0 && at !== index) go(at, false);
  }, [reveal, timeline, index, go]);

  // The list on the left follows the photos, but holds still while someone is choosing with the pointer.
  const marked = rail ?? month;
  useEffect(() => {
    const list = months.current, entry = list?.children[marked] as HTMLElement | undefined;
    if (list && entry && !isPointing()) list.scrollTop = entry.offsetTop - list.clientHeight / 3;
  }, [marked]);

  const chooseMonth = (m: number) => { setRail(null); go(timeline.months[m].start, false); };
  useKeys(active, (key, held) => {
    if (key === 'back') return onBack();
    if (rail !== null) {
      if (key === 'up') setRail(Math.max(0, rail - 1));
      else if (key === 'down') setRail(Math.min(timeline.months.length - 1, rail + 1));
      else if (key === 'ok') chooseMonth(rail);
      else if (key === 'right') { setRail(null); go(index, false); }
      return;
    }
    if (key === 'ok') return onOpen(index);
    if (key === 'play' || key === 'pause') return;
    const to = layout.step(index, key);
    if (to !== null) go(to, !held);
    else if (key === 'left') setRail(month);
  });

  const latest = useRef(onOpen);
  latest.current = onOpen;
  const hover = useCallback((i: number) => { if (isPointing()) { setRail(null); setIndex(i); } }, []);
  const pick = useCallback((i: number) => { setRail(null); setIndex(i); latest.current(i); }, []);

  const from = half * (VIEW / 2) - VIEW / 2, shown = layout.within(from, from + VIEW * 2.5), cells = [];
  for (let i = shown.first; i <= shown.last; i++) {
    const photo = timeline.photos[i];
    cells.push(<Cell key={photo.id} pictures={pictures} item={photo} index={i} x={layout.column(i) * (CELL + GAP)} y={layout.top(i)} focused={rail === null && i === index} onHover={hover} onPick={pick} />);
  }
  return (
    <main className="library">
      <nav>
        <h2>{title}</h2>
        {notice && <p className="dim">{notice}</p>}
        <div className="months" ref={months}>
          {timeline.months.map((m, i) => (
            <div key={m.key} className={`month${i === month ? ' current' : ''}${i === rail ? ' focused' : ''}`} onMouseMove={() => { if (isPointing()) setRail(i); }} onClick={() => chooseMonth(i)}>{m.title}</div>
          ))}
        </div>
      </nav>
      <div className="grid" ref={scroller} onScroll={(e) => setHalf(Math.floor(e.currentTarget.scrollTop / (VIEW / 2)))}>
        <div style={{ height: layout.height, width: COLUMNS * (CELL + GAP) }}>
          {shown.months.map((m) => <div key={timeline.months[m].key} className="monthTitle" style={{ transform: `translateY(${layout.tops[m]}px)` }}>{timeline.months[m].title}<span>{timeline.months[m].subtitle}</span></div>)}
          {cells}
        </div>
      </div>
    </main>
  );
}
