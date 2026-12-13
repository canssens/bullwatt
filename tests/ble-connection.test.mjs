import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const html = await readFile(new URL('../star-bike.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
const mainScript = scripts.find(match => !/\bsrc=/.test(match[1]) && match[2].includes('async function connectBLE()'))[2];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createPage({ awaitCallback = false, connectResult, failConnection = false } = {}) {
  const powerWrite = deferred();
  const elements = new Map();
  const state = { connected: false, writes: 0, disconnects: 0, rawDisconnects: 0, reconnects: 0, choosers: 0, timerStarts: 0 };
  let autoReconnect = true;
  const device = {
    name: 'Domyos test trainer',
    gatt: {
      disconnect() {
        state.rawDisconnects++;
        state.connected = false;
        if (autoReconnect) state.reconnects++;
      }
    }
  };
  const getElement = id => {
    if (!elements.has(id)) elements.set(id, { style: {}, disabled: false, textContent: '', innerHTML: '' });
    return elements.get(id);
  };
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    Date,
    Audio: class {},
    localStorage: {},
    navigator: { bluetooth: { async requestDevice() { state.choosers++; return device; } } },
    document: { getElementById: getElement, querySelector: selector => getElement(selector.slice(1)) },
    setInterval() { state.timerStarts++; return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    FTMSConnection(callbacks) {
      const connection = {
        services: {
          trainer: {
            isStarted: () => true,
            characteristics: { control: {} },
            setPowerTarget({ power }) {
              state.writes++;
              assert.equal(power, 50);
              return powerWrite.promise;
            }
          }
        },
        isConnected: () => state.connected,
        getName: () => device.name,
        async connect() {
          if (failConnection) {
            // Verify that the page also handles callbacks without an error.
            callbacks.onConnectFail();
            return;
          }
          state.connected = true;
          if (awaitCallback) {
            await callbacks.onConnected();
          } else {
            // Verify that the page observes initialization independently.
            callbacks.onConnected();
          }
          return connectResult;
        },
        async disconnect() {
          state.disconnects++;
          autoReconnect = false;
          device.gatt.disconnect();
          callbacks.onDisconnect();
        }
      };
      return connection;
    }
  });
  context.window = context;
  vm.runInContext(mainScript, context);
  context.handler = () => {};
  context.handlerGraph = () => {};
  return { context, elements, state, powerWrite };
}

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

for (const version of [
  { name: 'asynchronous initialization callback', awaitCallback: false, connectResult: undefined },
  { name: 'awaited initialization callback', awaitCallback: true, connectResult: true }
]) {
  test(`${version.name}: waits for initial power before starting the session`, async () => {
    const { context, elements, state, powerWrite } = createPage(version);
    const pending = context.connectBLE();
    await nextTurn();
    assert.equal(state.writes, 1);
    assert.equal(state.disconnects, 0);
    assert.equal(state.rawDisconnects, 0);
    assert.equal(state.timerStarts, 0);
    assert.equal(elements.get('startConnection').disabled, true);
    assert.notEqual(elements.get('startConnection').textContent, 'CONNECTED');
    powerWrite.resolve(true);
    await pending;
    assert.equal(elements.get('startConnection').textContent, 'CONNECTED');
    assert.equal(context.activity.deviceName, 'Domyos test trainer');
    assert.equal(state.timerStarts, 2);
    assert.equal(state.disconnects, 0);
  });

  for (const result of ['false', 'rejected']) {
    test(`${version.name}: handles ${result} power write without reconnecting`, async () => {
      const { context, elements, state, powerWrite } = createPage(version);
      const pending = context.connectBLE();
      await nextTurn();
      if (result === 'rejected') powerWrite.reject(new Error('Power write failed'));
      else powerWrite.resolve(false);
      await pending;
      await nextTurn();
      assert.equal(state.disconnects, 1);
      assert.equal(state.rawDisconnects, 1);
      assert.equal(state.reconnects, 0);
      assert.equal(state.timerStarts, 0);
      assert.equal(context.connectableDevice, null);
      assert.equal(context.isTrainerConnecting, false);
      assert.equal(elements.get('startConnection').disabled, false);
      assert.equal(elements.get('connectionPopup').style.display, 'none');
      assert.notEqual(elements.get('startConnection').textContent, 'CONNECTED');
    });
  }
}

test('connection failure with an undefined error does not start the session', async () => {
  const { context, state, elements } = createPage({ failConnection: true });
  await context.connectBLE();
  assert.equal(state.writes, 0);
  assert.equal(state.timerStarts, 0);
  assert.equal(context.connectableDevice, null);
  assert.equal(elements.get('startConnection').disabled, false);
  assert.equal(elements.get('connectionPopup').style.display, 'none');
});

test('repeated clicks cannot interrupt the pending power write or open another chooser', async () => {
  const { context, state, powerWrite } = createPage();
  const pending = context.connectBLE();
  await nextTurn();
  await context.connectBLE();
  assert.equal(state.choosers, 1);
  assert.equal(state.writes, 1);
  powerWrite.resolve(true);
  await pending;
});
