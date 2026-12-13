import assert from 'node:assert/strict';
import test from 'node:test';
import FTMSConnection from '../assets/ftms-connection.js';
import { uuids } from '../dependencies/auuki/src/ble/web-ble.js';

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function createTrainer(t, { blocked, rejected } = {}) {
    const calls = [];
    const logs = [];
    for (const level of ['log', 'warn', 'error']) {
        t.mock.method(console, level, (...values) => logs.push(values));
    }
    const device = new EventTarget();
    device.name = 'Domyos test trainer';
    const step = async (label, result) => {
        calls.push(label);
        if (blocked === label) return new Promise(() => {});
        if (rejected === label) throw new Error(`Rejected ${label}`);
        return result;
    };
    const createCharacteristic = (name, uuid) => Object.assign(new EventTarget(), {
        uuid,
        properties: { notify: name === 'measurement', indicate: name === 'control', read: false, write: name === 'control', writeWithoutResponse: false },
        startNotifications() { return step(`notify ${name}`, this); },
        writeValueWithResponse(value) { return step(`write ${new Uint8Array(value)[0]}`); }
    });
    const measurement = createCharacteristic('measurement', uuids.indoorBikeData);
    const control = createCharacteristic('control', uuids.fitnessMachineControlPoint);
    const service = {
        uuid: uuids.fitnessMachine,
        device,
        getCharacteristics() { assert.fail('Must discover required characteristics individually'); },
        getCharacteristic(uuid) {
            if (uuid === measurement.uuid) return step('discover measurement', measurement);
            if (uuid === control.uuid) return step('discover control', control);
            assert.fail(`Unexpected characteristic: ${uuid}`);
        }
    };
    device.gatt = {
        connected: false,
        async connect() {
            calls.push('connect');
            this.connected = true;
            return this;
        },
        async getPrimaryService(uuid) {
            assert.equal(uuid, uuids.fitnessMachine);
            return service;
        },
        disconnect() {
            calls.push('disconnect');
            this.connected = false;
            device.dispatchEvent(new Event('gattserverdisconnected'));
        }
    };
    return { device, service, measurement, control, calls, logs };
}

test('FTMS discovers and subscribes sequentially before requesting control and initializing power', async t => {
    const { device, calls } = createTrainer(t);
    let connection;
    connection = FTMSConnection({
        device,
        async onConnected() {
            calls.push('initialize');
            assert.equal(connection.services.trainer.isStarted(), true);
            assert.equal(await connection.services.trainer.setPowerTarget({ power: 50 }), true);
        }
    });
    assert.equal(await connection.connect(), true);
    assert.deepEqual(calls, [
        'connect', 'discover measurement', 'discover control',
        'notify measurement', 'notify control', 'write 0', 'initialize', 'write 5'
    ]);
    assert.equal(connection.isConnected(), true);
    assert.equal(connection.getStatus(), 'connected');
});

for (const blocked of ['discover measurement', 'discover control', 'notify measurement', 'notify control', 'write 0', 'write 5']) {
    test(`FTMS disconnects without retrying when ${blocked} hangs`, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const { device, calls, logs } = createTrainer(t, { blocked });
        let initialized = false;
        let failure;
        let connection;
        connection = FTMSConnection({
            device,
            async onConnected() {
                assert.equal(await connection.services.trainer.setPowerTarget({ power: 50 }), true);
                initialized = true;
            },
            onConnectFail(error) { failure = error; }
        });
        const pending = connection.connect();
        await nextTurn();
        assert.ok(calls.includes(blocked));
        t.mock.timers.tick(15000);
        assert.equal(await pending, false);
        assert.equal(initialized, false);
        assert.ok(failure instanceof Error);
        assert.equal(connection.isConnected(), false);
        assert.equal(connection.getStatus(), 'disconnected');
        assert.equal(device.gatt.connected, false);
        assert.equal(calls.filter(call => call === blocked).length, 1);
        assert.equal(calls.filter(call => call === 'connect').length, 1);
        assert.equal(calls.filter(call => call === 'disconnect').length, 1);
        assert.ok(logs.some(values => values.some(value => value?.name === 'TimeoutError')));
    });
}

test('missing required characteristics prevent notifications and connected callback', async t => {
    const { device, calls } = createTrainer(t, { rejected: 'discover control' });
    const connection = FTMSConnection({ device, onConnected() { assert.fail('Cannot initialize'); } });
    assert.equal(await connection.connect(), false);
    assert.deepEqual(calls, ['connect', 'discover measurement', 'discover control', 'disconnect']);
});

test('notification failures fail setup without writing request control', async t => {
    const { device, calls } = createTrainer(t, { rejected: 'notify control' });
    const connection = FTMSConnection({ device, onConnected() { assert.fail('Cannot initialize'); } });
    assert.equal(await connection.connect(), false);
    assert.equal(connection.services.trainer.isStarted(), false);
    assert.equal(calls.includes('write 0'), false);
    assert.equal(device.gatt.connected, false);
});

test('rejected request control does not validate the service', async t => {
    const { device, calls } = createTrainer(t, { rejected: 'write 0' });
    const connection = FTMSConnection({ device, onConnected() { assert.fail('Cannot initialize'); } });
    assert.equal(await connection.connect(), false);
    assert.equal(connection.services.trainer.isStarted(), false);
    assert.equal(calls.includes('write 5'), false);
});

test('late discovery after timeout cannot restart setup or report connected', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { device, service, measurement, calls } = createTrainer(t);
    let resolveDiscovery;
    service.getCharacteristic = () => new Promise(resolve => { resolveDiscovery = resolve; });
    const connection = FTMSConnection({ device, onConnected() { assert.fail('Cannot initialize'); } });
    const pending = connection.connect();
    await nextTurn();
    t.mock.timers.tick(15000);
    assert.equal(await pending, false);
    resolveDiscovery(measurement);
    await nextTurn();
    assert.deepEqual(calls, ['connect', 'disconnect']);
});

test('disconnecting during setup does not reconnect or run onConnected', async t => {
    const { device, service, measurement, calls } = createTrainer(t);
    const originalDiscovery = service.getCharacteristic;
    service.getCharacteristic = async uuid => {
        const result = await originalDiscovery(uuid);
        if (uuid === measurement.uuid) device.gatt.disconnect();
        return result;
    };
    const connection = FTMSConnection({ device, onConnected() { assert.fail('Cannot initialize'); } });
    assert.equal(await connection.connect(), false);
    assert.equal(calls.filter(call => call === 'connect').length, 1);
    assert.equal(connection.isConnected(), false);
});

test('indoor bike notifications use Auuki decoding and listeners stop on disconnect', async t => {
    const { device, measurement, calls } = createTrainer(t);
    const data = [];
    const connection = FTMSConnection({ device, onData: event => data.push(event) });
    assert.equal(await connection.connect(), true);
    measurement.value = new DataView(new Uint8Array([68, 0, 24, 1, 20, 0, 6, 0]).buffer);
    measurement.dispatchEvent(new Event('characteristicvaluechanged'));
    assert.deepEqual(data, [{ speed: 280 * 0.01, cadence: 10, power: 6 }]);
    await connection.disconnect();
    measurement.dispatchEvent(new Event('characteristicvaluechanged'));
    assert.equal(data.length, 1);
    assert.deepEqual(calls.slice(-2), ['write 1', 'disconnect']);
});

test('writes still support browsers with the legacy writeValue method', async t => {
    const { device, control, calls } = createTrainer(t);
    control.writeValue = control.writeValueWithResponse;
    delete control.writeValueWithResponse;
    const connection = FTMSConnection({ device });
    assert.equal(await connection.connect(), true);
    assert.equal(await connection.services.trainer.setPowerTarget({ power: 50 }), true);
    assert.deepEqual(calls.slice(-2), ['write 0', 'write 5']);
});

test('power writes are serialized and a disconnect waits for the pending write', async t => {
    const { device, control } = createTrainer(t);
    const connection = FTMSConnection({ device });
    assert.equal(await connection.connect(), true);
    const powers = [];
    let finishWrite;
    control.writeValueWithResponse = value => {
        const view = new DataView(value);
        if (view.getUint8(0) === 1) return Promise.resolve();
        powers.push(view.getInt16(1, true));
        return new Promise(resolve => { finishWrite = resolve; });
    };
    const first = connection.services.trainer.setPowerTarget({ power: 100 });
    const second = connection.services.trainer.setPowerTarget({ power: 150 });
    await nextTurn();
    assert.deepEqual(powers, [100]);
    finishWrite();
    assert.equal(await first, true);
    await nextTurn();
    assert.deepEqual(powers, [100, 150]);
    const disconnecting = connection.disconnect();
    assert.equal(device.gatt.connected, true);
    const third = connection.services.trainer.setPowerTarget({ power: 200 });
    finishWrite();
    assert.equal(await second, true);
    assert.equal(await third, false);
    await disconnecting;
    assert.equal(device.gatt.connected, false);
    assert.deepEqual(powers, [100, 150]);
});

test('a failed reset still disconnects and removes notification listeners', async t => {
    const { device, calls } = createTrainer(t, { rejected: 'write 1' });
    const connection = FTMSConnection({ device });
    assert.equal(await connection.connect(), true);
    await connection.disconnect();
    assert.equal(device.gatt.connected, false);
    assert.equal(connection.services.trainer.isStarted(), false);
    assert.deepEqual(calls.slice(-2), ['write 1', 'disconnect']);
});

test('Android waits before each subscription and logs notification properties', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.getter(globalThis, 'navigator', () => ({ userAgent: 'Mozilla/5.0 (Linux; Android 10)' }));
    const { device, calls, logs } = createTrainer(t);
    const connection = FTMSConnection({ device });
    const pending = connection.connect();
    await nextTurn();
    assert.equal(calls.includes('notify measurement'), false);
    t.mock.timers.tick(499);
    await nextTurn();
    assert.equal(calls.includes('notify measurement'), false);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(calls.includes('notify measurement'), true);
    assert.equal(calls.includes('notify control'), false);
    t.mock.timers.tick(500);
    assert.equal(await pending, true);
    const properties = logs.find(values => values[0] === '[BLE] indoorBikeData: properties')[1];
    assert.equal(properties.notify, true);
    assert.equal(properties.indicate, false);
});

test('Android recovers a notification timeout on a fresh connection without duplicate listeners', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.getter(globalThis, 'navigator', () => ({ userAgent: 'Mozilla/5.0 (Linux; Android 10)' }));
    const { device, calls, measurement } = createTrainer(t);
    const discoverService = t.mock.method(device.gatt, 'getPrimaryService');
    let finishOldSubscription;
    const originalSubscribe = measurement.startNotifications;
    let subscriptions = 0;
    measurement.startNotifications = function () {
        if (++subscriptions > 1) return originalSubscribe.call(this);
        calls.push('notify measurement');
        return new Promise(resolve => { finishOldSubscription = resolve; });
    };
    let initialized = 0;
    let failures = 0;
    const data = [];
    const connection = FTMSConnection({
        device,
        onConnected() { initialized++; },
        onConnectFail() { failures++; },
        onData: event => data.push(event)
    });
    const pending = connection.connect();
    await nextTurn();
    t.mock.timers.tick(500);
    await nextTurn();
    t.mock.timers.tick(15000);
    await nextTurn();
    assert.equal(device.gatt.connected, false);
    assert.equal(failures, 0);
    assert.equal(initialized, 0);
    assert.equal(calls.filter(call => call === 'connect').length, 1);
    t.mock.timers.tick(1000);
    await nextTurn();
    assert.equal(discoverService.mock.calls.length, 2);
    assert.equal(calls.filter(call => call === 'discover measurement').length, 2);
    t.mock.timers.tick(500);
    await nextTurn();
    t.mock.timers.tick(500);
    assert.equal(await pending, true);
    assert.equal(initialized, 1);
    assert.equal(failures, 0);
    finishOldSubscription(measurement);
    await nextTurn();
    measurement.value = new DataView(new Uint8Array([68, 0, 24, 1, 20, 0, 6, 0]).buffer);
    measurement.dispatchEvent(new Event('characteristicvaluechanged'));
    assert.equal(data.length, 1);
    assert.equal(initialized, 1);
});

test('notification recovery stops after one reconnect and reports failure once', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { device, calls } = createTrainer(t, { blocked: 'notify measurement' });
    let failures = 0;
    const connection = FTMSConnection({ device, notificationReconnects: 1, onConnectFail() { failures++; } });
    const pending = connection.connect();
    await nextTurn();
    t.mock.timers.tick(15000);
    await nextTurn();
    t.mock.timers.tick(1000);
    await nextTurn();
    t.mock.timers.tick(15000);
    assert.equal(await pending, false);
    assert.equal(failures, 1);
    assert.equal(calls.filter(call => call === 'connect').length, 2);
    assert.equal(calls.filter(call => call === 'disconnect').length, 2);
    assert.equal(calls.includes('write 0'), false);
});

test('a control write timeout is not retried as a notification failure', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { device, calls } = createTrainer(t, { blocked: 'write 0' });
    const connection = FTMSConnection({ device, notificationReconnects: 1 });
    const pending = connection.connect();
    await nextTurn();
    t.mock.timers.tick(15000);
    assert.equal(await pending, false);
    assert.equal(calls.filter(call => call === 'connect').length, 1);
});

test('manual disconnect cancels a scheduled notification recovery', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { device, calls } = createTrainer(t, { blocked: 'notify measurement' });
    const connection = FTMSConnection({ device, notificationReconnects: 1 });
    const pending = connection.connect();
    await nextTurn();
    t.mock.timers.tick(15000);
    await nextTurn();
    await connection.disconnect();
    t.mock.timers.tick(1000);
    assert.equal(await pending, false);
    assert.equal(calls.filter(call => call === 'connect').length, 1);
    assert.equal(connection.getStatus(), 'disconnected');
});

test('notification recovery waits for the actual disconnect event', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { device, calls } = createTrainer(t, { blocked: 'notify measurement' });
    device.gatt.disconnect = function () {
        calls.push('disconnect');
        this.connected = false;
    };
    const connection = FTMSConnection({ device, notificationReconnects: 1 });
    const pending = connection.connect();
    await nextTurn();
    t.mock.timers.tick(15000);
    await nextTurn();
    t.mock.timers.tick(1000);
    await nextTurn();
    assert.equal(calls.filter(call => call === 'connect').length, 1);
    device.dispatchEvent(new Event('gattserverdisconnected'));
    await nextTurn();
    t.mock.timers.tick(1000);
    await nextTurn();
    assert.equal(calls.filter(call => call === 'connect').length, 2);
    t.mock.timers.tick(15000);
    assert.equal(await pending, false);
});

test('notification recovery stops if Android never confirms disconnection', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { device, calls } = createTrainer(t, { blocked: 'notify measurement' });
    device.gatt.disconnect = function () {
        calls.push('disconnect');
        this.connected = false;
    };
    const connection = FTMSConnection({ device, notificationReconnects: 1 });
    const pending = connection.connect();
    await nextTurn();
    t.mock.timers.tick(15000);
    await nextTurn();
    t.mock.timers.tick(15000);
    assert.equal(await pending, false);
    assert.equal(calls.filter(call => call === 'connect').length, 1);
});
