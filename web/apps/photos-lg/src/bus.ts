/** webOS's service bus. Pages reach it through one object the TV injects. */
interface Bridge {
  onservicecallback: (message: string) => void;
  call(uri: string, payload: string): void;
  cancel(): void;
}
declare global {
  interface Window {
    PalmServiceBridge?: new () => Bridge;
    PalmSystem?: { platformBack?: () => void };
    webOSSystem?: { platformBack?: () => void };
  }
}

export class BusError extends Error {
  constructor(readonly code: number | undefined, text: string) {
    super(text);
    this.name = 'BusError';
  }
}

export type Answer = { returnValue?: boolean; errorCode?: number; errorText?: string } & Record<string, unknown>;
export interface Subscription { cancel(): void }

/** Every answer goes to `onAnswer`; keep the result, since a bridge that is collected stops answering. */
export function subscribe(uri: string, parameters: object, onAnswer: (answer: Answer) => void, onError: (e: BusError) => void): Subscription {
  if (!window.PalmServiceBridge) throw new BusError(undefined, 'This app runs on an LG TV.');
  const bridge = new window.PalmServiceBridge();
  bridge.onservicecallback = (message) => {
    let answer: Answer;
    try { answer = JSON.parse(message); } catch { return onError(new BusError(undefined, 'The TV gave an unreadable answer.')); }
    if (answer.returnValue === false || answer.errorCode) onError(new BusError(answer.errorCode, answer.errorText ?? 'The TV refused.'));
    else onAnswer(answer);
  };
  bridge.call(`luna://${uri}`, JSON.stringify(parameters));
  return { cancel: () => bridge.cancel() };
}

export function call(uri: string, parameters: object = {}, waitMillis = 10_000): Promise<Answer> {
  return new Promise((resolve, reject) => {
    let sub: Subscription | undefined;
    const finish = (f: () => void) => { clearTimeout(late); f(); sub?.cancel(); };
    const late = setTimeout(() => finish(() => reject(new BusError(undefined, 'The TV did not answer.'))), waitMillis);
    try {
      sub = subscribe(uri, parameters, (a) => finish(() => resolve(a)), (e) => finish(() => reject(e)));
    } catch (e) {
      clearTimeout(late);
      reject(e);
    }
  });
}

/** Leaves the app for the TV's home screen, as Back must on an app's first screen. */
export function leaveApp(): void {
  (window.webOSSystem ?? window.PalmSystem)?.platformBack?.();
}
