import { useEffect, useRef, type ReactNode } from 'react';

/** The remote's keys. LG sends some by number alone, Back among them; Escape stands in for it on a computer. */
export type Key = 'left' | 'right' | 'up' | 'down' | 'ok' | 'back' | 'play' | 'pause';
const CODES: Record<number, Key> = { 461: 'back', 415: 'play', 19: 'pause' };
const KEYS: Record<string, Key> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', Enter: 'ok', Escape: 'back' };

/**
 * Whether the pointer was the last thing used. Content scrolling under a pointer that is lying still
 * also "enters" things, and would take the focus from someone pressing arrows.
 */
let pointing = false;
let last = '';
export const isPointing = () => pointing;
window.addEventListener('keydown', () => { pointing = false; }, true);
window.addEventListener('wheel', () => { pointing = true; }, { capture: true, passive: true });
window.addEventListener('pointermove', (e) => { const at = `${e.screenX},${e.screenY}`; if (at !== last) { last = at; pointing = true; } }, true);

/** While `active`, every key goes to `on`; `held` for the repeats of one kept down. */
export function useKeys(active: boolean, on: (key: Key, held: boolean) => void): void {
  const handler = useRef(on);
  handler.current = on;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const key = CODES[e.keyCode] ?? KEYS[e.key];
      if (!key) return;
      // A held OK would open what it had just opened, and a held Back leave the app.
      if (e.repeat && (key === 'ok' || key === 'back')) { e.preventDefault(); return; }
      if (key !== 'ok' || !(document.activeElement instanceof HTMLButtonElement)) e.preventDefault();
      handler.current(key, e.repeat);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);
}

/** For a screen of buttons: arrows move between them, and Back does what the screen says. */
export function useRemote(onBack: () => void, active = true): void {
  useKeys(active, (key) => {
    if (key === 'back') return onBack();
    if (key === 'ok' || key === 'play' || key === 'pause') return;
    const step = key === 'left' || key === 'up' ? -1 : 1;
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')].filter((b) => !b.closest('[inert]')), at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[at < 0 ? 0 : Math.max(0, Math.min(buttons.length - 1, at + step))]?.focus();
  });
}

/** The pointer and the arrows share one highlight. */
export function Button({ first, onClick, children }: { first?: boolean; onClick: () => void; children: ReactNode }) {
  return <button autoFocus={first} onMouseEnter={(e) => e.currentTarget.focus()} onClick={onClick}>{children}</button>;
}

export function Message({ title, detail, busy, children }: { title: string; detail?: string; busy?: boolean; children?: ReactNode }) {
  return (
    <main className="message">
      {busy && <div className="spinner" />}
      <h1>{title}</h1>
      {detail && <p>{detail}</p>}
      {children && <div className="buttons" key={title}>{children}</div>}
    </main>
  );
}

