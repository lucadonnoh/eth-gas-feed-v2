const WebSocket = require('ws');

function messageToString(data) {
  if (typeof data === 'string') {
    return data;
  }

  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }

  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString('utf8');
  }

  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }

  return String(data);
}

/**
 * Create a ws instance whose onmessage handler only receives valid JSON.
 *
 * ethers parses WebSocket frames without a try/catch. Some upstream proxies
 * occasionally send a plain-text error as a valid WebSocket frame, which would
 * otherwise become an uncaught JSON.parse exception and terminate the process.
 */
function createJsonRpcWebSocket(url, onInvalidMessage, WebSocketImpl = WebSocket) {
  const socket = new WebSocketImpl(url);
  let registeredHandler = null;

  Object.defineProperty(socket, 'onmessage', {
    configurable: true,
    enumerable: true,
    get() {
      return registeredHandler?.handler ?? null;
    },
    set(handler) {
      if (registeredHandler) {
        socket.removeEventListener('message', registeredHandler.listener);
        registeredHandler = null;
      }

      if (typeof handler !== 'function') {
        return;
      }

      const listener = (event) => {
        const message = messageToString(event.data);

        try {
          JSON.parse(message);
        } catch (error) {
          try {
            onInvalidMessage?.(message, error);
          } finally {
            if (typeof socket.terminate === 'function') {
              socket.terminate();
            } else {
              socket.close();
            }
          }
          return;
        }

        handler.call(socket, event);
      };

      registeredHandler = { handler, listener };
      socket.addEventListener('message', listener);
    },
  });

  return socket;
}

module.exports = {
  createJsonRpcWebSocket,
  messageToString,
};
