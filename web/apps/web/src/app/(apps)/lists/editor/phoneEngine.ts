/** What the phone apps call: JSON in, JSON out. See specs/lists/README.md, and `phoneSession.ts` for the work. */

import { PhoneSession, type Command, type Config, type Event } from './phoneSession';

let session: PhoneSession;
let commands: Command[] = [];

const taken = (): string => {
  const out = commands;
  commands = [];
  return JSON.stringify(out);
};

export function start(config: string): string {
  session = new PhoneSession(JSON.parse(config) as Config, (command) => { commands.push(command); });
  return taken();
}

export function event(json: string): string {
  session.handle(JSON.parse(json) as Event);
  return taken();
}

/** What came of the last call once its promises ran. */
export function rest(): string {
  session.settled();
  return taken();
}
