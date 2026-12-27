/** The parts of LG's `webos-service` this app uses. The module itself is on the TV, not on npm. */
declare module 'webos-service' {
  interface Message {
    payload: unknown;
    uniqueToken: string;
    respond(payload: object): void;
  }
  export default class Service {
    constructor(name: string);
    register(method: string, onRequest: (message: Message) => void, onCancel?: (message: Message) => void): void;
  }
}
