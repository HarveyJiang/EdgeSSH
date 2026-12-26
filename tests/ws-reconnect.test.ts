import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocketReconnectManager } from '../frontend/src/ws-reconnect.ts';

class MockSocket extends EventTarget {
  readyState = WebSocket.CONNECTING;
  close(code: number) {
    this.readyState = WebSocket.CLOSED;
    const event = new Event('close');
    Object.assign(event, { code, reason: 'test' });
    this.dispatchEvent(event);
  }
}

test('deterministic close never schedules a reconnect', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const manager = new WebSocketReconnectManager({ id: 'SSH', nonRetryableCloseCodes: [4001], onConnect: () => { calls++; return new MockSocket() as any; } });
  const socket = new MockSocket();
  manager.attach(socket as any);
  socket.close(4001);
  t.mock.timers.tick(10_000);
  assert.equal(calls, 0);
});

test('a rejected reconnect clears its state and cannot schedule another attempt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const replacement = new MockSocket();
  const manager = new WebSocketReconnectManager({ id: 'SSH', delays: [1], nonRetryableCloseCodes: [4001], onConnect: () => { calls++; return replacement as any; } });
  const socket = new MockSocket();
  manager.attach(socket as any);
  socket.close(1011);
  t.mock.timers.tick(1);
  await Promise.resolve();
  replacement.close(4001);
  t.mock.timers.tick(10_000);
  assert.equal(calls, 1);
  assert.equal((manager as any).reconnecting, false);
  assert.equal((manager as any).timer, null);
});

test('a normal close reconnects only when the remote end hung up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  let remoteClosed = false;
  const manager = new WebSocketReconnectManager({ id: 'SSH', delays: [1], retryNormalClose: () => remoteClosed, onConnect: () => { calls++; return new MockSocket() as any; } });
  const userExit = new MockSocket();
  manager.attach(userExit as any);
  userExit.close(1000);
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.equal(calls, 0);
  manager.retryNow();
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.equal(calls, 0);

  const remoteHangup = new MockSocket();
  manager.attach(remoteHangup as any);
  remoteClosed = true;
  remoteHangup.close(1000);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(calls, 1);
  manager.reset();
});

test('retryNow skips the pending backoff and restarts a sequence that gave up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets: MockSocket[] = [];
  const events: string[] = [];
  const manager = new WebSocketReconnectManager({
    id: 'SSH', maxAttempts: 1, delays: [60_000],
    onLog: (entry) => events.push(entry.event),
    onConnect: () => { const socket = new MockSocket(); sockets.push(socket); return socket as any; },
  });
  const socket = new MockSocket();
  manager.attach(socket as any);
  socket.close(1006);
  manager.retryNow();
  await Promise.resolve();
  assert.equal(sockets.length, 1);
  sockets[0].close(1006);
  assert.equal(events.at(-1), 'give_up');

  manager.retryNow();
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(sockets.length, 2);
  manager.reset();
});

test('a connection that keeps dropping right after reconnecting eventually gives up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: string[] = [];
  let calls = 0;
  const manager = new WebSocketReconnectManager({
    id: 'SSH', maxAttempts: 2, delays: [1],
    onLog: (entry) => events.push(entry.event),
    onConnect: () => {
      calls++;
      const socket = new MockSocket();
      socket.readyState = WebSocket.OPEN;
      return socket as any;
    },
  });
  let socket = new MockSocket();
  manager.attach(socket as any);
  for (let round = 0; round < 5 && !events.includes('give_up'); round++) {
    socket.close(1006);
    t.mock.timers.tick(1);
    await Promise.resolve();
    await Promise.resolve();
    socket = (manager as any).socket;
  }
  assert.ok(events.includes('give_up'));
  assert.equal(calls, 2);
  manager.reset();
});

test('other channels retain their existing retry policy', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const manager = new WebSocketReconnectManager({ id: 'SFTP', delays: [1], onConnect: () => { calls++; return new MockSocket() as any; } });
  const socket = new MockSocket();
  manager.attach(socket as any);
  socket.close(4001);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(calls, 1);
  manager.reset();
});
