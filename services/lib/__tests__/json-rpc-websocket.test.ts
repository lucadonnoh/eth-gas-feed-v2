const { createJsonRpcWebSocket, messageToString } = require('../json-rpc-websocket');

class FakeWebSocket {
  static instance: FakeWebSocket;

  readonly url: string;
  terminated = false;
  closed = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  private listeners = new Map<string, Set<(event: { data: unknown }) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instance = this;
  }

  addEventListener(type: string, listener: (event: { data: unknown }) => void) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: (event: { data: unknown }) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  emitMessage(data: unknown) {
    for (const listener of this.listeners.get('message') ?? []) {
      listener({ data });
    }
  }

  terminate() {
    this.terminated = true;
  }

  close() {
    this.closed = true;
  }
}

describe('createJsonRpcWebSocket', () => {
  it('forwards valid JSON messages to ethers', () => {
    const onInvalidMessage = jest.fn();
    const socket = createJsonRpcWebSocket(
      'wss://example.com/rpc',
      onInvalidMessage,
      FakeWebSocket
    );
    const onMessage = jest.fn();
    socket.onmessage = onMessage;

    FakeWebSocket.instance.emitMessage(Buffer.from('{"jsonrpc":"2.0","id":1,"result":1}'));

    expect(onMessage).toHaveBeenCalledWith({
      data: Buffer.from('{"jsonrpc":"2.0","id":1,"result":1}'),
    });
    expect(onInvalidMessage).not.toHaveBeenCalled();
    expect(FakeWebSocket.instance.terminated).toBe(false);
  });

  it('blocks non-JSON proxy messages and terminates the socket', () => {
    const onInvalidMessage = jest.fn();
    const socket = createJsonRpcWebSocket(
      'wss://example.com/rpc',
      onInvalidMessage,
      FakeWebSocket
    );
    const onMessage = jest.fn();
    socket.onmessage = onMessage;

    FakeWebSocket.instance.emitMessage(
      'upstream connect error or disconnect/reset before headers'
    );

    expect(onMessage).not.toHaveBeenCalled();
    expect(onInvalidMessage).toHaveBeenCalledWith(
      'upstream connect error or disconnect/reset before headers',
      expect.any(SyntaxError)
    );
    expect(FakeWebSocket.instance.terminated).toBe(true);
  });

  it('replaces the previous onmessage handler', () => {
    const socket = createJsonRpcWebSocket(
      'wss://example.com/rpc',
      jest.fn(),
      FakeWebSocket
    );
    const firstHandler = jest.fn();
    const secondHandler = jest.fn();
    socket.onmessage = firstHandler;
    socket.onmessage = secondHandler;

    FakeWebSocket.instance.emitMessage('{"jsonrpc":"2.0","method":"eth_subscription"}');

    expect(firstHandler).not.toHaveBeenCalled();
    expect(secondHandler).toHaveBeenCalledTimes(1);
  });
});

describe('messageToString', () => {
  it('normalizes the message formats emitted by ws', () => {
    expect(messageToString('text')).toBe('text');
    expect(messageToString(Buffer.from('buffer'))).toBe('buffer');
    expect(messageToString(new Uint8Array([98, 121, 116, 101, 115]))).toBe('bytes');
  });
});

export {};
