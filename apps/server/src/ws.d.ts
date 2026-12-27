declare module "ws" {
  export class WebSocket {
    readonly readyState: number;
    constructor(address: string, options?: { headers?: Record<string, string> });
    send(data: string): void;
    close(code?: number, reason?: string): void;
    on(event: "open", listener: () => void): this;
    on(event: "message", listener: (data: string | Buffer) => void): this;
    on(event: "close", listener: (code: number, reason: Buffer | string) => void): this;
    on(event: "error", listener: (err: Error) => void): this;
  }
  export default WebSocket;
}
